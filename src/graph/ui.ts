// The Delay trace, Graph query and Agent tabs.

import type { Suggestion } from '../sim/tuning.ts';
import type { Terminal } from '../sim/terminal.ts';
import { errorText, type GraphSync } from './client.ts';
import { simClock } from './export.ts';
import { EXAMPLES } from './queries.ts';
import { GRAPH_MODEL } from './model-doc.ts';
import { buildTrace, traceSummary, traceSvg, type TraceTarget } from './trace.ts';
import { buildImpact, impactSummary, type ImpactTarget } from './impact.ts';
import { Q_SIMILAR, explanationStatements, type ExplanationRecord } from './memory.ts';
import type { TraceQuery } from './trace.ts';
import { breakdownOngoing, tryFix, tryFixNow, type FixNowResult, type FixResult, type RunStats } from '../sim/whatif.ts';
import { fmtMoney } from './cost.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (t: unknown) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const TIME_COLS = /^(start|end|since|at|created|started|completed|first|last|arrivedAt|berthedAt|departedAt|scheduledArrival|scheduledDeparture|cutoff|rolledAt|lastCompletion)$/;

export interface GraphUiContext {
  sim: () => Terminal;
  graph: GraphSync;
  selected: () => string | null;
  select: (id: string) => void;
  pause: () => void;
  showPane: (p: string) => void;
  /** Light up the machines of a finished trace on the map. */
  highlight: (ids: string[]) => void;
}

// ------------------------------------------------------------ the agent's memory

/** Write explanations the agent saved into the browser's graph (MERGE, so replaying is harmless). */
async function writeExplanations(ctx: GraphUiContext, recs: ExplanationRecord[]) {
  for (const st of explanationStatements(recs, simClock)) await ctx.graph.relate.exec(st.cypher, st.params);
}

/** Fetch what the agent saved for this run up to now and write it into the graph. No sidecar: nothing to do. */
export async function replayMemory(ctx: GraphUiContext) {
  const sim = ctx.sim();
  try {
    const r = await fetch(`/api/agent/memory?scenario=${sim.cfg.scenario}&seed=${sim.cfg.seed}&bpr=${sim.cfg.blocksPerRtg}&rules=${sim.cfg.policy.rules}&t=${sim.now}`);
    if (!r.ok) return;
    await writeExplanations(ctx, (await r.json()) as ExplanationRecord[]);
  } catch {
    /* static demo: no sidecar */
  }
}

// ------------------------------------------------------------ result tables

function cell(col: string, v: unknown): string {
  if (v === null || v === undefined) return '<span class="muted">null</span>';
  if (typeof v === 'number') {
    if (TIME_COLS.test(col) && v > 0) return `<span title="${v.toFixed(0)} s">${simClock(v)}</span>`;
    return Number.isInteger(v) ? String(v) : v.toFixed(2);
  }
  if (typeof v === 'object') return esc(JSON.stringify(v));
  return esc(v);
}

export function resultTable(columns: string[], rows: Record<string, unknown>[]): string {
  if (!rows.length) return '<p class="muted" style="padding:8px">No rows.</p>';
  const cols = columns.length ? columns : Object.keys(rows[0]);
  return `<table><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${cols.map((c) => `<td>${cell(c, r[c])}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
}

// ------------------------------------------------------------ query console

