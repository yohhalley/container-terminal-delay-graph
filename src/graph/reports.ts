// Shift and vessel reports, read from the relate graph.
//
// Vessel report: plan against actual for one call, the QC time it lost by root cause (the delay trace run
// over its stay, three hours at a time), who caused that time (the line, another line, weather or the
// terminal), and what that means for the berth window and productivity guarantee: the penalty the
// terminal owes for its own share, and what it can push back to the line. The sheet to show the liner.
//
// Shift report: moves and moves per hour per vessel, revenue, what delays cost by root cause, the costliest
// stoppages, and what one more machine would have saved (re-run in the simulator, see whatif.ts).

import { errorText, type Envelope, type RelateClient } from './client.ts';
import { buildTrace } from './trace.ts';
import { machineCost } from './cost.ts';
import { COMMERCIAL, causeSide, type CauseSide } from './commercial.ts';
import { costParams } from './cost.ts';

async function rows(relate: RelateClient, cypher: string, params: Record<string, unknown>, queries: ReportQuery[], label: string) {
  const t = performance.now();
  const env: Envelope = await relate.exec(cypher, params);
  const error = errorText(env.error);
  queries.push({ label, cypher, params, ms: performance.now() - t, rows: env.rows?.length ?? 0 });
  if (error) throw new Error(`${label}: ${error}`);
  return env.rows ?? [];
}

export interface ReportQuery {
  label: string;
  cypher: string;
  params: Record<string, unknown>;
  ms: number;
  rows: number;
}

// ------------------------------------------------------------------------------------------ vessel report

const Q_VISIT = `MATCH (v:VesselVisit {id: $id})-[:OF_SERVICE]->(s:Service)
RETURN v.vessel AS vessel, s.id AS service, s.name AS serviceName, v.state AS state,
       v.scheduledArrival AS scheduledArrival, v.scheduledDeparture AS scheduledDeparture, v.arrivedAt AS arrivedAt,
       v.berthedAt AS berthedAt, v.departedAt AS departedAt, v.delayH AS delayH, v.cutoff AS cutoff,
       v.plannedDischarge AS plannedDischarge, v.plannedLoad AS plannedLoad, v.dischargeDone AS dischargeDone,
       v.loadDone AS loadDone, v.rolled AS rolled`;

// The QCs that worked the call, with their first and last move on it.
const Q_VISIT_CRANES = `MATCH (v:VesselVisit {id: $id})<-[:FOR_VISIT]-(o:WorkOrder)-[l:LEG]->(q:QC)
RETURN q.id AS id, count(l) AS moves, min(l.start) AS first, max(l.end) AS last ORDER BY id`;

// Stowage-plan stoppages on the call (restows and jammed twistlocks), by kind.
const Q_VISIT_STOWAGE = `MATCH (s:Stoppage)-[:ON_VISIT]->(:VesselVisit {id: $id})
RETURN s.kind AS kind, count(s) AS n, sum(coalesce(s.end, $now) - s.start) / 60.0 AS minutes`;

export interface CauseLine {
  cause: string;
  side: CauseSide;
  /** QC-minutes of the call's cranes this cause explains, and vessel-hours (QC time over the cranes working). */
  qcMin: number;
  vesselH: number;
  /** What those QC-minutes cost the terminal (crew, power, moves not made). */
  cost: number;
}

export interface VesselReport {
  id: string;
  vessel: string;
  service: string;
  state: string;
  scheduledArrival: number;
  scheduledDeparture: number;
  arrivedAt: number | null;
  berthedAt: number | null;
  departedAt: number | null;
  /** End of the stretch looked at: departure, or now if still alongside. */
  end: number;
  delayH: number;
  plannedMoves: number;
  moves: number;
  rolled: number;
  cranes: { id: string; moves: number }[];
  alongsideH: number;
  grossMph: number;
  /** Moves per hour alongside without the hours the line or the weather took (what the guarantee is judged on). */
  netMph: number;
  guaranteeMph: number;
  causes: CauseLine[];
  stowage: { kind: string; n: number; minutes: number }[];
  /** Hours past the berth window (moved by the delay if the vessel was late beyond the grace), and who caused them. */
  windowEnd: number;
  windowMoved: boolean;
  overrunH: number;
  overrunBySide: Record<CauseSide, number>;
  revenue: number;
  latePenalty: number;
  productivityRebate: number;
  /** What the terminal would owe if it could not show who caused what. */
  penaltyUnattributed: number;
  queries: ReportQuery[];
  traces: number;
}

