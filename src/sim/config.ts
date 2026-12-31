// Every parameter of the simulation in one place. Times are in seconds unless the name says otherwise,
// distances in metres, speeds in metres per second.

import { TODAY_POLICY, type PolicyConfig } from './params.ts';
import type { WeightClass } from './cargo.ts';

export interface AlarmConfig {
  /** Vessel at risk: forecast finish beyond its planned berth stay by this much, then each further step of it. */
  vesselRiskMin: number;
  /** QC starved: a working QC's moves per hour below this share of plannedQcMovesPerHour over qcStarvedWindowMin. */
  qcStarvedShare: number;
  qcStarvedWindowMin: number;
  /** QC idle: a QC with work completed nothing for this long. Trucks and RTGs waiting their turn raise no alarm. */
  qcIdleMin: number;
  /** Yard hotspot: this many trucks queued at one RTG, each for at least hotspotMin. */
  hotspotTrucks: number;
  hotspotMin: number;
  /** Yard productivity: crewed RTGs average under this many moves per hour over the last hour, while vessels work. */
  yardMovesPerRtgHour: number;
  /** Slow order: open longer than this percentile of the same kind of order over the last orderWindowH, and never under orderFloorMin. */
  orderPercentile: number;
  orderWindowH: number;
  orderFloorMin: number;
  /** A warning still active after this long becomes an alarm (yard hotspot, QC starved). */
  escalateMin: number;
  /** Vessel at risk is a warning until the forecast is this many hours past its planned stay, then an alarm. */
  vesselAlarmH: number;
  /** The same alarm on the same target, raised again within this long of clearing, reopens the old one. */
  reopenMin: number;
}

export interface BreakdownSpec {
  /** Mean time between failures, in hours of simulated time. */
  mtbfH: number;
  /** Repair time range, in minutes. */
  mttrMin: [number, number];
}

/** A quay: its berths, in order along it, and how many QCs work each berth. */
export interface QuaySpec {
  name: string;
  /** QCs at each berth of this quay. */
  qcs: number[];
  /** Length of each of its berths, in metres; cfg.berthLength when left out. */
  berthLength?: number;
  /**
   * Turned back inland from the main quay by this many degrees, at a rounded corner (the short quay
   * turns about 132° from the main quay at the terminal's southern tip). Only the first quay (turning at the
   * main quay's start, drawn at the left) or the last (at its end) can turn. The sim keeps every quay on one
   * line along x; the map draws the turn.
   */
  turnDeg: number;
}

export interface SimConfig {
  seed: number;
  /** Scenario id (scenarios.ts), kept so a run knows which one it is. */
  scenario: string;

  // Quay
  berths: number;
  berthLength: number;
  qcsPerBerth: number;
  /** Quays and QCs per berth. Null: one straight quay of `berths` berths with `qcsPerBerth` QCs each. */
  quays: QuaySpec[] | null;
  trucksPerQc: number;

  // Yard
  yardRows: number;
  yardCols: number;
  blockBays: number;
  blockRows: number;
  blockTiers: number;
  /** Share of each block that is already full of unrelated boxes at the start. */
  initialFill: number;
  /** How many neighbouring blocks in a row share one RTG. */
  blocksPerRtg: number;

  // Equipment speeds and handling times
  truckSpeed: number;
  rtgSpeed: number;
  rtgBlockChangeS: number;
  qcGantrySpeed: number;
  qcHoistS: [number, number];
  qcSetS: [number, number];
  rtgHandleS: [number, number];

