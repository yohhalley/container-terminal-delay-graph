// The things in the terminal and the records the simulation keeps about them.
// Names follow TIC 4.0 where it has one (CarrierVisit, CHE, JobOrder, Task, Cargo).

import type { BlockGeom, Motion } from './layout.ts';
import type { Rng } from './config.ts';
import type { WeightClass } from './cargo.ts';

export type EqKind = 'QC' | 'TRUCK' | 'RTG';

/** Equipment states. working/idle come from TIC 4.0; breakdown, refuel and handover are our extension. */
export type EqState = 'idle' | 'driving' | 'working' | 'waiting' | 'broken' | 'refuel' | 'handover' | 'stopped';

/** States in which a machine cannot work for reasons of its own (or the weather), not because it waits for another. */
export const STOPPED_STATES: readonly EqState[] = ['broken', 'refuel', 'handover', 'stopped'];

export interface Equipment {
  id: string;
  kind: EqKind;
  state: EqState;
  stateSince: number;
  /** Human-readable reason while waiting (or what it is doing otherwise). */
  reason: string;
  /** Id of the equipment or thing it is waiting for, when known. */
  waitingFor: string | null;
  motion: Motion;
  fuel: number;
  nextBreakdownAt: number;
  /** No crew this shift: stops at its next decision point (or now, if idle) until the shift ends. */
  crewOff: boolean;
  /** The 'nocrew' stoppage under way, if any. */
  crewStop: EquipmentEvent | null;
  /** Broken and covered under a fix (see SimConfig.fixes): its work has gone to other machines until repaired. */
  outOfService?: boolean;
  /** This machine's own stream for breakdowns, repairs, refuel and handover times (see streams.ts). */
  luck: Rng;
  handoverDue: boolean;
  busy: boolean;
  /** Last time it finished a task, for the idle alarm. */
  lastCompletion: number;
  workSince: number;
  alarmActive: boolean;
  carrying: Container | null;
  order: WorkOrder | null;
  openWait: WaitRecord | null;
  openState: StateRecord | null;
  openActivity: ActivityRecord | null;
}

export interface QC extends Equipment {
  kind: 'QC';
  berth: number;
  index: number;
  homeX: number;
  visit: Visit | null;
  dischargeQueue: WorkOrder[];
  loadPending: WorkOrder[];
  /** Load orders of this QC not yet put on the vessel. */
  loadOpen: number;
  holding: WorkOrder | null;
  /** Lifting a discharge box off the vessel (not yet holding it above the apron). */
  hoisting: boolean;
  mode: 'none' | 'needEmptyTruck' | 'needLoadedTruck';
  truckQueue: Truck[];
  trucks: Truck[];
  done: boolean;
  /** Under a fix: the QC out of service this one came from another berth to cover, and whether it is leaving. */
  helping?: QC;
  leaving?: boolean;
}

export interface Truck extends Equipment {
  kind: 'TRUCK';
  qc: QC;
  slot: number;
  parked: boolean;
  wakeRequested: boolean;
  headingToQc: boolean;
  lastLeftQc: number;
}

export interface RtgRequest {
  truck: Truck;
  block: Block;
  bay: number;
  kind: 'stack' | 'pick';
  order: WorkOrder;
  at: number;
}

export interface RTG extends Equipment {
  kind: 'RTG';
  /** The blocks it serves now: its own, plus any it covers for an RTG without a gang. */
  blocks: Block[];
  /** Its own blocks. */
  homeBlocks: Block[];
  /** A spare RTG with a standby gang, no blocks of its own, sent to cover a broken RTG's blocks. */
  spare?: boolean;
  block: Block;
  queue: RtgRequest[];
  serving: RtgRequest | null;
  /** Driving to another block for the request it serves (so not at that truck's block yet). */
  changingBlock?: boolean;
}

export interface Block {
  geom: BlockGeom;
  id: string;
  capacityPerBay: number;
  /** Boxes per bay, including reserved slots. */
  bayCount: number[];
  rtg: RTG | null;
}

export type ContainerLoc = 'vessel' | 'qc' | 'truck' | 'yard' | 'loaded';

export interface Container {
  id: string;
  from: string; // visit id, or 'YARD' for boxes already in the yard at the start
  to: string | null; // visit id, or null when the outbound vessel is beyond the plan
  loc: ContainerLoc;
  block: Block | null;
  bay: number;
  vesselBay: number;
  /** Port of discharge on the outbound service, and gross weight. Used only with policy.stacks. */
  pod: string;
  weightClass: WeightClass;
  weightT: number;
  /** Place in its vessel bay's load plan, counted from the bottom, and the weight class planned there. */
  slot: number;
  planClass: WeightClass;
  reserved: boolean;
  /** Bad stowage: boxes on top to move away and back before this one can be lifted (0 for most boxes). */
  restow: number;
  /** A twistlock that jams when this box is discharged: minutes the QC stops (0 for most boxes). */
  twistlockMin: number;
}

export type VisitState = 'planned' | 'anchorage' | 'approaching' | 'berthed' | 'departing' | 'gone';

/** A weekly liner service: one call per week in a fixed berth window, with a rotation of vessels. */
export interface Service {
  id: string;
  name: string;
  color: string;
  /** Planned arrival, seconds after the start of the week. */
  windowStart: number;
  windowH: number;
  vessels: string[];
  calls: Visit[];
}

