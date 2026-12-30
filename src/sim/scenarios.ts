// Three traffic levels (called scenarios in the code and in ?scenario= links), each a set of changes to DEFAULT_CONFIG. The seed and blocks per RTG are chosen in the
// app on top of them.

import { DEFAULT_CONFIG, type SimConfig } from './config.ts';
import { startParams, type ParamChange, type PolicyConfig } from './params.ts';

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
    description: 'The default: 19 weekly services, about half the vessels on time, breakdowns every 30 to 60 operating hours per machine.',
    overrides: {},
  },
  {
    id: 'overlap',
    name: 'Stress: berth overlap',
    description: 'All 22 services call, with bigger exchanges and more late arrivals, so all four berths work at once for long stretches and the yard is shared by three vessels. 15% of transshipment boxes go to a vessel already alongside.',
    overrides: {
      services: 22,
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

/** The one terminal every scenario runs on (its quays and yard are in DEFAULT_CONFIG). */
export const TERMINAL_DESCRIPTION =
  'A long strip about 370 m deep, with a main quay of 1.5 km (3 berths, 9 QCs) and, at one end, a 380 m quay turned back inland on a diagonal (1 berth, 5 QCs). The yard is 8 blocks deep in 6 sections, cut on the diagonal at the end with the short quay. No gate or rail.';

export function scenarioById(id: string | null | undefined): Scenario {
  return SCENARIOS.find((s) => s.id === id) ?? SCENARIOS[0];
}

/** The configuration for a scenario, seed and blocks per RTG, on today's rules or the scored ones. */
export function scenarioConfig(id: string, seed: number, blocksPerRtg: number, rules: PolicyConfig['rules'] = 'today', changes: ParamChange[] = []): Partial<SimConfig> {
  const s = scenarioById(id);
  return { ...s.overrides, scenario: s.id, seed, blocksPerRtg, policy: { rules, stacks: rules === 'scored', start: startParams(), changes } };
}

/** The key of a run, used to keep the agent's memory per run. */
export function runKey(id: string, seed: number, blocksPerRtg: number, rules: PolicyConfig['rules'] = 'today'): string {
  const s = scenarioById(id).id;
  return `${s === 'grounded' ? '' : `${s}/`}${seed}/${blocksPerRtg}${rules === 'scored' ? '/scored' : ''}`;
}
