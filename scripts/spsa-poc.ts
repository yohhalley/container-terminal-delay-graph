// Minimum SPSA proof of concept (1 January): one set of parameters that holds in scenarios it has never seen.
//
//   node --experimental-strip-types scripts/spsa-poc.ts [--workers 8] [--out docs/spsa-poc.json]
//
// Traffic 30,000 quay moves per week, loss `full` of scripts/spsa-cross.ts. Only the 8 parameters with the most influence are
// tuned, the other 17 stay at the original defaults.
//   1. train    5 random starts, 20 iterations. Every iteration averages 4 mirrored pairs, one on each of 4 training scenarios,
//               each with its own coin flips. All starts see the same scenarios and the same random events.
//   2. winnow   the 5 results on 10 other scenarios: the lowest average score wins
//   3. test     the winner against the original defaults with 6 trucks and 2 RTGs per QC, on 10 scenarios never used before.
//               For reference also the four losers, and the defaults with the winner's crews.
// Second round, larger steps for longer, same starts, training scenarios and first move, new test scenarios:
//   node --experimental-strip-types scripts/spsa-poc.ts --iterations 40 --stability 20 --test 3031 --against docs/spsa-poc.json --out docs/spsa-poc-steps.json
// The same recipe at 50,000 moves per week, with 24 scenarios of its own:
//   node --experimental-strip-types scripts/spsa-poc.ts --traffic 50000 --train 3101 --winnow 3111 --iterations 40 --stability 20 --test 3121 --against docs/spsa-poc-steps.json --out docs/spsa-poc-50000.json
// Saves as it goes, so a stopped run picks up where it was.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { DEFAULT_CONFIG, type SimConfig } from '../src/sim/config.ts';
import { PARAMS, startParams, type Params } from '../src/sim/params.ts';

interface Job { p: Params; seed: number; ops: number; level?: string; crews?: SimConfig['crews']; weeklyMoves?: number }
type Kinds = Record<'QC' | 'RTG' | 'TRUCK', number>;
interface Result { mph: number; rolled: number; digs: number; inv: number; late: number; moves: number; wait: Kinds; idle: Kinds; hours: Record<string, number>; queue?: number; queued?: number }

const arg = (name: string, or: string) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : or);
const TRAFFIC = Number(arg('traffic', '30000'));
const TUNED = ['trucksPerQc', 'rtgsPerQc', 'rtgChange', 'rehandleStack', 'yardDistance', 'mixedStack', 'rtgDelay', 'quayDistance'];
const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);
const TRAIN = range(Number(arg('train', '3001')), 4);
const WINNOW = range(Number(arg('winnow', '3011')), 10);
const TEST = range(Number(arg('test', '3021')), 10);
const STARTS = 5;
const ITERATIONS = Number(arg('iterations', '20'));
const ALPHA = 0.602;
const GAMMA = 0.101;
/** Spall's A: 10% of the iterations by the book. A larger one makes the steps shrink more slowly; the first move stays the same. */
const A = Number(arg('stability', String(0.1 * ITERATIONS)));
const C = 0.3;
const FIRST_MOVE = 0.1;
const file = arg('out', 'docs/spsa-poc.json');

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const unproductive = (r: Result) => (['QC waiting', 'QC idle', 'RTG waiting', 'RTG idle', 'RTG driving', 'TRUCK waiting', 'TRUCK idle'].reduce((t, k) => t + (r.hours[k] ?? 0), 0) * 1000) / r.moves;
/** When the terminal jams and no vessel leaves, there is no share of late vessels (NaN, or null once saved): every vessel counts as late. */
const late = (r: Result) => (Number.isFinite(r.late) ? r.late : 1);
const combined = (r: Result) => unproductive(r) + 3 * 100 * late(r) + r.rolled / 10 + 10 * Math.max(0, 100 * r.inv - 3);
const score = (r: Result) => combined(r) + 100 * r.digs;
const loss = (r: Result) => Math.log(score(r));

