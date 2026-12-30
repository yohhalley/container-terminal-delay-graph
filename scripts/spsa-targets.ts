// SPSA by the book for one target at a time, and for a combined score. Same algorithm and random starts as scripts/spsa-book.ts.
//
//   node --experimental-strip-types scripts/spsa-targets.ts --target waiting|mph|missed|combined|crews [--workers 8]
//   node --experimental-strip-types scripts/spsa-targets.ts --target check       afterwards: all end points on new seeds
//
// Writes docs/targets/<target>.json after every iteration, so a stopped run picks up where it was.
// Every target is a loss (lower is better):
//   waiting   % of crewed time that quay cranes, RTGs and trucks wait or are idle, the three shares averaged
//   mph       minus quay crane moves per hour
//   missed    boxes that miss their vessel
//   combined  unproductive crew hours per 1,000 moves + % of vessels leaving late + missed boxes / 10
//             + 10 for every % of boxes on a lighter one above 3%
//             SPSA sees its logarithm: a set that collapses scores up to ten times worse, and would otherwise set the
//             size of all later moves. The order of any two results stays the same.
//   crews     the combined score, with truck drivers (60 to 100%) and RTG crews (50 to 100%) as two more dials
// a is set for each target from its own trial gradients, so that its unit does not matter. c is 0.30 of a dial for all.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { DEFAULT_CONFIG, type SimConfig } from '../src/sim/config.ts';
import { PARAMS, startParams, type Params } from '../src/sim/params.ts';

interface Job { p: Params; seed: number; ops: number; level?: string; crews?: SimConfig['crews'] }
type Kinds = Record<'QC' | 'RTG' | 'TRUCK', number>;
interface Result { mph: number; rolled: number; inv: number; late: number; moves: number; wait: Kinds; idle: Kinds; hours: Record<string, number> }

const ITERATIONS = 80;
const ALPHA = 0.602;
const GAMMA = 0.101;
const A = 0.1 * ITERATIONS;
const C = 0.3;
const FIRST_MOVE = 0.1;
const TRIALS = 4;
const CHECKED = [0, 8, 20, 40, 60, 80];
const HELD_OUT = [61, 73, 88, 97];
const NEW = [1101, 1102, 1103, 1104, 1105, 1106, 1107, 1108];

const arg = (name: string, or: string) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : or);
const TARGET = arg('target', 'combined');
const file = `docs/targets/${TARGET}.json`;
mkdirSync('docs/targets', { recursive: true });

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const unproductive = (r: Result) => (['QC waiting', 'RTG waiting', 'RTG idle', 'RTG driving', 'TRUCK waiting', 'TRUCK idle'].reduce((t, k) => t + (r.hours[k] ?? 0), 0) * 1000) / r.moves;
const combined = (r: Result) => unproductive(r) + 100 * r.late + r.rolled / 10 + 10 * Math.max(0, 100 * r.inv - 3);
const LOSS: Record<string, (r: Result) => number> = {
  waiting: (r) => (100 * (r.wait.QC + r.idle.QC + r.wait.RTG + r.idle.RTG + r.wait.TRUCK + r.idle.TRUCK)) / 3,
  mph: (r) => -r.mph,
  missed: (r) => r.rolled,
  combined: (r) => Math.log(combined(r)),
  crews: (r) => Math.log(combined(r)),
};
const loss = LOSS[TARGET];