const SIDES: CauseSide[] = ['line', 'other line', 'weather', 'terminal'];

/** Which family a trace root belongs to. */
function rootCause(r: { id: string; kind: string; sub: string }, visit: string): string {
  if (r.id.endsWith(':busy')) return 'busy';
  if (r.id.endsWith(':away')) return 'away';
  if (r.kind === 'stoppage') return r.sub;
  if (r.kind === 'visit' || r.id.endsWith(':late')) return r.id.replace(/:late$/, '') === visit ? 'late arrival' : 'other vessel late';
  if (r.id === 'yard full') return 'yard full';
  return 'unexplained';
}

const CHUNK_S = 3 * 3600;

export async function buildVesselReport(relate: RelateClient, id: string, now: number, cfg: { qcsPerBerth: number; plannedQcMovesPerHour: number }, onProgress?: (done: number, total: number) => void): Promise<VesselReport> {
  const queries: ReportQuery[] = [];
  const [v] = await rows(relate, Q_VISIT, { id }, queries, `${id}: the call`);
  if (!v) throw new Error(`${id} is not in the graph.`);
  const n = (x: unknown) => (x === null || x === undefined ? null : Number(x));
  const berthedAt = n(v.berthedAt);
  const departedAt = n(v.departedAt);
  const end = departedAt ?? now;
  const cranes = (await rows(relate, Q_VISIT_CRANES, { id }, queries, `${id}: QCs that worked it`)).map((c) => ({ id: String(c.id), moves: Number(c.moves) }));
  const stowage = (await rows(relate, Q_VISIT_STOWAGE, { id, now }, queries, `${id}: stowage-plan stoppages`)).map((s) => ({ kind: String(s.kind), n: Number(s.n), minutes: Number(s.minutes) }));
  const moves = cranes.reduce((a, c) => a + c.moves, 0) / 1;

  // QC time lost, by root cause: the delay trace of each crane over the stay, three hours at a time. Each trace's
  // roots share out what the crane itself lost in that stretch (its own waits and stoppages).
  const byCause = new Map<string, number>();
  let traces = 0;
  if (berthedAt !== null) {
    const total = cranes.length * Math.ceil((end - berthedAt) / CHUNK_S);
    for (const c of cranes) {
      for (let a = berthedAt; a < end; a += CHUNK_S) {
        onProgress?.(traces, total);
        const b = Math.min(end, a + CHUNK_S);
        const tr = await buildTrace(relate, { kind: 'equipment', id: c.id, from: a, to: b }, now);
        traces++;
        for (const q of tr.queries) queries.push({ label: `${c.id} ${q.label}`, cypher: q.cypher, params: q.params, ms: q.ms, rows: q.rows });
        // The crane's own stoppages count as they are (a restow is the line's, a breakdown the terminal's); its
        // waits are shared out over the root causes the trace found beyond it.
        const add = (k: string, m: number) => byCause.set(k, (byCause.get(k) ?? 0) + m);
        const ownStops = tr.edges.filter((e) => e.from === c.id && e.kind === 'stopped');
        const stopIds = new Set(ownStops.map((e) => e.to));
        for (const e of ownStops) add(rootCause(tr.nodes.find((x) => x.id === e.to) ?? { id: e.to, kind: 'stoppage', sub: 'unexplained' }, id), e.minutes);
        const waited = Math.min(
          tr.edges.filter((e) => e.from === c.id && (e.kind === 'waited' || e.kind === 'waiting')).reduce((s, e) => s + e.minutes, 0),
          Math.max(0, (b - a) / 60 - ownStops.reduce((s, e) => s + e.minutes, 0)),
        );
        if (waited <= 0) continue;
        const roots = tr.roots.filter((r) => r.lostMin > 0 && !stopIds.has(r.id));
        const sum = roots.reduce((s, r) => s + r.lostMin, 0);
        if (!sum) add('unexplained', waited);
        else for (const r of roots) add(rootCause(r, id), (waited * r.lostMin) / sum);
      }
    }
  }
  const nCranes = Math.max(1, cranes.length || cfg.qcsPerBerth);
  const causes: CauseLine[] = [...byCause]
    .map(([cause, qcMin]) => ({ cause, side: causeSide(cause), qcMin, vesselH: qcMin / 60 / nCranes, cost: machineCost('QC', qcMin).total }))
    .sort((a, b) => b.qcMin - a.qcMin);

  // The berth window and who pays for the time past it.
  const delayH = Math.max(0, Number(v.delayH ?? 0));
  const windowMoved = delayH > COMMERCIAL.arrivalGraceH;
  const windowEnd = Number(v.scheduledDeparture) + (windowMoved ? delayH * 3600 : 0);
  const overrunH = Math.max(0, end - windowEnd) / 3600;
  const overrunBySide: Record<CauseSide, number> = { line: 0, 'other line': 0, weather: 0, terminal: 0 };
  let rest = overrunH;
  if (!windowMoved && delayH > 0) {
    // Late within the grace: the window stays, and the first hours past it are the line's own lateness.
    overrunBySide.line = Math.min(rest, delayH);
    rest -= overrunBySide.line;
  }
  const lostH = SIDES.map((s) => causes.filter((c) => c.side === s).reduce((a, c) => a + c.vesselH, 0));
  const lostTotal = lostH.reduce((a, b) => a + b, 0);
  SIDES.forEach((s, i) => (overrunBySide[s] += lostTotal > 0 ? (rest * lostH[i]) / lostTotal : s === 'terminal' ? rest : 0));

  const alongsideH = berthedAt !== null ? Math.max(0, end - berthedAt) / 3600 : 0;
  const excusedH = causes.filter((c) => c.side !== 'terminal').reduce((a, c) => a + c.vesselH, 0);
  const grossMph = alongsideH > 0 ? moves / alongsideH : 0;
  const netMph = alongsideH - excusedH > 0 ? moves / (alongsideH - excusedH) : grossMph;
  const guaranteeMph = COMMERCIAL.productivityGuarantee * cfg.plannedQcMovesPerHour * nCranes;
  const revenue = moves * COMMERCIAL.revenuePerMove;
  const latePenalty = overrunBySide.terminal * COMMERCIAL.latePenaltyPerHour;
  const productivityRebate = alongsideH >= 2 && netMph < guaranteeMph ? COMMERCIAL.productivityRebate * revenue : 0;
  const penaltyUnattributed = overrunH * COMMERCIAL.latePenaltyPerHour + (alongsideH >= 2 && grossMph < guaranteeMph ? COMMERCIAL.productivityRebate * revenue : 0);

  return {
    id,
    vessel: String(v.vessel),
    service: `${v.service} ${v.serviceName ?? ''}`.trim(),
    state: String(v.state),
    scheduledArrival: Number(v.scheduledArrival),
    scheduledDeparture: Number(v.scheduledDeparture),
    arrivedAt: n(v.arrivedAt),
    berthedAt,
    departedAt,
    end,
    delayH,
    plannedMoves: Number(v.plannedDischarge ?? 0) + Number(v.plannedLoad ?? 0),
    moves,
    rolled: Number(v.rolled ?? 0),
    cranes,
    alongsideH,
    grossMph,
    netMph,
    guaranteeMph,
    causes,
    stowage,
    windowEnd,
    windowMoved,
    overrunH,
    overrunBySide,
    revenue,
    latePenalty,
    productivityRebate,
    penaltyUnattributed,
    queries,
    traces,
  };
}

