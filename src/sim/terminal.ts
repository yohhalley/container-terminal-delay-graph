// The terminal simulation: berth plan and transshipment matrix, QC -> truck -> RTG -> block for discharge,
// block -> RTG -> truck -> QC for load, plus breakdowns, refuels, shift handovers and alarms.

import { DEFAULT_CONFIG, Rng, type SimConfig, type BreakdownSpec } from './config.ts';
import { EventQueue } from './engine.ts';
import { GEOM, bayX, buildLayout, makeMotion, motionAt, pathLength, route, type Layout, type Point } from './layout.ts';
import type {
  Alarm,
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
  StateRecord,
  TaskRecord,
  TaskStep,
  Truck,
  Visit,
  WaitRecord,
  WorkOrder,
} from './model.ts';

const VESSEL_COLORS = ['#e4572e', '#29335c', '#f3a712', '#669bbc', '#a8c686', '#8e5572', '#2a9d8f', '#bc6c25', '#6d597a', '#3d5a80'];
const VESSEL_NAMES = ['Aurora', 'Borealis', 'Cassiopeia', 'Delphine', 'Elbe', 'Fjord', 'Galatea', 'Helsinki', 'Iberia', 'Juno', 'Kestrel', 'Lisboa', 'Meridian', 'Nordic', 'Orion', 'Polaris', 'Quinta', 'Rhine', 'Sirius', 'Tagus'];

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
  containers: Container[] = [];
  orders: WorkOrder[] = [];

  berthOccupant: (Visit | null)[] = [];
  anchorage: Visit[] = [];

  // Logs kept for the graph
  tasks: TaskRecord[] = [];
  waits: WaitRecord[] = [];
  states: StateRecord[] = [];
  equipmentEvents: EquipmentEvent[] = [];
  alarms: Alarm[] = [];

  shift = 0;
  shiftStart = 0;
  private ids = 0;

  constructor(cfg: Partial<SimConfig> = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...cfg };
    this.rng = new Rng(this.cfg.seed);
    this.layout = buildLayout(this.cfg);
    this.buildYard();
    this.buildEquipment();
    this.buildBerthPlan();
    this.scheduleClock();
  }

  get now(): number {
    return this.ev.now;
  }

  advanceTo(t: number): void {
    this.ev.advanceTo(t);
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

  private newEquipment<K extends EqKind>(id: string, kind: K, at: Point): Equipment & { kind: K } {
    const spec = this.breakdownSpec(kind);
    return {
      id,
      kind,
      state: 'idle',
      stateSince: 0,
      reason: 'no work',
      waitingFor: null,
      motion: makeMotion([at], 0, 1),
      fuel: this.rng.range(0.4, 1),
      nextBreakdownAt: this.rng.exp(spec.mtbfH * 3600),
      handoverDue: false,
      busy: false,
      lastCompletion: 0,
      workSince: 0,
      alarmActive: false,
      carrying: null,
      order: null,
      openWait: null,
      openState: null,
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
      for (let k = 0; k < this.cfg.qcsPerBerth; k++) {
        const x = berth.x0 + ((k + 0.5) * this.cfg.berthLength) / this.cfg.qcsPerBerth;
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
        const rtg: RTG = { ...base, blocks: mine, block: mine[0], queue: [], serving: null };
        for (const b of mine) b.rtg = rtg;
        this.rtgs.push(rtg);
      }
    }
    for (const eq of this.allEquipment()) this.setState(eq, 'idle', 'no work');
  }

  allEquipment(): Equipment[] {
    return [...this.qcs, ...this.trucks, ...this.rtgs];
  }

  /**
   * Berth plan and transshipment matrix. Each vessel discharges between minMoves and maxMoves boxes, spread over the
   * next few vessels in the plan (or kept in the yard for vessels beyond the plan). Each vessel loads what earlier
   * vessels brought for it, topped up from boxes already in the yard so its load is in the same range.
   */
  private buildBerthPlan(): void {
    const c = this.cfg;
    let eta = 0.5 * 3600;
    for (let i = 0; i < c.vesselCount; i++) {
      const id = `V${String(i + 1).padStart(3, '0')}`;
      const visit: Visit = {
        id,
        vessel: `${VESSEL_NAMES[i % VESSEL_NAMES.length]}${i >= VESSEL_NAMES.length ? ' ' + Math.floor(i / VESSEL_NAMES.length + 1) : ''}`,
        color: VESSEL_COLORS[i % VESSEL_COLORS.length],
        eta,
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
        dischargeDone: 0,
        loadDone: 0,
        orders: [],
        matrixRow: {},
      };
      this.visits.push(visit);
      eta += i < c.berths ? this.rng.range(0.5, 2) * 3600 : this.rng.exp(c.meanInterArrivalH * 3600) + 2 * 3600;
    }
    const loadTarget = this.visits.map(() => this.rng.int(c.minMoves, c.maxMoves));
    for (let i = 0; i < this.visits.length; i++) {
      const v = this.visits[i];
      const discharge = this.rng.int(c.minMoves, c.maxMoves);
      const weights: number[] = [];
      for (let k = 1; k <= c.transshipSpread; k++) weights.push(this.rng.range(0.2, 1));
      const wsum = weights.reduce((a, b) => a + b, 0);
      for (let n = 0; n < discharge; n++) {
        let r = this.rng.next() * wsum;
        let k = 0;
        while (r > weights[k] && k < weights.length - 1) r -= weights[k++];
        const j = i + 1 + k;
        const to = j < this.visits.length ? this.visits[j] : null;
        const box = this.newContainer(v.id, to ? to.id : null, 'vessel');
        v.inbound.push(box);
        const key = to ? to.id : 'LATER';
        v.matrixRow[key] = (v.matrixRow[key] ?? 0) + 1;
        if (to) to.outbound.push(box);
      }
    }
    // Top up each vessel's load from the yard inventory.
    for (let j = 0; j < this.visits.length; j++) {
      const v = this.visits[j];
      const missing = loadTarget[j] - v.outbound.length;
      for (let n = 0; n < missing; n++) {
        const slot = this.allocSlot(this.layout.width / 2, true);
        if (!slot) break;
        const box = this.newContainer('YARD', v.id, 'yard');
        box.block = slot.block;
        box.bay = slot.bay;
        v.outbound.push(box);
      }
      v.matrixRow; // keep the row as built from discharges; yard boxes are counted under 'YARD' on the target side
      const moves = v.inbound.length + v.outbound.length;
      v.length = Math.min(366, Math.max(150, 130 + moves / 14));
      v.bays = Math.max(6, Math.floor(v.length / GEOM.vesselBay) - 1);
      for (const b of v.inbound) b.vesselBay = this.rng.int(0, v.bays - 1);
      for (const b of v.outbound) b.vesselBay = this.rng.int(0, v.bays - 1);
      this.ev.schedule(v.eta, () => this.vesselArrives(v));
    }
  }

  private newContainer(from: string, to: string | null, loc: Container['loc']): Container {
    const n = this.containers.length + 1;
    const box: Container = { id: `TCLU${String(n).padStart(7, '0')}`, from, to, loc, block: null, bay: 0, vesselBay: 0, reserved: false };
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
      this.ev.after(shiftS, nextShift);
    };
    this.ev.schedule(shiftS, nextShift);
    const tick = () => {
      this.checkIdleAlarms();
      this.ev.after(60, tick);
    };
    this.ev.schedule(60, tick);
  }

  // ---------------------------------------------------------------- state bookkeeping

  private setState(eq: Equipment, state: EqState, reason: string, waitingFor: string | null = null): void {
    const now = this.now;
    if (eq.openWait && (state !== 'waiting' || eq.openWait.blocker !== waitingFor || eq.openWait.reason !== reason)) {
      eq.openWait.end = now;
      eq.openWait = null;
    }
    if (state === 'waiting' && !eq.openWait) {
      const w: WaitRecord = { eq, reason, blocker: waitingFor, start: now, end: null };
      this.waits.push(w);
      eq.openWait = w;
    }
    if (!eq.openState || eq.openState.state !== state) {
      if (eq.openState) eq.openState.end = now;
      const s: StateRecord = { eq, state, start: now, end: null };
      this.states.push(s);
      eq.openState = s;
      eq.stateSince = now;
    }
    eq.state = state;
    eq.reason = reason;
    eq.waitingFor = waitingFor;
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
      const repair = this.rng.range(spec.mttrMin[0], spec.mttrMin[1]) * 60;
      this.setState(eq, 'broken', 'breakdown');
      this.equipmentEvents.push({ id: this.nextId('BD'), kind: 'breakdown', eq, start: now, end: now + repair });
      this.ev.after(repair, () => {
        eq.nextBreakdownAt = this.now + this.rng.exp(spec.mtbfH * 3600);
        this.checkpoint(eq, cont);
      });
      return;
    }
    if (eq.handoverDue) {
      eq.handoverDue = false;
      const d = this.cfg.handoverMin * 60 * this.rng.range(0.6, 1.4);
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
      const d = this.rng.range(mins[0], mins[1]) * 60;
      this.setState(eq, 'refuel', 'refuelling');
      this.equipmentEvents.push({ id: this.nextId('RF'), kind: 'refuel', eq, start: this.now, end: this.now + d });
      this.ev.after(d, () => {
        eq.fuel = 1;
        cont();
      });
    };
    if (eq.kind === 'TRUCK') {
      const st = this.layout.fuelStation;
      this.drive(eq as Truck, { x: st.x - this.rng.range(0, 30), y: st.y }, 'to fuel station', () => finish(this.cfg.truckRefuelMin));
    } else {
      finish(this.cfg.rtgRefuelMin); // a fuel bowser comes to the RTG
    }
  }

  // ---------------------------------------------------------------- vessels

  private vesselArrives(v: Visit): void {
    v.arrivedAt = this.now;
    const berth = this.berthOccupant.findIndex((o) => o === null);
    if (berth < 0) {
      v.state = 'anchorage';
      this.anchorage.push(v);
      return;
    }
    this.berthVessel(v, berth);
  }

  private berthVessel(v: Visit, berth: number): void {
    const b = this.layout.berths[berth];
    this.berthOccupant[berth] = v;
    v.berth = berth;
    v.x0 = b.x0 + (this.cfg.berthLength - v.length) / 2;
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
    const qcs = this.qcs.filter((q) => q.berth === v.berth);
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
        tasks: [],
      };
      this.orders.push(o);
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
      const o = mk('load', box);
      o.qc.loadPending.push(o);
    }
    for (const qc of qcs) {
      qc.dischargeQueue.sort((a, b) => a.container.vesselBay - b.container.vesselBay);
      qc.loadPending.sort((a, b) => a.container.vesselBay - b.container.vesselBay);
      qc.loadOpen = qc.loadPending.length;
      this.qcNext(qc);
      for (const t of qc.trucks) this.wakeTruck(t);
    }
  }

  private checkVesselDone(v: Visit): void {
    if (v.state !== 'berthed') return;
    const qcs = this.qcs.filter((q) => q.berth === v.berth);
    if (!qcs.every((q) => q.done)) return;
    v.state = 'departing';
    const leave = 20 * 60;
    v.motion = makeMotion([{ x: v.x0, y: -GEOM.vesselBeam / 2 - 6 }, { x: v.x0 + 250, y: -420 }], this.now, 1, leave);
    for (const qc of qcs) qc.visit = null;
    this.ev.after(leave, () => {
      v.state = 'gone';
      v.departedAt = this.now;
      this.berthOccupant[v.berth] = null;
      const next = this.anchorage.shift();
      if (next) this.berthVessel(next, v.berth);
    });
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
        this.gantry(qc, this.vesselBayX(v, o.container.vesselBay), () => {
          const task = this.startTask(o, 'qc_discharge', qc);
          this.setState(qc, 'working', 'lifting from vessel');
          this.ev.after(this.rng.range(...this.cfg.qcHoistS), () => {
            o.container.loc = 'qc';
            qc.holding = o;
            qc.hoisting = false;
            (o as WorkOrder & { _qcTask?: TaskRecord })._qcTask = task;
            qc.busy = false;
            qc.mode = 'needEmptyTruck';
            this.qcServe(qc);
          });
        });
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
      this.checkVesselDone(v);
    });
  }

  private gantry(qc: QC, x: number, then: () => void): void {
    const p = this.posOf(qc);
    if (Math.abs(p.x - x) < 1) return then();
    qc.motion = makeMotion([p, { x, y: p.y }], this.now, this.cfg.qcGantrySpeed);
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
        this.setState(qc, 'waiting', 'waiting for a truck', this.expectedTruck(qc, false));
        return;
      }
      const o = qc.holding!;
      qc.busy = true;
      qc.mode = 'none';
      qc.truckQueue = qc.truckQueue.filter((x) => x !== t);
      this.setState(qc, 'working', 'setting box on truck');
      this.setState(t, 'working', 'under QC');
      this.ev.after(this.rng.range(...this.cfg.qcSetS), () => {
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
    const t = qc.truckQueue.find((x) => x.carrying);
    if (!t) {
      this.setState(qc, 'waiting', 'waiting for a truck with a box', this.expectedTruck(qc, true));
      return;
    }
    const o = t.order!;
    qc.busy = true;
    qc.mode = 'none';
    qc.truckQueue = qc.truckQueue.filter((x) => x !== t);
    this.gantry(qc, this.vesselBayX(v, o.container.vesselBay), () => {
      const task = this.startTask(o, 'qc_load', qc);
      this.setState(qc, 'working', 'lifting from truck');
      this.setState(t, 'working', 'under QC');
      this.ev.after(this.rng.range(...this.cfg.qcSetS), () => {
        const truckTask = o.tasks.find((k) => k.step === 'truck_to_quay' && k.end === null);
        if (truckTask) this.endTask(truckTask);
        o.container.loc = 'qc';
        t.carrying = null;
        t.order = null;
        t.lastLeftQc = this.now;
        this.layoutQueue(qc);
        this.truckNext(t);
        this.setState(qc, 'working', 'placing on vessel');
        this.ev.after(this.rng.range(...this.cfg.qcHoistS), () => {
          o.container.loc = 'loaded';
          this.endTask(task);
          this.completeOrder(o);
          qc.loadOpen--;
          this.qcNext(qc);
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
    if (!best) best = qc.trucks.reduce((a, b) => (a.lastLeftQc <= b.lastLeftQc ? a : b));
    return best.id;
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

  private park(t: Truck, state: EqState = 'idle', reason = 'no work', blocker: string | null = null): void {
    t.headingToQc = false;
    this.drive(t, this.parkingSpot(t.qc, t.slot), 'to parking', () => {
      this.setState(t, state, reason, blocker);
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
        this.drive(t, { x: bayX(box.block!.geom, box.bay) + this.rng.range(-3, 3), y: box.block!.geom.laneY }, `to ${box.block!.id}`, () =>
          this.requestRtg(t, box.block!, box.bay, 'pick', o),
        );
        return;
      }
      if (qc.loadPending.length) {
        // Boxes for this vessel are still on their way in on another vessel.
        const src = qc.loadPending[0].container.from;
        return this.park(t, 'waiting', 'cargo not in yard yet', src);
      }
      this.park(t);
    });
  }

  /** Discharge work left at this QC that still needs an empty truck. */
  private needsEmptyTrucks(qc: QC): boolean {
    return !qc.done && (qc.dischargeQueue.length > 0 || qc.holding !== null || qc.hoisting);
  }

  private takeLoadOrder(qc: QC): WorkOrder | null {
    const i = qc.loadPending.findIndex((o) => o.container.loc === 'yard' && !o.container.reserved);
    if (i < 0) return null;
    return qc.loadPending.splice(i, 1)[0];
  }

  private arriveAtQc(t: Truck): void {
    const qc = t.qc;
    t.headingToQc = false;
    qc.truckQueue.push(t);
    this.setState(t, 'waiting', `queue at ${qc.id}`, qc.id);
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
    const slot = this.allocSlot(this.posOf(t).x, false);
    if (!slot) {
      this.setState(t, 'waiting', 'yard full', null);
      this.ev.after(120, () => this.truckToYard(t, o));
      return;
    }
    o.container.block = slot.block;
    o.container.bay = slot.bay;
    this.startTask(o, 'truck_to_yard', t, slot.block.id);
    this.drive(t, { x: bayX(slot.block.geom, slot.bay) + this.rng.range(-3, 3), y: slot.block.geom.laneY }, `to ${slot.block.id}`, () =>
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
      const cx = b.geom.x0 + b.geom.length / 2;
      const q = b.rtg ? b.rtg.queue.length + (b.rtg.state === 'broken' ? 4 : 0) : 0;
      const score = initial
        ? this.rng.next()
        : Math.abs(cx - x) / 300 + b.geom.row * 0.25 + q * 1.5 + (used / cap) * 2.5 + this.rng.next() * 1.2;
      if (score < bestScore) {
        bestScore = score;
        best = b;
      }
    }
    if (!best) return null;
    const free: number[] = [];
    best.bayCount.forEach((c, i) => c < best!.capacityPerBay && free.push(i));
    const bay = this.rng.pick(free);
    best.bayCount[bay]++;
    return { block: best, bay };
  }

  // ---------------------------------------------------------------- RTGs

  private requestRtg(t: Truck, block: Block, bay: number, kind: 'stack' | 'pick', order: WorkOrder): void {
    const rtg = block.rtg!;
    rtg.queue.push({ truck: t, block, bay, kind, order, at: this.now });
    this.setState(t, 'waiting', `waiting for ${rtg.id}`, rtg.id);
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
      let i = rtg.queue.findIndex((r) => r.block === rtg.block);
      if (i < 0) i = 0;
      const req = rtg.queue.splice(i, 1)[0];
      rtg.serving = req;
      const g = req.block.geom;
      const from = this.posOf(rtg);
      const to = { x: bayX(g, req.bay), y: g.rtgY };
      const change = req.block !== rtg.block ? this.cfg.rtgBlockChangeS : 0;
      rtg.block = req.block;
      rtg.motion = makeMotion([from, to], this.now, this.cfg.rtgSpeed, change);
      if (change) rtg.motion.t1 = this.now + Math.abs(to.x - from.x) / this.cfg.rtgSpeed + change;
      this.setState(rtg, 'driving', change ? `moving to ${req.block.id}` : 'gantry to bay');
      this.setState(req.truck, 'waiting', `${rtg.id} on its way`, rtg.id);
      this.ev.schedule(rtg.motion.t1, () => this.rtgHandle(rtg, req));
    });
  }

  private rtgHandle(rtg: RTG, req: RtgRequest): void {
    const o = req.order;
    const t = req.truck;
    const task = this.startTask(o, req.kind === 'stack' ? 'rtg_stack' : 'rtg_pick', rtg, req.block.id);
    this.setState(rtg, 'working', req.kind === 'stack' ? 'stacking' : 'picking');
    this.setState(t, 'working', `under ${rtg.id}`);
    this.ev.after(this.rng.range(...this.cfg.rtgHandleS), () => {
      this.endTask(task);
      rtg.fuel = Math.max(0, rtg.fuel - 1 / this.cfg.rtgFuelMoves);
      const truckTask = o.tasks.find((k) => k.eq === t && k.end === null);
      if (req.kind === 'stack') {
        if (truckTask) this.endTask(truckTask);
        o.container.loc = 'yard';
        t.carrying = null;
        t.order = null;
        this.completeOrder(o);
        this.cargoArrived(o.container);
        this.truckNext(t);
      } else {
        req.block.bayCount[req.bay] = Math.max(0, req.block.bayCount[req.bay] - 1);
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
    if (o.kind === 'discharge') o.visit.dischargeDone++;
    else o.visit.loadDone++;
  }

  // ---------------------------------------------------------------- alarms

  private scheduleOrderAlarm(o: WorkOrder): void {
    const limit = this.cfg.orderAlarmMin * 60;
    this.ev.after(limit, () => {
      if (o.completed !== null || o.alarmed) return;
      o.alarmed = true;
      const holder = o.holder ?? o.qc;
      this.raiseAlarm('order_overdue', o.id, holder, `${o.kind} of ${o.container.id} (${o.visit.vessel}) open ${this.cfg.orderAlarmMin} min`);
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

  private checkIdleAlarms(): void {
    const limit = this.cfg.idleAlarmMin * 60;
    for (const eq of this.allEquipment()) {
      if (eq.alarmActive || !this.hasWork(eq)) continue;
      const since = Math.max(eq.lastCompletion, eq.workSince, this.shiftStart);
      if (this.now - since >= limit) {
        eq.alarmActive = true;
        this.raiseAlarm('equipment_idle', eq.id, eq, `${eq.id} completed nothing for ${this.cfg.idleAlarmMin} min`);
      }
    }
  }

  private raiseAlarm(kind: Alarm['kind'], target: string, eq: Equipment, text: string): void {
    const chain = this.explain(eq);
    const root = chain[chain.length - 1];
    const summary = `${text}. ${chain.length > 1 ? 'Chain: ' + chain.map((c) => `${c.id} ${c.reason}`).join(' → ') : `${root.id} ${root.reason}`}`;
    this.alarms.push({ id: this.nextId('AL'), kind, at: this.now, shift: this.shift, target, chain, summary });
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
        const v = this.visits.find((x) => x.id === cur!.waitingFor);
        const why = v ? `${v.vessel} (${v.id}) ${v.state === 'berthed' ? 'still discharging it' : v.state === 'anchorage' ? 'waiting at anchorage' : 'not arrived yet'}` : 'not arrived yet';
        chain.push({ id: cur.waitingFor, state: 'idle', reason: why, since: cur.stateSince });
        break;
      }
      cur = next;
    }
    return chain;
  }

  // ---------------------------------------------------------------- summaries for the UI

  counts(): Record<EqKind, Record<EqState, number>> {
    const empty = (): Record<EqState, number> => ({ idle: 0, driving: 0, working: 0, waiting: 0, broken: 0, refuel: 0, handover: 0 });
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
