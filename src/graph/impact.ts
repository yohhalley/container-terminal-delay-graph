// Impact trace: the reverse of the delay trace. Start from a root cause (a breakdown, refuel or handover,
// or a machine that is stopped) and follow who waited for it, then who waited for those, up to the QCs and
// the vessels they work. Then look ahead: which vessels still need boxes from the blocks it serves, and
// when it is likely to be back, from how long stoppages of that kind have taken so far. Read from relate.

import { errorText, type Envelope, type RelateClient } from './client.ts';
import { STOPPAGE, simClock } from './export.ts';
import type { EquipmentEventKind } from '../sim/model.ts';
import type { Trace, TraceEdge, TraceNode, TraceQuery } from './trace.ts';
import { chainCypher, foldChains, pruneChains } from './paths.ts';
import { addCost, costLine, kindOf, machineCost, ZERO_COST, type Cost } from './cost.ts';

const MAX_DEPTH = 4;
const MAX_NODES = 45;
const MAX_FANOUT = 8;
/** How far ahead to look for vessels that need boxes from the stopped machine's blocks. */
const AHEAD_S = 12 * 3600;
/** Connecting vessels looked at: due within this long. */
const CONNECT_AHEAD_S = 24 * 3600;
const MAX_CONNECT = 4;
/** How many vessel-to-vessel hops the knock-on follows. */
const MAX_HOPS = 2;
/** Time a transshipment box needs between discharge and loading (yard move and planning). */
const TRANSFER_S = 2 * 3600;
/** Planned QC moves per hour and QCs per vessel, for a vessel that has not started discharging. */
const PLANNED_DISCHARGE_PER_H = 25 * 3;

const Q_STOP = `MATCH (e:Equipment)-[:HAD]->(s:Stoppage {id: $id})
RETURN e.id AS eq, labels(e) AS labels, s.kind AS kind, s.start AS start, s.end AS end, s.ongoing AS ongoing`;

const Q_LATEST_STOP = `MATCH (e:Equipment {id: $id})-[:HAD]->(s:Stoppage)
WHERE s.start <= $now
RETURN s.id AS id, s.ongoing AS ongoing, s.start AS start
ORDER BY ongoing DESC, start DESC LIMIT 1`;

const Q_TYPICAL = `MATCH (x:Equipment)-[:HAD]->(s:Stoppage {kind: $kind})
WHERE s.end IS NOT NULL AND $sub IN labels(x)
RETURN count(s) AS n, avg(s.durationS) AS avgS, max(s.durationS) AS maxS`;

const Q_QC_VISIT = `MATCH (o:WorkOrder)-[l:LEG]->(q:QC {id: $id})
WHERE l.end > $from AND l.start < $to
MATCH (o)-[:FOR_VISIT]->(v:VesselVisit)
RETURN v.id AS id, v.vessel AS vessel, v.state AS state, v.cutoff AS cutoff, count(*) AS moves
UNION ALL
MATCH (q:QC {id: $id})-[:AT_BERTH]->(:Berth)<-[:AT_BERTH]-(v:VesselVisit)
WHERE v.state IN ['berthed', 'departing']
RETURN v.id AS id, v.vessel AS vessel, v.state AS state, v.cutoff AS cutoff, 0 AS moves`;

const Q_TRUCK_QC = `MATCH (t:Truck {id: $id})-[:WORKS_FOR]->(q:QC) RETURN q.id AS id`;

const Q_BLOCK_LOADS = `MATCH (g:RTG {id: $id})-[:ASSIGNED_TO]->(b:YardBlock)<-[:IN_BLOCK]-(c:Container {loc: 'yard'})-[:DEPARTS_ON]->(v:VesselVisit)
WHERE v.state <> 'gone' AND (v.state <> 'planned' OR v.plannedArrival < $now + ${AHEAD_S})
RETURN v.id AS id, v.vessel AS vessel, v.state AS state, v.plannedArrival AS planned, v.cutoff AS cutoff,
       v.plannedLoad AS plannedLoad, v.loadDone AS loadDone, count(c) AS boxes, collect(DISTINCT b.id) AS blocks
ORDER BY boxes DESC LIMIT 6`;

const Q_QC_AHEAD = `MATCH (q:QC {id: $id})-[:AT_BERTH]->(:Berth)<-[:AT_BERTH]-(v:VesselVisit)
WHERE v.state IN ['berthed', 'departing']
RETURN v.id AS id, v.vessel AS vessel, v.cutoff AS cutoff, v.plannedDischarge - v.dischargeDone AS discharge, v.plannedLoad - v.loadDone AS load`;

