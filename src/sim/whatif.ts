// "Try the fix": run the same terminal twice from the start, as it happened and with a fix applied to one
// breakdown, and compare them a few hours on. Disruptions come from their own streams (streams.ts), so both
// runs have the same breakdowns, storms, late vessels and crews; only what the terminal did about this one
// stoppage differs. Both runs are plain simulations: nothing here reads the graph.

import { Terminal } from './terminal.ts';
import type { SimConfig } from './config.ts';
import { addCost, machineCost, ZERO_COST, type Cost, type MachineKind } from '../graph/cost.ts';

export interface RunStats {
  /** Moves completed from the stoppage's start to the horizon. */
  moves: number;
  /** Machine-minutes spent waiting in that stretch, by kind. */
  waitMin: Record<MachineKind, number>;
  /** What that waiting cost (labour, fuel/power, QC moves lost). */
  cost: Cost;
  rolled: number;
  /** Vessels alongside at some point in the stretch: moves left at the horizon, and when they left. */
  vessels: { id: string; vessel: string; left: number; departedAt: number | null }[];
}

export interface FixResult {
  stoppage: string;
  machine: string;
  action: string;
  from: number;
  horizon: number;
  asRun: RunStats;
  withFix: RunStats;
  /** What the fix did, as the fixed run logged it. */
  log: string[];
}

const KIND: Record<string, MachineKind> = { QC: 'QC', RTG: 'RTG', TRUCK: 'Truck' };

function stats(sim: Terminal, from: number): RunStats {
  const to = sim.now;
  const waitMin: Record<MachineKind, number> = { QC: 0, RTG: 0, Truck: 0 };
  const add = (kind: string, a: number, b: number) => {
    const k = KIND[kind];
    const m = (Math.min(b, to) - Math.max(a, from)) / 60;
    if (k && m > 0) waitMin[k] += m;
  };
  for (const w of sim.closedWaits) if (w.end !== null && w.end > from) add(w.eq.kind, w.start, w.end);
  for (const e of sim.allEquipment()) if (e.openWait) add(e.kind, e.openWait.start, to);
  let cost = ZERO_COST;
  for (const k of Object.keys(waitMin) as MachineKind[]) cost = addCost(cost, machineCost(k, waitMin[k]));
  const moves = sim.completedOrders.filter((o) => o.completed !== null && o.completed > from).length;
  const vessels = sim.visits
    .filter((v) => v.berthedAt !== null && v.berthedAt <= to && (v.departedAt === null || v.departedAt >= from))
    .map((v) => ({
      id: v.id,
      vessel: v.vessel,
      left: v.orders.filter((o) => o.completed === null && !o.rolled).length,
      departedAt: v.departedAt,
    }));
  return { moves, waitMin, cost, rolled: sim.rolledOrders.filter((r) => r.at > from).length, vessels };
}

/**
 * Re-run `cfg` twice up to `horizon`: as it was, and with the fix for one breakdown of a QC or an RTG
 * (QC: its neighbours spread over its bays, with an idle QC from the next berth if there is one; RTG: a
 * spare RTG takes its blocks, or the nearest RTG with a gang).
 */
export function tryFix(cfg: Partial<SimConfig>, stoppage: { id: string; machine: string; start: number }, horizon: number): FixResult {
  const isQc = stoppage.machine.startsWith('QC');
  const fixes = { qcCover: isQc, rtgCover: !isQc, spareRtgs: isQc ? 0 : 1, minRepairMin: 0, only: [stoppage.id] };
  const asRun = new Terminal({ ...cfg, fixes: { qcCover: false, rtgCover: false, spareRtgs: 0, minRepairMin: 30, only: null } });
  asRun.advanceTo(horizon);
  const fixed = new Terminal({ ...cfg, fixes });
  fixed.advanceTo(horizon);
  const hit = fixed.equipmentEvents.find((e) => e.id === stoppage.id);
  const log: string[] = [];
  if (!hit) log.push(`${stoppage.id} did not happen the same way in the re-run; nothing to compare.`);
  if (isQc) for (const c of fixed.qcCovers) log.push(`${c.back ? 'back' : 'cover'} at ${c.at}: ${c.visit} worked by ${c.cranes.join(', ')}${c.out ? ` (${c.out} out)` : ''}`);
  else {
    const spare = fixed.rtgs.find((r) => r.spare);
    if (spare) log.push(`spare ${spare.id} worked ${fixed.closedTasks.filter((t) => t.eq === spare).length} moves`);
  }
  return {
    stoppage: stoppage.id,
    machine: stoppage.machine,
    action: isQc ? `the other QCs on the vessel spread over ${stoppage.machine}'s bays, joined by an idle QC from the next berth if there is one` : `a spare RTG with a standby gang covers ${stoppage.machine}'s blocks`,
    from: stoppage.start,
    horizon,
    asRun: stats(asRun, stoppage.start),
    withFix: stats(fixed, stoppage.start),
    log,
  };
}
