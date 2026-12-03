// Delay trace: start from a piece of equipment (over a time window) or an alarm, and follow what it
// waited for, then what that waited for in the same stretch of time, until the chain ends in a stoppage
// (breakdown, refuel, handover), a late vessel, or another cause. Everything is read from relate.

import { errorText, type Envelope, type RelateClient } from './client.ts';
import { simClock } from './export.ts';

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

const MAX_DEPTH = 5;
const MAX_NODES = 40;
const MAX_FANOUT = 5;

const Q_WAITS = `MATCH (e:Equipment {id: $id})-[w:WAITED_FOR]->(x)
WHERE w.end > $from AND w.start < $to
RETURN labels(x)[0] AS label, labels(x) AS labels, x.id AS id, w.reason AS reason, count(*) AS times,
       sum(CASE WHEN w.end < $to THEN w.end ELSE $to END - CASE WHEN w.start > $from THEN w.start ELSE $from END) AS totalS,
       min(w.start) AS first, max(w.end) AS last
ORDER BY totalS DESC LIMIT ${MAX_FANOUT}`;

const Q_WAITING_NOW = `MATCH (e:Equipment {id: $id})-[w:WAITING_FOR]->(x)
RETURN labels(x)[0] AS label, labels(x) AS labels, x.id AS id, w.reason AS reason, w.since AS since`;

const Q_STOPS = `MATCH (e:Equipment {id: $id})-[:HAD]->(s:Stoppage)
WHERE s.start < $to AND coalesce(s.end, $now) > $from
RETURN s.id AS id, s.kind AS kind, s.start AS start, coalesce(s.end, $now) AS end, s.ongoing AS ongoing
ORDER BY s.start`;

const Q_DEMAND = `MATCH (e:Equipment {id: $id})
OPTIONAL MATCH (o:WorkOrder)-[l:LEG]->(e) WHERE l.end > $from AND l.start < $to
WITH e, count(l) AS moves, collect(DISTINCT l.block) AS blocks
OPTIONAL MATCH (q:Equipment)-[w:WAITED_FOR]->(e) WHERE w.end > $from AND w.start < $to
RETURN moves, blocks, count(DISTINCT q) AS queued, coalesce(sum(w.durationS), 0) AS queuedS`;

const Q_EQ = `MATCH (e:Equipment {id: $id})
OPTIONAL MATCH (e)-[:WORKING_ON]->(o:WorkOrder)
RETURN e.kind AS kind, e.state AS state, e.reason AS reason, e.since AS since, e.movesPerHour AS mph, o.id AS order`;

const Q_VISIT = `MATCH (v:VesselVisit {id: $id})
RETURN v.vessel AS vessel, v.state AS state, v.delayH AS delayH, v.overdueH AS overdueH, v.plannedArrival AS planned,
       v.anchorageReason AS anchorage, v.dischargeDone AS dd, v.plannedDischarge AS pd`;

const Q_ALARM = `MATCH (a:Alarm {id: $id})
OPTIONAL MATCH (a)-[c:CHAIN]->(x)
WITH a, c, x ORDER BY c.pos
RETURN a.kind AS kind, a.at AS at, a.summary AS summary, a.target AS target,
       collect({pos: c.pos, id: x.id, label: labels(x)[0], sub: labels(x)[-1], state: c.state, reason: c.reason, since: c.since}) AS chain`;

const fmtMin = (m: number) => (m >= 90 ? `${(m / 60).toFixed(1)} h` : `${Math.max(1, Math.round(m))} min`);

