// The weekly schedule (planned berth windows against actual stays) and the service-to-service matrix.

import { SERVICE_PORTS, WEIGHT_CLASSES, WEIGHT_LABEL } from '../sim/cargo.ts';
import type { Terminal } from '../sim/terminal.ts';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function weekTime(s: number): string {
  const d = Math.floor(s / 86400) % 7;
  const h = Math.floor((s % 86400) / 3600);
  return `${DAYS[d]} ${String(h).padStart(2, '0')}:00`;
}

/** One row per service: planned window outlines and actual stays as bars, with the current time as a line. */
export function scheduleSvg(sim: Terminal): string {
  const weeks = sim.cfg.weeks;
  const span = weeks * 7 * 86400;
  const rowH = 22;
  const left = 200;
  const width = 1100;
  const plotW = width - left - 10;
  const top = 26;
  const height = top + sim.services.length * rowH + 8;
  const x = (t: number) => left + (Math.max(0, Math.min(span, t)) / span) * plotW;
  const parts: string[] = [];
  for (let d = 0; d <= weeks * 7; d++) {
    const xx = x(d * 86400);
    parts.push(`<line x1="${xx}" y1="${top - 4}" x2="${xx}" y2="${height - 6}" stroke="${d % 7 === 0 ? '#9aa5b1' : '#e3e5df'}" />`);
    if (d < weeks * 7) parts.push(`<text x="${xx + 3}" y="${top - 8}" class="tick${d % 7 === 0 ? ' wk' : ''}">${d % 7 === 0 ? `Week ${d / 7 + 1}` : DAYS[d % 7]}</text>`);
  }
  sim.services.forEach((svc, i) => {
    const y = top + i * rowH;
    parts.push(`<text x="4" y="${y + 15}" class="svc"><tspan fill="${svc.color}">●</tspan> ${svc.id} <tspan class="muted">${svc.name}</tspan></text>`);
    for (const v of svc.calls) {
      if (v.week < 0) continue;
      const px0 = x(v.scheduledArrival);
      const px1 = x(v.scheduledDeparture);
      parts.push(`<rect x="${px0}" y="${y + 3}" width="${Math.max(1, px1 - px0)}" height="${rowH - 6}" rx="3" fill="none" stroke="${svc.color}" stroke-dasharray="3 2" />`);
      if (v.arrivedAt !== null) {
        const end = v.departedAt ?? sim.now;
        const a0 = x(v.arrivedAt);
        const b0 = v.berthedAt !== null ? x(v.berthedAt) : x(end);
        // anchorage wait (light), then alongside (solid)
        if (b0 > a0) parts.push(`<rect x="${a0}" y="${y + 8}" width="${b0 - a0}" height="${rowH - 16}" fill="${svc.color}" opacity="0.25" />`);
        if (v.berthedAt !== null) parts.push(`<rect x="${b0}" y="${y + 6}" width="${Math.max(1, x(end) - b0)}" height="${rowH - 12}" rx="2" fill="${svc.color}" opacity="0.85" />`);
      }
      const late = v.delayS / 3600;
      if (late > 1 && v.arrivedAt !== null) {
        parts.push(`<line x1="${px0}" y1="${y + rowH / 2}" x2="${x(v.eta)}" y2="${y + rowH / 2}" stroke="#f44747" stroke-width="1.5" />`);
        parts.push(`<text x="${x(v.eta) + 2}" y="${y + 9}" class="late">+${late.toFixed(0)}h</text>`);
      }
      parts.push(`<title>${v.id} ${v.vessel}</title>`);
    }
  });
  const nx = x(sim.now);
  parts.push(`<line x1="${nx}" y1="${top - 4}" x2="${nx}" y2="${height - 6}" stroke="#1f2933" stroke-width="1.5" />`);
  return `<svg viewBox="0 0 ${width} ${height}" class="gantt" role="img" aria-label="Weekly berth schedule">${parts.join('')}</svg>`;
}

