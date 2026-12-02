// Terminal geometry: quay, berths, apron lane, back road, yard blocks, connector roads and a fuel station.
// x runs along the quay (left to right), y runs inland (water is at negative y).

import type { SimConfig } from './config.ts';

export interface Point {
  x: number;
  y: number;
}

export interface BerthGeom {
  id: string;
  index: number;
  x0: number;
  x1: number;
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

  const connectors: number[] = [];
  for (let c = 0; c <= cfg.yardCols; c++) connectors.push(GEOM.blockGapX / 2 + c * pitchX);

  const blocks: BlockGeom[] = [];
  const lanes: number[] = [GEOM.apronLaneY, GEOM.backRoadY];
  for (let r = 0; r < cfg.yardRows; r++) {
    const y0 = GEOM.yardY0 + r * pitchY;
    const laneY = y0 + blockWidth + GEOM.laneGap / 2;
    lanes.push(laneY);
    for (let c = 0; c < cfg.yardCols; c++) {
      const x0 = GEOM.blockGapX + c * pitchX;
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

  const width = connectors[connectors.length - 1] + GEOM.blockGapX / 2;
  const quayLength = cfg.berths * cfg.berthLength;
  const quayX0 = Math.max(20, (width - quayLength) / 2);
  const berths: BerthGeom[] = [];
  for (let i = 0; i < cfg.berths; i++) {
    const x0 = quayX0 + i * cfg.berthLength;
    berths.push({ id: `BERTH${i + 1}`, index: i, x0, x1: x0 + cfg.berthLength });
  }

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
    blocks,
    fuelStation: { x: width - 8, y: GEOM.backRoadY },
    quayX0,
    quayX1: quayX0 + quayLength,
  };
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