export function initConsole(ctx: GraphUiContext) {
  const sel = $<HTMLSelectElement>('q-examples');
  const groups = [...new Set(EXAMPLES.map((e) => e.group))];
  sel.innerHTML = groups
    .map((g) => `<optgroup label="${g}">${EXAMPLES.map((e, i) => (e.group === g ? `<option value="${i}">${esc(e.title)}</option>` : '')).join('')}</optgroup>`)
    .join('');
  $('q-help').innerHTML = `$now is the current simulation time (seconds). Times show as week, day and clock; hover for seconds. <a href="#" id="q-model">Graph model</a>`;

  const defaults = () => {
    const sim = ctx.sim();
    const s = ctx.selected();
    const eq = s ?? sim.trucks.find((t) => t.state === 'waiting')?.id ?? 'T01';
    const visit = sim.visits.find((v) => v.state === 'berthed')?.id ?? sim.visits.find((v) => v.state === 'gone')?.id ?? sim.visits[0].id;
    const order = [...sim.completedOrders].reverse().find((o) => o.alarmed) ?? sim.completedOrders[sim.completedOrders.length - 1];
    const box = order?.container.id ?? sim.containers[0].id;
    return { eq, visit, box };
  };

  const pick = (i: number) => {
    const ex = EXAMPLES[i];
    $<HTMLTextAreaElement>('q-text').value = ex.cypher;
    const d = defaults();
    const p: Record<string, string> = {};
    for (const k of ex.params) p[k] = d[k];
    $<HTMLInputElement>('q-params').value = JSON.stringify(p);
  };
  sel.addEventListener('change', () => pick(Number(sel.value)));
  pick(0);

  const run = async () => {
    let params: Record<string, unknown> = {};
    const raw = $<HTMLInputElement>('q-params').value.trim();
    try {
      params = raw ? JSON.parse(raw) : {};
    } catch {
      $('q-result').innerHTML = '<div class="err">Parameters must be JSON, for example {"eq": "T07"}.</div>';
      return;
    }
    let text = $<HTMLTextAreaElement>('q-text').value.trim().replace(/;\s*$/, '');
    if ($<HTMLInputElement>('q-explain').checked && !/^(EXPLAIN|PROFILE)\b/i.test(text)) text = 'EXPLAIN ' + text;
    await ctx.graph.sync();
    const now = ctx.sim().now;
    $('q-meta').textContent = 'Running…';
    const t = performance.now();
    const env = await ctx.graph.relate.exec(text, { now, ...params });
    const ms = performance.now() - t;
    const err = errorText(env.error);
    if (err) {
      $('q-meta').textContent = `Error after ${ms.toFixed(0)} ms`;
      $('q-result').innerHTML = `<div class="err">${esc(err)}</div>`;
      return;
    }
    const rows = env.rows ?? [];
    const plan = env.plan ? `<pre style="padding:8px">${esc(JSON.stringify(env.plan, null, 1))}</pre>` : '';
    $('q-meta').textContent = `${rows.length} rows · ${ms.toFixed(0)} ms · graph at ${simClock(ctx.graph.syncedTo)}`;
    $('q-result').innerHTML = plan || resultTable(env.columns ?? [], rows.slice(0, 500));
  };
  $('q-run').addEventListener('click', run);
  $('q-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      run();
    }
  });
  $('q-help').addEventListener('click', (e) => {
    if ((e.target as HTMLElement).id !== 'q-model') return;
    e.preventDefault();
    $('q-meta').textContent = 'Graph model';
    $('q-result').innerHTML = `<pre style="padding:8px;white-space:pre-wrap">${esc(GRAPH_MODEL)}</pre>`;
  });

  return {
    open(cypher: string, params: Record<string, unknown> | null) {
      ctx.showPane('console');
      $<HTMLTextAreaElement>('q-text').value = cypher;
      const p = { ...(params ?? {}) };
      delete p.now;
      $<HTMLInputElement>('q-params').value = JSON.stringify(p);
      run();
    },
  };
}

// ------------------------------------------------------------ delay trace