// ------------------------------------------------------------------------------------------- shift report

const Q_SHIFT = `MATCH (s:Shift {n: $n})
RETURN s.id AS id, s.start AS start, s.end AS end, s.gangsOrdered AS go, s.gangsPresent AS gp, s.driversOrdered AS dro, s.driversPresent AS drp`;

// Moves finished in the shift, per vessel.
const Q_SHIFT_MOVES = `MATCH (o:WorkOrder)-[:FOR_VISIT]->(v:VesselVisit)
WHERE o.completed >= $from AND o.completed < $to
RETURN v.id AS id, v.vessel AS vessel, v.berthedAt AS berthedAt, v.departedAt AS departedAt, count(o) AS moves,
       sum(CASE WHEN o.kind = 'discharge' THEN 1 ELSE 0 END) AS discharged
ORDER BY moves DESC`;

// Storage earned in the shift: transshipment boxes in the yard past their free days (discharged, not yet loaded).
const Q_SHIFT_STORAGE = `MATCH (d:WorkOrder {kind: 'discharge'})-[:MOVES]->(c:Container)
WHERE d.completed IS NOT NULL AND d.completed + $free < $to
OPTIONAL MATCH (l:WorkOrder {kind: 'load'})-[:MOVES]->(c)
WITH d, c, min(l.completed) AS out
WITH CASE WHEN d.completed + $free > $from THEN d.completed + $free ELSE $from END AS a,
     CASE WHEN out IS NULL OR out > $to THEN $to ELSE out END AS b
WHERE b > a
RETURN count(*) AS boxes, sum(b - a) / 86400.0 AS boxDays`;

