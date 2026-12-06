// Canvas renderer for the terminal map: water, quay, vessels, QCs, roads, yard blocks, RTGs and trucks,
// plus "waiting for" links that show delay chains as they form.

import { GEOM, drawn, motionAt, turnedTransform, type Point } from '../sim/layout.ts';
import type { Terminal } from '../sim/terminal.ts';
import { STOPPED_STATES, type EqState, type Equipment, type QC, type RTG, type Truck, type Visit } from '../sim/model.ts';

export const STATE_COLORS: Record<EqState, string> = {
  working: '#2a9d8f',
  driving: '#3a86ff',
  waiting: '#f4a261',
  idle: '#9aa5b1',
  broken: '#f44747',
  refuel: '#9b5de5',
  handover: '#c08497',
  stopped: '#4a5568',
};

export interface View {
  scale: number; // pixels per metre
  ox: number; // screen x of world x=0
  oy: number; // screen y of world y=0
}

export interface DrawOptions {
  showLinks: boolean;
  selected: string | null;
  highlight: Set<string>;
  showProductivity?: boolean;
}

const COLORS = {
  water: '#d5d9dc',
  waterDeep: '#c7ccd0',
  land: '#f6f6f6',
  apron: '#e2e2e2',
  road: '#d4d4d4',
  roadLine: '#f7f7f7',
  block: '#ffffff',
  blockEdge: '#a3a3a3',
  text: '#1b1b1b',
  quayEdge: '#575757',
};

export class MapRenderer {
  readonly ctx: CanvasRenderingContext2D;
  view: View = { scale: 1, ox: 0, oy: 0 };
  private dpr = 1;

  constructor(
    readonly canvas: HTMLCanvasElement,
    readonly sim: () => Terminal,
  ) {
    this.ctx = canvas.getContext('2d')!;
  }

  resize(): void {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
  }

  fit(): void {
    const r = this.canvas.getBoundingClientRect();
    const L = this.sim().layout;
    // Room for vessel names above the hulls (bounds.y0), and for a quay turned back inland.
    const B = L.bounds;
    const top = B.y0;
    const worldW = B.x1 - B.x0 + 40;
    const worldH = B.y1 - top;
    const s = Math.min(r.width / worldW, r.height / worldH);
    this.view = { scale: s, ox: (r.width - (B.x1 - B.x0) * s) / 2 - B.x0 * s, oy: Math.max(8, (r.height - worldH * s) / 2) - top * s };
  }

  toWorld(px: number, py: number): { x: number; y: number } {
    return { x: (px - this.view.ox) / this.view.scale, y: (py - this.view.oy) / this.view.scale };
  }

  zoomAt(px: number, py: number, factor: number): void {
    const w = this.toWorld(px, py);
    this.view.scale = Math.min(40, Math.max(0.2, this.view.scale * factor));
    this.view.ox = px - w.x * this.view.scale;
    this.view.oy = py - w.y * this.view.scale;
  }

  pan(dx: number, dy: number): void {
    this.view.ox += dx;
    this.view.oy += dy;
  }

  /** The equipment nearest to a screen point, within a few pixels. */
  pick(px: number, py: number): Equipment | null {
    const sim = this.sim();
    const L = sim.layout;
    const w = this.toWorld(px, py);
    let best: Equipment | null = null;
    let bestD = Math.max(8, 12 / this.view.scale);
    for (const eq of sim.allEquipment()) {
      const p = sim.posOf(eq);
      // A QC can be picked anywhere along its boom and portal.
      const ys = eq.kind === 'QC' ? [-30, -15, 0, 12, 24, 40] : [p.y];
      const d = Math.min(...ys.map((y) => drawn(L, { x: p.x, y })).map((q) => Math.hypot(q.x - w.x, q.y - w.y)));
      if (d < bestD) {
        bestD = d;
        best = eq;
      }
    }
    return best;
  }

