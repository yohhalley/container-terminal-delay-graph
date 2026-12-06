// Terminal geometry: quay, berths, apron lane, back road, yard blocks, connector roads and a fuel station.
// x runs along the quay (left to right), y runs inland (water is at negative y).

import { quaysOf, type QuaySpec, type SimConfig } from './config.ts';

export interface Point {
  x: number;
  y: number;
}

export interface BerthGeom {
  id: string;
  index: number;
  x0: number;
  x1: number;
  /** Index of its quay in cfg.quays, and how many QCs work it. */
  quay: number;
  qcs: number;
}

export interface QuayGeom {
  name: string;
  x0: number;
  x1: number;
  turnDeg: number;
}

/**
 * A quay turned back inland at one end of the main quay (Valencia's south quay). The sim keeps it on the quay
 * line: past the main quay's end xc (side +1) or before its start (side -1). The map draws the stretch from xc
 * to xEnd as a corner bent around a centre inland, and the turned quay beyond it as a rotation by phi (radians,
 * towards inland). Distances along the quay stay the sim's, except in the corner, where inner lanes are drawn
 * shorter.
 */
export interface Bend {
  side: 1 | -1;
  xc: number;
  R: number;
  phi: number;
  /** End of the corner: xc + side * R * phi. */
  xEnd: number;
  /** Far end of the turned quay along the quay line (sim x). */
  xFar: number;
}

export interface BlockGeom {
  id: string;
  row: number;
  col: number;
  x0: number;
  y0: number;
  length: number;
  width: number;
  bays: number;
  bayLength: number;
  /** y of the truck lane beside the block, where trucks wait for the RTG. */
  laneY: number;
  /** y of the RTG's centre line. */
  rtgY: number;
}

export interface Layout {
  width: number;
  height: number;
  waterY: number;
  quayY: number;
  apronLaneY: number;
  backRoadY: number;
  /** x of the vertical roads that join every horizontal lane. */
  connectors: number[];
  /** y of every horizontal lane, apron first. */
  lanes: number[];
  berths: BerthGeom[];
  quays: QuayGeom[];
  bend: Bend | null;
  /** x where each lane of `lanes` starts and ends (the yard is cut on the diagonal beside a turned quay). */
  laneStarts: number[];
  laneEnds: number[];
  /** Map extent, in drawn coordinates. */
  bounds: { x0: number; y0: number; x1: number; y1: number };
  blocks: BlockGeom[];
  fuelStation: Point;
  quayX0: number;
  quayX1: number;
}

export const GEOM = {
  bayLength: 6.5,
  rowWidth: 2.6,
  vesselBay: 13, // one 40 ft bay on a vessel
  vesselBeam: 42,
  blockGapX: 30,
  laneGap: 14,
  rowGap: 6,
  apronLaneY: 26,
  backRoadY: 64,
  yardY0: 86,
};

/** Depth inland of a quay's apron and back road, kept clear of yard blocks. */
const QUAY_BAND = GEOM.backRoadY + 22;

