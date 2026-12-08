// Delay trace: start from a piece of equipment (over a time window) or an alarm, and follow what it
// waited for, then what that waited for in the same stretch of time, until the chain ends in a stoppage
// (breakdown, refuel, handover), a late vessel, or another cause. Everything is read from relate: the
// chains themselves come from one path query (paths.ts), then one query finds the stoppages along them.

import { errorText, type Envelope, type RelateClient } from './client.ts';
import { STOPPAGE, simClock } from './export.ts';
import type { EquipmentEventKind } from '../sim/model.ts';
import { chainCypher, foldChains, mergeIntervals, overlapSeconds, pruneChains } from './paths.ts';
import { costLine, kindOf, machineCost } from './cost.ts';

export type TraceKind = 'equipment' | 'alarm' | 'stoppage' | 'visit' | 'cause' | 'order';

export interface TraceNode {
  id: string;
  kind: TraceKind;
  /** QC, Truck, RTG, Breakdown, … */
  sub: string;
  title: string;
  detail: string;
  state?: string;
  depth: number;
  /** Minutes lost that end at this node (for leaves: how much of the delay it explains). */
  lostMin: number;
  root?: boolean;
  /** Impact trace: affected next, not yet. */
  future?: boolean;
  /** Impact trace: boxes may miss the cut-off. */
  risk?: boolean;
  /** Time window used to expand it. */
  from: number;
  to: number;
}

export interface TraceEdge {
  from: string;
  to: string;
  label: string;
  minutes: number;
  kind: 'waited' | 'waiting' | 'stopped' | 'chain' | 'raised' | 'future';
  /** How many waits were merged into this edge. */
  times?: number;
  reason?: string;
}

export interface TraceQuery {
  label: string;
  cypher: string;
  params: Record<string, unknown>;
  rows: number;
  ms: number;
  error: string | null;
}

export interface Trace {
  title: string;
  subtitle: string;
  nodes: TraceNode[];
  edges: TraceEdge[];
  queries: TraceQuery[];
  roots: TraceNode[];
  /** 'impact': read from the root cause forward (see impact.ts). */
  mode?: 'cause' | 'impact';
}

const MAX_NODES = 40;
const MAX_FANOUT = 5;

// The stoppages of every machine in the chains, each over the stretch of time it held the chain up.
const Q_STOPS = `UNWIND $spans AS sp
MATCH (e:Equipment {id: sp.id})-[:HAD]->(s:Stoppage)
WHERE s.start < sp.to AND coalesce(s.end, $now) > sp.from
RETURN sp.id AS eq, sp.from AS from, sp.to AS to, sp.depth AS depth,
       s.id AS id, s.kind AS kind, s.start AS start, coalesce(s.end, $now) AS end, s.ongoing AS ongoing
ORDER BY s.start`;

const Q_DEMAND = `MATCH (e:Equipment {id: $id})
OPTIONAL MATCH (o:WorkOrder)-[l:LEG]->(e) WHERE l.end > $from AND l.start < $to
WITH e, count(l) AS moves, collect(DISTINCT l.block) AS blocks
OPTIONAL MATCH (q:Equipment)-[w:WAITED_FOR]->(e) WHERE w.end > $from AND w.start < $to
RETURN moves, blocks, count(DISTINCT q) AS queued, coalesce(sum(w.durationS), 0) AS queuedS`;

// How the machines before it in the chain waited for it: queueing while it was there and working, or while
// it was away (an RTG in another block). Seconds of each, clipped to the window; open waits run to $now.
const Q_PRESENCE = `MATCH (q:Equipment)-[w:WAITED_FOR|WAITING_FOR]->(e:Equipment {id: $id})
WHERE q.id IN $ups AND coalesce(w.end, $now) > $from AND coalesce(w.start, w.since) < $to
WITH coalesce(w.presence, 'queue') AS presence,
     CASE WHEN coalesce(w.end, $now) < $to THEN coalesce(w.end, $now) ELSE $to END AS b,
     CASE WHEN coalesce(w.start, w.since) > $from THEN coalesce(w.start, w.since) ELSE $from END AS a
RETURN presence, sum(b - a) AS s`;

