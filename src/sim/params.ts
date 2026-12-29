// The settings of the scored rules (policy.ts), in the three sets a terminal operating system has: yard
// planning, equipment control and vessel planning, and the record of every change made to them. Penalties are
// in points and the lowest total wins. A point is worth one second of delay, so penalties compare across sets.

export type YardKey = 'boxesPerBlock' | 'outsideAllocation' | 'emptyStack' | 'weightStack' | 'mixedStack' | 'rehandleStack' | 'rtgBusy' | 'rtgChange' | 'blockFull' | 'yardDistance';
export type EquipmentKey = 'pushRate' | 'minTrucks' | 'maxTrucks' | 'emptyTravel' | 'loadPriority' | 'truckWait' | 'qcWaiting' | 'blockChange';
export type VesselKey = 'yardShift' | 'rtgDelay' | 'rtgMove' | 'sameBlock' | 'quayDistance' | 'stowWeight' | 'weightInversion' | 'weightTolerance' | 'loadWindow';
export type ParamKey = YardKey | EquipmentKey | VesselKey;
export type ParamGroup = 'yard' | 'equipment' | 'vessel';
export type Params = Record<ParamKey, number>;

export const GROUPS: { id: ParamGroup; label: string; about: string }[] = [
  { id: 'yard', label: 'Yard planning', about: 'Picks the block and stack for every box coming off a vessel. A stack of the same vessel, port and weight class costs nothing; everything else adds penalties.' },
  { id: 'equipment', label: 'Equipment control', about: 'Sends free trucks, all in one pool, to a quay crane, and picks the next truck each RTG serves.' },
  { id: 'vessel', label: 'Vessel planning', about: 'Picks which box from the yard fills the next slot of the load plan, among boxes for the same vessel and port.' },
];

export interface ParamDef {
  key: ParamKey;
  group: ParamGroup;
  /** The decision that uses it, as shown to users. */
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
  /** A stowage limit, set by people only: the score does not see what loosening it costs on board. */
  limit?: boolean;
}

