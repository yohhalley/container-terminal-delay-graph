// Real stacks: which box is on which in every bay, so taking out a buried box costs rehandles. Boxes of the
// same vessel call, port of discharge and weight class are interchangeable: any of them fills the same slot
// on board, so they never have to be moved for each other.

import { Rng } from './config.ts';
import { WEIGHT_RANK } from './cargo.ts';
import type { Params } from './params.ts';
import type { Block, Container, Visit } from './model.ts';

/** A box, or null for one of the unrelated boxes the yard holds at the start. */
type Slot = Container | null;
type Stack = Slot[];

/** Kinds of box whose stack options are kept. */
const KNOWN_MAX = 80;

/** Whether a stack is empty, weight classes of difference, whether it holds other cargo, and how many of its boxes leave earlier. */
export interface StackFit {
  /** Same number for the same kind of stack. */
  kind: number;
  empty: number;
  weight: number;
  mixed: number;
  rehandle: number;
}

const sameGroup = (a: Container, b: Container) => a.to !== null && a.to === b.to && a.pod === b.pod && a.weightClass === b.weightClass;

export class StackYard {
  private bays = new Map<string, Stack[]>();
  /** Counts the changes to each bay; a block's bays start at first. */
  private version: Int32Array;
  private first = new Map<Block, number>();
  private known = new Map<string, { version: Int32Array; fits: StackFit[][] }>();
  private calls: Map<string, Visit>;
  private tiers: number;
  private rng: Rng;
  /** The stack penalties in force. Null: boxes go on any stack with room (today's rules). */
  weights: Pick<Params, 'emptyStack' | 'weightStack' | 'mixedStack' | 'rehandleStack'> | null = null;

  constructor(blocks: Block[], containers: Container[], calls: Map<string, Visit>, rows: number, tiers: number, rng: Rng) {
    this.calls = calls;
    this.tiers = tiers;
    this.rng = rng;
    let bayCount = 0;
    for (const b of blocks) {
      this.first.set(b, bayCount);
      bayCount += b.bayCount.length;
    }
    this.version = new Int32Array(bayCount);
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

  /** What putting box c on this stack would mean, for the stack penalties. All zero on its own group. */
  private fit(stack: Stack, c: Container): StackFit {
    const f: StackFit = { kind: 0, empty: 0, weight: 0, mixed: 0, rehandle: 0 };
    if (!stack.length) f.empty = 1;
    for (const x of stack) {
      if (x && sameGroup(x, c)) continue;
      if (x && c.to && x.to === c.to && x.pod === c.pod) {
        // Within a port the heavy boxes load first, so a lighter box on top is in the way.
        const d = WEIGHT_RANK[x.weightClass] - WEIGHT_RANK[c.weightClass];
        f.weight = Math.max(f.weight, d > 0 ? d : -d / 2);
      } else if (this.leaves(x) < this.leaves(c)) f.rehandle++;
      else f.mixed = 1;
    }
    f.kind = f.empty + 2 * f.mixed + 4 * (2 * f.weight) + 32 * f.rehandle;
    return f;
  }

  private cost(f: StackFit): number {
    const w = this.weights!;
    return w.emptyStack * f.empty + w.weightStack * f.weight + w.mixedStack * f.mixed + w.rehandleStack * f.rehandle;
  }

  /**
   * The kinds of stack with room each bay offers this box, by block and bay. Kept per kind of box until the bay
   * changes, since most bays don't between two boxes: this is asked for every bay of the yard on every box.
   */
  fits(c: Container): (b: Block, bay: number) => StackFit[] {
    const group = `${c.to}/${c.pod}/${c.weightClass}`;
    let known = this.known.get(group);
    if (!known) {
      known = { version: new Int32Array(this.version.length).fill(-1), fits: [] };
      // The kind of box not asked for the longest goes: vessels leave, and this must not grow with the run.
      if (this.known.size >= KNOWN_MAX) this.known.delete(this.known.keys().next().value!);
    } else this.known.delete(group);
    this.known.set(group, known);
    const { version, fits } = known;
    return (b, bay) => {
      const i = this.first.get(b)! + bay;
      if (version[i] === this.version[i]) return fits[i];
      const out: StackFit[] = [];
      for (const s of this.bays.get(this.key(b, bay))!) {
        if (s.length >= this.tiers) continue;
        const f = this.fit(s, c);
        if (!out.some((x) => x.kind === f.kind)) out.push(f);
      }
      version[i] = this.version[i];
      return (fits[i] = out);
    };
  }

  private place(stacks: Stack[], c: Slot, not?: Stack): void {
    let best: Stack | null = null;
    let bestCost = Infinity;
    for (const s of stacks) {
      if (s === not || s.length >= this.tiers) continue;
      const cost = this.weights && c ? this.cost(this.fit(s, c)) + this.rng.next() * 2 : this.rng.next();
      if (cost < bestCost) {
        bestCost = cost;
        best = s;
      }
    }
    (best ?? not ?? stacks[0]).push(c);
  }

  put(b: Block, bay: number, c: Container): void {
    this.version[this.first.get(b)! + bay]++;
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
    this.version[this.first.get(b)! + bay]++;
    const above = s.splice(s.indexOf(c));
    above.shift();
    const moved = above.filter((x) => !x || !sameGroup(x, c));
    s.push(...above.filter((x) => x && sameGroup(x, c)));
    for (const x of moved.reverse()) this.place(stacks, x, s);
    return moved.length;
  }
}