// An RTG in the chain working blocks whose own RTG had no gang at the time: had that gang been there, the
// waits at those blocks would not have been for this RTG at all. The blocks come from the waits for it and
// the moves it made in the window.
const Q_COVERING = `MATCH (g:RTG {id: $id})
OPTIONAL MATCH ()-[w:WAITED_FOR]->(g) WHERE w.end > $from AND w.start < $to
WITH g, collect(DISTINCT w.block) AS wb
OPTIONAL MATCH ()-[l:LEG]->(g) WHERE l.end > $from AND l.start < $to
WITH g, wb, collect(DISTINCT l.block) AS lb
WITH g, wb + lb AS bl
MATCH (h:RTG)-[:ASSIGNED_TO]->(b:YardBlock) WHERE b.id IN bl AND h <> g
MATCH (h)-[:HAD]->(s:NoCrew) WHERE s.start < $to AND coalesce(s.end, $now) > $from
RETURN h.id AS home, collect(DISTINCT b.id) AS blocks, s.id AS id, s.cause AS cause, s.start AS start, coalesce(s.end, $now) AS end, s.ongoing AS ongoing`;

const Q_EQ = `MATCH (e:Equipment {id: $id})
OPTIONAL MATCH (e)-[:WORKING_ON]->(o:WorkOrder)
RETURN e.kind AS kind, e.state AS state, e.reason AS reason, e.since AS since, e.movesPerHour AS mph, o.id AS order`;

const Q_VISIT = `MATCH (v:VesselVisit {id: $id})
RETURN v.vessel AS vessel, v.state AS state, v.delayH AS delayH, v.overdueH AS overdueH, v.plannedArrival AS planned,
       v.anchorageReason AS anchorage, v.dischargeDone AS dd, v.plannedDischarge AS pd`;

const Q_ALARM = `MATCH (a:Alarm {id: $id})
OPTIONAL MATCH (a)-[:RAISED_ON]->(t)
RETURN a.kind AS kind, a.at AS at, a.summary AS summary, a.severity AS severity, a.until AS until, t.id AS on, labels(t) AS labels, t.kind AS eqKind`;

// Cross-vessel: the QCs discharging a vessel whose boxes others waited for, over that stretch of time.
const Q_VISIT_DISCHARGE = `MATCH (v:VesselVisit {id: $id})<-[:FOR_VISIT]-(o:WorkOrder)-[l:LEG {step: 'qc_discharge'}]->(q:QC)
WHERE l.end > $from AND l.start < $to
RETURN q.id AS id, count(l) AS moves, v.delayH AS delayH ORDER BY moves DESC LIMIT 3`;

// The QCs of the vessel's berth, and any other QC that worked it in the hour before the alarm, slowest
// first: a vessel falls behind through its slowest cranes (one that broke down has made no moves since).
const Q_VISIT_QCS = `MATCH (v:VesselVisit {id: $id})
OPTIONAL MATCH (v)-[:AT_BERTH]->(b)<-[:AT_BERTH]-(bq)
OPTIONAL MATCH (v)<-[:FOR_VISIT]-(o)-[l:LEG]->(lq:QC) WHERE l.end > $at - 3600 AND l.start < $at
WITH collect(DISTINCT bq) AS berthQcs, collect(lq) AS legQcs
UNWIND berthQcs + legQcs AS q
WITH q, legQcs WHERE q IS NOT NULL
WITH DISTINCT q, size([x IN legQcs WHERE x = q]) AS moves
RETURN q.id AS id, moves ORDER BY moves, id LIMIT 4`;

// The machines that worked on, or waited on, a work order.
const Q_ORDER_EQ = `MATCH (o:WorkOrder {id: $id})
OPTIONAL MATCH (o)<-[:LEG|WORKING_ON|WAITED_ON|WAITING_ON]-(e:Equipment)
RETURN coalesce(o.started, o.created) AS from, collect(DISTINCT {id: e.id, kind: e.kind}) AS eqs`;

const Q_SHIFT = `MATCH (s:Shift {id: $id})
RETURN s.gangsOrdered AS go, s.gangsPresent AS gp, s.driversOrdered AS dro, s.driversPresent AS drp`;

// The RTGs with a gang in a shift, fewest moves in the hour before the alarm first.
const Q_SHIFT_RTGS = `MATCH (:Shift {id: $id})-[:CREWED]->(g:RTG)
OPTIONAL MATCH (o:WorkOrder)-[l:LEG]->(g) WHERE l.end > $at - 3600 AND l.end <= $at
RETURN g.id AS id, count(l) AS moves ORDER BY moves, id LIMIT 4`;

export const ALARM_TITLE: Record<string, string> = {
  vessel_at_risk: 'vessel at risk',
  qc_starved: 'QC starved',
  equipment_idle: 'QC idle',
  yard_hotspot: 'yard hotspot',
  yard_productivity: 'yard productivity drop',
  order_overdue: 'slow order',
};

const fmtMin = (m: number) => (m >= 90 ? `${(m / 60).toFixed(1)} h` : `${Math.max(1, Math.round(m))} min`);