// Every stoppage that overlapped the shift: its own standing time in the shift and the waiting it caused
// there, both clipped to the shift and the waits to the stoppage. A QC wait is costed once, on the truck that
// came ('pool truck down' links the same wait to other trucks too, for the trace).
const Q_SHIFT_STOPPAGES = (p: Record<string, number>) => {
  const perHour = (x: string) => `CASE WHEN 'QC' IN labels(${x}) THEN ${p.perHourQC.toFixed(2)} WHEN 'RTG' IN labels(${x}) THEN ${p.perHourRTG.toFixed(2)} ELSE ${p.perHourTruck.toFixed(2)} END`;
  return `MATCH (e:Equipment)-[:HAD]->(s:Stoppage)
WHERE s.start < $to AND coalesce(s.end, $now) > $from
WITH e, s, (CASE WHEN coalesce(s.end, $now) < $to THEN coalesce(s.end, $now) ELSE $to END - CASE WHEN s.start > $from THEN s.start ELSE $from END) / 3600.0 AS h
OPTIONAL MATCH (other:Equipment)-[w:WAITED_FOR]->(e)
WHERE w.start < coalesce(s.end, $now) AND w.end > s.start AND w.start < $to AND w.end > $from AND w.rule <> 'pool truck down'
WITH e, s, h, other, w, CASE WHEN s.start > $from THEN s.start ELSE $from END AS a, CASE WHEN coalesce(s.end, $now) < $to THEN coalesce(s.end, $now) ELSE $to END AS b
WITH e, s, h, other, (CASE WHEN w.end < b THEN w.end ELSE b END - CASE WHEN w.start > a THEN w.start ELSE a END) / 3600.0 AS wh
WITH e, s, h, sum(CASE WHEN wh > 0 THEN wh * (${perHour('other')}) ELSE 0.0 END) AS heldUpCost, count(DISTINCT other) AS heldUp
RETURN s.id AS id, s.kind AS kind, s.cause AS cause, e.id AS machine, s.start AS start, s.end AS end, h AS hours, heldUp,
       CASE WHEN s.kind = 'nocrew' THEN 0.0 ELSE h * (${perHour('e')}) END AS standingCost, heldUpCost
ORDER BY standingCost + heldUpCost DESC`;
};

// Machine-minutes of waiting in the shift, by kind of machine and by kind of what it waited for.
const Q_SHIFT_WAITS = `MATCH (e:Equipment)-[w:WAITED_FOR]->(x)
WHERE w.start < $to AND w.end > $from AND w.rule <> 'pool truck down'
RETURN e.kind AS kind, labels(x)[-1] AS on, count(*) AS waits,
       sum((CASE WHEN w.end < $to THEN w.end ELSE $to END - CASE WHEN w.start > $from THEN w.start ELSE $from END) / 60.0) AS minutes
ORDER BY minutes DESC`;

