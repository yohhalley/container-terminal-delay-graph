// SPSA by the book on 10 scenarios, one at a time: every scenario gets its own run, and what it learnt is tested on the other nine
// and on 10 scenarios at each of the other traffic levels.
//
//   node --experimental-strip-types scripts/spsa-cross.ts --target waiting|mph|combined|rehandles|full|nva|nvalimit [--traffic 30000|50000|70000] [--workers 8]
//   node --experimental-strip-types scripts/spsa-cross.ts --target check [--traffic 30000]   afterwards: every end point on the 10 scenarios of that traffic level
//        (--only <regex of set names> and --out <file> split the work over computers)
//
// Writes docs/cross/<target>-<traffic>.json as it goes, so a stopped run picks up where it was.
// Traffic is planned quay moves per week for the whole terminal. Each level has its own 10 scenarios, and every result is
// tested at all levels. At 70,000 the 14 quay cranes cannot keep up, so vessels queue for a berth.
// The dials are the 23 rule parameters and two crew ratios: truck drivers and RTG crews per QC expected to work in the shift.
// Every target is a loss (lower is better):
//   waiting   % of crewed time that quay cranes, RTGs and trucks wait or are idle, the three shares averaged
//   mph       minus quay crane moves per hour
//   combined  unproductive crew hours per 1,000 moves + 3 x % of vessels leaving late + missed boxes / 10
//             + 10 for every % of boxes on a lighter one above 3%. SPSA sees its logarithm.
//   rehandles yard rehandles per 100 boxes picked: boxes an RTG moves out of the way. Their time counts as RTG work, so
//             no target above sees them.
//   full      combined + 1 for every yard rehandle per 100 boxes picked, as a logarithm
//   nva       non value added time: hours per 1,000 moves that crewed quay cranes, RTGs and trucks wait, are idle, or (RTGs)
//             do a rehandle. As a logarithm. Driving is not in it.
//   nvalimit  nva + 10 for every % of vessels leaving late above 15%, which is what the original defaults reach with a full crew

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { DEFAULT_CONFIG, type SimConfig } from '../src/sim/config.ts';
import { PARAMS, startParams, type Params } from '../src/sim/params.ts';

interface Job { p: Params; seed: number; ops: number; level?: string; crews?: SimConfig['crews']; weeklyMoves?: number }
type Kinds = Record<'QC' | 'RTG' | 'TRUCK', number>;
interface Result { mph: number; rolled: number; digs: number; inv: number; late: number; moves: number; wait: Kinds; idle: Kinds; hours: Record<string, number>; queue?: number; queued?: number }

const ITERATIONS = 80;
const ALPHA = 0.602;
const GAMMA = 0.101;
const A = 0.1 * ITERATIONS;
const C = 0.3;
const FIRST_MOVE = 0.1;
const TRIALS = 2;
const LEVELS = [30_000, 50_000, 70_000];
const arg = (name: string, or: string) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : or);
const TARGET = arg('target', 'combined');
const TRAFFIC = Number(arg('traffic', '30000'));
/** Ten scenarios per traffic level: 2001 to 2010, 2011 to 2020 and 2021 to 2030. */
const scenarios = (traffic: number) => Array.from({ length: 10 }, (_, i) => 2001 + 10 * LEVELS.indexOf(traffic) + i);
const SCENARIOS = scenarios(TRAFFIC);
const file = arg('out', `docs/cross/${TARGET}-${TRAFFIC}.json`);
mkdirSync('docs/cross', { recursive: true });

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const unproductive = (r: Result) => (['QC waiting', 'QC idle', 'RTG waiting', 'RTG idle', 'RTG driving', 'TRUCK waiting', 'TRUCK idle'].reduce((t, k) => t + (r.hours[k] ?? 0), 0) * 1000) / r.moves;
/** When the terminal jams and no vessel leaves, there is no share of late vessels (NaN, or null once saved): every vessel counts as late. */
const late = (r: Result) => (Number.isFinite(r.late) ? r.late : 1);
const combined = (r: Result) => unproductive(r) + 3 * 100 * late(r) + r.rolled / 10 + 10 * Math.max(0, 100 * r.inv - 3);
/** Points for one yard rehandle per 100 boxes picked. Crew time alone (90 s of an RTG and of the truck below it) would be 0.25. */
const REHANDLE = 1;
const hoursOf = (r: Result, kinds: string[]) => (kinds.reduce((t, k) => t + (r.hours[k] ?? 0), 0) * 1000) / r.moves;
/** Half of the moves are picks from the yard, and a rehandle takes an RTG cargo.rehandleS. The truck below it already counts as waiting. */
const nva = (r: Result) => hoursOf(r, ['QC waiting', 'QC idle', 'RTG waiting', 'RTG idle', 'TRUCK waiting', 'TRUCK idle']) + (1000 * (r.digs / 2) * DEFAULT_CONFIG.cargo.rehandleS) / 3600;
const LATE_LIMIT = 15;
const LOSS: Record<string, (r: Result) => number> = {
  waiting: (r) => (100 * (r.wait.QC + r.idle.QC + r.wait.RTG + r.idle.RTG + r.wait.TRUCK + r.idle.TRUCK)) / 3,
  mph: (r) => -r.mph,
  combined: (r) => Math.log(combined(r)),
  rehandles: (r) => 100 * r.digs,
  full: (r) => Math.log(combined(r) + REHANDLE * 100 * r.digs),
  nva: (r) => Math.log(nva(r)),
  nvalimit: (r) => Math.log(nva(r) + 10 * Math.max(0, 100 * late(r) - LATE_LIMIT)),
};
const loss = LOSS[TARGET];

