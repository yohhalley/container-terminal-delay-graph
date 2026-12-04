// "Try the fix": run the same terminal twice from the start, as it happened and with a fix applied to one
// breakdown, and compare them a few hours on. Disruptions come from their own streams (streams.ts), so both
// runs have the same breakdowns, storms, late vessels and crews; only what the terminal did about this one
// stoppage differs. Both runs are plain simulations: nothing here reads the graph.

import { Terminal } from './terminal.ts';
import type { SimConfig } from './config.ts';
import { addCost, machineCost, spareRtgCost, ZERO_COST, type Cost, type MachineKind } from '../graph/cost.ts';
import { COMMERCIAL } from '../graph/commercial.ts';

export interface RunStats {
  /** Moves completed from the stoppage's start to the horizon. */
  moves: number;
  /** Machine-minutes spent waiting in that stretch, by kind. */
  waitMin: Record<MachineKind, number>;
  /** What that waiting cost (labour, fuel/power, QC moves lost). */
  cost: Cost;
  rolled: number;
  /** Vessels alongside at some point in the stretch: moves left at the horizon, and when they left. */
  vessels: { id: string; vessel: string; left: number; departedAt: number | null; moves: number; windowEnd: number }[];
  to: number;
}

/** "Wait or act?": what the fix saves in time and money, net of what it costs. */
export interface Verdict {
  act: boolean;
  /** Machine-hours of waiting saved (QCs, RTGs and trucks), negative if the fix adds waiting. */
  waitSavedH: number;
  /** Vessel-hours saved: earlier departures, and moves left at the horizon at each vessel's own rate. */
  vesselSavedH: number;
  movesGained: number;
  /** Cost of waiting saved, late-departure penalties avoided, what the fix itself costs, and the difference. */
  waitingSaved: number;
  penaltyAvoided: number;
  fixCost: number;
  fixCostNote: string;
  net: number;
  headline: string;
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
  verdict: Verdict;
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
      moves: v.orders.filter((o) => o.completed !== null && o.completed > from && o.completed <= to).length,
      // The berth window, moved by the delay when the vessel came later than the grace (see commercial.ts).
      windowEnd: v.scheduledDeparture + (v.delayS > COMMERCIAL.arrivalGraceH * 3600 ? v.delayS : 0),
    }));
  return { moves, waitMin, cost, rolled: sim.rolledOrders.filter((r) => r.at > from).length, vessels, to };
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
  const asStats = stats(asRun, stoppage.start);
  const fixStats = stats(fixed, stoppage.start);
  const repairEnd = hit?.end ?? asRun.equipmentEvents.find((e) => e.id === stoppage.id)?.end ?? horizon;
  return {
    verdict: verdict(asStats, fixStats, isQc, stoppage.machine, (repairEnd - stoppage.start) / 3600, (horizon - stoppage.start) / 3600),
    stoppage: stoppage.id,
    machine: stoppage.machine,
    action: isQc ? `the other QCs on the vessel spread over ${stoppage.machine}'s bays, joined by an idle QC from the next berth if there is one` : `a spare RTG with a standby gang covers ${stoppage.machine}'s blocks`,
    from: stoppage.start,
    horizon,
    asRun: asStats,
    withFix: fixStats,
    log,
  };
}

const fmt$ = (x: number) => (Math.abs(x) >= 10000 ? `$${(Math.abs(x) / 1000).toFixed(0)}k` : Math.abs(x) >= 1000 ? `$${(Math.abs(x) / 1000).toFixed(1)}k` : `$${Math.round(Math.abs(x))}`);
const fmtH = (h: number) => (Math.abs(h) < 1 ? `${Math.round(Math.abs(h) * 60)} min` : `${Math.abs(h).toFixed(1)} h`);

/**
 * Compare the two runs as a control room would: machine waiting and vessel time saved, the cost of the
 * waiting saved, and what the fix costs (a spare RTG is paid for the repair, at least the minimum call-out;
 * QC cover uses cranes already crewed, so its cost is whatever it slows elsewhere, already in the totals).
 */