const RULES = PARAMS.filter((p) => !p.limit).map((p) => {
  const [a, b] = [Math.min(...p.ladder), Math.max(...p.ladder)];
  return { key: p.key as string, a, b, scale: p.unit === 'trucks' ? 'linear' : a > 0 ? 'log' : 'square' };
});
const CREWS = [{ key: 'trucksPerQc', a: 2, b: 8, scale: 'linear' }, { key: 'rtgsPerQc', a: 0.5, b: 3, scale: 'linear' }];
const DIALS = [...RULES, ...CREWS];
const toValue = (d: (typeof RULES)[number], u: number) => (d.scale === 'log' ? d.a * (d.b / d.a) ** u : d.scale === 'square' ? d.b * u * u : d.a + (d.b - d.a) * u);
const hand = JSON.parse(readFileSync('docs/spsa-weight.json', 'utf8')).start.u as number[];
/** The dials that SPSA turns. The others keep the original defaults. */
const TURNED = TUNED.map((k) => DIALS.find((d) => d.key === k)!);
const toJob = (u: number[], tuned = TUNED): Pick<Job, 'p' | 'crews'> => {
  const v: Record<string, number> = { trucksPerQc: 6, rtgsPerQc: 2, ...Object.fromEntries(RULES.map((d, i) => [d.key, toValue(d, hand[i])])) };
  TURNED.forEach((d, i) => { if (tuned.includes(d.key)) v[d.key] = toValue(d, u[i]); });
  const { trucksPerQc: trucks, rtgsPerQc: rtgs, ...rules } = v;
  return { p: { ...startParams(), ...rules } as Params, crews: { ...DEFAULT_CONFIG.crews, perQc: { trucks, rtgs } } };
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


/** One iteration: 4 pairs, each with its own signs. */
interface Iteration { signs: number[][]; results: Result[][] }
interface Data {
  dials: typeof DIALS; fixed: Params; scenarios: Record<'train' | 'winnow' | 'test', number[]>;
  gains?: { a: number; c: number; A: number; alpha: number; gamma: number; meanFirstGradient: number };
  trials: Iteration[]; runs: { path: number[][]; steps: Iteration[] }[];
  winnow: Record<string, Result[]>; test: Record<string, Result[]>; winner?: number;
}
const t0 = performance.now();
const say = (s: string) => console.log(`${((performance.now() - t0) / 60000).toFixed(1)} min  ${s}`);
const draw = random(1012027);
const data: Data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {
  dials: TURNED, fixed: toJob([], []).p, scenarios: { train: TRAIN, winnow: WINNOW, test: TEST }, trials: [],
  runs: Array.from({ length: STARTS }, () => ({ path: [TURNED.map(() => draw())], steps: [] })), winnow: {}, test: {},
};
const save = () => (writeFileSync(`${file}.tmp`, JSON.stringify(data)), renameSync(`${file}.tmp`, file));

/** The random events are new in every iteration and the same for all starts. */
const measure = async (u: number[], c: number, rnd: () => number, ops: number): Promise<Iteration> => {
  const signs = TRAIN.map(() => TURNED.map(() => (rnd() < 0.5 ? -1 : 1)));
  const results = await Promise.all(TRAIN.map((seed, s) => run([1, -1].map((side) => ({ ...toJob(u.map((x, i) => clamp(x + side * c * signs[s][i]))), seed, ops: ops + s, weeklyMoves: TRAFFIC })))));
  return { signs, results };
};
const gradient = (s: Iteration, c: number) => TURNED.map((_, i) => mean(s.results.map(([up, down], j) => (loss(up) - loss(down)) / (2 * c * s.signs[j][i]))));
const check = async (into: Record<string, Result[]>, name: string, job: Pick<Job, 'p' | 'crews'>, seeds: number[]) => {
  into[name] ??= await run(seeds.map((seed) => ({ ...job, seed, ops: seed, weeklyMoves: TRAFFIC })));
  save();
  say(`${seeds === WINNOW ? 'winnow' : 'test'} ${name}: score ${mean(into[name].map(score)).toFixed(0)}`);
};

if (!data.gains) {
  data.trials = await Promise.all(data.runs.map((r, s) => measure(r.path[0], C, random(7000 + s), 50_000)));
  const g = mean(data.trials.flatMap((t) => gradient(t, C).map(Math.abs)));
  data.gains = { a: (FIRST_MOVE * (A + 1) ** ALPHA) / g, c: C, A, alpha: ALPHA, gamma: GAMMA, meanFirstGradient: g };
  save();
}
const { a: gain } = data.gains;
say(`gains ${JSON.stringify(data.gains)}`);
await Promise.all(data.runs.map(async (r, s) => {
  const rnd = random(9000 + s);
  for (let k = 0; k < r.steps.length; k++) for (let i = 0; i < TRAIN.length * TURNED.length; i++) rnd();
  for (let k = r.steps.length; k < ITERATIONS; k++) {
    const c = C / (k + 1) ** GAMMA;
    const step = await measure(r.path[k], c, rnd, 20_000 + 10 * k);
    const g = gradient(step, c);
    r.path.push(r.path[k].map((x, i) => clamp(x - (gain / (A + k + 1) ** ALPHA) * g[i])));
    r.steps.push(step);
    save();
    if ((k + 1) % 10 === 0) say(`start ${s + 1} iteration ${k + 1}: score ${mean(step.results.flat().map(score)).toFixed(0)}, ${TURNED.map((d, i) => `${d.key} ${toValue(d, r.path[k + 1][i]).toFixed(1)}`).join(', ')}`);
  }
}));
const ends = data.runs.map((r) => r.path[ITERATIONS]);
await Promise.all([...ends.map((u, i) => check(data.winnow, `set ${i + 1}`, toJob(u), WINNOW)), check(data.winnow, 'hand 6+2', toJob([], []), WINNOW)]);
const scores = ends.map((_, i) => mean(data.winnow[`set ${i + 1}`].map(score)));
data.winner = scores.indexOf(Math.min(...scores)) + 1;
say(`the winner is set ${data.winner}`);
await Promise.all([
  ...ends.map((u, i) => check(data.test, `set ${i + 1}`, toJob(u), TEST)),
  check(data.test, 'hand 6+2', toJob([], []), TEST),
  check(data.test, 'hand, crews of the winner', toJob(ends[data.winner - 1], ['trucksPerQc', 'rtgsPerQc']), TEST),
]);
if (arg('against', '')) {
  const before: Data = JSON.parse(readFileSync(arg('against', ''), 'utf8'));
  await check(data.test, 'winner before', toJob(before.runs[before.winner! - 1].path.at(-1)!), TEST);
}
for (const w of workers) void w.terminate();
say('DONE');
