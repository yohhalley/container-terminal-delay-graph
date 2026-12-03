// Impact trace: the reverse of the delay trace. Start from a root cause (a breakdown, refuel or handover,
// or a machine that is stopped) and follow who waited for it, then who waited for those, up to the QCs and
// the vessels they work. Then look ahead: which vessels still need boxes from the blocks it serves, and
// when it is likely to be back, from how long stoppages of that kind have taken so far. Read from relate.

import { errorText, type Envelope, type RelateClient } from './client.ts';
import { simClock } from './export.ts';
import type { Trace, TraceEdge, TraceNode, TraceQuery } from './trace.ts';

const MAX_DEPTH = 4;
const MAX_NODES = 45;
const MAX_FANOUT = 8;
/** How far ahead to look for vessels that need boxes from the stopped machine's blocks. */
const AHEAD_S = 12 * 3600;

const Q_STOP = `MATCH (e:Equipment)-[:HAD]->(s:Stoppage {id: $id})
RETURN e.id AS eq, labels(e) AS labels, s.kind AS kind, s.start AS start, s.end AS end, s.ongoing AS ongoing`;

const Q_LATEST_STOP = `MATCH (e:Equipment {id: $id})-[:HAD]->(s:Stoppage)
WHERE s.start <= $now
RETURN s.id AS id, s.ongoing AS ongoing, s.start AS start
ORDER BY ongoing DESC, start DESC LIMIT 1`;

const Q_TYPICAL = `MATCH (x:Equipment)-[:HAD]->(s:Stoppage {kind: $kind})
WHERE s.end IS NOT NULL AND $sub IN labels(x)
RETURN count(s) AS n, avg(s.durationS) AS avgS, max(s.durationS) AS maxS`;

const Q_HELD = `MATCH (o:Equipment)-[w:WAITED_FOR]->(x:Equipment {id: $id})
WHERE w.end > $from AND w.start < $to
RETURN o.id AS id, labels(o) AS labels, w.reason AS reason, count(*) AS times,
       sum(CASE WHEN w.end < $to THEN w.end ELSE $to END - CASE WHEN w.start > $from THEN w.start ELSE $from END) AS totalS,
       min(w.start) AS first, max(w.end) AS last
ORDER BY totalS DESC LIMIT ${MAX_FANOUT}`;

const Q_HELD_NOW = `MATCH (o:Equipment)-[w:WAITING_FOR]->(x:Equipment {id: $id})
WHERE w.since < $to
RETURN o.id AS id, labels(o) AS labels, w.reason AS reason, w.since AS since`;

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
  const kindTitle = kind === 'breakdown' ? 'Breakdown' : kind === 'refuel' ? 'Refuel' : 'Shift handover';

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

  // Who it held up, and who they held up in turn, each over the stretch of time they were held.
  const seen = new Set<string>([eq]);
  const waitingNow: string[] = [];
  const qcs = new Set<string>();
  const expand = async (id: string, from: number, to: number, depth: number) => {
    const next = new Map<string, { from: number; to: number }>();
    const reach = (o: Record<string, unknown>, min: number, a: number, b: number, kindE: TraceEdge['kind'], reason: string) => {
      const oid = String(o.id);
      const osub = subOf(o.labels as string[]);
      const have = edges.find((e) => e.from === id && e.to === oid);
      if (have) {
        have.minutes += min;
        have.label = `held up ${fmtMin(have.minutes)}${kindE === 'waiting' || have.kind === 'waiting' ? ', still' : ''}`;
        if (kindE === 'waiting') have.kind = 'waiting';
      } else edges.push({ from: id, to: oid, label: `held up ${fmtMin(min)}${kindE === 'waiting' ? ', still' : ''}`, minutes: min, kind: kindE, reason });
      addNode({ id: oid, kind: 'equipment', sub: osub, title: oid, detail: '', depth: depth + 1, lostMin: min, from: a, to: b });
      if (osub === 'QC') qcs.add(oid);
      const n = next.get(oid);
      next.set(oid, n ? { from: Math.min(n.from, a), to: Math.max(n.to, b) } : { from: a, to: b });
    };
    for (const o of await run(`held up by ${id}`, Q_HELD, { id, from, to })) {
      reach(o, Number(o.totalS) / 60, Number(o.first), Number(o.last), 'waited', String(o.reason));
    }
    for (const o of await run(`waiting for ${id} now`, Q_HELD_NOW, { id, to })) {
      const since = Number(o.since);
      const min = Math.max(0, Math.min(to, now) - Math.max(from, since)) / 60;
      if (!waitingNow.includes(String(o.id))) waitingNow.push(String(o.id));
      reach(o, min, since, now, 'waiting', String(o.reason));
    }
    if (depth + 1 >= MAX_DEPTH) return;
    for (const [nid, w] of next) {
      if (seen.has(nid) || nodes.size >= MAX_NODES) continue;
      seen.add(nid);
      await expand(nid, w.from, w.to, depth + 1);
    }
  };
  await expand(eq, start, end, 1);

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
  const totals: ImpactTotals = {
    machines: held.length,
    machineMin: held.reduce((a, n) => a + n.lostMin, 0),
    qcs: [...qcs],
    visits: [...visits],
    waitingNow,
    expectedBack,
    ongoing,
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
  for (const n of ahead) {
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
