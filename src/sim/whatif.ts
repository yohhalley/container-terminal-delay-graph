// "Try the fix": run the same terminal twice from the start, as it happened and with a fix applied to one
// breakdown, and compare them a few hours on. Disruptions come from their own streams (streams.ts), so both
// runs draw the same breakdowns, storms, late vessels and crews; only what the terminal did about this one
// stoppage differs, though later breakdowns can start a few minutes apart (they bite at decision points). Both runs are plain simulations: nothing here reads the graph.

import { Terminal } from './terminal.ts';
import { DEFAULT_CONFIG, type SimConfig } from './config.ts';
import { addCost, machineCost, spareRtgCost, ZERO_COST, type Cost, type MachineKind } from '../graph/cost.ts';
import { COMMERCIAL } from '../graph/commercial.ts';
import { simClock } from '../graph/export.ts';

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
  /**
   * Whether act or wait still holds when the savings (waiting and penalties) are halved and the fix cost
   * doubled, and the other way round: the rates in costs.md come from different markets and are estimates.
   */
  robust: boolean;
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

/**
 * Whether a breakdown is still under way, from what the terminal can see: its machine is broken and this is
 * its latest breakdown. Never reads the repair end the simulator has already drawn.
 */
export function breakdownOngoing(sim: Terminal, id: string): boolean {
  const ev = sim.equipmentEvents.find((e) => e.id === id);
  if (!ev || ev.kind !== 'breakdown' || ev.start > sim.now || ev.eq.state !== 'broken') return false;
  const latest = sim.equipmentEvents.filter((e) => e.eq === ev.eq && e.kind === 'breakdown' && e.start <= sim.now).at(-1);
  return latest === ev;
}

/** One possible future in "act from now": how long the repair still takes, and what acting now does then. */
export interface FixFuture {
  /** Minutes of repair still to go in this future. */
  remainingMin: number;
  result: FixResult;
}

/** "Act from now": the decision a shift manager can still take, over the repair times still possible. */
export interface FixNowResult {
  stoppage: string;
  machine: string;
  action: string;
  /** When the question is asked, and when the cover would be in place (now plus the setup delay). */
  now: number;
  coverAt: number;
  setupMin: number;
  /** How long it has been down, and the repair range the estimate is drawn from (minutes). */
  elapsedMin: number;
  repairRangeMin: [number, number];
  /**
   * True when it has been down longer than the top of its repair range: the range no longer describes it, and
   * the futures are a fallback guess, not drawn from the configured repair model.
   */
  modelMismatch: boolean;
  futures: FixFuture[];
  /** Futures where acting comes out ahead, and the spread of what it saves net and in vessel time. */
  actShare: number;
  net: { min: number; median: number; max: number };
  vesselSavedH: { min: number; median: number; max: number };
  qcWaitSavedMin: { min: number; median: number; max: number };
  headline: string;
}

const spread = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return { min: s[0] ?? 0, median: s[Math.floor(s.length / 2)] ?? 0, max: s[s.length - 1] ?? 0 };
};

/**
 * "Act from now" for a breakdown still under way at `now`: only what can still be changed, and only from what
 * is known now. The cover starts at now + setupMin (not when the machine broke), gains are counted from now,
 * and the repair end the simulator has already drawn is never used: the remaining repair time is spread over
 * the machine kind's repair range, given how long it has been down already (`futures` evenly spaced
 * quantiles, so the answer is reproducible). Both runs of each future use the same estimated repair time.
 */
