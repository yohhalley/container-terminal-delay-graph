// Last-hour event history of one machine: a strip coloured by state, time shares, and the list of activities.

import { STATE_COLORS } from './map.ts';
import type { Terminal } from '../sim/terminal.ts';
import type { EqState, Equipment } from '../sim/model.ts';

function clock(t: number): string {
  const h = Math.floor((t % 86400) / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function dur(s: number): string {
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
  return `${(s / 3600).toFixed(1)} h`;
}

export function historyHtml(sim: Terminal, eq: Equipment, windowS = 3600): string {
  const now = sim.now;
  const from = Math.max(0, now - windowS);
  const acts = (sim.eqActivity.get(eq.id) ?? []).filter((a) => (a.end ?? now) > from);
  if (!acts.length) return '<p class="muted">No activity yet.</p>';
  const span = now - from || 1;

  // Strip
  const segs = acts
    .map((a) => {
      const s = Math.max(a.start, from);
      const e = a.end ?? now;
      return `<rect x="${((s - from) / span) * 100}" y="0" width="${Math.max(0.15, ((e - s) / span) * 100)}" height="10" fill="${STATE_COLORS[a.state]}"><title>${clock(s)} ${a.reason}</title></rect>`;
    })
    .join('');
  const strip = `<svg class="hist-strip" viewBox="0 0 100 10" preserveAspectRatio="none">${segs}</svg>
    <div class="hist-axis"><span>${clock(from)}</span><span>now</span></div>`;

  // Time share per state and per reason
  const byState = new Map<EqState, number>();
  const byReason = new Map<string, { s: number; state: EqState }>();
  for (const a of acts) {
    const d = (a.end ?? now) - Math.max(a.start, from);
    byState.set(a.state, (byState.get(a.state) ?? 0) + d);
    const key = a.reason;
    const r = byReason.get(key);
    if (r) r.s += d;
    else byReason.set(key, { s: d, state: a.state });
  }
  const done = (sim.eqDone.get(eq.id) ?? []).filter((t) => t > from).length;
  const shares = [...byReason.entries()]
    .sort((a, b) => b[1].s - a[1].s)
    .slice(0, 6)
    .map(([k, v]) => `<li><i style="background:${STATE_COLORS[v.state]}"></i>${k}<b>${Math.round((v.s / span) * 100)}%</b></li>`)
    .join('');

  // Event list, newest first
  const rows = acts
    .slice()
    .reverse()
    .slice(0, 120)
    .map((a) => {
      const d = (a.end ?? now) - a.start;
      const extra = [a.waitingFor && !a.reason.includes(a.waitingFor) ? `for ${a.waitingFor}` : '', a.order ?? '', a.box ?? ''].filter(Boolean).join(' · ');
      return `<tr><td>${clock(a.start)}</td><td><i style="background:${STATE_COLORS[a.state]}"></i>${a.reason}${extra ? `<small>${extra}</small>` : ''}</td><td>${dur(d)}${a.end === null ? '…' : ''}</td></tr>`;
    })
    .join('');

  // Alarms on this machine (or raised from it) that were active at some point in the window: from when to when.
  const SEV_COL: Record<string, string> = { info: '#9aa1ad', warning: '#e0a82e', alarm: '#f44747' };
  const TAG: Record<string, string> = { vessel_at_risk: 'vessel at risk', qc_starved: 'QC starved', equipment_idle: 'QC idle', yard_hotspot: 'hotspot', yard_productivity: 'yard productivity', order_overdue: 'slow order' };
  const mine = sim.alarms.filter((a) => (a.target === eq.id || a.chain[0]?.id === eq.id) && a.at <= now && (a.until === null || a.until > from));
  let alarmsHtml = '';
  if (mine.length) {
    const bars = mine
      .map((a) => {
        const s0 = Math.max(a.at, from);
        const e0 = a.until ?? now;
        return `<rect x="${((s0 - from) / span) * 100}" y="0" width="${Math.max(0.4, ((e0 - s0) / span) * 100)}" height="10" fill="${SEV_COL[a.severity]}" opacity="0.85"><title>${a.severity}: ${a.summary}</title></rect>`;
      })
      .join('');
    const items = mine
      .slice()
      .reverse()
      .slice(0, 8)
      .map((a) => {
        const span = a.until === null ? `${clock(a.at).slice(0, 5)} → still active (${dur(now - a.at)})` : `${clock(a.at).slice(0, 5)} → ${clock(a.until).slice(0, 5)} (${dur(a.until - a.at)})`;
        return `<li><span class="sev-${a.severity}">${a.severity}</span><span>${TAG[a.kind] ?? a.kind}</span><span class="t">${span}</span></li>`;
      })
      .join('');
    alarmsHtml = `<div class="hist-alarms"><h4>Alarm status</h4><svg viewBox="0 0 100 10" preserveAspectRatio="none">${bars}</svg><ul>${items}</ul></div>`;
  }

  return `${strip}
    ${alarmsHtml}
    <div class="hist-sum">${done} moves in the last hour · ${Math.round(((byState.get('working') ?? 0) / span) * 100)}% working · ${Math.round(((byState.get('waiting') ?? 0) / span) * 100)}% waiting</div>
    <ul class="hist-share">${shares}</ul>
    <div class="hist-list"><table><tbody>${rows}</tbody></table></div>`;
}