export interface Visit {
  id: string;
  vessel: string;
  service: Service;
  week: number;
  color: string;
  /** Planned arrival and departure (berth window). */
  scheduledArrival: number;
  scheduledDeparture: number;
  /** Actual arrival at the port; later than planned when the vessel is late. */
  eta: number;
  delayS: number;
  /** Why it is not alongside yet, while at anchorage. */
  anchorageReason: string | null;
  rolled: number;
  length: number;
  bays: number;
  state: VisitState;
  berth: number;
  x0: number;
  motion: Motion | null;
  arrivedAt: number | null;
  berthedAt: number | null;
  departedAt: number | null;
  inbound: Container[];
  outbound: Container[];
  /** The stowage plan was wrong (ground truth: more restows and jammed twistlocks). */
  badPlan: boolean;
  dischargeDone: number;
  loadDone: number;
  orders: WorkOrder[];
}

export type OrderKind = 'discharge' | 'load';

export interface WorkOrder {
  id: string;
  kind: OrderKind;
  container: Container;
  visit: Visit;
  qc: QC;
  created: number;
  started: number | null;
  completed: number | null;
  /** Equipment that currently has the box or is working on it. */
  holder: Equipment | null;
  alarmed: boolean;
  /** Left behind at the cut-off because the box had not reached the yard in time. */
  rolled: boolean;
  /** Place in the load sequence of the whole run; 0 until a truck is sent for the box. Scored rules only. */
  seq: number;
  tasks: TaskRecord[];
}

export type TaskStep = 'qc_discharge' | 'truck_to_yard' | 'rtg_stack' | 'rtg_pick' | 'truck_to_quay' | 'qc_load';

export interface TaskRecord {
  id: string;
  order: WorkOrder;
  step: TaskStep;
  eq: Equipment;
  start: number;
  end: number | null;
  block?: string;
}

/**
 * What a terminal operating system can observe about a wait: what kind of machine it is waiting for,
 * where (the QC it queues at, the yard block it stands at), the work order it is on, and for a truck with
 * no cargo to fetch, the vessel it is to load. Never which machine is to blame: the graph infers that.
 */
export interface WaitFact {
  on: 'QC' | 'Truck' | 'RTG' | 'Vessel' | 'Yard';
  /** QC id (truck queueing at a QC, or the QC itself waiting) or yard block id (truck waiting at a block). */
  place?: string;
  order?: string;
  /** Outbound vessel visit a truck waits to load for. */
  visit?: string;
  /**
   * For a truck waiting on an RTG or a QC, where that machine is: 'queue' when it is there and working (serving
   * another truck, or on its way along the block to this one), 'absent' when it is not (in another block, or
   * stopped: broken, refuelling, handover, no crew, weather). A TOS sees this from the machines' positions and
   * states; it still does not say who is to blame.
   */
  presence?: Presence;
}

export type Presence = 'queue' | 'absent';

export interface WaitRecord extends Partial<WaitFact> {
  eq: Equipment;
  reason: string;
  /** Ground truth: what the simulator knows it waited for. Kept out of the graph (answer key only). */
  blocker: string | null;
  start: number;
  end: number | null;
}

export interface StateRecord {
  eq: Equipment;
  state: EqState;
  start: number;
  end: number | null;
}

/** One stretch of the same activity: state plus what exactly it was doing or waiting for. */
export interface ActivityRecord {
  state: EqState;
  reason: string;
  waitingFor: string | null;
  order: string | null;
  box: string | null;
  start: number;
  end: number | null;
}

export interface EquipmentEvent {
  id: string;
  kind: EquipmentEventKind;
  eq: Equipment;
  start: number;
  end: number;
  /** Weather: the storm; restow and twistlock: the vessel visit and box. */
  storm?: string;
  visit?: string;
  box?: string;
  cause?: string;
}

export type EquipmentEventKind = 'breakdown' | 'refuel' | 'handover' | 'weather' | 'restow' | 'twistlock' | 'nocrew';

/** A storm: QCs stop between start and end. */
export interface Storm {
  id: string;
  start: number;
  end: number;
  windKph: number;
}

/**
 * vessel_at_risk: a berthed vessel is forecast to overrun its planned stay. qc_starved: a working QC far below
 * its planned rate. equipment_idle: a QC with work that completed nothing (QCs only). yard_hotspot: trucks
 * queued at one RTG. order_overdue: a move slower than nearly all recent moves of its kind.
 */
export type AlarmKind = 'vessel_at_risk' | 'qc_starved' | 'equipment_idle' | 'yard_hotspot' | 'yard_productivity' | 'order_overdue';

/**
 * How urgent an alarm is. info: worth keeping an eye on (a slow move, too many yard gangs). warning: can become
 * a problem (a QC starved, trucks queuing at an RTG, a vessel forecast to overrun). alarm: act now (a QC with work
 * stopped, a warning that went on too long, a vessel forecast well past its stay).
 */
export type AlarmSeverity = 'info' | 'warning' | 'alarm';

export interface Alarm {
  id: string;
  kind: AlarmKind;
  /** Raised at. An alarm stays active until its condition clears (until), and is not raised again meanwhile. */
  at: number;
  /** When the condition cleared; null while the alarm is active. */
  until: number | null;
  severity: AlarmSeverity;
  /** When it went from warning to alarm, if it did. */
  escalatedAt: number | null;
  /** Times it cleared and came back within reopenMin, so it was reopened instead of raised again. */
  reopened: number;
  /** Bumped on every change after it was raised (severity, summary, until), so the graph can follow it. */
  rev: number;
  shift: number;
  target: string;
  /** What was found walking the "waiting for" links from the alarm's equipment, root last. */
  chain: ChainStep[];
  summary: string;
  /** Where to draw it on the quay timeline (x along the quay) and on the yard timeline (block id). */
  quayX: number | null;
  block: string | null;
}

export interface ChainStep {
  id: string;
  state: EqState;
  reason: string;
  since: number;
}
