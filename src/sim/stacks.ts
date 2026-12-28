// Real stacks: which box is on which in every bay, so taking out a buried box costs rehandles. Boxes of the
// same vessel call, port of discharge and weight class are interchangeable: any of them fills the same slot
// on board, so they never have to be moved for each other.

import { Rng } from './config.ts';
import { WEIGHT_RANK } from './cargo.ts';
import type { Block, Container, Visit } from './model.ts';

/** A box, or null for one of the unrelated boxes the yard holds at the start. */
type Slot = Container | null;
type Stack = Slot[];

const sameGroup = (a: Container, b: Container) => a.to !== null && a.to === b.to && a.pod === b.pod && a.weightClass === b.weightClass;

export class StackYard {
  private bays = new Map<string, Stack[]>();
  private calls: Map<string, Visit>;
  private tiers: number;
  private rng: Rng;
  /** Off: boxes go on any stack with room (today's rules). On: by who leaves first. */
  private planned: boolean;

  constructor(blocks: Block[], containers: Container[], calls: Map<string, Visit>, rows: number, tiers: number, rng: Rng, planned: boolean) {
    this.calls = calls;
    this.tiers = tiers;
    this.rng = rng;
    this.planned = planned;
    const known = new Map<string, Container[]>();
    for (const c of containers) {
      if (c.loc !== 'yard' || !c.block) continue;
      const k = this.key(c.block, c.bay);
      const list = known.get(k);
      if (list) list.push(c);
      else known.set(k, [c]);
    }
    for (const b of blocks)
      b.bayCount.forEach((n, bay) => {
        const real = known.get(this.key(b, bay)) ?? [];
        const stacks: Stack[] = Array.from({ length: rows }, () => []);
        const all: Slot[] = rng.shuffle([...new Array<Slot>(Math.max(0, n - real.length)).fill(null), ...real]);
        for (const c of all) rng.pick(stacks.filter((s) => s.length < tiers)).push(c);
        this.bays.set(this.key(b, bay), stacks);
      });
  }

  private key(b: Block, bay: number): string {
    return `${b.id}/${bay}`;
  }

  private leaves(c: Slot): number {
    return c && c.to ? (this.calls.get(c.to)?.scheduledArrival ?? Infinity) : Infinity;
  }

  /** How likely box c on this stack causes a rehandle: near 0 on its own group, over 1.5 on a box that leaves earlier. */
  private stackCost(stack: Stack, c: Container): number {
    if (!stack.length) return 0.25;
    if (stack.every((x) => x && sameGroup(x, c))) return 0.02 * stack.length;
    let worst = 0;
    let digs = 0;
    for (const x of stack) {
      let v = 0.4;
      if (x && c.to && x.to === c.to) {
        // Same vessel: within a port the heavy boxes load first, so a heavier box may sit on a lighter one.
        if (x.pod !== c.pod) v = 0.6;
        else v = WEIGHT_RANK[x.weightClass] <= WEIGHT_RANK[c.weightClass] ? 0.3 : 0.9;
      } else if (this.leaves(x) < this.leaves(c)) {
        v = 1.5;
        digs++;
      }
      worst = Math.max(worst, v);
    }
    return worst + 0.1 * digs;
  }

  /** The best stack cost a bay offers this box, for choosing the bay. */
  bayCost(b: Block, bay: number, c: Container): number {
    let best = 3;
    for (const s of this.bays.get(this.key(b, bay))!) if (s.length < this.tiers) best = Math.min(best, this.stackCost(s, c));
    return best;
  }

  private place(stacks: Stack[], c: Slot, not?: Stack): void {
    let best: Stack | null = null;
    let bestCost = Infinity;
    for (const s of stacks) {
      if (s === not || s.length >= this.tiers) continue;
      const cost = this.planned && c ? this.stackCost(s, c) + this.rng.next() * 0.02 : this.rng.next();
      if (cost < bestCost) {
        bestCost = cost;
        best = s;
      }
    }
    (best ?? not ?? stacks[0]).push(c);
  }

  put(b: Block, bay: number, c: Container): void {
    this.place(this.bays.get(this.key(b, bay))!, c);
  }

  /** How many boxes would have to move to take this one out. */
  digs(b: Block, bay: number, c: Container): number {
    const s = this.bays.get(this.key(b, bay))!.find((x) => x.includes(c));
    return s ? s.slice(s.indexOf(c) + 1).filter((x) => !x || !sameGroup(x, c)).length : 0;
  }

  /** Take a box out: the boxes above it that are not of its group move to other stacks in the bay. Returns how many. */
  take(b: Block, bay: number, c: Container): number {
    const stacks = this.bays.get(this.key(b, bay))!;
    const s = stacks.find((x) => x.includes(c));
    if (!s) return 0;
    const above = s.splice(s.indexOf(c));
    above.shift();
    const moved = above.filter((x) => !x || !sameGroup(x, c));
    s.push(...above.filter((x) => x && sameGroup(x, c)));
    for (const x of moved.reverse()) this.place(stacks, x, s);
    return moved.length;
  }
}