// Truck time in the shift that was not work, by cause, from the observed facts alone: what each truck was
// waiting on (an RTG or a QC, and whether that machine was there serving another truck or not there at all,
// cargo, a full yard), waits still open included, and its own stoppages.
const Q_SHIFT_TRUCK_WAITS = `MATCH (t:Truck)-[w:WAITED_ON|WAITING_ON]->()
WITH w, coalesce(w.start, w.since) AS s0, coalesce(w.end, $now) AS s1
WHERE s0 < $to AND s1 > $from
WITH w.on AS on, coalesce(w.presence, '') AS presence,
     (CASE WHEN s1 < $to THEN s1 ELSE $to END - CASE WHEN s0 > $from THEN s0 ELSE $from END) / 60.0 AS m
RETURN on, presence, count(*) AS waits, sum(m) AS minutes ORDER BY minutes DESC`;

const Q_SHIFT_TRUCK_STOPS = `MATCH (t:Truck)-[:HAD]->(s:Stoppage)
WITH s, coalesce(s.end, $now) AS s1 WHERE s.start < $to AND s1 > $from
RETURN s.kind AS kind, count(*) AS n,
       sum((CASE WHEN s1 < $to THEN s1 ELSE $to END - CASE WHEN s.start > $from THEN s.start ELSE $from END) / 60.0) AS minutes
ORDER BY minutes DESC`;

const Q_TRUCKS = `MATCH (t:Truck) RETURN count(t) AS n`;

/** One line of the truck breakdown: a wait (on + presence) or a stoppage of the trucks themselves. */
export interface TruckCause {
  key: string;
  label: string;
  n: number;
  minutes: number;
}

export function truckWaitLabel(on: string, presence: string): string {
  if (on === 'RTG') return presence === 'queue' ? 'Queueing for an RTG (at the block, serving another truck)' : presence === 'absent' ? 'Waiting for an RTG (not at the block, or stopped)' : 'Waiting for an RTG';
  if (on === 'QC') return presence === 'absent' ? 'Waiting for a QC (stopped)' : 'Queueing at a QC';
  if (on === 'Vessel') return 'Waiting for cargo (box not in the yard yet)';
  if (on === 'Yard') return 'Yard full';
  return `Waiting (${on})`;
}

const Q_SHIFT_ALARMS = `MATCH (a:Alarm) WHERE a.at >= $from AND a.at < $to RETURN a.kind AS kind, a.severity AS severity, count(*) AS n ORDER BY n DESC`;

export interface ShiftReport {
  n: number;
  id: string;
  from: number;
  to: number;
  complete: boolean;
  gangs: string;
  drivers: string;
  vessels: { id: string; vessel: string; moves: number; discharged: number; hours: number; mph: number }[];
  moves: number;
  revenue: number;
  storage: { boxes: number; boxDays: number; revenue: number };
  stoppages: { id: string; kind: string; cause: string; machine: string; start: number; end: number | null; hours: number; heldUp: number; standingCost: number; heldUpCost: number }[];
  byKind: { kind: string; n: number; hours: number; cost: number }[];
  delayCost: number;
  waits: { kind: string; on: string; waits: number; minutes: number }[];
  /** Truck time lost in the shift, by cause (waits by what for and where that machine was; stoppages by kind). */
  truck: { fleet: number; hours: number; causes: TruckCause[] };
  alarms: { kind: string; severity: string; n: number }[];
  queries: ReportQuery[];
}