// Cross-vessel knock-on. Transshipment boxes a vessel brings for later vessels: how many, how many are
// still aboard (not discharged yet), and the connecting vessel's state and cut-off.
const Q_CONNECTIONS = `MATCH (v:VesselVisit {id: $id})<-[:ARRIVED_ON]-(c:Container)-[:DEPARTS_ON]->(w:VesselVisit)
WHERE w.state <> 'gone' AND w.id <> v.id AND (w.state <> 'planned' OR w.plannedArrival < $now + ${CONNECT_AHEAD_S})
WITH w, count(c) AS boxes, sum(CASE WHEN c.loc IN ['vessel', 'qc', 'truck'] THEN 1 ELSE 0 END) AS aboard
RETURN w.id AS id, w.vessel AS vessel, w.state AS state, w.plannedArrival AS planned, w.cutoff AS cutoff, boxes, aboard
ORDER BY aboard DESC, boxes DESC LIMIT ${MAX_CONNECT}`;

// When a vessel will have discharged everything, at the rate of its last hour (or its planned rate if it
// has not started), and the trucks of other vessels that waited for its boxes.
const Q_DISCHARGE_FORECAST = `MATCH (v:VesselVisit {id: $id})
OPTIONAL MATCH (v)<-[:FOR_VISIT]-(:WorkOrder)-[l:LEG {step: 'qc_discharge'}]->() WHERE l.end > $now - 3600
RETURN v.state AS state, v.plannedArrival AS planned, v.plannedDischarge - v.dischargeDone AS left, count(l) AS lastHour`;

const Q_CARGO_WAITS = `MATCH (t:Truck)-[x:WAITED_FOR|WAITING_FOR]->(v:VesselVisit {id: $id})
WHERE coalesce(x.end, $now) > $from
MATCH (t)-[:WORKS_FOR]->(q:QC)
WITH q, x, coalesce(x.start, x.since) AS a, coalesce(x.end, $now) AS b
RETURN q.id AS qc, count(x) AS waits, sum((CASE WHEN b < $now THEN b ELSE $now END) - (CASE WHEN a > $from THEN a ELSE $from END)) / 60.0 AS minutes`;

const Q_QC_BERTHED = `MATCH (q:QC {id: $id})-[:AT_BERTH]->(:Berth)<-[:AT_BERTH]-(v:VesselVisit)
WHERE v.state IN ['berthed', 'departing'] RETURN v.id AS id`;

const fmtMin = (m: number) => (m >= 90 ? `${(m / 60).toFixed(1)} h` : `${Math.max(1, Math.round(m))} min`);
const subOf = (labels: string[]) => labels.find((l) => l !== 'Equipment') ?? 'Equipment';

export type ImpactTarget = { kind: 'stoppage'; id: string } | { kind: 'equipment'; id: string };

export interface ImpactTotals {
  machines: number;
  machineMin: number;
  qcs: string[];
  visits: string[];
  waitingNow: string[];
  expectedBack: number | null;
  ongoing: boolean;
  /** Connecting vessels reached through transshipment boxes, hop 1 from the vessels slowed, hop 2 onward. */
  /**
   * What it has cost so far: the stopped machine standing and every machine it held up (total). Trucks of
   * connecting vessels waiting for cargo are costed apart (knockOn): those waits have other causes too.
   */
  cost: { total: Cost; stopped: Cost; heldUp: Cost; knockOn: Cost };
  knockOn: { from: string; visit: string; vessel: string; hop: number; boxes: number; aboard: number; dischargeDone: number | null; cutoff: number; risk: boolean; truckMin: number }[];
}