const RULES = PARAMS.filter((p) => !p.limit).map((p) => {
  const [a, b] = [Math.min(...p.ladder), Math.max(...p.ladder)];
  return { key: p.key as string, a, b, scale: p.unit === 'trucks' ? 'linear' : a > 0 ? 'log' : 'square' };
});
const CREWS = [{ key: 'trucksPerQc', a: 2, b: 8, scale: 'linear' }, { key: 'rtgsPerQc', a: 0.5, b: 3, scale: 'linear' }];
const DIALS = [...RULES, ...CREWS];
const toValue = (d: (typeof RULES)[number], u: number) => (d.scale === 'log' ? d.a * (d.b / d.a) ** u : d.scale === 'square' ? d.b * u * u : d.a + (d.b - d.a) * u);
/** The settings of a set of dials. */
const toJob = (u: number[]): Pick<Job, 'p' | 'crews'> => {
  const [trucks, rtgs] = CREWS.map((d, i) => toValue(d, u[RULES.length + i]));
  return { p: { ...startParams(), ...Object.fromEntries(RULES.map((d, i) => [d.key, toValue(d, u[i])])) }, crews: { ...DEFAULT_CONFIG.crews, perQc: { trucks, rtgs } } };
};

/** The generator of scripts/spsa.ts, so that the random starts are the same. */
function random(s: number): () => number {
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One queue for all starts, so that every core stays busy although each start needs only two runs at a time.
const queue: { job: Job; done: (r: Result) => void }[] = [];
const idle: Worker[] = [];
const pump = () => {
  while (queue.length && idle.length) {
    const w = idle.pop()!;
    const { job, done } = queue.shift()!;
    w.once('message', (r: Result) => (idle.push(w), done(r), pump()));
    w.postMessage(job);
  }
};
const workers = Array.from({ length: Number(arg('workers', String(Math.max(1, availableParallelism() - 2)))) }, () => {
  const w = new Worker(new URL('./spsa.ts', import.meta.url));
  w.on('error', (e) => { throw e; });
  idle.push(w);
  return w;
});
const run = (jobs: Job[]) => Promise.all(jobs.map((job) => new Promise<Result>((done) => (queue.push({ job, done }), pump()))));

interface Iteration { signs: number[]; results: Result[] }
interface Run { seed: number; path: number[][]; steps: Iteration[] }
interface Data {
  dials: typeof DIALS; traffic: number;
  gains: { a: number; c: number; A: number; alpha: number; gamma: number; firstMove: number; meanFirstGradient: number };
  trials: Iteration[][]; runs: Run[];
}
const save = (f: string, d: unknown) => (writeFileSync(`${f}.tmp`, JSON.stringify(d)), renameSync(`${f}.tmp`, f));
const t0 = performance.now();
const say = (s: string) => console.log(`${((performance.now() - t0) / 60000).toFixed(1)} min  ${TARGET}: ${s}`);

/** The random starting points, one per scenario and the same for every target and traffic level. */
const draw = random(31122026);
const starts = SCENARIOS.map((seed) => ({ seed, u: DIALS.map(() => draw()) }));

async function check(): Promise<void> {
  const read = (t: string): Data => JSON.parse(readFileSync(`docs/cross/${t}.json`, 'utf8'));
  const hand = JSON.parse(readFileSync('docs/spsa-weight.json', 'utf8')).start.u as number[];
  const handSet = { ...startParams(), ...Object.fromEntries(RULES.map((d, i) => [d.key, toValue(d, hand[i])])) };
  const full = DEFAULT_CONFIG.crews;
  const ratio = (trucks: number, rtgs: number) => ({ ...full, perQc: { trucks, rtgs } });
  type Set = { name: string; results: Result[] };
  const done: Set[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).sets : [];
  const sets: { name: string; job: Pick<Job, 'p' | 'crews'> }[] = [
    { name: 'hand', job: { p: handSet, crews: full } },
    { name: 'hand 6+2', job: { p: handSet, crews: ratio(6, 2) } },
    { name: 'current', job: { p: startParams(), crews: full } },
    ...starts.map((s, i) => ({ name: `start ${i + 1}`, job: toJob(s.u) })),
  ];
  for (const traffic of LEVELS) for (const t of ['waiting', 'mph', 'combined', 'rehandles', 'full', 'nva', 'nvalimit']) {
    const name = `${t}-${traffic}`;
    if (!existsSync(`docs/cross/${name}.json`)) continue;
    const ends = read(name).runs.filter((r) => r.path.length > ITERATIONS).map((r) => r.path[ITERATIONS]);
    if (ends.length < 10) continue;
    ends.forEach((u, i) => sets.push({ name: `${name} ${i + 1}`, job: toJob(u) }));
    // The hand-set rules with the crews that the combined score learnt, to tell the two apart.
    if (t === 'combined' || t === 'full') sets.push({ name: `hand learnt crews ${t === 'full' ? 'full ' : ''}${traffic}`, job: { p: handSet, crews: ratio(...(CREWS.map((d, i) => mean(ends.map((u) => toValue(d, u[RULES.length + i])))) as [number, number])) } });
  }
  // Sets already checked stay, so this can run again when another target is ready.
  const only = new RegExp(arg('only', '.'));
  await Promise.all(sets.filter((s) => only.test(s.name) && !done.some((d) => d.name === s.name)).map(async (s) => {
    done.push({ name: s.name, results: await run(SCENARIOS.map((seed) => ({ ...s.job, seed, ops: seed, weeklyMoves: TRAFFIC }))) });
    save(file, { traffic: TRAFFIC, scenarios: SCENARIOS, sets: done });
    say(`checked ${s.name}`);
  }));
}

async function tune(): Promise<void> {
  const flips = (rnd: () => number) => DIALS.map(() => (rnd() < 0.5 ? -1 : 1));
  const measure = (u: number[], signs: number[], c: number, seed: number, ops: number) =>
    run([1, -1].map((side) => ({ ...toJob(u.map((x, i) => clamp(x + side * c * signs[i]))), seed, ops, weeklyMoves: TRAFFIC })));
  const slope = (s: Iteration, c: number) => (loss(s.results[0]) - loss(s.results[1])) / (2 * c);

  let data: Data;
  if (existsSync(file)) data = JSON.parse(readFileSync(file, 'utf8'));
  else {
    const trials = await Promise.all(starts.map(({ seed, u }, s) => {
      const rnd = random(8000 + s);
      return Promise.all(Array.from({ length: TRIALS }, async (_, j) => {
        const signs = flips(rnd);
        return { signs, results: await measure(u, signs, C, seed, 50_000 + s * 100 + j) };
      }));
    }));
    const g = mean(trials.flat().map((t) => Math.abs(slope(t, C))));
    data = { dials: DIALS, traffic: TRAFFIC, gains: { a: (FIRST_MOVE * (A + 1) ** ALPHA) / g, c: C, A, alpha: ALPHA, gamma: GAMMA, firstMove: FIRST_MOVE, meanFirstGradient: g }, trials, runs: starts.map(({ seed, u }) => ({ seed, path: [u], steps: [] })) };
    save(file, data);
  }
  say(`gains ${JSON.stringify(data.gains)}`);

  await Promise.all(data.runs.map(async (r, s) => {
    const rnd = random(9000 + s);
    for (let k = 0; k < ITERATIONS; k++) {
      const signs = flips(rnd);
      if (k < r.steps.length) continue;
      const c = C / (k + 1) ** GAMMA;
      const a = data.gains.a / (A + k + 1) ** ALPHA;
      const step = { signs, results: await measure(r.path[k], signs, c, r.seed, 20_000 + s * 1000 + k) };
      const g = slope(step, c);
      r.path.push(r.path[k].map((x, i) => clamp(x - (a * g) / signs[i])));
      r.steps.push(step);
      save(file, data);
      if ((k + 1) % 20 === 0) say(`scenario ${s + 1} iteration ${k + 1}: loss ${mean(r.steps.slice(-10).flatMap((x) => x.results.map(loss))).toFixed(2)}, crews per QC ${CREWS.map((d, i) => toValue(d, r.path[k + 1][RULES.length + i]).toFixed(1)).join(' + ')}`);
    }
  }));
}

if (TARGET === 'check') await check();
else await tune();
for (const w of workers) void w.terminate();
say('DONE');