/** What to trace: one machine over [from, to], or an alarm (from what it was raised on, over the half hour before). */
export type TraceTarget = { kind: 'equipment'; id: string; from: number; to: number } | { kind: 'alarm'; id: string };

export async function buildTrace(relate: RelateClient, target: TraceTarget, now: number): Promise<Trace> {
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

  const addNode = (n: TraceNode): TraceNode => {
    const have = nodes.get(n.id);
    if (have) {
      have.lostMin = Math.max(have.lostMin, n.lostMin);
      return have;
    }
    nodes.set(n.id, n);
    return n;
  };

  const describeVisit = async (id: string, depth: number, lost: number, from: number, to: number) => {
    const [v] = await run(`vessel ${id}`, Q_VISIT, { id });
    let detail = 'vessel visit';
    if (v) {
      const late = v.delayH != null ? (Number(v.delayH) > 1 ? `arrived ${v.delayH} h late` : 'arrived on time') : Number(v.overdueH) > 0 ? `not arrived, ${v.overdueH} h late so far` : 'not due yet';
      const anch = v.state === 'anchorage' && v.anchorage ? ` · at anchorage: ${v.anchorage}` : '';
      detail = `${v.vessel} · ${late}${anch} · discharged ${v.dd}/${v.pd}`;
    }
    addNode({ id, kind: 'visit', sub: 'VesselVisit', title: id, detail, depth, lostMin: lost, from, to });
  };

  // Edges between the same two nodes are merged, so a machine expanded twice (over two stretches of time)
  // shows one arrow with the minutes added up.
  const edgeLabel = (e: TraceEdge) =>
    e.kind === 'waited' ? `waited ${fmtMin(e.minutes)}${(e.times ?? 1) > 1 ? ` (${e.times}×)` : ''}` : e.kind === 'waiting' ? `waiting now ${fmtMin(e.minutes)}` : e.kind === 'stopped' ? `stopped ${fmtMin(e.minutes)}` : e.label;
  const addEdge = (e: TraceEdge) => {
    const have = edges.find((x) => x.from === e.from && x.to === e.to && x.kind === e.kind);
    if (have) {
      have.minutes += e.minutes;
      have.times = (have.times ?? 1) + (e.times ?? 1);
      have.label = edgeLabel(have);
      return;
    }
    e.label = edgeLabel(e);
    edges.push(e);
  };

  // The stretches of time each machine held the chain up: a set of intervals, not one window from the first
  // to the last, so a stoppage that fell between two waits is not blamed for either of them.
  const covered = new Map<string, { from: number; to: number; ivs: [number, number][] }>();
  const cover = (id: string, ivs: [number, number][]) => {
    const all = mergeIntervals([...(covered.get(id)?.ivs ?? []), ...ivs]);
    if (all.length) covered.set(id, { from: all[0][0], to: all[all.length - 1][1], ivs: all });
  };

  // Every delay chain out of one machine over its stretches of time, one path query per stretch, then the
  // stoppages of every machine on those chains in one more.
  const expand = async (id: string, from: number, to: number, depth: number, ivs: [number, number][] = [[from, to]]) => {
    cover(id, ivs);
    const rows: Record<string, unknown>[] = [];
    for (const [a, b] of mergeIntervals(ivs)) rows.push(...(await run(`${id}: delay chains (path query)`, chainCypher('cause'), { id, from: a, to: b })));
    const chains = pruneChains(foldChains(rows), id, MAX_FANOUT, Math.max(1, MAX_NODES - nodes.size));
    for (const e of chains) {
      addEdge({ from: e.from, to: e.to, label: '', minutes: e.minutes, times: e.times, kind: e.open ? 'waiting' : 'waited', reason: e.reason });
      const d = depth + e.depth;
      if (e.labels.includes('Equipment')) {
        const sub = e.labels.find((l) => l !== 'Equipment') ?? 'Equipment';
        addNode({ id: e.to, kind: 'equipment', sub, title: e.to, detail: '', depth: d, lostMin: e.minutes, from: e.first, to: e.last });
        cover(e.to, e.ivs);
      } else if (e.labels.includes('VesselVisit')) {
        const fresh = !nodes.has(e.to);
        if (fresh) await describeVisit(e.to, d, e.minutes, e.first, e.last);
        // Waiting for boxes on a vessel being discharged right then: follow on to its QCs and why they were
        // slow (a breakdown there knocks on to this vessel). A vessel not yet alongside stays a leaf.
        if (fresh && nodes.size < MAX_NODES - 4) {
          const qcsOf = await run(`${e.to}: QCs discharging it (cross-vessel)`, Q_VISIT_DISCHARGE, { id: e.to, from: e.first, to: e.last });
          if (qcsOf.length && Number(qcsOf[0].delayH ?? 0) > 1) {
            const lid = `${e.to}:late`;
            addNode({ id: lid, kind: 'cause', sub: 'Cause', title: `${e.to} arrived late`, detail: `${qcsOf[0].delayH} h behind schedule`, depth: d + 1, lostMin: e.minutes, from: e.first, to: e.last });
            addEdge({ from: e.to, to: lid, label: 'arrived late', minutes: e.minutes, kind: 'chain' });
          }
          for (const q of qcsOf) {
            const qid = String(q.id);
            addNode({ id: qid, kind: 'equipment', sub: 'QC', title: qid, detail: '', depth: d + 1, lostMin: e.minutes, from: e.first, to: e.last });
            addEdge({ from: e.to, to: qid, label: `discharged by (${q.moves} moves)`, minutes: e.minutes, kind: 'chain' });
            if (!covered.has(qid)) await expand(qid, e.first, e.last, d + 1, e.ivs);
          }
        }
      } else addNode({ id: e.to, kind: 'cause', sub: 'Cause', title: e.to, detail: 'no machine to blame', depth: d, lostMin: e.minutes, from: e.first, to: e.last });
    }
    const spans = [...covered].map(([sid, w]) => ({ id: sid, from: w.from, to: w.to, depth: nodes.get(sid)?.depth ?? depth }));
    for (const s of await run('stoppages along the chains', Q_STOPS, { spans })) {
      // Only the part of the stoppage inside the stretches the machine held the chain up counts; one that
      // fell entirely in a gap between them explains nothing here.
      const min = overlapSeconds(covered.get(String(s.eq))?.ivs ?? [], Number(s.start), Number(s.end)) / 60;
      const sid = String(s.id);
      if (nodes.has(sid) || min <= 0) continue;
      addNode({
        id: sid,
        kind: 'stoppage',
        sub: String(s.kind),
        title: STOPPAGE[s.kind as EquipmentEventKind]?.title ?? String(s.kind),
        detail: `${simClock(Number(s.start)).slice(7)} → ${s.ongoing ? 'ongoing' : simClock(Number(s.end)).slice(7)} · ${fmtMin((Number(s.end) - Number(s.start)) / 60)}`,
        depth: Number(s.depth) + 1,
        lostMin: min,
        from: Number(s.start),
        to: Number(s.end),
      });
      addEdge({ from: String(s.eq), to: sid, label: '', minutes: min, kind: 'stopped' });
    }
  };

  // A machine in the chain that neither waited nor stopped while it held others up was busy. Say how
  // busy, and how many others queued for it at the same time. Done last, once every stretch of time
  // has been looked at, so a machine that turns out to be waiting is never called busy.
  const addBusy = async () => {
    const hasOut = new Set(edges.map((e) => e.from));
    for (const n of [...nodes.values()]) {
      if (n.kind !== 'equipment' || n.depth === 0 || hasOut.has(n.id)) continue;
      const c = covered.get(n.id);
      if (!c) continue;
      const from = Math.min(c.from, c.to - 900);
      const [d] = await run(`${n.id}: demand`, Q_DEMAND, { id: n.id, from, to: c.to });
      if (!d) continue;
      const blocks = (d.blocks as (string | null)[]).filter(Boolean);
      const qMin = Number(d.queuedS) / 60;
      // Split by where it was while the chain waited for it: there and serving others (a queue), or away.
      const ups = edges.filter((e) => e.to === n.id).map((e) => e.from);
      const pres = await run(`${n.id}: queue or away`, Q_PRESENCE, { id: n.id, ups, from, to: c.to, now: c.to });
      const secs = (p: string) => Number(pres.find((r) => r.presence === p)?.s ?? 0);
      const total = secs('queue') + secs('absent');
      const awayShare = total > 0 ? secs('absent') / total : 0;
      const parts: { share: number; away: boolean }[] = awayShare >= 0.95 ? [{ share: 1, away: true }] : awayShare <= 0.05 ? [{ share: 1, away: false }] : [{ share: 1 - awayShare, away: false }, { share: awayShare, away: true }];
      const elsewhere = blocks.length ? ` in ${blocks.join(', ')}` : '';
      for (const p of parts) {
        const cid = `${n.id}:${p.away ? 'away' : 'busy'}`;
        const min = n.lostMin * p.share;
        addNode({
          id: cid,
          kind: 'cause',
          sub: p.away ? 'Away' : 'Busy',
          title: p.away ? `${n.id} was away` : `${n.id} was busy here`,
          detail: p.away
            ? `working other blocks while trucks waited · ${d.moves} moves${elsewhere} in ${fmtMin((c.to - from) / 60)}`
            : `serving other trucks · ${d.moves} moves${elsewhere} in ${fmtMin((c.to - from) / 60)} · ${d.queued} queued for it`,
          depth: n.depth + 1,
          lostMin: min,
          from,
          to: c.to,
        });
        edges.push({ from: n.id, to: cid, label: p.away ? 'away' : 'queue', minutes: min, kind: 'stopped', reason: p.away ? 'not at the block: trucks waited for it to come' : `queued ${fmtMin(qMin)} in total` });
      }
    }
  };

  const addCovering = async () => {
    for (const n of [...nodes.values()]) {
      if (n.kind !== 'equipment' || n.sub !== 'RTG') continue;
      const c = covered.get(n.id);
      if (!c) continue;
      for (const h of await run(`${n.id}: covering for an RTG without a gang`, Q_COVERING, { id: n.id, from: c.from, to: c.to })) {
        const sid = String(h.id);
        // It explains only the time it overlapped the RTG's waits, and never more than the RTG carries.
        const min = Math.min(n.lostMin, overlapSeconds(c.ivs, Number(h.start), Number(h.end)) / 60);
        if (nodes.has(sid) || min <= 0) continue;
        addNode({
          id: sid,
          kind: 'stoppage',
          sub: 'nocrew',
          title: `No crew on ${h.home}`,
          detail: `${h.cause} · ${n.id} covered ${(h.blocks as string[]).join(', ')} · ${simClock(Number(h.start)).slice(7)} → ${h.ongoing ? 'ongoing' : simClock(Number(h.end)).slice(7)}`,
          depth: n.depth + 1,
          lostMin: min,
          from: Number(h.start),
          to: Number(h.end),
        });
        edges.push({ from: n.id, to: sid, label: `covering for ${h.home}`, minutes: min, kind: 'stopped' });
      }
    }
  };

  const fillEquipment = async () => {
    for (const n of nodes.values()) {
      if (n.kind !== 'equipment' || n.detail) continue;
      const [e] = await run(`${n.id}: now`, Q_EQ, { id: n.id });
      if (!e) continue;
      n.state = String(e.state);
      n.detail = `now ${e.state}: ${e.reason}${e.order ? ` · ${e.order}` : ''} · ${Math.round(Number(e.mph))} moves/h`;
    }
  };

  let title = '';
  let subtitle = '';
  // The end of the stretch looked at: the alarm's time, or the end of the window asked about.
  let endAt = target.kind === 'equipment' ? target.to : now;
  if (target.kind === 'equipment') {
    title = `Why was ${target.id} delayed?`;
    subtitle = `${simClock(target.from)} → ${simClock(target.to)}`;
    addNode({ id: target.id, kind: 'equipment', sub: target.id.startsWith('QC') ? 'QC' : target.id.startsWith('RTG') ? 'RTG' : 'Truck', title: target.id, detail: '', depth: 0, lostMin: 0, from: target.from, to: target.to });
    await expand(target.id, target.from, target.to, 0);
  } else {
    const [a] = await run(`alarm ${target.id}`, Q_ALARM, { id: target.id });
    if (!a) throw new Error(`Alarm ${target.id} is not in the graph yet.`);
    const at = Number(a.at);
    endAt = at;
    title = `Alarm ${target.id}: ${ALARM_TITLE[String(a.kind)] ?? a.kind}`;
    const text = String(a.summary).replace(/\.$/, '');
    const until = a.until === null || a.until === undefined ? 'still active' : `cleared ${simClock(Number(a.until)).slice(-5)}`;
    subtitle = `${a.severity ?? 'alarm'} · ${simClock(at)}, ${until} · ${text}`;
    addNode({ id: target.id, kind: 'alarm', sub: String(a.kind), title: `Alarm ${target.id}`, detail: text, depth: 0, lostMin: 0, from: at, to: at });
    // Start from what the alarm was raised on and let the graph find the rest: the machine itself, the
    // QCs working the vessel, or the machines that worked on the order. The half hour before the alarm.
    const labels = (a.labels as string[] | null) ?? [];
    const from = at - 1800;
    const eqNode = (id: string, sub: string, depth: number) =>
      addNode({ id, kind: 'equipment', sub: sub === 'TRUCK' ? 'Truck' : sub, title: id, detail: '', depth, lostMin: 0, from, to: at });
    if (labels.includes('Equipment')) {
      eqNode(String(a.on), String(a.eqKind), 1);
      edges.push({ from: target.id, to: String(a.on), label: 'raised on', minutes: 0, kind: 'raised' });
      await expand(String(a.on), from, at, 1);
    } else if (labels.includes('VesselVisit')) {
      const vid = String(a.on);
      await describeVisit(vid, 1, 0, from, at);
      edges.push({ from: target.id, to: vid, label: 'raised on', minutes: 0, kind: 'raised' });
      for (const q of await run(`${vid}: QCs working it`, Q_VISIT_QCS, { id: vid, at })) {
        eqNode(String(q.id), 'QC', 2);
        edges.push({ from: vid, to: String(q.id), label: `worked by (${q.moves} moves)`, minutes: 0, kind: 'raised' });
        await expand(String(q.id), from, at, 2);
      }
    } else if (labels.includes('Shift')) {
      // Raised on the shift: its roster, then the least productive RTGs with a gang over the hour before.
      const sid = String(a.on);
      const [sh] = await run(`${sid}: roster`, Q_SHIFT, { id: sid });
      addNode({ id: sid, kind: 'cause', sub: 'Shift', title: `Shift ${sid}`, detail: sh ? `${sh.gp}/${sh.go} RTG gangs, ${sh.drp}/${sh.dro} drivers` : 'shift', depth: 1, lostMin: 0, from: at - 3600, to: at });
      edges.push({ from: target.id, to: sid, label: 'raised on', minutes: 0, kind: 'raised' });
      for (const g of await run(`${sid}: RTGs with a gang, by moves`, Q_SHIFT_RTGS, { id: sid, at })) {
        addNode({ id: String(g.id), kind: 'equipment', sub: 'RTG', title: String(g.id), detail: '', depth: 2, lostMin: 0, from: at - 3600, to: at });
        edges.push({ from: sid, to: String(g.id), label: `${g.moves} moves in the hour`, minutes: 0, kind: 'raised' });
        await expand(String(g.id), at - 3600, at, 2);
      }
    } else if (labels.includes('WorkOrder')) {
      const oid = String(a.on);
      const [o] = await run(`${oid}: machines on it`, Q_ORDER_EQ, { id: oid });
      const ofrom = Math.min(from, Number(o?.from ?? from));
      addNode({ id: oid, kind: 'order', sub: 'WorkOrder', title: oid, detail: 'work order', depth: 1, lostMin: 0, from: ofrom, to: at });
      edges.push({ from: target.id, to: oid, label: 'raised on', minutes: 0, kind: 'raised' });
      for (const e of ((o?.eqs as { id: string | null; kind: string }[]) ?? []).filter((x) => x.id)) {
        eqNode(e.id!, e.kind, 2);
        edges.push({ from: oid, to: e.id!, label: 'worked on it', minutes: 0, kind: 'raised' });
        await expand(e.id!, ofrom, at, 2);
      }
    }
  }
  await addBusy();
  await addCovering();
  await fillEquipment();

  // How much of the start's delay each node explains: the narrowest wait along the best path to it.
  const startId = target.id;
  const best = new Map<string, number>([[startId, Infinity]]);
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (const e of edges) {
      const b = best.get(e.from);
      if (b === undefined) continue;
      const v = Math.min(b, e.kind === 'raised' ? Infinity : e.minutes);
      if (v > (best.get(e.to) ?? -1)) {
        best.set(e.to, v);
        changed = true;
      }
    }
    if (!changed) break;
  }
  for (const n of nodes.values()) if (n.id !== startId) n.lostMin = Math.min(best.get(n.id) ?? 0, 1e6) === 1e6 ? 0 : (best.get(n.id) ?? 0);

  // Leaves end the chain: rank them by the minutes they explain.
  const hasOut = new Set(edges.map((e) => e.from));
  const leaves = [...nodes.values()].filter((n) => n.depth > 0 && !hasOut.has(n.id));
  // A stoppage still going on at the end of the stretch is what holds the chain up right then: it ranks
  // first, then the rest by the minutes they explain.
  // A late vessel holds it up for as long as its boxes are missing, so it counts as still going on.
  const live = (n: TraceNode) => ((n.kind === 'stoppage' && n.to >= endAt) || n.id.endsWith(':late') ? 1 : 0);
  leaves.sort((a, b) => live(b) - live(a) || b.lostMin - a.lostMin);
  leaves.slice(0, 3).forEach((l, i) => {
    if (i === 0 || l.lostMin >= 1) l.root = true;
  });
  return { title, subtitle, nodes: [...nodes.values()], edges, queries, roots: leaves.filter((l) => l.root) };
}