export function initTrace(ctx: GraphUiContext, openInConsole: (c: string, p: Record<string, unknown>) => void) {
  const eqSel = $<HTMLSelectElement>('tr-eq');
  const fillEq = () => {
    const sim = ctx.sim();
    const cur = eqSel.value;
    eqSel.innerHTML = ['QC', 'TRUCK', 'RTG']
      .map((k) => `<optgroup label="${k === 'TRUCK' ? 'Trucks' : k + 's'}">${sim.allEquipment().filter((e) => e.kind === k).map((e) => `<option>${e.id}</option>`).join('')}</optgroup>`)
      .join('');
    eqSel.value = cur || sim.trucks[0].id;
  };
  fillEq();
  let lastQueries: { cypher: string; params: Record<string, unknown> }[] = [];

  // "Like this before": the incidents most similar to a stoppage, by vector search over their signatures,
  // with what the agent concluded about them. Appended to the trace's queries.
  const similar = async (stopId: string | undefined, queries: TraceQuery[]) => {
    const box = $('tr-similar');
    box.hidden = true;
    if (!stopId || stopId.startsWith('HO')) return;
    await replayMemory(ctx);
    const now = ctx.sim().now;
    const t = performance.now();
    const env = await ctx.graph.relate.exec(Q_SIMILAR, { id: stopId, now });
    const rows = env.rows ?? [];
    queries.push({ label: `like ${stopId} before (vector search + graph)`, cypher: Q_SIMILAR, params: { id: stopId, now }, rows: rows.length, ms: performance.now() - t, error: errorText(env.error) });
    if (env.error || !rows.length) return;
    box.innerHTML = `<b>Like this before</b> <span class="muted">most similar past incidents on the same kind of machine (vector search on relate)</span><ol>${rows
      .map(
        (r) =>
          `<li>${esc(r.summary)} <span class="sim">· ${esc(simClock(Number(r.start)).slice(7))} · similarity ${Number(r.similarity).toFixed(2)}</span>${
            r.advice ? `<span class="advice">${r.adviceVerified ? 'Agent advised then (checked against the trace)' : 'Agent advised then, <b>unverified</b> (its causes were not all in the trace)'}: ${esc((r.advice as string[]).join(' · '))}</span>` : ''
          }</li>`,
      )
      .join('')}</ol>`;
    box.hidden = false;
  };

  // "Try the fix" for a QC or RTG breakdown: re-run the terminal with and without the fix, a few hours on.
  type ImpactTrace = Awaited<ReturnType<typeof buildImpact>>;
  const fixTarget = (tr: ImpactTrace) => {
    const root = tr.roots[0];
    if (!root || root.sub !== 'breakdown') return null;
    const machine = tr.edges.find((e) => e.from === root.id)?.to ?? '';
    return machine.startsWith('QC') || machine.startsWith('RTG') ? { id: root.id, machine, start: root.from } : null;
  };
  const fixButton = (tr: ImpactTrace) => {
    const f = fixTarget(tr);
    if (!f) return '';
    const what = f.machine.startsWith('QC') ? `the other QCs spread over ${f.machine}'s bays (an idle QC from the next berth joins if there is one)` : `send a spare RTG to ${f.machine}'s blocks`;
    const now = breakdownOngoing(ctx.sim(), f.id);
    const how = now
      ? 're-runs the terminal with and without it from now, over five likely repair times'
      : 'looking back: re-runs the terminal as if it had been covered when it broke, to 4 h after the repair';
    return `<li class="fix"><button id="tr-fix" class="primary">${now ? 'Act now?' : 'Try the fix'}</button> <span class="muted">${esc(what)}: ${how}</span><div id="tr-fix-out"></div></li>`;
  };
  const wireFix = (tr: ImpactTrace) => {
    const f = fixTarget(tr);
    const btn = document.getElementById('tr-fix');
    if (!f || !btn) return;
    btn.addEventListener('click', () => {
      const out = $('tr-fix-out');
      out.innerHTML = '<span class="muted">Running both…</span>';
      setTimeout(() => {
        const sim = ctx.sim();
        const t = performance.now();
        // Still broken: only what can still be changed, from now, without the repair end the simulator drew.
        if (breakdownOngoing(sim, f.id)) {
          out.innerHTML = fixNowTable(tryFixNow(sim.cfg, f, sim.now), performance.now() - t);
          return;
        }
        // Over: a look back, to 4 h after the repair (its end is known by now).
        const ev = sim.equipmentEvents.find((e) => e.id === f.id);
        const horizon = Math.max(sim.now, ev?.end ?? sim.now) + 4 * 3600;
        const r = tryFix(sim.cfg, f, horizon);
        out.innerHTML = fixTable(r, performance.now() - t);
      }, 20);
    });
  };
  // "Act now?": one row per likely repair time, operational effects first and money last.
  const fixNowTable = (r: FixNowResult, ms: number) => {
    const min = (x: number) => `${x > 0 ? '+' : ''}${Math.round(x)} min`;
    const cls = (x: number) => (Math.abs(x) < 0.5 ? '' : x > 0 ? 'good' : 'bad');
    const money = (x: number) => (x < 0 ? '-' : '+') + fmtMoney(Math.abs(x));
    const rows = r.futures
      .map(({ remainingMin, result: x }) => {
        const qc = x.asRun.waitMin.QC - x.withFix.waitMin.QC;
        const other = x.asRun.waitMin.Truck + x.asRun.waitMin.RTG - x.withFix.waitMin.Truck - x.withFix.waitMin.RTG;
        const ves = x.verdict.vesselSavedH * 60;
        return `<tr><td>${Math.round(remainingMin)} min more</td><td class="${cls(qc)}">${min(qc)}</td><td class="${cls(other)}">${min(other)}</td><td class="${cls(ves)}">${min(ves)}</td><td class="${cls(x.verdict.net)}">${money(x.verdict.net)}</td></tr>`;
      })
      .join('');
    const act = r.actShare > 0.5;
    return `<div class="verdict ${act ? 'act' : 'wait'}"><b>${esc(r.headline)}</b>
<div class="muted">Down ${Math.round(r.elapsedMin)} min so far; repairs of this kind take ${r.repairRangeMin[0]}-${r.repairRangeMin[1]} min. The cover is counted from ${esc(simClock(r.coverAt).slice(-5))} (now plus ${r.setupMin} min to set it up), and only what happens from now on counts.</div></div>
<table class="fix-table"><tr><th>If the repair takes</th><th>QC waiting saved</th><th>Truck and RTG waiting saved</th><th>Vessel time gained</th><th>Net (rates in costs.md)</th></tr>${rows}</table>
<p class="muted">Each line re-runs the terminal twice with that repair time · ${ms.toFixed(0)} ms. The simulator's own repair time is not used: nobody knows it yet. The lines vary the repair time only; they are not odds over everything else that could happen. Differences of a few minutes are within run-to-run noise.</p>`;
  };
  const fixTable = (r: FixResult, ms: number) => {
    const row = (label: string, get: (s: RunStats) => number, fmt: (x: number) => string, better: 'up' | 'down') => {
      const a = get(r.asRun);
      const b = get(r.withFix);
      const d = b - a;
      const good = better === 'up' ? d > 0 : d < 0;
      const cls = Math.abs(d) < 1e-9 ? '' : good ? 'good' : 'bad';
      return `<tr><td>${esc(label)}</td><td>${fmt(a)}</td><td>${fmt(b)}</td><td class="${cls}">${d > 0 ? '+' : ''}${fmt(d)}</td></tr>`;
    };
    const min = (x: number) => `${Math.round(x)} min`;
    const n = (x: number) => `${Math.round(x)}`;
    const money = (x: number) => (x < 0 ? '-' + fmtMoney(-x) : fmtMoney(x));
    const vessels = r.withFix.vessels
      .map((v) => ({ v, a: r.asRun.vessels.find((x) => x.id === v.id) }))
      .filter(({ v, a }) => a && (a.left !== v.left || a.departedAt !== v.departedAt))
      .slice(0, 4)
      .map(({ v, a }) => `<tr><td>${esc(v.id)} moves left</td><td>${a!.left}</td><td>${v.left}</td><td class="${v.left < a!.left ? 'good' : 'bad'}">${v.left - a!.left > 0 ? '+' : ''}${v.left - a!.left}</td></tr>`)
      .join('');
    const v = r.verdict;
    const signed = (x: number) => (x < 0 ? '-' : '+') + fmtMoney(Math.abs(x));
    return `<div class="verdict ${v.act ? 'act' : 'wait'}"><b>${esc(v.headline)}</b>
<div class="vline">Waiting saved ${signed(v.waitingSaved)}${Math.abs(v.penaltyAvoided) >= 1 ? ` · late-departure penalty avoided ${signed(v.penaltyAvoided)}` : ''} · fix costs -${fmtMoney(v.fixCost)} · <b>net ${signed(v.net)}</b>${v.movesGained ? ` · ${v.movesGained > 0 ? '+' : ''}${v.movesGained} moves` : ''}</div>
<div class="muted">Fix cost: ${esc(v.fixCostNote)}. Terminal-wide, ${esc(simClock(r.from).slice(7))} to ${esc(simClock(r.horizon).slice(7))}.</div></div>
<table class="fix-table"><tr><th></th><th>As run</th><th>With the fix</th><th>Change</th></tr>
${row('Moves done', (s) => s.moves, n, 'up')}
${row('QC waiting', (s) => s.waitMin.QC, min, 'down')}
${row('Truck waiting', (s) => s.waitMin.Truck, min, 'down')}
${row('Cost of waiting', (s) => s.cost.total, money, 'down')}
${row('Boxes rolled', (s) => s.rolled, n, 'down')}
${vessels}</table>
<p class="muted">${esc(r.log.slice(0, 3).map((l) => l.replace(/ at (\d+(\.\d+)?)/, (_m, t) => ' at ' + simClock(Number(t)).slice(7))).join(' · '))} · both runs ${ms.toFixed(0)} ms. Same seed and disruption draws in both; only what the terminal did about ${esc(r.stoppage)} differs (later breakdowns can start a few minutes apart). A look back, not advice for now.</p>`;
  };

  const show = async (target: TraceTarget | { kind: 'impact'; of: ImpactTarget }) => {
    ctx.showPane('trace');
    $('tr-graph').innerHTML = '<p class="muted">Tracing in relate…</p>';
    await ctx.graph.sync();
    try {
      if (target.kind === 'impact') {
        const tr = await buildImpact(ctx.graph.relate, target.of, ctx.sim().now);
        $('tr-title').innerHTML = `<b>${esc(tr.title)}</b><span class="muted">${esc(tr.subtitle)}</span><p class="muted" style="margin:8px 0 0">Who it holds up, and what comes next while it is down:</p>`;
        $('tr-summary').innerHTML = impactSummary(tr) + fixButton(tr);
        $('tr-summary').classList.add('impact');
        wireFix(tr);
        await similar(tr.roots[0]?.id, tr.queries);
        lastQueries = tr.queries;
        $('tr-qlist').innerHTML = tr.queries
          .map((q, i) => `<div><b>${esc(q.label)}</b> <span class="muted">${q.rows} rows · ${q.ms.toFixed(0)} ms</span> <a href="#" data-q="${i}">open</a><pre>${esc(q.cypher)}</pre></div>`)
          .join('');
        $('tr-graph').innerHTML = traceSvg(tr, $('tr-graph').clientWidth - 4);
        ctx.highlight(tr.nodes.filter((n) => n.kind === 'equipment').map((n) => n.id));
        return;
      }
      $('tr-summary').classList.remove('impact');
      const tr = await buildTrace(ctx.graph.relate, target, ctx.sim().now);
      $('tr-title').innerHTML = `<b>${esc(tr.title)}</b><span class="muted">${esc(tr.subtitle)}</span><p class="muted" style="margin:8px 0 0">Root causes, by the minutes of delay each explains:</p>`;
      $('tr-summary').innerHTML = traceSummary(tr);
      await similar(tr.roots.find((r) => r.kind === 'stoppage')?.id, tr.queries);
      lastQueries = tr.queries;
      $('tr-qlist').innerHTML = tr.queries
        .map((q, i) => `<div><b>${esc(q.label)}</b> <span class="muted">${q.rows} rows · ${q.ms.toFixed(0)} ms</span> <a href="#" data-q="${i}">open</a><pre>${esc(q.cypher)}</pre></div>`)
        .join('');
      $('tr-graph').innerHTML = traceSvg(tr, $('tr-graph').clientWidth - 4);
      ctx.highlight(tr.nodes.filter((n) => n.kind === 'equipment').map((n) => n.id));
    } catch (e) {
      $('tr-graph').innerHTML = `<p class="err" style="color:#e63946">${esc((e as Error).message)}</p>`;
    }
  };

  const windowFor = () => {
    const sim = ctx.sim();
    const v = $<HTMLSelectElement>('tr-window').value;
    const from = v === 'shift' ? sim.shiftStart : sim.now - Number(v);
    return { from: Math.max(0, from), to: sim.now };
  };
  const traceEq = (id: string) => {
    if ([...eqSel.options].some((o) => o.value === id)) eqSel.value = id;
    return show({ kind: 'equipment', id, ...windowFor() });
  };
  $('tr-run').addEventListener('click', () => traceEq(eqSel.value));
  const impactEq = (id: string) => {
    if ([...eqSel.options].some((o) => o.value === id)) eqSel.value = id;
    return show({ kind: 'impact', of: { kind: 'equipment', id } });
  };
  $('tr-impact').addEventListener('click', () => impactEq(eqSel.value));
  $('tr-graph').addEventListener('click', (e) => {
    const st = (e.target as Element).closest('[data-stop]') as SVGGElement | null;
    if (st) {
      show({ kind: 'impact', of: { kind: 'stoppage', id: st.dataset.stop! } });
      return;
    }
    const g = (e.target as Element).closest('[data-eq]') as SVGGElement | null;
    if (g) {
      const id = g.dataset.eq!;
      ctx.select(id);
      eqSel.value = id;
      show({ kind: 'equipment', id, from: Number(g.dataset.from), to: Math.max(Number(g.dataset.to), Number(g.dataset.from) + 60) });
      return;
    }
    const v = (e.target as Element).closest('[data-visit]') as SVGGElement | null;
    if (v) openInConsole(EXAMPLES[0].cypher, { visit: v.dataset.visit });
  });
  $('tr-qlist').addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest('[data-q]') as HTMLElement | null;
    if (!a) return;
    e.preventDefault();
    const q = lastQueries[Number(a.dataset.q)];
    openInConsole(q.cypher, q.params);
  });
  return {
    traceEquipment: traceEq,
    traceAlarm: (id: string) => show({ kind: 'alarm', id }),
    impactEquipment: impactEq,
    impactStoppage: (id: string) => show({ kind: 'impact', of: { kind: 'stoppage', id } }),
    reset: fillEq,
  };
}

