// Every parameter of the simulation in one place. Times are in seconds unless the name says otherwise,
// distances in metres, speeds in metres per second.

export interface BreakdownSpec {
  /** Mean time between failures, in hours of simulated time. */
  mtbfH: number;
  /** Repair time range, in minutes. */
  mttrMin: [number, number];
}

export interface SimConfig {
  seed: number;

  // Quay
  berths: number;
  berthLength: number;
  qcsPerBerth: number;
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

  // Vessels and berth plan
  vesselCount: number;
  minMoves: number;
  maxMoves: number;
  meanInterArrivalH: number;
  /** How many later vessels the discharge of one vessel is spread over. */
  transshipSpread: number;

  // Shifts and alarms
  shiftH: number;
  handoverMin: number;
  orderAlarmMin: number;
  idleAlarmMin: number;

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

  berths: 3,
  berthLength: 380,
  qcsPerBerth: 3,
  trucksPerQc: 5,

  yardRows: 4,
  yardCols: 6,
  blockBays: 30,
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

  vesselCount: 14,
  minMoves: 100,
  maxMoves: 2000,
  meanInterArrivalH: 10,
  transshipSpread: 5,

  shiftH: 6,
  handoverMin: 10,
  orderAlarmMin: 10,
  idleAlarmMin: 15,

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
