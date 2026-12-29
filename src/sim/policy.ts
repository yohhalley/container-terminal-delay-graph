// The scored rules for yard planning, equipment control and vessel planning. Each decision lists its options,
// adds up their penalty points and takes the lowest: which block and stack a discharged box goes to, which quay
// crane a free truck works for next, which truck an RTG serves next, and which box fills the next slot of the
// load plan. The settings (params.ts) are the only things to tune; the limits below are safety rules and stay fixed.
//
// Every decision is also re-scored with each of its settings switched off, halved and doubled, to measure how
// much each one steers what happens (influence()).

import { WEIGHT_RANK } from './cargo.ts';
import { bayX, pathLength, route } from './layout.ts';
import { PARAMS, type ParamKey, type Params } from './params.ts';
import type { Rng } from './config.ts';
import type { Offer, StackYard } from './stacks.ts';
import type { Terminal } from './terminal.ts';
import type { Block, Container, QC, RTG, Truck, Visit, WorkOrder } from './model.ts';

/** A truck that has waited this long is served next, whatever the score. */
const MAX_TRUCK_WAIT_MIN = 25;
/** Blocks fuller than this take no boxes. */
const FILL_MAX = 0.97;
/** Seconds of RTG work per job ahead, when a box to load is chosen. */
const RTG_JOB_S = 150;
/** Jobs a broken-down RTG counts as having ahead. */
const BROKEN_JOBS = 4;
/** Bonus for a quay crane below its minimum of trucks. */
const BELOW_MIN = 900;
const MIN_HOME_BLOCKS = 3;
/** Stacks across a vessel's deck: a slot of the load plan rests on the one this many earlier in its bay. */
export const ACROSS = 10;
/** Yard slots are re-scored for influence on one decision in this many: it is by far the biggest choice. */
const SLOT_SAMPLE = 5;

const fullness = (f: number): number => (f > 0.95 ? 3 : f > 0.85 ? 2 : f > 0.75 ? 1 : 0);
/** What switching a setting off means where that is not zero. */
const OFF: Partial<Params> = { maxTrucks: Infinity, loadWindow: Infinity };

export interface Influence {
  /** Decisions with a real choice in the window that this parameter took part in. */
  decisions: number;
  /** Share of them that would have gone another way with the parameter switched off. */
  steers: number;
  /** Share that would change if it were halved or doubled. */
  sensitive: number;
}

interface Count {
  n: number;
  off: number;
  vary: number;
}

const YARD_KEYS = PARAMS.filter((p) => p.group === 'yard').map((p) => p.key);

const argmin = (n: number, cost: (i: number) => number): number => {
  let best = -1;
  let c = Infinity;
  for (let i = 0; i < n; i++) {
    const v = cost(i);
    if (v < c) {
      c = v;
      best = i;
    }
  }
  return best;
};

export class Policy {
  readonly params: Params;
  /** Free trucks sent to another quay crane, and those sent back within 30 minutes to the one they had left. */
  reassigned = 0;
  reversals = 0;
  private sim: Terminal;
  private stacks: StackYard;
  private rng: Rng;
  private slotCount = 0;
  /** Off in replays, which only need the outcome: whether decisions are re-scored to see what steers them. */
  measure = true;
  /** Boxes given a slot on board, and whether each sits on one lighter by more than the tolerance in force. */
  readonly stowed: { at: number; inverted: boolean }[] = [];
  /** Weight in each slot of the load plan, by vessel call and bay. */
  private onBoard = new Map<string, number[]>();
  /** Block each quay crane's last load box came from. */
  private lastBlock = new Map<string, Block>();
  /** Blocks ranked for each outbound call; the first homeCount() of them are allocated to it. */
  private ranked = new Map<string, Block[]>();
  private lastMove = new Map<string, { from: string; at: number }>();
  /** Influence counts per hour of simulated time. */
  private hours = new Map<number, Record<ParamKey, Count>>();

