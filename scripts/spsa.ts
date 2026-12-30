// Tunes the settings of the scored rules with SPSA, from random settings on random simulated terminals.
//
//   node --experimental-strip-types scripts/spsa.ts [--out docs/spsa.json] [--workers 4] [--starts 5] [--steps 20] [--inversions 40] [--target score]
//
// Each start draws a terminal (seed) and a value for every setting that may be tuned, then takes SPSA steps on
// that terminal alone: 4 mirrored pairs of 16-day runs per step, every pair with its own operational luck. The
// score is quay crane moves per hour over days 8 to 16, less 1 for every 100 boxes left behind and
// less 1 for every 2.5% of boxes loaded onto a lighter one (docs/spsa.json was made with --inversions 0). Stowage limits keep
// their start values, because the score does not see what loosening them costs. Results are written after every
// step, so a stopped run picks up where it was.
//
// --target picks what counts as better, on its own: waiting (share of crewed time that quay cranes, RTGs and trucks
// spend waiting or idle, the three shares averaged), mph, or missed (boxes left behind). The default is the score above.
// Every run records all of them, so each target can be judged on the others.
// Checks use luck and terminals that tuning never saw.
//
// --book runs plain SPSA as published: one mirrored pair per step, 80 steps unless --steps says otherwise, and the last
// step is the answer. The gains follow Spall's guidelines (gainsSPSA, https://www.jhuapl.edu/ISSO/PDF-txt/Txt-Cp7/gainsSPSA.txt):
// alpha 0.602, gamma 0.101, A a tenth of the steps, c near the spread of the score between runs that differ only in luck
// (0.1 to 0.3 here), and a such that the first moves are about --move (0.1) of a dial. SLOPE is the average size of the
// first slopes in docs/spsa.json. Pair number n has the same coins and luck as pair number n of the default run.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { PARAMS, startParams, type Params } from '../src/sim/params.ts';
import { scenarioConfig } from '../src/sim/scenarios.ts';
import type { EqKind } from '../src/sim/model.ts';
import { Terminal } from '../src/sim/terminal.ts';
import { score } from '../src/sim/tuning.ts';

const DAY = 86400;
interface Job { p: Params; seed: number; ops: number }
interface Result {
  mph: number; rolled: number; digs: number; inv: number;
  /** Shares of crewed time spent waiting for something, and with nothing to do. */
  wait: Record<EqKind, number>; idle: Record<EqKind, number>;
  /** Hours a vessel stayed past the length of its berth window, on average, and the share that did. */
  over: number; late: number; moves: number;
}

/** Settings are tuned as dials from 0 to 1 over the range the search tries. */
const DIALS = PARAMS.filter((p) => !p.limit).map((p) => {
  const [a, b] = [Math.min(...p.ladder), Math.max(...p.ladder)];
  const scale = p.unit === 'trucks' ? 'linear' : a > 0 ? 'log' : 'square';
  return { key: p.key, a, b, scale };
});
const toValue = (d: (typeof DIALS)[number], u: number) => (d.scale === 'log' ? d.a * (d.b / d.a) ** u : d.scale === 'square' ? d.b * u * u : d.a + (d.b - d.a) * u);
const toDial = (d: (typeof DIALS)[number], x: number) => (d.scale === 'log' ? Math.log(x / d.a) / Math.log(d.b / d.a) : d.scale === 'square' ? Math.sqrt(x / d.b) : (x - d.a) / (d.b - d.a));
const toParams = (u: number[]): Params => ({ ...startParams(), ...Object.fromEntries(DIALS.map((d, i) => [d.key, toValue(d, u[i])])) });

