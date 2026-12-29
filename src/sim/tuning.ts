// Finding better parameter values. A candidate is judged by replaying the run so far twice, with the current
// values and with the candidate, on the same vessels, late arrivals, breakdowns and crews, a few times with
// different operational luck. Only history is replayed: what the simulator has in store after now is never
// looked at. Differences under about half a move per hour are within the noise, so a candidate has to win
// every replay by itself, and is confirmed on replays it was not picked on.

import { Terminal } from './terminal.ts';
import { PARAMS, SETTLE_S, paramDef, type Evidence, type ParamChange, type ParamGroup, type ParamKey, type Params } from './params.ts';
import type { SimConfig } from './config.ts';

/** History needed before a group of parameters can be judged: boxes must be stacked and then loaded. */
export const MIN_HISTORY_S: Record<ParamGroup, number> = { equipment: 24 * 3600, vessel: 24 * 3600, yard: 72 * 3600 };
/** The replays compare at most this much history, up to now. */
const WINDOW_S = 7 * 86400;
/** Smallest average gain worth a change, in quay crane moves per hour. */
export const MIN_GAIN = 0.3;
/** A change may leave at most this many more boxes behind at cut-offs. */
const MAX_EXTRA_ROLLED = 10;
const SCREEN_SEED = 101;
export const CONFIRM_SEEDS = [102, 103, 104];

export interface Score {
  /** Moves per hour each quay crane alongside a vessel made. */
  mph: number;
  moves: number;
  rolled: number;
  /** Boxes moved out of the way per box picked (0 without real stacks). */
  digsPerPick: number;
  /** Share of boxes loaded onto one lighter by more than the weight tolerance (0 on today's rules). */
  inversions: number;
}

/** How the terminal did between two moments of a run. */
export function score(sim: Terminal, from: number, to = sim.now): Score {
  let hours = 0;
  let moves = 0;
  for (const v of sim.visits) {
    if (v.berthedAt === null) continue;
    const h = (Math.min(v.departedAt ?? to, to) - Math.max(v.berthedAt, from)) / 3600;
    if (h <= 0) continue;
    hours += h * new Set(v.orders.map((o) => o.qc.id)).size;
    for (const o of v.orders) if (o.completed !== null && o.completed > from && o.completed <= to) moves++;
  }
  const picks = sim.picks.filter((p) => p.at > from && p.at <= to);
  const stowed = (sim.policy?.stowed ?? []).filter((x) => x.at > from && x.at <= to);
  return {
    mph: hours > 0 ? moves / hours : 0,
    moves,
    rolled: sim.rolledOrders.filter((r) => r.at > from && r.at <= to).length,
    digsPerPick: picks.length ? picks.reduce((n, p) => n + p.dug, 0) / picks.length : 0,
    inversions: stowed.length ? stowed.filter((x) => x.inverted).length / stowed.length : 0,
  };
}

export interface Replay {
  cfg: Partial<SimConfig>;
  params: Params;
  now: number;
  opsSeed: number;
}

/** Re-run the history up to `now` with these values from the start, and score the last week of it. */
export function replay({ cfg, params, now, opsSeed }: Replay): Score {
  const sim = new Terminal({ ...cfg, opsSeed, policy: { rules: 'scored', stacks: true, start: params, changes: [] } });
  sim.policy!.measure = false;
  sim.advanceTo(now);
  return score(sim, Math.max(0, now - WINDOW_S));
}

/** Runs replays, here or in workers. */
export type RunReplays = (jobs: Replay[]) => Promise<Score[]>;
export const runHere: RunReplays = async (jobs) => jobs.map(replay);

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

function compare(base: Score[], other: Score[], now: number): Evidence {
  const gains = other.map((s, i) => s.mph - base[i].mph);
  return {
    base: avg(base.map((s) => s.mph)),
    gain: avg(gains),
    low: Math.min(...gains),
    high: Math.max(...gains),
    rolled: avg(other.map((s, i) => s.rolled - base[i].rolled)),
    replays: gains.length,
    hours: Math.round(Math.min(now, WINDOW_S) / 3600),
  };
}

/** Whether replays support a change: better in every one, by enough on average, without leaving many more boxes behind. */
export const holds = (e: Evidence): boolean => e.low > 0 && e.gain >= MIN_GAIN && e.rolled <= MAX_EXTRA_ROLLED;

/** What changing these values would have done to the run so far. */
export async function tryParams(run: RunReplays, cfg: Partial<SimConfig>, params: Params, change: Partial<Params>, now: number): Promise<Evidence> {
  const seeds = CONFIRM_SEEDS;
  const out = await run([params, { ...params, ...change }].flatMap((p) => seeds.map((opsSeed) => ({ cfg, params: p, now, opsSeed }))));
  return compare(out.slice(0, seeds.length), out.slice(seeds.length), now);
}

/** Groups that can be judged now: enough history, and the last change to the group has had time to show. */
export function readyGroups(now: number, log: ParamChange[], ignoreSettling = false): ParamGroup[] {
  return (['yard', 'equipment', 'vessel'] as const).filter((g) => {
    if (now < MIN_HISTORY_S[g]) return false;
    const last = log.filter((c) => paramDef(c.key)!.group === g).pop();
    return ignoreSettling || !last || now >= last.at + SETTLE_S[g];
  });
}

export interface Suggestion {
  key: ParamKey;
  from: number;
  to: number;
  evidence: Evidence;
}

/** The other ladder values; none for the stowage limits. All of them, not only the next one: some gains show only after a bigger step. */
export function candidates(key: ParamKey, value: number): number[] {
  return paramDef(key)!.ladder.filter((x) => x !== value);
}

/**
 * The best single change to one parameter: screen every ladder value on one replay, then confirm the best
 * three on replays not used to pick them. Null when none holds.
 */
export async function findBetter(run: RunReplays, cfg: Partial<SimConfig>, params: Params, now: number, groups: ParamGroup[]): Promise<Suggestion | null> {
  const options = PARAMS.filter((d) => groups.includes(d.group)).flatMap((d) => candidates(d.key, params[d.key]).map((to) => ({ key: d.key, to })));
  if (!options.length) return null;
  const at = (p: Params, opsSeed: number): Replay => ({ cfg, params: p, now, opsSeed });
  const [base, ...rest] = await run([at(params, SCREEN_SEED), ...options.map((s) => at({ ...params, [s.key]: s.to }, SCREEN_SEED))]);
  const best = options
    .map((s, i) => ({ ...s, gain: rest[i].mph - base.mph }))
    .filter((s) => s.gain > 0)
    .sort((a, b) => b.gain - a.gain)
    .slice(0, 3);
  if (!best.length) return null;
  const n = CONFIRM_SEEDS.length;
  const out = await run([params, ...best.map((s) => ({ ...params, [s.key]: s.to }))].flatMap((p) => CONFIRM_SEEDS.map((o) => at(p, o))));
  const ok = best
    .map((s, i) => ({ key: s.key, from: params[s.key], to: s.to, evidence: compare(out.slice(0, n), out.slice((i + 1) * n, (i + 2) * n), now) }))
    .filter((s) => holds(s.evidence))
    .sort((a, b) => b.evidence.gain - a.evidence.gain);
  return ok[0] ?? null;
}
