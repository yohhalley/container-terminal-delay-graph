// Quay timeline: place across, time going down.
// Berth view: berths across, vessel stays as rectangles (planned window dashed), QC positions as lines over the bays.
// Yard view: blocks across, truck waiting time per block as a heat map, RTG positions as lines, alarms as dots.

import { STATE_COLORS } from './map.ts';
import type { Terminal } from '../sim/terminal.ts';
import { STOPPED_STATES, type ActivityRecord, type Alarm } from '../sim/model.ts';

export type TimelineMode = 'berth' | 'yard';

const PAD = { left: 64, right: 10, top: 30, bottom: 6 };
const ALARM = '#f44747';

function fmtClock(t: number): string {
  const d = Math.floor(t / 86400) + 1;
  const h = Math.floor((t % 86400) / 3600);
  return `D${d} ${String(h).padStart(2, '0')}:00`;
}

/** First index in a list sorted by `key` whose key is >= v. */
function lowerBound<T>(xs: T[], v: number, key: (x: T) => number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (key(xs[m]) < v) lo = m + 1;
    else hi = m;
  }
  return lo;
}

export class Timeline {
  mode: TimelineMode = 'berth';
  hours = 24;
  showAlarms = true;
  /** Follow the clock (live) or hold a window the user zoomed or scrolled to. */
  follow = true;
  private viewStart = 0;
  private viewEnd = 1;
  /** Equipment to highlight (others are dimmed). */
  selected: string | null = null;
  private ctx: CanvasRenderingContext2D;
  private dpr = 1;
  private w = 0;
  private h = 0;
  private t0 = 0;
  private t1 = 1;

  constructor(
    readonly canvas: HTMLCanvasElement,
    readonly sim: () => Terminal,
  ) {
    this.ctx = canvas.getContext('2d')!;
  }

  resize(): void {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.w = r.width;
    this.h = r.height;
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
  }

  private y(t: number): number {
    return PAD.top + ((t - this.t0) / (this.t1 - this.t0)) * (this.h - PAD.top - PAD.bottom);
  }

  private tAt(py: number): number {
    return this.t0 + ((py - PAD.top) / (this.h - PAD.top - PAD.bottom)) * (this.t1 - this.t0);
  }

  /** Zoom the time axis around a point on the canvas (factor < 1 zooms in). */
  zoomAt(py: number, factor: number): void {
    const t = this.tAt(py);
    const span = Math.min(96 * 3600, Math.max(5 * 60, (this.t1 - this.t0) * factor));
    const k = (t - this.t0) / (this.t1 - this.t0);
    this.viewStart = t - k * span;
    this.viewEnd = this.viewStart + span;
    this.follow = false;
  }

  /** Scroll in time by a number of pixels. */
  pan(dy: number): void {
    const dt = (dy / (this.h - PAD.top - PAD.bottom)) * (this.t1 - this.t0);
    this.viewStart = this.t0 - dt;
    this.viewEnd = this.t1 - dt;
    this.follow = false;
  }

  /** Go back to following the clock with the chosen number of hours. */
  live(): void {
    this.follow = true;
  }

  get spanHours(): number {
    return (this.t1 - this.t0) / 3600;
  }