/**
 * The root ids of a trace in the order the app shows them (live stoppages first, then by minutes), with a late
 * vessel's cause node named after the vessel. The scorer uses this, so top-1 is the first cause a user sees.
 */
export const rootIds = (tr: { roots: { id: string }[] }) => tr.roots.map((r) => r.id.replace(/:late$/, ''));

// ------------------------------------------------------------ drawing

const KIND_COLOR: Record<string, string> = {
  QC: '#29335c',
  Truck: '#3a86ff',
  RTG: '#2a9d8f',
  breakdown: '#f44747',
  refuel: '#8e44ad',
  handover: '#b08968',
  weather: '#4a5568',
  restow: '#f3a712',
  twistlock: '#e76f51',
  nocrew: '#7c3aed',
  VesselVisit: '#f3a712',
  Cause: '#6b7280',
  Busy: '#f4a261',
  Away: '#e76f51',
  equipment_idle: '#f44747',
  order_overdue: '#f44747',
  vessel_at_risk: '#f44747',
  qc_starved: '#f44747',
  yard_hotspot: '#f44747',
  yard_productivity: '#f44747',
  Shift: '#6b7280',
};

const esc = (t: unknown) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Layered left-to-right drawing: the start on the left, causes to the right. */
export function traceSvg(trace: Trace, width: number): string {
  const W = 210;
  const H = 54;
  const GX = 100;
  const GY = 14;
  const cols = new Map<number, TraceNode[]>();
  for (const n of trace.nodes) {
    const list = cols.get(n.depth) ?? [];
    list.push(n);
    cols.set(n.depth, list);
  }
  const maxRows = Math.max(1, ...[...cols.values()].map((c) => c.length));
  const height = maxRows * (H + GY) + 30;
  const depthN = Math.max(...cols.keys()) + 1;
  const needW = depthN * (W + GX) - GX + 20;
  const svgW = Math.max(width, needW);
  // Shrink a wide trace to fit, down to 75 %; beyond that, scroll.
  const scale = needW > width ? Math.max(0.75, width / needW) : 1;
  const pos = new Map<string, { x: number; y: number }>();
  for (const [d, list] of cols) {
    list.sort((a, b) => b.lostMin - a.lostMin);
    const top = 14 + (height - 14 - list.length * (H + GY)) / 2;
    list.forEach((n, i) => pos.set(n.id, { x: 10 + d * (W + GX), y: top + i * (H + GY) }));
  }
  const maxMin = Math.max(1, ...trace.edges.map((e) => e.minutes));
  const parts: string[] = [];
  parts.push(`<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="9" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#9aa5b1"/></marker>
    <marker id="arr-r" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="10" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#f44747"/></marker></defs>`);
  const rootIds = new Set(trace.roots.map((r) => r.id));
  for (const e of trace.edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const x1 = a.x + W;
    const y1 = a.y + H / 2;
    const x2 = b.x;
    const y2 = b.y + H / 2;
    const hot = trace.mode === 'impact' ? rootIds.has(e.from) || e.kind === 'waiting' : rootIds.has(e.to);
    const sw = 1 + (e.minutes / maxMin) * 5;
    const col = hot ? '#f44747' : e.kind === 'stopped' ? '#c08497' : '#9aa5b1';
    const dash = e.kind === 'waiting' ? ' stroke-dasharray="5 3"' : e.kind === 'future' ? ' stroke-dasharray="2 4"' : '';
    if (x2 > x1) {
      const mx = (x1 + x2) / 2;
      parts.push(`<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}" fill="none" stroke="${col}" stroke-width="${sw.toFixed(1)}"${dash} marker-end="url(#${hot ? 'arr-r' : 'arr'})" opacity="0.85"><title>${esc(e.from)} → ${esc(e.to)}: ${esc(e.label)}${e.reason ? ` · ${esc(e.reason)}` : ''}</title></path>`);
      // Label next to the arrow head, where edges fanning out of one box are already apart.
      parts.push(`<text x="${x2 - 8}" y="${y2 - 6}" class="tr-edge${hot ? ' hot' : ''}" text-anchor="end">${esc(e.label)}</text>`);
    } else {
      // Back to an earlier column (a loop): draw an arc above.
      const yTop = Math.min(a.y, b.y) - 8;
      parts.push(`<path d="M${a.x + W / 2},${a.y} C${a.x + W / 2},${yTop - 30} ${b.x + W / 2},${yTop - 30} ${b.x + W / 2},${b.y}" fill="none" stroke="${col}" stroke-width="${sw.toFixed(1)}"${dash} marker-end="url(#arr)" opacity="0.7"><title>${esc(e.from)} → ${esc(e.to)}: ${esc(e.label)}</title></path>`);
    }
  }
  for (const n of trace.nodes) {
    const p = pos.get(n.id)!;
    const col = KIND_COLOR[n.sub] ?? '#6b7280';
    const root = n.root;
    const clickable = n.kind === 'equipment' ? ` data-eq="${esc(n.id)}" data-from="${n.from}" data-to="${n.to}"` : n.kind === 'visit' ? ` data-visit="${esc(n.id.split(':')[0])}"` : n.kind === 'stoppage' && trace.mode !== 'impact' ? ` data-stop="${esc(n.id)}"` : '';
    parts.push(`<g class="tr-node${clickable ? ' click' : ''}${root ? ' root' : ''}" transform="translate(${p.x},${p.y})"${clickable}>
      <rect width="${W}" height="${H}" rx="0" fill="${n.future ? '#faf6f4' : '#fff'}" stroke="${root ? '#f44747' : n.future ? '#a38787' : '#d5d9d0'}" stroke-width="${root ? 2.5 : 1}"${n.future ? ' stroke-dasharray="4 3"' : ''}/>
      <rect width="5" height="${H}" fill="${col}"/>
      <text x="14" y="17" class="tr-title">${esc(n.title)} <tspan class="tr-sub">${esc(n.kind === 'equipment' || n.kind === 'stoppage' ? n.sub : n.kind === 'visit' ? 'vessel visit' : n.kind === 'cause' ? 'cause' : '')}</tspan></text>
      ${root ? `<text x="${W}" y="-5" text-anchor="end" class="tr-root">ROOT CAUSE</text>` : ''}
      <text x="14" y="33" class="tr-detail">${esc(n.detail.length > 36 ? n.detail.slice(0, 35) + '…' : n.detail)}</text>
      ${n.depth > 0 && n.lostMin >= 0.5 ? `<text x="14" y="47" class="tr-lost">${trace.mode === 'impact' ? (n.kind === 'visit' ? 'slowed' : n.depth === 1 ? 'down' : 'held up') : 'explains'} ${fmtMin(n.lostMin)}</text>` : n.future ? `<text x="14" y="47" class="tr-lost" style="fill:${n.risk ? '#f44747' : '#8c6f6f'}">${n.risk ? 'at risk of rolling' : 'next in line'}</text>` : ''}
      <title>${esc(n.title)}: ${esc(n.detail)}</title>
    </g>`);
  }
  const outW = Math.round((scale < 1 ? needW : svgW) * scale);
  const outH = Math.round(height * scale);
  return `<svg class="trace-svg" width="${outW}" height="${outH}" viewBox="0 0 ${scale < 1 ? needW : svgW} ${height}" role="img" aria-label="${esc(trace.title)}">${parts.join('')}</svg>`;
}