export async function buildShiftReport(relate: RelateClient, n: number, now: number): Promise<ShiftReport> {
  const queries: ReportQuery[] = [];
  const [s] = await rows(relate, Q_SHIFT, { n }, queries, `shift ${n}`);
  if (!s) throw new Error(`Shift ${n} is not in the graph yet.`);
  const from = Number(s.start);
  const to = Math.min(Number(s.end), now);
  const p = { from, to, now };
  const vessels = (await rows(relate, Q_SHIFT_MOVES, p, queries, 'moves per vessel')).map((r) => {
    const a = Math.max(from, Number(r.berthedAt ?? from));
    const b = Math.min(to, r.departedAt == null ? to : Number(r.departedAt));
    const hours = Math.max(0, b - a) / 3600;
    return { id: String(r.id), vessel: String(r.vessel), moves: Number(r.moves), discharged: Number(r.discharged), hours, mph: hours > 0.25 ? Number(r.moves) / hours : 0 };
  });
  const moves = vessels.reduce((a, v) => a + v.moves, 0);
  const [st] = await rows(relate, Q_SHIFT_STORAGE, { ...p, free: COMMERCIAL.storageFreeDays * 86400 }, queries, 'storage past free time');
  const boxDays = Number(st?.boxDays ?? 0);
  const stoppages = (await rows(relate, Q_SHIFT_STOPPAGES(costParams()), p, queries, 'stoppages and what they cost')).map((r) => ({
    id: String(r.id),
    kind: String(r.kind),
    cause: String(r.cause ?? ''),
    machine: String(r.machine),
    start: Number(r.start),
    end: r.end == null ? null : Number(r.end),
    hours: Number(r.hours),
    heldUp: Number(r.heldUp),
    standingCost: Number(r.standingCost),
    heldUpCost: Number(r.heldUpCost),
  }));
  const kinds = new Map<string, { kind: string; n: number; hours: number; cost: number }>();
  for (const x of stoppages) {
    const k = kinds.get(x.kind) ?? { kind: x.kind, n: 0, hours: 0, cost: 0 };
    k.n++;
    k.hours += x.hours;
    k.cost += x.standingCost + x.heldUpCost;
    kinds.set(x.kind, k);
  }
  const byKind = [...kinds.values()].sort((a, b) => b.cost - a.cost);
  const waits = (await rows(relate, Q_SHIFT_WAITS, p, queries, 'waiting by machine and what for')).map((r) => ({ kind: String(r.kind), on: String(r.on), waits: Number(r.waits), minutes: Number(r.minutes) }));
  const tw = await rows(relate, Q_SHIFT_TRUCK_WAITS, p, queries, 'truck waiting by cause (queue or absent)');
  const ts = await rows(relate, Q_SHIFT_TRUCK_STOPS, p, queries, 'truck stoppages');
  const [fl] = await rows(relate, Q_TRUCKS, {}, queries, 'truck fleet');
  const truckCauses: TruckCause[] = [
    ...tw.map((r) => ({ key: `${r.on}:${r.presence}`, label: truckWaitLabel(String(r.on), String(r.presence)), n: Number(r.waits), minutes: Number(r.minutes) })),
    ...ts.map((r) => ({ key: `stop:${r.kind}`, label: String(r.kind), n: Number(r.n), minutes: Number(r.minutes) })),
  ].sort((a, b) => b.minutes - a.minutes);
  const truck = { fleet: Number(fl?.n ?? 0), hours: (Number(fl?.n ?? 0) * (to - from)) / 3600, causes: truckCauses };
  const alarms = (await rows(relate, Q_SHIFT_ALARMS, p, queries, 'alarms')).map((r) => ({ kind: String(r.kind), severity: String(r.severity ?? 'warning'), n: Number(r.n) }));
  return {
    n,
    id: String(s.id),
    from,
    to,
    complete: Number(s.end) <= now,
    gangs: `${s.gp}/${s.go}`,
    drivers: `${s.drp}/${s.dro}`,
    vessels,
    moves,
    revenue: moves * COMMERCIAL.revenuePerMove,
    storage: { boxes: Number(st?.boxes ?? 0), boxDays, revenue: boxDays * COMMERCIAL.storagePerBoxDay },
    stoppages,
    byKind,
    delayCost: byKind.reduce((a, k) => a + k.cost, 0),
    waits,
    truck,
    alarms,
    queries,
  };
}