  // Weekly services and berth plan
  services: number;
  weeks: number;
  /** Discharge per call of a service, before the per-call variation. */
  minMoves: number;
  maxMoves: number;
  /** Planned quay moves per week for the whole terminal (discharge plus load). Scales every service's cargo to it; null keeps the cargo as drawn. */
  weeklyMoves: number | null;
  /** Week-to-week variation of each matrix cell, as a share (0.15 = plus or minus 15%). */
  callVariation: number;
  /** A box needs at least this long in the yard between its two vessels. */
  connectionH: number;
  /**
   * Hot transshipment: this share of a call's boxes for another service go to that service's vessel already
   * alongside (berthed before it, leaving at least minH after it arrives), instead of its next call. Those
   * vessels work together, and a delay discharging one can hold up the other's loading.
   */
  hotTransship: { share: number; minH: number };
  /**
   * What the terminal does about a long breakdown ("Try the fix"). Off by default: the plain run is the
   * baseline. qcCover: the other QCs on the vessel spread over the broken QC's bays, joined by an idle QC
   * from the next berth if there is one (each shifts along the quay towards the gap). rtgCover: the broken
   * RTG's blocks go to a spare RTG (spareRtgs, with a standby gang) or the nearest RTG with a gang.
   * Applied to breakdowns of at least minRepairMin, or only to the stoppage ids in `only`, and only to
   * breakdowns starting inside `window` [from, to) when it is set (the shift report: "a spare RTG this shift").
   * "Act from now" (whatif.ts tryFixNow): `coverAt` starts the cover at that time instead of when the machine
   * broke (a decision taken later, plus the time to set it up), and `repairS` replaces the repair time of the
   * breakdowns in `only` with a duration estimated from what is known now, in both runs being compared.
   */
  fixes: { qcCover: boolean; rtgCover: boolean; spareRtgs: number; minRepairMin: number; only: string[] | null; window?: [number, number] | null; coverAt?: number; repairS?: number };
  /**
   * Yard blocks closed for maintenance (a what-if, see whatif.ts tryClosure): from `from` to `to` (sim seconds)
   * no new box is stacked there and no box is picked from there. Moves already under way finish. Empty by default.
   */
  closures: { block: string; from: number; to: number }[];
  /**
   * Replays the same disruptions with different operational luck (handling times, slot choice): 0 is the run
   * itself. What-ifs average over a few of these, since one decision changed shifts every later draw a little.
   */
  opsSeed: number;
  /** Planned QC moves per hour, used to size each service's berth window. */
  plannedQcMovesPerHour: number;
  /** Planned RTG moves per hour, used to say how many gangs the yard's work needs. */
  plannedRtgMovesPerHour: number;
  /** Arrival delays: share on time (within an hour), share a few hours late, the rest very late. */
  delay: { onTime: number; late: number; lateH: [number, number]; veryLateH: [number, number] };
  /** A vessel still waiting for cargo leaves this long after its planned departure; the rest rolls to the next call. */
  cutoffGraceH: number;

  // Shifts, crews and alarms
  shiftH: number;
  /**
   * Crews ordered per shift. rtgGangs: RTG gangs ordered for each shift of the day (00-06, 06-12, …); an RTG
   * without a gang stands still and its blocks are covered by the nearest RTG with one. Each gang and each truck
   * driver turns up with the given probability (their own stream per shift). Gang counts are for a fleet of 12
   * RTGs and scale with the fleet. With perQc, the order follows the workload instead: this many truck drivers and
   * RTG gangs for each QC expected to work in the shift, up to the fleet.
   */
  crews: { rtgGangs: number[]; gangShowUp: number; driverShowUp: number; perQc?: { trucks: number; rtgs: number } | null };
  handoverMin: number;
  /** Alarms. See checkAlarms in terminal.ts. */
  alarms: AlarmConfig;

  /** Storms: QCs stop while the wind is over their limit. Drawn per week from their own stream. */
  weather: { stormsPerWeek: number; durationH: [number, number]; windKph: [number, number] };
  /** Stowage plans: a share of calls has a bad plan, with more boxes to dig out (restow) and stuck twistlocks. */
  vesselPlan: {
    badShare: number;
    /** Share of a call's boxes that need restows, for a good and a bad plan. */
    restow: [number, number];
    /** Share of a call's discharged boxes with a jammed twistlock, for a good and a bad plan. */
    twistlock: [number, number];
    twistlockMin: [number, number];
  };

  /** Yard and dispatch rules, their parameters and the changes made to them (params.ts, policy.ts). */
  policy: PolicyConfig;
  /**
   * Cargo mix by weight class (shares, an assumption) and the RTG time to move one box out of the way.
   * Only used with policy.stacks.
   */
  cargo: { mix: Record<WeightClass, number>; rehandleS: number };

  // Breakdowns and fuel
  breakdown: { qc: BreakdownSpec; truck: BreakdownSpec; rtg: BreakdownSpec };
  truckFuelKm: number;
  truckRefuelMin: [number, number];
  rtgFuelMoves: number;
  rtgRefuelMin: [number, number];
  refuelBelow: number;
}

