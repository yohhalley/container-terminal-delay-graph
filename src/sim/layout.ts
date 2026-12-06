// Terminal geometry: quay, berths, apron lane, back road, yard blocks, connector roads and a fuel station.
// x runs along the quay (left to right), y runs inland (water is at negative y).

import { quaysOf, type SimConfig } from './config.ts';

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
  angleDeg: number;
}

/**
 * A quay drawn turned towards the water. The sim keeps it on the same line as the others (x < joinX); the
 * map shears that part, y' = y + slope * (x - joinX), so roads stay joined at joinX.
 */
export interface Tilt {
  joinX: number;
  slope: number;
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
  tilt: Tilt | null;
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

export function buildLayout(cfg: SimConfig): Layout {
  const blockLength = cfg.blockBays * GEOM.bayLength;
  const blockWidth = cfg.blockRows * GEOM.rowWidth;
  const pitchX = blockLength + GEOM.blockGapX;
  const pitchY = blockWidth + GEOM.laneGap + GEOM.rowGap;
  const quaySpecs = quaysOf(cfg);
  // A turned first quay sits to the left of the yard; the straight quays start where the yard does.
  const turned = quaySpecs.length > 1 && quaySpecs[0].angleDeg !== 0 ? quaySpecs[0] : null;
  const turnedLength = turned ? turned.qcs.length * cfg.berthLength : 0;
  const yardX = turned ? 20 + turnedLength + 40 : 0;

  const connectors: number[] = [];
  for (let c = 0; c <= cfg.yardCols; c++) connectors.push(yardX + GEOM.blockGapX / 2 + c * pitchX);

  const blocks: BlockGeom[] = [];
  const lanes: number[] = [GEOM.apronLaneY, GEOM.backRoadY];
  for (let r = 0; r < cfg.yardRows; r++) {
    const y0 = GEOM.yardY0 + r * pitchY;
    const laneY = y0 + blockWidth + GEOM.laneGap / 2;
    lanes.push(laneY);
    for (let c = 0; c < cfg.yardCols; c++) {
      const x0 = yardX + GEOM.blockGapX + c * pitchX;
      blocks.push({
        id: `B${String.fromCharCode(65 + r)}${c + 1}`,
        row: r,
        col: c,
        x0,
        y0,
        length: blockLength,
        width: blockWidth,
        bays: cfg.blockBays,
        bayLength: GEOM.bayLength,
        laneY,
        rtgY: y0 + blockWidth / 2 + GEOM.laneGap / 4,
      });
    }
  }

  const nBerths = quaySpecs.reduce((a, q) => a + q.qcs.length, 0);
  const quayLength = nBerths * cfg.berthLength;
  const width = Math.max(connectors[connectors.length - 1] + GEOM.blockGapX / 2, turned ? connectors[0] - turnedLength + quayLength + 20 : 0);
  const quayX0 = turned ? connectors[0] - turnedLength : Math.max(20, (width - quayLength) / 2);
  const berths: BerthGeom[] = [];
  const quays: QuayGeom[] = [];
  let x = quayX0;
  quaySpecs.forEach((q, qi) => {
    const qx0 = x;
    for (const n of q.qcs) {
      berths.push({ id: `BERTH${berths.length + 1}`, index: berths.length, x0: x, x1: x + cfg.berthLength, quay: qi, qcs: n });
      x += cfg.berthLength;
    }
    quays.push({ name: q.name, x0: qx0, x1: x, angleDeg: qi === 0 && turned ? q.angleDeg : 0 });
  });

  const height = GEOM.yardY0 + cfg.yardRows * pitchY + 10;
  return {
    width,
    height,
    waterY: -140,
    quayY: 0,
    apronLaneY: GEOM.apronLaneY,
    backRoadY: GEOM.backRoadY,
    connectors,
    lanes,
    berths,
    quays,
    tilt: turned ? { joinX: connectors[0], slope: Math.tan((turned.angleDeg * Math.PI) / 180) } : null,
    blocks,
    fuelStation: { x: width - 8, y: GEOM.backRoadY },
    quayX0,
    quayX1: quayX0 + quayLength,
  };
}

/** Where a sim point is drawn: points on a turned quay are sheared up towards the water. */
export function drawn(L: Layout, p: Point): Point {
  if (!L.tilt || p.x >= L.tilt.joinX) return p;
  return { x: p.x, y: p.y + L.tilt.slope * (p.x - L.tilt.joinX) };
}

/** The sim point drawn at a map point (the inverse of drawn). */
export function undrawn(L: Layout, p: Point): Point {
  if (!L.tilt || p.x >= L.tilt.joinX) return p;
  return { x: p.x, y: p.y - L.tilt.slope * (p.x - L.tilt.joinX) };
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
