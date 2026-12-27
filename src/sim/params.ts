// The seven tunable parameters of the scored yard and dispatch rules (policy.ts), and the record of every
// change made to them. Costs in the rules are in minutes, so the values are minutes or plain weights.

export type ParamKey = 'boxesPerBlock' | 'scatterMin' | 'rtgLoadWeight' | 'waitWeight' | 'urgencyMin' | 'targetTrucks' | 'emptyDriveWeight';
export type ParamGroup = 'yard' | 'dispatch';
export type Params = Record<ParamKey, number>;

export interface ParamDef {
  key: ParamKey;
  group: ParamGroup;
  /** The rule that uses it, as shown to users. */
  rule: string;
  label: string;
  unit: string;
  help: string;
  /** Range a person or the agent may set, and the starting value. */
  min: number;
  max: number;
  start: number;
  /** Values the automatic search tries. */
  ladder: number[];
}

export const PARAMS: ParamDef[] = [
  { key: 'boxesPerBlock', group: 'yard', rule: 'Yard template', label: 'Boxes per block', unit: 'boxes', help: 'How many load boxes of one vessel call each reserved block takes. Lower spreads a call over more blocks and RTGs.', min: 20, max: 400, start: 120, ladder: [20, 40, 80, 120, 200, 300] },
  { key: 'scatterMin', group: 'yard', rule: 'Slot choice', label: 'Scatter penalty', unit: 'min', help: 'Cost of putting a box outside the blocks reserved for its vessel. Higher keeps each call together.', min: 0, max: 60, start: 3, ladder: [0, 1.5, 3, 10, 30] },
  { key: 'rtgLoadWeight', group: 'yard', rule: 'Slot choice', label: 'RTG load weight', unit: '×', help: 'How much the wait expected at a block\'s RTG counts against that block.', min: 0, max: 10, start: 1, ladder: [0.3, 1, 2, 3.3, 5] },
  { key: 'waitWeight', group: 'dispatch', rule: 'RTG next job', label: 'Wait weight', unit: '×', help: 'How much each minute a truck has waited pulls the RTG to it, against the travel it takes.', min: 0, max: 2, start: 0.2, ladder: [0, 0.07, 0.2, 0.5, 1] },
  { key: 'urgencyMin', group: 'dispatch', rule: 'RTG next job', label: 'QC urgency', unit: 'min', help: 'Head start for a truck whose quay crane is standing still (double when the crane is loading).', min: 0, max: 15, start: 1.5, ladder: [0, 0.5, 1.5, 3, 6] },
  { key: 'targetTrucks', group: 'dispatch', rule: 'Truck next job', label: 'Target trucks per QC', unit: 'trucks', help: 'Trucks aimed at each quay crane, counting those on their way. A crane never gets more than 3 above it.', min: 1, max: 14, start: 5, ladder: [3, 4, 5, 6, 8, 10] },
  { key: 'emptyDriveWeight', group: 'dispatch', rule: 'Truck next job', label: 'Empty drive weight', unit: '×', help: 'How much each minute of empty driving counts against sending a truck to a crane.', min: 0, max: 5, start: 1, ladder: [0, 0.5, 1, 2, 3] },
];

export const PARAM_KEYS: ParamKey[] = PARAMS.map((p) => p.key);
export const paramDef = (key: string): ParamDef | undefined => PARAMS.find((p) => p.key === key);
export const startParams = (): Params => Object.fromEntries(PARAMS.map((p) => [p.key, p.start])) as Params;

/** How long a change needs before its effect can be judged: dispatch two shifts, yard a week (boxes must be stacked and then loaded). */
export const SETTLE_S: Record<ParamGroup, number> = { dispatch: 12 * 3600, yard: 7 * 86400 };

/** What replays said a change would do, against the values in force at the time. */
export interface Evidence {
  /** Quay crane moves per hour with the current values, averaged over the replays. */
  base: number;
  /** Change in moves per hour: average, worst and best replay. */
  gain: number;
  low: number;
  high: number;
  /** Change in boxes left behind at a cut-off, on average. */
  rolled: number;
  replays: number;
  /** Hours of history compared. */
  hours: number;
}

export interface ParamChange {
  id: string;
  /** Sim seconds. */
  at: number;
  key: ParamKey;
  from: number;
  to: number;
  by: 'user' | 'agent' | 'auto';
  why: string;
  evidence?: Evidence;
}

export interface PolicyConfig {
  /** 'today': the simulator's original fixed rules. 'scored': the four scoring rules in policy.ts. */
  rules: 'today' | 'scored';
  /** Cargo split by port and weight, real stacks and rehandles. Always on with the scored rules. */
  stacks: boolean;
  /** Values at the start of the run. */
  start: Params;
  /** Changes made during the run, in time order. A re-run applies them at the same moments. */
  changes: ParamChange[];
}

export const TODAY_POLICY: PolicyConfig = { rules: 'today', stacks: false, start: startParams(), changes: [] };

/** Why a value cannot be set, or null when it can. */
export function paramError(key: string, value: number): string | null {
  const d = paramDef(key);
  if (!d) return `${key} is not a parameter`;
  if (!Number.isFinite(value)) return `${d.label} needs a number`;
  if (value < d.min || value > d.max) return `${d.label} must be between ${d.min} and ${d.max}`;
  return null;
}
