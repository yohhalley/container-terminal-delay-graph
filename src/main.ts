// App shell: runs the simulation against the wall clock, draws the map and keeps the side panels current.

import { Terminal } from './sim/terminal.ts';
import { scenarioConfig } from './sim/scenarios.ts';
import { MapRenderer, STATE_COLORS } from './render/map.ts';
import { Timeline, type TimelineMode } from './render/timeline.ts';
import { historyHtml } from './render/history.ts';
import { cargoTables, matrixTable, scheduleSvg, serviceTable, type MatrixMode } from './render/schedule.ts';
import { STOPPED_STATES, type Alarm, type EqKind, type EqState, type Equipment, type QC, type RTG, type Truck } from './sim/model.ts';
import { GraphSync } from './graph/client.ts';
import { simClock } from './graph/export.ts';
import { initAgent, initConsole, initTrace, type GraphUiContext } from './graph/ui.ts';
import { initReports } from './graph/reports-ui.ts';
import { initParams } from './params-ui.ts';
import { WEIGHT_LABEL } from './sim/cargo.ts';
import { initTour } from './tour.ts';

// ?scenario=, ?seed= and ?rules= preselect the run, so a link opens the run it names.
{
  const q = new URLSearchParams(location.search);
  for (const id of ['scenario', 'seed', 'rules']) {
    const v = q.get(id);
    const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
    if (v && el) el.value = v;
  }
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let sim = makeSim();
let playing = true;
/** While the demo day is being built, the clock is held and Play does nothing. */
let building = false;
// The app opens on the demo day (a day of history already simulated and in the graph); ?fresh starts at Day 1 00:00.
const startWithDemoDay = !new URLSearchParams(location.search).has('fresh');
let speed = Number($<HTMLSelectElement>('speed').value);
let selected: string | null = null;
let highlight = new Set<string>();
let alarmFilter = 'main';
const ALARM_GROUP: Record<string, string> = { vessel_at_risk: 'vessel', qc_starved: 'qc', equipment_idle: 'qc', yard_hotspot: 'yard', yard_productivity: 'yard', order_overdue: 'order_overdue' };
const ALARM_TAG: Record<string, string> = { vessel_at_risk: 'vessel at risk', qc_starved: 'QC starved', equipment_idle: 'QC idle', yard_hotspot: 'hotspot', yard_productivity: 'yard productivity', order_overdue: 'slow order' };
const alarmShown = (kind: string) => (alarmFilter === 'main' ? kind !== 'order_overdue' : ALARM_GROUP[kind] === alarmFilter);
let activeAlarm: string | null = null;
let matrixMode: MatrixMode = 'plan';
let historyFor: string | null = null;
let historyAt = 0;
let schedOpen = false;

const canvas = $<HTMLCanvasElement>('map');
const renderer = new MapRenderer(canvas, () => sim);
const timeline = new Timeline($<HTMLCanvasElement>('timeline'), () => sim);
const TL_NOTES: Record<TimelineMode, string> = {
  berth: 'Rectangles: vessel stays (dashed: planned window). Lines: QCs moving along the bays, coloured by state. Circles: alarms (red alarm, amber warning, grey info). Scroll to zoom time, drag to scroll; zoomed in, each activity is labelled.',
  yard: 'Columns: yard blocks. Orange: trucks waiting for an RTG. Lines: RTGs moving along and between their blocks, coloured by state. Circles: alarms (red alarm, amber warning, grey info). Scroll to zoom time, drag to scroll.',
};

// ------------------------------------------------------------ graph (relate in a worker) and its tabs

const graph = new GraphSync();
let pane = 'timeline';
function showPane(p: string): void {
  pane = p;
  document.querySelectorAll<HTMLButtonElement>('#bottom-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.pane === p));
  document.querySelectorAll<HTMLElement>('.timeline > .pane').forEach((el) => (el.hidden = el.id !== `pane-${p}`));
  if (p === 'timeline') timeline.resize();
  if (p === 'agent') agent.refresh();
}
document.querySelectorAll<HTMLButtonElement>('#bottom-tabs button').forEach((b) => b.addEventListener('click', () => showPane(b.dataset.pane!)));
const uiCtx: GraphUiContext = {
  sim: () => sim,
  graph,
  selected: () => selected,
  select: (id) => select(id),
  pause: () => {
    if (playing) togglePlay();
  },
  showPane,
  highlight: (ids) => {
    highlight = new Set(ids);
  },
};
const queryConsole = initConsole(uiCtx);
const trace = initTrace(uiCtx, queryConsole.open);
const params = initParams({
  sim: () => sim,
  useScored: () => {
    $<HTMLSelectElement>('rules').value = 'scored';
    $('restart').click();
  },
  askAgent: (q) => {
    showPane('agent');
    agent.ask(q);
  },
  changed: () => void graph.sync(),
});
const agent = initAgent(uiCtx, queryConsole.open, params.suggest);
initReports(uiCtx, (c, p) => {
  $('reports').hidden = true;
  queryConsole.open(c, p);
});

function renderGraphStatus(): void {
  const el = $('graph-status');
  el.classList.toggle('err', !!graph.error);
  if (graph.error) {
    // A failed batch may have written only part of its facts, so syncing stops until the graph is rebuilt.
    el.innerHTML = '';
    el.append(`Graph error: ${graph.error}. Syncing stopped so the graph never holds half a batch. `);
    const btn = document.createElement('button');
    btn.textContent = 'Rebuild graph';
    btn.addEventListener('click', () => {
      btn.disabled = true;
      btn.textContent = 'Rebuilding…';
      void graph.rebuild();
    });
    el.append(btn);
    return;
  }
  if (!graph.ready) {
    el.textContent = 'Loading the plan into relate…';
    return;
  }
  const last = graph.log[graph.log.length - 1];
  el.textContent = `relate graph at ${simClock(graph.syncedTo)} · ${graph.totals.nodes.toLocaleString()} nodes · ${graph.totals.rels.toLocaleString()} relationships${last ? ` · last sync ${last.statements} statements in ${last.ms.toFixed(0)} ms` : ''}`;
}
graph.onSync = renderGraphStatus;
if (!startWithDemoDay) graph.reset(sim);
setInterval(() => graph.sync(), 1500);

function makeSim(): Terminal {
  const seed = Number($<HTMLInputElement>('seed').value) || 7;
  const blocksPerRtg = Number($<HTMLSelectElement>('bpr').value) || 2;
  const rules = $<HTMLSelectElement>('rules').value === 'scored' ? 'scored' : 'today';
  return new Terminal(scenarioConfig($<HTMLSelectElement>('scenario').value, seed, blocksPerRtg, rules));
}

// ------------------------------------------------------------ time

function fmtTime(t: number): string {
  const day = Math.floor(t / 86400) + 1;
  const h = Math.floor((t % 86400) / 3600);
  const m = Math.floor((t % 3600) / 60);
  return `Day ${day} ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function fmtDur(s: number): string {
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

// ------------------------------------------------------------ loop

let last = performance.now();
let lastPanels = 0;
function frame(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (playing) sim.advanceTo(sim.now + dt * speed);
  renderer.draw({ showLinks: $<HTMLInputElement>('links').checked, selected, highlight, showProductivity: $<HTMLInputElement>('prod').checked });
  // Highlight the selection on the timeline when it is drawn there (QCs in the berth view, RTGs in the yard view).
  timeline.selected = selected && ((timeline.mode === 'berth' && selected.startsWith('QC')) || (timeline.mode === 'yard' && selected.startsWith('RTG'))) ? selected : null;
  if (pane === 'timeline') timeline.draw();
  $('tl-live').classList.toggle('on', timeline.follow);
  $('tl-span').textContent = timeline.follow ? '' : `${timeline.spanHours < 1 ? Math.round(timeline.spanHours * 60) + ' min' : timeline.spanHours.toFixed(1) + ' h'} shown`;
  if (now - lastPanels > 250) {
    lastPanels = now;
    updatePanels();
  }
  requestAnimationFrame(frame);
}

// ------------------------------------------------------------ panels

function updatePanels(): void {
  $('clock').textContent = fmtTime(sim.now);
  $('shift').textContent = `Shift ${sim.shift + 1}`;
  renderVessels();
  renderEquipment();
  renderAlarms();
  renderSelected();
  if (!building) params.tick(pane === 'params');
  if (schedOpen) renderSchedule();
}

function renderSchedule(): void {
  $('gantt').innerHTML = scheduleSvg(sim);
  $('services').innerHTML = serviceTable(sim);
  $('matrix').innerHTML = matrixTable(sim, matrixMode);
  $('cargo-split').innerHTML = cargoTables(sim);
}

function renderVessels(): void {
  const rows = sim.visits
    .filter((v) => v.state !== 'gone' || (v.departedAt ?? 0) > sim.now - 6 * 3600)
    .slice(0, 8)
    .map((v) => {
      const d = v.dischargeDone / Math.max(1, v.inbound.length);
      const l = v.loadDone / Math.max(1, v.outbound.length);
      // Before arrival only the delay so far is known.
      const lateH = (v.arrivedAt !== null ? v.delayS : Math.max(0, sim.now - v.scheduledArrival)) / 3600;
      const delay = lateH > 1 ? `<span class="delay ${lateH > 12 ? 'bad' : 'warn'}">+${lateH.toFixed(1)} h${v.arrivedAt === null ? ' so far' : ''}</span>` : '';
      const state =
        v.state === 'planned'
          ? sim.now > v.scheduledArrival
            ? 'overdue'
            : `due ${fmtTime(v.scheduledArrival)}`
          : v.state === 'berthed'
            ? `Berth ${v.berth + 1}${sim.now > v.scheduledDeparture ? ' · over window' : ''}`
            : v.state === 'anchorage'
              ? `anchorage ${fmtDur(sim.now - (v.arrivedAt ?? sim.now))}`
              : v.state;
      const rolled = v.rolled ? ` · ${v.rolled} rolled` : '';
      return `<div class="vessel" title="${v.anchorageReason ?? ''}">
        <span class="dot" style="background:${v.color}"></span>
        <span class="name">${v.vessel} <small style="color:#6b7280">${v.id}</small>${delay}</span>
        <span class="state">${state}${rolled}</span>
        <div class="bars">
          <div><div class="bar-label"><span>Discharge</span><span>${v.dischargeDone}/${v.inbound.length}</span></div><div class="bar"><b style="width:${d * 100}%;background:#8d99ae"></b></div></div>
          <div><div class="bar-label"><span>Load</span><span>${v.loadDone}/${v.outbound.length - v.rolled}</span></div><div class="bar"><b style="width:${l * 100}%;background:${v.color}"></b></div></div>
        </div>
      </div>`;
    });
  $('vessels').innerHTML = rows.join('');
  const alongside = sim.visits.filter((v) => v.state === 'berthed').length;
  const anchored = sim.visits.filter((v) => v.state === 'anchorage').length;
  const next = sim.visits.find((v) => v.state === 'planned');
  $('berth-brief').textContent = berthOpen
    ? ''
    : [`${alongside} alongside`, anchored ? `${anchored} at anchor` : '', next ? `next ${next.vessel} ${fmtTime(next.scheduledArrival)}` : ''].filter(Boolean).join(' · ');
}

const ORDER: EqState[] = ['working', 'driving', 'waiting', 'idle', 'refuel', 'handover', 'stopped', 'broken'];
const KIND_LABEL: Record<EqKind, string> = { QC: 'QCs', TRUCK: 'Trucks', RTG: 'RTGs' };

// Equipment by state, in the bar under the header: per kind a stacked bar and the count in each state.
function renderEquipment(): void {
  const counts = sim.counts();
  $('equipment').innerHTML = (Object.keys(counts) as EqKind[])
    .map((k) => {
      const c = counts[k];
      const total = ORDER.reduce((a, s) => a + c[s], 0);
      const shown = ORDER.filter((s) => c[s] > 0);
      const segs = shown.map((s) => `<i title="${c[s]} ${s}" style="width:${(c[s] / total) * 100}%;background:${STATE_COLORS[s]}"></i>`).join('');
      const nums = shown.map((s) => `<span class="kn${s === 'broken' ? ' hot' : ''}" title="${c[s]} ${s}"><i style="background:${STATE_COLORS[s]}"></i>${c[s]} ${s}</span>`).join('');
      return `<div class="kpi"><b>${KIND_LABEL[k]} <small>${total}</small></b><div class="stack">${segs}</div><div class="knums">${nums}</div></div>`;
    })
    .join('');
}

// Berth plan: collapsible; collapsed, its heading keeps a one-line summary.
let berthOpen = true;
try { berthOpen = localStorage.getItem('berthPlanOpen') !== '0'; } catch { /* storage blocked */ }
function setBerthOpen(open: boolean): void {
  berthOpen = open;
  $('vessels').hidden = !open;
  $('berth-panel').classList.toggle('collapsed', !open);
  $('berth-toggle').setAttribute('aria-expanded', String(open));
  try { localStorage.setItem('berthPlanOpen', open ? '1' : '0'); } catch { /* storage blocked */ }
  renderVessels();
}

let lastAlarmRender = '';
let alarmActiveOnly = false;
let alarmMinSeverity = 0;
const SEV_RANK: Record<string, number> = { info: 0, warning: 1, alarm: 2 };
const SEV_LABEL: Record<string, string> = { info: 'Info', warning: 'Warning', alarm: 'Alarm' };

/** "Day 3 15:58 → 16:21 · 23 min", or "Day 3 15:58 · active 1 h 14 min". */
function alarmSpan(a: Alarm): string {
  if (a.until === null) return `${fmtTime(a.at)} · active ${fmtDur(sim.now - a.at)}`;
  const end = Math.floor(a.until / 86400) === Math.floor(a.at / 86400) ? fmtTime(a.until).slice(-5) : fmtTime(a.until);
  return `${fmtTime(a.at)} → ${end} · ${fmtDur(a.until - a.at)}`;
}

function renderAlarms(): void {
  const list = sim.alarms.filter((a) => alarmShown(a.kind) && SEV_RANK[a.severity] >= alarmMinSeverity && (!alarmActiveOnly || a.until === null));
  const active = list.filter((a) => a.until === null).length;
  $('alarm-count').textContent = alarmActiveOnly ? String(list.length) : `${active} active / ${list.length}`;
  // Active alarms first (most urgent, then newest), then the cleared ones, newest first.
  const shown = [...list.filter((a) => a.until === null).sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity] || b.at - a.at), ...list.filter((a) => a.until !== null).reverse()].slice(0, 80);
  const key = `${list.length}|${shown.map((a) => a.rev).join(',')}|${Math.floor(sim.now / 60)}|${activeAlarm}|${alarmFilter}|${alarmActiveOnly}|${alarmMinSeverity}`;
  if (key === lastAlarmRender) return;
  lastAlarmRender = key;
  $('alarms').innerHTML = shown
    .map((a) => {
      const extra = [a.escalatedAt !== null ? `warning until ${fmtTime(a.escalatedAt).slice(-5)}` : '', a.reopened ? `came back ${a.reopened}×` : ''].filter(Boolean).join(' · ');
      return `<li data-id="${a.id}" class="sev-${a.severity}${a.id === activeAlarm ? ' on' : ''}${a.until === null ? ' active' : ' cleared'}">
        <a href="#" class="trace-link" data-trace="${a.id}">Trace</a><span class="sev">${SEV_LABEL[a.severity]}</span><span class="kind">${ALARM_TAG[a.kind] ?? a.kind}</span>
        <div class="when">${alarmSpan(a)}${a.until === null ? '' : ' · cleared'} · shift ${a.shift + 1}${extra ? ` · ${extra}` : ''}</div>
        <div>${a.summary.replace(/\.$/, '')}</div>
      </li>`;
    })
    .join('');
}

function eqById(id: string): Equipment | undefined {
  return sim.allEquipment().find((e) => e.id === id);
}

function renderSelected(): void {
  const panel = $('selected-panel');
  const eq = selected ? eqById(selected) : undefined;
  if (!eq) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const rows: [string, string][] = [
    ['Equipment', `${eq.id} (${eq.kind === 'QC' ? 'quay crane' : eq.kind === 'RTG' ? 'RTG' : 'terminal truck'})`],
    ['State', `<span style="color:${STATE_COLORS[eq.state]};font-weight:600">${eq.state}</span> for ${fmtDur(sim.now - eq.stateSince)}`],
    ['Doing', eq.reason],
  ];
  if (eq.waitingFor) rows.push(['Waiting for', eqById(eq.waitingFor) ? `<a href="#" data-select="${eq.waitingFor}">${eq.waitingFor}</a>` : eq.waitingFor]);
  if (eq.kind !== 'QC') rows.push(['Fuel', `${Math.round(eq.fuel * 100)}%`]);
  if (eq.carrying) rows.push(['Box', `${eq.carrying.id} → ${eq.carrying.to ?? 'later vessel'}${sim.stacks ? `, ${eq.carrying.pod}, ${eq.carrying.weightT} t (${WEIGHT_LABEL[eq.carrying.weightClass]})` : ''}`]);
  if (eq.kind === 'TRUCK') rows.push(['Pool', `works for ${(eq as Truck).qc.id}`]);
  if (eq.kind === 'QC') {
    const qc = eq as QC;
    rows.push(['Vessel', qc.visit ? `${qc.visit.vessel} (${qc.visit.id})` : 'none']);
    rows.push(['Queue', `${qc.truckQueue.length} trucks · ${qc.dischargeQueue.length} to discharge · ${qc.loadOpen} to load`]);
  }
  if (eq.kind === 'RTG') {
    const r = eq as RTG;
    const own = r.homeBlocks.map((b) => b.id).join(', ');
    const covers = r.blocks.filter((b) => !r.homeBlocks.includes(b)).map((b) => b.id);
    rows.push(['Blocks', r.crewOff ? `${own} (covered by others: no gang this shift)` : own + (covers.length ? ` + covering ${covers.join(', ')}` : '')]);
    rows.push(['Queue', `${r.queue.length} trucks`]);
  }
  if (eq.kind === 'TRUCK' && eq.crewOff) rows.push(['Crew', 'no driver this shift']);
  rows.push(['Last task done', fmtDur(sim.now - eq.lastCompletion) + ' ago']);
  rows.push(['Moves/h', `${Math.round(sim.movesPerHour(eq))}`]);
  const stopped = STOPPED_STATES.includes(eq.state);
  $('selected').innerHTML = `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
    <div class="sel-actions"><button data-act="trace">Trace its delays</button><button data-act="ask">Ask the agent why</button><button data-act="query">Query it</button>${
      stopped ? `<button data-act="impact">Show its impact</button><button data-act="ask-impact">Ask the agent what it affects</button>` : ''
    }</div>`;
  // The history list keeps its scroll position between refreshes.
  const now = performance.now();
  if (historyFor !== eq.id || now - historyAt > 1000) {
    const list = document.querySelector('#history .hist-list');
    const top = list && historyFor === eq.id ? list.scrollTop : 0;
    $('history').innerHTML = historyHtml(sim, eq);
    const fresh = document.querySelector('#history .hist-list');
    if (fresh) fresh.scrollTop = top;
    historyFor = eq.id;
    historyAt = now;
  }
}

function renderLegend(): void {
  const items = (Object.keys(STATE_COLORS) as EqState[]).map((s) => `<span><i style="background:${STATE_COLORS[s]}"></i>${s}</span>`);
  items.push('<span><i style="background:#f44747;height:2px"></i>waits for</span>');
  $('legend').innerHTML = items.join('');
}

// ------------------------------------------------------------ interaction

function select(id: string | null): void {
  selected = id;
  highlight = new Set(id ? [id] : []);
  updatePanels();
}

$('play').addEventListener('click', togglePlay);
function togglePlay(): void {
  if (building) return;
  playing = !playing;
  $('play').textContent = playing ? 'Pause' : 'Play';
}
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && (e.target as HTMLElement).tagName !== 'INPUT') {
    e.preventDefault();
    togglePlay();
  }
});
$<HTMLSelectElement>('speed').addEventListener('change', (e) => (speed = Number((e.target as HTMLSelectElement).value)));
const tour = initTour({
  showPane,
  setSpeed: (v) => {
    $<HTMLSelectElement>('speed').value = String(v);
    speed = v;
    if (!playing) togglePlay();
  },
});
$('tour-btn').addEventListener('click', () => tour.start());
function startOver(): void {
  sim = makeSim();
  params.reset();
  trace.reset();
  agent.reset();
  select(null);
  activeAlarm = null;
  lastAlarmRender = '';
  renderer.fit();
}
$('restart').addEventListener('click', () => {
  building = false;
  $('demo-day').textContent = 'Demo day';
  startOver();
  graph.reset(sim);
});

// Demo day: the grounded scenario at seed 7, simulated through Day 1 (Week 1 Monday) with its graph built, so the
// app opens with a day of history: shift reports, vessel progress, alarms and incidents to look at right away.
// The simulation is deterministic, so this is the same day every time (and the same graph as stores/demo-day,
// built by npm run stores:day). It runs on startup and from the Demo day button; then the clock carries on.
const DEMO_DAY_S = 86400;
async function loadDemoDay(): Promise<void> {
  if (building) return;
  $<HTMLSelectElement>('scenario').value = 'grounded';
  $<HTMLInputElement>('seed').value = '7';
  $<HTMLSelectElement>('bpr').value = '2';
  const wasPlaying = playing;
  if (playing) togglePlay();
  building = true;
  startOver();
  const btn = $('demo-day');
  const t0 = performance.now();
  await graph.resetTo(sim, DEMO_DAY_S, 3 * 3600, (share) => (btn.textContent = `Loading day… ${Math.round(share * 100)}%`));
  if (!building) return; // restarted meanwhile
  building = false;
  btn.textContent = 'Demo day';
  console.info(`Demo day built in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  lastAlarmRender = '';
  updatePanels();
  if (wasPlaying && !playing) togglePlay();
}
$('demo-day').addEventListener('click', () => void loadDemoDay());
if (startWithDemoDay) void loadDemoDay();
$('fit').addEventListener('click', () => renderer.fit());
function setSched(open: boolean): void {
  schedOpen = open;
  $('sched').hidden = !open;
  if (open) renderSchedule();
}
$('sched-btn').addEventListener('click', () => setSched(!schedOpen));
$('berth-toggle').addEventListener('click', () => setBerthOpen(!berthOpen));
setBerthOpen(berthOpen);
$('sched-close').addEventListener('click', () => setSched(false));
document.querySelectorAll<HTMLButtonElement>('#matrix-tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    matrixMode = b.dataset.mode as MatrixMode;
    document.querySelectorAll('#matrix-tabs button').forEach((x) => x.classList.toggle('on', x === b));
    renderSchedule();
  }),
);
$<HTMLInputElement>('alarm-active').addEventListener('change', (e) => {
  alarmActiveOnly = (e.target as HTMLInputElement).checked;
  renderAlarms();
});
$<HTMLSelectElement>('alarm-sev').addEventListener('change', (e) => {
  alarmMinSeverity = Number((e.target as HTMLSelectElement).value);
  renderAlarms();
});
document.querySelectorAll<HTMLButtonElement>('.panel .tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    alarmFilter = b.dataset.filter!;
    document.querySelectorAll('.panel .tabs button').forEach((x) => x.classList.toggle('on', x === b));
    renderAlarms();
  }),
);
$('alarms').addEventListener('click', (e) => {
  const tr = (e.target as HTMLElement).closest('[data-trace]') as HTMLElement | null;
  if (tr) {
    e.preventDefault();
    if (playing) togglePlay();
    trace.traceAlarm(tr.dataset.trace!);
  }
  const li = (e.target as HTMLElement).closest('li');
  if (!li) return;
  const a = sim.alarms.find((x) => x.id === li.dataset.id);
  if (!a) return;
  activeAlarm = a.id;
  // The map highlights what the graph finds once the trace is back, not the simulator's own chain.
  selected = eqById(a.target) ? a.target : null;
  highlight = new Set(selected ? [selected] : []);
  if (playing) togglePlay();
  updatePanels();
  if (!tr) trace.traceAlarm(a.id);
});
$('selected').addEventListener('click', (e) => {
  const act = (e.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
  if (act && selected) {
    if (playing) togglePlay();
    if (act.dataset.act === 'trace') trace.traceEquipment(selected);
    else if (act.dataset.act === 'impact') trace.impactEquipment(selected);
    else if (act.dataset.act === 'ask-impact') {
      showPane('agent');
      agent.ask(`${selected} is stopped. Which trucks, QCs and vessel visits does this affect now and over the coming hours, and what should we do about it?`);
    }
    else if (act.dataset.act === 'ask') {
      showPane('agent');
      agent.ask(`Why is ${selected} delayed? Trace it back to the root cause.`);
    } else queryConsole.open(`MATCH (e:Equipment {id: $eq})-[w:WAITED_FOR]->(x)\nWHERE w.end > $now - 3600\nRETURN w.reason AS reason, x.id AS on, w.start AS start, round(w.durationS / 6.0) / 10 AS minutes\nORDER BY start`, { eq: selected });
    return;
  }
  const t = (e.target as HTMLElement).closest('[data-select]') as HTMLElement | null;
  if (!t) return;
  e.preventDefault();
  select(t.dataset.select!);
});

// Pan, zoom, pick
let drag: { x: number; y: number; moved: boolean } | null = null;
canvas.addEventListener('mousedown', (e) => {
  drag = { x: e.clientX, y: e.clientY, moved: false };
  canvas.classList.add('dragging');
});
window.addEventListener('mouseup', (e) => {
  canvas.classList.remove('dragging');
  if (drag && !drag.moved) {
    const r = canvas.getBoundingClientRect();
    const hit = renderer.pick(e.clientX - r.left, e.clientY - r.top);
    activeAlarm = null;
    select(hit ? hit.id : null);
  }
  drag = null;
});
window.addEventListener('mousemove', (e) => {
  const r = canvas.getBoundingClientRect();
  if (drag) {
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (drag.moved) renderer.pan(dx, dy);
    drag.x = e.clientX;
    drag.y = e.clientY;
    return;
  }
  const tip = $('tooltip');
  const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  const hit = inside ? renderer.pick(e.clientX - r.left, e.clientY - r.top) : null;
  if (!hit) {
    tip.hidden = true;
    return;
  }
  tip.hidden = false;
  tip.textContent = `${hit.id} · ${hit.state} · ${hit.reason}`;
  tip.style.left = `${e.clientX - r.left + 12}px`;
  tip.style.top = `${e.clientY - r.top + 12}px`;
});
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    renderer.zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
  },
  { passive: false },
);
window.addEventListener('resize', () => {
  renderer.resize();
  renderer.fit();
  timeline.resize();
});