// ------------------------------------------------------------ agent

// Small Markdown subset: paragraphs, lists, **bold**, `code`, ``` blocks and tables; equipment ids become links.
function md(src: string): string {
  const blocks: string[] = [];
  let code: string[] | null = null;
  let list: { t: string; items: string[] } | null = null;
  let table: string[] | null = null;
  const inline = (t: string) =>
    esc(t)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^\w>])((?:QC|RTG|T)\d{2})\b/g, '$1<a href="#" class="ref" data-eq="$2">$2</a>');
  const flush = () => {
    if (list) {
      blocks.push(`<${list.t}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.t}>`);
      list = null;
    }
    if (table) {
      const [h, ...rows] = table.filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r));
      const cells = (r: string) => r.replace(/^\s*\||\|\s*$/g, '').split('|').map((c) => c.trim());
      blocks.push(`<table><tr>${cells(h).map((c) => `<th>${inline(c)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</table>`);
      table = null;
    }
  };
  for (const l of src.split('\n')) {
    if (l.startsWith('```')) {
      if (code) {
        blocks.push(`<pre>${esc(code.join('\n'))}</pre>`);
        code = null;
      } else {
        flush();
        code = [];
      }
      continue;
    }
    if (code) {
      code.push(l);
      continue;
    }
    const ul = l.match(/^\s*[-*]\s+(.*)/);
    const ol = l.match(/^\s*\d+[.)]\s+(.*)/);
    if (/^\s*\|/.test(l)) {
      if (list) flush();
      (table ??= []).push(l);
      continue;
    }
    if (table) flush();
    if (ul || ol) {
      const t = ul ? 'ul' : 'ol';
      if (list && (list as { t: string }).t !== t) flush();
      (list ??= { t, items: [] }).items.push((ul || ol)![1]);
      continue;
    }
    flush();
    const h = l.match(/^#{1,4}\s+(.*)/);
    if (h) blocks.push(`<p><b>${inline(h[1])}</b></p>`);
    else if (l.trim()) blocks.push(`<p>${inline(l)}</p>`);
  }
  if (code) blocks.push(`<pre>${esc((code as string[]).join('\n'))}</pre>`);
  flush();
  return blocks.join('');
}