  constructor(sim: Terminal, stacks: StackYard, params: Params, rng: Rng) {
    this.sim = sim;
    this.stacks = stacks;
    this.params = { ...params };
    stacks.weights = this.params;
    this.rng = rng;
  }

  // ---------------------------------------------------------------- how much each parameter steers

  /** Count one decision: `pick` gives the option chosen under a set of values. */
  private count(keys: ParamKey[], chosen: number, pick: (p: Params) => number): void {
    if (!this.measure) return;
    const h = Math.floor(this.sim.now / 3600);
    let row = this.hours.get(h);
    if (!row) this.hours.set(h, (row = Object.fromEntries(PARAMS.map((p) => [p.key, { n: 0, off: 0, vary: 0 }])) as Record<ParamKey, Count>));
    for (const k of keys) {
      const c = row[k];
      c.n++;
      if (pick({ ...this.params, [k]: OFF[k] ?? 0 }) !== chosen) c.off++;
      if (pick({ ...this.params, [k]: this.params[k] / 2 }) !== chosen || pick({ ...this.params, [k]: this.params[k] * 2 }) !== chosen) c.vary++;
    }
  }

  influence(key: ParamKey, hours = 24): Influence {
    const last = Math.floor(this.sim.now / 3600);
    const sum: Count = { n: 0, off: 0, vary: 0 };
    for (let h = Math.max(0, last - hours + 1); h <= last; h++) {
      const c = this.hours.get(h)?.[key];
      if (!c) continue;
      sum.n += c.n;
      sum.off += c.off;
      sum.vary += c.vary;
    }
    return { decisions: sum.n, steers: sum.n ? sum.off / sum.n : 0, sensitive: sum.n ? sum.vary / sum.n : 0 };
  }

  // ---------------------------------------------------------------- 1. yard planning: allocation

  private fill(b: Block): number {
    return b.bayCount.reduce((a, c) => a + c, 0) / (b.capacityPerBay * b.geom.bays);
  }

  private homeCount(v: Visit, boxesPerBlock: number): number {
    if (!boxesPerBlock) return Infinity;
    return Math.max(MIN_HOME_BLOCKS, Math.ceil(v.outbound.length / boxesPerBlock));
  }

  /** Blocks for an outbound call, best first, each on a different RTG: room, and RTGs few other calls need around the same time. */
  private rank(id: string): Block[] {
    const known = this.ranked.get(id);
    if (known) return known;
    const sim = this.sim;
    const v = sim.callById.get(id)!;
    const owner = new Map<Block, RTG>();
    for (const r of sim.rtgs) for (const b of r.homeBlocks) owner.set(b, r);
    const load = new Map<RTG, number>();
    for (const [other, blocks] of this.ranked) {
      const w = sim.callById.get(other)!;
      if (w.state === 'gone') continue;
      const near = Math.abs(w.scheduledArrival - v.scheduledArrival) < 18 * 3600 ? 1 : 0.25;
      for (const b of blocks.slice(0, this.homeCount(w, this.params.boxesPerBlock))) load.set(owner.get(b)!, (load.get(owner.get(b)!) ?? 0) + near);
    }
    const cost = new Map(sim.blocks.map((b) => [b, (load.get(owner.get(b)!) ?? 0) + 2 * this.fill(b) + b.geom.row * 0.05]));
    const used = new Set<RTG>();
    const out: Block[] = [];
    for (const b of [...sim.blocks].sort((x, y) => cost.get(x)! - cost.get(y)!)) {
      const r = owner.get(b)!;
      if (used.has(r)) continue;
      used.add(r);
      out.push(b);
    }
    this.ranked.set(id, out);
    return out;
  }

  /** The blocks allocated to an outbound call under the current values. */
  homeBlocks(id: string): Block[] {
    return this.rank(id).slice(0, this.homeCount(this.sim.callById.get(id)!, this.params.boxesPerBlock));
  }

  // ---------------------------------------------------------------- 2. yard planning: block and stack