export function serviceTable(sim: Terminal): string {
  const rows = sim.services
    .map((s, i) => {
      const dis = sim.matrix[i].reduce((a, b) => a + b, 0);
      const load = sim.matrix.reduce((a, r) => a + r[i], 0);
      const calls = s.calls
        .filter((c) => c.week >= 0)
        .map((c) => {
          // Only what is known by now: a call that has not arrived shows how overdue it is so far, not its final delay.
          const arrived = c.arrivedAt !== null;
          const late = arrived ? c.delayS / 3600 : Math.max(0, sim.now - c.scheduledArrival) / 3600;
          const cls = late > 12 ? 'bad' : late > 1 ? 'warn' : arrived ? 'ok' : 'due';
          const label = arrived ? (late > 1 ? `+${late.toFixed(0)}h` : 'on time') : late > 1 ? `overdue ${late.toFixed(0)}h` : 'planned';
          return `<span class="call ${cls}" title="${c.vessel}: planned ${weekTime(c.scheduledArrival)}">Week ${c.week + 1} ${label}${c.rolled ? ` · ${c.rolled} rolled` : ''}</span>`;
        })
        .join('');
      return `<tr><td><span style="color:${s.color}">●</span> <b>${s.id}</b> ${s.name}</td><td>${weekTime(s.windowStart)}</td><td>${s.windowH} h</td><td>${dis}</td><td>${load}</td><td>${calls}</td></tr>`;
    })
    .join('');
  return `<table class="svc-table"><thead><tr><th>Service</th><th>Window opens</th><th>Window</th><th>Discharge / call</th><th>Load / call</th><th>Calls</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export type MatrixMode = 'plan' | 'discharged' | 'loaded';

/** Rows: service the boxes are discharged from. Columns: service they are loaded onto. */
export function matrixTable(sim: Terminal, mode: MatrixMode): string {
  const actual = mode === 'plan' ? null : sim.matrixActual();
  const m = mode === 'plan' ? sim.matrix : mode === 'discharged' ? actual!.discharged : actual!.loaded;
  const S = sim.services.length;
  const max = Math.max(1, ...m.flat());
  const colTot = Array.from({ length: S }, (_, j) => m.reduce((a, r) => a + r[j], 0));
  const head = `<tr><th class="corner">from ↓ · to →</th>${sim.services.map((s) => `<th style="border-bottom:3px solid ${s.color}">${s.id}</th>`).join('')}<th>Total</th></tr>`;
  const body = m
    .map((row, i) => {
      const tot = row.reduce((a, b) => a + b, 0);
      const cells = row
        .map((n, j) => (i === j ? '<td class="diag"></td>' : `<td style="background:rgba(58,134,255,${n ? 0.08 + (n / max) * 0.6 : 0})">${n || ''}</td>`))
        .join('');
      return `<tr><th style="border-left:3px solid ${sim.services[i].color}">${sim.services[i].id}</th>${cells}<td class="tot">${tot}</td></tr>`;
    })
    .join('');
  const foot = `<tr><th>Total</th>${colTot.map((n) => `<td class="tot">${n}</td>`).join('')}<td class="tot">${colTot.reduce((a, b) => a + b, 0)}</td></tr>`;
  return `<table class="matrix">${head}${body}${foot}</table>`;
}

/** With the cargo split on: what each vessel alongside or due next loads, by port of discharge and weight class. */
export function cargoTables(sim: Terminal): string {
  if (!sim.stacks) return '';
  const visits = [...sim.visits.filter((v) => v.state === 'berthed'), ...sim.visits.filter((v) => v.state === 'planned' || v.state === 'anchorage' || v.state === 'approaching').slice(0, 2)].filter((v) => v.outbound.length);
  const one = (v: (typeof visits)[number]) => {
    const boxes = v.outbound.filter((b) => b.to === v.id);
    const count = (pod: string | null, k: string | null) => {
      const xs = boxes.filter((b) => (pod === null || b.pod === pod) && (k === null || b.weightClass === k));
      return `${xs.filter((b) => b.loc === 'loaded').length}/${xs.length}`;
    };
    const ports = SERVICE_PORTS[v.service.id] ?? [];
    const line = (name: string, pod: string | null) => `<tr><th>${name}</th>${WEIGHT_CLASSES.map((k) => `<td>${count(pod, k)}</td>`).join('')}<td class="tot">${count(pod, null)}</td></tr>`;
    return `<table class="matrix"><tr><th style="border-bottom:3px solid ${v.color}">${v.id}</th>${WEIGHT_CLASSES.map((k) => `<th>${WEIGHT_LABEL[k]}</th>`).join('')}<th>Total</th></tr>${ports.map((p) => line(p, p)).join('')}${line('Total', null)}</table>`;
  };
  return `<div class="overlay-head"><h2>Load by port and weight</h2></div><p class="note">Vessels alongside, then the next two due. Loaded so far / planned.</p><div class="cargo-split">${visits.map(one).join('')}</div>`;
}