/** One-paragraph reading of the trace, for people who do not want to read the graph. */
export function traceSummary(trace: Trace): string {
  if (!trace.roots.length) return 'No waits of 30 s or more and no stoppages in this window: nothing held it up.';
  const parent = new Map<string, string>();
  for (const e of trace.edges) if (!parent.has(e.to)) parent.set(e.to, e.from);
  const pathTo = (id: string) => {
    const p = [id];
    let cur = id;
    for (let i = 0; i < 10 && parent.has(cur); i++) {
      cur = parent.get(cur)!;
      p.unshift(cur);
    }
    return p;
  };
  const byId = new Map(trace.nodes.map((n) => [n.id, n]));
  return trace.roots
    .map((r) => {
      const chain = pathTo(r.id)
        .map((id) => byId.get(id)!)
        .map((n) => (n.kind === 'stoppage' ? n.title.toLowerCase() : n.kind === 'visit' ? `${n.id} (${n.detail.split(' · ')[1] ?? ''})` : n.kind === 'cause' ? `“${n.title}”` : n.id));
      // What those minutes cost on the first machine of the chain (the one asked about, or the alarm's).
      const first = pathTo(r.id).map((id) => byId.get(id)!).find((n) => n.kind === 'equipment');
      const k = first ? kindOf(first.sub) : null;
      const cost = k ? ` <span class="cost">≈ ${esc(costLine(machineCost(k, r.lostMin)))} on ${esc(first!.id)}</span>` : '';
      return `<li><b>${fmtMin(r.lostMin)}</b> ${esc(chain.join(' → '))}${r.kind === 'stoppage' ? ` <span class="muted">(${esc(r.detail.split(' · ').pop())})</span>` : ''}${cost}</li>`;
    })
    .join('');
}