  chooseSlot(t: Truck, o: WorkOrder): { block: Block; bay: number } | null {
    const sim = this.sim;
    const p = sim.posOf(t);
    const box = o.container;
    const call = box.to ? sim.callById.get(box.to)! : null;
    const ranked = call ? this.rank(call.id) : [];
    const coming = new Map<RTG, number>();
    for (const x of sim.trucks) {
      const r = x.state === 'driving' ? x.carrying?.block?.rtg : null;
      if (r) coming.set(r, (coming.get(r) ?? 0) + 1);
    }
    const offers = this.stacks.offers(box);
    interface Place { block: Block; jobs: number; change: number; full: number; hm: number; rank: number }
    const places: Place[] = [];
    for (const b of sim.blocks) {
      const f = this.fill(b);
      if (f >= FILL_MAX || !b.rtg || sim.isClosed(b)) continue;
      places.push({
        block: b,
        jobs: b.rtg.queue.length + (coming.get(b.rtg) ?? 0) + (b.rtg.state === 'broken' ? BROKEN_JOBS : 0),
        change: b.rtg.block !== b ? 1 : 0,
        full: fullness(f),
        hm: pathLength(route(sim.layout, p, { x: b.geom.x0 + b.geom.length / 2, y: b.geom.laneY })) / 100,
        rank: ranked.indexOf(b) < 0 ? Infinity : ranked.indexOf(b),
      });
    }
    const homesUnder = (v: Params) => (call ? this.homeCount(call, v.boxesPerBlock) : Infinity);
    const blockCost = (v: Params, homes: number, x: Place) =>
      (homes < Infinity && x.rank >= homes ? v.outsideAllocation : 0) + v.rtgBusy * x.jobs + v.rtgChange * x.change + v.blockFull * x.full + v.yardDistance * x.hm;
    const stackCost = (v: Params, x: Offer) => x.tie + v.emptyStack * x.fit.empty + v.weightStack * x.fit.weight + v.mixedStack * x.fit.mixed + v.rehandleStack * x.fit.rehandle;

    const measuring = this.measure && this.slotCount++ % SLOT_SAMPLE === 0;
    let open = places;
    if (!measuring) {
      // Stack penalties only add, so a block that alone costs more than the best place found so far needs no look at its stacks.
      const homes = homesUnder(this.params);
      let best = Infinity;
      const near = new Set<Place>();
      for (const [cost, x] of places.map((x): [number, Place] => [blockCost(this.params, homes, x), x]).sort((a, b) => a[0] - b[0])) {
        if (cost > best) break;
        near.add(x);
        for (const y of offers(x.block)) best = Math.min(best, cost + stackCost(this.params, y));
      }
      open = places.filter((x) => near.has(x));
    }
    const opts = open.flatMap((place) => offers(place.block).map((offer) => ({ ...offer, place })));
    if (!opts.length) return null;
    const pick = (v: Params) => {
      const homes = homesUnder(v);
      return argmin(opts.length, (i) => blockCost(v, homes, opts[i].place) + stackCost(v, opts[i]));
    };
    const i = pick(this.params);
    if (measuring && opts.length > 1) this.count(YARD_KEYS, i, pick);
    const { bay, place: { block } } = opts[i];
    block.bayCount[bay]++;
    this.stacks.touch(block);
    return { block, bay };
  }

  // ---------------------------------------------------------------- 3. equipment control: RTG job list

  /** Index in the RTG's queue of the truck to serve next. */
  chooseTruck(rtg: RTG): number {
    const sim = this.sim;
    const x = sim.posOf(rtg).x;
    const opts = rtg.queue.map((r) => {
      const wait = (sim.now - r.at) / 60;
      const load = r.kind === 'pick';
      return {
        travel: Math.abs(bayX(r.block.geom, r.bay) - x) / sim.cfg.rtgSpeed - (wait > MAX_TRUCK_WAIT_MIN ? 1e6 : 0),
        change: r.block !== rtg.block ? 1 : 0,
        wait,
        load: load ? 1 : 0,
        // A box further down the load sequence than the crane may take does not get it going again.
        starved: r.order.qc.state === 'waiting' && (!load || this.earlier(r.order) < this.params.loadWindow) ? 1 : 0,
      };
    });
    const pick = (v: Params) =>
      argmin(opts.length, (i) => opts[i].travel + v.blockChange * opts[i].change - v.truckWait * opts[i].wait - v.qcWaiting * opts[i].starved - v.loadPriority * opts[i].load);
    const i = pick(this.params);
    if (opts.length > 1) this.count(['truckWait', 'qcWaiting', 'blockChange', 'loadPriority'], i, pick);
    return i;
  }