export const DEFAULT_CONFIG: SimConfig = {
  seed: 7,
  scenario: 'grounded',

  berths: 3,
  berthLength: 380,
  qcsPerBerth: 3,
  quays: [
    // Drawn as on a map with the water to the north: the southern tip at the left, so the south quay comes first.
    { name: 'South quay', qcs: [5], berthLength: 380, turnDeg: 132 },
    { name: 'Main quay', qcs: [3, 3, 3], berthLength: 500, turnDeg: 0 },
  ],
  trucksPerQc: 5,

  yardRows: 8,
  yardCols: 6,
  // Long blocks, so the six sections run the length of the 1.5 km quay.
  blockBays: 33,
  blockRows: 6,
  blockTiers: 5,
  initialFill: 0.3,
  blocksPerRtg: 2,

  truckSpeed: 6,
  rtgSpeed: 2.0,
  rtgBlockChangeS: 180,
  qcGantrySpeed: 0.7,
  qcHoistS: [40, 70],
  qcSetS: [18, 32],
  rtgHandleS: [45, 75],

  services: 19,
  weeks: 3,
  minMoves: 100,
  maxMoves: 2000,
  weeklyMoves: null,
  callVariation: 0.15,
  connectionH: 8,
  hotTransship: { share: 0.05, minH: 10 },
  fixes: { qcCover: false, rtgCover: false, spareRtgs: 0, minRepairMin: 30, only: null },
  closures: [],
  opsSeed: 0,
  plannedQcMovesPerHour: 25,
  plannedRtgMovesPerHour: 10,
  delay: { onTime: 0.55, late: 0.33, lateH: [2, 12], veryLateH: [12, 36] },
  cutoffGraceH: 2,

  shiftH: 6,
  handoverMin: 10,
  alarms: {
    vesselRiskMin: 30,
    qcStarvedShare: 0.5,
    qcStarvedWindowMin: 30,
    qcIdleMin: 15,
    hotspotTrucks: 4,
    hotspotMin: 5,
    orderPercentile: 0.95,
    orderWindowH: 2,
    orderFloorMin: 10,
    yardMovesPerRtgHour: 5,
    escalateMin: 30,
    vesselAlarmH: 2,
    reopenMin: 30,
  },
  crews: { rtgGangs: [10, 12, 12, 11], gangShowUp: 0.95, driverShowUp: 0.97 },

  weather: { stormsPerWeek: 1.5, durationH: [1.5, 5], windKph: [55, 80] },
  vesselPlan: { badShare: 0.2, restow: [0.004, 0.06], twistlock: [0.002, 0.012], twistlockMin: [5, 20] },

  policy: TODAY_POLICY,
  cargo: { mix: { E: 0.2, L: 0.2, M: 0.35, H: 0.25 }, rehandleS: 90 },

  breakdown: {
    qc: { mtbfH: 60, mttrMin: [30, 120] },
    truck: { mtbfH: 30, mttrMin: [20, 60] },
    rtg: { mtbfH: 45, mttrMin: [30, 90] },
  },
  truckFuelKm: 60,
  truckRefuelMin: [8, 15],
  rtgFuelMoves: 350,
  rtgRefuelMin: [15, 25],
  refuelBelow: 0.12,
};

/** Small seeded random generator (mulberry32), so the same seed gives the same run. */
export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(a: number, b: number): number {
    return a + (b - a) * this.next();
  }
  int(a: number, b: number): number {
    return Math.floor(this.range(a, b + 1));
  }
  pick<T>(xs: T[]): T {
    return xs[Math.floor(this.next() * xs.length)];
  }
  /** Exponential sample with the given mean. */
  exp(mean: number): number {
    return -Math.log(1 - this.next()) * mean;
  }
  shuffle<T>(xs: T[]): T[] {
    for (let i = xs.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      [xs[i], xs[j]] = [xs[j], xs[i]];
    }
    return xs;
  }
}

/** The quays of a configuration, with the plain one-quay layout spelled out. */
export function quaysOf(cfg: SimConfig): QuaySpec[] {
  return cfg.quays ?? [{ name: 'Quay', qcs: new Array<number>(cfg.berths).fill(cfg.qcsPerBerth), turnDeg: 0 }];
}

/** Average QCs per berth, used to size berth windows and planned productivity. */
export function avgQcsPerBerth(cfg: SimConfig): number {
  const q = quaysOf(cfg).flatMap((x) => x.qcs);
  return q.reduce((a, b) => a + b, 0) / Math.max(1, q.length);
}