export function tryFixNow(
  cfg: Partial<SimConfig>,
  stoppage: { id: string; machine: string; start: number },
  now: number,
  opts: { setupMin?: number; futures?: number; afterH?: number } = {},
): FixNowResult {
  const setupMin = opts.setupMin ?? 15;
  const n = opts.futures ?? 5;
  const afterH = opts.afterH ?? 4;
  const isQc = stoppage.machine.startsWith('QC');
  const bd = cfg.breakdown ?? DEFAULT_CONFIG.breakdown;
  const spec = isQc ? bd.qc : bd.rtg;
  const [lo, hi] = spec.mttrMin;
  const elapsedMin = (now - stoppage.start) / 60;
  // Total repair time given it is not done yet: the configured range is uniform, so given it has lasted
  // elapsedMin it is uniform over what is left of the range, [max(lo, elapsed), hi]. If it has already run past
  // the top of the range the model cannot say how long is left: that is reported as a model mismatch, and the
  // futures fall back to spreading the remaining time over one range-width, so the answer is still a range.
  const modelMismatch = elapsedMin >= hi;
  const a = modelMismatch ? elapsedMin : Math.max(lo, elapsedMin);
  const b = modelMismatch ? elapsedMin + (hi - lo) : hi;
  const coverAt = now + setupMin * 60;
  const futures: FixFuture[] = [];
  for (let k = 0; k < n; k++) {
    const totalMin = a + ((b - a) * (k + 0.5)) / n;
    const repairS = totalMin * 60;
    const end = stoppage.start + repairS;
    const horizon = Math.max(now, end) + afterH * 3600;
    const base = { minRepairMin: 0, only: [stoppage.id], repairS };
    const asRun = new Terminal({ ...cfg, fixes: { qcCover: false, rtgCover: false, spareRtgs: 0, ...base } });
    asRun.advanceTo(horizon);
    const fixed = new Terminal({ ...cfg, fixes: { qcCover: isQc, rtgCover: !isQc, spareRtgs: isQc ? 0 : 1, ...base, coverAt } });
    fixed.advanceTo(horizon);
    const asStats = stats(asRun, now);
    const fixStats = stats(fixed, now);
    const log: string[] = [];
    if (!fixed.equipmentEvents.some((e) => e.id === stoppage.id)) log.push(`${stoppage.id} did not happen the same way in the re-run; nothing to compare.`);
    // The cover is paid from when it is in place to the end of the repair.
    const coverH = Math.max(0, end - coverAt) / 3600;
    futures.push({
      remainingMin: Math.max(0, totalMin - elapsedMin),
      result: {
        verdict: verdict(asStats, fixStats, isQc, stoppage.machine, coverH, (horizon - now) / 3600),
        stoppage: stoppage.id,
        machine: stoppage.machine,
        action: '',
        from: now,
        horizon,
        asRun: asStats,
        withFix: fixStats,
        log,
      },
    });
  }
  const v = futures.map((f) => f.result.verdict);
  const actShare = v.filter((x) => x.act).length / Math.max(1, v.length);
  const net = spread(v.map((x) => x.net));
  const vesselSavedH = spread(v.map((x) => x.vesselSavedH));
  const qcWaitSavedMin = spread(futures.map((f) => f.result.asRun.waitMin.QC - f.result.withFix.waitMin.QC));
  const acts = v.filter((x) => x.act).length;
  const rem = futures.map((f) => f.remainingMin);
  const what = isQc ? `covering ${stoppage.machine}` : `a spare RTG for ${stoppage.machine}`;
  const verdictWord = acts === v.length ? 'Act' : acts === 0 ? 'Wait' : acts * 2 > v.length ? 'Probably act' : 'Probably wait';
  const headline =
    `${verdictWord}: ${what}, in place by ${simClock(coverAt).slice(-5)}, comes out ahead in ${acts} of ${v.length} likely repair times ` +
    `(${Math.round(Math.min(...rem))}-${Math.round(Math.max(...rem))} min still to go): QC waiting ${fmtRange(qcWaitSavedMin, (x) => `${Math.round(x)} min`)} saved, ` +
    `vessel time ${fmtRange(vesselSavedH, fmtH)} gained.` +
    (modelMismatch ? ` Caution: down ${Math.round(elapsedMin)} min, past the ${lo}-${hi} min repair range, so the repair times are a guess.` : '');
  return {
    stoppage: stoppage.id,
    machine: stoppage.machine,
    action: isQc ? `the other QCs on the vessel spread over ${stoppage.machine}'s bays, joined by an idle QC from the next berth if there is one` : `a spare RTG with a standby gang covers ${stoppage.machine}'s blocks`,
    now,
    coverAt,
    setupMin,
    elapsedMin,
    repairRangeMin: [lo, hi],
    modelMismatch,
    futures,
    actShare,
    net,
    vesselSavedH,
    qcWaitSavedMin,
    headline,
  };
}

