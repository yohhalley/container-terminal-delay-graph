// The Reports screen: a shift report and a vessel report, read from the relate graph (reports.ts), with
// "what would one more machine have saved" re-run in the simulator (whatif.ts).

import { simClock } from './export.ts';
import { buildShiftReport, buildVesselReport, type ShiftReport, type VesselReport } from './reports.ts';
import { COMMERCIAL, CAUSE_LABEL, fmtUsd } from './commercial.ts';
import { tryClosure, tryShiftFix, type ClosureResult, type ShiftFixResult } from '../sim/whatif.ts';
import type { GraphUiContext } from './ui.ts';
import { machineCost } from './cost.ts';
import { avgQcsPerBerth } from '../sim/config.ts';

const esc = (t: unknown) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const $ = (id: string) => document.getElementById(id)!;
const SHIFT_S = 6 * 3600;
const clock = (t: number) => simClock(t).slice(7);
const hrs = (h: number) => (h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1)} h`);
const KIND_LABEL: Record<string, string> = { ...CAUSE_LABEL, weather: 'Weather stops' };
const SIDE_LABEL: Record<string, string> = { line: "The line's own", 'other line': 'Another line', weather: 'Weather (force majeure)', terminal: 'The terminal' };

/** "2 alarms · 9 warnings · 31 info", raised in the shift. */
function alarmCounts(list: { severity: string; n: number }[]): string {
  const n = (s: string) => list.filter((x) => x.severity === s).reduce((a, x) => a + x.n, 0);
  return `${n('alarm')} alarm${n('alarm') === 1 ? '' : 's'} · ${n('warning')} warning${n('warning') === 1 ? '' : 's'} · ${n('info')} info`;
}

export function initReports(ctx: GraphUiContext, openInConsole: (c: string, p: Record<string, unknown>) => void) {
  let mode: 'shift' | 'vessel' = 'shift';
  let busy = false;

  const options = () => {
    const sim = ctx.sim();
    const sel = $('rp-pick') as HTMLSelectElement;
    const keep = sel.value;
    if (mode === 'shift') {
      const last = Math.floor(sim.now / SHIFT_S);
      const opts = [];
      for (let n = last; n >= 0 && n > last - 28; n--) opts.push(`<option value="${n}">Shift ${n + 1} · ${clock(n * SHIFT_S)}–${clock((n + 1) * SHIFT_S).slice(-5)}${n === last ? ' (now)' : ''}</option>`);
      sel.innerHTML = opts.join('');
      sel.value = keep && opts.some((o) => o.includes(`value="${keep}"`)) ? keep : String(Math.max(0, last - 1));
    } else {
      const vs = sim.visits.filter((v) => v.berthedAt !== null).sort((a, b) => (b.departedAt ?? Infinity) - (a.departedAt ?? Infinity) || b.berthedAt! - a.berthedAt!);
      sel.innerHTML = vs.map((v) => `<option value="${v.id}">${esc(v.vessel)} ${esc(v.id)} · ${v.departedAt === null ? 'alongside' : 'left ' + clock(v.departedAt)}</option>`).join('');
      // By default the call that ran furthest past its window (departed or still alongside).
      const over = (v: (typeof vs)[number]) => (v.departedAt ?? sim.now) - v.scheduledDeparture;
      const worst = [...vs].sort((a, b) => over(b) - over(a))[0];
      sel.value = keep && vs.some((v) => v.id === keep) ? keep : worst?.id ?? '';
    }
  };

  const run = async () => {
    if (busy) return;
    busy = true;
    const out = $('rp-body');
    out.innerHTML = '<p class="muted">Reading the graph…</p>';
    try {
      await ctx.graph.sync();
      const sim = ctx.sim();
      const pick = ($('rp-pick') as HTMLSelectElement).value;
      if (mode === 'shift') {
        const r = await buildShiftReport(ctx.graph.relate, Number(pick), sim.now);
        out.innerHTML = shiftHtml(r);
        wireShift(r);
      } else if (pick) {
        const t = performance.now();
        const r = await buildVesselReport(ctx.graph.relate, pick, sim.now, { ...sim.cfg, qcsPerBerth: berthCranes(pick) }, (d, n) => {
          out.innerHTML = `<p class="muted">Tracing each crane over the stay: ${d} of ${n}…</p>`;
        });
        out.innerHTML = vesselHtml(r, performance.now() - t);
      } else out.innerHTML = '<p class="muted">No vessel has berthed yet.</p>';
      out.querySelectorAll<HTMLAnchorElement>('a[data-vessel]').forEach((a) =>
        a.addEventListener('click', (e) => {
          e.preventDefault();
          setMode('vessel');
          ($('rp-pick') as HTMLSelectElement).value = a.dataset.vessel!;
          run();
        }),
      );
      out.querySelectorAll<HTMLButtonElement>('button[data-q]').forEach((b) =>
        b.addEventListener('click', () => {
          const q = lastQueries[Number(b.dataset.q)];
          if (q) openInConsole(q.cypher, q.params);
        }),
      );
    } catch (e) {
      out.innerHTML = `<p class="error">${esc(e instanceof Error ? e.message : e)}</p>`;
    } finally {
      busy = false;
    }
  };

  let lastQueries: { label: string; cypher: string; params: Record<string, unknown>; ms: number }[] = [];
  const queriesHtml = (qs: typeof lastQueries, extra = '') => {
    lastQueries = qs;
    const ms = qs.reduce((a, q) => a + q.ms, 0);
    const main = qs.map((q, i) => ({ q, i })).filter(({ q }) => !/: (delay chains|stoppages along|busy|queue or away|covering)/.test(q.label)).slice(0, 8);
    return `<details class="rp-queries"><summary>${qs.length} Cypher queries on relate, ${ms.toFixed(0)} ms${extra}</summary>${main.map(({ q, i }) => `<div>${esc(q.label)} · ${q.ms.toFixed(1)} ms <button data-q="${i}">Open in query console</button></div>`).join('')}</details>`;
  };

  /** QCs planned for a visit: those of its berth (berths differ on the Valencia layout). */
  const berthCranes = (id: string) => {
    const sim = ctx.sim();
    const v = sim.visits.find((x) => x.id === id);
    return v && v.berth >= 0 ? sim.layout.berths[v.berth].qcs : sim.cfg.qcsPerBerth;
  };

  // ------------------------------------------------------------------------------------- shift report
  const shiftHtml = (r: ShiftReport) => {
    const g = COMMERCIAL.productivityGuarantee;
    const plannedPerQc = ctx.sim().cfg.plannedQcMovesPerHour;
    const qcs = avgQcsPerBerth(ctx.sim().cfg);
    const guarantee = g * plannedPerQc * qcs;
    const waitH = (k: string) => r.waits.filter((w) => w.kind === k).reduce((a, w) => a + w.minutes, 0) / 60;
    const maxCost = Math.max(1, ...r.byKind.map((k) => k.cost));
    const maxTruck = Math.max(1, ...r.truck.causes.map((c) => c.minutes));
    const departed = ctx.sim().visits.filter((v) => v.departedAt !== null && v.departedAt >= r.from && v.departedAt < r.to);
    return `<div class="rp-head"><h3>Shift ${r.n + 1} · ${esc(clock(r.from))} to ${esc(clock(r.to).slice(-5))}${r.complete ? '' : ' (so far)'}</h3>
