// The terminal simulation: berth plan and transshipment matrix, QC -> truck -> RTG -> block for discharge,
// block -> RTG -> truck -> QC for load, plus breakdowns, refuels, shift handovers and alarms.

import { DEFAULT_CONFIG, Rng, avgQcsPerBerth, type SimConfig, type BreakdownSpec } from './config.ts';
import { EventQueue } from './engine.ts';
import { stream } from './streams.ts';
import { WEIGHT_RANK, drawCargo } from './cargo.ts';
import { paramError, type Evidence, type ParamChange, type ParamKey } from './params.ts';
import { Policy } from './policy.ts';
import { StackYard } from './stacks.ts';
import { GEOM, bayX, buildLayout, makeMotion, motionAt, pathLength, route, type Layout, type Point } from './layout.ts';
import type {
  ActivityRecord,
  Alarm,
  AlarmSeverity,
  Block,
  ChainStep,
  Container,
  EqKind,
  EqState,
  Equipment,
  EquipmentEvent,
  OrderKind,
  QC,
  RTG,
  RtgRequest,
  Service,
  StateRecord,
  Storm,
  TaskRecord,
  TaskStep,
  Truck,
  Visit,
  WaitFact,
  WaitRecord,
  WorkOrder,
} from './model.ts';
import { STOPPED_STATES } from './model.ts';

const VESSEL_COLORS = ['#e4572e', '#29335c', '#f3a712', '#669bbc', '#a8c686', '#8e5572', '#2a9d8f', '#bc6c25', '#6d597a', '#3d5a80', '#5f0f40', '#0f766e'];
const VESSEL_NAMES = [
  'Aurora', 'Borealis', 'Cassiopeia', 'Delphine', 'Elbe', 'Fjord', 'Galatea', 'Helsinki', 'Iberia', 'Juno',
  'Kestrel', 'Lisboa', 'Meridian', 'Nordic', 'Orion', 'Polaris', 'Quinta', 'Rhine', 'Sirius', 'Tagus',
  'Umbria', 'Vega', 'Weser', 'Xanthe', 'Ystad', 'Zenith', 'Altair', 'Bergen', 'Corvus', 'Dorado',
  'Elara', 'Faro', 'Gemma', 'Hydra', 'Ionia', 'Jura', 'Kobe', 'Luna', 'Mira', 'Nora',
  'Oslo', 'Pavia', 'Quito', 'Riga', 'Sola', 'Tromso', 'Uppsala', 'Varna', 'Wismar', 'Xiamen',
  'Yokohama', 'Zadar', 'Antares', 'Bellatrix', 'Capella', 'Deneb',
  'Albufera', 'Benidorm', 'Cullera', 'Denia', 'Elche', 'Gandia', 'Javea', 'Llíria', 'Morella', 'Nules',
  'Oliva', 'Peniscola', 'Requena', 'Sagunto', 'Turia', 'Xativa', 'Alcoy', 'Burjassot', 'Calpe', 'Durro',
  'Enguera', 'Foios', 'Godella', 'Jalance', 'Manises', 'Onda', 'Paterna', 'Sueca', 'Teulada', 'Utiel', 'Vinaros', 'Xeraco',
];
const SERVICE_DEFS = [
  { code: 'AE1', name: 'Asia–Europe 1' },
  { code: 'AE5', name: 'Asia–Europe 5' },
  { code: 'MED', name: 'Med Shuttle' },
  { code: 'WAF', name: 'West Africa' },
  { code: 'MEG', name: 'Middle East Gulf' },
  { code: 'IND', name: 'India Express' },
  { code: 'NEF', name: 'North Europe Feeder' },
  { code: 'BLT', name: 'Baltic Feeder' },
  { code: 'SAM', name: 'South America' },
  { code: 'RSX', name: 'Red Sea Express' },
  { code: 'TPX', name: 'Transpacific Express' },
  { code: 'EAF', name: 'East Africa' },
  { code: 'ADR', name: 'Adriatic Feeder' },
  { code: 'BSF', name: 'Black Sea Feeder' },
  { code: 'CAN', name: 'Canary Islands Feeder' },
  { code: 'MAG', name: 'Maghreb Shuttle' },
  { code: 'USG', name: 'US Gulf' },
  { code: 'ECS', name: 'East Coast South America' },
  { code: 'TYR', name: 'Tyrrhenian Feeder' },
  { code: 'BAL', name: 'Balearic Shuttle' },
  { code: 'CAR', name: 'Caribbean Express' },
  { code: 'LEV', name: 'Levant Feeder' },
];

/** A duration as "8 h 17 min" (or "25 min"). */
function hm(s: number): string {
  const m = Math.max(0, Math.round(s / 60));
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;
}

export class Terminal {
  readonly cfg: SimConfig;
  readonly layout: Layout;
  readonly ev = new EventQueue();
  readonly rng: Rng;

  qcs: QC[] = [];
  trucks: Truck[] = [];
  rtgs: RTG[] = [];
  blocks: Block[] = [];
  visits: Visit[] = [];
  services: Service[] = [];
  /** Planned boxes per call: matrix[i][j] = discharged from service i, loaded onto service j. */
  matrix: number[][] = [];
  callById = new Map<string, Visit>();
  orderById = new Map<string, WorkOrder>();
  containers: Container[] = [];
  orders: WorkOrder[] = [];

  berthOccupant: (Visit | null)[] = [];
  anchorage: Visit[] = [];

  // Logs kept for the graph
  tasks: TaskRecord[] = [];
  waits: WaitRecord[] = [];
  states: StateRecord[] = [];
  equipmentEvents: EquipmentEvent[] = [];
  storms: Storm[] = [];
  alarms: Alarm[] = [];
  /** Append-only lists in the order things happened, read by the graph export with cursors. */
  closedWaits: WaitRecord[] = [];
  closedTasks: TaskRecord[] = [];
  completedOrders: WorkOrder[] = [];
  rolledOrders: { order: WorkOrder; from: string; to: string | null; at: number }[] = [];

  // Histories for the timelines
  eqStates = new Map<string, StateRecord[]>();
  /** Every change of state or reason, per equipment, in time order. */
  eqActivity = new Map<string, ActivityRecord[]>();
  /** Times each piece of equipment finished a move, for moves per hour. */
  eqDone = new Map<string, number[]>();
  qcTrack = new Map<string, { t0: number; t1: number; x0: number; x1: number }[]>();
  /** RTG moves: from and to a block and a position along it (0 = first bay end, 1 = last). */
  rtgTrack = new Map<string, { t0: number; t1: number; b0: string; f0: number; b1: string; f1: number }[]>();
  /** Truck-seconds spent waiting for an RTG, per block, in buckets of `yardBucketS`. */
  yardWait = new Map<string, number[]>();
  readonly yardBucketS = 900;

  /** The scored rules, when the run uses them, and the real stacks, when it models them. */
  policy: Policy | null = null;
  stacks: StackYard | null = null;
  /** Every pick from a real stack: when, and how many boxes had to be moved first. */
  picks: { at: number; dug: number }[] = [];
  /** Changes in cfg.policy.changes applied so far. */
  private changeCur = 0;

  shift = 0;
  shiftStart = 0;
  private ids = 0;