  draw(): void {
    const sim = this.sim();
    const c = this.ctx;
    if (this.follow) {
      const span = this.hours * 3600;
      // Three quarters history, one quarter ahead (planned windows).
      this.t1 = Math.max(span * 0.75, sim.now) + span * 0.25;
      this.t0 = this.t1 - span;
    } else {
      this.t0 = this.viewStart;
      this.t1 = this.viewEnd;
    }
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.fillStyle = '#ffffff';
    c.fillRect(0, 0, this.w, this.h);
    c.font = '10px system-ui, sans-serif';
    c.textBaseline = 'middle';

    // Time grid: ticks at a step that keeps labels apart, shift changes strong.
    const plotR = this.w - PAD.right;
    const pxPerS = (this.h - PAD.top - PAD.bottom) / (this.t1 - this.t0);
    const steps = [60, 120, 300, 600, 900, 1800, 3600, 3 * 3600, 6 * 3600];
    const step = steps.find((st) => st * pxPerS >= 16) ?? 6 * 3600;
    const shiftS = sim.cfg.shiftH * 3600;
    for (let k = Math.ceil(this.t0 / step); k * step <= this.t1; k++) {
      const t = k * step;
      const shift = t % shiftS === 0;
      const yy = this.y(t);
      c.strokeStyle = shift ? '#cfd3cc' : '#f0f1ed';
      c.lineWidth = 1;
      c.beginPath();
      c.moveTo(PAD.left, yy);
      c.lineTo(plotR, yy);
      c.stroke();
      c.fillStyle = shift ? '#1f2933' : '#9aa5b1';
      const hhmm = `${String(Math.floor((t % 86400) / 3600)).padStart(2, '0')}:${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}`;
      c.fillText(shift ? fmtClock(t) : hhmm, 4, yy);
    }

    if (this.mode === 'berth') this.drawBerth();
    else this.drawYard();

    // Now
    const ny = this.y(sim.now);
    c.strokeStyle = '#1f2933';
    c.lineWidth = 1.5;
    c.beginPath();
    c.moveTo(PAD.left - 6, ny);
    c.lineTo(plotR, ny);
    c.stroke();
    c.fillStyle = '#1f2933';
    c.font = '600 10px system-ui, sans-serif';
    c.fillText('now', PAD.left - 26, ny - 8);
  }

  // ------------------------------------------------------------------ berth view

  private qx(x: number): number {
    const L = this.sim().layout;
    return PAD.left + ((x - L.quayX0) / (L.quayX1 - L.quayX0)) * (this.w - PAD.left - PAD.right);
  }

  private drawBerth(): void {
    const sim = this.sim();
    const c = this.ctx;
    const L = sim.layout;
    // Berth columns
    c.font = '600 11px system-ui, sans-serif';
    for (const b of L.berths) {
      const a = this.qx(b.x0);
      const z = this.qx(b.x1);
      c.fillStyle = b.index % 2 ? '#fafaf8' : '#ffffff';
      c.fillRect(a, PAD.top, z - a, this.h - PAD.top);
      c.strokeStyle = '#e3e5df';
      c.beginPath();
      c.moveTo(a, 0);
      c.lineTo(a, this.h);
      c.stroke();
      c.fillStyle = '#1f2933';
      c.fillText(`Berth ${b.index + 1}`, a + 6, 12);
    }
    c.font = '10px system-ui, sans-serif';

    // Vessel stays
    for (const v of sim.visits) {
      if (v.berth < 0 || v.berthedAt === null) continue;
      const end = v.departedAt ?? sim.now;
      if (end < this.t0 || v.berthedAt > this.t1) continue;
      const a = this.qx(v.x0);
      const z = this.qx(v.x0 + v.length);
      // planned window
      c.strokeStyle = v.color;
      c.setLineDash([4, 3]);
      c.lineWidth = 1;
      c.strokeRect(a + 1, this.y(v.scheduledArrival), z - a - 2, this.y(v.scheduledDeparture) - this.y(v.scheduledArrival));
      c.setLineDash([]);
      // actual stay
      const y0 = this.y(v.berthedAt);
      const y1 = this.y(end);
      c.fillStyle = v.color;
      c.globalAlpha = 0.14;
      c.fillRect(a, y0, z - a, y1 - y0);
      c.globalAlpha = 1;
      c.lineWidth = 1.5;
      c.strokeRect(a, y0, z - a, y1 - y0);
      // bay ticks along the top edge
      c.strokeStyle = v.color;
      c.globalAlpha = 0.5;
      c.lineWidth = 1;
      for (let bay = 0; bay <= v.bays; bay++) {
        const bx = this.qx(v.x0 + 8 + bay * 13);
        c.beginPath();
        c.moveTo(bx, y0);
        c.lineTo(bx, y0 + 4);
        c.stroke();
      }
      c.globalAlpha = 1;
      const lateH = v.delayS / 3600;
      c.fillStyle = '#1f2933';
      c.font = '600 10px system-ui, sans-serif';
      const label = `${v.id} ${v.vessel}`;
      const ly = Math.max(y0 + 10, PAD.top + 8);
      if (ly < y1 - 4) {
        c.fillText(label, a + 4, ly);
        c.font = '10px system-ui, sans-serif';
        if (lateH > 1) {
          c.fillStyle = ALARM;
          c.fillText(`+${lateH.toFixed(0)}h late`, a + 8 + c.measureText(label).width + 4, ly);
        }
        if (ly + 12 < y1) {
          c.fillStyle = '#6b7280';
          c.fillText(`D ${v.dischargeDone}/${v.inbound.length} · L ${v.loadDone}/${v.outbound.length - v.rolled}${v.rolled ? ` · ${v.rolled} rolled` : ''}`, a + 4, ly + 12);
        }
      }
      c.font = '10px system-ui, sans-serif';
    }

    // Planned calls in the window that are not alongside yet, in a strip at the right of their likely berth.
    for (const v of sim.visits) {
      if (v.berthedAt !== null || v.scheduledArrival > this.t1 || v.scheduledDeparture < this.t0) continue;
      const yy = this.y(Math.max(v.scheduledArrival, this.t0));
      c.fillStyle = v.color;
      c.globalAlpha = 0.6;
      c.fillRect(this.w - PAD.right - 4, yy, 4, Math.max(2, this.y(v.scheduledDeparture) - yy));
      c.globalAlpha = 1;
      c.fillStyle = sim.now > v.scheduledArrival ? ALARM : '#6b7280';
      c.textAlign = 'right';
      c.fillText(`${v.id} ${sim.now > v.scheduledArrival ? (v.state === 'anchorage' ? 'at anchorage' : 'overdue') : 'due'}`, this.w - PAD.right - 8, yy + 6);
      c.textAlign = 'left';
    }

    // QC traces, coloured by state
    for (const qc of sim.qcs) {
      const track = sim.qcTrack.get(qc.id)!;
      const xAt = (t: number) => {
        let i = lowerBound(track, t, (m) => m.t0) - 1;
        if (i < 0) i = 0;
        const m = track[i];
        if (t >= m.t1 || m.t1 === m.t0) return m.x1;
        return m.x0 + ((m.x1 - m.x0) * (t - m.t0)) / (m.t1 - m.t0);
      };
      this.drawStateTrace(qc.id, sim.eqActivity.get(qc.id) ?? [], (t) => this.qx(xAt(t)), (a, b) => {
        // breakpoints: track moves inside [a, b]
        const pts = [a];
        for (let i = lowerBound(track, a, (m) => m.t0); i < track.length && track[i].t0 < b; i++) pts.push(track[i].t0, Math.min(b, track[i].t1));
        pts.push(b);
        return pts.sort((p, q) => p - q);
      }, 2);
      // Label at the current position
      const yNow = this.y(sim.now);
      c.fillStyle = '#1f2933';
      c.fillText(qc.id, this.qx(xAt(sim.now)) + 3, yNow + 9);
    }

    this.drawAlarmClusters((a) => (a.quayX === null ? null : this.qx(a.quayX)));
  }