  // ---------------------------------------------------------------- 4. equipment control: truck dispatch

  /** A free truck joins the quay crane that needs it most. Trucks already on their way to a crane count for it. */
  assignTruck(t: Truck): void {
    if (t.carrying) return;
    const sim = this.sim;
    const x = sim.posOf(t).x;
    const opts: { qc: QC; drive: number; have: number; stay: number; load: number }[] = [];
    for (const q of sim.qcs) {
      if (!q.visit || q.done || q.visit.state !== 'berthed' || q.outOfService || q.leaving) continue;
      const empty = sim.needsEmptyTrucks(q);
      if (!empty && !q.loadPending.some((o) => this.ready(o))) continue;
      const have = q.trucks.filter((y) => y !== t && !y.crewOff && y.state !== 'broken' && y.state !== 'refuel').length;
      opts.push({ qc: q, drive: Math.abs(q.homeX - x) / sim.cfg.truckSpeed / 60, have, stay: q === t.qc ? 30 : 0, load: empty ? 0 : 1 });
    }
    if (!opts.length) return;
    // With n trucks feeding it at the push rate, a crane needs this one n moves from now.
    const pick = (v: Params) =>
      argmin(
        opts.length,
        (i) =>
          v.emptyTravel * opts[i].drive +
          (v.pushRate ? (3600 / v.pushRate) * opts[i].have : 0) -
          v.loadPriority * opts[i].load -
          opts[i].stay -
          (opts[i].have < v.minTrucks ? BELOW_MIN : 0) +
          (opts[i].have >= v.maxTrucks ? 1e6 : 0),
      );
    const i = pick(this.params);
    if (opts.length > 1) this.count(['pushRate', 'minTrucks', 'maxTrucks', 'emptyTravel', 'loadPriority'], i, pick);
    const to = opts[i].qc;
    if (to === t.qc || opts[i].have >= this.params.maxTrucks) return;
    const last = this.lastMove.get(t.id);
    if (last && last.from === to.id && sim.now - last.at < 1800) this.reversals++;
    this.lastMove.set(t.id, { from: t.qc.id, at: sim.now });
    this.reassigned++;
    t.qc.trucks = t.qc.trucks.filter((y) => y !== t);
    t.qc = to;
    t.slot = to.trucks.length;
    to.trucks.push(t);
  }

  // ---------------------------------------------------------------- 5. vessel planning: box for the next slot

  /** Whether a load box can be fetched now. */
  private ready(o: WorkOrder): boolean {
    const c = o.container;
    return c.loc === 'yard' && !c.reserved && !this.sim.isClosed(c.block);
  }

  private bayWeights(c: Container): number[] {
    const k = `${c.to}/${c.vesselBay}`;
    let w = this.onBoard.get(k);
    if (!w) this.onBoard.set(k, (w = []));
    return w;
  }