export async function buildImpact(relate: RelateClient, target: ImpactTarget, now: number): Promise<Trace & { totals: ImpactTotals }> {
  const nodes = new Map<string, TraceNode>();
  const edges: TraceEdge[] = [];
  const queries: TraceQuery[] = [];
  const run = async (label: string, cypher: string, params: Record<string, unknown>) => {
    const t = performance.now();
    const env: Envelope = await relate.exec(cypher, { now, ...params });
    const error = errorText(env.error);
    queries.push({ label, cypher, params: { now, ...params }, rows: env.rows?.length ?? 0, ms: performance.now() - t, error });
    if (error) throw new Error(`${label}: ${error}`);
    return env.rows ?? [];
  };
  const addNode = (n: TraceNode) => {
    const have = nodes.get(n.id);
    if (have) {
      have.lostMin += n.lostMin;
      have.depth = Math.min(have.depth, n.depth);
      return have;
    }
    nodes.set(n.id, n);
    return n;
  };

  // The root: a stoppage, or the latest (preferably ongoing) stoppage of a machine.
  let stopId = target.kind === 'stoppage' ? target.id : '';
  if (target.kind === 'equipment') {
    const [s] = await run(`${target.id}: latest stoppage`, Q_LATEST_STOP, { id: target.id });
    if (!s) throw new Error(`${target.id} has had no breakdown, refuel or handover yet. Pick a machine that is or was stopped.`);
    stopId = String(s.id);
  }
  const [s] = await run(`stoppage ${stopId}`, Q_STOP, { id: stopId });
  if (!s) throw new Error(`Stoppage ${stopId} is not in the graph yet.`);
  const eq = String(s.eq);
  const sub = subOf(s.labels as string[]);
  const kind = String(s.kind);
  const start = Number(s.start);
  const ongoing = !!s.ongoing;
  const end = ongoing || s.end == null ? now : Number(s.end);
  const [typ] = await run(`typical ${kind} of a ${sub}`, Q_TYPICAL, { kind, sub });
  const avgS = typ && Number(typ.n) > 0 ? Number(typ.avgS) : null;
  const expectedBack = ongoing ? (avgS != null ? Math.max(now + 60, start + avgS) : null) : end;
  const kindTitle = STOPPAGE[kind as EquipmentEventKind]?.title ?? kind;

  addNode({
    id: stopId,
    kind: 'stoppage',
    sub: kind,
    title: `${kindTitle} of ${eq}`,
    detail: `${simClock(start).slice(7)} → ${ongoing ? 'ongoing' : simClock(end).slice(7)} · ${fmtMin((end - start) / 60)}`,
    depth: 0,
    lostMin: 0,
    root: true,
    from: start,
    to: end,
  });
  addNode({ id: eq, kind: 'equipment', sub, title: eq, detail: `${ongoing ? 'stopped' : 'was stopped'} ${fmtMin((end - start) / 60)}`, state: ongoing ? 'broken' : undefined, depth: 1, lostMin: (end - start) / 60, from: start, to: end });
  edges.push({ from: stopId, to: eq, label: ongoing ? 'stopped now' : 'stopped', minutes: (end - start) / 60, kind: 'stopped' });

  // A QC's own stoppage slows the vessel it works directly.
  const qcs = new Set<string>();
  if (sub === 'QC') qcs.add(eq);

  // Who it held up, and who they held up in turn, each over the stretch of time they were held: the
  // delay-chain path query read the other way (paths.ts).
  const waitingNow: string[] = [];
  const rows = await run(`held up by ${eq} (path query)`, chainCypher('impact', MAX_DEPTH), { id: eq, from: start, to: end });
  for (const e of pruneChains(foldChains(rows), eq, MAX_FANOUT, MAX_NODES)) {
    const osub = subOf(e.labels);
    const kindE: TraceEdge['kind'] = e.open ? 'waiting' : 'waited';
    edges.push({ from: e.from, to: e.to, label: `held up ${fmtMin(e.minutes)}${e.open ? ', still' : ''}`, minutes: e.minutes, kind: kindE, reason: e.reason });
    addNode({ id: e.to, kind: 'equipment', sub: osub, title: e.to, detail: '', depth: 1 + e.depth, lostMin: e.minutes, from: e.first, to: e.last });
    if (osub === 'QC') qcs.add(e.to);
    if (e.open && !waitingNow.includes(e.to)) waitingNow.push(e.to);
  }

  // A truck held up that works for a QC not held up yet: that QC (and its vessel) is next in line.
  for (const n of [...nodes.values()]) {
    if (n.sub !== 'Truck' || n.depth === 0) continue;
    const [q] = await run(`${n.id}: its QC`, Q_TRUCK_QC, { id: n.id });
    if (!q || nodes.has(String(q.id))) continue;
    const qid = String(q.id);
    addNode({ id: qid, kind: 'equipment', sub: 'QC', title: qid, detail: '', depth: n.depth + 1, lostMin: 0, future: true, from: n.from, to: n.to });
    edges.push({ from: n.id, to: qid, label: 'its QC next', minutes: 0, kind: 'future' });
    qcs.add(qid);
  }

  // The vessels those QCs work: held up through them.
  const visits = new Set<string>();
  for (const qid of qcs) {
    const q = nodes.get(qid)!;
    const rows = await run(`${qid}: vessel`, Q_QC_VISIT, { id: qid, from: q.from, to: q.to });
    const seenV = new Set<string>();
    for (const v of rows) {
      const vid = String(v.id);
      if (seenV.has(vid)) continue;
      seenV.add(vid);
      if (v.state === 'gone' && rows.length > 1) continue;
      visits.add(vid);
      addNode({ id: vid, kind: 'visit', sub: 'VesselVisit', title: vid, detail: `${v.vessel} · ${v.state} · cut-off ${simClock(Number(v.cutoff)).slice(7)}`, depth: q.depth + 1, lostMin: q.lostMin, future: q.future, from: q.from, to: q.to });
      edges.push({ from: qid, to: vid, label: q.future ? 'at risk' : `slowed ${fmtMin(q.lostMin)}`, minutes: q.lostMin, kind: q.future ? 'future' : 'waited' });
    }
  }

  // Knock-on across vessels: the boxes the slowed vessels bring for connecting vessels. A connecting vessel
  // is at risk when the boxes it needs are still aboard and the slowed vessel's discharge, at its current
  // rate, ends too close to its cut-off; trucks already waiting for those boxes are the observed part.
  // An at-risk vessel's own connections are followed one hop further.
  const knockOn: ImpactTotals['knockOn'] = [];
  const forecastDone = async (vid: string) => {
    const [f] = await run(`${vid}: discharge forecast`, Q_DISCHARGE_FORECAST, { id: vid });
    if (!f) return null;
    const left = Math.max(0, Number(f.left ?? 0));
    if (!left) return now;
    const rate = Number(f.lastHour) > 0 ? Number(f.lastHour) : PLANNED_DISCHARGE_PER_H;
    const startAt = f.state === 'planned' || f.state === 'anchorage' || f.state === 'approaching' ? Math.max(now, Number(f.planned ?? now)) : now;
    // A vessel still held up by the stoppage starts again once it is back.
    const resume = ongoing && expectedBack != null && f.state === 'berthed' && slowedNow.has(vid) ? Math.max(startAt, expectedBack) : startAt;
    return resume + (left / rate) * 3600;
  };
  const slowedNow = new Set([...visits].filter((v) => !nodes.get(v)?.future));
  let frontier = [...visits].filter((v) => nodes.has(v));
  const seenVisits = new Set(frontier);
  for (let hop = 1; hop <= MAX_HOPS && frontier.length; hop++) {
    const next: string[] = [];
    for (const vid of frontier) {
      const src = nodes.get(vid)!;
      const conns = await run(`${vid}: connecting vessels (transshipment)`, Q_CONNECTIONS, { id: vid });
      if (!conns.length) continue;
      const done = await forecastDone(vid);
      const waits = await run(`${vid}: trucks waiting for its boxes`, Q_CARGO_WAITS, { id: vid, from: start });
      for (const c of conns) {
        const wid = String(c.id);
        const aboard = Number(c.aboard);
        // Further out, only vessels not reached yet; a connection whose boxes are all ashore cannot be held up.
        if (hop > 1 && seenVisits.has(wid)) continue;
        // Trucks of the connecting vessel's QCs that waited for this vessel's boxes.
        let truckMin = 0;
        for (const w of waits) {
          const [b] = await run(`${w.qc}: vessel alongside`, Q_QC_BERTHED, { id: String(w.qc) });
          if (b && String(b.id) === wid) truckMin += Number(w.minutes);
        }
        if (!aboard && !truckMin) continue;
        const risk = (aboard > 0 && done != null && done + TRANSFER_S > Number(c.cutoff)) || truckMin >= 5;
        const nid = seenVisits.has(wid) ? `${wid}:via:${vid}` : wid;
        knockOn.push({ from: vid, visit: wid, vessel: String(c.vessel), hop, boxes: Number(c.boxes), aboard, dischargeDone: done, cutoff: Number(c.cutoff), risk, truckMin });
        const when = c.state === 'planned' ? `due ${simClock(Number(c.planned)).slice(7)}` : String(c.state);
        addNode({
          id: nid,
          kind: 'visit',
          sub: 'VesselVisit',
          title: `${wid} · ${c.boxes} boxes from ${vid}`,
          detail: `${c.vessel} ${when} · ${aboard} still aboard ${vid}${done != null && aboard ? `, discharged by ~${simClock(done).slice(7)}` : ''} · cut-off ${simClock(Number(c.cutoff)).slice(7)}${truckMin ? ` · its trucks waited ${fmtMin(truckMin)} for them since ${simClock(start).slice(7)}` : ''}`,
          depth: src.depth + 1,
          lostMin: truckMin,
          future: !truckMin,
          risk,
          from: start,
          to: Math.max(now, done ?? now),
        });
        edges.push({ from: vid, to: nid, label: truckMin ? `trucks waited ${fmtMin(truckMin)}` : `${aboard} of ${c.boxes} boxes aboard`, minutes: truckMin, kind: truckMin ? 'waited' : 'future' });
        visits.add(wid);
        if (risk && !seenVisits.has(wid)) next.push(wid);
        seenVisits.add(wid);
      }
    }
    frontier = next;
  }

  // Looking ahead while it is still stopped: what it was due to serve.
  if (ongoing) {
    if (sub === 'RTG') {
      for (const v of await run(`${eq}: boxes still to load from its blocks`, Q_BLOCK_LOADS, { id: eq })) {
        const vid = String(v.id);
        const blocks = (v.blocks as string[]).join(', ');
        const when = v.state === 'planned' ? `due ${simClock(Number(v.planned)).slice(7)}` : String(v.state);
        const cid = `${vid}:boxes`;
        // Boxes for a vessel whose cut-off comes before (or soon after) the machine is likely back.
        const risk = Number(v.cutoff) < (expectedBack ?? now) + 2 * 3600;
        addNode({
          id: cid,
          kind: 'visit',
          sub: 'VesselVisit',
          title: `${vid} · ${v.boxes} boxes`,
          detail: `in ${blocks} · ${v.vessel} ${when} · cut-off ${simClock(Number(v.cutoff)).slice(7)}`,
          depth: 2,
          lostMin: 0,
          future: true,
          risk,
          from: now,
          to: expectedBack ?? now,
        });
        edges.push({ from: eq, to: cid, label: `${v.boxes} boxes to load`, minutes: 0, kind: 'future' });
        visits.add(vid);
      }
    } else if (sub === 'QC') {
      for (const v of await run(`${eq}: its vessel's remaining moves`, Q_QC_AHEAD, { id: eq })) {
        const vid = String(v.id);
        addNode({ id: `${vid}:moves`, kind: 'visit', sub: 'VesselVisit', title: vid, detail: `${v.vessel} · ${v.discharge} to discharge, ${v.load} to load · cut-off ${simClock(Number(v.cutoff)).slice(7)}`, depth: 2, lostMin: 0, future: true, from: now, to: expectedBack ?? now });
        edges.push({ from: eq, to: `${vid}:moves`, label: 'its vessel waits', minutes: 0, kind: 'future' });
        visits.add(vid);
      }
    }
  }

  // Fill in what each machine is doing now.
  for (const n of nodes.values()) {
    if (n.kind !== 'equipment' || n.detail) continue;
    const [e] = await run(`${n.id}: now`, `MATCH (e:Equipment {id: $id}) RETURN e.state AS state, e.reason AS reason`, { id: n.id });
    if (e) {
      n.state = String(e.state);
      n.detail = `now ${e.state}: ${e.reason}`;
    }
  }

  const held = [...nodes.values()].filter((n) => n.kind === 'equipment' && n.id !== eq && !n.future);
  // Cost so far. A broken or crewless machine stands with its engine off; the others run while they wait.
  const k0 = kindOf(sub);
  let stopped = k0 && kind !== 'nocrew' ? machineCost(k0, (end - start) / 60, { engineOff: ['breakdown', 'nocrew', 'weather'].includes(kind) }) : ZERO_COST;
  // A QC with no vessel to work loses no moves.
  if (k0 === 'QC' && !visits.size) stopped = { ...stopped, lostMoves: 0, productivity: 0, total: stopped.labour + stopped.energy };
  let heldUp = ZERO_COST;
  for (const n of held) {
    const k = kindOf(n.sub);
    if (k) heldUp = addCost(heldUp, machineCost(k, n.lostMin));
  }
  const knockCost = knockOn.reduce((a, k) => addCost(a, machineCost('Truck', k.truckMin)), ZERO_COST);
  const totals: ImpactTotals = {
    machines: held.length,
    machineMin: held.reduce((a, n) => a + n.lostMin, 0),
    qcs: [...qcs],
    visits: [...visits],
    waitingNow,
    expectedBack,
    ongoing,
    knockOn,
    cost: { total: addCost(stopped, heldUp), stopped, heldUp, knockOn: knockCost },
  };
  const back = ongoing ? (expectedBack != null ? `typically back about ${simClock(expectedBack).slice(7)} (avg ${fmtMin((avgS ?? 0) / 60)} over ${typ?.n} ${kind}s)` : 'no past repairs to estimate from') : `back at ${simClock(end).slice(7)}`;
  return {
    title: `What does ${eq}'s ${kind} affect?`,
    subtitle: `${simClock(start)} → ${ongoing ? 'ongoing' : simClock(end)} · ${back}`,
    nodes: [...nodes.values()],
    edges,
    queries,
    roots: [nodes.get(stopId)!],
    mode: 'impact',
    totals,
  };
}

