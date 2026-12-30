// Runs the end points of SPSA by the book and of the averaged version (docs/spsa-weight.json) on eight terminals used nowhere else (seeds 701 to 708).
//
//   node --experimental-strip-types scripts/spsa-check.ts [--workers 8]      writes docs/spsa-check.json

import { readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { startParams, type Params } from '../src/sim/params.ts';

interface Dial { key: string; a: number; b: number; scale: string }
interface Tuned { dials: Dial[]; start?: { u: number[] }; runs: { path: number[][]; final?: number[] }[] }
const read = (f: string): Tuned => JSON.parse(readFileSync(f, 'utf8'));
const book = read('docs/spsa-book.json');
const averaged = read('docs/spsa-weight.json');
const toValue = (d: Dial, u: number) => (d.scale === 'log' ? d.a * (d.b / d.a) ** u : d.scale === 'square' ? d.b * u * u : d.a + (d.b - d.a) * u);
const toParams = (u: number[]): Params => ({ ...startParams(), ...Object.fromEntries(book.dials.map((d, i) => [d.key, toValue(d, u[i])])) });
const mid = (us: number[][]) => us[0].map((_, i) => us.reduce((t, u) => t + u[i], 0) / us.length);

const ends = book.runs.map((r) => r.path.at(-1)!);
const sets: { name: string; p: Params }[] = [
  { name: 'Original defaults', p: toParams(averaged.start!.u) },
  { name: 'Current start values', p: startParams() },
  ...ends.map((u, i) => ({ name: `By the book, start ${i + 1}`, p: toParams(u) })),
  { name: 'By the book, average of five', p: toParams(mid(ends)) },
  ...averaged.runs.map((r, i) => ({ name: `Averaged pairs, start ${i + 1}`, p: toParams(r.final!) })),
];
const SEEDS = [701, 702, 703, 704, 705, 706, 707, 708];
const jobs = sets.flatMap((s) => SEEDS.map((seed) => ({ p: s.p, seed, ops: seed })));
const out: unknown[] = [];
let next = 0;
const n = process.argv.includes('--workers') ? Number(process.argv[process.argv.indexOf('--workers') + 1]) : Math.max(1, availableParallelism() - 2);
await Promise.all(Array.from({ length: n }, async () => {
  const w = new Worker(new URL('./spsa.ts', import.meta.url));
  while (next < jobs.length) {
    const i = next++;
    out[i] = await new Promise((resolve, reject) => (w.once('error', reject), w.once('message', resolve), w.postMessage(jobs[i])));
    w.removeAllListeners('error');
  }
  await w.terminate();
}));
writeFileSync('docs/spsa-check.json', JSON.stringify({ seeds: SEEDS, sets: sets.map((s, i) => ({ name: s.name, results: out.slice(i * 8, i * 8 + 8) })) }));
console.log('DONE');