  draw(opts: DrawOptions): void {
    const L = this.sim().layout;
    const c = this.ctx;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const r = this.canvas.getBoundingClientRect();
    c.fillStyle = COLORS.land;
    c.fillRect(0, 0, r.width, r.height);
    c.setTransform(this.dpr * this.view.scale, 0, 0, this.dpr * this.view.scale, this.dpr * this.view.ox, this.dpr * this.view.oy);
    const px = 1 / this.view.scale; // one screen pixel in metres
    if (!L.bend) return this.drawWorld(opts, px);
    // The south quay turns back inland: the main quay and yard are drawn as they are, the corner around a
    // centre inland, and the turned quay rotated. Trucks, links and tags are drawn after, at their map positions.
    const b = L.bend;
    const band = GEOM.backRoadY + 22;
    c.fillStyle = COLORS.water;
    c.fillRect(-8000, -4000, L.width + 16000, 8000);
    c.save();
    c.beginPath();
    // The main quay's side of the corner
    if (b.side === 1) c.rect(-4000, -4000, b.xc + 4000, 8000);
    else c.rect(b.xc, -4000, L.width + 4000 - b.xc, 8000);
    c.clip();
    this.drawWorld(opts, px);
    c.restore();
    this.drawCorner(px);
    c.save();
    c.transform(...turnedTransform(b));
    c.beginPath();
    const far = b.xFar + b.side * 60;
    c.rect(Math.min(b.xEnd, far), -800, Math.abs(far - b.xEnd), 800 + band);
    c.clip();
    this.drawWorld(opts, px);
    c.restore();
    const t = this.sim().now;
    for (const tr of this.sim().trucks) this.drawTruck(tr, t, px, opts);
    if (opts.showLinks || opts.highlight.size) this.drawLinks(opts, px);
    if (opts.showProductivity) this.drawProductivity(t, px);
    // Quay names, in the water off each quay
    c.fillStyle = COLORS.text;
    c.font = `600 ${Math.max(9, 13 * px)}px system-ui, sans-serif`;
    c.textBaseline = 'middle';
    for (const q of L.quays) {
      const p = drawn(L, { x: q.x0 + 20, y: q.turnDeg ? -GEOM.vesselBeam - 40 : -GEOM.vesselBeam - 70 });
      c.fillText(q.name, p.x, p.y);
    }
    c.textBaseline = 'top';
    c.font = `${Math.max(7, 11 * px)}px system-ui, sans-serif`;
  }