export function buildLayout(cfg: SimConfig): Layout {
  const blockLength = cfg.blockBays * GEOM.bayLength;
  const blockWidth = cfg.blockRows * GEOM.rowWidth;
  const pitchX = blockLength + GEOM.blockGapX;
  const pitchY = blockWidth + GEOM.laneGap + GEOM.rowGap;
  const quaySpecs = quaysOf(cfg);
  // A turned quay at either end: first in cfg.quays turns at the main quay's start (drawn at the left), last at its end.
  const first = quaySpecs[0];
  const last = quaySpecs[quaySpecs.length - 1];
  const turned = quaySpecs.length > 1 ? (first.turnDeg ? first : last.turnDeg ? last : null) : null;
  const side: 1 | -1 = turned === first ? -1 : 1;
  const bl = (q: QuaySpec) => q.berthLength ?? cfg.berthLength;

  // Quays and berths along the quay line, with a corner of R * phi metres between the turned quay and the rest.
  const R = QUAY_BAND - 6;
  const phi = turned ? (turned.turnDeg * Math.PI) / 180 : 0;
  const straight = quaySpecs.filter((q) => q !== turned);
  const straightLength = straight.reduce((a, q) => a + q.qcs.length * bl(q), 0);
  const yardWidth = GEOM.blockGapX + cfg.yardCols * pitchX;
  const quayX0 = turned ? 20 : Math.max(20, (yardWidth - straightLength) / 2);
  const berths: BerthGeom[] = [];
  const quays: QuayGeom[] = [];
  let x = quayX0;
  let xc = 0;
  quaySpecs.forEach((q, qi) => {
    if (q === turned && side === 1) {
      xc = x;
      x += R * phi + 10;
    }
    const qx0 = x;
    for (const n of q.qcs) {
      berths.push({ id: `BERTH${berths.length + 1}`, index: berths.length, x0: x, x1: x + bl(q), quay: qi, qcs: n });
      x += bl(q);
    }
    quays.push({ name: q.name, x0: qx0, x1: x, turnDeg: q === turned ? q.turnDeg : 0 });
    if (q === turned && side === -1) {
      x += 10 + R * phi;
      xc = x;
    }
  });
  const quayX1 = x;
  const b: Bend | null = turned ? { side, xc, R, phi, xEnd: xc + side * R * phi, xFar: side === 1 ? quayX1 : quayX0 } : null;
  // The straight quays' stretch of the quay line, which the yard sits behind.
  const mainX0 = b && side === -1 ? b.xc : quayX0;
  const mainX1 = b && side === 1 ? b.xc : quayX1;

  // Beside a turned quay the yard stays clear of its apron band: at depth y, x beyond cut(y) is off limits
  // (side +1: x above it; side -1: x below it).
  const cut = (y: number): number => {
    if (!b) return side * Infinity;
    const q = drawnBend(b, { x: b.xEnd, y: QUAY_BAND });
    const dx = (side * Math.cos(phi)) / Math.sin(phi); // along the turned quay, x per y
    const c = q.x + (y - q.y) * dx;
    return side === 1 ? Math.min(b.xc, c) : Math.max(b.xc, c);
  };

  // The yard spans the main quay from its far end; with the turn at the start, mirror that placement.
  const yardX = b && side === -1 ? b.xc + (quayX0 + straightLength - yardWidth) : 0;
  const connectors: number[] = [];
  for (let c = 0; c <= cfg.yardCols; c++) connectors.push(yardX + GEOM.blockGapX / 2 + c * pitchX);
  const blocks: BlockGeom[] = [];
  const lanes: number[] = [GEOM.apronLaneY, GEOM.backRoadY];
  const quayRoad0 = b ? Math.min(mainX0, connectors[0]) : connectors[0];
  const quayRoad1 = b ? Math.max(mainX1, connectors[connectors.length - 1]) : connectors[connectors.length - 1];
  const laneStarts: number[] = [quayRoad0, quayRoad0];
  const laneEnds: number[] = [quayRoad1, quayRoad1];
  for (let r = 0; r < cfg.yardRows; r++) {
    const y0 = GEOM.yardY0 + r * pitchY;
    const laneY = y0 + blockWidth + GEOM.laneGap / 2;
    const limit = cut(laneY + GEOM.laneGap / 2) - side * 8;
    lanes.push(laneY);
    let start = Infinity;
    let end = -Infinity;
    for (let c = 0; c < cfg.yardCols; c++) {
      const full0 = yardX + GEOM.blockGapX + c * pitchX;
      const full1 = full0 + blockLength;
      // Shortened on the side of the turned quay.
      const bays = Math.min(cfg.blockBays, Math.floor((side === 1 ? limit - full0 : full1 - limit) / GEOM.bayLength));
      if (bays < 8) continue; // too short a stub beside the diagonal
      const x0 = side === 1 ? full0 : full1 - bays * GEOM.bayLength;
      blocks.push({
        id: `B${String.fromCharCode(65 + r)}${c + 1}`,
        row: r,
        col: c,
        x0,
        y0,
        length: bays * GEOM.bayLength,
        width: blockWidth,
        bays,
        bayLength: GEOM.bayLength,
        laneY,
        rtgY: y0 + blockWidth / 2 + GEOM.laneGap / 4,
      });
      start = Math.min(start, x0 - GEOM.blockGapX / 2);
      end = Math.max(end, x0 + bays * GEOM.bayLength + GEOM.blockGapX / 2);
    }
    laneStarts.push(start);
    laneEnds.push(end);
  }
  // Connectors (roads across the rows) only where every lane reaches.
  const from = Math.max(...laneStarts);
  const to = Math.min(...laneEnds);
  const usable = connectors.filter((cx) => cx >= from - 0.5 && cx <= to + 0.5);

  const height = GEOM.yardY0 + cfg.yardRows * pitchY + 10;
  const width = b ? Math.max(mainX1, connectors[connectors.length - 1] + GEOM.blockGapX / 2) : connectors[connectors.length - 1] + GEOM.blockGapX / 2;
  const L: Layout = {
    width,
    height,
    waterY: -140,
    quayY: 0,
    apronLaneY: GEOM.apronLaneY,
    backRoadY: GEOM.backRoadY,
    connectors: usable,
    lanes,
    laneStarts,
    laneEnds,
    berths,
    quays,
    bend: b,
    blocks,
    // The fuel station sits at the end of the back road away from a turned quay.
    fuelStation: b && side === 1 ? { x: 60, y: GEOM.backRoadY } : { x: width - 8, y: GEOM.backRoadY },
    quayX0,
    quayX1,
    bounds: { x0: 0, y0: -125, x1: width, y1: height },
  };
  if (b) {
    const pts = [
      drawn(L, { x: b.xFar + side * 20, y: -140 }),
      drawn(L, { x: b.xFar + side * 20, y: QUAY_BAND }),
      drawn(L, { x: b.xEnd, y: -140 }),
      drawn(L, { x: b.xc, y: -125 }),
      { x: mainX0, y: -125 },
      { x: width, y: height },
    ];
    // Room for the turned quay's name, off its edge.
    L.bounds = {
      x0: Math.min(...pts.map((p) => p.x)) - (side === -1 ? 90 : 0),
      y0: Math.min(...pts.map((p) => p.y)),
      x1: Math.max(...pts.map((p) => p.x)) + (side === 1 ? 90 : 0),
      y1: Math.max(...pts.map((p) => p.y)),
    };
  }
  return L;
}