  /**
   * Which load order to fetch for the next slot of the load plan, `next` in the QC's list. Any box for the same
   * vessel (all of the list) and port may go there. The lowest total of penalties wins: rehandles, RTG wait and
   * block change, repeated block, drive, and how far its weight is from the plan and from the box below.
   * The two boxes trade places, so the plan keeps its sequence.
   */
  chooseBox(qc: QC, next: number): number {
    const sim = this.sim;
    const plan = qc.loadPending[next].container;
    const below = this.bayWeights(plan)[plan.slot - ACROSS];
    const coming = new Map<RTG, number>();
    for (const t of sim.trucks) {
      if (t.state !== 'driving') continue;
      const b = t.carrying ? t.carrying.block : t.order?.kind === 'load' ? t.order.container.block : null;
      if (b?.rtg) coming.set(b.rtg, (coming.get(b.rtg) ?? 0) + 1);
    }
    const x = sim.posOf(qc).x;
    const last = this.lastBlock.get(qc.id);
    const opts: { at: number; digs: number; wait: number; change: number; same: number; hm: number; classes: number; over: number }[] = [];
    const add = (o: WorkOrder, at: number) => {
      const c = o.container;
      const b = c.block!;
      const r = b.rtg!;
      const jobs = r.queue.length + (r.busy ? 1 : 0) + (coming.get(r) ?? 0) + (r.state === 'broken' ? BROKEN_JOBS : 0);
      opts.push({
        at,
        digs: this.stacks.digs(b, c.bay, c),
        wait: jobs * RTG_JOB_S,
        change: r.block !== b ? 1 : 0,
        same: last === b ? 1 : 0,
        hm: Math.abs(bayX(b.geom, c.bay) - x) / 100,
        classes: Math.abs(WEIGHT_RANK[c.weightClass] - WEIGHT_RANK[plan.planClass]),
        over: below === undefined ? -Infinity : c.weightT - below,
      });
    };
    // The planned box comes first, so a tie keeps it.
    add(qc.loadPending[next], next);
    qc.loadPending.forEach((o, i) => {
      if (i !== next && o.container.pod === plan.pod && this.ready(o)) add(o, i);
    });
    const pick = (v: Params) =>
      argmin(opts.length, (i) => {
        const o = opts[i];
        return (
          v.yardShift * o.digs +
          (v.rtgDelay / 100) * o.wait +
          v.rtgMove * o.change +
          v.sameBlock * o.same +
          v.quayDistance * o.hm +
          v.stowWeight * o.classes +
          (o.over > v.weightTolerance ? v.weightInversion : 0)
        );
      });
    const i = pick(this.params);
    if (opts.length > 1) this.count(['yardShift', 'rtgDelay', 'rtgMove', 'sameBlock', 'quayDistance', 'stowWeight', 'weightInversion', 'weightTolerance'], i, pick);
    this.stowed.push({ at: sim.now, inverted: opts[i].over > this.params.weightTolerance });
    const chosen = qc.loadPending[opts[i].at].container;
    this.bayWeights(plan)[plan.slot] = chosen.weightT;
    this.lastBlock.set(qc.id, chosen.block!);
    return opts[i].at;
  }

  // ---------------------------------------------------------------- 6. vessel planning: load sequence

  /** Boxes earlier in the quay crane's load sequence that are on their way on a working truck. */
  private earlier(o: WorkOrder): number {
    let n = 0;
    for (const t of this.sim.trucks) if (t.order && t.order !== o && t.order.kind === 'load' && t.order.qc === o.qc && t.order.seq < o.seq && t.state !== 'broken' && !t.crewOff) n++;
    return n;
  }

  /** The queued truck whose box the quay crane loads next, or the truck it has to wait for. */
  nextLoad(qc: QC): { take: Truck | null; waitFor: Truck | null } {
    const queue = qc.truckQueue.filter((x) => x.carrying && x.order);
    const before = queue.map((t) => this.earlier(t.order!));
    const pick = (v: Params) => before.findIndex((n) => n < v.loadWindow);
    const i = pick(this.params);
    if (queue.length) this.count(['loadWindow'], i, pick);
    if (i >= 0) return { take: queue[i], waitFor: null };
    let first: Truck | null = null;
    if (queue.length) for (const t of this.sim.trucks) if (t.order?.kind === 'load' && t.order.qc === qc && t.state !== 'broken' && !t.crewOff && (!first || t.order.seq < first.order!.seq)) first = t;
    return { take: null, waitFor: first };
  }
}