/** What to trace: one machine over [from, to], or an alarm (its recorded chain, then what held up the root). */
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

  // The stretch of time each machine has been expanded over. A machine reached again over a longer
  // stretch (for example: first through a finished wait, then through a wait that is still open) is
  // expanded again over the part not yet looked at, so the chain does not stop at it.
  const covered = new Map<string, { from: number; to: number }>();
  const uncovered = (id: string, from: number, to: number): [number, number][] => {
    const c = covered.get(id);
    if (!c) return to > from ? [[from, to]] : [];
    const parts: [number, number][] = [];
    if (from < c.from) parts.push([from, Math.min(to, c.from)]);
    if (to > c.to) parts.push([Math.max(from, c.to), to]);
    return parts.filter(([a, b]) => b > a);
  };

  // Expand one machine over a window: its stoppages, what it waited for (finished waits), and any wait
  // that is still open and started before the window ends.
  const expand = async (id: string, from: number, to: number, depth: number) => {
    const c = covered.get(id);
    covered.set(id, c ? { from: Math.min(c.from, from), to: Math.max(c.to, to) } : { from, to });
    const stops = await run(`${id}: stoppages`, Q_STOPS, { id, from, to });
    for (const s of stops) {
      const a = Math.max(from, Number(s.start));
      const b = Math.min(to, Number(s.end));
      const min = Math.max(0, b - a) / 60;
      const sid = String(s.id);
      addNode({
        id: sid,
        kind: 'stoppage',
        sub: String(s.kind),
        title: `${s.kind === 'breakdown' ? 'Breakdown' : s.kind === 'refuel' ? 'Refuel' : 'Shift handover'}`,
        detail: `${simClock(Number(s.start)).slice(7)} → ${s.ongoing ? 'ongoing' : simClock(Number(s.end)).slice(7)} · ${fmtMin((Number(s.end) - Number(s.start)) / 60)}`,
        depth: depth + 1,
        lostMin: min,
        from: Number(s.start),
        to: Number(s.end),
      });
      addEdge({ from: id, to: sid, label: '', minutes: min, kind: 'stopped' });
    }
    // Machines to look at next, with the stretch of time they held this one up.
    const next = new Map<string, { from: number; to: number }>();
    const visitNext = (tid: string, a: number, b: number) => {
      const n = next.get(tid);
      next.set(tid, n ? { from: Math.min(n.from, a), to: Math.max(n.to, b) } : { from: a, to: b });
    };
    const target = async (w: Record<string, unknown>, min: number, a: number, b: number) => {
      const tid = String(w.id);
      if (w.label === 'Equipment') {
        const sub = (w.labels as string[]).find((l) => l !== 'Equipment') ?? 'Equipment';
        addNode({ id: tid, kind: 'equipment', sub, title: tid, detail: '', depth: depth + 1, lostMin: min, from: a, to: b });
        visitNext(tid, a, b);
      } else if (w.label === 'VesselVisit') await describeVisit(tid, depth + 1, min, a, b);
      else addNode({ id: tid, kind: 'cause', sub: 'Cause', title: tid, detail: 'no machine to blame', depth: depth + 1, lostMin: min, from: a, to: b });
    };
    const waits = await run(`${id}: waits`, Q_WAITS, { id, from, to });
    for (const w of waits) {
      const min = Number(w.totalS) / 60;
      addEdge({ from: id, to: String(w.id), label: '', minutes: min, times: Number(w.times), kind: 'waited', reason: String(w.reason) });
      await target(w, min, Number(w.first), Number(w.last));
    }
    // A wait that is still open is not a WAITED_FOR yet, only a WAITING_FOR: it counts whenever it
    // started before the end of the window, not only when the window reaches now.
    for (const w of await run(`${id}: waiting now`, Q_WAITING_NOW, { id })) {
      const since = Number(w.since);
      if (since >= to) continue;
      const end = Math.min(to, now);
      const min = Math.max(0, end - Math.max(from, since)) / 60;
      addEdge({ from: id, to: String(w.id), label: '', minutes: min, kind: 'waiting', reason: String(w.reason) });
      await target(w, min, since, now);
    }
    if (depth + 1 >= MAX_DEPTH) return;
    for (const [nid, win] of next) {
      for (const [a, b] of uncovered(nid, win.from, win.to)) if (nodes.size < MAX_NODES) await expand(nid, a, b, depth + 1);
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
      const cid = `${n.id}:busy`;
      addNode({
        id: cid,
        kind: 'cause',
        sub: 'Busy',
        title: `${n.id} was busy`,
        detail: `${d.moves} moves${blocks.length ? ` in ${blocks.join(', ')}` : ''} in ${fmtMin((c.to - from) / 60)} · ${d.queued} queued for it`,
        depth: n.depth + 1,
        lostMin: n.lostMin,
        from,
        to: c.to,
      });
      edges.push({ from: n.id, to: cid, label: 'busy', minutes: n.lostMin, kind: 'stopped', reason: `queued ${fmtMin(qMin)} in total` });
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
  if (target.kind === 'equipment') {
    title = `Why was ${target.id} delayed?`;
    subtitle = `${simClock(target.from)} → ${simClock(target.to)}`;
    addNode({ id: target.id, kind: 'equipment', sub: target.id.startsWith('QC') ? 'QC' : target.id.startsWith('RTG') ? 'RTG' : 'Truck', title: target.id, detail: '', depth: 0, lostMin: 0, from: target.from, to: target.to });
    await expand(target.id, target.from, target.to, 0);
  } else {
    const [a] = await run(`alarm ${target.id}`, Q_ALARM, { id: target.id });
    if (!a) throw new Error(`Alarm ${target.id} is not in the graph yet.`);
    const at = Number(a.at);
    title = `Alarm ${target.id}: ${a.kind === 'order_overdue' ? 'order over the limit' : 'equipment idle'}`;
    subtitle = `${simClock(at)} · ${String(a.summary).split('.')[0]}`;
    addNode({ id: target.id, kind: 'alarm', sub: String(a.kind), title: `Alarm ${target.id}`, detail: String(a.summary).split('.')[0], depth: 0, lostMin: 0, from: at, to: at });
    const chain = (a.chain as { pos: number | null; id: string; label: string; sub: string; state: string; reason: string; since: number }[]).filter((c) => c.pos != null);
    let prev = target.id;
    chain.forEach((c, i) => {
      const min = (at - Number(c.since)) / 60;
      const kind: TraceKind = c.label === 'VesselVisit' ? 'visit' : 'equipment';
      addNode({ id: c.id, kind, sub: c.sub, title: c.id, detail: `${c.state}: ${c.reason}`, state: c.state, depth: i + 1, lostMin: min, from: Number(c.since), to: at });
      edges.push({ from: prev, to: c.id, label: i === 0 ? `raised on` : `waiting ${fmtMin(min)}`, minutes: min, kind: i === 0 ? 'raised' : 'chain', reason: c.reason });
      prev = c.id;
    });
    // What held up the end of the chain at that moment: its stoppages and waits in the half hour before.
    const last = chain[chain.length - 1];
    if (last && last.label === 'Equipment') await expand(last.id, Math.min(Number(last.since), at - 1800), at, chain.length);
    else if (last && last.label === 'VesselVisit') await describeVisit(last.id, chain.length, (at - Number(last.since)) / 60, Number(last.since), at);
  }
  await addBusy();
  // Chain steps keep the state recorded when the alarm fired; the rest show what they are doing now.
  await fillEquipment();

  // How much of the start's delay each node explains: the narrowest wait along the best path to it.
  const startId = target.id;
  const best = new Map<string, number>([[startId, Infinity]]);
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (const e of edges) {
      const b = best.get(e.from);
      if (b === undefined) continue;
      const v = Math.min(b, e.minutes);
      if (v > (best.get(e.to) ?? -1)) {
        best.set(e.to, v);
        changed = true;
      }
    }
    if (!changed) break;
  }
  for (const n of nodes.values()) if (n.id !== startId) n.lostMin = best.get(n.id) ?? 0;

  // Leaves end the chain: rank them by the minutes they explain.
  const hasOut = new Set(edges.map((e) => e.from));
  const leaves = [...nodes.values()].filter((n) => n.depth > 0 && !hasOut.has(n.id));
  leaves.sort((a, b) => b.lostMin - a.lostMin);
  leaves.slice(0, 3).forEach((l, i) => {
    if (i === 0 || l.lostMin >= 1) l.root = true;
  });
  return { title, subtitle, nodes: [...nodes.values()], edges, queries, roots: leaves.filter((l) => l.root) };
}

// ------------------------------------------------------------ drawing

const KIND_COLOR: Record<string, string> = {
  QC: '#29335c',
  Truck: '#3a86ff',
  RTG: '#2a9d8f',
  breakdown: '#f44747',
  refuel: '#8e44ad',
  handover: '#b08968',
  VesselVisit: '#f3a712',
  Cause: '#6b7280',
  Busy: '#f4a261',
  equipment_idle: '#f44747',
  order_overdue: '#f44747',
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
      return `<li><b>${fmtMin(r.lostMin)}</b> ${esc(chain.join(' → '))}${r.kind === 'stoppage' ? ` <span class="muted">(${esc(r.detail.split(' · ').pop())})</span>` : ''}</li>`;
    })
    .join('');
}