  constructor(cfg: Partial<SimConfig> = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...cfg };
    // Its own copy: changes made during this run must not reach the config it was built from.
    this.cfg.policy = { ...this.cfg.policy, changes: [...this.cfg.policy.changes] };
    this.rng = new Rng(this.cfg.seed);
    this.layout = buildLayout(this.cfg);
    this.buildYard();
    this.buildEquipment();
    this.buildBerthPlan();
    const pol = this.cfg.policy;
    if (pol.stacks || pol.rules === 'scored') {
      const rng = (name: string) => stream(this.cfg.seed, name, `r${this.cfg.opsSeed}`);
      this.stacks = new StackYard(this.blocks, this.containers, this.callById, this.cfg.blockRows, this.cfg.blockTiers, rng('stacks'));
      if (pol.rules === 'scored') this.policy = new Policy(this, this.stacks, pol.start, rng('policy'));
    }
    this.buildWeather();
    this.buildSpares();
    this.scheduleClock();
    this.assignCrews();
    // A closed block opens again: trucks parked for its boxes go back to work.
    for (const c of this.cfg.closures) this.ev.schedule(c.to, () => this.trucks.forEach((t) => t.parked && t.state === 'waiting' && this.wakeTruck(t)));
  }

  /**
   * Operational randomness (handling times, where a truck stops, which block a box goes to) comes from one
   * stream per machine and one for the yard, so a what-if that changes one decision leaves the other
   * machines' draws as they were (common random numbers). The main generator only builds the plan.
   */
  private opsRng = new Map<string, Rng>();
  private ops(eq: Equipment): Rng {
    let r = this.opsRng.get(eq.id);
    if (!r) this.opsRng.set(eq.id, (r = this.cfg.opsSeed ? stream(this.cfg.seed, 'ops', `r${this.cfg.opsSeed}`, eq.id) : stream(this.cfg.seed, 'ops', eq.id)));
    return r;
  }
  private yardRngCache: Rng | null = null;
  private get yardRng(): Rng {
    return (this.yardRngCache ??= this.cfg.opsSeed ? stream(this.cfg.seed, 'yard', `r${this.cfg.opsSeed}`) : stream(this.cfg.seed, 'yard'));
  }

  /** Closed for maintenance right now (a what-if: SimConfig.closures). */
  isClosed(b: Block | null): boolean {
    return !!b && this.cfg.closures.some((c) => c.block === b.id && this.now >= c.from && this.now < c.to);
  }

  /** Spare RTGs (a fix): parked at the end of the middle yard row, with a standby gang, no blocks of their own. */
  private buildSpares(): void {
    const n = this.cfg.fixes.spareRtgs;
    for (let k = 0; k < n; k++) {
      const rows = this.blocks.filter((b) => b.geom.row === Math.floor(this.cfg.yardRows / 2));
      const b = rows[rows.length - 1] ?? this.blocks[0];
      const base = this.newEquipment(`RTG${String(this.rtgs.length + 1).padStart(2, '0')}`, 'RTG', { x: b.geom.x0 + b.geom.length + 12 + k * 14, y: b.geom.rtgY }, true);
      this.rtgs.push({ ...base, blocks: [], homeBlocks: [], block: b, queue: [], serving: null, spare: true });
      this.rtgTrack.set(base.id, [{ t0: 0, t1: 0, b0: b.id, f0: 1, b1: b.id, f1: 1 }]);
    }
  }

  /** Whether a fix applies to this breakdown. */
  private fixApplies(id: string, repairS: number): boolean {
    const f = this.cfg.fixes;
    if (f.window && (this.now < f.window[0] || this.now >= f.window[1])) return false;
    return f.only ? f.only.includes(id) : repairS >= f.minRepairMin * 60;
  }

  /** QC covers under the fixes: when, which vessel, which QC was out and who took its bays. */
  qcCovers: { at: number; visit: string; out: string; cranes: string[]; back: boolean }[] = [];

  // ---------------------------------------------------------------- crews

  /** Per shift: gangs and drivers ordered and present, and which RTGs had a gang. Facts a roster records. */
  crewLog: { shift: number; start: number; gangsOrdered: number; gangsPresent: number; driversOrdered: number; driversPresent: number; rtgs: string[] }[] = [];
  /** Machines stopped for lack of crew while idle (nothing waiting to resume when the shift ends). */
  private crewIdle = new Set<Equipment>();
  private yardAlarmShift = -1;
  private crewReason = new Map<string, string>();

  /**
   * At each shift start: how many RTG gangs were ordered for this shift of the day, how many turned up, and
   * which drivers. Gangs go to the RTGs with the most work ahead. An RTG without a gang stops at its next
   * decision point and its blocks go to the nearest RTG with one; its queued trucks move there too.
   */
  private assignCrews(): void {
    const c = this.cfg.crews;
    const perDay = Math.max(1, Math.round(24 / this.cfg.shiftH));
    const rng = stream(this.cfg.seed, 'crew', String(this.shift));
    // rtgGangs is written for a 12-RTG fleet (two blocks each); a fleet of single-block RTGs orders twice as many.
    const base = c.rtgGangs[(this.shift % perDay) % c.rtgGangs.length] ?? 12;
    const regular = this.rtgs.filter((r) => !r.spare);
    const qcs = c.perQc ? this.qcsExpected() : 0;
    const ordered = Math.min(regular.length, c.perQc ? Math.max(1, Math.round(c.perQc.rtgs * qcs)) : Math.round((base * regular.length) / 12));
    let present = 0;
    for (let i = 0; i < ordered; i++) if (rng.next() < c.gangShowUp) present++;
    // A smaller order takes trucks evenly from the pool: the first truck of every QC, then the second, and so on.
    const manned = c.perQc
      ? new Set(this.trucks.map((t, i) => ({ t, k: i % this.cfg.trucksPerQc })).sort((a, b) => a.k - b.k).slice(0, Math.round(c.perQc.trucks * qcs)).map((x) => x.t))
      : new Set(this.trucks);
    const driversPresent = new Set(this.trucks.filter((t) => rng.next() < c.driverShowUp && manned.has(t)));
    // Work ahead per block: boxes in the yard for vessels alongside or due within 12 h.
    const soon = new Set(
      this.visits
        .filter((v) => v.state === 'berthed' || v.state === 'approaching' || ((v.state === 'planned' || v.state === 'anchorage') && v.eta < this.now + 12 * 3600))
        .map((v) => v.id),
    );
    const perBlock = new Map<Block, number>();
    for (const b of this.containers) if (b.loc === 'yard' && b.block && b.to && soon.has(b.to)) perBlock.set(b.block, (perBlock.get(b.block) ?? 0) + 1);
    const work = (r: RTG) => r.queue.length * 50 + r.homeBlocks.reduce((a, b) => a + (perBlock.get(b) ?? 0), 0);
    const ranked = [...regular].sort((a, b) => work(b) - work(a) || a.id.localeCompare(b.id));
    const crewed = new Set(ranked.slice(0, present));
    for (const r of regular) this.setCrew(r, crewed.has(r), ranked.indexOf(r) < ordered ? 'gang did not turn up' : 'no gang ordered');
    for (const t of this.trucks) this.setCrew(t, driversPresent.has(t), manned.has(t) ? 'driver did not turn up' : 'no driver ordered');
    this.coverBlocks();
    this.crewLog.push({
      shift: this.shift,
      start: this.now,
      gangsOrdered: ordered,
      gangsPresent: present,
      driversOrdered: manned.size,
      driversPresent: driversPresent.size,
      rtgs: regular.filter((r) => crewed.has(r)).map((r) => r.id),
    });
  }

  /** QCs expected to work in the shift that starts now: those of the taken berths, and of the free berths that vessels due in the shift will take. */
  private qcsExpected(): number {
    const qcs = this.layout.berths.map((b) => b.qcs);
    const taken = this.berthOccupant.map((o) => o !== null);
    const due = this.visits.filter((v) => (v.state === 'planned' || v.state === 'anchorage') && v.eta < this.now + this.cfg.shiftH * 3600).length;
    const free = qcs.filter((_, i) => !taken[i]).sort((a, b) => b - a);
    return qcs.filter((_, i) => taken[i]).reduce((a, b) => a + b, 0) + free.slice(0, due).reduce((a, b) => a + b, 0);
  }

  private setCrew(eq: Equipment, has: boolean, reason: string): void {
    eq.crewOff = !has;
    if (!has) {
      eq.handoverDue = false;
      this.crewReason.set(eq.id, reason);
      const idle = eq.kind === 'RTG' ? !eq.busy : eq.kind === 'TRUCK' ? (eq as Truck).parked && !this.crewIdle.has(eq) && eq.state !== 'waiting' : false;
      if (idle || this.crewIdle.has(eq)) {
        this.startCrewStop(eq);
        this.crewIdle.add(eq);
      }
      return;
    }
    // Idle machines stood down for lack of crew are simply idle again. Anything woken while stood down went
    // through a checkpoint, which stopped it there and resumes it at the shift change.
    if (this.crewIdle.has(eq)) {
      this.crewIdle.delete(eq);
      this.setState(eq, 'idle', 'no work');
      if (eq.kind === 'RTG' && !eq.busy && (eq as RTG).queue.length) this.rtgNext(eq as RTG);
    }
  }

  private startCrewStop(eq: Equipment): void {
    const until = this.shiftStart + this.cfg.shiftH * 3600;
    if (!eq.crewStop || eq.crewStop.end <= this.now) {
      eq.crewStop = { id: this.nextId('NC'), kind: 'nocrew', eq, start: this.now, end: until, cause: this.crewReason.get(eq.id) ?? 'no crew' };
      this.equipmentEvents.push(eq.crewStop);
    }
    this.setState(eq, 'stopped', 'no crew');
  }

  /**
   * Every block to its own RTG if that can work, else to a free spare RTG (out-of-service RTGs first), else to
   * the nearest RTG with a gang (same row first).
   */
  private coverBlocks(): void {
    const down = (r: RTG) => r.crewOff || !!r.outOfService;
    const able = this.rtgs.filter((r) => !down(r) && !r.spare);
    if (!able.length) return;
    const cx = (b: Block) => b.geom.x0 + b.geom.length / 2;
    const at = (g: RTG) => g.homeBlocks[0] ?? g.block;
    for (const r of this.rtgs) r.blocks = [];
    const spares = this.rtgs.filter((r) => r.spare && !down(r));
    const homes = [...this.rtgs.filter((r) => !r.spare)].sort((a, b) => Number(!!b.outOfService) - Number(!!a.outOfService));
    for (const home of homes) {
      // Spares only stand in for a broken RTG (a fix), never for a missing gang.
      const spare = home.outOfService ? spares.find((g) => !g.blocks.length) : undefined;
      for (const b of home.homeBlocks) {
        const d = (g: RTG) => Math.abs(at(g).geom.row - b.geom.row) * 5000 + Math.abs(cx(at(g)) - cx(b));
        const to = !down(home) ? home : (spare ?? able.reduce((best, g) => (d(g) < d(best) ? g : best)));
        b.rtg = to;
        to.blocks.push(b);
      }
    }
    // Trucks queued at an RTG that cannot work go to the one covering their block.
    for (const r of this.rtgs) {
      if (!down(r) || !r.queue.length) continue;
      for (const req of r.queue.splice(0)) {
        const g = req.block.rtg!;
        g.queue.push(req);
        this.rtgWait(g, req);
        if (!g.busy) {
          g.workSince = this.now;
          g.lastCompletion = Math.max(g.lastCompletion, this.now);
          this.rtgNext(g);
        }
      }
    }
  }

  /** Storms over the whole plan, from the weather's own stream. QCs stop at their next decision point. */
  private buildWeather(): void {
    const w = this.cfg.weather;
    if (w.stormsPerWeek <= 0) return;
    const rng = stream(this.cfg.seed, 'weather');
    const horizon = this.cfg.weeks * 7 * 86400;
    let t = rng.exp((7 * 86400) / w.stormsPerWeek);
    while (t < horizon) {
      const end = t + rng.range(...w.durationH) * 3600;
      this.storms.push({ id: `ST${this.storms.length + 1}`, start: Math.round(t), end: Math.round(end), windKph: Math.round(rng.range(...w.windKph)) });
      t = end + rng.exp((7 * 86400) / w.stormsPerWeek);
    }
  }

  /**
   * The answer key: every disruption the simulator injected up to now, from its own records (never exported to
   * the graph). Machine stoppages, storms, late arrivals and wrong stowage plans.
   */
  disruptionLog(): { id: string; kind: string; target: string; start: number; end: number }[] {
    const now = this.now;
    return [
      ...this.equipmentEvents.filter((e) => e.start <= now).map((e) => ({ id: e.id, kind: e.kind, target: e.eq.id, start: e.start, end: e.end })),
      ...this.storms.filter((s) => s.start <= now).map((s) => ({ id: s.id, kind: 'storm', target: 'terminal', start: s.start, end: s.end })),
      ...this.visits
        .filter((v) => v.arrivedAt !== null && v.delayS > 3600)
        .map((v) => ({ id: `LATE-${v.id}`, kind: 'late vessel', target: v.id, start: v.scheduledArrival, end: v.eta })),
      ...this.visits.filter((v) => v.badPlan && v.berthedAt !== null).map((v) => ({ id: `PLAN-${v.id}`, kind: 'bad stowage plan', target: v.id, start: v.berthedAt!, end: v.departedAt ?? now })),
    ].sort((a, b) => a.start - b.start);
  }

  stormAt(t: number): Storm | null {
    return this.storms.find((s) => s.start <= t && t < s.end) ?? null;
  }

  /** Whether a call's stowage plan is wrong, and which of its boxes need restows or have a jammed twistlock. */
  private drawStowage(v: Visit): void {
    const p = this.cfg.vesselPlan;
    const rng = stream(this.cfg.seed, 'stowage', v.id);
    v.badPlan = rng.next() < p.badShare;
    const k = v.badPlan ? 1 : 0;
    for (const b of v.inbound) {
      if (rng.next() < p.restow[k]) b.restow = rng.int(1, 3);
      if (rng.next() < p.twistlock[k]) b.twistlockMin = Math.round(rng.range(...p.twistlockMin));
    }
    for (const b of v.outbound) if (rng.next() < p.restow[k]) b.restow = rng.int(1, 3);
  }

  /**
   * Before a QC lifts a box: restows (moving boxes stowed on top away and back, each two extra cycles) and,
   * on discharge, a jammed twistlock the lashers have to free. Both are logged as QC events with the visit.
   */
  private vesselPlanDelay(qc: QC, box: Container, discharge: boolean, then: () => void): void {
    const v = qc.visit!;
    const jam = discharge ? box.twistlockMin : 0;
    const restowS = box.restow * 2 * (this.cfg.qcHoistS[0] + this.cfg.qcHoistS[1]) / 2;
    const afterRestow = () => {
      if (!jam) return then();
      const d = jam * 60;
      this.setState(qc, 'stopped', 'twistlock jammed');
      this.equipmentEvents.push({ id: this.nextId('TL'), kind: 'twistlock', eq: qc, start: this.now, end: this.now + d, visit: v.id, box: box.id, cause: 'twistlock jammed' });
      box.twistlockMin = 0;
      this.ev.after(d, then);
    };
    if (!box.restow) return afterRestow();
    this.setState(qc, 'working', `restowing ${box.restow} box${box.restow > 1 ? 'es' : ''}`);
    this.equipmentEvents.push({ id: this.nextId('RS'), kind: 'restow', eq: qc, start: this.now, end: this.now + restowS, visit: v.id, box: box.id, cause: `${box.restow} box${box.restow > 1 ? 'es' : ''} stowed on top` });
    box.restow = 0;
    this.ev.after(restowS, afterRestow);
  }

  get now(): number {
    return this.ev.now;
  }

  advanceTo(t: number): void {
    // Parameter changes of a re-run take effect exactly where they did in the run they come from.
    const changes = this.cfg.policy.changes;
    while (this.changeCur < changes.length && changes[this.changeCur].at <= t) {
      const c = changes[this.changeCur++];
      this.ev.advanceTo(c.at);
      if (this.policy) this.policy.params[c.key] = c.to;
    }
    this.ev.advanceTo(t);
  }

  /** Change a parameter of the scored rules now, and log it. */
  setParam(key: ParamKey, value: number, by: ParamChange['by'], why: string, evidence?: Evidence): ParamChange {
    if (!this.policy) throw new Error("today's rules have no parameters");
    const bad = paramError(key, value);
    if (bad) throw new Error(bad);
    const changes = this.cfg.policy.changes;
    // A re-run's later changes no longer apply once this run takes another course.
    changes.length = this.changeCur;
    const c: ParamChange = { id: `PC${changes.length + 1}`, at: this.now, key, from: this.policy.params[key], to: value, by, why, ...(evidence ? { evidence } : {}) };
    changes.push(c);
    this.changeCur = changes.length;
    this.policy.params[key] = value;
    return c;
  }

  /** The changes made so far, oldest first. */
  paramLog(): ParamChange[] {
    return this.cfg.policy.changes.slice(0, this.changeCur);
  }

  private nextId(prefix: string): string {
    return `${prefix}${++this.ids}`;
  }

  // ---------------------------------------------------------------- setup

  private buildYard(): void {
    const cap = this.cfg.blockRows * this.cfg.blockTiers;
    for (const g of this.layout.blocks) {
      const bayCount: number[] = [];
      for (let b = 0; b < g.bays; b++) bayCount.push(Math.round(cap * this.cfg.initialFill * this.rng.range(0.3, 1.7)));
      this.blocks.push({ geom: g, id: g.id, capacityPerBay: cap, bayCount: bayCount.map((c) => Math.min(c, cap)), rtg: null });
    }
  }

  private newEquipment<K extends EqKind>(id: string, kind: K, at: Point, quiet = false): Equipment & { kind: K } {
    const spec = this.breakdownSpec(kind);
    const luck = stream(this.cfg.seed, 'equipment', id);
    // The draw the first breakdown used to take, so a seed keeps the same berth plan and matrix. Spares added
    // by a fix draw nothing from the main stream, so the run stays the same as the baseline until they act.
    if (!quiet) this.rng.next();
    return {
      id,
      kind,
      state: 'idle',
      stateSince: 0,
      reason: 'no work',
      waitingFor: null,
      motion: makeMotion([at], 0, 1),
      fuel: quiet ? luck.range(0.4, 1) : this.rng.range(0.4, 1),
      nextBreakdownAt: luck.exp(spec.mtbfH * 3600),
      luck,
      crewOff: false,
      crewStop: null,
      handoverDue: false,
      busy: false,
      lastCompletion: 0,
      workSince: 0,
      alarmActive: false,
      carrying: null,
      order: null,
      openWait: null,
      openState: null,
      openActivity: null,
    };
  }

  private breakdownSpec(kind: EqKind): BreakdownSpec {
    return kind === 'QC' ? this.cfg.breakdown.qc : kind === 'TRUCK' ? this.cfg.breakdown.truck : this.cfg.breakdown.rtg;
  }

  private buildEquipment(): void {
    const L = this.layout;
    let truckNo = 0;
    for (const berth of L.berths) {
      this.berthOccupant.push(null);
      for (let k = 0; k < berth.qcs; k++) {
        const x = berth.x0 + ((k + 0.5) * (berth.x1 - berth.x0)) / berth.qcs;
        const base = this.newEquipment(`QC${String(this.qcs.length + 1).padStart(2, '0')}`, 'QC', { x, y: GEOM.apronLaneY });
        const qc: QC = {
          ...base,
          fuel: 1,
          berth: berth.index,
          index: k,
          homeX: x,
          visit: null,
          dischargeQueue: [],
          loadPending: [],
          loadOpen: 0,
          holding: null,
          hoisting: false,
          mode: 'none',
          truckQueue: [],
          trucks: [],
          done: true,
        };
        this.qcs.push(qc);
        for (let s = 0; s < this.cfg.trucksPerQc; s++) {
          const t: Truck = {
            ...this.newEquipment(`T${String(++truckNo).padStart(2, '0')}`, 'TRUCK', this.parkingSpot(qc, s)),
            qc,
            slot: s,
            parked: true,
            wakeRequested: false,
            headingToQc: false,
            lastLeftQc: 0,
          };
          qc.trucks.push(t);
          this.trucks.push(t);
        }
      }
    }
    // One RTG per group of neighbouring blocks in a row.
    const per = Math.max(1, this.cfg.blocksPerRtg);
    for (let r = 0; r < this.cfg.yardRows; r++) {
      const row = this.blocks.filter((b) => b.geom.row === r);
      for (let c = 0; c < row.length; c += per) {
        const mine = row.slice(c, c + per);
        const g = mine[0].geom;
        const base = this.newEquipment(`RTG${String(this.rtgs.length + 1).padStart(2, '0')}`, 'RTG', { x: bayX(g, Math.floor(g.bays / 2)), y: g.rtgY });
        const rtg: RTG = { ...base, blocks: [...mine], homeBlocks: mine, block: mine[0], queue: [], serving: null };
        for (const b of mine) b.rtg = rtg;
        this.rtgs.push(rtg);
      }
    }
    for (const qc of this.qcs) this.qcTrack.set(qc.id, [{ t0: 0, t1: 0, x0: qc.homeX, x1: qc.homeX }]);
    for (const r of this.rtgs) {
      const f = (this.posOf(r).x - r.block.geom.x0) / r.block.geom.length;
      this.rtgTrack.set(r.id, [{ t0: 0, t1: 0, b0: r.block.id, f0: f, b1: r.block.id, f1: f }]);
    }
    for (const b of this.blocks) this.yardWait.set(b.id, []);
    for (const eq of this.allEquipment()) this.setState(eq, 'idle', 'no work');
  }

  allEquipment(): Equipment[] {
    return [...this.qcs, ...this.trucks, ...this.rtgs];
  }

  /**
   * Weekly berth plan and service-to-service transshipment matrix.
   * Each service calls once a week in a fixed berth window. matrix[i][j] is how many boxes one call of service i
   * discharges for service j; they wait in the yard for j's next call at least `connectionH` later. Calls of the
   * week before the simulation starts are not simulated: their boxes are the yard inventory at the start.
   * Every call gets an actual arrival time: on time, a few hours late or very late.
   */
  private buildBerthPlan(): void {
    const c = this.cfg;
    const W = 7 * 86400;
    const S = Math.min(c.services, SERVICE_DEFS.length);
    // Matrix: a random discharge per call, spread over a few other services.
    this.matrix = [];
    for (let i = 0; i < S; i++) {
      const total = this.rng.int(c.minMoves, c.maxMoves);
      const w = Array.from({ length: S }, (_, j): number => (j === i || this.rng.next() < 0.3 ? 0 : this.rng.range(0.1, 1)));
      if (!w.some((x) => x > 0)) w[(i + 1) % S] = 1;
      const sum = w.reduce((a, b) => a + b, 0);
      this.matrix.push(w.map((x) => Math.round((total * x) / sum)));
    }
    if (c.weeklyMoves) {
      // Every box is discharged once and loaded once, so a week has twice as many moves as boxes.
      const k = c.weeklyMoves / (2 * this.matrix.flat().reduce((a, b) => a + b, 0));
      this.matrix = this.matrix.map((row) => row.map((x) => Math.round(x * k)));
    }
    for (let i = 0; i < S; i++) {
      const def = SERVICE_DEFS[i];
      const moves = this.matrix[i].reduce((a, b) => a + b, 0) + this.matrix.reduce((a, row) => a + row[i], 0);
      this.services.push({
        id: def.code,
        name: def.name,
        color: VESSEL_COLORS[i % VESSEL_COLORS.length],
        windowStart: Math.round(((i * 7 * 24) / S + this.rng.range(0, 8)) * 3600),
        windowH: Math.ceil(moves / (avgQcsPerBerth(c) * c.plannedQcMovesPerHour)) + 3,
        vessels: [0, 1, 2, 3].map((k) => VESSEL_NAMES[(i * 4 + k) % VESSEL_NAMES.length]),
        calls: [],
      });
    }
    // Calls for week -1 (not simulated) up to the last simulated week.
    const allCalls: Visit[] = [];
    for (let week = -1; week < c.weeks; week++) {
      for (const svc of this.services) {
        const sched = week * W + svc.windowStart;
        const r = this.rng.next();
        const delayH =
          r < c.delay.onTime ? this.rng.range(-1, 1) : r < c.delay.onTime + c.delay.late ? this.rng.range(...c.delay.lateH) : this.rng.range(...c.delay.veryLateH);
        const v: Visit = {
          id: `${svc.id}-W${week + 1}`,
          vessel: svc.vessels[(week + 1) % svc.vessels.length],
          service: svc,
          week,
          color: svc.color,
          scheduledArrival: sched,
          scheduledDeparture: sched + svc.windowH * 3600,
          eta: Math.max(15 * 60, sched + delayH * 3600),
          delayS: 0,
          anchorageReason: null,
          rolled: 0,
          length: 0,
          bays: 0,
          state: 'planned',
          berth: -1,
          x0: 0,
          motion: null,
          arrivedAt: null,
          berthedAt: null,
          departedAt: null,
          inbound: [],
          outbound: [],
          badPlan: false,
          dischargeDone: 0,
          loadDone: 0,
          orders: [],
        };
        v.delayS = v.eta - v.scheduledArrival;
        svc.calls.push(v);
        allCalls.push(v);
        this.callById.set(v.id, v);
        if (week >= 0) this.visits.push(v);
      }
    }
    this.visits.sort((a, b) => a.scheduledArrival - b.scheduledArrival);
    // Boxes: each call's discharge goes to the next call of each target service.
    for (const from of allCalls) {
      const i = this.services.indexOf(from.service);
      for (let j = 0; j < this.services.length; j++) {
        const planned = this.matrix[i][j];
        if (!planned) continue;
        const n = Math.max(0, Math.round(planned * (1 + this.rng.range(-c.callVariation, c.callVariation))));
        const to = this.services[j].calls.find((x) => x.scheduledArrival >= from.scheduledArrival + c.connectionH * 3600) ?? null;
        // A call of j alongside when this one arrives: boxes for it are discharged and loaded while both work.
        const hot =
          from.week >= 0 && c.hotTransship.share > 0
            ? (this.services[j].calls.find((x) => x.week >= 0 && x.scheduledArrival < from.scheduledArrival && x.scheduledDeparture >= from.scheduledArrival + c.hotTransship.minH * 3600) ?? null)
            : null;
        const hotRng = stream(c.seed, 'hot', from.id, this.services[j].id);
        const cargoRng = stream(c.seed, 'cargo', from.id, this.services[j].id);
        const cargo = () => drawCargo(this.services[j].id, c.cargo.mix, cargoRng);
        for (let k = 0; k < n; k++) {
          if (hot && hotRng.next() < c.hotTransship.share) {
            const box = this.newContainer(from.id, hot.id, 'vessel', cargo());
            from.inbound.push(box);
            hot.outbound.push(box);
            continue;
          }
          if (from.week < 0) {
            if (!to || to.week < 0) continue;
            const slot = this.allocSlot(this.layout.width / 2, true);
            if (!slot) break;
            const box = this.newContainer(from.id, to.id, 'yard', cargo());
            box.block = slot.block;
            box.bay = slot.bay;
            to.outbound.push(box);
          } else {
            const box = this.newContainer(from.id, to && to.week >= 0 ? to.id : null, 'vessel', cargo());
            from.inbound.push(box);
            if (to && to.week >= 0) to.outbound.push(box);
          }
        }
      }
    }
    for (const v of this.visits) {
      const moves = v.inbound.length + v.outbound.length;
      v.length = Math.min(366, Math.max(150, 130 + moves / 14));
      v.bays = Math.max(6, Math.floor(v.length / GEOM.vesselBay) - 1);
      for (const b of v.inbound) b.vesselBay = this.rng.int(0, v.bays - 1);
      for (const b of v.outbound) b.vesselBay = this.rng.int(0, v.bays - 1);
      if (c.policy.stacks) this.stowByPort(v);
      this.drawStowage(v);
      this.ev.schedule(v.eta, () => this.vesselArrives(v));
    }
  }

  /**
   * With the cargo split, the load plan gives each vessel bay one port of discharge, in proportion to the
   * boxes for each port and mixed along the vessel, so every QC loads for several ports.
   */
  private stowByPort(v: Visit): void {
    const byPort = new Map<string, Container[]>();
    for (const b of v.outbound) {
      const list = byPort.get(b.pod);
      if (list) list.push(b);
      else byPort.set(b.pod, [b]);
    }
    const ports = [...byPort].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
    const bays = new Map<string, number[]>(ports.map(([p]) => [p, []]));
    for (let bay = 0; bay < v.bays && ports.length; bay++) {
      const short = ([p, boxes]: [string, Container[]]) => (boxes.length / v.outbound.length) * (bay + 1) - bays.get(p)!.length;
      const next = ports.reduce((a, b) => (short(b) > short(a) ? b : a));
      bays.get(next[0])!.push(bay);
    }
    const rng = stream(this.cfg.seed, 'stow', v.id);
    for (const [p, boxes] of ports) {
      const own = bays.get(p)!;
      for (const b of boxes) b.vesselBay = own.length ? rng.pick(own) : rng.int(0, v.bays - 1);
    }
  }

  /** Order boxes are worked along the vessel: by bay, and with the cargo split heavy boxes first within a bay. */
  private byBay = (a: WorkOrder, b: WorkOrder): number =>
    a.container.vesselBay - b.container.vesselBay ||
    a.container.slot - b.container.slot ||
    (this.cfg.policy.stacks && a.kind === 'load' ? WEIGHT_RANK[b.container.weightClass] - WEIGHT_RANK[a.container.weightClass] : 0);

  /** Boxes moved so far between services: discharged[i][j] left service i for j, loaded[i][j] went on board j. */
  matrixActual(): { discharged: number[][]; loaded: number[][] } {
    const S = this.services.length;
    const zero = () => Array.from({ length: S }, () => new Array<number>(S).fill(0));
    const discharged = zero();
    const loaded = zero();
    const idx = new Map(this.services.map((s, i) => [s.id, i]));
    for (const b of this.containers) {
      const from = this.callById.get(b.from);
      const to = b.to ? this.callById.get(b.to) : null;
      if (!from || !to) continue;
      const i = idx.get(from.service.id)!;
      const j = idx.get(to.service.id)!;
      if (from.week >= 0 && b.loc !== 'vessel' && b.loc !== 'qc') discharged[i][j]++;
      if (b.loc === 'loaded') loaded[i][j]++;
    }
    return { discharged, loaded };
  }

  private newContainer(from: string, to: string | null, loc: Container['loc'], cargo: Pick<Container, 'pod' | 'weightClass' | 'weightT'>): Container {
    const n = this.containers.length + 1;
    const box: Container = { id: `TCLU${String(n).padStart(7, '0')}`, from, to, loc, block: null, bay: 0, vesselBay: 0, slot: 0, planClass: cargo.weightClass, ...cargo, reserved: false, restow: 0, twistlockMin: 0 };
    this.containers.push(box);
    return box;
  }

  private scheduleClock(): void {
    const shiftS = this.cfg.shiftH * 3600;
    const nextShift = () => {
      this.shift++;
      this.shiftStart = this.now;
      if (this.cfg.handoverMin > 0) for (const eq of this.allEquipment()) eq.handoverDue = true;
      for (const eq of this.allEquipment()) eq.alarmActive = false;
      this.assignCrews();
      this.ev.after(shiftS, nextShift);
    };
    this.ev.schedule(shiftS, nextShift);
    const tick = () => {
      this.checkAlarms();
      this.checkCutoffs();
      this.ev.after(60, tick);
    };
    this.ev.schedule(60, tick);
  }

  // ---------------------------------------------------------------- state bookkeeping

  private setState(eq: Equipment, state: EqState, reason: string, waitingFor: string | null = null, fact?: WaitFact): void {
    const now = this.now;
    if (eq.openWait && (state !== 'waiting' || eq.openWait.blocker !== waitingFor || eq.openWait.reason !== reason)) {
      eq.openWait.end = now;
      this.closedWaits.push(eq.openWait);
      if (eq.openWait.on === 'RTG' && eq.openWait.place) this.addYardWait(eq.openWait.place, eq.openWait.start, now);
      eq.openWait = null;
    }
    if (state === 'waiting' && !eq.openWait) {
      const w: WaitRecord = { eq, reason, blocker: waitingFor, start: now, end: null, ...fact };
      this.waits.push(w);
      eq.openWait = w;
    }
    if (!eq.openState || eq.openState.state !== state) {
      if (eq.openState) eq.openState.end = now;
      const s: StateRecord = { eq, state, start: now, end: null };
      this.states.push(s);
      let list = this.eqStates.get(eq.id);
      if (!list) this.eqStates.set(eq.id, (list = []));
      list.push(s);
      eq.openState = s;
      eq.stateSince = now;
    }
    const changed = eq.state !== state;
    eq.state = state;
    eq.reason = reason;
    eq.waitingFor = waitingFor;
    // A crane that stops or starts again changes what the trucks queued for it are waiting on.
    if (changed && eq.kind === 'RTG') for (const r of (eq as RTG).queue) this.rtgWait(eq as RTG, r, true);
    if (changed && eq.kind === 'QC') for (const t of (eq as QC).truckQueue) this.qcWait(eq as QC, t, true);
    const act = eq.openActivity;
    if (!act || act.state !== state || act.reason !== reason || act.waitingFor !== waitingFor) {
      if (act) act.end = now;
      const holding = eq.kind === 'QC' ? (eq as QC).holding : null;
      const serving = eq.kind === 'RTG' ? (eq as RTG).serving : null;
      const order = eq.order ?? holding ?? serving?.order ?? null;
      const rec: ActivityRecord = {
        state,
        reason,
        waitingFor,
        order: order ? order.id : null,
        box: eq.carrying?.id ?? order?.container.id ?? null,
        start: now,
        end: null,
      };
      let list = this.eqActivity.get(eq.id);
      if (!list) this.eqActivity.set(eq.id, (list = []));
      list.push(rec);
      eq.openActivity = rec;
    }
  }

  /**
   * A truck waiting for an RTG: queueing when the RTG is at its block and working (serving another truck or
   * coming along the block to this one), waiting for an absent RTG when it is in another block or stopped.
   */
  private rtgWait(rtg: RTG, req: RtgRequest, refresh = false): void {
    const t = req.truck;
    if (refresh && (t.state !== 'waiting' || t.waitingFor !== rtg.id)) return;
    const stopped = STOPPED_STATES.includes(rtg.state);
    const coming = rtg.serving === req;
    const here = !stopped && rtg.block === req.block && !(coming && rtg.changingBlock);
    const reason = coming ? (here ? `${rtg.id} on its way` : `${rtg.id} coming from another block`) : here ? `queue for ${rtg.id}` : stopped ? `waiting for ${rtg.id} (${rtg.state})` : `waiting for ${rtg.id} (in another block)`;
    this.setState(t, 'waiting', reason, rtg.id, { on: 'RTG', place: req.block.id, order: req.order.id, presence: here ? 'queue' : 'absent' });
  }

  /** A truck at a QC: queueing while the QC works, waiting for an absent QC while it is stopped. */
  private qcWait(qc: QC, t: Truck, refresh = false): void {
    if (refresh && (t.state !== 'waiting' || t.waitingFor !== qc.id)) return;
    const stopped = STOPPED_STATES.includes(qc.state);
    this.setState(t, 'waiting', stopped ? `waiting for ${qc.id} (${qc.state})` : `queue at ${qc.id}`, qc.id, { on: 'QC', place: qc.id, order: t.order?.id, presence: stopped ? 'absent' : 'queue' });
  }

  /** Moves finished in the last `windowS` seconds, as moves per hour. */
  movesPerHour(eq: Equipment, windowS = 900): number {
    const done = this.eqDone.get(eq.id);
    if (!done) return 0;
    let n = 0;
    for (let i = done.length - 1; i >= 0 && done[i] > this.now - windowS; i--) n++;
    return (n * 3600) / windowS;
  }

  private addYardWait(block: string, a: number, b: number): void {
    const buckets = this.yardWait.get(block)!;
    const B = this.yardBucketS;
    for (let k = Math.floor(a / B); k * B < b; k++) {
      const s = Math.max(a, k * B);
      const e = Math.min(b, (k + 1) * B);
      while (buckets.length <= k) buckets.push(0);
      buckets[k] += e - s;
    }
  }

  /** Current position of a piece of equipment (at the current sim time). */
  posOf(eq: Equipment, t = this.now): Point {
    return motionAt(eq.motion, t).p;
  }

  private stayAt(eq: Equipment, p: Point): void {
    eq.motion = makeMotion([p], this.now, 1);
  }

  private startTask(order: WorkOrder, step: TaskStep, eq: Equipment, block?: string): TaskRecord {
    const task: TaskRecord = { id: this.nextId('TK'), order, step, eq, start: this.now, end: null, block };
    order.tasks.push(task);
    this.tasks.push(task);
    order.holder = eq;
    return task;
  }

  private endTask(task: TaskRecord): void {
    task.end = this.now;
    this.closedTasks.push(task);
    let done = this.eqDone.get(task.eq.id);
    if (!done) this.eqDone.set(task.eq.id, (done = []));
    done.push(this.now);
    task.eq.lastCompletion = this.now;
    task.eq.alarmActive = false;
  }

  /**
   * A decision point: before taking new work, equipment may break down, hand over to the next shift or go refuel.
   * Breakdowns only bite at decision points, so a box is never dropped half-way.
   */
  private checkpoint(eq: Equipment, cont: () => void): void {
    const now = this.now;
    if (now >= eq.nextBreakdownAt) {
      const spec = this.breakdownSpec(eq.kind);
      const drawn = eq.luck.range(spec.mttrMin[0], spec.mttrMin[1]) * 60;
      this.setState(eq, 'broken', 'breakdown');
      const id = this.nextId('BD');
      const f = this.cfg.fixes;
      // The draw is always taken, so the machine's stream stays the same when an estimate replaces it.
      const repair = f.repairS !== undefined && f.only?.includes(id) ? f.repairS : drawn;
      this.equipmentEvents.push({ id, kind: 'breakdown', eq, start: now, end: now + repair });
      const covered = this.fixApplies(id, repair) && ((eq.kind === 'RTG' && f.rtgCover) || (eq.kind === 'QC' && f.qcCover && !!(eq as QC).visit));
      // Covered from when the decision takes effect: now, or later ("act from now", coverAt).
      let out = false;
      const goOut = () => {
        if (eq.state !== 'broken' || out || (eq.kind === 'QC' && !(eq as QC).visit)) return;
        out = true;
        this.takeOutOfService(eq);
      };
      if (covered && f.coverAt !== undefined && f.coverAt > now) {
        if (f.coverAt < now + repair) this.ev.schedule(f.coverAt, goOut);
      } else if (covered) goOut();
      this.ev.after(repair, () => {
        eq.nextBreakdownAt = this.now + eq.luck.exp(spec.mtbfH * 3600);
        if (out) this.backInService(eq);
        this.checkpoint(eq, cont);
      });
      return;
    }
    if (eq.crewOff) {
      // No gang or driver this shift: the machine stands until the next shift brings one.
      this.startCrewStop(eq);
      this.crewIdle.delete(eq);
      this.ev.schedule(eq.crewStop!.end + 1, () => this.checkpoint(eq, cont));
      return;
    }
    const storm = eq.kind === 'QC' ? this.stormAt(now) : null;
    if (storm) {
      // Over the wind limit: the QC parks its boom and waits for the wind to drop.
      this.setState(eq, 'stopped', `high wind (${storm.windKph} km/h)`);
      this.equipmentEvents.push({ id: this.nextId('WX'), kind: 'weather', eq, start: now, end: storm.end, storm: storm.id, cause: `high wind ${storm.windKph} km/h` });
      this.ev.schedule(storm.end, () => this.checkpoint(eq, cont));
      return;
    }
    if (eq.handoverDue) {
      eq.handoverDue = false;
      const d = this.cfg.handoverMin * 60 * eq.luck.range(0.6, 1.4);
      this.setState(eq, 'handover', 'shift handover');
      this.equipmentEvents.push({ id: this.nextId('HO'), kind: 'handover', eq, start: now, end: now + d });
      this.ev.after(d, () => this.checkpoint(eq, cont));
      return;
    }
    if (eq.kind !== 'QC' && eq.fuel < this.cfg.refuelBelow && !eq.carrying) {
      this.refuel(eq, () => this.checkpoint(eq, cont));
      return;
    }
    cont();
  }

  private refuel(eq: Equipment, cont: () => void): void {
    const finish = (mins: [number, number]) => {
      const d = eq.luck.range(mins[0], mins[1]) * 60;
      this.setState(eq, 'refuel', 'refuelling');
      this.equipmentEvents.push({ id: this.nextId('RF'), kind: 'refuel', eq, start: this.now, end: this.now + d });
      this.ev.after(d, () => {
        eq.fuel = 1;
        cont();
      });
    };
    if (eq.kind === 'TRUCK') {
      const st = this.layout.fuelStation;
      this.drive(eq as Truck, { x: st.x - this.ops(eq).range(0, 30), y: st.y }, 'to fuel station', () => finish(this.cfg.truckRefuelMin));
    } else {
      finish(this.cfg.rtgRefuelMin); // a fuel bowser comes to the RTG
    }
  }

  // ---------------------------------------------------------------- vessels

  private vesselArrives(v: Visit): void {
    v.arrivedAt = this.now;
    // The free berth with the most QCs (the south quay's berth has 5, the main quay's 3).
    let berth = -1;
    this.berthOccupant.forEach((o, i) => {
      if (o === null && (berth < 0 || this.layout.berths[i].qcs > this.layout.berths[berth].qcs)) berth = i;
    });
    if (berth < 0) {
      v.state = 'anchorage';
      // The berth expected to free first decides the wait.
      const occ = this.berthOccupant.filter((o): o is Visit => o !== null);
      const first = occ.reduce((a, b) => (a.scheduledDeparture <= b.scheduledDeparture ? a : b));
      const over = this.now > first.scheduledDeparture ? `, ${fmtH(this.now - first.scheduledDeparture)} over its window` : '';
      v.anchorageReason = `all berths busy, next to leave ${first.id}${over}`;
      this.anchorage.push(v);
      return;
    }
    this.berthVessel(v, berth);
  }

  private berthVessel(v: Visit, berth: number): void {
    const b = this.layout.berths[berth];
    this.berthOccupant[berth] = v;
    v.berth = berth;
    v.x0 = b.x0 + (b.x1 - b.x0 - v.length) / 2;
    v.state = 'approaching';
    const approach = 25 * 60;
    v.motion = makeMotion([{ x: v.x0 - 200, y: -420 }, { x: v.x0, y: -GEOM.vesselBeam / 2 - 6 }], this.now, 1, approach);
    v.motion.t1 = this.now + approach;
    this.ev.after(approach, () => this.startVesselWork(v));
  }

  private vesselBayX(v: Visit, bay: number): number {
    return v.x0 + 8 + (bay + 0.5) * GEOM.vesselBay;
  }

  private startVesselWork(v: Visit): void {
    v.state = 'berthed';
    v.berthedAt = this.now;
    const qcs = this.qcs.filter((q) => q.berth === v.berth && (q.visit === null || q.visit === v));
    const section = (bay: number) => Math.min(qcs.length - 1, Math.floor((bay / v.bays) * qcs.length));
    const mk = (kind: OrderKind, box: Container): WorkOrder => {
      const qc = qcs[section(box.vesselBay)];
      const o: WorkOrder = {
        id: this.nextId(kind === 'discharge' ? 'WD' : 'WL'),
        kind,
        container: box,
        visit: v,
        qc,
        created: this.now,
        started: null,
        completed: null,
        holder: null,
        alarmed: false,
        rolled: false,
        seq: 0,
        tasks: [],
      };
      this.orders.push(o);
      this.orderById.set(o.id, o);
      v.orders.push(o);
      return o;
    };
    for (const qc of qcs) {
      qc.visit = v;
      qc.done = false;
      qc.dischargeQueue = [];
      qc.loadPending = [];
      qc.workSince = this.now;
      qc.lastCompletion = this.now;
      for (const t of qc.trucks) {
        t.workSince = this.now;
        t.lastCompletion = this.now;
      }
    }
    for (const box of v.inbound) {
      const o = mk('discharge', box);
      o.qc.dischargeQueue.push(o);
    }
    for (const box of v.outbound) {
      box.slot = 0;
      const o = mk('load', box);
      o.qc.loadPending.push(o);
    }
    for (const qc of qcs) {
      qc.dischargeQueue.sort((a, b) => a.container.vesselBay - b.container.vesselBay);
      qc.loadPending.sort(this.byBay);
      if (this.policy) this.numberSlots(qc);
      qc.loadOpen = qc.loadPending.length;
      this.qcNext(qc);
      for (const t of qc.trucks) this.wakeTruck(t);
    }
    // One shared pool: parked trucks of other quay cranes can come and help.
    if (this.policy) for (const t of this.trucks) if (t.parked && t.state === 'idle') this.wakeTruck(t);
  }

  /** Fix the load plan of a QC's bays: each box's slot and the weight class planned there. */
  private numberSlots(qc: QC): void {
    const next = new Map<number, number>();
    for (const { container: c } of qc.loadPending) {
      c.slot = next.get(c.vesselBay) ?? 0;
      c.planClass = c.weightClass;
      next.set(c.vesselBay, c.slot + 1);
    }
  }

  private checkVesselDone(v: Visit): void {
    if (v.state !== 'berthed') return;
    const qcs = this.qcs.filter((q) => q.visit === v);
    if (!qcs.every((q) => q.done || ((q.outOfService || q.leaving) && !q.holding && !q.hoisting && q.loadOpen === 0 && !q.dischargeQueue.length))) return;
    v.state = 'departing';
    const leave = 20 * 60;
    v.motion = makeMotion([{ x: v.x0, y: -GEOM.vesselBeam / 2 - 6 }, { x: v.x0 + 250, y: -420 }], this.now, 1, leave);
    for (const qc of qcs) {
      qc.visit = null;
      qc.done = true;
      // A QC that came from another berth to help goes back to its own vessel, if one is working there.
      const home = this.berthOccupant[qc.berth];
      qc.helping = undefined;
      qc.leaving = false;
      if (qc.berth !== v.berth && home && home.state === 'berthed' && !qc.outOfService) {
        qc.visit = home;
        qc.done = false;
        this.rebalance(home, 'helper back');
      }
    }
    this.ev.after(leave, () => {
      v.state = 'gone';
      v.departedAt = this.now;
      this.berthOccupant[v.berth] = null;
      const next = this.anchorage.shift();
      if (next) {
        next.anchorageReason = null;
        this.berthVessel(next, v.berth);
      }
    });
  }

  // ---------------------------------------------------------------- fixes: covering a broken machine

  /** Two berths on the same quay: a QC can gantry between them. */
  private sameQuay(a: number, b: number): boolean {
    return this.layout.berths[a].quay === this.layout.berths[b].quay;
  }

  private takeOutOfService(eq: Equipment): void {
    eq.outOfService = true;
    if (eq.kind === 'RTG') return this.coverBlocks();
    const qc = eq as QC;
    const v = qc.visit!;
    // An idle QC on the next berth along joins (the QCs in between each shift one section towards the gap).
    const away = (b: number) => this.qcs.some((q) => q.berth === b && q.helping);
    const others = this.qcs.filter((q) => q !== qc && !q.outOfService && q.state !== 'broken' && q.visit === null && !q.busy && Math.abs(q.berth - v.berth) === 1 && this.sameQuay(q.berth, v.berth) && !away(q.berth));
    const free = others.filter((q) => !this.berthOccupant[q.berth] || this.berthOccupant[q.berth]!.state !== 'berthed');
    const helper = free.sort((a, b) => Math.abs(a.homeX - qc.homeX) - Math.abs(b.homeX - qc.homeX))[0];
    if (helper) {
      helper.visit = v;
      helper.done = false;
      helper.helping = qc;
    }
    this.rebalance(v, 'cover');
  }

  private backInService(eq: Equipment): void {
    eq.outOfService = false;
    if (eq.kind === 'RTG') return this.coverBlocks();
    const qc = eq as QC;
    for (const h of this.qcs) if (h.helping === qc) h.leaving = true;
    if (qc.visit && qc.visit.state === 'berthed') {
      qc.done = false;
      this.rebalance(qc.visit, 'back');
    }
  }

  /** A helper that is no longer needed goes back to its own berth, with its trucks, and joins the vessel there. */
  private sendHelperHome(qc: QC): void {
    const v = qc.visit;
    qc.leaving = false;
    qc.helping = undefined;
    qc.visit = null;
    if (v) {
      const stay = this.qcs.filter((q) => q.visit === v && !q.outOfService);
      // Its trucks stay with the vessel it helped only if that vessel still has QCs; else they come along.
      void stay;
    }
    const home = this.berthOccupant[qc.berth];
    if (home && home.state === 'berthed') {
      qc.visit = home;
      qc.done = false;
      this.rebalance(home, 'helper back');
    } else this.gantry(qc, qc.homeX, () => this.setState(qc, 'idle', 'no vessel'));
  }

  /**
   * Spread a vessel's remaining discharge and load over the QCs working it that are in service, in contiguous
   * bay sections along the quay so they never cross, and move trucks from QCs out of service to them.
   */
  private rebalance(v: Visit, why: 'cover' | 'back' | 'helper back'): void {
    const all = this.qcs.filter((q) => q.visit === v);
    const off = (q: QC) => !!q.outOfService || !!q.leaving;
    const cranes = all.filter((q) => !off(q)).sort((a, b) => this.posOf(a).x - this.posOf(b).x);
    if (!cranes.length) return;
    const split = (orders: WorkOrder[]) => {
      orders.sort(this.byBay);
      const out: WorkOrder[][] = cranes.map(() => []);
      orders.forEach((o, i) => out[Math.min(cranes.length - 1, Math.floor((i * cranes.length) / orders.length))].push(o));
      return out;
    };
    const dis = split(all.flatMap((q) => q.dischargeQueue));
    const load = split(all.flatMap((q) => q.loadPending));
    for (const q of all) {
      q.dischargeQueue = [];
      q.loadPending = [];
    }
    cranes.forEach((q, i) => {
      for (const o of dis[i]) o.qc = q;
      for (const o of load[i]) o.qc = q;
      q.dischargeQueue = dis[i];
      q.loadPending = load[i];
    });
    // Loads already on their way to a QC out of service go to the nearest QC in service instead.
    const out = all.filter(off);
    void out;
    const nearest = (x: number) => cranes.reduce((b, q) => (Math.abs(this.posOf(q).x - x) < Math.abs(this.posOf(b).x - x) ? q : b));
    for (const o of v.orders) {
      if (o.kind !== 'load' || o.completed !== null || o.rolled || !o.started || !out.includes(o.qc)) continue;
      if (o.container.loc === 'qc' || o.container.loc === 'loaded') continue;
      // Not one a QC is serving right now (a QC leaving finishes what it has in hand).
      const tr = this.trucks.find((t) => t.order === o);
      if (tr && (tr.reason === 'under QC' || (tr.openWait?.on === 'QC' && !all.some((q) => q.truckQueue.includes(tr))))) continue;
      o.qc = nearest(this.posOf(o.qc).x);
    }
    for (const q of all) q.loadOpen = q.loadPending.length + v.orders.filter((o) => o.kind === 'load' && o.qc === q && o.started && o.completed === null && !o.rolled).length;
    // Trucks: QCs out of service give up all theirs; the others even out, moving only trucks that are free
    // (not carrying a box and not queued). Trucks queued at a QC out of service leave the queue.
    const out_ = all.filter(off);
    const total = all.reduce((n, q) => n + q.trucks.length, 0);
    const target = new Map(cranes.map((q, i) => [q, Math.floor(total / cranes.length) + (i < total % cranes.length ? 1 : 0)]));
    const free = (t: Truck) => !t.carrying && !t.headingToQc && !all.some((q) => q.truckQueue.includes(t));
    const moving: Truck[] = [];
    for (const q of all) {
      // A QC going out of service keeps one truck while it still has a box in hand.
      const keep = off(q) ? (q.holding || q.hoisting || q.loadOpen > 0 ? 1 : 0) : target.get(q)!;
      for (const t of [...q.trucks].reverse()) {
        if (q.trucks.length <= keep) break;
        if (!off(q) && !free(t)) continue;
        q.trucks = q.trucks.filter((x) => x !== t);
        moving.push(t);
      }
    }
    for (const t of moving) {
      const to = cranes.reduce((b, q) => (q.trucks.length - target.get(q)! < b.trucks.length - target.get(b)! ? q : b));
      t.qc = to;
      t.slot = to.trucks.length;
      to.trucks.push(t);
    }
    // Queued trucks whose box now goes to another QC drive there; empty ones at a QC out of service leave.
    for (const q of all) {
      const leave = q.truckQueue.filter((t) => (t.carrying && t.order ? t.order.qc !== q : off(q) && !q.holding));
      if (!leave.length) continue;
      q.truckQueue = q.truckQueue.filter((t) => !leave.includes(t));
      this.layoutQueue(q);
      for (const t of leave) {
        if (t.carrying && t.order) {
          const to = t.order.qc;
          this.drive(t, this.queuePoint(to, to.truckQueue.length), `to ${to.id}`, () => this.arriveAtQc(t));
        } else this.truckNext(t);
      }
    }
    this.qcCovers.push({ at: this.now, visit: v.id, out: out.map((q) => q.id).join(',') || '', cranes: cranes.map((q) => q.id), back: why !== 'cover' });
    for (const q of cranes) {
      const has = q.dischargeQueue.length > 0 || q.loadOpen > 0;
      if (has) q.done = false;
      // An idle QC (finished its section, or just joined) starts on its new section.
      if (has && !q.busy && q.mode === 'none' && !q.holding && !q.hoisting) this.qcNext(q);
      for (const t of q.trucks) if (t.parked) this.wakeTruck(t);
    }
  }

  // ---------------------------------------------------------------- quay cranes

  private qcNext(qc: QC): void {
    qc.busy = true;
    qc.mode = 'none';
    this.checkpoint(qc, () => {
      const v = qc.visit;
      if (!v || v.state !== 'berthed') {
        qc.busy = false;
        this.setState(qc, 'idle', 'no vessel');
        return;
      }
      const o = qc.dischargeQueue.shift();
      if (o) {
        o.started = this.now;
        this.scheduleOrderAlarm(o);
        qc.hoisting = true;
        this.gantry(qc, this.vesselBayX(v, o.container.vesselBay), () => this.vesselPlanDelay(qc, o.container, true, () => {
          const task = this.startTask(o, 'qc_discharge', qc);
          this.setState(qc, 'working', 'lifting from vessel');
          this.ev.after(this.ops(qc).range(...this.cfg.qcHoistS), () => {
            o.container.loc = 'qc';
            qc.holding = o;
            qc.hoisting = false;
            (o as WorkOrder & { _qcTask?: TaskRecord })._qcTask = task;
            qc.busy = false;
            qc.mode = 'needEmptyTruck';
            this.qcServe(qc);
          });
        }));
        return;
      }
      // Discharge finished: empty trucks still queueing can start on the load.
      for (const t of qc.truckQueue.filter((t) => !t.carrying)) {
        qc.truckQueue = qc.truckQueue.filter((x) => x !== t);
        this.truckNext(t);
      }
      this.layoutQueue(qc);
      if (qc.loadOpen > 0) {
        qc.busy = false;
        qc.mode = 'needLoadedTruck';
        this.qcServe(qc);
        return;
      }
      qc.busy = false;
      qc.done = true;
      this.setState(qc, 'idle', 'vessel finished');
      for (const t of qc.trucks) this.wakeTruck(t);
      if (qc.leaving) this.sendHelperHome(qc);
      this.checkVesselDone(v);
    });
  }

  private gantry(qc: QC, x: number, then: () => void): void {
    const p = this.posOf(qc);
    if (Math.abs(p.x - x) < 1) return then();
    qc.motion = makeMotion([p, { x, y: p.y }], this.now, this.cfg.qcGantrySpeed);
    this.qcTrack.get(qc.id)!.push({ t0: this.now, t1: qc.motion.t1, x0: p.x, x1: x });
    this.setState(qc, 'driving', 'gantry to bay');
    this.ev.schedule(qc.motion.t1, then);
  }

  /** The QC is free and needs a truck: an empty one (discharge) or one with a box (load). */
  private qcServe(qc: QC): void {
    if (qc.busy || qc.mode === 'none') return;
    const v = qc.visit!;
    if (qc.mode === 'needEmptyTruck') {
      const t = qc.truckQueue.find((x) => !x.carrying);
      if (!t) {
        this.setState(qc, 'waiting', 'waiting for a truck', this.expectedTruck(qc, false), { on: 'Truck', place: qc.id, order: qc.holding?.id });
        return;
      }
      const o = qc.holding!;
      if (qc.openWait) qc.openWait.order = o.id;
      if (t.openWait) t.openWait.order = o.id;
      qc.busy = true;
      qc.mode = 'none';
      qc.truckQueue = qc.truckQueue.filter((x) => x !== t);
      this.setState(qc, 'working', 'setting box on truck');
      this.setState(t, 'working', 'under QC');
      this.ev.after(this.ops(qc).range(...this.cfg.qcSetS), () => {
        const qcTask = (o as WorkOrder & { _qcTask?: TaskRecord })._qcTask!;
        this.endTask(qcTask);
        qc.holding = null;
        o.container.loc = 'truck';
        t.carrying = o.container;
        t.order = o;
        t.lastLeftQc = this.now;
        t.headingToQc = false;
        this.layoutQueue(qc);
        this.truckToYard(t, o);
        this.qcNext(qc);
      });
      return;
    }
    // needLoadedTruck
    const next = this.policy?.nextLoad(qc);
    const t = next ? next.take : qc.truckQueue.find((x) => x.carrying);
    if (!t) {
      this.setState(qc, 'waiting', 'waiting for a truck with a box', next?.waitFor?.id ?? this.expectedTruck(qc, true), { on: 'Truck', place: qc.id });
      return;
    }
    const o = t.order!;
    if (qc.openWait) qc.openWait.order = o.id;
    qc.busy = true;
    qc.mode = 'none';
    qc.truckQueue = qc.truckQueue.filter((x) => x !== t);
    this.gantry(qc, this.vesselBayX(v, o.container.vesselBay), () => {
      const task = this.startTask(o, 'qc_load', qc);
      this.setState(qc, 'working', 'lifting from truck');
      this.setState(t, 'working', 'under QC');
      this.ev.after(this.ops(qc).range(...this.cfg.qcSetS), () => {
        const truckTask = o.tasks.find((k) => k.step === 'truck_to_quay' && k.end === null);
        if (truckTask) this.endTask(truckTask);
        o.container.loc = 'qc';
        t.carrying = null;
        t.order = null;
        t.lastLeftQc = this.now;
        this.layoutQueue(qc);
        this.truckNext(t);
        this.vesselPlanDelay(qc, o.container, false, () => {
          this.setState(qc, 'working', 'placing on vessel');
          this.ev.after(this.ops(qc).range(...this.cfg.qcHoistS), () => {
            o.container.loc = 'loaded';
            this.endTask(task);
            this.completeOrder(o);
            qc.loadOpen--;
            this.qcNext(qc);
          });
        });
      });
    });
  }

  /** The truck a waiting QC is most likely waiting for: the next one due to arrive. */
  private expectedTruck(qc: QC, loaded: boolean): string | null {
    let best: Truck | null = null;
    let bestT = Infinity;
    for (const t of qc.trucks) {
      if (loaded && !t.carrying) continue;
      const due = t.headingToQc && t.state === 'driving' ? t.motion.t1 : t.state === 'broken' || t.state === 'refuel' ? -1 : t.lastLeftQc + 10_000;
      if (due < bestT) {
        bestT = due;
        best = t;
      }
    }
    if (!best && qc.trucks.length) best = qc.trucks.reduce((a, b) => (a.lastLeftQc <= b.lastLeftQc ? a : b));
    return best?.id ?? null;
  }

  private queuePoint(qc: QC, i: number): Point {
    return { x: this.posOf(qc).x - 4 - i * 17, y: GEOM.apronLaneY };
  }

  private layoutQueue(qc: QC): void {
    qc.truckQueue.forEach((t, i) => {
      if (t.state === 'waiting') {
        const p = this.posOf(t);
        const q = this.queuePoint(qc, i);
        t.motion = makeMotion([p, q], this.now, this.cfg.truckSpeed / 2);
      }
    });
  }

  // ---------------------------------------------------------------- trucks

  private parkingSpot(qc: QC, slot: number): Point {
    return { x: qc.homeX - 40 + slot * 16, y: GEOM.backRoadY };
  }

  private wakeTruck(t: Truck): void {
    if (t.parked) {
      t.parked = false;
      this.truckNext(t);
    } else t.wakeRequested = true;
  }

  private drive(t: Truck, to: Point, reason: string, then: () => void): void {
    const from = this.posOf(t);
    const pts = route(this.layout, from, to);
    const dist = pathLength(pts);
    t.motion = makeMotion(pts, this.now, this.cfg.truckSpeed, dist > 1 ? 4 : 0);
    t.fuel = Math.max(0, t.fuel - dist / (this.cfg.truckFuelKm * 1000));
    this.setState(t, 'driving', reason);
    this.ev.schedule(t.motion.t1, then);
  }

  private park(t: Truck, state: EqState = 'idle', reason = 'no work', blocker: string | null = null, fact?: WaitFact): void {
    t.headingToQc = false;
    this.drive(t, this.parkingSpot(t.qc, t.slot), 'to parking', () => {
      this.setState(t, state, reason, blocker, fact);
      t.parked = true;
      if (t.wakeRequested) {
        t.wakeRequested = false;
        t.parked = false;
        this.truckNext(t);
      }
    });
  }

  private truckNext(t: Truck): void {
    t.wakeRequested = false;
    t.parked = false;
    // Pools even out after a cover: a free truck moves to a QC on the same vessel that has two fewer.
    const v0 = t.qc.visit;
    if (v0 && (t.qc.outOfService || t.qc.leaving || this.cfg.fixes.qcCover)) {
      const short = this.qcs.find((q) => q.visit === v0 && q !== t.qc && !q.outOfService && !q.leaving && q.trucks.length < t.qc.trucks.length - 1);
      if (short) {
        t.qc.trucks = t.qc.trucks.filter((x) => x !== t);
        t.qc = short;
        t.slot = short.trucks.length;
        short.trucks.push(t);
      }
    }
    this.policy?.assignTruck(t);
    this.checkpoint(t, () => {
      const qc = t.qc;
      const v = qc.visit;
      if (!v || qc.done || v.state !== 'berthed') return this.park(t);
      if (this.needsEmptyTrucks(qc)) {
        t.headingToQc = true;
        const target = this.queuePoint(qc, qc.truckQueue.length);
        this.drive(t, target, `to ${qc.id}`, () => this.arriveAtQc(t));
        return;
      }
      const o = this.takeLoadOrder(qc);
      if (o) {
        o.started = this.now;
        this.scheduleOrderAlarm(o);
        t.order = o;
        const box = o.container;
        box.reserved = true;
        const task = this.startTask(o, 'truck_to_quay', t, box.block!.id);
        void task;
        this.drive(t, { x: bayX(box.block!.geom, box.bay) + this.ops(t).range(-3, 3), y: box.block!.geom.laneY }, `to ${box.block!.id}`, () =>
          this.requestRtg(t, box.block!, box.bay, 'pick', o),
        );
        return;
      }
      if (qc.loadPending.some((p) => p.container.loc === 'yard' && !p.container.reserved && this.isClosed(p.container.block))) {
        return this.park(t, 'waiting', 'block closed for maintenance', null, { on: 'Yard' });
      }
      if (qc.loadPending.length) {
        // Boxes for this vessel are still on their way in on another vessel.
        const bySource = new Map<string, number>();
        for (const p of qc.loadPending) if (p.container.loc !== 'yard') bySource.set(p.container.from, (bySource.get(p.container.from) ?? 0) + 1);
        const src = [...bySource.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? qc.loadPending[0].container.from;
        return this.park(t, 'waiting', 'cargo not in yard yet', src, { on: 'Vessel', visit: v.id });
      }
      this.park(t);
    });
  }

  /** Discharge work left at this QC that still needs an empty truck. */
  needsEmptyTrucks(qc: QC): boolean {
    return !qc.done && (qc.dischargeQueue.length > 0 || qc.holding !== null || qc.hoisting);
  }

  private loadSeq = 0;

  private takeLoadOrder(qc: QC): WorkOrder | null {
    const i = qc.loadPending.findIndex((o) => o.container.loc === 'yard' && !o.container.reserved && !this.isClosed(o.container.block));
    if (i < 0) return null;
    const k = this.policy ? this.policy.chooseBox(qc, i) : i;
    if (k !== i) {
      // The two boxes trade places in the load plan, so the slots are still filled in the planned sequence.
      const [a, b] = [qc.loadPending[i], qc.loadPending[k]];
      [a.container.vesselBay, b.container.vesselBay] = [b.container.vesselBay, a.container.vesselBay];
      [a.container.restow, b.container.restow] = [b.container.restow, a.container.restow];
      [a.container.slot, b.container.slot] = [b.container.slot, a.container.slot];
      [a.container.planClass, b.container.planClass] = [b.container.planClass, a.container.planClass];
      qc.loadPending[i] = b;
      qc.loadPending[k] = a;
    }
    const o = qc.loadPending.splice(i, 1)[0];
    o.seq = ++this.loadSeq;
    return o;
  }

  private arriveAtQc(t: Truck): void {
    const qc = t.carrying && t.order ? t.order.qc : t.qc;
    t.headingToQc = false;
    qc.truckQueue.push(t);
    this.qcWait(qc, t);
    this.layoutQueue(qc);
    // An empty truck that arrives after the discharge ended goes to fetch a load box instead.
    if (!t.carrying && !this.needsEmptyTrucks(qc)) {
      qc.truckQueue = qc.truckQueue.filter((x) => x !== t);
      this.layoutQueue(qc);
      this.truckNext(t);
      return;
    }
    this.qcServe(qc);
  }

  private truckToYard(t: Truck, o: WorkOrder): void {
    const slot = this.policy ? this.policy.chooseSlot(t, o) : this.allocSlot(this.posOf(t).x, false);
    if (!slot) {
      this.setState(t, 'waiting', 'yard full', null, { on: 'Yard', order: o.id });
      this.ev.after(120, () => this.truckToYard(t, o));
      return;
    }
    o.container.block = slot.block;
    o.container.bay = slot.bay;
    this.startTask(o, 'truck_to_yard', t, slot.block.id);
    this.drive(t, { x: bayX(slot.block.geom, slot.bay) + this.ops(t).range(-3, 3), y: slot.block.geom.laneY }, `to ${slot.block.id}`, () =>
      this.requestRtg(t, slot.block, slot.bay, 'stack', o),
    );
  }

  /** Pick a block and bay for a box: close to x, with room, and with a short RTG queue. Reserves the slot. */
  private allocSlot(x: number, initial: boolean): { block: Block; bay: number } | null {
    let best: Block | null = null;
    let bestScore = Infinity;
    for (const b of this.blocks) {
      const used = b.bayCount.reduce((a, c) => a + c, 0);
      const cap = b.capacityPerBay * b.geom.bays;
      if (used >= cap - 1) continue;
      // A closed block still draws its random number, so a closure does not reshuffle the other choices.
      if (!initial && this.isClosed(b)) {
        this.yardRng.next();
        continue;
      }
      const cx = b.geom.x0 + b.geom.length / 2;
      const q = b.rtg ? b.rtg.queue.length + (b.rtg.state === 'broken' ? 4 : 0) : 0;
      const score = initial
        ? this.rng.next()
        : Math.abs(cx - x) / 300 + b.geom.row * 0.25 + q * 1.5 + (used / cap) * 2.5 + this.yardRng.next() * 1.2;
      if (score < bestScore) {
        bestScore = score;
        best = b;
      }
    }
    if (!best) return null;
    const free: number[] = [];
    best.bayCount.forEach((c, i) => c < best!.capacityPerBay && free.push(i));
    const bay = (initial ? this.rng : this.yardRng).pick(free);
    best.bayCount[bay]++;
    return { block: best, bay };
  }

  // ---------------------------------------------------------------- RTGs

  private requestRtg(t: Truck, block: Block, bay: number, kind: 'stack' | 'pick', order: WorkOrder): void {
    const rtg = block.rtg!;
    const req: RtgRequest = { truck: t, block, bay, kind, order, at: this.now };
    rtg.queue.push(req);
    this.rtgWait(rtg, req);
    if (!rtg.busy) {
      rtg.workSince = this.now;
      rtg.lastCompletion = Math.max(rtg.lastCompletion, this.now);
      this.rtgNext(rtg);
    }
  }

  private rtgNext(rtg: RTG): void {
    rtg.busy = true;
    rtg.serving = null;
    this.checkpoint(rtg, () => {
      if (!rtg.queue.length) {
        rtg.busy = false;
        this.setState(rtg, 'idle', 'no work');
        return;
      }
      // Serve the current block first, then the oldest request.
      let i = this.policy ? this.policy.chooseTruck(rtg) : rtg.queue.findIndex((r) => r.block === rtg.block);
      if (i < 0) i = 0;
      const req = rtg.queue.splice(i, 1)[0];
      rtg.serving = req;
      const g = req.block.geom;
      const from = this.posOf(rtg);
      const to = { x: bayX(g, req.bay), y: g.rtgY };
      const change = req.block !== rtg.block ? this.cfg.rtgBlockChangeS : 0;
      const fromBlock = rtg.block;
      rtg.block = req.block;
      rtg.changingBlock = change > 0;
      rtg.motion = makeMotion([from, to], this.now, this.cfg.rtgSpeed, change);
      if (change) rtg.motion.t1 = this.now + Math.abs(to.x - from.x) / this.cfg.rtgSpeed + change;
      this.rtgTrack.get(rtg.id)!.push({
        t0: this.now,
        t1: rtg.motion.t1,
        b0: fromBlock.id,
        f0: (from.x - fromBlock.geom.x0) / fromBlock.geom.length,
        b1: req.block.id,
        f1: (to.x - g.x0) / g.length,
      });
      this.setState(rtg, 'driving', change ? `moving to ${req.block.id}` : 'gantry to bay');
      this.rtgWait(rtg, req);
      this.ev.schedule(rtg.motion.t1, () => {
        rtg.changingBlock = false;
        this.rtgHandle(rtg, req);
      });
    });
  }

  private rtgHandle(rtg: RTG, req: RtgRequest): void {
    const o = req.order;
    const t = req.truck;
    const task = this.startTask(o, req.kind === 'stack' ? 'rtg_stack' : 'rtg_pick', rtg, req.block.id);
    this.setState(rtg, 'working', req.kind === 'stack' ? 'stacking' : 'picking');
    this.setState(t, 'working', `under ${rtg.id}`);
    // Boxes on top of the one to pick are moved to other stacks in the bay first.
    let digS = 0;
    if (this.stacks && req.kind === 'pick') {
      const dug = this.stacks.take(req.block, req.bay, o.container);
      this.picks.push({ at: this.now, dug });
      digS = dug * this.cfg.cargo.rehandleS;
    }
    this.ev.after(digS + this.ops(rtg).range(...this.cfg.rtgHandleS), () => {
      this.endTask(task);
      rtg.fuel = Math.max(0, rtg.fuel - 1 / this.cfg.rtgFuelMoves);
      const truckTask = o.tasks.find((k) => k.eq === t && k.end === null);
      if (req.kind === 'stack') {
        if (truckTask) this.endTask(truckTask);
        o.container.loc = 'yard';
        this.stacks?.put(req.block, req.bay, o.container);
        t.carrying = null;
        t.order = null;
        this.completeOrder(o);
        this.cargoArrived(o.container);
        this.truckNext(t);
      } else {
        req.block.bayCount[req.bay] = Math.max(0, req.block.bayCount[req.bay] - 1);
        this.stacks?.touch(req.block);
        o.container.loc = 'truck';
        o.container.block = null;
        t.carrying = o.container;
        o.holder = t;
        t.headingToQc = true;
        const qc = o.qc;
        this.drive(t, this.queuePoint(qc, qc.truckQueue.length), `to ${qc.id}`, () => this.arriveAtQc(t));
      }
      this.rtgNext(rtg);
    });
  }

  /** A box for a later vessel reached the yard: trucks parked waiting for cargo can go. */
  private cargoArrived(box: Container): void {
    if (!box.to) return;
    for (const qc of this.qcs) {
      if (qc.visit?.id !== box.to) continue;
      for (const t of qc.trucks) if (t.parked && t.state === 'waiting') this.wakeTruck(t);
    }
  }

  private completeOrder(o: WorkOrder): void {
    o.completed = this.now;
    o.holder = null;
    this.completedOrders.push(o);
    if (o.kind === 'discharge') o.visit.dischargeDone++;
    else o.visit.loadDone++;
  }

  /**
   * A vessel whose only remaining work is boxes that have not reached the yard leaves at its cut-off
   * (planned departure plus a grace period). Those boxes roll to the next call of the same service.
   */
  private checkCutoffs(): void {
    const grace = this.cfg.cutoffGraceH * 3600;
    for (const v of this.visits) {
      if (v.state !== 'berthed' || this.now < v.scheduledDeparture + grace) continue;
      const qcs = this.qcs.filter((q) => q.visit === v && !q.done);
      if (!qcs.length) continue;
      const stuck = qcs.every(
        (q) =>
          !q.busy &&
          !q.holding &&
          !q.hoisting &&
          q.dischargeQueue.length === 0 &&
          q.loadOpen === q.loadPending.length &&
          q.loadPending.every((o) => o.container.loc !== 'yard'),
      );
      if (!stuck) continue;
      const next = v.service.calls.find((c) => c.week === v.week + 1 && (c.state === 'planned' || c.state === 'anchorage' || c.state === 'approaching'));
      for (const q of qcs) {
        for (const o of q.loadPending) {
          o.rolled = true;
          v.rolled++;
          o.container.to = next ? next.id : null;
          this.rolledOrders.push({ order: o, from: v.id, to: o.container.to, at: this.now });
          if (next) next.outbound.push(o.container);
        }
        q.loadPending = [];
        q.loadOpen = 0;
        q.mode = 'none';
        this.qcNext(q);
      }
    }
  }

  // ---------------------------------------------------------------- alarms

  /** Moves of one kind (discharge or load) finished in the last orderWindowH: their durations, start to end. */
  private recentOrderS(kind: WorkOrder['kind']): number[] {
    const since = this.now - this.cfg.alarms.orderWindowH * 3600;
    const out: number[] = [];
    for (let i = this.completedOrders.length - 1; i >= 0; i--) {
      const o = this.completedOrders[i];
      if (o.completed! < since) break;
      if (o.kind === kind && o.started !== null) out.push(o.completed! - o.started);
    }
    return out;
  }

  /**
   * Slow order: the limit is the orderPercentile of the same kind of move over the last orderWindowH (never
   * under orderFloorMin), so it flags the outliers, not the typical load move.
   */
  private scheduleOrderAlarm(o: WorkOrder): void {
    const c = this.cfg.alarms;
    const recent = this.recentOrderS(o.kind).sort((a, b) => a - b);
    const pct = recent.length >= 20 ? recent[Math.min(recent.length - 1, Math.floor(c.orderPercentile * recent.length))] : 0;
    const limit = Math.max(c.orderFloorMin * 60, pct);
    this.ev.after(limit, () => {
      if (o.completed !== null || o.alarmed) return;
      o.alarmed = true;
      const holder = o.holder ?? o.qc;
      this.raiseAlarm('order_overdue', o.id, holder, `${o.kind} of ${o.container.id} (${o.visit.vessel}) open ${Math.round(limit / 60)} min, slower than ${Math.round(c.orderPercentile * 100)}% of recent ${o.kind}s`, 'info');
    });
  }

  private hasWork(eq: Equipment): boolean {
    if (eq.kind === 'QC') {
      const qc = eq as QC;
      return !!qc.visit && !qc.done && qc.visit.state === 'berthed';
    }
    if (eq.kind === 'TRUCK') {
      const qc = (eq as Truck).qc;
      return !!qc.visit && !qc.done && qc.visit.state === 'berthed';
    }
    const rtg = eq as RTG;
    return rtg.busy || rtg.queue.length > 0;
  }

  /** Alarm episodes still open: raised once, closed when the condition clears. */
  private starved = new Set<string>();
  private hotspots = new Set<string>();
  /** Per vessel visit: how many vesselRiskMin steps past its planned stay it was last forecast. */
  private riskLevel = new Map<string, number>();

  /** Forecast for a berthed vessel: moves left, recent gross rate, and when it is likely to finish. */
  vesselForecast(v: Visit): { left: number; rate: number; finish: number | null; due: number } {
    const left = v.inbound.length - v.dischargeDone + (v.outbound.length - v.loadDone);
    const windowS = Math.min(3600, this.now - (v.berthedAt ?? this.now));
    let n = 0;
    for (let i = this.completedOrders.length - 1; i >= 0 && this.completedOrders[i].completed! > this.now - windowS; i--) if (this.completedOrders[i].visit === v) n++;
    const rate = windowS > 0 ? (n * 3600) / windowS : 0;
    // Its planned stay, counted from when it actually berthed, so a vessel that arrived late is judged on
    // the terminal's work, not on its own lateness.
    const due = (v.berthedAt ?? v.scheduledArrival) + (v.scheduledDeparture - v.scheduledArrival);
    return { left, rate, finish: rate > 0 ? this.now + (left / rate) * 3600 : null, due };
  }

  private checkAlarms(): void {
    const c = this.cfg.alarms;
    // Vessel at risk: one alarm per stay, kept up to date as the forecast gets worse, cleared when it recovers.
    for (const v of this.visits) {
      const key = this.alarmKey('vessel_at_risk', v.id);
      if (v.state !== 'berthed' || v.berthedAt === null) {
        if (this.openAlarms.has(key)) this.clearAlarm('vessel_at_risk', v.id);
        continue;
      }
      if (this.now - v.berthedAt < 1800) continue;
      const f = this.vesselForecast(v);
      if (f.finish === null) continue;
      const over = f.finish - f.due;
      const level = f.left === 0 ? 0 : Math.floor(over / (c.vesselRiskMin * 60));
      if (level < 1) {
        if (this.openAlarms.has(key)) this.clearAlarm('vessel_at_risk', v.id);
        this.riskLevel.delete(v.id);
        continue;
      }
      if (level <= (this.riskLevel.get(v.id) ?? 0) && this.openAlarms.has(key)) continue;
      this.riskLevel.set(v.id, level);
      // Explain it from its slowest QC.
      const qcs = this.qcs.filter((q) => q.visit === v);
      const slow = qcs.sort((a, b) => this.movesPerHour(a, 1800) - this.movesPerHour(b, 1800))[0];
      if (!slow) continue;
      this.raiseAlarm(
        'vessel_at_risk',
        v.id,
        slow,
        `${v.id} (${v.vessel}) forecast to finish ${hm(over)} later than its planned berth stay: ${f.left} moves left at ${Math.round(f.rate)} moves/h`,
        over >= c.vesselAlarmH * 3600 ? 'alarm' : 'warning',
      );
    }
    for (const q of this.qcs) {
      const working = this.hasWork(q) && !STOPPED_STATES.includes(q.state);
      // QC idle: nothing completed for qcIdleMin while it has work. Cleared by its next move, or when its work ends.
      const idle = this.openAlarms.get(this.alarmKey('equipment_idle', q.id));
      if (idle && (!this.hasWork(q) || q.lastCompletion > idle.at)) this.clearAlarm('equipment_idle', q.id, q.lastCompletion > idle.at ? q.lastCompletion : this.now);
      if (!q.alarmActive && this.hasWork(q)) {
        const since = Math.max(q.lastCompletion, q.workSince, this.shiftStart);
        if (this.now - since >= c.qcIdleMin * 60) {
          q.alarmActive = true;
          this.raiseAlarm('equipment_idle', q.id, q, `${q.id} completed nothing for ${c.qcIdleMin} min`, 'alarm');
        }
      }
      // QC starved: working, not stopped itself, but well under its planned rate.
      const win = c.qcStarvedWindowMin * 60;
      const mph = this.movesPerHour(q, win);
      const target = this.cfg.plannedQcMovesPerHour;
      if (this.starved.has(q.id)) {
        if (!working || mph >= target * Math.min(1, c.qcStarvedShare + 0.2)) {
          this.starved.delete(q.id);
          this.clearAlarm('qc_starved', q.id);
        }
      } else if (working && mph > 0 && mph < target * c.qcStarvedShare && this.now - Math.max(q.workSince, this.shiftStart) >= win) {
        this.starved.add(q.id);
        this.raiseAlarm('qc_starved', q.id, q, `${q.id} at ${Math.round(mph)} moves/h over the last ${c.qcStarvedWindowMin} min, planned ${target}`, 'warning');
      }
    }
    // Yard productivity: an hour into the shift, with vessels being worked, the RTGs that have a gang average
    // fewer moves an hour than the floor. Too many gangs for the work (or the work not reaching them). Once a
    // shift; cleared when the average recovers or the shift ends.
    const crewed = this.rtgs.filter((r) => !r.crewOff && !r.spare);
    const rates = crewed.map((r) => this.movesPerHour(r, 3600));
    const total = rates.reduce((a, b) => a + b, 0);
    const mean = crewed.length ? total / crewed.length : 0;
    for (const a of [...this.openAlarms.values()]) {
      if (a.kind !== 'yard_productivity') continue;
      if (a.target !== `SH${this.shift}`) this.clearAlarm('yard_productivity', a.target, this.shiftStart);
      else if (mean >= c.yardMovesPerRtgHour) this.clearAlarm('yard_productivity', a.target);
    }
    if (this.yardAlarmShift !== this.shift && this.now - this.shiftStart >= 3600 && this.visits.some((v) => v.state === 'berthed')) {
      if (crewed.length > 1 && total > 0 && mean < c.yardMovesPerRtgHour) {
        this.yardAlarmShift = this.shift;
        const need = Math.max(1, Math.ceil(total / this.cfg.plannedRtgMovesPerHour));
        const slow = crewed[rates.indexOf(Math.min(...rates))];
        this.raiseAlarm(
          'yard_productivity',
          `SH${this.shift}`,
          slow,
          `Yard at ${mean.toFixed(1)} moves/h per RTG over the last hour with ${crewed.length} gangs (${Math.round(total)} moves/h in all); ${need} would cover it at ${this.cfg.plannedRtgMovesPerHour}/h`,
          'info',
        );
      }
    }
    // Yard hotspot: trucks queued at one RTG.
    const queued = new Map<string, number>();
    for (const t of this.trucks) {
      if (t.state === 'waiting' && t.waitingFor?.startsWith('RTG') && t.openWait && this.now - t.openWait.start >= c.hotspotMin * 60) queued.set(t.waitingFor, (queued.get(t.waitingFor) ?? 0) + 1);
    }
    for (const r of this.rtgs) {
      const n = queued.get(r.id) ?? 0;
      if (this.hotspots.has(r.id)) {
        if (n < Math.max(1, c.hotspotTrucks - 1)) {
          this.hotspots.delete(r.id);
          this.clearAlarm('yard_hotspot', r.id);
        }
      } else if (n >= c.hotspotTrucks) {
        this.hotspots.add(r.id);
        this.raiseAlarm('yard_hotspot', r.id, r, `${n} trucks queued at ${r.id} (${r.block.id}) for ${c.hotspotMin}+ min`, 'warning');
      }
    }
    // Slow orders clear when the move is done.
    for (const a of [...this.openAlarms.values()]) {
      if (a.kind !== 'order_overdue') continue;
      const o = this.orderById.get(a.target);
      if (!o || o.completed !== null) this.clearAlarm('order_overdue', a.target, o?.completed ?? this.now);
    }
    // A warning that has gone on too long becomes an alarm.
    for (const a of this.openAlarms.values()) {
      if ((a.kind === 'yard_hotspot' || a.kind === 'qc_starved') && a.severity === 'warning' && this.now - a.at >= c.escalateMin * 60) this.escalate(a, 'alarm');
    }
  }

  /** Alarms active now, keyed by kind and target: an active alarm is not raised again, only updated. */
  private openAlarms = new Map<string, Alarm>();
  /** The last cleared alarm per kind and target, to reopen if the condition comes back soon. */
  private lastCleared = new Map<string, Alarm>();
  private alarmKey(kind: Alarm['kind'], target: string): string {
    return `${kind}|${target}`;
  }

  /** Alarms active at time t (or now). */
  activeAlarms(t = this.now): Alarm[] {
    if (t === this.now) return [...this.openAlarms.values()];
    return this.alarms.filter((a) => a.at <= t && (a.until === null || a.until > t));
  }

  private escalate(a: Alarm, severity: AlarmSeverity): void {
    const rank = { info: 0, warning: 1, alarm: 2 };
    if (rank[severity] <= rank[a.severity]) return;
    a.severity = severity;
    a.escalatedAt = this.now;
    a.rev++;
  }

  private clearAlarm(kind: Alarm['kind'], target: string, at = this.now): void {
    const key = this.alarmKey(kind, target);
    const a = this.openAlarms.get(key);
    if (!a) return;
    a.until = Math.max(a.at, at);
    a.rev++;
    this.openAlarms.delete(key);
    this.lastCleared.set(key, a);
  }

  private raiseAlarm(kind: Alarm['kind'], target: string, eq: Equipment, text: string, severity: AlarmSeverity): void {
    const key = this.alarmKey(kind, target);
    // Already active: update what it says and how urgent it is, raise nothing new.
    const open = this.openAlarms.get(key);
    if (open) {
      if (open.summary !== `${text}.`) {
        open.summary = `${text}.`;
        open.rev++;
      }
      this.escalate(open, severity);
      return;
    }
    // Cleared a short while ago: the same problem is back, so reopen it.
    const last = this.lastCleared.get(key);
    if (last && last.until !== null && this.now - last.until <= this.cfg.alarms.reopenMin * 60) {
      last.until = null;
      last.reopened++;
      last.summary = `${text}.`;
      last.rev++;
      this.escalate(last, severity);
      this.lastCleared.delete(key);
      this.openAlarms.set(key, last);
      return;
    }
    const chain = this.explain(eq);
    // The summary says only what fired. The chain is the simulator's ground truth (the answer key for
    // scoring the graph's traces) and never goes into the graph.
    const summary = `${text}.`;
    // Place it: the QC (or the truck's QC) on the quay, and the block where the chain meets the yard.
    const byId = new Map(this.allEquipment().map((e) => [e.id, e]));
    let quayX: number | null = null;
    let block: string | null = null;
    const order = this.orderById.get(target);
    if (order) quayX = this.posOf(order.qc).x;
    for (const step of chain) {
      const e = byId.get(step.id);
      if (!e) continue;
      if (quayX === null && e.kind === 'QC') quayX = this.posOf(e).x;
      if (quayX === null && e.kind === 'TRUCK') quayX = this.posOf((e as Truck).qc).x;
      if (block === null && e.kind === 'RTG') block = (e as RTG).block.id;
      if (block === null && e.kind === 'TRUCK' && e.openWait?.on === 'RTG' && e.openWait.place) block = e.openWait.place;
    }
    const a: Alarm = { id: this.nextId('AL'), kind, at: this.now, until: null, severity, escalatedAt: null, reopened: 0, rev: 0, shift: this.shift, target, chain, summary, quayX, block };
    this.alarms.push(a);
    this.openAlarms.set(key, a);
  }

  /** Follow "waiting for" links from a piece of equipment until something that is not waiting on anyone. */
  explain(eq: Equipment): ChainStep[] {
    const byId = new Map(this.allEquipment().map((e) => [e.id, e]));
    const chain: ChainStep[] = [];
    const seen = new Set<string>();
    let cur: Equipment | undefined = eq;
    while (cur && !seen.has(cur.id) && chain.length < 8) {
      seen.add(cur.id);
      chain.push({ id: cur.id, state: cur.state, reason: cur.state === 'waiting' || cur.state === 'driving' || cur.state === 'working' ? cur.reason : cur.state === 'broken' ? 'broken down' : cur.reason, since: cur.stateSince });
      if (cur.state !== 'waiting' || !cur.waitingFor) break;
      const next = byId.get(cur.waitingFor);
      if (!next) {
        const v = this.callById.get(cur.waitingFor);
        chain.push({ id: cur.waitingFor, state: 'idle', reason: v ? this.visitReason(v) : 'not arrived yet', since: cur.stateSince });
        break;
      }
      cur = next;
    }
    return chain;
  }

  /** Why a visit holds up cargo: late arrival, anchorage, or still discharging. */
  visitReason(v: Visit): string {
    const late = v.delayS > 3600 ? `${fmtH(v.delayS)} late` : 'on time';
    const name = `${v.vessel} (${v.service.id})`;
    if (v.state === 'planned') {
      const over = this.now - v.scheduledArrival;
      return over > 0 ? `${name} not arrived, ${fmtH(over)} late so far` : `${name} not due yet`;
    }
    if (v.state === 'anchorage') return `${name} at anchorage, ${late}: ${v.anchorageReason}`;
    if (v.state === 'approaching') return `${name} berthing, arrived ${late}`;
    if (v.state === 'berthed') return `${name} still discharging, arrived ${late}`;
    return `${name} ${v.state}`;
  }

  // ---------------------------------------------------------------- summaries for the UI

  counts(): Record<EqKind, Record<EqState, number>> {
    const empty = (): Record<EqState, number> => ({ idle: 0, driving: 0, working: 0, waiting: 0, broken: 0, refuel: 0, handover: 0, stopped: 0 });
    const out: Record<EqKind, Record<EqState, number>> = { QC: empty(), TRUCK: empty(), RTG: empty() };
    for (const eq of this.allEquipment()) out[eq.kind][eq.state]++;
    return out;
  }

  /** Where a visit's hull is drawn (top-left x, centre y), or null when it is not near the quay. */
  visitPos(v: Visit, t = this.now): Point | null {
    if (v.state === 'planned' || v.state === 'anchorage' || v.state === 'gone' || !v.motion) return null;
    return motionAt(v.motion, t).p;
  }
}

function fmtH(s: number): string {
  return s >= 5400 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 60)} min`;
}
