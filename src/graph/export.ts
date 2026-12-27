// Turns the simulation into Cypher for relate: one `init` with the plan and the fleet, then `delta`s
// with what happened since the last sync. Only what the terminal could know at that moment is written:
// a vessel's delay appears when it arrives, a breakdown's end when the repair is done, and a wait is
// written as what was observed (who, where, on which job), never as who was to blame.
//
// Graph model (times are simulation seconds from Monday 00:00 of week 1):
//   (:Service)-[:TRANSSHIPS_TO {boxesPerCall}]->(:Service)
//   (:VesselVisit)-[:OF_SERVICE]->(:Service), (:VesselVisit)-[:AT_BERTH]->(:Berth)
//   (:Equipment:QC)-[:AT_BERTH]->(:Berth), (:Equipment:Truck)-[:WORKS_FOR]->(:QC), (:Equipment:RTG)-[:ASSIGNED_TO]->(:YardBlock)
//   (:RTG)-[:COVERS]->(:YardBlock)   now, replaced at every sync (another RTG covers a block whose own RTG has no gang)
//   (:Shift {n, start, end, gangsOrdered, gangsPresent, driversOrdered, driversPresent})-[:CREWED]->(:RTG)
//   (:Container)-[:ARRIVED_ON]->(:VesselVisit), (:Container)-[:DEPARTS_ON]->(:VesselVisit), (:Container)-[:ROLLED_FROM]->(:VesselVisit)
//   (:Container)-[:IN_BLOCK]->(:YardBlock)
//   (:WorkOrder)-[:MOVES]->(:Container), -[:FOR_VISIT]->(:VesselVisit), -[:PLANNED_ON]->(:QC)
//   (:WorkOrder)-[:LEG {seq, step, start, end, durationS, block}]->(:Equipment)   one per finished task
//   (:WorkOrder)-[:AT_BLOCK]->(:YardBlock)
//   Observed facts only (see infer.ts and WaitFact in model.ts):
//   (:Equipment)-[:WAITED_ON {start, end, durationS, reason, on, place, order, presence, shift, block}]->(:WorkOrder | :VesselVisit | :QC | :Cause)
//   (:Equipment)-[:WAITING_ON {since, reason, on, place, order, presence}]->(...)   now, replaced at every sync
//   Inferred from them by Cypher rules (infer.ts):
//   (:Equipment)-[:WAITED_FOR {start, end, durationS, reason, shift, block, inferred: true, rule}]->(:Equipment|:VesselVisit|:Cause)
//   (:Equipment)-[:WAITING_FOR {since, reason, inferred: true, rule}]->(...)   now, replaced at every sync
//   (:Equipment)-[:WORKING_ON]->(:WorkOrder)             now, replaced at every sync
//   (:Equipment)-[:HAD]->(:Stoppage:Breakdown|:Refuel|:Handover|:WeatherStop|:Restow|:Twistlock|:NoCrew {id, kind, cause, start, end, durationS, ongoing})
//   (:Stoppage)-[:ON_VISIT]->(:VesselVisit), -[:DURING]->(:Storm), (:Stoppage:NoCrew)-[:IN_SHIFT]->(:Shift)
//   (:Incident {summary, sig})-[:OF]->(:Stoppage), -[:ON]->(:Equipment), -[:AT_BLOCK]->(:YardBlock), -[:DELAYED]->(:VesselVisit)   see memory.ts
//   (:Explanation {text, recommendations})-[:EXPLAINS]->(...), -[:BLAMES {minutes}]->(...)   written by the agent, see memory.ts
//   (:Alarm)-[:RAISED_ON]->(:Equipment|:VesselVisit|:WorkOrder|:Shift)   what fired; the simulator's own chain stays out (answer key)
//   With the scored rules (policy.ts) also Container.pod, weightClass and weightT, WORKS_FOR replaced as trucks move between QCs, and
//   (:ParameterChange {id, at, time, oldValue, newValue, by, why, expectedGain})-[:CHANGED]->(:Parameter {id, name, group, unit, value})
//   (:Clock {id: 'sim', t, shift, day, time})

import type { Terminal } from '../sim/terminal.ts';
import type { Equipment, EquipmentEventKind, QC, RTG, Truck, Visit, WorkOrder } from '../sim/model.ts';

/** Each kind of stoppage: its second label in the graph and how it is named in traces. */
export const STOPPAGE: Record<EquipmentEventKind, { label: string; title: string }> = {
  breakdown: { label: 'Breakdown', title: 'Breakdown' },
  refuel: { label: 'Refuel', title: 'Refuel' },
  handover: { label: 'Handover', title: 'Shift handover' },
  weather: { label: 'WeatherStop', title: 'Weather stop' },
  restow: { label: 'Restow', title: 'Restow (stowage plan)' },
  twistlock: { label: 'Twistlock', title: 'Jammed twistlock' },
  nocrew: { label: 'NoCrew', title: 'No crew' },
};
import { PARAMS } from '../sim/params.ts';
import { incidentStatement, memoryIndexes, stoppageCause } from './memory.ts';
import { inferByOrder, inferLive, inferOrderless } from './infer.ts';

