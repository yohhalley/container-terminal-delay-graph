// SPSA by the book: the basic algorithm of J. C. Spall, "Implementation of the Simultaneous Perturbation Algorithm for
// Stochastic Optimization", IEEE Transactions on Aerospace and Electronic Systems 34(3), 1998, with his guidelines for the gains.
//
//   node --experimental-strip-types scripts/spsa-book.ts [--out docs/spsa-book.json] [--workers 8]
//
// Same five random starts, terminals, score and checks as scripts/spsa.ts, and the same 160 tuning runs per start, but one pair
// of runs per iteration over 80 iterations, no averaging of pairs, and the last iterate is the result.
//   a_k = a / (A + k + 1)^0.602   c_k = c / (k + 1)^0.101   A = 10% of the iterations
//   c = standard deviation of the score at the random starts and along the first tuning (docs/spsa-weight.json): 0.30
//   a = so that the first updates move a dial by about 0.1, from 4 trial gradients at every start (not used for tuning)
// Dials run from 0 to 1 and are held in that range, both when nudged and when updated. Both runs of a pair share their random events.
// Results are written after every iteration, so a stopped run picks up where it was.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { PARAMS, startParams, type Params } from '../src/sim/params.ts';

interface Job { p: Params; seed: number; ops: number }
interface Result { mph: number; rolled: number; inv: number; [key: string]: unknown }

const ITERATIONS = 80;
const ALPHA = 0.602;
const GAMMA = 0.101;
const A = 0.1 * ITERATIONS;
const C = 0.3;
const FIRST_MOVE = 0.1;
const TRIALS = 4;
const CHECKED = [0, 8, 20, 40, 60, 80];
const HELD_OUT = [61, 73, 88, 97];
const LUCK = [901, 902, 903, 904];

const DIALS = PARAMS.filter((p) => !p.limit).map((p) => {
  const [a, b] = [Math.min(...p.ladder), Math.max(...p.ladder)];
  return { key: p.key, a, b, scale: p.unit === 'trucks' ? 'linear' : a > 0 ? 'log' : 'square' };
});
const toValue = (d: (typeof DIALS)[number], u: number) => (d.scale === 'log' ? d.a * (d.b / d.a) ** u : d.scale === 'square' ? d.b * u * u : d.a + (d.b - d.a) * u);
const toParams = (u: number[]): Params => ({ ...startParams(), ...Object.fromEntries(DIALS.map((d, i) => [d.key, toValue(d, u[i])])) });
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const loss = (r: Result) => -(r.mph - r.rolled / 100 - 40 * r.inv);

/** The generator of scripts/spsa.ts, so that the random starts are the same. */
function random(s: number): () => number {
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const arg = (name: string, or: string) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : or);
const file = arg('out', 'docs/spsa-book.json');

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

/** As in docs/spsa.json, where an iteration can hold several pairs; here it is always one. */
interface Iteration { signs: number[][]; results: Result[] }
interface Run { seed: number; path: number[][]; steps: Iteration[]; final?: number[]; at?: number[]; own?: Result[][]; other?: Result[][] }
interface Data {
  dials: typeof DIALS; heldOut: number[]; luck: number[];
  gains: { a: number; c: number; A: number; alpha: number; gamma: number; firstMove: number; meanFirstGradient: number };
  trials: Iteration[][]; runs: Run[]; start?: unknown; cross?: Result[][][];
}
const draw = random(29122026);
const starts = Array.from({ length: 5 }, () => ({ seed: 1000 + Math.floor(draw() * 9000), u: DIALS.map(() => draw()) }));
const save = (d: Data) => (writeFileSync(`${file}.tmp`, JSON.stringify(d)), renameSync(`${file}.tmp`, file));
const t0 = performance.now();
const say = (s: string) => console.log(`${((performance.now() - t0) / 60000).toFixed(1)} min  ${s}`);

const flips = (rnd: () => number) => DIALS.map(() => (rnd() < 0.5 ? -1 : 1));
const measure = (u: number[], signs: number[], c: number, seed: number, ops: number) =>
  run([1, -1].map((side) => ({ p: toParams(u.map((x, i) => clamp(x + side * c * signs[i]))), seed, ops })));
const gradient = (s: Iteration, c: number) => s.signs[0].map((d) => (loss(s.results[0]) - loss(s.results[1])) / (2 * c * d));

let data: Data;
if (existsSync(file)) data = JSON.parse(readFileSync(file, 'utf8'));
else {
  const trials = await Promise.all(
    starts.map(({ seed, u }, s) => {
      const rnd = random(8000 + s);
      return Promise.all(Array.from({ length: TRIALS }, async (_, j) => {
        const signs = flips(rnd);
        return { signs: [signs], results: await measure(u, signs, C, seed, 50_000 + s * 100 + j) };
      }));
    }),
  );
  const g = mean(trials.flat().map((t) => Math.abs(gradient(t, C)[0])));
  const a = (FIRST_MOVE * (A + 1) ** ALPHA) / g;
  data = { dials: DIALS, heldOut: HELD_OUT, luck: LUCK, gains: { a, c: C, A, alpha: ALPHA, gamma: GAMMA, firstMove: FIRST_MOVE, meanFirstGradient: g }, trials, runs: starts.map(({ seed, u }) => ({ seed, path: [u], steps: [] })) };
  save(data);
}
say(`gains ${JSON.stringify(data.gains)}`);

await Promise.all(
  data.runs.map(async (r, s) => {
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
      save(data);
      if ((k + 1) % 10 === 0) say(`start ${s + 1} (terminal ${r.seed}) iteration ${k + 1}: loss ${mean(r.steps.slice(-10).flatMap((x) => x.results.map(loss))).toFixed(2)} on average over the last 10`);
    }
    if (r.other) return;
    const at = CHECKED.map((k) => r.path[k]);
    const out = await run(at.flatMap((u) => [...LUCK.map((ops) => ({ p: toParams(u), seed: r.seed, ops })), ...HELD_OUT.map((seed) => ({ p: toParams(u), seed, ops: seed }))]));
    r.final = r.path[ITERATIONS];
    r.at = CHECKED;
    r.own = at.map((_, i) => out.slice(i * 8, i * 8 + 4));
    r.other = at.map((_, i) => out.slice(i * 8 + 4, i * 8 + 8));
    save(data);
    say(`start ${s + 1} score on its own terminal ${r.own.map((x) => (-mean(x.map(loss))).toFixed(1)).join(' ')} | on the testing terminals ${r.other.map((x) => (-mean(x.map(loss))).toFixed(1)).join(' ')}`);
  }),
);
if (!data.cross) {
  const out = await run(data.runs.flatMap((r) => starts.flatMap((s) => LUCK.slice(0, 2).map((ops) => ({ p: toParams(r.path[ITERATIONS]), seed: s.seed, ops })))));
  data.cross = data.runs.map((_, i) => starts.map((_, j) => out.slice((i * 5 + j) * 2, (i * 5 + j) * 2 + 2)));
  save(data);
}
// The default values before any tuning, run on the same terminals by scripts/spsa.ts.
data.start ??= JSON.parse(readFileSync('docs/spsa-weight.json', 'utf8')).start;
save(data);
for (const w of workers) void w.terminate();
say('DONE');
