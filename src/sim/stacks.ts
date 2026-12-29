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
const KNOWN_MAX = 800;

/** Whether a stack is empty, weight classes of difference, whether it holds other cargo, and how many of its boxes leave earlier. */
export interface StackFit {
  /** Same number for the same kind of stack. */
  kind: number;
  empty: number;
  weight: number;
  mixed: number;
  rehandle: number;
}

export interface Offer {
  bay: number;
  /** Breaks ties: about the number of boxes in the bay. */
  tie: number;
  fit: StackFit;
}

const sameGroup = (a: Container, b: Container) => a.to !== null && a.to === b.to && a.pod === b.pod && a.weightClass === b.weightClass;

export class StackYard {
  /** The stacks of every bay, block after block (see first). */
  private bays: Stack[][] = [];
  /** One object per kind of stack. */
  private kinds: StackFit[] = [];
  /** Counts the changes to each bay; a block's bays start at first. */
  private version: Int32Array;
  private first = new Map<Block, number>();
  private known = new Map<string, { version: Int32Array; fits: StackFit[][]; blocks: Map<Block, { version: number; offers: Offer[] }> }>();
  private lists = new Map<string, StackFit[]>();
  private blockVersion = new Map<Block, number>();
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
        this.bays.push(stacks);
      });
  }

  private key(b: Block, bay: number): string {
    return `${b.id}/${bay}`;
  }

  private leaves(c: Slot): number {
    return c && c.to ? (this.calls.get(c.to)?.scheduledArrival ?? Infinity) : Infinity;
  }

  /** What putting box c on this stack would mean, for the stack penalties. All zero on its own group. */
  private fit(stack: Stack, c: Container, leaves = this.leaves(c)): StackFit {
    let weight = 0;
    let mixed = 0;
    let rehandle = 0;
    for (const x of stack) {
      if (x && c.to && x.to === c.to && x.pod === c.pod) {
        if (x.weightClass === c.weightClass) continue;
        // Within a port the heavy boxes load first, so a lighter box on top is in the way.
        const d = WEIGHT_RANK[x.weightClass] - WEIGHT_RANK[c.weightClass];
        weight = Math.max(weight, d > 0 ? d : -d / 2);
      } else if (this.leaves(x) < leaves) rehandle++;
      else mixed = 1;
    }
    const empty = stack.length ? 0 : 1;
    const kind = empty + 2 * mixed + 4 * (2 * weight) + 32 * rehandle;
    return (this.kinds[kind] ??= { kind, empty, weight, mixed, rehandle });
  }

  private cost(f: StackFit): number {
    const w = this.weights!;
    return w.emptyStack * f.empty + w.weightStack * f.weight + w.mixedStack * f.mixed + w.rehandleStack * f.rehandle;
  }

  /**
   * What a block offers this box: every kind of stack with room, each at the emptiest bay that has it, give or
   * take. Kept per kind of box until the block or bay changes: this is asked for the whole yard on every box.
   */
  offers(c: Container): (b: Block) => Offer[] {
    const group = `${c.to}/${c.pod}/${c.weightClass}`;
    let known = this.known.get(group);
    if (!known) {
      known = { blocks: new Map(), version: new Int32Array(this.version.length).fill(-1), fits: [] };
      // The kind of box not asked for the longest goes: vessels leave, and this must not grow with the run.
      if (this.known.size >= KNOWN_MAX) this.known.delete(this.known.keys().next().value!);
    } else this.known.delete(group);
    this.known.set(group, known);
    const { blocks, version, fits } = known;
    const leaves = this.leaves(c);
    const fitsOf = (i: number): StackFit[] => {
      if (version[i] === this.version[i]) return fits[i];
      const out: StackFit[] = [];
      for (const s of this.bays[i]) {
        if (s.length >= this.tiers) continue;
        const f = this.fit(s, c, leaves);
        if (!out.includes(f)) out.push(f);
      }
      // Few combinations exist, so every bay with the same one shares its list.
      let key = '';
      for (const f of out) key += `${f.kind},`;
      let list = this.lists.get(key);
      if (!list) this.lists.set(key, (list = out));
      version[i] = this.version[i];
      return (fits[i] = list);
    };
    return (b) => {
      const now = this.blockVersion.get(b) ?? 0;
      const last = blocks.get(b);
      if (last?.version === now) return last.offers;
      const first = this.first.get(b)!;
      const offers: Offer[] = [];
      const best: Offer[] = [];
      const { bayCount, capacityPerBay } = b;
      for (let bay = 0; bay < bayCount.length; bay++) {
        const n = bayCount[bay];
        if (n >= capacityPerBay) continue;
        // A fixed offset per bay, so boxes do not all go to the first of equal bays.
        const tie = n + ((bay * 7 + now) % 10);
        for (const fit of fitsOf(first + bay)) {
          const other = best[fit.kind];
          if (!other) offers.push((best[fit.kind] = { bay, tie, fit }));
          else if (tie < other.tie) {
            other.bay = bay;
            other.tie = tie;
          }
        }
      }
      blocks.set(b, { version: now, offers });
      return offers;
    };
  }

  /** The number of boxes in or on their way to one of the block's bays changed. */
  touch(b: Block): void {
    this.blockVersion.set(b, (this.blockVersion.get(b) ?? 0) + 1);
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
    this.touch(b);
    this.place(this.bays[this.first.get(b)! + bay], c);
  }

  /** How many boxes would have to move to take this one out. */
  digs(b: Block, bay: number, c: Container): number {
    const s = this.bays[this.first.get(b)! + bay].find((x) => x.includes(c));
    return s ? s.slice(s.indexOf(c) + 1).filter((x) => !x || !sameGroup(x, c)).length : 0;
  }

  /** Take a box out: the boxes above it that are not of its group move to other stacks in the bay. Returns how many. */
  take(b: Block, bay: number, c: Container): number {
    const stacks = this.bays[this.first.get(b)! + bay];
    const s = stacks.find((x) => x.includes(c));
    if (!s) return 0;
    this.version[this.first.get(b)! + bay]++;
    this.touch(b);
    const above = s.splice(s.indexOf(c));
    above.shift();
    const moved = above.filter((x) => !x || !sameGroup(x, c));
    s.push(...above.filter((x) => x && sameGroup(x, c)));
    for (const x of moved.reverse()) this.place(stacks, x, s);
    return moved.length;
  }
}
