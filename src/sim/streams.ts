// Independent random streams for disruptions. The main generator drives operations (slot choice, handling
// times, routing jitter), so anything that changes operations, like a different decision in a "what if"
// run, changes its draws. Disruptions draw from their own streams instead, keyed by the seed, the kind of
// disruption and what it happens to (a machine, a vessel visit, the weather), so the same breakdowns,
// storms and bad stowage plans are drawn whatever the terminal does about them. Their timing can still move:
// a breakdown starts at a decision point and the next is due from the end of the repair (see simulation.md). That is also what makes the
// disruption log a fair answer key.

import { Rng } from './config.ts';

/** FNV-1a over the key parts, mixed with the seed. */
function hash(seed: number, parts: string[]): number {
  let h = (2166136261 ^ seed) >>> 0;
  for (const p of parts) {
    for (let i = 0; i < p.length; i++) h = Math.imul(h ^ p.charCodeAt(i), 16777619) >>> 0;
    h = Math.imul(h ^ 0x2f, 16777619) >>> 0;
  }
  return h;
}

export function stream(seed: number, ...key: string[]): Rng {
  return new Rng(hash(seed, key));
}