  /** The corner between the main quay and the turned one: land, apron, quay edge and the two roads, as arcs. */
  private drawCorner(px: number): void {
    const L = this.sim().layout;
    const b = L.bend!;
    const c = this.ctx;
    const n = 24;
    const arc = (y: number): Point[] => Array.from({ length: n + 1 }, (_, i) => drawn(L, { x: b.xc + ((b.xEnd - b.xc) * i) / n, y }));
    const centre = { x: b.xc, y: b.R };
    const fillBand = (y0: number, y1: number, color: string) => {
      const outer = arc(y0);
      const inner = y1 >= b.R ? [centre] : arc(y1).reverse();
      c.fillStyle = color;
      c.beginPath();
      [...outer, ...inner].forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)));
      c.closePath();
      c.fill();
    };
    fillBand(-0.5, b.R, COLORS.land);
    fillBand(0, GEOM.backRoadY - 8, COLORS.apron);
    const line = (pts: Point[]) => {
      c.beginPath();
      pts.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)));
    };
    c.strokeStyle = COLORS.quayEdge;
    c.lineWidth = 2 * px;
    line(arc(0));
    c.stroke();
    for (const y of [GEOM.apronLaneY, GEOM.backRoadY]) {
      c.strokeStyle = COLORS.road;
      c.lineWidth = 9;
      line(arc(y));
      c.stroke();
      c.strokeStyle = COLORS.roadLine;
      c.lineWidth = 0.6;
      c.setLineDash([4, 4]);
      c.stroke();
      c.setLineDash([]);
    }
  }

  private drawWorld(opts: DrawOptions, px: number): void {
    const sim = this.sim();
    const L = sim.layout;
    const c = this.ctx;
    const t = sim.now;
    const bend = L.bend;
    // With a turned quay the quay line runs on to its end (each part is clipped to where it is drawn).
    const quayStart = bend && bend.side === -1 ? bend.xFar - 60 : 0;
    const quayEnd = bend && bend.side === 1 ? bend.xFar + 60 : L.width;
    if (bend) {
      c.fillStyle = COLORS.land;
      c.fillRect(quayStart - 4000, 0, quayEnd - quayStart + 8000, 8000);
    }

    // Water
    c.fillStyle = COLORS.water;
    c.fillRect(-2000, -3000, L.width + 4000, 3000);
    if (!bend) {
      c.fillStyle = COLORS.waterDeep;
      c.fillRect(-2000, -3000, L.width + 4000, 3000 + L.waterY);
    }

    // Apron and quay edge
    c.fillStyle = COLORS.apron;
    c.fillRect(quayStart, 0, quayEnd - quayStart, GEOM.backRoadY - 8);
    c.strokeStyle = COLORS.quayEdge;
    c.lineWidth = 2 * px;
    c.beginPath();
    c.moveTo(quayStart, 0);
    c.lineTo(quayEnd, 0);
    c.stroke();

    // Berths
    c.font = `${Math.max(7, 11 * px)}px system-ui, sans-serif`;
    c.textBaseline = 'top';
    for (const b of L.berths) {
      c.strokeStyle = '#8a9099';
      c.setLineDash([6 * px, 4 * px]);
      c.lineWidth = px;
      c.beginPath();
      c.moveTo(b.x0, 2);
      c.lineTo(b.x0, 12);
      c.moveTo(b.x1, 2);
      c.lineTo(b.x1, 12);
      c.stroke();
      c.setLineDash([]);
      c.fillStyle = '#6b7280';
      c.fillText(`Berth ${b.index + 1}`, b.x0 + 4, 3);
    }

    // Roads
    c.strokeStyle = COLORS.road;
    c.lineWidth = 9;
    c.lineCap = 'butt';
    c.beginPath();
    L.lanes.forEach((y, i) => {
      // With a turned quay the apron lane and back road run on along it, and yard lanes end where their row does.
      const quaySide = bend && y <= GEOM.backRoadY;
      c.moveTo(quaySide ? quayStart : L.laneStarts[i], y);
      c.lineTo(quaySide ? quayEnd : L.laneEnds[i], y);
    });
    for (const x of L.connectors) {
      c.moveTo(x, L.lanes[0]);
      c.lineTo(x, L.lanes[L.lanes.length - 1]);
    }
    c.stroke();
    c.strokeStyle = COLORS.roadLine;
    c.lineWidth = 0.6;
    c.setLineDash([4, 4]);
    c.stroke();
    c.setLineDash([]);

    // Fuel station
    const fs = L.fuelStation;
    c.fillStyle = '#9b5de5';
    c.fillRect(fs.x - 36, fs.y - 12, 34, 7);
    c.fillStyle = COLORS.text;
    c.fillText('Fuel', fs.x - 34, fs.y - 22);

    // Yard blocks with per-bay fill
    for (const b of sim.blocks) {
      const g = b.geom;
      c.fillStyle = COLORS.block;
      c.fillRect(g.x0, g.y0, g.length, g.width);
      for (let i = 0; i < g.bays; i++) {
        const f = b.bayCount[i] / b.capacityPerBay;
        if (f <= 0) continue;
        c.fillStyle = `rgba(84, 101, 125, ${0.12 + f * 0.7})`;
        c.fillRect(g.x0 + i * g.bayLength + 0.4, g.y0 + 0.6, g.bayLength - 0.8, g.width - 1.2);
      }
      c.strokeStyle = COLORS.blockEdge;
      c.lineWidth = px;
      c.strokeRect(g.x0, g.y0, g.length, g.width);
      if (this.view.scale > 0.6) {
        c.fillStyle = COLORS.text;
        c.fillText(b.id, g.x0 + 2, g.y0 - 9 * px - 1);
      }
    }

    // Vessels alongside, and the ones waiting at anchorage
    for (const v of sim.visits) this.drawVessel(v, t, px);
    sim.anchorage.forEach((v, k) => {
      const x = (bend && bend.side === -1 ? bend.xc : L.quayX0) + k * 150;
      const y = L.waterY + 10;
      c.fillStyle = '#3d4451';
      c.globalAlpha = 0.85;
      c.beginPath();
      c.moveTo(x, y);
      c.lineTo(x + 110, y);
      c.lineTo(x + 124, y + 8);
      c.lineTo(x + 110, y + 16);
      c.lineTo(x, y + 16);
      c.closePath();
      c.fill();
      c.globalAlpha = 1;
      c.fillStyle = v.color;
      c.fillRect(x + 6, y + 4, 90, 8);
      c.fillStyle = COLORS.text;
      c.textBaseline = 'bottom';
      const late = v.delayS > 3600 ? ` +${(v.delayS / 3600).toFixed(0)}h` : '';
      c.fillText(`${v.id} anchorage${late}`, x, y - 2);
      c.textBaseline = 'top';
    });

    // RTGs
    for (const rtg of sim.rtgs) this.drawRtg(rtg, t, px, opts);
    // Trucks
    if (!bend) for (const tr of sim.trucks) this.drawTruck(tr, t, px, opts);
    // QCs on top, since their booms reach over the vessels
    for (const qc of sim.qcs) this.drawQc(qc, t, px, opts);

    if (bend) return;
    if (opts.showLinks || opts.highlight.size) this.drawLinks(opts, px);
    if (opts.showProductivity) this.drawProductivity(t, px);
  }

  private drawVessel(v: Visit, t: number, px: number): void {
    const p = this.sim().visitPos(v, t);
    if (!p) return;
    const c = this.ctx;
    const beam = GEOM.vesselBeam;
    const x0 = p.x;
    const x1 = p.x + v.length;
    const yTop = p.y - beam / 2;
    const yBot = p.y + beam / 2;
    c.fillStyle = '#3d4451';
    c.beginPath();
    c.moveTo(x0 + 6, yTop);
    c.lineTo(x1 - 22, yTop);
    c.quadraticCurveTo(x1, p.y, x1 - 22, yBot);
    c.lineTo(x0 + 6, yBot);
    c.lineTo(x0, p.y);
    c.closePath();
    c.fill();
    // Cargo: dark = still to discharge, vessel colour = loaded for departure
    const remainingIn = 1 - v.dischargeDone / Math.max(1, v.inbound.length);
    const loaded = v.loadDone / Math.max(1, v.outbound.length);
    for (let b = 0; b < v.bays; b++) {
      const bx = x0 + 8 + b * GEOM.vesselBay;
      c.fillStyle = '#56606f';
      c.fillRect(bx + 0.8, yTop + 4, GEOM.vesselBay - 1.6, beam - 8);
      const hIn = (beam - 8) * remainingIn;
      c.fillStyle = '#8d99ae';
      c.fillRect(bx + 0.8, yTop + 4, GEOM.vesselBay - 1.6, hIn);
      const hOut = (beam - 8) * loaded;
      c.fillStyle = v.color;
      c.fillRect(bx + 0.8, yBot - 4 - hOut, GEOM.vesselBay - 1.6, hOut);
    }
    // Bridge
    c.fillStyle = '#f1f3f5';
    c.fillRect(x1 - 40, yTop + 6, 8, beam - 12);
    c.fillStyle = '#1f2933';
    c.font = `600 ${Math.max(8, 12 * px)}px system-ui, sans-serif`;
    c.textBaseline = 'bottom';
    c.fillText(`${v.vessel} · ${v.id}`, x0 + 4, yTop - 3);
    c.textBaseline = 'top';
    c.font = `${Math.max(7, 11 * px)}px system-ui, sans-serif`;
  }

  private ring(x: number, y: number, r: number, px: number, color = '#111'): void {
    const c = this.ctx;
    c.strokeStyle = color;
    c.lineWidth = 2.5 * px;
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.stroke();
  }

  private drawQc(qc: QC, t: number, px: number, opts: DrawOptions): void {
    const c = this.ctx;
    const p = motionAt(qc.motion, t).p;
    const col = STATE_COLORS[qc.state];
    const hot = opts.selected === qc.id || opts.highlight.has(qc.id);
    // Boom over the vessel
    c.strokeStyle = '#4b5563';
    c.lineWidth = 3;
    c.beginPath();
    c.moveTo(p.x, -56);
    c.lineTo(p.x, 44);
    c.stroke();
    // Portal frame on the apron
    c.fillStyle = col;
    c.fillRect(p.x - 9, 6, 18, 4);
    c.fillRect(p.x - 9, 38, 18, 4);
    c.fillRect(p.x - 9, 6, 3, 36);
    c.fillRect(p.x + 6, 6, 3, 36);
    // Trolley with or without a box
    const trolleyY = qc.holding ? 18 : qc.state === 'working' ? -20 : 0;
    c.fillStyle = '#1f2933';
    c.fillRect(p.x - 4, trolleyY - 2, 8, 4);
    if (qc.holding) {
      c.fillStyle = qc.holding.visit.color;
      c.fillRect(p.x - 6, trolleyY + 2, 12, 3);
    }
    if (this.view.scale > 0.5) {
      c.fillStyle = COLORS.text;
      c.fillText(qc.id, p.x + 11, 30);
    }
    if (hot) this.ring(p.x, 24, 22, px, opts.selected === qc.id ? '#111' : '#f44747');
  }

  private drawRtg(rtg: RTG, t: number, px: number, opts: DrawOptions): void {
    const c = this.ctx;
    const p = motionAt(rtg.motion, t).p;
    const w = rtg.block.geom.width + GEOM.laneGap - 2;
    const top = rtg.block.geom.y0 - 2;
    c.fillStyle = STATE_COLORS[rtg.state];
    c.globalAlpha = 0.9;
    c.fillRect(p.x - 3, top, 1.6, w);
    c.fillRect(p.x + 1.4, top, 1.6, w);
    c.fillRect(p.x - 3, top, 6, 2);
    c.fillRect(p.x - 3, top + w - 2, 6, 2);
    c.globalAlpha = 1;
    if (this.view.scale > 0.8) {
      c.fillStyle = COLORS.text;
      c.fillText(rtg.id, p.x + 4, top + 1);
    }
    if (opts.selected === rtg.id || opts.highlight.has(rtg.id)) this.ring(p.x, top + w / 2, w / 2 + 4, px, opts.selected === rtg.id ? '#111' : '#f44747');
  }

  private drawTruck(tr: Truck, t: number, px: number, opts: DrawOptions): void {
    const c = this.ctx;
    const m = motionAt(tr.motion, t);
    // Map position and heading (the same as the sim's, except around a turned quay).
    const L = this.sim().layout;
    const p = drawn(L, m.p);
    const ahead = drawn(L, { x: m.p.x + Math.cos(m.heading), y: m.p.y + Math.sin(m.heading) });
    const heading = Math.atan2(ahead.y - p.y, ahead.x - p.x);
    c.save();
    c.translate(p.x, p.y);
    c.rotate(tr.state === 'driving' ? heading : 0);
    c.fillStyle = STATE_COLORS[tr.state];
    c.fillRect(-7, -2, 14, 4);
    c.fillStyle = '#1f2933';
    c.fillRect(4, -2, 3, 4); // cab
    if (tr.carrying) {
      const to = tr.carrying.to ? this.sim().visits.find((v) => v.id === tr.carrying!.to) : null;
      c.fillStyle = to ? to.color : '#8d99ae';
      c.fillRect(-6.5, -1.6, 10, 3.2);
    }
    c.restore();
    if (this.view.scale > 2.2) {
      c.fillStyle = COLORS.text;
      c.fillText(tr.id, p.x - 6, p.y + 3);
    }
    if (opts.selected === tr.id || opts.highlight.has(tr.id)) this.ring(p.x, p.y, 10, px, opts.selected === tr.id ? '#111' : '#f44747');
  }

  /** Moves per hour over the last 15 minutes, as a small tag above each machine. */
  private drawProductivity(t: number, px: number): void {
    const sim = this.sim();
    const c = this.ctx;
    const tag = (x: number, y: number, n: number, big: boolean) => {
      const text = `${Math.round(n)}`;
      c.font = `600 ${(big ? 11 : 9) * px}px system-ui, sans-serif`;
      const w = c.measureText(text).width + 4 * px;
      const h = (big ? 13 : 11) * px;
      c.fillStyle = n === 0 ? 'rgba(230,57,70,0.9)' : 'rgba(31,41,51,0.85)';
      c.fillRect(x - w / 2, y - h, w, h);
      c.fillStyle = '#fff';
      c.textBaseline = 'bottom';
      c.fillText(text, x - w / 2 + 2 * px, y - px);
    };
    for (const qc of sim.qcs) {
      const p = drawn(sim.layout, { x: motionAt(qc.motion, t).p.x, y: -58 });
      tag(p.x, p.y, sim.movesPerHour(qc), true);
    }
    for (const r of sim.rtgs) {
      const p = motionAt(r.motion, t).p;
      tag(p.x, r.block.geom.y0 - 3, sim.movesPerHour(r), false);
    }
    for (const tr of sim.trucks) {
      if (tr.parked && tr.state === 'idle') continue;
      const p = drawn(sim.layout, motionAt(tr.motion, t).p);
      tag(p.x, p.y - 3, sim.movesPerHour(tr), false);
    }
    c.textBaseline = 'top';
    c.font = `${Math.max(7, 11 * px)}px system-ui, sans-serif`;
  }

  /** Arrows from each waiting machine to what it waits for. Roots (not waiting themselves) get a red halo. */
  private drawLinks(opts: DrawOptions, px: number): void {
    const sim = this.sim();
    const c = this.ctx;
    const byId = new Map(sim.allEquipment().map((e) => [e.id, e]));
    const anchor = (e: Equipment) => {
      const p = sim.posOf(e);
      return drawn(sim.layout, e.kind === 'QC' ? { x: p.x, y: 24 } : e.kind === 'RTG' ? { x: p.x, y: (e as RTG).block.geom.rtgY } : p);
    };
    const roots = new Set<string>();
    for (const e of sim.allEquipment()) {
      if (e.state !== 'waiting' || !e.waitingFor) continue;
      const inChain = opts.highlight.has(e.id);
      if (!opts.showLinks && !inChain) continue;
      const b = byId.get(e.waitingFor);
      if (!b) continue;
      const a = anchor(e);
      const q = anchor(b);
      c.strokeStyle = inChain ? 'rgba(230,57,70,0.95)' : 'rgba(230,57,70,0.35)';
      c.lineWidth = (inChain ? 2.4 : 1.2) * px;
      c.beginPath();
      c.moveTo(a.x, a.y);
      c.lineTo(q.x, q.y);
      c.stroke();
      const ang = Math.atan2(q.y - a.y, q.x - a.x);
      const s = 6 * px;
      c.fillStyle = c.strokeStyle;
      c.beginPath();
      c.moveTo(q.x, q.y);
      c.lineTo(q.x - s * Math.cos(ang - 0.4), q.y - s * Math.sin(ang - 0.4));
      c.lineTo(q.x - s * Math.cos(ang + 0.4), q.y - s * Math.sin(ang + 0.4));
      c.fill();
      if (b.state !== 'waiting') roots.add(b.id);
    }
    for (const id of roots) {
      const b = byId.get(id)!;
      if (!STOPPED_STATES.includes(b.state)) continue;
      const p = anchor(b);
      c.fillStyle = 'rgba(230,57,70,0.18)';
      c.beginPath();
      c.arc(p.x, p.y, 14 * Math.max(1, px * 2), 0, Math.PI * 2);
      c.fill();
    }
  }
}