export function initAgent(ctx: GraphUiContext, openInConsole: (c: string, p: Record<string, unknown>) => void, onSuggestion: (s: Suggestion, why: string) => void) {
  const box = $('agent-msgs');
  const input = $<HTMLTextAreaElement>('agent-input');
  const askBtn = $<HTMLButtonElement>('agent-ask');
  const stopBtn = $<HTMLButtonElement>('agent-stop');
  let sessionId: string | null = null;
  let running: AbortController | null = null;
  let available = false;

  fetch('/api/agent/status')
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.statusText))))
    .then((s) => {
      available = true;
      replayMemory(ctx);
      $('agent-status').textContent = `Claude Agent SDK · reads its own relate copy of the graph through ${s.tools ?? 'read-only Cypher'}, saves its conclusions as Explanation nodes · model: ${s.model}${s.hasKey ? '' : ' · no ANTHROPIC_API_KEY in .env (a Claude Code login also works)'}`;
    })
    .catch(() => {
      $('agent-status').innerHTML =
        'The agent runs in a small Node sidecar, so it is not part of this static demo. Everything else on the page works here. To ask the agent, clone the repository and run <code>npm install && npm run dev</code> with an <code>ANTHROPIC_API_KEY</code> (see the README).';
      askBtn.disabled = true;
    });

  const suggestions = () => {
    const sim = ctx.sim();
    const s = ctx.selected() ?? sim.trucks.find((t) => t.state === 'waiting')?.id ?? 'T01';
    const v = sim.visits.filter((x) => x.state === 'berthed').sort((a, b) => b.delayS - a.delayS)[0] ?? sim.visits[0];
    return [
      'Explain the current situation in the terminal: what is slowing us down right now?',
      `Why is ${s} delayed? Trace it back to the root cause.`,
      `Explain and justify the delay of vessel visit ${v.id}.`,
      'Which root causes produced the most alarms this shift, and what would you change?',
    ];
  };
  const hello = () => {
    box.innerHTML = `<div class="amsg sys"><p class="muted">Ask about the terminal in plain language. The agent reads a copy of the graph at the app's current time, with read-only Cypher; every query it runs is listed and can be opened in the query console.</p>
      <div class="chips">${suggestions().map((q) => `<button class="chip">${esc(q)}</button>`).join('')}</div></div>`;
    box.querySelectorAll<HTMLButtonElement>('.chip').forEach((b) => (b.onclick = () => ((input.value = b.textContent ?? ''), ask())));
  };
  hello();
  $('agent-new').onclick = () => {
    running?.abort();
    sessionId = null;
    hello();
  };
  stopBtn.onclick = () => running?.abort();
  askBtn.onclick = () => ask();
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      ask();
    }
  };
  box.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).closest('a.ref') as HTMLElement | null;
    if (a) {
      e.preventDefault();
      ctx.select(a.dataset.eq!);
    }
    const c = (e.target as HTMLElement).closest('.toconsole') as HTMLElement | null;
    if (c) {
      const t = c.closest('.atool') as HTMLElement & { _stmt?: string; _params?: Record<string, unknown> };
      openInConsole(t._stmt ?? '', t._params ?? {});
    }
  });
  const scroll = () => (box.scrollTop = box.scrollHeight);

  async function ask(): Promise<void> {
    const prompt = input.value.trim();
    if (!prompt || running || !available) return;
    const sim = ctx.sim();
    ctx.pause();
    input.value = '';
    box.querySelector('.amsg.sys .chips')?.remove();
    box.insertAdjacentHTML('beforeend', `<div class="amsg user"><p>${esc(prompt)}</p><div class="sub">${simClock(sim.now)}</div></div>`);
    const turn = document.createElement('div');
    turn.className = 'amsg bot';
    box.appendChild(turn);
    const status = document.createElement('div');
    status.className = 'sub working';
    status.textContent = 'Bringing the agent’s graph to this time…';
    turn.appendChild(status);
    let textEl: HTMLElement | null = null;
    let text = '';
    const tools: { el: HTMLElement; name: string; id: string }[] = [];
    const newText = () => {
      textEl = document.createElement('div');
      textEl.className = 'atext';
      turn.insertBefore(textEl, status);
      text = '';
    };
    running = new AbortController();
    askBtn.disabled = true;
    stopBtn.hidden = false;

    const handle = (ev: any) => {
      if (ev.type === 'sync') {
        status.textContent = `Thinking… (graph at ${ev.time}${ev.ms > 300 ? `, built in ${(ev.ms / 1000).toFixed(1)} s` : ''})`;
        // Say how the agent reads the graph, so it is visible which path answered (relate's MCP server or the built-in tools).
        if (ev.via && !turn.querySelector('.avia')) {
          const via = document.createElement('div');
          via.className = 'meta avia';
          via.textContent = `Reading the graph at ${ev.time} via ${ev.via}`;
          turn.insertBefore(via, status);
        }
      }
      else if (ev.type === 'text') {
        if (!textEl) newText();
        text += ev.delta;
        textEl!.innerHTML = md(text);
      } else if (ev.type === 'turn_end') textEl = null;
      else if (ev.type === 'tool') {
        const t = document.createElement('details') as HTMLDetailsElement & { _stmt?: string; _params?: Record<string, unknown> };
        t.className = 'atool';
        const q: string = ev.input?.statement || '';
        t._stmt = q;
        t._params = ev.input?.parameters || {};
        t.innerHTML = `<summary><span class="badge">${esc(ev.name)}</span> ${esc(q.replace(/\s+/g, ' ').slice(0, 140) || (ev.input?.stoppage ? `re-run the terminal with and without the fix for ${ev.input.stoppage}` : ev.input?.parameter ? `replay with ${ev.input.parameter} = ${ev.input.value}` : 'graph schema'))} <span class="meta">running…</span></summary>
          ${q ? `<pre>${esc(q)}</pre>${ev.input?.parameters ? `<pre>${esc(JSON.stringify(ev.input.parameters))}</pre>` : ''}<button class="toconsole">Open in query console</button>` : ''}`;
        turn.insertBefore(t, status);
        tools.push({ el: t, name: ev.name, id: ev.id });
        textEl = null;
        status.textContent = 'Querying relate…';
      } else if (ev.type === 'tool_result') {
        const i = tools.findIndex((x) => (ev.id ? x.id === ev.id : x.name === ev.name));
        const hit = i >= 0 ? tools.splice(i, 1)[0] : null;
        const t = hit ? hit.el : null;
        // Results from relate's MCP server come by tool id, without a name: take it from the matching call.
        const name: string = ev.name ?? hit?.name ?? '';
        const env = ev.env || {};
        const meta = env.error ? 'error' : env.rowCount == null && !env.rows ? 'done' : `${env.rowCount ?? env.rows?.length ?? 0} rows${env.truncated ? ' (first 200 sent)' : ''}${env.elapsed_ms != null ? ` · ${env.elapsed_ms.toFixed(1)} ms` : ''}`;
        if (t) {
          const fx = name.endsWith('try_fix') && env.rows?.[0];
          t.querySelector('.meta')!.textContent = fx ? `${fx.netUsd >= 0 ? 'act: saves' : 'wait: costs'} about ${fmtMoney(Math.abs(fx.netUsd))} net · ${env.elapsed_ms?.toFixed(0)} ms` : meta;
          if (env.error) {
            t.classList.add('err');
            t.insertAdjacentHTML('beforeend', `<div class="error">${esc(env.error)}</div>`);
          }
        }
        status.textContent = 'Thinking…';
      } else if (ev.type === 'result') {
        if (!ev.ok && ev.subtype !== 'success') turn.insertAdjacentHTML('beforeend', `<div class="error">The agent stopped: ${esc(ev.subtype)}${ev.text ? ' · ' + esc(ev.text) : ''}</div>`);
        else if (!turn.querySelector('.atext') && ev.text) {
          newText();
          textEl!.innerHTML = md(ev.text);
        }
        sessionId = ev.sessionId || sessionId;
        status.className = 'sub';
        status.textContent = [ev.turns && `${ev.turns} turns`, ev.durationMs && `${(ev.durationMs / 1000).toFixed(1)} s`, ev.costUsd != null && `$${ev.costUsd.toFixed(3)}`].filter(Boolean).join(' · ');
      } else if (ev.type === 'explanation') {
        writeExplanations(ctx, [ev.record]);
        turn.insertAdjacentHTML('beforeend', `<div class="sub">Saved to the graph as <b>${esc(ev.record.id)}</b> (Explanation), linked to ${esc(ev.record.about)}${ev.record.blames?.length ? ` and ${ev.record.blames.length} root cause${ev.record.blames.length > 1 ? 's' : ''}` : ''}. Find it again under Graph query → Retrieval and memory.</div>`);
      } else if (ev.type === 'suggestion') {
        onSuggestion(ev.suggestion, ev.why);
        turn.insertAdjacentHTML('beforeend', '<div class="sub">Sent to the Parameters tab, where the change can be applied.</div>');
      } else if (ev.type === 'notice') {
        turn.insertBefore(Object.assign(document.createElement('div'), { className: 'sub', textContent: ev.message }), status);
      } else if (ev.type === 'error') {
        status.className = 'error';
        status.textContent = ev.message;
      }
      scroll();
    };

    try {
      const res = await fetch('/api/agent/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: running.signal,
        body: JSON.stringify({ prompt, t: sim.now, scenario: sim.cfg.scenario, seed: sim.cfg.seed, blocksPerRtg: sim.cfg.blocksPerRtg, rules: sim.cfg.policy.rules, changes: sim.paramLog(), selected: ctx.selected(), sessionId }),
      });
      if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let k;
        while ((k = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, k);
          buf = buf.slice(k + 2);
          if (chunk.startsWith('data: ')) handle(JSON.parse(chunk.slice(6)));
        }
      }
    } catch (e) {
      handle({ type: 'error', message: (e as Error).name === 'AbortError' ? 'Stopped.' : (e as Error).message });
    } finally {
      if (status.classList.contains('working')) {
        status.className = 'sub';
        if (/^(Thinking|Querying|Bringing)/.test(status.textContent ?? '')) status.textContent = '';
      }
      running = null;
      askBtn.disabled = !available;
      stopBtn.hidden = true;
      input.focus();
    }
  }

  return {
    ask: (q: string) => ((input.value = q), ask()),
    reset: hello,
    /** Fresh suggestions (they name the selection) while no conversation has started. */
    refresh: () => {
      if (!sessionId && !running && box.querySelector('.amsg.sys .chips') && !box.querySelector('.amsg.user')) hello();
    },
  };
}