export const PARAMS: ParamDef[] = [
  { key: 'boxesPerBlock', group: 'yard', rule: 'Allocation', label: 'Boxes per allocated block', unit: 'boxes', help: 'Load boxes of one vessel call planned in each block. Lower spreads the call over more blocks and RTGs.', min: 20, max: 400, start: 80, ladder: [20, 40, 80, 150, 300] },
  { key: 'outsideAllocation', group: 'yard', rule: 'Allocation', label: 'Outside allocation', unit: 'points', help: 'Penalty for a block that is not allocated to the box\'s vessel call.', min: 0, max: 3600, start: 180, ladder: [0, 60, 180, 600] },
  { key: 'emptyStack', group: 'yard', rule: 'Stack', label: 'Empty stack', unit: 'points', help: 'Penalty for starting a new stack. Higher fills matching stacks first.', min: 0, max: 1000, start: 30, ladder: [0, 30, 100, 300] },
  { key: 'weightStack', group: 'yard', rule: 'Stack', label: 'Weight mismatch', unit: 'points / class', help: 'Penalty per weight class lighter than the box below, which loads first. A heavier box on top counts half.', min: 0, max: 1000, start: 40, ladder: [0, 40, 120, 300] },
  { key: 'mixedStack', group: 'yard', rule: 'Stack', label: 'Mixed stack', unit: 'points', help: 'Penalty for a stack with boxes of another port or vessel that leave no earlier.', min: 0, max: 1000, start: 80, ladder: [0, 80, 200, 500] },
  { key: 'rehandleStack', group: 'yard', rule: 'Stack', label: 'Likely rehandle', unit: 'points / box', help: 'Penalty per box in the stack that leaves before this one, which would then be in its way.', min: 0, max: 2000, start: 200, ladder: [50, 200, 500, 1000] },
  { key: 'rtgBusy', group: 'yard', rule: 'RTG', label: 'RTG busy', unit: 'points / job', help: 'Penalty per job already waiting at, or on its way to, the block\'s RTG.', min: 0, max: 2000, start: 150, ladder: [50, 150, 300, 600] },
  { key: 'rtgChange', group: 'yard', rule: 'RTG', label: 'RTG in another block', unit: 'points', help: 'Penalty when the RTG would have to change block to stack the box.', min: 0, max: 3600, start: 180, ladder: [0, 180, 450, 900] },
  { key: 'blockFull', group: 'yard', rule: 'Block', label: 'Block fullness', unit: 'points', help: 'Penalty for a block over 75% full. Doubles over 85% and triples over 95%.', min: 0, max: 2000, start: 100, ladder: [0, 100, 300, 800] },
  { key: 'yardDistance', group: 'yard', rule: 'Block', label: 'Distance to block', unit: 'points / 100 m', help: 'Penalty for the drive from the quay crane to the block.', min: 0, max: 300, start: 15, ladder: [0, 15, 40, 100] },

  { key: 'pushRate', group: 'equipment', rule: 'Truck dispatch', label: 'QC push rate', unit: 'moves/h', help: 'Rate trucks are sent to feed. Higher asks for the next truck sooner, so distance counts for less.', min: 10, max: 80, start: 35, ladder: [20, 35, 50, 70] },
  { key: 'minTrucks', group: 'equipment', rule: 'Truck dispatch', label: 'Min trucks per QC', unit: 'trucks', help: 'A quay crane with fewer trucks than this, counting those on their way, is served first.', min: 0, max: 10, start: 3, ladder: [0, 3, 5] },
  { key: 'maxTrucks', group: 'equipment', rule: 'Truck dispatch', label: 'Max trucks per QC', unit: 'trucks', help: 'A quay crane never gets more trucks than this, counting those on their way.', min: 2, max: 16, start: 7, ladder: [5, 7, 9, 12] },
  { key: 'emptyTravel', group: 'equipment', rule: 'Truck dispatch', label: 'Empty travel', unit: 'points / min', help: 'Penalty per minute a truck drives empty to a quay crane.', min: 0, max: 300, start: 60, ladder: [20, 60, 120, 200] },
  { key: 'loadPriority', group: 'equipment', rule: 'Trucks and RTGs', label: 'Load priority', unit: 'points', help: 'Bonus for load jobs over discharge jobs, both when sending trucks and in the RTG\'s job list.', min: 0, max: 1000, start: 60, ladder: [0, 60, 180, 400] },
  { key: 'truckWait', group: 'equipment', rule: 'RTG job list', label: 'Truck waiting', unit: 'points / min', help: 'Bonus per minute a truck has waited at the RTG.', min: 0, max: 120, start: 10, ladder: [0, 4, 10, 30] },
  { key: 'qcWaiting', group: 'equipment', rule: 'RTG job list', label: 'QC waiting', unit: 'points', help: 'Bonus for a truck whose quay crane is standing still for it.', min: 0, max: 1000, start: 90, ladder: [0, 90, 250, 600] },
  { key: 'blockChange', group: 'equipment', rule: 'RTG job list', label: 'RTG block change', unit: 'points', help: 'Penalty for a job in another block. Higher makes the RTG finish its block first.', min: 0, max: 3600, start: 240, ladder: [60, 240, 600, 1200] },

  { key: 'yardShift', group: 'vessel', rule: 'Box for the slot', label: 'Yard rehandle', unit: 'points / box', help: 'Penalty per box to move out of the way in the yard.', min: 0, max: 1000, start: 90, ladder: [30, 90, 250, 500] },
  { key: 'rtgDelay', group: 'vessel', rule: 'Box for the slot', label: 'RTG delay to QC', unit: '%', help: 'How much of the wait expected at the box\'s RTG counts. 100% counts it in full.', min: 0, max: 500, start: 100, ladder: [30, 100, 200, 400] },
  { key: 'rtgMove', group: 'vessel', rule: 'Box for the slot', label: 'RTG in another block', unit: 'points', help: 'Penalty when the RTG would have to change block to fetch the box.', min: 0, max: 3600, start: 180, ladder: [60, 180, 450, 900] },
  { key: 'sameBlock', group: 'vessel', rule: 'Box for the slot', label: 'Same block in a row', unit: 'points', help: 'Penalty for taking a box from the block the quay crane\'s last box came from. Higher alternates between blocks.', min: 0, max: 1000, start: 30, ladder: [0, 30, 100, 300] },
  { key: 'quayDistance', group: 'vessel', rule: 'Box for the slot', label: 'Distance to QC', unit: 'points / 100 m', help: 'Penalty for the drive along the quay from the block to the quay crane.', min: 0, max: 300, start: 15, ladder: [0, 15, 40, 100] },
  { key: 'stowWeight', group: 'vessel', rule: 'Stowage limits', label: 'Weight class mismatch', unit: 'points / class', help: 'Penalty per weight class between the box and the one planned in the slot. High keeps to the plan.', min: 0, max: 5000, start: 600, ladder: [], limit: true },
  { key: 'weightInversion', group: 'vessel', rule: 'Stowage limits', label: 'Weight inversion', unit: 'points', help: 'Penalty for a box heavier than the one below it on board, by more than the tolerance.', min: 0, max: 5000, start: 300, ladder: [], limit: true },
  { key: 'weightTolerance', group: 'vessel', rule: 'Stowage limits', label: 'Weight tolerance', unit: 't', help: 'How much heavier than the box below a box may be before it counts as an inversion.', min: 0, max: 30, start: 3, ladder: [], limit: true },
  { key: 'loadWindow', group: 'vessel', rule: 'Stowage limits', label: 'Load sequence window', unit: 'boxes', help: 'How many of the next boxes in the load sequence the quay crane may take in any order. 1 is strict sequence.', min: 1, max: 10, start: 3, ladder: [], limit: true },
];

export const PARAM_KEYS: ParamKey[] = PARAMS.map((p) => p.key);
export const paramDef = (key: string): ParamDef | undefined => PARAMS.find((p) => p.key === key);
export const startParams = (): Params => Object.fromEntries(PARAMS.map((p) => [p.key, p.start])) as Params;

/** How long a change needs before its effect can be judged: two shifts, or for the yard a week (boxes must be stacked and then loaded). */
export const SETTLE_S: Record<ParamGroup, number> = { equipment: 12 * 3600, vessel: 12 * 3600, yard: 7 * 86400 };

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
  /** 'today': the simulator's original fixed rules. 'scored': the scoring rules in policy.ts. */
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
  if (!d) return `${key} is not a setting`;
  if (!Number.isFinite(value)) return `${d.label} needs a number`;
  if (value < d.min || value > d.max) return `${d.label} must be between ${d.min} and ${d.max}`;
  return null;
}