function simulate({ p, seed, ops }: Job): Result {
  const sim = new Terminal({ ...scenarioConfig('grounded', seed, 2), opsSeed: ops, policy: { rules: 'scored', stacks: true, start: p, changes: [] } });
  // Neither what steers decisions nor the slow-order alarms change what happens, and a run is faster without them.
  sim.policy!.measure = false;
  Object.assign(sim, { scheduleOrderAlarm: () => {} });
  sim.advanceTo(16 * DAY);
  const s = score(sim, 8 * DAY);
  const r = (x: number) => Math.round(x * 1e4) / 1e4;
  const from = 8 * DAY;
  const wait = { QC: 0, RTG: 0, TRUCK: 0 };
  const idle = { QC: 0, RTG: 0, TRUCK: 0 };
  const crewed = { QC: 0, RTG: 0, TRUCK: 0 };
  for (const eq of [...sim.qcs, ...sim.rtgs, ...sim.trucks]) {
    for (const a of sim.eqActivity.get(eq.id) ?? []) {
      const s = Math.min(a.end ?? sim.now, sim.now) - Math.max(a.start, from);
      // Broken, refuelling, handover and no crew are not up to the rules. A quay crane has a gang only with a vessel.
      if (s <= 0 || !['working', 'driving', 'waiting', 'idle'].includes(a.state)) continue;
      if (eq.kind === 'QC' && a.state === 'idle' && a.reason !== 'vessel finished') continue;
      crewed[eq.kind] += s;
      if (a.state === 'waiting') wait[eq.kind] += s;
      if (a.state === 'idle') idle[eq.kind] += s;
    }
  }
  const share = (x: Record<EqKind, number>) => ({ QC: r(x.QC / crewed.QC), RTG: r(x.RTG / crewed.RTG), TRUCK: r(x.TRUCK / crewed.TRUCK) });
  const left = sim.visits.filter((v) => v.berthedAt !== null && v.departedAt !== null && v.departedAt > from);
  const over = left.map((v) => Math.max(0, v.departedAt! - v.berthedAt! - (v.scheduledDeparture - v.scheduledArrival)) / 3600);
  return {
    mph: r(s.mph), rolled: s.rolled, digs: r(s.digsPerPick), inv: r(s.inversions), wait: share(wait), idle: share(idle),
    over: r(mean(over)), late: r(over.filter((h) => h > 0).length / over.length), moves: s.moves,
  };
}