<span class="muted">RTG gangs ${esc(r.gangs)} · drivers ${esc(r.drivers)} · ${alarmCounts(r.alarms)}</span></div>
<div class="tiles">
  <div><b>${r.moves}</b><span>moves</span></div>
  <div><b>${fmtUsd(r.revenue + r.storage.revenue)}</b><span>earned (moves${r.storage.revenue ? ' and storage' : ''})</span></div>
  <div class="hot"><b>${fmtUsd(r.delayCost)}</b><span>cost of delays</span></div>
  <div><b>${hrs(waitH('QC'))}</b><span>QC waiting</span></div>
  <div><b>${hrs(waitH('Truck'))}</b><span>truck waiting</span></div>
  <div><b>${hrs(r.byKind.filter((k) => k.kind !== 'nocrew').reduce((a, k) => a + k.hours, 0))}</b><span>machines stopped (no-crew apart)</span></div>
</div>
<h4>Vessels worked</h4>
<table class="rp-table"><tr><th>Vessel</th><th>Moves</th><th>Hours alongside</th><th>Moves per hour</th><th>Guarantee</th></tr>
${r.vessels.map((v) => `<tr><td><a href="#" data-vessel="${esc(v.id)}">${esc(v.vessel)} ${esc(v.id)}</a></td><td>${v.moves}</td><td>${v.hours.toFixed(1)}</td><td class="${v.hours >= 2 && v.mph < guarantee ? 'bad' : ''}">${v.mph ? v.mph.toFixed(0) : '–'}</td><td>${guarantee.toFixed(0)}</td></tr>`).join('')}</table>
${departed.length ? `<p>Left in this shift: ${departed.map((v) => `<a href="#" data-vessel="${esc(v.id)}">${esc(v.vessel)} ${esc(v.id)}</a>`).join(', ')}. Open the vessel report for its berth window, penalties and who caused the delay.</p>` : ''}
<h4>What delays cost, by root cause</h4>
<table class="rp-table"><tr><th>Cause</th><th>Stoppages</th><th>Hours stood</th><th>Cost (standing and the waiting it caused)</th></tr>
${r.byKind.map((k) => `<tr><td>${esc(KIND_LABEL[k.kind] ?? k.kind)}</td><td>${k.n}</td><td>${k.hours.toFixed(1)}</td><td><span class="rp-bar" style="width:${(k.cost / maxCost) * 160}px"></span> ${fmtUsd(k.cost)}</td></tr>`).join('')}</table>
<h4>Where truck time went</h4>
<p class="muted">${r.truck.fleet} trucks × ${hrs((r.to - r.from) / 3600)} = ${r.truck.hours.toFixed(0)} truck-hours. Queueing means the RTG or QC was there, serving another truck; waiting means it was not there (another block) or was stopped.</p>
<table class="rp-table"><tr><th>Cause</th><th>Times</th><th>Truck-hours</th><th>Share</th><th>Cost</th></tr>
${r.truck.causes.filter((c) => c.minutes >= 1).map((c) => `<tr><td>${esc(c.key.startsWith('stop:') ? `Truck ${(KIND_LABEL[c.label] ?? c.label).toLowerCase()}` : c.label)}</td><td>${c.n}</td><td><span class="rp-bar" style="width:${(c.minutes / maxTruck) * 160}px"></span> ${(c.minutes / 60).toFixed(1)}</td><td>${r.truck.hours > 0 ? ((100 * c.minutes) / 60 / r.truck.hours).toFixed(0) : 0}%</td><td>${fmtUsd(machineCost('Truck', c.minutes).total)}</td></tr>`).join('')}</table>
<h4>Costliest stoppages</h4>
<table class="rp-table"><tr><th>Stoppage</th><th>Machine</th><th>Cause</th><th>When</th><th>Held up</th><th>Cost</th></tr>
${r.stoppages.slice(0, 6).map((x) => `<tr><td>${esc(x.id)}</td><td>${esc(x.machine)}</td><td>${esc(x.cause || x.kind)}</td><td>${esc(clock(x.start).slice(-5))}–${x.end === null ? 'ongoing' : esc(clock(x.end).slice(-5))}</td><td>${x.heldUp}</td><td>${fmtUsd(x.standingCost + x.heldUpCost)}</td></tr>`).join('')}</table>
<h4>Would one more machine have paid for itself?</h4>
<p class="muted">Re-runs the terminal from the start twice, as it was and with the change for breakdowns in this shift only, and compares them to 2 h after the shift.</p>
<div class="rp-whatif"><button data-fix="spare RTG" class="primary">A spare RTG on standby</button> <button data-fix="QC cover">Cover broken QCs</button></div>
<div id="rp-fix-out"></div>
<h4>When to close part of the yard for maintenance?</h4>
<p class="muted">Re-runs the terminal with a yard row or block closed (nothing stacked or picked there) from each start time, 3 h apart from this shift's start, and with it open, four replays each, and compares them to 4 h after the last option. Same breakdowns, storms and vessels in every run.</p>
<div class="rp-whatif"><select id="rp-cl-block">${sections(ctx.sim().blocks.map((b) => b.id))}</select>
<select id="rp-cl-hours"><option value="4">4 h</option><option value="6" selected>6 h</option><option value="8">8 h</option></select>
<button id="rp-cl-go" class="primary">Compare start times</button></div>
<div id="rp-cl-out"></div>
${queriesHtml(r.queries)}`;
  };

  const wireShift = (r: ShiftReport) => {
    document.getElementById('rp-cl-go')?.addEventListener('click', () => {
      const out = $('rp-cl-out');
      const block = ($('rp-cl-block') as HTMLSelectElement).value.split(',');
      const hours = Number(($('rp-cl-hours') as HTMLSelectElement).value);
      out.innerHTML = `<p class="muted">Running ${block.length > 1 ? 'the section' : block[0]} closed for ${hours} h from 4 start times, 4 replays each…</p>`;
      setTimeout(() => {
        const sim = ctx.sim();
        const t = performance.now();
        const c = tryClosure(sim.cfg, block, hours, [0, 1, 2, 3].map((k) => r.from + k * 3 * 3600));
        out.innerHTML = closureHtml(c, performance.now() - t);
      }, 20);
    });
    document.querySelectorAll<HTMLButtonElement>('#rp-body button[data-fix]').forEach((b) =>
      b.addEventListener('click', () => {
        const out = $('rp-fix-out');
        out.insertAdjacentHTML('beforeend', `<div class="muted" id="rp-fix-run">Running both…</div>`);
        setTimeout(() => {
          const sim = ctx.sim();
          const end = Math.min(sim.now, r.from + SHIFT_S);
          const t = performance.now();
          const f = tryShiftFix(sim.cfg, b.dataset.fix as 'spare RTG' | 'QC cover', r.from, end, Math.max(sim.now, end) + 2 * 3600);
          document.getElementById('rp-fix-run')?.remove();
          out.insertAdjacentHTML('beforeend', fixHtml(f, performance.now() - t));
        }, 20);
      }),
    );
  };

  // Whole yard rows first (a section closed for resurfacing or a crane rail repair), then single blocks.
  const sections = (ids: string[]) => {
    const rows = new Map<string, string[]>();
    for (const id of ids) rows.set(id.slice(0, 2), [...(rows.get(id.slice(0, 2)) ?? []), id]);
    const row = [...rows].map(([r, bs]) => `<option value="${esc(bs.join(','))}">Row ${esc(r.slice(1))} (${esc(bs[0])}–${esc(bs[bs.length - 1])})</option>`);
    return `<optgroup label="Yard sections">${row.join('')}</optgroup><optgroup label="Single blocks">${ids.map((b) => `<option>${esc(b)}</option>`).join('')}</optgroup>`;
  };

  const closureHtml = (c: ClosureResult, ms: number) => {
    const sign = (x: number) => (x < 0 ? '-' : '') + fmtUsd(Math.abs(x));
    const h = (x: number) => `${x >= 0 ? '+' : '-'}${hrs(Math.abs(x))}`;
    const rows = c.options
      .map((o) => `<tr class="${o.costLow > 0 ? '' : 'best'}"><td>${esc(clock(o.from))}</td><td>${o.boxes} (${o.dueOut} due out)</td><td>${h(o.extraWaitH.QC)}</td><td>${h(o.extraWaitH.Truck)}</td><td>${h(o.vesselLostH)}</td><td>${o.extraRolled >= 0.5 ? '+' + Math.round(o.extraRolled) : '0'}</td><td class="${o.costLow > 0 ? 'bad' : ''}"><b>${o.costLow > 0 ? sign(o.cost) : 'within noise'}</b> <span class="muted">(${sign(o.costLow)} to ${sign(o.costHigh)})</span></td></tr>`)
      .join('');
    return `<div class="verdict ${c.options.some((o) => o.costLow > 0) ? 'wait' : 'act'}"><b>${esc(c.headline)}</b>