const fmtRange = (r: { min: number; max: number }, f: (x: number) => string) => {
  const sign = (x: number) => (x < 0 ? '-' : '');
  const one = (x: number) => `${sign(x)}${f(Math.abs(x))}`;
  return Math.abs(r.max - r.min) < 1e-9 ? one(r.min) : `${one(r.min)} to ${one(r.max)}`;
};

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
  const low = 0.5 * (waitingSaved + penaltyAvoided) - 2 * fixCost;
  const high = 2 * (waitingSaved + penaltyAvoided) - 0.5 * fixCost;
  const robust = act ? low > 0 && high > 0 : low <= 0 && high <= 0;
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
  const headline = `${act ? 'Act' : 'Wait'}: ${isQc ? 'covering ' + machine : 'a spare RTG for ' + machine} ${parts.join(', ')}${robust ? ' (holds with rates half or double)' : ' (but it flips with rates half or double: read the waiting and vessel time)'}.`;
  return { act, waitSavedH, vesselSavedH, movesGained, waitingSaved, penaltyAvoided, fixCost, fixCostNote, net, robust, headline };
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

// ------------------------------------------------------------------------------ closing a yard block

export interface ClosureOption {
  from: number;
  to: number;
  /** Averages over the replays, against the run with the block open: extra machine-hours of waiting, etc. */
  extraWaitH: { QC: number; Truck: number };
  vesselLostH: number;
  extraRolled: number;
  movesLost: number;
  /**
   * What the closure costs the terminal: the cost of the extra machine waiting (crews, fuel, QC moves lost).
   * Late-departure penalties are left out: vessel time is shown apart, as it swings much more between replays.
   */
  cost: number;
  /** The cheapest and dearest replay, to show how sure the average is. */
  costLow: number;
  costHigh: number;
  /** Boxes in the block when it closes, and how many of those are due out on a vessel arriving before it reopens. */
  boxes: number;
  dueOut: number;
}

export interface ClosureResult {
  /** The block, or the first and last of a section. */
  block: string;
  hours: number;
  /** Compared from the earliest start to the horizon, the same stretch for every option. */
  from: number;
  horizon: number;
  replays: number;
  options: ClosureOption[];
  best: number;
  headline: string;
}

/**
 * "When should we close this block for maintenance?" For each start time, re-runs the terminal from the start
 * with the block closed for `hours` and with it open, to the same horizon (the last option's end plus
 * `afterH`), and compares them: extra waiting, vessel time, boxes rolled and what that costs. Disruptions are
 * the same in every run (breakdowns, storms, vessels); operational luck is not quite (one decision changed
 * shifts later draws), so each comparison is averaged over `replays` replays with different operational
 * luck, and the spread is kept.
 */
