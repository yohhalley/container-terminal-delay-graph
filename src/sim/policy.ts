// The scored yard and dispatch rules. Five decisions, each scoring its options in minutes and taking the
// cheapest: which blocks a vessel call gets (yard template), which slot a discharged box goes to, which
// truck an RTG serves next, which quay crane a free truck works for next, and which of the boxes that fit the
// next slot of the load plan it fetches. The seven parameters (params.ts) are the only things to tune; the
// limits below are safety rules and stay fixed.
//
// Every decision that uses parameters is also re-scored with each of its parameters switched off, halved and doubled, to
// measure how much each one steers what happens (influence()).

import { bayX, pathLength, route } from './layout.ts';
import { PARAMS, type ParamKey, type Params } from './params.ts';
import type { Rng } from './config.ts';
import type { StackYard } from './stacks.ts';
import type { Terminal } from './terminal.ts';
import type { Block, QC, RTG, Truck, Visit, WorkOrder } from './model.ts';

/** A truck that has waited this long is served next, whatever the score. */
const MAX_TRUCK_WAIT_MIN = 25;
/** Blocks fuller than this take no boxes; over FILL_SOFT they cost more and more. */
const FILL_MAX = 0.97;
const FILL_SOFT = 0.85;
/** Minutes of RTG work per truck ahead, and for an RTG that has to change block first. */
const RTG_JOB_MIN = 2.5;
const RTG_AWAY_MIN = 3;
/** Minutes a crane's need for a truck drops with each truck it already has. */
const TRUCK_STEP_MIN = 1.5;
/** A crane never gets more than this many trucks above the target. */
const TRUCK_SLACK = 3;
const MIN_HOME_BLOCKS = 3;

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
  /** Blocks ranked for each outbound call; the first homeCount() of them are its home blocks. */
  private ranked = new Map<string, Block[]>();
  private lastMove = new Map<string, { from: string; at: number }>();
  /** Influence counts per hour of simulated time. */
  private hours = new Map<number, Record<ParamKey, Count>>();

  constructor(sim: Terminal, stacks: StackYard, params: Params, rng: Rng) {
    this.sim = sim;
    this.stacks = stacks;
    this.params = { ...params };
    this.rng = rng;
  }

  // ---------------------------------------------------------------- how much each parameter steers

  /** Count one decision: `pick` gives the option chosen under a set of values. */
  private count(keys: ParamKey[], chosen: number, pick: (p: Params, off: ParamKey | null) => number): void {
    const h = Math.floor(this.sim.now / 3600);
    let row = this.hours.get(h);
    if (!row) this.hours.set(h, (row = Object.fromEntries(PARAMS.map((p) => [p.key, { n: 0, off: 0, vary: 0 }])) as Record<ParamKey, Count>));
    for (const k of keys) {
      const c = row[k];
      c.n++;
      if (pick(this.params, k) !== chosen) c.off++;
      if (pick({ ...this.params, [k]: this.params[k] / 2 }, null) !== chosen || pick({ ...this.params, [k]: this.params[k] * 2 }, null) !== chosen) c.vary++;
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

  // ---------------------------------------------------------------- 1. yard template

  private fill(b: Block): number {
    return b.bayCount.reduce((a, c) => a + c, 0) / (b.capacityPerBay * b.geom.bays);
  }

  private homeCount(v: Visit, boxesPerBlock: number): number {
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

  /** The home blocks of an outbound call under the current values. */
  homeBlocks(id: string): Block[] {
    return this.rank(id).slice(0, this.homeCount(this.sim.callById.get(id)!, this.params.boxesPerBlock));
  }

  // ---------------------------------------------------------------- 2. slot choice

  chooseSlot(t: Truck, o: WorkOrder): { block: Block; bay: number } | null {
    const sim = this.sim;
    const p = sim.posOf(t);
    const box = o.container;
    const call = box.to ? sim.callById.get(box.to)! : null;
    const ranked = call ? this.rank(call.id) : [];
    const coming = new Map<Block, number>();
    for (const x of sim.trucks) if (x.state === 'driving' && x.carrying?.block) coming.set(x.carrying.block, (coming.get(x.carrying.block) ?? 0) + 1);
    const opts: { block: Block; fixed: number; load: number; rank: number }[] = [];
    for (const b of sim.blocks) {
      const noise = this.rng.next() * 0.5;
      const f = this.fill(b);
      if (f >= FILL_MAX || !b.rtg || sim.isClosed(b)) continue;
      const drive = pathLength(route(sim.layout, p, { x: b.geom.x0 + b.geom.length / 2, y: b.geom.laneY })) / sim.cfg.truckSpeed / 60;
      const ahead = b.rtg.queue.length + (coming.get(b) ?? 0) + (b.rtg.state === 'broken' ? 4 : 0);
      opts.push({ block: b, fixed: drive + noise + Math.max(0, f - FILL_SOFT) * 60, load: ahead * RTG_JOB_MIN + (b.rtg.block !== b ? RTG_AWAY_MIN : 0), rank: ranked.indexOf(b) });
    }
    if (!opts.length) return null;
    const pick = (v: Params, off: ParamKey | null) => {
      const homes = call ? this.homeCount(call, v.boxesPerBlock) : 0;
      const template = call !== null && off !== 'boxesPerBlock' && off !== 'scatterMin';
      const load = off === 'rtgLoadWeight' ? 0 : v.rtgLoadWeight;
      return argmin(opts.length, (i) => opts[i].fixed + load * opts[i].load + (template && (opts[i].rank < 0 || opts[i].rank >= homes) ? v.scatterMin : 0));
    };
    const i = pick(this.params, null);
    if (opts.length > 1) this.count(call ? ['boxesPerBlock', 'scatterMin', 'rtgLoadWeight'] : ['rtgLoadWeight'], i, pick);
    const block = opts[i].block;
    // The bay: where the box finds the best stack, a little emptier ones first.
    let bay = -1;
    let best = Infinity;
    block.bayCount.forEach((n, k) => {
      if (n >= block.capacityPerBay) return;
      const cost = 4 * this.stacks.bayCost(block, k, box) + n / 10 + this.rng.next() * 0.3;
      if (cost < best) {
        best = cost;
        bay = k;
      }
    });
    block.bayCount[bay]++;
    return { block, bay };
  }

  // ---------------------------------------------------------------- 3. RTG next job

  /** Index in the RTG's queue of the truck to serve next. */
  chooseTruck(rtg: RTG): number {
    const sim = this.sim;
    const x = sim.posOf(rtg).x;
    const opts = rtg.queue.map((r) => {
      const wait = (sim.now - r.at) / 60;
      return {
        travel: Math.abs(bayX(r.block.geom, r.bay) - x) / sim.cfg.rtgSpeed / 60 + (r.block !== rtg.block ? sim.cfg.rtgBlockChangeS / 60 : 0) - (wait > MAX_TRUCK_WAIT_MIN ? 1000 : 0),
        wait,
        urgent: r.order.qc.state === 'waiting' ? (r.kind === 'pick' ? 2 : 1) : 0,
      };
    });
    const pick = (v: Params, off: ParamKey | null) =>
      argmin(opts.length, (i) => opts[i].travel - (off === 'waitWeight' ? 0 : v.waitWeight * opts[i].wait) - (off === 'urgencyMin' ? 0 : v.urgencyMin * opts[i].urgent));
    const i = pick(this.params, null);
    if (opts.length > 1) this.count(['waitWeight', 'urgencyMin'], i, pick);
    return i;
  }

  // ---------------------------------------------------------------- 4. truck next job

  /** A free truck joins the quay crane that needs it most. Trucks already on their way to a crane count for it. */
  assignTruck(t: Truck): void {
    if (t.carrying) return;
    const sim = this.sim;
    const x = sim.posOf(t).x;
    const opts: { qc: QC; drive: number; have: number; stay: number }[] = [];
    for (const q of sim.qcs) {
      if (!q.visit || q.done || q.visit.state !== 'berthed' || q.outOfService || q.leaving) continue;
      if (!sim.needsEmptyTrucks(q) && !q.loadPending.some((o) => o.container.loc === 'yard' && !o.container.reserved)) continue;
      const have = q.trucks.filter((y) => y !== t && !y.crewOff && y.state !== 'broken' && y.state !== 'refuel').length;
      opts.push({ qc: q, drive: Math.abs(q.homeX - x) / sim.cfg.truckSpeed / 60, have, stay: q === t.qc ? 0.5 : 0 });
    }
    if (!opts.length) return;
    const over = (i: number, target: number) => opts[i].have >= target + TRUCK_SLACK;
    const pick = (v: Params, off: ParamKey | null) =>
      argmin(opts.length, (i) => (off === 'emptyDriveWeight' ? 0 : v.emptyDriveWeight * opts[i].drive) + TRUCK_STEP_MIN * opts[i].have - opts[i].stay + (off !== 'targetTrucks' && over(i, v.targetTrucks) ? 1000 : 0));
    const i = pick(this.params, null);
    if (opts.length > 1) this.count(['targetTrucks', 'emptyDriveWeight'], i, pick);
    const to = opts[i].qc;
    if (to === t.qc || over(i, this.params.targetTrucks)) return;
    const last = this.lastMove.get(t.id);
    if (last && last.from === to.id && sim.now - last.at < 1800) this.reversals++;
    this.lastMove.set(t.id, { from: t.qc.id, at: sim.now });
    this.reassigned++;
    t.qc.trucks = t.qc.trucks.filter((y) => y !== t);
    t.qc = to;
    t.slot = to.trucks.length;
    to.trucks.push(t);
  }

  // ---------------------------------------------------------------- 5. box to fetch

  /** Whether a load box can be fetched now. */
  private ready(o: WorkOrder): boolean {
    const c = o.container;
    return c.loc === 'yard' && !c.reserved && !this.sim.isClosed(c.block);
  }

  /**
   * Which load order to fetch for the next slot of the load plan, `next` in the QC's list. Only boxes that are
   * interchangeable there count: same vessel (all of the list), port and weight class. The cheapest wins, by
   * the wait at its RTG, the boxes on top of it and the drive to the QC. A tie keeps the planned box.
   */
  chooseBox(qc: QC, next: number): number {
    const sim = this.sim;
    const plan = qc.loadPending[next].container;
    const coming = new Map<RTG, number>();
    for (const t of sim.trucks) {
      if (t.state !== 'driving') continue;
      const b = t.carrying ? t.carrying.block : t.order?.kind === 'load' ? t.order.container.block : null;
      if (b?.rtg) coming.set(b.rtg, (coming.get(b.rtg) ?? 0) + 1);
    }
    const x = sim.posOf(qc).x;
    const cost = (o: WorkOrder) => {
      const c = o.container;
      const b = c.block!;
      const r = b.rtg!;
      const ahead = r.queue.length + (r.busy ? 1 : 0) + (coming.get(r) ?? 0) + (r.state === 'broken' ? 4 : 0);
      const dig = (this.stacks.digs(b, c.bay, c) * sim.cfg.cargo.rehandleS) / 60;
      return ahead * RTG_JOB_MIN + (r.block !== b ? RTG_AWAY_MIN : 0) + dig + Math.abs(bayX(b.geom, c.bay) - x) / sim.cfg.truckSpeed / 60;
    };
    let best = next;
    let least = cost(qc.loadPending[next]);
    qc.loadPending.forEach((o, i) => {
      if (i === next || o.container.pod !== plan.pod || o.container.weightClass !== plan.weightClass || !this.ready(o)) return;
      const v = cost(o);
      if (v < least) {
        least = v;
        best = i;
      }
    });
    return best;
  }
}