export function verdict(a: RunStats, b: RunStats, isQc: boolean, machine: string, repairH: number, spanH: number): Verdict {
  const sumWait = (s: RunStats) => (s.waitMin.QC + s.waitMin.RTG + s.waitMin.Truck) / 60;
  const waitSavedH = sumWait(a) - sumWait(b);
  let vesselSavedH = 0;
  let penaltyAvoided = 0;
  for (const va of a.vessels) {
    const vb = b.vessels.find((x) => x.id === va.id);
    if (!vb) continue;
    // When it leaves: its departure, or (still alongside) the moves left at the rate it worked in the run as it was.
    const rate = va.moves / Math.max(0.5, spanH);
    const leaves = (v: typeof va, s: RunStats) => v.departedAt ?? (rate > 0 ? s.to + (v.left / rate) * 3600 : null);
    const ea = leaves(va, a);
    const eb = leaves(vb, b);
    if (ea === null || eb === null) continue;
    vesselSavedH += (ea - eb) / 3600;
    const past = (t: number) => Math.max(0, t - va.windowEnd) / 3600;
    penaltyAvoided += (past(ea) - past(eb)) * COMMERCIAL.latePenaltyPerHour;
  }
  const waitingSaved = a.cost.total - b.cost.total;
  const spare = isQc ? null : spareRtgCost(repairH);
  const fixCost = spare?.total ?? 0;
  const fixCostNote = spare
    ? `spare RTG and driver for ${fmtH(spare.hours)}: ${fmt$(spare.labour)} labour, ${fmt$(spare.energy)} diesel, ${fmt$(spare.machine)} machine`
    : 'no extra machine: the covering cranes are already crewed (what pulling one from the next berth costs is in the totals)';
  const net = waitingSaved + penaltyAvoided - fixCost;
  const act = net > 0;
  const movesGained = b.moves - a.moves;
  // QC waiting is what costs (the quay stands); trucks and RTGs are listed apart so the two can disagree.
  const qcSavedH = (a.waitMin.QC - b.waitMin.QC) / 60;
  const otherSavedH = waitSavedH - qcSavedH;
  const parts = [
    Math.abs(qcSavedH) >= 1 / 60 ? `${qcSavedH >= 0 ? 'saves' : 'adds'} ${fmtH(qcSavedH)} of QC waiting` : '',
    Math.abs(otherSavedH) >= 1 / 60 ? `${otherSavedH >= 0 ? 'saves' : 'adds'} ${fmtH(otherSavedH)} of truck and RTG waiting` : '',
    Math.abs(vesselSavedH) >= 1 / 60 ? `${vesselSavedH >= 0 ? 'gains' : 'loses'} ${fmtH(vesselSavedH)} of vessel time` : '',
    Math.abs(penaltyAvoided) >= 1 ? `${penaltyAvoided >= 0 ? 'avoids' : 'adds'} ${fmt$(penaltyAvoided)} of late-departure penalty` : '',
    `${net >= 0 ? 'saves' : 'costs'} about ${fmt$(net)} net`,
  ].filter(Boolean);
  const headline = `${act ? 'Act' : 'Wait'}: ${isQc ? 'covering ' + machine : 'a spare RTG for ' + machine} ${parts.join(', ')}.`;
  return { act, waitSavedH, vesselSavedH, movesGained, waitingSaved, penaltyAvoided, fixCost, fixCostNote, net, headline };
}

export interface ShiftFixResult {
  policy: 'spare RTG' | 'QC cover';
  from: number;
  to: number;
  horizon: number;
  /** Breakdowns of RTGs (spare RTG) or QCs with a vessel (QC cover) that started in the shift. */
  breakdowns: number;
  asRun: RunStats;
  withFix: RunStats;
  verdict: Verdict;
}

/**
 * The shift report's question: what would one more machine (a spare RTG with a driver, on standby the whole
 * shift) or a QC cover policy have saved over this shift? Both runs from the start, the fix only for
 * breakdowns that start inside [from, to), compared from `from` to `horizon` (the shift end and a little more,
 * since a delay knocks on after it).
 */
export function tryShiftFix(cfg: Partial<SimConfig>, policy: 'spare RTG' | 'QC cover', from: number, to: number, horizon: number): ShiftFixResult {
  const off = { qcCover: false, rtgCover: false, spareRtgs: 0, minRepairMin: 30, only: null, window: null };
  const asRun = new Terminal({ ...cfg, fixes: off });
  asRun.advanceTo(horizon);
  const isQc = policy === 'QC cover';
  const fixed = new Terminal({ ...cfg, fixes: { ...off, qcCover: isQc, rtgCover: !isQc, spareRtgs: isQc ? 0 : 1, minRepairMin: 0, window: [from, to] } });
  fixed.advanceTo(horizon);
  const breakdowns = asRun.equipmentEvents.filter((e) => e.kind === 'breakdown' && e.start >= from && e.start < to && (isQc ? e.eq.kind === 'QC' : e.eq.kind === 'RTG')).length;
  const a = stats(asRun, from);
  const b = stats(fixed, from);
  // A spare RTG is paid for the whole shift, whether or not it is needed.
  const v = verdict(a, b, isQc, isQc ? 'the QCs' : 'the shift', (to - from) / 3600, (horizon - from) / 3600);
  v.headline = v.headline.replace('a spare RTG for the shift', 'a spare RTG on standby all shift').replace('covering the QCs', 'covering broken QCs');
  if (!isQc) v.fixCostNote = v.fixCostNote.replace('spare RTG and driver for', 'spare RTG and driver on standby for');
  return { policy, from, to, horizon, breakdowns, asRun: a, withFix: b, verdict: v };
}