  // ------------------------------------------------------------------ yard view

  private drawYard(): void {
    const sim = this.sim();
    const c = this.ctx;
    const blocks = sim.blocks;
    const plotW = this.w - PAD.left - PAD.right;
    const colW = plotW / blocks.length;
    const col = new Map(blocks.map((b, i) => [b.id, i]));
    const cx = (id: string) => PAD.left + (col.get(id)! + 0.5) * colW;

    // Columns and headers, grouped by yard row
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const a = PAD.left + i * colW;
      c.fillStyle = b.geom.row % 2 ? '#fafaf8' : '#ffffff';
      c.fillRect(a, PAD.top, colW, this.h - PAD.top);
      c.strokeStyle = b.geom.col === 0 ? '#cfd3cc' : '#f0f1ed';
      c.beginPath();
      c.moveTo(a, b.geom.col === 0 ? 0 : PAD.top);
      c.lineTo(a, this.h);
      c.stroke();
      c.fillStyle = '#1f2933';
      c.font = b.geom.col === 0 ? '600 10px system-ui, sans-serif' : '10px system-ui, sans-serif';
      if (colW > 24 || b.geom.col % 2 === 0) c.fillText(b.id, a + 2, 20);
      if (b.geom.col === 0) {
        c.fillStyle = '#6b7280';
        c.fillText(`Row ${String.fromCharCode(65 + b.geom.row)}`, a + 2, 8);
      }
    }
    c.font = '10px system-ui, sans-serif';