export interface Statement {
  label: string;
  cypher: string;
  params: Record<string, unknown>;
}

/** Waits shorter than this are not written (they are normal hand-offs). */
export const MIN_WAIT_S = 30;
const CHUNK = 2000;
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export function simClock(t: number): string {
  const d = Math.floor(t / 86400);
  const hh = Math.floor((t % 86400) / 3600);
  const mm = Math.floor((t % 3600) / 60);
  return `Week ${Math.floor(d / 7) + 1} ${DAYS[d % 7]} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

const LABEL: Record<string, string> = { QC: 'QC', TRUCK: 'Truck', RTG: 'RTG' };
const r1 = (x: number) => Math.round(x * 10) / 10;

export class GraphExporter {
  private waitCur = 0;
  private taskCur = 0;
  private orderCur = 0;
  private doneCur = 0;
  private rollCur = 0;
  private eventCur = 0;
  private alarmCur = 0;
  /** Every alarm written, with the revision the graph holds (a cleared alarm can be reopened). */
  private alarmRev = new Map<string, number>();
  private shiftCur = 0;
  private openEvents = new Set<string>();
  private stormsSeen = new Set<string>();
  private stormsEnded = new Set<string>();
  private paramCur = 0;
  /** The QC each truck works for in the graph. */
  private truckQc = new Map<string, string>();
  private eqIds: Set<string>;
  synced = -1;

  readonly sim: Terminal;

  /** Nothing new to write: the clock has not moved and no parameter was changed while it stood still. */
  get current(): boolean {
    return this.synced === this.sim.now && this.paramCur === this.sim.paramLog().length;
  }

  constructor(sim: Terminal) {
    this.sim = sim;
    this.eqIds = new Set(sim.allEquipment().map((e) => e.id));
  }

  /** Schema, plan, fleet, yard and all boxes as known at the start. */
  init(): Statement[] {
    const sim = this.sim;
    const out: Statement[] = [];
    for (const l of ['Service', 'VesselVisit', 'Berth', 'YardBlock', 'Equipment', 'Container', 'WorkOrder', 'Alarm', 'Stoppage', 'Cause', 'Clock', 'Storm', 'Shift']) {
      out.push({ label: `index ${l}.id`, cypher: `CREATE INDEX ${l.toLowerCase()}_id IF NOT EXISTS FOR (n:${l}) ON (n.id)`, params: {} });
    }
    out.push(...memoryIndexes());
    out.push({
      label: 'services',
      cypher: 'UNWIND $rows AS r CREATE (:Service {id: r.id, name: r.name, windowStart: r.windowStart, windowOpens: r.opens, windowH: r.windowH})',
      params: { rows: sim.services.map((s) => ({ id: s.id, name: s.name, windowStart: s.windowStart, opens: simClock(s.windowStart).slice(7), windowH: s.windowH })) },
    });
    const tr: { a: string; b: string; n: number }[] = [];
    sim.matrix.forEach((row, i) => row.forEach((n, j) => n && tr.push({ a: sim.services[i].id, b: sim.services[j].id, n })));
    out.push({
      label: 'transshipment matrix',
      cypher: 'UNWIND $rows AS r MATCH (a:Service {id: r.a}), (b:Service {id: r.b}) CREATE (a)-[:TRANSSHIPS_TO {boxesPerCall: r.n}]->(b)',
      params: { rows: tr },
    });
    out.push({
      label: 'berths',
      cypher: 'UNWIND $rows AS r CREATE (:Berth {id: r.id, index: r.i, quay: r.quay, qcs: r.qcs})',
      params: { rows: sim.layout.berths.map((b, i) => ({ id: `B${i + 1}`, i, quay: sim.layout.quays[b.quay].name, qcs: b.qcs })) },
    });
    const calls = sim.services.flatMap((s) => s.calls.filter((c) => c.week >= 0));
    out.push({
      label: 'vessel visits (berth plan)',
      cypher:
        'UNWIND $rows AS r MATCH (s:Service {id: r.svc}) CREATE (v:VesselVisit {id: r.id, vessel: r.vessel, week: r.week, scheduledArrival: r.sa, scheduledDeparture: r.sd, plannedArrival: r.pa, cutoff: r.cutoff, state: "planned", plannedDischarge: r.dis, plannedLoad: r.load})-[:OF_SERVICE]->(s)',
      params: {
        rows: calls.map((v) => ({
          id: v.id,
          vessel: v.vessel,
          week: v.week + 1,
          svc: v.service.id,
          sa: v.scheduledArrival,
          sd: v.scheduledDeparture,
          pa: simClock(v.scheduledArrival),
          cutoff: v.scheduledDeparture + sim.cfg.cutoffGraceH * 3600,
          dis: v.inbound.length,
          load: v.outbound.length,
        })),
      },
    });
    out.push({
      label: 'yard blocks',
      cypher: 'UNWIND $rows AS r CREATE (:YardBlock {id: r.id, row: r.row, bays: r.bays, capacity: r.cap})',
      params: { rows: sim.blocks.map((b) => ({ id: b.id, row: b.geom.row, bays: b.geom.bays, cap: b.capacityPerBay * b.geom.bays })) },
    });
    for (const kind of ['QC', 'TRUCK', 'RTG'] as const) {
      const eqs = sim.allEquipment().filter((e) => e.kind === kind);
      out.push({
        label: `equipment ${LABEL[kind]}`,
        cypher: `UNWIND $rows AS r CREATE (:Equipment:${LABEL[kind]} {id: r.id, kind: r.kind})`,
        params: { rows: eqs.map((e) => ({ id: e.id, kind: LABEL[kind] })) },
      });
    }
    out.push({
      label: 'QCs at berths',
      cypher: 'UNWIND $rows AS r MATCH (q:QC {id: r.id}), (b:Berth {id: r.b}) CREATE (q)-[:AT_BERTH]->(b)',
      params: { rows: sim.qcs.map((q) => ({ id: q.id, b: `B${q.berth + 1}` })) },
    });
    out.push({
      label: 'trucks work for QCs',
      cypher: 'UNWIND $rows AS r MATCH (t:Truck {id: r.id}), (q:QC {id: r.qc}) CREATE (t)-[:WORKS_FOR]->(q)',
      params: { rows: sim.trucks.map((t) => ({ id: t.id, qc: t.qc.id })) },
    });
    out.push({
      label: 'RTGs assigned to blocks',
      cypher: 'UNWIND $rows AS r MATCH (g:RTG {id: r.id}), (b:YardBlock {id: r.b}) CREATE (g)-[:ASSIGNED_TO]->(b)',
      params: { rows: sim.rtgs.flatMap((g) => g.homeBlocks.map((b) => ({ id: g.id, b: b.id }))) },
    });
    // Boxes: every box the plan knows about, with where it is now.
    const boxes = sim.containers.map((c) => ({
      id: c.id,
      from: sim.callById.get(c.from)?.week! >= 0 ? c.from : null,
      origin: c.from,
      to: c.to,
      loc: c.loc,
      block: c.block?.id ?? null,
    }));
    for (let i = 0; i < boxes.length; i += CHUNK) {
      const rows = boxes.slice(i, i + CHUNK);
      out.push({ label: `containers ${i + 1}-${i + rows.length}`, cypher: 'UNWIND $rows AS r CREATE (:Container {id: r.id, origin: r.origin, destination: r.to, loc: r.loc})', params: { rows } });
    }
    for (let i = 0; i < boxes.length; i += CHUNK) {
      const rows = boxes.slice(i, i + CHUNK);
      out.push({
        label: `container links ${i + 1}-${i + rows.length}`,
        cypher: `UNWIND $rows AS r MATCH (c:Container {id: r.id})
OPTIONAL MATCH (a:VesselVisit {id: r.from}) OPTIONAL MATCH (d:VesselVisit {id: r.to}) OPTIONAL MATCH (b:YardBlock {id: r.block})
FOREACH (_ IN CASE WHEN a IS NULL THEN [] ELSE [1] END | CREATE (c)-[:ARRIVED_ON]->(a))
FOREACH (_ IN CASE WHEN d IS NULL THEN [] ELSE [1] END | CREATE (c)-[:DEPARTS_ON]->(d))
FOREACH (_ IN CASE WHEN b IS NULL THEN [] ELSE [1] END | CREATE (c)-[:IN_BLOCK]->(b))`,
        params: { rows },
      });
    }
    if (sim.stacks) {
      const cargo = sim.containers.map((c) => ({ id: c.id, pod: c.pod, k: c.weightClass, t: c.weightT }));
      for (let i = 0; i < cargo.length; i += CHUNK)
        out.push({ label: 'cargo by port and weight', cypher: 'UNWIND $rows AS r MATCH (c:Container {id: r.id}) SET c.pod = r.pod, c.weightClass = r.k, c.weightT = r.t', params: { rows: cargo.slice(i, i + CHUNK) } });
    }
    if (sim.policy) {
      const start = sim.cfg.policy.start;
      out.push({ label: 'index Parameter.id', cypher: 'CREATE INDEX parameter_id IF NOT EXISTS FOR (n:Parameter) ON (n.id)', params: {} });
      out.push({
        label: 'parameters',
        cypher: 'UNWIND $rows AS r CREATE (:Parameter {id: r.id, name: r.name, group: r.g, rule: r.rule, unit: r.unit, startValue: r.v, value: r.v})',
        params: { rows: PARAMS.map((p) => ({ id: p.key, name: p.label, g: p.group, rule: p.rule, unit: p.unit, v: start[p.key] })) },
      });
      for (const t of sim.trucks) this.truckQc.set(t.id, t.qc.id);
    }
    out.push({ label: 'causes', cypher: "CREATE (:Cause {id: 'yard full'})", params: {} });
    out.push({ label: 'clock', cypher: "CREATE (:Clock {id: 'sim', t: 0, shift: 0, time: $time, seed: $seed, blocksPerRtg: $bpr})", params: { time: simClock(0), seed: sim.cfg.seed, bpr: sim.cfg.blocksPerRtg } });
    return out;
  }

  /** Everything that happened since the last call, up to the simulation's current time. */
  delta(): Statement[] {
    const sim = this.sim;
    const now = sim.now;
    const shiftS = sim.cfg.shiftH * 3600;
    const out: Statement[] = [];
    const push = (label: string, cypher: string, rows: unknown[]) => {
      for (let i = 0; i < rows.length; i += CHUNK) out.push({ label: rows.length > CHUNK ? `${label} (${i / CHUNK + 1})` : label, cypher, params: { rows: rows.slice(i, i + CHUNK) } });
    };

    if (sim.policy) {
      const log = sim.paramLog();
      push(
        'parameter changes',
        `UNWIND $rows AS r MATCH (p:Parameter {id: r.key})
CREATE (c:ParameterChange {id: r.id, at: r.at, time: r.time, shift: r.shift, oldValue: r.old, newValue: r.new, by: r.by, why: r.why, expectedGain: r.gain})-[:CHANGED]->(p)
SET p.value = r.new`,
        log.slice(this.paramCur).map((c) => ({ id: c.id, key: c.key, at: c.at, time: simClock(c.at), shift: Math.floor(c.at / shiftS), old: c.from, new: c.to, by: c.by, why: c.why, gain: c.evidence ? Math.round(c.evidence.gain * 100) / 100 : null })),
      );
      this.paramCur = log.length;
      const moved = sim.trucks.filter((t) => this.truckQc.get(t.id) !== t.qc.id);
      for (const t of moved) this.truckQc.set(t.id, t.qc.id);
      push(
        'trucks that changed QC',
        'UNWIND $rows AS r MATCH (t:Truck {id: r.id})-[w:WORKS_FOR]->() DELETE w WITH t, r MATCH (q:QC {id: r.qc}) CREATE (t)-[:WORKS_FOR]->(q)',
        moved.map((t) => ({ id: t.id, qc: t.qc.id })),
      );
    }

    // New work orders (created in bulk when a vessel starts work).
    const newOrders = sim.orders.slice(this.orderCur);
    this.orderCur = sim.orders.length;
    push(
      'new work orders',
      `UNWIND $rows AS r MATCH (c:Container {id: r.box}), (v:VesselVisit {id: r.visit}), (q:QC {id: r.qc})
CREATE (o:WorkOrder {id: r.id, kind: r.kind, created: r.created, alarmed: false, rolled: false})
CREATE (o)-[:MOVES]->(c) CREATE (o)-[:FOR_VISIT]->(v) CREATE (o)-[:PLANNED_ON]->(q)`,
      newOrders.map((o) => ({ id: o.id, kind: o.kind, created: o.created, box: o.container.id, visit: o.visit.id, qc: o.qc.id })),
    );

    // Finished legs of each order.
    const tasks = sim.closedTasks.slice(this.taskCur);
    this.taskCur = sim.closedTasks.length;
    push(
      'finished legs',
      `UNWIND $rows AS r MATCH (o:WorkOrder {id: r.order}), (e:Equipment {id: r.eq})
CREATE (o)-[:LEG {seq: r.seq, step: r.step, start: r.start, end: r.end, durationS: r.dur, block: r.block}]->(e)
SET o.started = coalesce(o.started, r.start)`,
      tasks.map((t) => ({ order: t.order.id, eq: t.eq.id, seq: t.order.tasks.indexOf(t) + 1, step: t.step, start: t.start, end: t.end, dur: t.end! - t.start, block: t.block ?? null })),
    );
    const blockLegs = tasks.filter((t) => t.block);
    push(
      'orders at yard blocks',
      'UNWIND $rows AS r MATCH (o:WorkOrder {id: r.order}), (b:YardBlock {id: r.block}) MERGE (o)-[:AT_BLOCK]->(b)',
      blockLegs.map((t) => ({ order: t.order.id, block: t.block })),
    );

    // Boxes that moved: those in finished legs and those someone holds now.
    const touched = new Map<string, WorkOrder>();
    for (const t of tasks) touched.set(t.order.id, t.order);
    for (const e of sim.allEquipment()) {
      const o = this.currentOrder(e);
      if (o) touched.set(o.id, o);
    }
    push(
      'orders and boxes now',
      `UNWIND $rows AS r MATCH (o:WorkOrder {id: r.id})-[:MOVES]->(c:Container)
SET o.started = r.started, c.loc = r.loc, c.bay = r.bay
WITH c, r OPTIONAL MATCH (c)-[old:IN_BLOCK]->() DELETE old
WITH c, r OPTIONAL MATCH (b:YardBlock {id: r.block})
FOREACH (_ IN CASE WHEN b IS NULL THEN [] ELSE [1] END | CREATE (c)-[:IN_BLOCK]->(b))`,
      [...touched.values()].map((o) => ({ id: o.id, started: o.started, loc: o.container.loc, bay: o.container.bay, block: o.container.loc === 'yard' ? (o.container.block?.id ?? null) : null })),
    );

    const done = sim.completedOrders.slice(this.doneCur);
    this.doneCur = sim.completedOrders.length;
    push(
      'completed orders',
      'UNWIND $rows AS r MATCH (o:WorkOrder {id: r.id}) SET o.completed = r.completed, o.started = r.started, o.durationS = r.completed - r.started, o.overdue = r.alarmed',
      done.map((o) => ({ id: o.id, started: o.started, completed: o.completed, alarmed: o.alarmed })),
    );

    // Boxes left behind at a vessel's cut-off.
    const rolls = sim.rolledOrders.slice(this.rollCur);
    this.rollCur = sim.rolledOrders.length;
    push(
      'rolled boxes',
      `UNWIND $rows AS r MATCH (o:WorkOrder {id: r.order})-[:MOVES]->(c:Container), (old:VesselVisit {id: r.from})
SET o.rolled = true, o.rolledAt = r.at, c.destination = r.to
CREATE (c)-[:ROLLED_FROM {at: r.at}]->(old)
WITH c, r OPTIONAL MATCH (c)-[d:DEPARTS_ON]->() DELETE d
WITH c, r OPTIONAL MATCH (nv:VesselVisit {id: r.to})
FOREACH (_ IN CASE WHEN nv IS NULL THEN [] ELSE [1] END | CREATE (c)-[:DEPARTS_ON]->(nv))`,
      rolls.map((r) => ({ order: r.order.id, from: r.from, to: r.to, at: r.at })),
    );

    // Waits that ended, longer than a normal hand-off: only what was observed (see infer.ts), attached to
    // the work order the machine was on, or else to where it waited.
    const waits = sim.closedWaits.slice(this.waitCur).filter((w) => w.end! - w.start >= MIN_WAIT_S);
    this.waitCur = sim.closedWaits.length;
    const wrow = (w: (typeof waits)[number]) => ({
      eq: w.eq.id,
      start: w.start,
      end: w.end,
      dur: w.end! - w.start,
      reason: w.reason,
      on: w.on ?? null,
      place: w.place ?? null,
      order: w.order ?? null,
      visit: w.visit ?? null,
      presence: w.presence ?? null,
      shift: Math.floor(w.start / shiftS),
      block: w.on === 'RTG' ? (w.place ?? null) : null,
    });
    const waitCypher = (match: string) =>
      `UNWIND $rows AS r MATCH (e:Equipment {id: r.eq}) ${match}
CREATE (e)-[:WAITED_ON {start: r.start, end: r.end, durationS: r.dur, reason: r.reason, on: r.on, place: r.place, order: r.order, presence: r.presence, shift: r.shift, block: r.block}]->(x)`;
    const rows = waits.map(wrow);
    push('waits (facts) on work orders', waitCypher('MATCH (x:WorkOrder {id: r.order})'), rows.filter((r) => r.order));
    push('waits (facts) for cargo', waitCypher('MATCH (x:VesselVisit {id: r.visit})'), rows.filter((r) => !r.order && r.visit));
    push('waits (facts) at a QC', waitCypher('MATCH (x:QC {id: r.place})'), rows.filter((r) => !r.order && !r.visit && r.on === 'QC' && r.place));
    push('waits (facts) other', waitCypher('MERGE (x:Cause {id: r.reason})'), rows.filter((r) => !r.order && !r.visit && !(r.on === 'QC' && r.place)));

    // Storms, as a weather station reports them: when the wind went over the QC limit, and when it dropped.
    const storms = sim.storms.filter((s) => s.start <= now && !this.stormsSeen.has(s.id));
    for (const s of storms) this.stormsSeen.add(s.id);
    push('storms started', 'UNWIND $rows AS r CREATE (:Storm {id: r.id, start: r.start, windKph: r.wind, ongoing: true})', storms.map((s) => ({ id: s.id, start: s.start, wind: s.windKph })));
    const calm = sim.storms.filter((s) => this.stormsSeen.has(s.id) && s.end <= now && !this.stormsEnded.has(s.id));
    for (const s of calm) this.stormsEnded.add(s.id);
    push('storms ended', 'UNWIND $rows AS r MATCH (s:Storm {id: r.id}) SET s.end = r.end, s.ongoing = false', calm.map((s) => ({ id: s.id, end: s.end })));

    // Shifts, as the roster records them: gangs and drivers ordered and present, and which RTGs had a gang.
    const shifts = sim.crewLog.slice(this.shiftCur);
    this.shiftCur = sim.crewLog.length;
    push(
      'shifts',
      `UNWIND $rows AS r CREATE (s:Shift {id: r.id, n: r.n, start: r.start, end: r.end, time: r.time, gangsOrdered: r.go, gangsPresent: r.gp, driversOrdered: r.dro, driversPresent: r.drp})
WITH s, r UNWIND r.rtgs AS g MATCH (x:RTG {id: g}) CREATE (s)-[:CREWED]->(x)`,
      shifts.map((l) => ({ id: `SH${l.shift}`, n: l.shift, start: l.start, end: l.start + shiftS, time: simClock(l.start), go: l.gangsOrdered, gp: l.gangsPresent, dro: l.driversOrdered, drp: l.driversPresent, rtgs: l.rtgs })),
    );

    // Stoppages: breakdowns, refuels, handovers, weather stops, restows jammed twistlocks and
    // machines without a crew (linked to their shift). Written when they
    // start, closed when they end. Restows and twistlocks are logged with the vessel visit, weather stops with the storm.
    const evs = sim.equipmentEvents.slice(this.eventCur);
    this.eventCur = sim.equipmentEvents.length;
    for (const k of Object.keys(STOPPAGE) as EquipmentEventKind[]) {
      push(
        `${k} stoppages started`,
        `UNWIND $rows AS r MATCH (e:Equipment {id: r.eq}) CREATE (e)-[:HAD]->(s:Stoppage:${STOPPAGE[k].label} {id: r.id, kind: r.kind, cause: r.cause, start: r.start, shift: r.shift, box: r.box, ongoing: true})
WITH s, r OPTIONAL MATCH (v:VesselVisit {id: r.visit}) OPTIONAL MATCH (w:Storm {id: r.storm})
FOREACH (_ IN CASE WHEN v IS NULL THEN [] ELSE [1] END | CREATE (s)-[:ON_VISIT]->(v))
FOREACH (_ IN CASE WHEN w IS NULL THEN [] ELSE [1] END | CREATE (s)-[:DURING]->(w))`,
        evs
          .filter((e) => e.kind === k)
          .map((e) => ({ id: e.id, eq: e.eq.id, kind: k, cause: e.cause ?? stoppageCause(e.id, k, e.eq.kind), start: e.start, shift: Math.floor(e.start / shiftS), box: e.box ?? null, visit: e.visit ?? null, storm: e.storm ?? null })),
      );
    }
    push(
      'no-crew stoppages in their shift',
      'UNWIND $rows AS r MATCH (s:Stoppage {id: r.id}), (h:Shift {id: r.shift}) CREATE (s)-[:IN_SHIFT]->(h)',
      evs.filter((e) => e.kind === 'nocrew').map((e) => ({ id: e.id, shift: `SH${Math.floor(e.start / shiftS)}` })),
    );
    for (const e of evs) this.openEvents.add(e.id);
    const ended = sim.equipmentEvents.filter((e) => this.openEvents.has(e.id) && e.end <= now);
    for (const e of ended) this.openEvents.delete(e.id);
    push(
      'stoppages ended',
      'UNWIND $rows AS r MATCH (s:Stoppage {id: r.id}) SET s.end = r.end, s.durationS = r.end - s.start, s.ongoing = false',
      ended.map((e) => ({ id: e.id, end: e.end })),
    );

    // Alarms: what fired, when, and on what. Why is left to the graph (trace.ts).
    const alarms = sim.alarms.slice(this.alarmCur);
    this.alarmCur = sim.alarms.length;
    // An alarm stays active until its condition clears: until is null and active true meanwhile. Alarms that
    // change after they are written (cleared, reopened, escalated, a new forecast) are updated in place.
    const alarmRow = (a: (typeof alarms)[number]) => ({
      id: a.id, kind: a.kind, at: a.at, time: simClock(a.at), shift: a.shift, target: a.target, summary: a.summary, block: a.block,
      severity: a.severity, until: a.until, untilTime: a.until === null ? null : simClock(a.until), active: a.until === null,
      durationS: (a.until ?? sim.now) - a.at, escalatedAt: a.escalatedAt, reopened: a.reopened,
    });
    const changed = sim.alarms.slice(0, this.alarmCur - alarms.length).filter((a) => this.alarmRev.get(a.id) !== a.rev || a.until === null);
    push(
      'alarms updated',
      `UNWIND $rows AS r MATCH (a:Alarm {id: r.id}) SET a.summary = r.summary, a.severity = r.severity, a.until = r.until, a.untilTime = r.untilTime, a.active = r.active, a.durationS = r.durationS, a.escalatedAt = r.escalatedAt, a.reopened = r.reopened`,
      changed.map(alarmRow),
    );
    for (const a of [...changed, ...alarms]) this.alarmRev.set(a.id, a.rev);
    push(
      'alarms',
      `UNWIND $rows AS r CREATE (a:Alarm {id: r.id, kind: r.kind, at: r.at, time: r.time, shift: r.shift, target: r.target, summary: r.summary, block: r.block, severity: r.severity, until: r.until, untilTime: r.untilTime, active: r.active, durationS: r.durationS, escalatedAt: r.escalatedAt, reopened: r.reopened})`,
      alarms.map(alarmRow),
    );
    push(
      'alarms on equipment',
      'UNWIND $rows AS r MATCH (a:Alarm {id: r.id}), (e:Equipment {id: r.target}) CREATE (a)-[:RAISED_ON]->(e)',
      alarms.filter((a) => a.kind === 'equipment_idle' || a.kind === 'qc_starved' || a.kind === 'yard_hotspot').map((a) => ({ id: a.id, target: a.target })),
    );
    push(
      'alarms on vessel visits',
      'UNWIND $rows AS r MATCH (a:Alarm {id: r.id}), (v:VesselVisit {id: r.target}) CREATE (a)-[:RAISED_ON]->(v)',
      alarms.filter((a) => a.kind === 'vessel_at_risk').map((a) => ({ id: a.id, target: a.target })),
    );
    push(
      'alarms on shifts',
      'UNWIND $rows AS r MATCH (a:Alarm {id: r.id}), (s:Shift {id: r.target}) CREATE (a)-[:RAISED_ON]->(s)',
      alarms.filter((a) => a.kind === 'yard_productivity').map((a) => ({ id: a.id, target: a.target })),
    );
    push(
      'alarms on orders',
      `UNWIND $rows AS r MATCH (a:Alarm {id: r.id}), (o:WorkOrder {id: r.target}) SET o.alarmed = true CREATE (a)-[:RAISED_ON]->(o)`,
      alarms.filter((a) => a.kind === 'order_overdue').map((a) => ({ id: a.id, target: a.target })),
    );

    // Snapshots: vessel visits, equipment and the clock.
    push(
      'vessel visits now',
      `UNWIND $rows AS r MATCH (v:VesselVisit {id: r.id})
SET v.state = r.state, v.arrivedAt = r.arrivedAt, v.berthedAt = r.berthedAt, v.departedAt = r.departedAt, v.delayH = r.delayH,
    v.overdueH = r.overdueH, v.anchorageReason = r.anch, v.dischargeDone = r.dd, v.loadDone = r.ld, v.rolled = r.rolled,
    v.plannedLoad = r.load, v.berth = r.berth
WITH v, r WHERE r.berth IS NOT NULL MATCH (b:Berth {id: r.berth}) MERGE (v)-[:AT_BERTH]->(b)`,
      sim.visits.map((v) => this.visitRow(v)),
    );
    const eqs = sim.allEquipment();
    out.push({ label: 'clear live links', cypher: 'MATCH (:Equipment)-[l:WAITING_FOR|WAITING_ON|WORKING_ON|COVERS]->() DELETE l', params: {} });
    // Which RTG covers each block now: its own, or the nearest one with a gang while its own has none.
    push(
      'RTGs covering blocks now',
      'UNWIND $rows AS r MATCH (g:RTG {id: r.id}), (b:YardBlock {id: r.b}) CREATE (g)-[:COVERS]->(b)',
      sim.rtgs.flatMap((g) => g.blocks.map((b) => ({ id: g.id, b: b.id }))),
    );
    push(
      'equipment now',
      `UNWIND $rows AS r MATCH (e:Equipment {id: r.id})
SET e.state = r.state, e.reason = r.reason, e.since = r.since, e.fuel = r.fuel, e.movesPerHour = r.mph,
    e.order = r.order, e.box = r.box, e.block = r.block, e.idleAlarm = r.alarm, e.lastCompletion = r.last`,
      eqs.map((e) => this.eqRow(e)),
    );
    const waiting = eqs.filter((e) => e.state === 'waiting' && e.openWait);
    const live = (e: Equipment) => {
      const w = e.openWait!;
      return { id: e.id, since: w.start, reason: w.reason, on: w.on ?? null, place: w.place ?? null, order: w.order ?? null, visit: w.visit ?? null, presence: w.presence ?? null };
    };
    const liveCypher = (match: string) =>
      `UNWIND $rows AS r MATCH (e:Equipment {id: r.id}) ${match} CREATE (e)-[:WAITING_ON {since: r.since, reason: r.reason, on: r.on, place: r.place, order: r.order, presence: r.presence}]->(x)`;
    const lrows = waiting.map(live);
    push('waiting now (facts) on work orders', liveCypher('MATCH (x:WorkOrder {id: r.order})'), lrows.filter((r) => r.order));
    push('waiting now (facts) for cargo', liveCypher('MATCH (x:VesselVisit {id: r.visit})'), lrows.filter((r) => !r.order && r.visit));
    push('waiting now (facts) other', liveCypher('MATCH (x:Equipment {id: coalesce(r.place, r.id)})'), lrows.filter((r) => !r.order && !r.visit));
    push(
      'working on now',
      'UNWIND $rows AS r MATCH (e:Equipment {id: r.id}), (o:WorkOrder {id: r.order}) CREATE (e)-[:WORKING_ON]->(o)',
      eqs.flatMap((e) => {
        const o = this.currentOrder(e);
        return o ? [{ id: e.id, order: o.id }] : [];
      }),
    );
    // Who waited for whom, inferred from the facts above (infer.ts): finished waits on the work orders that
    // got new waits or legs in this sync, the few without an order, and every wait still open.
    const touchedOrders = new Set<string>();
    for (const r of rows) if (r.order) touchedOrders.add(r.order);
    for (const t of tasks) touchedOrders.add(t.order.id);
    if (touchedOrders.size) out.push(...inferByOrder([...touchedOrders]));
    out.push(...inferOrderless(rows.filter((r) => !r.order).map((r) => ({ eq: r.eq, start: r.start, visit: r.visit, place: r.place }))));
    out.push(...inferLive());
    // Incidents for retrieval: every breakdown and refuel still going, and those that ended since the last sync.
    const incidents = [...this.openEvents, ...ended.map((e) => e.id)].filter((id) => !id.startsWith('HO'));
    if (incidents.length) out.push(incidentStatement(incidents, now));
    out.push({ label: 'clock', cypher: "MATCH (k:Clock {id: 'sim'}) SET k.t = $t, k.shift = $shift, k.time = $time", params: { t: now, shift: sim.shift, time: simClock(now) } });
    this.synced = now;
    return out;
  }

  private currentOrder(e: Equipment): WorkOrder | null {
    if (e.order) return e.order;
    if (e.kind === 'QC') return (e as QC).holding;
    if (e.kind === 'RTG') return (e as RTG).serving?.order ?? null;
    return null;
  }

  private visitRow(v: Visit) {
    const now = this.sim.now;
    const arrived = v.arrivedAt !== null;
    return {
      id: v.id,
      state: v.state,
      arrivedAt: v.arrivedAt,
      berthedAt: v.berthedAt,
      departedAt: v.departedAt,
      // Only what is known now: the final delay once it has arrived, otherwise how overdue it is so far.
      delayH: arrived ? r1(v.delayS / 3600) : null,
      overdueH: arrived ? null : r1(Math.max(0, now - v.scheduledArrival) / 3600),
      anch: v.anchorageReason,
      dd: v.dischargeDone,
      ld: v.loadDone,
      rolled: v.rolled,
      load: v.outbound.length,
      berth: v.berth >= 0 && v.state !== 'planned' && v.state !== 'anchorage' ? `B${v.berth + 1}` : null,
    };
  }

  private eqRow(e: Equipment) {
    const o = this.currentOrder(e);
    return {
      id: e.id,
      state: e.state,
      reason: e.reason,
      since: e.stateSince,
      fuel: e.kind === 'QC' ? null : r1(e.fuel * 100) / 100,
      mph: this.sim.movesPerHour(e, 900),
      order: o?.id ?? null,
      box: e.carrying?.id ?? o?.container.id ?? null,
      block: e.kind === 'RTG' ? (e as RTG).block.id : e.kind === 'TRUCK' && e.openWait?.on === 'RTG' ? (e.openWait.place ?? null) : null,
      alarm: e.alarmActive,
      last: e.lastCompletion,
    };
  }
}