export function tryClosure(cfg: Partial<SimConfig>, blocks: string | string[], hours: number, starts: number[], afterH = 4, replays = 4): ClosureResult {
  const ids = Array.isArray(blocks) ? blocks : [blocks];
  const block = ids.length > 1 ? `${ids[0]}–${ids[ids.length - 1]}` : ids[0];
  const base = { ...cfg, fixes: { qcCover: false, rtgCover: false, spareRtgs: 0, minRepairMin: 30, only: null }, closures: [] };
  const from = Math.min(...starts);
  const horizon = Math.max(...starts) + (hours + afterH) * 3600;
  const spanH = (horizon - from) / 3600;
  type One = { cost: number; qc: number; truck: number; vessel: number; rolled: number; moves: number; boxes: number; dueOut: number };
  const runs: One[][] = starts.map(() => []);
  for (let k = 0; k < replays; k++) {
    const openSim = new Terminal({ ...base, opsSeed: k });
    openSim.advanceTo(horizon);
    const open = stats(openSim, from);
    starts.forEach((s, i) => {
      const sim = new Terminal({ ...base, opsSeed: k, closures: ids.map((b) => ({ block: b, from: s, to: s + hours * 3600 })) });
      sim.advanceTo(s);
      const boxes = sim.blocks.filter((x) => ids.includes(x.id)).reduce((n, b) => n + b.bayCount.reduce((a, c) => a + c, 0), 0);
      const dueOut = sim.visits.filter((v) => v.state !== 'gone' && v.eta < s + hours * 3600).flatMap((v) => v.outbound).filter((c) => c.loc === 'yard' && !!c.block && ids.includes(c.block.id)).length;
      sim.advanceTo(horizon);
      const run = stats(sim, from);
      const v = verdict(open, run, true, block, hours, spanH);
      runs[i].push({
        cost: -v.waitingSaved,
        qc: (run.waitMin.QC - open.waitMin.QC) / 60,
        truck: (run.waitMin.Truck + run.waitMin.RTG - open.waitMin.Truck - open.waitMin.RTG) / 60,
        vessel: -v.vesselSavedH,
        rolled: run.rolled - open.rolled,
        moves: open.moves - run.moves,
        boxes,
        dueOut,
      });
    });
  }
  const avg = (xs: One[], f: (x: One) => number) => xs.reduce((a, x) => a + f(x), 0) / xs.length;
  const options = starts.map((s, i): ClosureOption => {
    const r = runs[i];
    return {
      from: s,
      to: s + hours * 3600,
      extraWaitH: { QC: avg(r, (x) => x.qc), Truck: avg(r, (x) => x.truck) },
      vesselLostH: avg(r, (x) => x.vessel),
      extraRolled: avg(r, (x) => x.rolled),
      movesLost: avg(r, (x) => x.moves),
      cost: avg(r, (x) => x.cost),
      costLow: Math.min(...r.map((x) => x.cost)),
      costHigh: Math.max(...r.map((x) => x.cost)),
      boxes: r[0].boxes,
      dueOut: r[0].dueOut,
    };
  });
  const best = options.reduce((bi, o, i) => (o.cost < options[bi].cost ? i : bi), 0);
  const o = options[best];
  const money = (x: number) => (x < 0 ? '-' : '') + fmt$(x);
  const at = (t: number) => simClock(t).slice(7);
  const list = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}` : xs[0]);
  const range = (x: ClosureOption) => `${money(x.costLow)} to ${money(x.costHigh)}`;
  // A cost counts only when every replay agrees it is a cost; otherwise it is within the noise.
  const real = (x: ClosureOption) => x.costLow > 0;
  const costly = options.filter(real).sort((x, y) => y.cost - x.cost);
  const what = (x: ClosureOption) =>
    [
      `${fmtH(x.extraWaitH.QC)} ${x.extraWaitH.QC >= 0 ? 'more' : 'less'} QC waiting`,
      `${fmtH(x.extraWaitH.Truck)} ${x.extraWaitH.Truck >= 0 ? 'more' : 'less'} truck and RTG waiting`,
      Math.abs(x.vesselLostH) >= 0.1 ? `${fmtH(x.vesselLostH)} of vessel time ${x.vesselLostH >= 0 ? 'lost' : 'gained'}` : '',
      x.extraRolled >= 0.5 ? `${Math.round(x.extraRolled)} more boxes rolled` : '',
    ]
      .filter(Boolean)
      .join(', ');
  let headline: string;
  if (!costly.length) headline = `Closing ${block} for ${hours} h costs nothing we can measure at any of these starts: every replay range includes zero, so pick the one that suits the maintenance crew.`;
  else if (costly.length === options.length)
    headline = `Close ${block} at ${at(o.from)}: ${hours} h then costs about ${money(o.cost)} (${range(o)}), the least of these starts. The dearest is ${at(costly[0].from)} at about ${money(costly[0].cost)} (${what(costly[0])}).`;
  else {
    const ok = options.filter((x) => !real(x)).map((x) => at(x.from));
    headline = `Avoid closing ${block} at ${list(costly.map((x) => at(x.from)))}: about ${money(costly[0].cost)}${costly.length > 1 ? ` at ${at(costly[0].from)}` : ''} (${range(costly[0])}; ${what(costly[0])}). Close it at ${list(ok)} instead: there the cost is within the noise.`;
  }
  return { block, hours, from, horizon, replays, options, best, headline };
}