/** Drawn position of a sim point at or past the corner of a turned quay (worked out for side +1, then mirrored). */
function drawnBend(b: Bend, p: Point): Point {
  const xp = b.xc + b.side * (p.x - b.xc);
  const end = b.xc + b.R * b.phi;
  const rho = b.R - p.y;
  const a = Math.min(b.phi, (xp - b.xc) / b.R);
  const past = Math.max(0, xp - end);
  const x = b.xc + rho * Math.sin(a) + past * Math.cos(b.phi);
  return { x: b.xc + b.side * (x - b.xc), y: b.R - rho * Math.cos(a) + past * Math.sin(b.phi) };
}

/** Where a sim point is drawn on the map: past the main quay's end, round the corner and along the turned quay. */
export function drawn(L: Layout, p: Point): Point {
  if (!L.bend || L.bend.side * (p.x - L.bend.xc) <= 0) return p;
  return drawnBend(L.bend, p);
}

/**
 * The turned quay's drawing as an affine map (a, b, c, d, e, f as in canvas transform): sim x beyond xEnd is
 * drawn at (a x + c y + e, b x + d y + f). A rotation either way, so text stays readable.
 */
export function turnedTransform(b: Bend): [number, number, number, number, number, number] {
  const cos = Math.cos(b.phi);
  const sin = Math.sin(b.phi);
  const end = b.xc + b.R * b.phi;
  const t: [number, number, number, number, number, number] = [cos, sin, -sin, cos, b.xc + b.R * sin - end * cos, b.R - b.R * cos - end * sin];
  if (b.side === 1) return t;
  // Mirror about x = xc on both sides: M T M, with M(x) = 2 xc - x.
  const [a, bb, c, d, e, f] = t;
  return [a, -bb, -c, d, 2 * b.xc * (1 - a) - e, 2 * bb * b.xc + f];
}

/** x of the middle of a bay in a block. */
export function bayX(b: BlockGeom, bay: number): number {
  return b.x0 + (bay + 0.5) * b.bayLength;
}

/**
 * Route along the road network between two points that each sit on a horizontal lane.
 * Same lane: straight. Otherwise: along the lane to the best connector, across, then along the other lane.
 */
export function route(layout: Layout, from: Point, to: Point): Point[] {
  if (Math.abs(from.y - to.y) < 0.5) return [from, to];
  let best = layout.connectors[0];
  let bestD = Infinity;
  for (const cx of layout.connectors) {
    const d = Math.abs(from.x - cx) + Math.abs(cx - to.x);
    if (d < bestD) {
      bestD = d;
      best = cx;
    }
  }
  return [from, { x: best, y: from.y }, { x: best, y: to.y }, to];
}

export function pathLength(pts: Point[]): number {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  return d;
}

/** A movement along a polyline at constant speed, started at t0. */
export interface Motion {
  pts: Point[];
  cum: number[];
  t0: number;
  t1: number;
}

export function makeMotion(pts: Point[], t0: number, speed: number, minDuration = 0): Motion {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  const dur = Math.max(minDuration, cum[cum.length - 1] / speed);
  return { pts, cum, t0, t1: t0 + dur };
}

/** Position and heading (radians) of a motion at time t. */
export function motionAt(m: Motion, t: number): { p: Point; heading: number } {
  const total = m.cum[m.cum.length - 1];
  if (m.pts.length < 2 || total === 0) return { p: m.pts[m.pts.length - 1], heading: 0 };
  const f = m.t1 > m.t0 ? Math.min(1, Math.max(0, (t - m.t0) / (m.t1 - m.t0))) : 1;
  const d = f * total;
  let i = 1;
  while (i < m.cum.length - 1 && m.cum[i] < d) i++;
  const a = m.pts[i - 1];
  const b = m.pts[i];
  const seg = m.cum[i] - m.cum[i - 1] || 1;
  const k = (d - m.cum[i - 1]) / seg;
  return { p: { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k }, heading: Math.atan2(b.y - a.y, b.x - a.x) };
}