    // Truck waiting heat: truck-minutes waiting for an RTG per block and 15 minutes
    const B = sim.yardBucketS;
    const k0 = Math.max(0, Math.floor(this.t0 / B));
    const k1 = Math.ceil(this.t1 / B);
    for (const b of blocks) {
      const buckets = sim.yardWait.get(b.id)!;
      const a = PAD.left + col.get(b.id)! * colW;
      for (let k = k0; k < Math.min(k1, buckets.length); k++) {
        const v = buckets[k] / B; // average trucks waiting
        if (v < 0.05) continue;
        c.fillStyle = `rgba(244, 162, 97, ${Math.min(0.9, 0.15 + v * 0.3)})`;
        c.fillRect(a + 1, this.y(k * B), colW - 2, this.y((k + 1) * B) - this.y(k * B) + 0.5);
      }
    }
    // Waits still open (not yet in the buckets)
    for (const t of sim.trucks) {
      const w = t.openWait;
      if (w?.on !== 'RTG' || !w.place) continue;
      const a = PAD.left + col.get(w.place)! * colW;
      c.fillStyle = 'rgba(244, 162, 97, 0.35)';
      c.fillRect(a + 1, this.y(Math.max(w.start, this.t0)), colW - 2, this.y(sim.now) - this.y(Math.max(w.start, this.t0)));
    }

    // RTG traces: position along the block's bays, jumping columns when the RTG changes block
    const u = (block: string, f: number) => PAD.left + (col.get(block)! + Math.min(1, Math.max(0, f))) * colW;
    for (const rtg of sim.rtgs) {
      const track = sim.rtgTrack.get(rtg.id)!;
      const xAt = (t: number) => {
        const i = Math.max(0, lowerBound(track, t, (m) => m.t0) - 1);
        const m = track[i];
        if (t >= m.t1 || m.t1 === m.t0) return u(m.b1, m.f1);
        const k = (t - m.t0) / (m.t1 - m.t0);
        const a = u(m.b0, m.f0);
        return a + (u(m.b1, m.f1) - a) * k;
      };
      this.drawStateTrace(rtg.id, sim.eqActivity.get(rtg.id) ?? [], xAt, (a, b) => {
        const pts = [a];
        for (let i = lowerBound(track, a, (m) => m.t0); i < track.length && track[i].t0 < b; i++) pts.push(track[i].t0, Math.min(b, track[i].t1));
        pts.push(b);
        return pts.sort((p, q) => p - q);
      }, 1.1);
      c.fillStyle = '#1f2933';
      c.fillText(rtg.id.replace('RTG', 'R'), xAt(sim.now) + 3, this.y(sim.now) + 9);
    }