<div class="muted">${c.replays} replays per option (same disruptions, different operational luck), ${((c.options.length + 1) * c.replays).toFixed(0)} runs in ${(ms / 1000).toFixed(1)} s. A cost whose range includes zero is within the noise: one changed decision reshuffles the rest of the day a little.</div></div>
<table class="rp-table"><tr><th>Close at</th><th>Boxes in it</th><th>QC waiting</th><th>Truck and RTG waiting</th><th>Vessel time</th><th>Rolled</th><th>Cost of the extra waiting (range)</th></tr>${rows}</table>`;
  };

  const fixHtml = (f: ShiftFixResult, ms: number) => {
    const v = f.verdict;
    const none = f.breakdowns === 0 ? ` No ${f.policy === 'QC cover' ? 'QC' : 'RTG'} broke down in this shift.` : ` ${f.breakdowns} ${f.policy === 'QC cover' ? 'QC' : 'RTG'} breakdown${f.breakdowns > 1 ? 's' : ''} in the shift.`;
    const sign = (x: number) => (x < 0 ? '-' : '+') + fmtUsd(Math.abs(x));
    return `<div class="verdict ${v.act ? 'act' : 'wait'}"><b>${esc(v.headline)}</b>
<div class="vline">Waiting saved ${sign(v.waitingSaved)}${Math.abs(v.penaltyAvoided) >= 1 ? ` · late-departure penalty avoided ${sign(v.penaltyAvoided)}` : ''} · it costs -${fmtUsd(v.fixCost)} · <b>net ${sign(v.net)}</b>${v.movesGained ? ` · ${v.movesGained > 0 ? '+' : ''}${v.movesGained} moves` : ''}</div>
<div class="muted">${esc(none)} Cost: ${esc(v.fixCostNote)}. ${ms.toFixed(0)} ms for both runs.</div></div>`;
  };

  // ------------------------------------------------------------------------------------- vessel report
  const vesselHtml = (r: VesselReport, ms: number) => {
    const sides = ['line', 'other line', 'weather', 'terminal'] as const;
    const lostH = r.causes.reduce((a, c) => a + c.qcMin, 0) / 60;
    const owed = r.latePenalty + r.productivityRebate;
    const pushed = r.penaltyUnattributed - owed;
    const stillAlongside = r.departedAt === null;
    const bySide = sides
      .map((s) => ({ s, rows: r.causes.filter((c) => c.side === s) }))
      .filter((x) => x.rows.length)
      .map(
        ({ s, rows }) =>
          `<tr class="side"><td>${esc(SIDE_LABEL[s])}</td><td>${(rows.reduce((a, c) => a + c.qcMin, 0) / 60).toFixed(1)}</td><td>${rows.reduce((a, c) => a + c.vesselH, 0).toFixed(1)}</td><td>${fmtUsd(rows.reduce((a, c) => a + c.cost, 0))}</td><td>${r.overrunBySide[s] ? hrs(r.overrunBySide[s]) : '–'}</td></tr>` +
          rows.map((c) => `<tr><td class="sub">${esc(KIND_LABEL[c.cause] ?? c.cause)}</td><td>${(c.qcMin / 60).toFixed(1)}</td><td>${c.vesselH.toFixed(1)}</td><td>${fmtUsd(c.cost)}</td><td></td></tr>`).join(''),
      )
      .join('');
    const stow = r.stowage.length ? r.stowage.map((s) => `${s.n} ${s.kind === 'restow' ? 'restows' : 'jammed twistlocks'} (${Math.round(s.minutes)} crane-min)`).join(' and ') : 'none';
    const lineH = r.causes.filter((c) => c.side !== 'terminal').reduce((a, c) => a + c.vesselH, 0);
    const statement = [
      `${r.vessel} (${r.service}) was scheduled ${clock(r.scheduledArrival)} to ${clock(r.scheduledDeparture)}.`,
      r.delayH > 0.05 ? `It arrived ${r.delayH.toFixed(1)} h late${r.windowMoved ? `, beyond the ${COMMERCIAL.arrivalGraceH} h grace, so its berth window moved to end ${clock(r.windowEnd)}` : ', within the grace, so its window stayed'}.` : 'It arrived on time.',
      stillAlongside ? `It is still alongside${r.overrunH > 0 ? `, already ${hrs(r.overrunH)} past its window` : ''}.` : r.overrunH > 0 ? `It left ${clock(r.end)}, ${hrs(r.overrunH)} after its window.` : `It left ${clock(r.end)}, within its window.`,
      `Its cranes lost ${lostH.toFixed(1)} crane-hours alongside${lineH > 0.05 ? `; ${lineH.toFixed(1)} vessel-hours of that were not the terminal's (stowage plan: ${stow})` : ''}.`,
      r.grossMph < r.guaranteeMph && r.netMph >= r.guaranteeMph && r.alongsideH >= 2
        ? `Its gross rate, ${r.grossMph.toFixed(1)} moves per hour, is under the ${r.guaranteeMph.toFixed(0)} guaranteed, but without the hours the terminal did not cause (stowage plan, boxes late on other vessels, weather) it is ${r.netMph.toFixed(1)}: no productivity rebate is due.`
        : r.netMph < r.guaranteeMph && r.alongsideH >= 2
          ? `Its net rate, ${r.netMph.toFixed(1)} moves per hour, is under the ${r.guaranteeMph.toFixed(0)} guaranteed: the terminal owes the rebate (${fmtUsd(r.productivityRebate)}).`
          : '',
      r.overrunH > 0 ? `Of the ${hrs(r.overrunH)} past the window, the terminal accepts ${hrs(r.overrunBySide.terminal)}${owed ? ` (${fmtUsd(owed)})` : ''}${pushed > 0.5 ? `; ${fmtUsd(pushed)} of the penalty the line could claim is not the terminal's` : ''}.` : '',
    ].filter(Boolean);
    return `<div class="rp-head"><h3>${esc(r.vessel)} · ${esc(r.id)} · ${esc(r.service)}</h3><span class="muted">${stillAlongside ? 'Still alongside: figures so far' : 'Departed'}</span></div>