const RULES = PARAMS.filter((p) => !p.limit).map((p) => {
  const [a, b] = [Math.min(...p.ladder), Math.max(...p.ladder)];
  return { key: p.key as string, a, b, scale: p.unit === 'trucks' ? 'linear' : a > 0 ? 'log' : 'square' };
});
const CREWS = [{ key: 'drivers', a: 0.6, b: 1, scale: 'linear' }, { key: 'rtgCrews', a: 0.5, b: 1, scale: 'linear' }];
const DIALS = TARGET === 'crews' ? [...RULES, ...CREWS] : RULES;
const toValue = (d: (typeof RULES)[number], u: number) => (d.scale === 'log' ? d.a * (d.b / d.a) ** u : d.scale === 'square' ? d.b * u * u : d.a + (d.b - d.a) * u);
/** The settings of a set of dials. Without the two crew dials, all crews are ordered. */
const toJob = (u: number[]): Pick<Job, 'p' | 'crews'> => {
  const p = { ...startParams(), ...Object.fromEntries(RULES.map((d, i) => [d.key, toValue(d, u[i])])) };
  if (u.length === RULES.length) return { p };
  const [drivers, rtg] = CREWS.map((d, i) => toValue(d, u[RULES.length + i]));
  const c = DEFAULT_CONFIG.crews;
  return { p, crews: { rtgGangs: c.rtgGangs.map((g) => g * rtg), gangShowUp: c.gangShowUp, driverShowUp: c.driverShowUp * drivers } };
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

interface Iteration { signs: number[][]; results: Result[] }
interface Run { seed: number; path: number[][]; steps: Iteration[]; at?: number[]; other?: Result[][] }
interface Data {
  dials: typeof RULES; heldOut: number[];
  gains: { a: number; c: number; A: number; alpha: number; gamma: number; firstMove: number; meanFirstGradient: number };
  trials: Iteration[][]; runs: Run[];
}
const save = (f: string, d: unknown) => (writeFileSync(`${f}.tmp`, JSON.stringify(d)), renameSync(`${f}.tmp`, f));
const t0 = performance.now();
const say = (s: string) => console.log(`${((performance.now() - t0) / 60000).toFixed(1)} min  ${TARGET}: ${s}`);
const finish = () => { for (const w of workers) void w.terminate(); say('DONE'); };

async function check(): Promise<void> {
  const read = (t: string): Data => JSON.parse(readFileSync(`docs/targets/${t}.json`, 'utf8'));
  const hand: number[] = JSON.parse(readFileSync('docs/spsa-weight.json', 'utf8')).start.u;
  const start = RULES.map((d) => { const x = startParams()[d.key as keyof Params]; return d.scale === 'log' ? Math.log(x / d.a) / Math.log(d.b / d.a) : d.scale === 'square' ? Math.sqrt(x / d.b) : (x - d.a) / (d.b - d.a); });
  const levels = ['grounded', 'overlap'];
  type Set = { name: string; u: number[]; grounded: Result[]; overlap: Result[]; heldOut?: Result[] };
  const done: Set[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).sets : [];
  const targets = ['waiting', 'mph', 'missed', 'combined', 'crews'].filter((t) => existsSync(`docs/targets/${t}.json`));
  const sets = [{ name: 'hand', u: hand }, { name: 'current', u: start }, ...targets.flatMap((t) => read(t).runs.filter((r) => r.path.length > ITERATIONS).map((r, i) => ({ name: `${t} ${i + 1}`, u: r.path[ITERATIONS] })))];
  // Sets already checked stay, so this can run again when another target is ready.
  await Promise.all(sets.filter((s) => !done.some((d) => d.name === s.name)).map(async (s) => {
    const out = await run([...levels.flatMap((level) => NEW.map((seed) => ({ ...toJob(s.u), seed, ops: seed, level }))), ...(s.name === 'hand' || s.name === 'current' ? HELD_OUT.map((seed) => ({ ...toJob(s.u), seed, ops: seed })) : [])]);
    done.push({ ...s, grounded: out.slice(0, 8), overlap: out.slice(8, 16), ...(out.length > 16 && { heldOut: out.slice(16) }) });
    save(file, { seeds: NEW, sets: done });
    say(`checked ${s.name}`);
  }));
}

async function tune(): Promise<void> {
  const draw = random(29122026);
  const extra = random(31122026);
  const starts = Array.from({ length: 5 }, () => ({ seed: 1000 + Math.floor(draw() * 9000), u: [...RULES.map(() => draw()), ...DIALS.slice(RULES.length).map(() => extra())] }));
  const flips = (rnd: () => number) => DIALS.map(() => (rnd() < 0.5 ? -1 : 1));
  const measure = (u: number[], signs: number[], c: number, seed: number, ops: number) =>
    run([1, -1].map((side) => ({ ...toJob(u.map((x, i) => clamp(x + side * c * signs[i]))), seed, ops })));
  const gradient = (s: Iteration, c: number) => s.signs[0].map((d) => (loss(s.results[0]) - loss(s.results[1])) / (2 * c * d));

  let data: Data;
  if (existsSync(file)) data = JSON.parse(readFileSync(file, 'utf8'));
  else {
    const trials = await Promise.all(starts.map(({ seed, u }, s) => {
      const rnd = random(8000 + s);
      return Promise.all(Array.from({ length: TRIALS }, async (_, j) => {
        const signs = flips(rnd);
        return { signs: [signs], results: await measure(u, signs, C, seed, 50_000 + s * 100 + j) };
      }));
    }));
    const g = mean(trials.flat().map((t) => Math.abs(gradient(t, C)[0])));
    data = { dials: DIALS, heldOut: HELD_OUT, gains: { a: (FIRST_MOVE * (A + 1) ** ALPHA) / g, c: C, A, alpha: ALPHA, gamma: GAMMA, firstMove: FIRST_MOVE, meanFirstGradient: g }, trials, runs: starts.map(({ seed, u }) => ({ seed, path: [u], steps: [] })) };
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
      const step = { signs: [signs], results: await measure(r.path[k], signs, c, r.seed, 20_000 + s * 1000 + k) };
      const g = gradient(step, c);
      r.path.push(r.path[k].map((x, i) => clamp(x - a * g[i])));
      r.steps.push(step);
      save(file, data);
      if ((k + 1) % 20 === 0) say(`start ${s + 1} iteration ${k + 1}: loss ${mean(r.steps.slice(-10).flatMap((x) => x.results.map(loss))).toFixed(2)} on average over the last 10`);
    }
    if (r.other) return;
    const out = await run(CHECKED.flatMap((k) => HELD_OUT.map((seed) => ({ ...toJob(r.path[k]), seed, ops: seed }))));
    r.at = CHECKED;
    r.other = CHECKED.map((_, i) => out.slice(i * 4, i * 4 + 4));
    save(file, data);
    say(`start ${s + 1} loss on the testing terminals ${r.other.map((x) => mean(x.map(loss)).toFixed(2)).join(' ')}`);
  }));
}

if (TARGET === 'check') await check();
else await tune();
finish();