function setTimelineMode(m: TimelineMode): void {
  timeline.mode = m;
  $('tl-note').textContent = TL_NOTES[m];
  document.querySelectorAll<HTMLButtonElement>('#tl-tabs button').forEach((x) => x.classList.toggle('on', x.dataset.mode === m));
}
document.querySelectorAll<HTMLButtonElement>('#tl-tabs button').forEach((b) => b.addEventListener('click', () => setTimelineMode(b.dataset.mode as TimelineMode)));
$<HTMLSelectElement>('tl-hours').addEventListener('change', (e) => {
  timeline.hours = Number((e.target as HTMLSelectElement).value);
  timeline.live();
});
$('tl-live').addEventListener('click', () => timeline.live());
$<HTMLInputElement>('tl-alarms').addEventListener('change', (e) => (timeline.showAlarms = (e.target as HTMLInputElement).checked));
const tlCanvas = $<HTMLCanvasElement>('timeline');
tlCanvas.addEventListener('mousemove', (e) => {
  const r = tlCanvas.getBoundingClientRect();
  const text = timeline.describe(e.clientX - r.left, e.clientY - r.top);
  const tip = $('tl-tip');
  if (!text) {
    tip.hidden = true;
    return;
  }
  tip.hidden = false;
  tip.textContent = text;
  const x = e.clientX - r.left;
  tip.style.left = `${Math.min(x + 12, r.width - 320)}px`;
  tip.style.top = `${e.clientY - r.top + 12}px`;
});
tlCanvas.addEventListener('mouseleave', () => ($('tl-tip').hidden = true));
tlCanvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const r = tlCanvas.getBoundingClientRect();
    if (e.shiftKey) timeline.pan(-e.deltaY);
    else timeline.zoomAt(e.clientY - r.top, Math.exp(e.deltaY * 0.0015));
  },
  { passive: false },
);
let tlDrag: number | null = null;
tlCanvas.addEventListener('mousedown', (e) => (tlDrag = e.clientY));
window.addEventListener('mouseup', () => (tlDrag = null));
window.addEventListener('mousemove', (e) => {
  if (tlDrag === null) return;
  timeline.pan(e.clientY - tlDrag);
  tlDrag = e.clientY;
});

// Expose for debugging and screenshots.
(window as unknown as { tdg: unknown }).tdg = {
  get sim() {
    return sim;
  },
  renderer,
  timeline,
  graph,
  trace,
  agent,
  params,
  queryConsole,
  showPane,
  setTimelineMode,
  select,
  setSched,
  setPlaying(p: boolean) {
    if (p !== playing) togglePlay();
  },
};

renderLegend();
setTimelineMode('berth');
timeline.resize();
renderer.resize();
renderer.fit();
updatePanels();
requestAnimationFrame(frame);