<div class="tiles">
  <div><b>${r.moves}/${r.plannedMoves}</b><span>moves done / planned${r.rolled ? `, ${r.rolled} rolled` : ''}</span></div>
  <div><b>${fmtUsd(r.revenue)}</b><span>handling revenue</span></div>
  <div class="${r.netMph < r.guaranteeMph ? 'hot' : ''}"><b>${r.grossMph.toFixed(0)} / ${r.netMph.toFixed(0)}</b><span>moves per hour, gross / net (guarantee ${r.guaranteeMph.toFixed(0)})</span></div>
  <div class="${r.overrunH > 0 ? 'hot' : ''}"><b>${hrs(r.overrunH)}</b><span>past the berth window</span></div>
  <div class="${owed ? 'hot' : ''}"><b>${fmtUsd(owed)}</b><span>penalty the terminal owes</span></div>
  <div><b>${fmtUsd(Math.max(0, pushed))}</b><span>penalty pushed back to the line</span></div>
</div>
<h4>Statement for the line</h4>
<p class="rp-statement">${statement.map(esc).join(' ')}</p>
<h4>Plan against actual</h4>
<table class="rp-table"><tr><th></th><th>Planned</th><th>Actual</th></tr>
<tr><td>Arrival</td><td>${esc(clock(r.scheduledArrival))}</td><td>${r.arrivedAt === null ? '–' : esc(clock(r.arrivedAt))}${r.delayH > 0.05 ? ` (+${r.delayH.toFixed(1)} h)` : ''}</td></tr>
<tr><td>Alongside</td><td></td><td>${r.berthedAt === null ? '–' : esc(clock(r.berthedAt))}</td></tr>
<tr><td>Departure</td><td>${esc(clock(r.scheduledDeparture))}${r.windowMoved ? ` → ${esc(clock(r.windowEnd))} (window moved)` : ''}</td><td>${stillAlongside ? 'still alongside' : esc(clock(r.end))}</td></tr>
<tr><td>Cranes</td><td>${berthCranes(r.id)}</td><td>${r.cranes.map((c) => `${esc(c.id)} ${c.moves}`).join(', ')}</td></tr></table>
<h4>Who caused the time lost alongside</h4>
<table class="rp-table rp-causes"><tr><th>Cause</th><th>Crane-hours</th><th>Vessel-hours</th><th>Terminal's cost</th><th>Hours past the window</th></tr>${bySide}</table>
<p class="muted">From the delay trace of each crane over the stay, three hours at a time (${r.traces} traces): what each crane lost waiting or stopped is shared out over the root causes the trace found. Vessel-hours are crane-hours over the ${r.cranes.length} cranes that worked it. Hours past the window: a late arrival within the grace is the line's; the rest is split by who caused the vessel-hours lost. Penalties: ${fmtUsd(COMMERCIAL.latePenaltyPerHour)} per hour past the window (terminal's share only) and a ${Math.round(COMMERCIAL.productivityRebate * 100)}% rebate if net moves per hour fall under ${Math.round(COMMERCIAL.productivityGuarantee * 100)}% of planned; both assumed. <a href="https://github.com/Neo4j-Hackaton/container-terminal-delay-graph/blob/main/docs/costs.md" target="_blank" rel="noopener">Rates and sources</a>.</p>
${queriesHtml(r.queries, `, ${ms.toFixed(0)} ms in all`)}`;
  };

  const setMode = (m: 'shift' | 'vessel') => {
    mode = m;
    document.querySelectorAll<HTMLButtonElement>('#rp-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
    options();
  };

  document.querySelectorAll<HTMLButtonElement>('#rp-tabs button').forEach((b) =>
    b.addEventListener('click', () => {
      setMode(b.dataset.mode as 'shift' | 'vessel');
      run();
    }),
  );
  $('rp-pick').addEventListener('change', run);
  $('rp-print').addEventListener('click', () => window.print());
  $('reports-close').addEventListener('click', () => ($('reports').hidden = true));
  $('reports-btn').addEventListener('click', () => {
    const el = $('reports');
    el.hidden = !el.hidden;
    if (!el.hidden) {
      ctx.pause();
      options();
      run();
    }
  });
  return { open: (m: 'shift' | 'vessel', pick?: string) => { $('reports').hidden = false; setMode(m); if (pick) ($('rp-pick') as HTMLSelectElement).value = pick; run(); } };
}