    this.drawAlarmClusters((a) => (a.block ? cx(a.block) : null));
  }

  // ------------------------------------------------------------------ shared

  /**
   * Draw a line through time for one machine, each activity in its state colour. When zoomed in far enough,
   * each activity gets its reason written next to it ("lifting from truck", "waiting for a truck", ...).
   */
  private drawStateTrace(
    id: string,
    acts: ActivityRecord[],
    xOf: (t: number) => number,
    breaks: (a: number, b: number) => number[],
    width: number,
  ): void {
    const c = this.ctx;
    const sim = this.sim();
    const dim = this.selected !== null && this.selected !== id;
    const hot = this.selected === id;
    c.lineCap = 'butt';
    let i = Math.max(0, lowerBound(acts, this.t0, (s) => s.start) - 1);
    let lastLabelY = -Infinity;
    for (; i < acts.length; i++) {
      const s = acts[i];
      if (s.start > Math.min(this.t1, sim.now)) break;
      const a = Math.max(s.start, this.t0);
      const b = Math.min(s.end ?? sim.now, sim.now, this.t1);
      if (b <= a) continue;
      const bad = STOPPED_STATES.includes(s.state);
      c.strokeStyle = STATE_COLORS[s.state];
      c.globalAlpha = (s.state === 'idle' ? 0.35 : 1) * (dim ? 0.18 : 1);
      c.lineWidth = (bad ? width + 2.5 : width) + (hot ? 2 : 0);
      c.beginPath();
      const pts = breaks(a, b);
      pts.forEach((t, k) => {
        const x = xOf(t);
        const yy = this.y(t);
        if (k === 0) c.moveTo(x, yy);
        else c.lineTo(x, yy);
      });
      c.stroke();
      // Label long enough activities
      const y0 = this.y(a);
      const y1 = this.y(b);
      if (!dim && y1 - y0 >= 11 && y0 >= lastLabelY + 11) {
        const mid = (a + b) / 2;
        c.globalAlpha = 1;
        c.fillStyle = s.state === 'idle' ? '#9aa5b1' : STATE_COLORS[s.state];
        c.font = '10px system-ui, sans-serif';
        const text = s.waitingFor && !s.reason.includes(s.waitingFor) ? `${s.reason} (${s.waitingFor})` : s.reason;
        c.fillText(text, xOf(mid) + 4, Math.max(y0 + 6, Math.min(this.y(mid), y1 - 6)));
        lastLabelY = y0;
      }
    }
    c.globalAlpha = 1;
  }

  private alarmsInWindow() {
    const al = this.sim().alarms;
    return al.slice(lowerBound(al, this.t0, (a) => a.at));
  }

  /** Alarms grouped per place and 15 minutes, drawn as one circle sized by how many there were. */
  private drawAlarmClusters(xOf: (a: Alarm) => number | null): void {
    if (!this.showAlarms) return;
    const c = this.ctx;
    const B = Math.min(900, Math.max(60, (this.t1 - this.t0) / 64));
    const rank = { info: 0, warning: 1, alarm: 2 } as const;
    const groups = new Map<string, { x: number; t: number; n: number; sev: number }>();
    for (const a of this.alarmsInWindow()) {
      const x = xOf(a);
      if (x === null) continue;
      const key = `${Math.round(x / 6)}:${Math.floor(a.at / B)}`;
      const g = groups.get(key);
      if (g) {
        g.n++;
        g.sev = Math.max(g.sev, rank[a.severity]);
      } else groups.set(key, { x, t: Math.floor(a.at / B) * B + B / 2, n: 1, sev: rank[a.severity] });
    }
    // Coloured by the most urgent alarm in the circle: grey info, amber warning, red alarm.
    const COL = ['120,128,140', '224,168,46', '230,57,70'];
    for (const g of groups.values()) {
      c.beginPath();
      c.arc(g.x, this.y(g.t), 1.8 + Math.sqrt(g.n) * 1.1, 0, Math.PI * 2);
      c.fillStyle = `rgba(${COL[g.sev]},0.12)`;
      c.fill();
      c.strokeStyle = `rgba(${COL[g.sev]},0.7)`;
      c.lineWidth = 1;
      c.stroke();
    }
  }

  /** Text for a tooltip at a point on the timeline. */
  describe(px: number, py: number): string | null {
    if (py < PAD.top || px < PAD.left) return null;
    const sim = this.sim();
    const t = this.tAt(py);
    if (this.mode === 'berth') {
      const L = sim.layout;
      const x = L.quayX0 + ((px - PAD.left) / (this.w - PAD.left - PAD.right)) * (L.quayX1 - L.quayX0);
      const v = sim.visits.find((v) => v.berthedAt !== null && x >= v.x0 && x <= v.x0 + v.length && t >= v.berthedAt && t <= (v.departedAt ?? sim.now));
      const when = fmtClock(t).replace(':00', '') + ':' + String(Math.floor((t % 3600) / 60)).padStart(2, '0');
      if (!v) return when;
      const late = v.delayS > 3600 ? `, arrived ${(v.delayS / 3600).toFixed(1)} h late` : '';
      return `${when} · ${v.id} ${v.vessel} (${v.service.name})${late}`;
    }
    const blocks = sim.blocks;
    const i = Math.floor(((px - PAD.left) / (this.w - PAD.left - PAD.right)) * blocks.length);
    const b = blocks[i];
    if (!b) return null;
    const k = Math.floor(t / sim.yardBucketS);
    const waitMin = ((sim.yardWait.get(b.id)![k] ?? 0) / 60).toFixed(0);
    const rtg = b.rtg ? b.rtg.id : '';
    const alarms = sim.alarms.filter((a) => a.block === b.id && Math.abs(a.at - t) < sim.yardBucketS / 2).length;
    return `${b.id} (${rtg}) · ${waitMin} truck-min waiting in this 15 min${alarms ? ` · ${alarms} alarms` : ''}`;
  }
}
