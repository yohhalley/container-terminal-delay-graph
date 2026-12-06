// Three scenarios, each a set of changes to DEFAULT_CONFIG. The seed and blocks per RTG are chosen in the
// app on top of them.

import { DEFAULT_CONFIG, type SimConfig } from './config.ts';

export interface Scenario {
  id: string;
  name: string;
  description: string;
  overrides: Partial<SimConfig>;
}

const d = DEFAULT_CONFIG;

export const SCENARIOS: Scenario[] = [
  {
    id: 'grounded',
    name: 'Grounded',
    description: 'The default terminal: 12 weekly services, about half the vessels on time, breakdowns every 30 to 60 operating hours per machine.',
    overrides: {},
  },
  {
    id: 'overlap',
    name: 'Stress: berth overlap',
    description: 'All 14 services call, with bigger exchanges and more late arrivals, so all three berths work at once for long stretches and the yard is shared by three vessels. 15% of transshipment boxes go to a vessel already alongside.',
    overrides: {
      services: 14,
      minMoves: 600,
      maxMoves: 2200,
      delay: { onTime: 0.4, late: 0.45, lateH: [2, 12], veryLateH: [12, 30] },
      hotTransship: { share: 0.15, minH: 10 },
    },
  },
  {
    id: 'heavy',
    name: 'Stress: heavy disruption',
    description: 'Machines break down twice as often and take longer to repair, trucks burn fuel faster, a third of the vessels are very late, storms come twice as often and 40% of stowage plans are wrong.',
    overrides: {
      breakdown: {
        qc: { mtbfH: d.breakdown.qc.mtbfH / 2, mttrMin: [45, 150] },
        truck: { mtbfH: d.breakdown.truck.mtbfH / 2, mttrMin: [30, 75] },
        rtg: { mtbfH: d.breakdown.rtg.mtbfH / 2, mttrMin: [45, 120] },
      },
      truckFuelKm: 40,
      rtgFuelMoves: 250,
      weather: { ...d.weather, stormsPerWeek: 3 },
      vesselPlan: { ...d.vesselPlan, badShare: 0.4 },
      delay: { onTime: 0.4, late: 0.27, lateH: [2, 12], veryLateH: [12, 36] },
    },
  },
];

export interface TerminalLayout {
  id: string;
  name: string;
  description: string;
  overrides: Partial<SimConfig>;
  /** More quay cranes call for more services: 14/9 keeps anchorage waits and alarms per QC close to the classic layout's (seeds 7, 11 and 23). */
  servicesScale: number;
}

export const LAYOUTS: TerminalLayout[] = [
  {
    id: 'classic',
    name: 'Classic',
    description: 'One straight quay with 3 berths and 9 QCs, a yard of 4 x 6 blocks.',
    overrides: {},
    servicesScale: 1,
  },
  {
    id: 'valencia',
    name: 'Valencia',
    description:
      'Shaped like APM Terminals Valencia: a long strip about 370 m deep, with a main quay of 1.5 km along its west side (3 berths, 9 QCs) and, at the southern tip, a 380 m quay turned back inland on a diagonal (1 berth, 5 QCs). The yard is 8 blocks deep in 6 sections, cut on the diagonal at its south end. No gate or rail yet.',
    overrides: {
      quays: [
        // Drawn as on a map with the water to the north: the southern tip at the left, so the south quay comes first.
        { name: 'South quay', qcs: [5], berthLength: 380, turnDeg: 132 },
        { name: 'Main quay', qcs: [3, 3, 3], berthLength: 500, turnDeg: 0 },
      ],
      yardRows: 8,
      yardCols: 6,
      // Longer blocks, so the six sections run the length of the 1.5 km quay.
      blockBays: 33,
    },
    servicesScale: 14 / 9,
  },
];

export function layoutById(id: string | null | undefined): TerminalLayout {
  return LAYOUTS.find((l) => l.id === id) ?? LAYOUTS[0];
}

export function scenarioById(id: string | null | undefined): Scenario {
  return SCENARIOS.find((s) => s.id === id) ?? SCENARIOS[0];
}

/** The configuration for a scenario, seed, blocks per RTG and terminal layout. */
export function scenarioConfig(id: string, seed: number, blocksPerRtg: number, layout = 'classic'): Partial<SimConfig> {
  const s = scenarioById(id);
  const l = layoutById(layout);
  const services = Math.round((s.overrides.services ?? d.services) * l.servicesScale);
  return { ...s.overrides, ...l.overrides, ...(l.servicesScale !== 1 ? { services } : {}), scenario: s.id, layout: l.id, seed, blocksPerRtg };
}

/** The key of a run, used to keep the agent's memory per run. Grounded on the classic layout keeps the old "seed/bpr" key. */
export function runKey(id: string, seed: number, blocksPerRtg: number, layout = 'classic'): string {
  const s = scenarioById(id).id;
  const base = s === 'grounded' ? `${seed}/${blocksPerRtg}` : `${s}/${seed}/${blocksPerRtg}`;
  const l = layoutById(layout).id;
  return l === 'classic' ? base : `${l}/${base}`;
}
