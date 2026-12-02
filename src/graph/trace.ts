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
  /** Time window used to expand it. */
  from: number;
  to: number;
}

export interface TraceEdge {
  from: string;
  to: string;
  label: string;
  minutes: number;
  kind: 'waited' | 'waiting' | 'stopped' | 'chain' | 'raised';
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

  // Expand one machine over a window: its stoppages, what it waited for, and (if the window reaches now) what it waits for now.
  const expand = async (id: string, from: number, to: number, depth: number) => {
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
      edges.push({ from: id, to: sid, label: `stopped ${fmtMin(min)}`, minutes: min, kind: 'stopped' });
    }
    const waits = await run(`${id}: waits`, Q_WAITS, { id, from, to });
    const next: { id: string; from: number; to: number }[] = [];
    for (const w of waits) {
      const tid = String(w.id);
      const min = Number(w.totalS) / 60;
      const label = `waited ${fmtMin(min)}${Number(w.times) > 1 ? ` (${w.times}×)` : ''}`;
      edges.push({ from: id, to: tid, label, minutes: min, kind: 'waited', reason: String(w.reason) });
      if (w.label === 'Equipment') {
        const sub = (w.labels as string[]).find((l) => l !== 'Equipment') ?? 'Equipment';
        const isNew = !nodes.has(tid);
        addNode({ id: tid, kind: 'equipment', sub, title: tid, detail: '', depth: depth + 1, lostMin: min, from: Number(w.first), to: Number(w.last) });
        if (isNew) next.push({ id: tid, from: Number(w.first), to: Number(w.last) });
      } else if (w.label === 'VesselVisit') {
        await describeVisit(tid, depth + 1, min, Number(w.first), Number(w.last));
      } else {
        addNode({ id: tid, kind: 'cause', sub: 'Cause', title: tid, detail: 'no machine to blame', depth: depth + 1, lostMin: min, from, to });
      }
    }
    if (to >= now - 1) {
      for (const w of await run(`${id}: waiting now`, Q_WAITING_NOW, { id })) {
        const tid = String(w.id);
        const min = (now - Math.max(from, Number(w.since))) / 60;
        edges.push({ from: id, to: tid, label: `waiting now ${fmtMin(min)}`, minutes: min, kind: 'waiting', reason: String(w.reason) });
        if (w.label === 'Equipment') {
          const sub = (w.labels as string[]).find((l) => l !== 'Equipment') ?? 'Equipment';
          const isNew = !nodes.has(tid);
          addNode({ id: tid, kind: 'equipment', sub, title: tid, detail: '', depth: depth + 1, lostMin: min, from: Number(w.since), to: now });
          if (isNew) next.push({ id: tid, from: Number(w.since), to: now });
        } else if (w.label === 'VesselVisit') await describeVisit(tid, depth + 1, min, Number(w.since), now);
        else addNode({ id: tid, kind: 'cause', sub: 'Cause', title: tid, detail: 'no machine to blame', depth: depth + 1, lostMin: min, from: Number(w.since), to: now });
      }
    }
    // Nothing held it up: it was busy. Say how busy, and how many others queued for it at the same time.
    if (depth > 0 && !stops.length && !waits.length && !edges.some((e) => e.from === id)) {
      const [d] = await run(`${id}: demand`, Q_DEMAND, { id, from: Math.min(from, to - 900), to });
      if (d) {
        const blocks = (d.blocks as (string | null)[]).filter(Boolean);
        const qMin = Number(d.queuedS) / 60;
        const cid = `${id}:busy`;
        addNode({
          id: cid,
          kind: 'cause',
          sub: 'Busy',
          title: `${id} was busy`,
          detail: `${d.moves} moves${blocks.length ? ` in ${blocks.join(', ')}` : ''} in ${fmtMin((to - Math.min(from, to - 900)) / 60)} · ${d.queued} queued for it`,
          depth: depth + 1,
          lostMin: nodes.get(id)?.lostMin ?? 0,
          from,
          to,
        });
        edges.push({ from: id, to: cid, label: 'busy', minutes: nodes.get(id)?.lostMin ?? 0, kind: 'stopped', reason: `queued ${fmtMin(qMin)} in total` });
      }
    }
    if (depth + 1 >= MAX_DEPTH) return;
    for (const n of next) if (nodes.size < MAX_NODES) await expand(n.id, n.from, n.to, depth + 1);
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
  breakdown: '#e63946',
  refuel: '#8e44ad',
  handover: '#b08968',
  VesselVisit: '#f3a712',
  Cause: '#6b7280',
  Busy: '#f4a261',
  equipment_idle: '#e63946',
  order_overdue: '#e63946',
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
    <marker id="arr-r" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="10" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#e63946"/></marker></defs>`);
  const rootIds = new Set(trace.roots.map((r) => r.id));
  for (const e of trace.edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const x1 = a.x + W;
    const y1 = a.y + H / 2;
    const x2 = b.x;
    const y2 = b.y + H / 2;
    const hot = rootIds.has(e.to);
    const sw = 1 + (e.minutes / maxMin) * 5;
    const col = hot ? '#e63946' : e.kind === 'stopped' ? '#c08497' : '#9aa5b1';
    const dash = e.kind === 'waiting' ? ' stroke-dasharray="5 3"' : '';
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
    const clickable = n.kind === 'equipment' ? ` data-eq="${esc(n.id)}" data-from="${n.from}" data-to="${n.to}"` : n.kind === 'visit' ? ` data-visit="${esc(n.id)}"` : '';
    parts.push(`<g class="tr-node${clickable ? ' click' : ''}${root ? ' root' : ''}" transform="translate(${p.x},${p.y})"${clickable}>
      <rect width="${W}" height="${H}" rx="8" fill="#fff" stroke="${root ? '#e63946' : '#d5d9d0'}" stroke-width="${root ? 2.5 : 1}"/>
      <rect width="6" height="${H}" rx="3" fill="${col}"/>
      <text x="14" y="17" class="tr-title">${esc(n.title)} <tspan class="tr-sub">${esc(n.kind === 'equipment' || n.kind === 'stoppage' ? n.sub : n.kind === 'visit' ? 'vessel visit' : n.kind === 'cause' ? 'cause' : '')}</tspan></text>
      ${root ? `<text x="${W}" y="-5" text-anchor="end" class="tr-root">ROOT CAUSE</text>` : ''}
      <text x="14" y="33" class="tr-detail">${esc(n.detail.length > 36 ? n.detail.slice(0, 35) + '…' : n.detail)}</text>
      ${n.depth > 0 && n.lostMin >= 0.5 ? `<text x="14" y="47" class="tr-lost">explains ${fmtMin(n.lostMin)}</text>` : ''}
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