function random(s: number): () => number {
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const clamp = (x: number) => Math.min(1, Math.max(0, x));
/** Moves per hour lost for a full share of boxes loaded onto a lighter one: 40 makes every 2.5% cost 1. 0 leaves them out. */
const INVERSIONS = process.argv.includes('--inversions') ? Number(process.argv[process.argv.indexOf('--inversions') + 1]) : 40;
const TARGET = process.argv.includes('--target') ? process.argv[process.argv.indexOf('--target') + 1] : 'score';
const lost = (r: Result) => (r.wait.QC + r.idle.QC + r.wait.RTG + r.idle.RTG + r.wait.TRUCK + r.idle.TRUCK) / 3;
/** Higher is better. Factors bring the targets to about the same spread, so that SPSA's steps are of similar size. */
const GOALS: Record<string, (r: Result) => number> = {
  score: (r) => r.mph - r.rolled / 100 - INVERSIONS * r.inv,
  mph: (r) => 1.3 * r.mph,
  missed: (r) => -r.rolled / 18,
  waiting: (r) => -90 * lost(r),
};
const goal = GOALS[TARGET];

async function main(): Promise<void> {
  const arg = (name: string, or: string) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : or);
  const file = arg('out', 'docs/spsa.json');
  const STARTS = Number(arg('starts', '5'));
  const BOOK = process.argv.includes('--book');
  const STEPS = Number(arg('steps', BOOK ? '80' : '20'));
  const PAIRS = BOOK ? 1 : 4;
  const [ALPHA, GAMMA, C, SLOPE] = [0.602, 0.101, 0.15, 5.155];
  const A = BOOK ? STEPS / 10 : 3;
  const GAIN = BOOK ? (Number(arg('move', '0.1')) * (A + 1) ** ALPHA) / SLOPE : 0.1 * 4 ** ALPHA;
  const workers = Array.from({ length: Number(arg('workers', String(Math.max(1, availableParallelism() - 2)))) }, () => new Worker(new URL(import.meta.url)));
  const free = [...workers];
  const queue: ((w: Worker) => void)[] = [];
  const run = (jobs: Job[]): Promise<Result[]> =>
    Promise.all(
      jobs.map(async (job) => {
        const w = free.pop() ?? (await new Promise<Worker>((resolve) => queue.push(resolve)));
        const r = await new Promise<Result>((resolve, reject) => {
          w.once('error', reject);
          w.once('message', (r) => (w.removeListener('error', reject), resolve(r)));
          w.postMessage(job);
        });
        const waiting = queue.shift();
        if (waiting) waiting(w);
        else free.push(w);
        return r;
      }),
    );

  const HELD_OUT = [61, 73, 88, 97];
  const LUCK = [901, 902, 903, 904];
  const draw = random(29122026);
  const starts = Array.from({ length: STARTS }, () => ({ seed: 1000 + Math.floor(draw() * 9000), u: DIALS.map(() => draw()) }));
  interface Run { seed: number; path: number[][]; steps: { signs: number[][]; results: Result[] }[]; final?: number[]; at?: number[]; own?: Result[][]; other?: Result[][] }
  const data: { dials: typeof DIALS; heldOut: number[]; luck: number[]; runs: Run[]; start?: { u: number[]; own: Result[][]; other: Result[] }; cross?: Result[][][] } = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { dials: DIALS, heldOut: HELD_OUT, luck: LUCK, runs: [] };
  const save = () => {
    writeFileSync(`${file}.tmp`, JSON.stringify(data));
    renameSync(`${file}.tmp`, file);
  };
  const ownJobs = (u: number[], seed: number): Job[] => LUCK.map((ops) => ({ p: toParams(u), seed, ops }));
  const otherJobs = (u: number[]): Job[] => HELD_OUT.map((seed) => ({ p: toParams(u), seed, ops: seed }));
  const t0 = performance.now();
  const say = (s: string) => console.log(`${((performance.now() - t0) / 60000).toFixed(1)} min  ${s}`);

  if (!data.start) {
    const u = DIALS.map((d) => toDial(d, startParams()[d.key]));
    const r = await run([...starts.flatMap((s) => ownJobs(u, s.seed)), ...otherJobs(u)]);
    data.start = { u, own: starts.map((_, i) => r.slice(i * 4, i * 4 + 4)), other: r.slice(STARTS * 4) };
    save();
    say(`start values: ${data.start.own.map((x) => mean(x.map(goal)).toFixed(1)).join(' ')}, held out ${mean(data.start.other.map(goal)).toFixed(1)}`);
  }
  const tune = async (s: number) => {
    const { seed, u: first } = starts[s];
    const r = (data.runs[s] ??= { seed, path: [first], steps: [] });
    const rnd = random(7000 + s);
    for (let k = 0; k < STEPS; k++) {
      const u = r.path[k];
      const c = C / (k + 1) ** GAMMA;
      const a = GAIN / (k + 1 + A) ** ALPHA;
      const signs = Array.from({ length: PAIRS }, () => DIALS.map(() => (rnd() < 0.5 ? -1 : 1)));
      if (k < r.steps.length) continue;
      const at = signs.flatMap((d) => [1, -1].map((g) => u.map((x, i) => clamp(x + g * c * d[i]))));
      const results = await run(at.map((x, i) => ({ p: toParams(x), seed, ops: 10_000 + s * 1000 + k * PAIRS + (i >> 1) })));
      const slope = DIALS.map((_, i) =>
        mean(
          signs.map((_, j) => {
            const span = BOOK ? 2 * c * signs[j][i] : at[2 * j][i] - at[2 * j + 1][i];
            return Math.abs(span) < 1e-6 ? 0 : (goal(results[2 * j]) - goal(results[2 * j + 1])) / span;
          }),
        ),
      );
      r.path.push(u.map((x, i) => Math.round(clamp(x + a * slope[i]) * 1e5) / 1e5));
      r.steps.push({ signs, results });
      save();
      say(`start ${s + 1} (terminal ${seed}) step ${k + 1}: ${mean(results.map((x) => x.mph)).toFixed(2)} moves/h, ${mean(results.map((x) => x.rolled)).toFixed(0)} left behind`);
    }
    if (!r.other) {
      // By the book the last step is the end point. Otherwise it is the average of the last five, which evens out the last jumps.
      r.final = BOOK ? r.path[STEPS] : DIALS.map((_, i) => mean(r.path.slice(-5).map((p) => p[i])));
      r.at = [0, 0.1, 0.25, 0.5, 0.75, 1].map((x) => Math.round(x * STEPS));
      const points = [...r.at.map((k) => r.path[k]), r.final];
      const out = await run(points.flatMap((u) => [...ownJobs(u, seed), ...otherJobs(u)]));
      r.own = points.map((_, i) => out.slice(i * 8, i * 8 + 4));
      r.other = points.map((_, i) => out.slice(i * 8 + 4, i * 8 + 8));
      save();
      say(`start ${s + 1} own terminal ${r.own.map((x) => mean(x.map(goal)).toFixed(1)).join(' ')} | held out ${r.other.map((x) => mean(x.map(goal)).toFixed(1)).join(' ')}`);
    }
  };
  if (BOOK) await Promise.all(starts.map((_, s) => tune(s)));
  else for (let s = 0; s < STARTS; s++) await tune(s);
  if (!data.cross) {
    // Each start's end point on the other starts' terminals.
    const out = await run(data.runs.flatMap((r) => starts.flatMap((s) => ownJobs(r.final!, s.seed).slice(0, 2))));
    data.cross = data.runs.map((_, i) => starts.map((_, j) => out.slice((i * STARTS + j) * 2, (i * STARTS + j) * 2 + 2)));
    save();
    for (const row of data.cross) say(row.map((x) => mean(x.map(goal)).toFixed(1)).join(' '));
  }
  for (const w of workers) void w.terminate();
  say('DONE');
}

if (isMainThread) await main();
else parentPort!.on('message', (job: Job) => parentPort!.postMessage(simulate(job)));