const esc = (t: unknown) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A short reading of the impact, as list items. */
export function impactSummary(tr: Trace & { totals: ImpactTotals }): string {
  const t = tr.totals;
  const items: string[] = [];
  items.push(`<b>Cost so far: ${esc(costLine(t.cost.total))}</b><br><span class="muted">${esc(tr.roots[0]?.title ?? '')} itself ${esc(costLine(t.cost.stopped))} · machines held up ${esc(costLine(t.cost.heldUp))}</span>`);
  if (t.cost.knockOn.total) items.push(`<b>Knock-on waiting</b> on connecting vessels, all causes (late arrival included): ${esc(costLine(t.cost.knockOn))}`);
  if (t.waitingNow.length) items.push(`<b>Waiting on it now:</b> ${esc(t.waitingNow.join(', '))}`);
  items.push(`<b>Held up so far:</b> ${t.machines} machine${t.machines === 1 ? '' : 's'}, ${fmtMin(t.machineMin)} of waiting in all`);
  const byId = new Map(tr.nodes.map((n) => [n.id, n]));
  const qNow = t.qcs.filter((q) => !byId.get(q)?.future);
  const qNext = t.qcs.filter((q) => byId.get(q)?.future);
  if (qNow.length) items.push(`<b>QCs slowed:</b> ${esc(qNow.map((q) => `${q} (${fmtMin(byId.get(q)!.lostMin)})`).join(', '))}`);
  if (qNext.length) items.push(`<b>QCs next in line</b> (their trucks are held up): ${esc(qNext.join(', '))}`);
  const ahead = tr.nodes.filter((n) => n.future && n.kind === 'visit');
  const slowed = tr.nodes.filter((n) => !n.future && n.kind === 'visit');
  if (slowed.length) items.push(`<b>Vessel visits slowed:</b> ${esc(slowed.map((n) => n.id).join(', '))}`);
  const conn = new Set(t.knockOn.map((k) => k.visit));
  for (const k of t.knockOn) {
    const tail = k.truckMin
      ? `${k.aboard} still aboard; its trucks have spent ${fmtMin(k.truckMin)} in all waiting for ${esc(k.from)}'s boxes since the stoppage began`
      : k.aboard
        ? `${k.aboard} still aboard${k.dischargeDone != null ? `, ${esc(k.from)} done discharging ~${esc(simClock(k.dischargeDone).slice(7))}` : ''}, cut-off ${esc(simClock(k.cutoff).slice(7))}`
        : '';
    items.push(`<b>Knock-on${k.hop > 1 ? ' (next hop)' : ''}:</b> ${esc(k.visit)} (${esc(k.vessel)}) needs ${k.boxes} boxes from ${esc(k.from)}; ${tail}${k.risk ? ' · <b class="risk">at risk</b>' : ''}`);
  }
  for (const n of ahead) {
    if (conn.has(n.id.split(':')[0]) && n.title.includes(' from ')) continue;
    const [vid, boxes] = n.title.split(' · ');
    const d = n.detail.split(' · ');
    items.push(
      boxes
        ? `<b>${esc(boxes)} still to load</b> for ${esc(vid)} (${esc(d[1])}) ${esc(d[0])}, ${esc(d[2])}${n.risk ? ' · <b class="risk">at risk of rolling</b>' : ''}`
        : `<b>Next in line:</b> ${esc(vid)} (${esc(d.join(', '))})`,
    );
  }
  return items.map((i) => `<li>${i}</li>`).join('');
}
