// Node sidecar for the Agent tab. It keeps its own copy of the graph in @relate/relate (the Node library):
// the simulation is deterministic for a seed and settings, so it re-runs it headless to the app's clock and
// writes the same Cypher the browser writes. A Claude agent (Claude Agent SDK) reads that copy with
// read-only Cypher and has no other tools (no shell, no files, no web), except one that writes: it records
// each explanation it reaches as an (:Explanation) node (memory.ts). Explanations are also kept in a relate
// file, data/agent-memory.rl, so they survive restarts and are replayed into the graph as the clock passes
// them. With RELATE_MCP set, the graph is written to a relate store on disk and the agent reads it through
// relate's own MCP server (`relate serve --mcp stdio`) instead of the built-in read tools.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { Terminal } from '../src/sim/terminal.ts';
import { TERMINAL_DESCRIPTION, runKey, scenarioById, scenarioConfig } from '../src/sim/scenarios.ts';
import { GraphExporter, simClock, type Statement } from '../src/graph/export.ts';
import { GRAPH_MODEL } from '../src/graph/model-doc.ts';
import { COST_RATES, COST_SOURCES } from '../src/graph/cost.ts';
import { checkExplanation, explanationStatements, traceCheckOf, type TraceCheck, type ExplanationRecord } from '../src/graph/memory.ts';
import { buildTrace, type TraceTarget } from '../src/graph/trace.ts';
import { PARAMS, paramDef, paramError, type ParamChange, type ParamKey, type Params, type PolicyConfig } from '../src/sim/params.ts';
import { holds, runHere, score, tryParams } from '../src/sim/tuning.ts';
import { breakdownOngoing, tryClosure, tryFix, tryFixNow } from '../src/sim/whatif.ts';

const require = createRequire(import.meta.url);
const { Database } = require('@relate/relate');
const RELATE_LIB_VERSION: string = require('@relate/relate/package.json').version;

const MAX_ROWS = 200; // rows handed to the model per query; the rest are counted, not sent

export interface AskInput {
  prompt: string;
  t: number;
  scenario?: string;
  seed: number;
  blocksPerRtg: number;
  /** Which yard and dispatch rules the app runs on, and the parameter changes made so far. */
  rules?: PolicyConfig['rules'];
  changes?: ParamChange[];
  selected?: string | null;
  sessionId?: string | null;
  signal?: AbortSignal;
}

export type AgentEvent = Record<string, unknown> & { type: string };

/** Why the parameter changes sent with a question cannot be used, or null. */
export function checkChanges(changes: unknown): string | null {
  if (changes === undefined) return null;
  if (!Array.isArray(changes)) return 'changes must be a list';
  let last = 0;
  for (const c of changes) {
    if (!c || typeof c.at !== 'number' || c.at < last) return 'changes must have times in order';
    const bad = paramError(c.key, c.to);
    if (bad) return bad;
    last = c.at;
  }
  return null;
}

/** Where the sidecar keeps what must outlive it: the agent's memory, and the graph store for relate's MCP server. */
const DATA = resolve(process.cwd(), 'data');

interface Conn {
  query(statement: string, params?: Record<string, unknown>): { rows: Record<string, unknown>[]; columns: string[]; consume(): { queryType: string } };
}

export class AgentSidecar {
  model: string | undefined;
  env: Record<string, string | undefined>;
  private sim: Terminal | null = null;
  private exporter: GraphExporter | null = null;
  private db: { connect(): Conn; checkpoint(): void; close?(): void } | null = null;
  private conn: Conn | null = null;
  private memory: Conn | null = null;
  private applied = new Set<string>();
  private question = '';
  private key = '';
  private listener: ((ev: AgentEvent) => void) | null = null;
  /** This question reads through relate's MCP server (it answered the probe); otherwise the built-in read tools. */
  private viaMcp = false;
  /** Why relate's MCP server could not be used, once a probe failed (cleared when one succeeds). */
  mcpProblem: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor({ model, env }: { model?: string; env: Record<string, string | undefined> }) {
    this.model = model || undefined;
    this.env = env;
  }

  /** relate's MCP server command, when RELATE_MCP is set ('1' means `relate` on the PATH). */
  get mcpCommand(): string | null {
    const v = this.env.RELATE_MCP;
    if (!v || v === '0' || v === 'false') return null;
    return v === '1' || v === 'true' ? 'relate' : v;
  }

  private get graphDir(): string {
    return resolve(DATA, 'terminal-graph');
  }

  private mcpArgs(): string[] {
    return ['serve', '--mcp', 'stdio', '--database', this.graphDir, '--read-only'];
  }

  // ------------------------------------------------------------ the agent's memory

  /** data/agent-memory.rl: one (:SavedExplanation {id, run, at, json}) per explanation the agent recorded. */
  private mem(): Conn {
    if (!this.memory) {
      mkdirSync(DATA, { recursive: true });
      const m: Conn = Database.open(resolve(DATA, 'agent-memory.rl')).connect();
      m.query('CREATE INDEX saved_run IF NOT EXISTS FOR (n:SavedExplanation) ON (n.run)');
      this.memory = m;
    }
    return this.memory;
  }

  /** Saved explanations of the run with these settings, written up to time t. */
  savedExplanations(run: string, t: number): ExplanationRecord[] {
    return this.mem()
      .query('MATCH (n:SavedExplanation {run: $run}) WHERE n.at <= $t RETURN n.json AS json ORDER BY n.at', { run, t })
      .rows.map((r) => JSON.parse(String(r.json)) as ExplanationRecord);
  }

  /**
   * The deterministic trace of what an explanation is about (an alarm, or a machine over the last hour), as a
   * check of node ids, minutes and roots, to check the agent's blamed causes against. Null when there is nothing to trace.
   */
  private async traceCheck(about: string): Promise<TraceCheck | null> {
    const sim = this.sim!;
    const plain = (v: any): any => (typeof v === 'bigint' ? Number(v) : Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v);
    const relate: any = { exec: async (q: string, p: any) => { try { return { rows: this.conn!.query(q, p).rows.map(plain) }; } catch (e) { return { rows: [], error: String(e) }; } } };
    let target: TraceTarget | null = null;
    if (sim.alarms.some((a) => a.id === about)) target = { kind: 'alarm', id: about };
    else if (sim.allEquipment().some((e) => e.id === about)) target = { kind: 'equipment', id: about, from: Math.max(0, sim.now - 3600), to: sim.now };
    if (!target) return null;
    try {
      const tr = await buildTrace(relate, target, sim.now);
      return traceCheckOf(tr);
    } catch {
      return null;
    }
  }

  private async recordExplanation(input: { about: string; text: string; recommendations?: string[]; blames?: { id: string; minutes: number }[] }): Promise<ExplanationRecord> {
    const n = Number(this.mem().query('MATCH (n:SavedExplanation) RETURN count(n) AS n').rows[0].n) + 1;
    const blames = (input.blames ?? []).map((b) => ({ id: b.id, minutes: Math.round(Number(b.minutes) || 0) }));
    const check = checkExplanation(blames, await this.traceCheck(input.about));
    const rec: ExplanationRecord = {
      id: `EX${String(n).padStart(4, '0')}`,
      at: this.sim!.now,
      run: this.key,
      about: input.about,
      text: input.text,
      recommendations: input.recommendations ?? [],
      blames,
      question: this.question,
      ...check,
    };
    this.mem().query('CREATE (:SavedExplanation {id: $id, run: $run, at: $at, json: $json})', { id: rec.id, run: rec.run, at: rec.at, json: JSON.stringify(rec) });
    this.run(explanationStatements([rec], simClock));
    this.applied.add(rec.id);
    if (this.db && this.mcpCommand) this.db.checkpoint();
    return rec;
  }

  get syncedTo(): number {
    return this.sim?.now ?? -1;
  }

  // ------------------------------------------------------------ the relate copy

  private run(stmts: Statement[]): void {
    for (const s of stmts) this.conn!.query(s.cypher, s.params);
  }

  /** Bring the copy to time `t` of the run with these settings. Starts over for other settings or an earlier time. */
  syncTo(scenario: string, seed: number, blocksPerRtg: number, t: number, rules: PolicyConfig['rules'] = 'today', changes: ParamChange[] = []): { ms: number; rebuilt: boolean } {
    const t0 = Date.now();
    const key = runKey(scenario, seed, blocksPerRtg, rules);
    // The copy can follow only if its past is the app's: same changes so far, and new ones not before its clock.
    const log = this.sim?.paramLog() ?? [];
    const same = log.every((c, i) => changes[i] && c.key === changes[i].key && c.to === changes[i].to && c.at === changes[i].at);
    const fresh = changes.slice(log.length);
    const follows = same && fresh.every((c) => c.at >= (this.sim?.now ?? 0));
    let rebuilt = false;
    if (!this.sim || key !== this.key || t < this.sim.now || !follows) {
      this.sim = new Terminal(scenarioConfig(scenario, seed, blocksPerRtg, rules, changes));
      this.exporter = new GraphExporter(this.sim);
      this.db?.close?.();
      if (this.mcpCommand) {
        // On disk, so relate's MCP server can open the same store read-only.
        rmSync(this.graphDir, { recursive: true, force: true });
        mkdirSync(DATA, { recursive: true });
        this.db = Database.open(this.graphDir);
      } else this.db = Database.open(':memory:');
      this.conn = this.db!.connect();
      this.key = key;
      this.applied.clear();
      this.run(this.exporter.init());
      rebuilt = true;
    } else this.sim.cfg.policy.changes.push(...fresh);
    if (t > this.sim.now || rebuilt || fresh.length) {
      this.sim.advanceTo(t);
      this.run(this.exporter!.delta());
    }
    // Replay what the agent concluded earlier in this run, once the clock has passed it.
    const due = this.savedExplanations(key, this.sim.now).filter((r) => !this.applied.has(r.id));
    if (due.length) {
      this.run(explanationStatements(due, simClock));
      for (const r of due) this.applied.add(r.id);
    }
    if (this.mcpCommand) this.db!.checkpoint();
    return { ms: Date.now() - t0, rebuilt };
  }

  /** Read-only check: relate classifies the statement at plan time without running it. */
  private isRead(statement: string): boolean {
    const s = statement.trim().replace(/;\s*$/, '').replace(/^(EXPLAIN|PROFILE)\s+/i, '');
    return this.conn!.query('EXPLAIN ' + s).consume().queryType === 'r';
  }

  readCypher(statement: string, parameters: Record<string, unknown> = {}) {
    const t = performance.now();
    const st = statement.trim().replace(/;\s*$/, '');
    if (/;\s*\S/.test(st)) return { error: 'Send one statement at a time.' };
    let ok: boolean;
    try {
      ok = this.isRead(st);
    } catch (e) {
      return { error: (e as Error).message, elapsed_ms: performance.now() - t };
    }
    if (!ok) return { error: 'Only read queries are allowed: this tool refuses CREATE, MERGE, SET, DELETE and schema changes.', elapsed_ms: performance.now() - t };
    try {
      const r = this.conn!.query(st, { now: this.sim!.now, ...(parameters || {}) });
      const rows = r.rows.map(plain) as unknown[];
      return { columns: r.columns, rows: rows.slice(0, MAX_ROWS), rowCount: rows.length, truncated: rows.length > MAX_ROWS, elapsed_ms: performance.now() - t };
    } catch (e) {
      return { error: (e as Error).message, elapsed_ms: performance.now() - t };
    }
  }

  getSchema() {
    const q = (s: string) => this.conn!.query(s).rows;
    const labels = q('CALL db.labels() YIELD label RETURN label').map((r) => String(r.label));
    const nodes = labels.map((l) => ({
      label: l,
      count: Number(q(`MATCH (n:\`${l}\`) RETURN count(n) AS n`)[0].n),
      properties: q(`MATCH (n:\`${l}\`) WITH n LIMIT 50 UNWIND keys(n) AS k RETURN DISTINCT k ORDER BY k`).map((r) => r.k),
    }));
    const relationships = q('MATCH (a)-[r]->(b) RETURN labels(a)[0] AS from, type(r) AS type, labels(b)[0] AS to, count(*) AS n ORDER BY type, from, to').map((r) => ({ from: String(r.from), type: String(r.type), to: String(r.to), n: Number(r.n) }));
    const relProps: Record<string, unknown[]> = {};
    for (const { type } of relationships) {
      const k = String(type);
      relProps[k] ??= q(`MATCH ()-[r:\`${k}\`]->() WITH r LIMIT 50 UNWIND keys(r) AS k RETURN DISTINCT k ORDER BY k`).map((r) => r.k);
    }
    return { nodes, relationships: relationships.map((r) => ({ ...r, properties: relProps[r.type] })) };
  }

  // ------------------------------------------------------------ the agent

  /** Replay the run so far with one parameter changed. */
  private async testParam(key: string, value: number) {
    const sim = this.sim!;
    if (!sim.policy) return { error: "This run uses today's rules, which have no settings." };
    const bad = paramError(key, value);
    if (bad) return { error: bad };
    const from = sim.policy.params[key as ParamKey];
    if (from === value) return { error: `${paramDef(key)!.label} is already ${value}` };
    if (sim.now < 24 * 3600) return { error: 'Replays need at least 24 h of history.' };
    const { policy: _policy, ...cfg } = sim.cfg;
    const evidence = await tryParams(runHere, cfg, sim.policy.params, { [key]: value } as Partial<Params>, sim.now);
    return { suggestion: { key: key as ParamKey, from, to: value, evidence }, holdsUp: holds(evidence) };
  }

  private mcpServers() {
    const asText = (obj: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify(obj) }], isError: !!(obj as { error?: unknown }).error });
    const emit = (ev: AgentEvent) => this.listener?.(ev);
    const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
    const memory = createSdkMcpServer({
      name: 'memory',
      version: '1.0.0',
      tools: [
        tool(
          'try_parameters',
          'Replay the run so far with one yard planning, equipment control or vessel planning setting changed to another value and compare it with the current values, on the same vessels, breakdowns and crews, over 3 replays. Returns the change in moves per hour per QC (average, worst and best replay), the change in boxes left behind, and whether it holds up (better in every replay by enough). Looks back only: nothing after now is used.',
          { parameter: z.enum(PARAMS.map((p) => p.key) as [string, ...string[]]), value: z.number() },
          async ({ parameter, value }) => {
            const t = performance.now();
            const r = await this.testParam(parameter, value);
            emit({ type: 'tool_result', name: 'try_parameters', env: 'error' in r ? r : { rows: [r], rowCount: 1, elapsed_ms: performance.now() - t } });
            return asText(r);
          },
          { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true } },
        ),
        tool(
          'suggest_parameter',
          'Propose one parameter change to the user, after try_parameters showed it holds up. It is replayed again and shown in the Parameters tab with the evidence, to apply or dismiss (applied at once if the user switched automatic mode on). Refused when it does not hold up.',
          { parameter: z.enum(PARAMS.map((p) => p.key) as [string, ...string[]]), value: z.number(), why: z.string().max(300).describe('Why, in one or two plain sentences, naming what you saw in the graph') },
          async ({ parameter, value, why }) => {
            const t = performance.now();
            const r = await this.testParam(parameter, value);
            const out = 'error' in r ? r : paramDef(parameter)!.limit ? { error: 'Not sent: this is a stowage limit, which only people set.' } : r.holdsUp ? { sent: true, ...r.suggestion } : { error: 'Not sent: it does not beat the current values in every replay.' };
            emit({ type: 'tool_result', name: 'suggest_parameter', env: 'error' in out ? out : { rows: [out], rowCount: 1, elapsed_ms: performance.now() - t } });
            if (!('error' in r) && 'sent' in out) emit({ type: 'suggestion', suggestion: r.suggestion, why });
            return asText(out);
          },
        ),
        tool(
          'record_explanation',
          'Save your conclusion as an (:Explanation) node in the graph, linked to what it explains and to the root causes it blames, so it can be found again by full-text search and through similar incidents. Call it once per question, after you have reached the answer.',
          {
            about: z.string().describe('Id of what you explained: an alarm (AL…), a machine (QC05, T21, RTG01), a vessel visit (AE5-W1) or a stoppage (BD…, RF…)'),
            text: z.string().max(800).describe('Your explanation in two or three sentences, with the chain as A → B → root cause and the minutes'),
            recommendations: z.array(z.string().max(200)).max(5).optional().describe('What the shift manager should do, most useful first'),
            blames: z.array(z.object({ id: z.string(), minutes: z.number() })).max(6).optional().describe('Root causes by id (stoppage BD…/RF…/HO…, machine, vessel visit or cause) with the minutes of delay each explains'),
          },
          async (input) => {
            const rec = await this.recordExplanation(input);
            emit({ type: 'explanation', record: rec });
            emit({ type: 'tool_result', name: 'record_explanation', env: { rows: [{ id: rec.id, verified: rec.verified ?? null }], rowCount: 1 } });
            // Tell the agent when its blame did not match the trace, so it can correct itself before answering.
            return asText({ saved: rec.id, verified: rec.verified ?? null, check: rec.check });
          },
        ),
        tool(
          'try_fix',
          'Re-run the terminal simulation with and without a fix for one QC or RTG breakdown (QC: the other QCs on the vessel spread over its bays, joined by an idle QC from the next berth if there is one; RTG: a spare RTG with a standby gang takes its blocks) and compare waiting, vessel time, moves and cost terminal-wide. For a breakdown still under way (mode "act from now"): the cover starts now plus 15 min to set it up, only what happens from now counts, and the result is given over five likely repair times, since nobody knows yet when the repair ends; quote how many of them favour acting and the range. For a breakdown that is over (mode "looking back"): had it been covered when it broke; a lesson for next time, not advice for now. A projection: it runs past the current time.',
          { stoppage: z.string().describe('Breakdown id (BD…) of a QC or an RTG') },
          async ({ stoppage }) => {
            const sim = this.sim!;
            const ev = sim.equipmentEvents.find((e) => e.id === stoppage);
            if (!ev || ev.start > sim.now || ev.kind !== 'breakdown' || (ev.eq.kind !== 'QC' && ev.eq.kind !== 'RTG')) return asText({ error: `${stoppage} is not a QC or RTG breakdown so far` });
            const t = performance.now();
            const target = { id: ev.id, machine: ev.eq.id, start: ev.start };
            // Still broken: the decision that can still be taken, from now, over likely repair times. The
            // repair end the simulator already drew is never used (the graph does not know it either).
            if (breakdownOngoing(sim, ev.id)) {
              const n = tryFixNow(sim.cfg, target, sim.now);
              const out = {
                mode: 'act from now',
                stoppage: n.stoppage, machine: n.machine, fix: n.action,
                now: simClock(n.now), coverInPlaceAt: simClock(n.coverAt), downSoFarMin: Math.round(n.elapsedMin), repairRangeMin: n.repairRangeMin, repairModelMismatch: n.modelMismatch, futuresVaryOnly: 'repair time; not a probability over other future conditions',
                verdict: n.headline,
                futures: n.futures.map((f) => ({ repairStillToGoMin: Math.round(f.remainingMin), qcWaitSavedMin: Math.round(f.result.asRun.waitMin.QC - f.result.withFix.waitMin.QC), vesselHoursSaved: Math.round(f.result.verdict.vesselSavedH * 10) / 10, netUsd: Math.round(f.result.verdict.net), act: f.result.verdict.act })),
                actsInFutures: `${Math.round(n.actShare * n.futures.length)} of ${n.futures.length}`,
              };
              emit({ type: 'tool_result', name: 'try_fix', env: { rows: [{ ...out, netUsd: Math.round(n.net.median) }], rowCount: 1, elapsed_ms: performance.now() - t } });
              return asText(out);
            }
            // Over: a look back ("had we covered it when it broke"), not advice for now.
            const r = tryFix(sim.cfg, target, Math.max(sim.now, ev.end) + 4 * 3600);
            const brief = (x: typeof r.asRun) => ({ moves: x.moves, waitMin: Object.fromEntries(Object.entries(x.waitMin).map(([k, v]) => [k, Math.round(v)])), costUsd: Math.round(x.cost.total), rolled: x.rolled, vessels: x.vessels.map((v) => ({ id: v.id, movesLeft: v.left, departed: v.departedAt === null ? null : simClock(v.departedAt) })) });
            const out = { mode: 'looking back', stoppage: r.stoppage, machine: r.machine, fix: r.action, from: simClock(r.from), to: simClock(r.horizon), asRun: brief(r.asRun), withFix: brief(r.withFix), savedUsd: Math.round(r.asRun.cost.total - r.withFix.cost.total), verdict: r.verdict.headline, fixCostUsd: Math.round(r.verdict.fixCost), netUsd: Math.round(r.verdict.net), vesselHoursSaved: Math.round(r.verdict.vesselSavedH * 10) / 10, log: r.log.slice(0, 6) };
            emit({ type: 'tool_result', name: 'try_fix', env: { rows: [out], rowCount: 1, elapsed_ms: performance.now() - t } });
            return asText(out);
          },
          { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true } },
        ),
        tool(
          'try_closure',
          'Plan maintenance on a yard block or section: re-run the terminal simulation with it closed (no stacking or picking there) for some hours, starting at each of up to 5 times 3 h apart from a given start, and with it open, averaged over 4 replays, and compare waiting, its cost, vessel time and boxes rolled terminal-wide. A projection: it runs past the current time and takes several seconds. Use it when asked when to close a block, or what closing one costs.',
          { block: z.string().describe('Yard block id, e.g. BA3, or several comma-separated for a section, e.g. BB1,BB2,BB3,BB4,BB5,BB6'), hours: z.number().min(1).max(12).describe('How long it is closed'), start: z.number().describe('Earliest start, sim seconds (default: now)').optional(), options: z.number().min(1).max(5).describe('How many start times to compare, 3 h apart').optional() },
          async ({ block, hours, start, options }) => {
            const sim = this.sim!;
            const ids = block.split(',').map((b) => b.trim()).filter(Boolean);
            const bad = ids.filter((id) => !sim.blocks.some((b) => b.id === id));
            if (!ids.length || bad.length) return asText({ error: `${bad.join(', ') || block} is not a yard block` });
            const t = performance.now();
            const s0 = start ?? sim.now;
            const r = tryClosure(sim.cfg, ids, hours, Array.from({ length: options ?? 4 }, (_, i) => s0 + i * 3 * 3600));
            const out = {
              block,
              hours,
              comparedFrom: simClock(r.from),
              to: simClock(r.horizon),
              replays: r.replays,
              verdict: r.headline,
              options: r.options.map((o) => ({ start: simClock(o.from), costUsd: Math.round(o.cost), rangeUsd: [Math.round(o.costLow), Math.round(o.costHigh)], extraQcWaitH: +o.extraWaitH.QC.toFixed(1), extraTruckRtgWaitH: +o.extraWaitH.Truck.toFixed(1), vesselHoursLost: +o.vesselLostH.toFixed(1), extraRolled: Math.round(o.extraRolled), boxesInBlock: o.boxes, dueOutWhileClosed: o.dueOut })),
            };
            emit({ type: 'tool_result', name: 'try_closure', env: { rows: [out], rowCount: 1, elapsed_ms: performance.now() - t } });
            return asText(out);
          },
          { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true } },
        ),
      ],
    });
    // relate's own MCP server over the store on disk, read-only.
    if (this.viaMcp && this.mcpCommand) {
      return {
        relate: { type: 'stdio' as const, command: this.mcpCommand, args: this.mcpArgs() },
        memory,
      };
    }
    return {
      memory,
      relate: createSdkMcpServer({
        name: 'relate',
        version: '1.2.0',
        tools: [
          tool(
            'get_schema',
            'Describe the graph: node labels with counts and property keys, relationship types with their endpoint labels, counts and property keys.',
            {},
            async () => {
              const t = performance.now();
              const s = this.getSchema();
              emit({ type: 'tool_result', name: 'get_schema', env: { rows: [s], rowCount: 1, elapsed_ms: performance.now() - t } });
              return asText(s);
            },
            { annotations: ro },
          ),
          tool(
            'read_cypher',
            `Execute one read-only Cypher statement on the terminal graph and return its rows (at most ${MAX_ROWS}; rowCount tells the total). $now is always bound to the current simulation time. Write and schema statements are rejected.`,
            { statement: z.string().describe('One Cypher statement'), parameters: z.record(z.string(), z.any()).optional().describe('Values for $name parameters') },
            async ({ statement, parameters }) => {
              const env = this.readCypher(statement, parameters);
              emit({ type: 'tool_result', name: 'read_cypher', statement, params: parameters || null, env });
              return asText(env);
            },
            { annotations: ro },
          ),
        ],
      }),
    };
  }

  /** The parameters of the scored rules, for the system prompt. Empty on today's rules. */
  private paramsPrompt(): string {
    const sim = this.sim!;
    if (!sim.policy) return '';
    const pc = (x: number) => `${Math.round(x * 100)}%`;
    const rows = PARAMS.map((d) => {
      const i = sim.policy!.influence(d.key);
      return `  - ${d.key} (${d.group}, ${d.rule}: ${d.label}, ${d.unit}${d.limit ? '; a stowage limit only people set, never suggest it' : ''}): now ${sim.policy!.params[d.key]}, started at ${d.start}, range ${d.min} to ${d.max}. ${d.help} Steers ${pc(i.steers)} of its last 24 h decisions; ${pc(i.sensitive)} would change if it were halved or doubled.`;
    });
    const s = score(sim, Math.max(0, sim.now - 86400));
    return `- Parameters: this run decides yard planning, equipment control and vessel planning by penalty points (one point is worth one second, the lowest total wins), with these settings:
${rows.join('\n')}
  Last 24 h: ${s.mph.toFixed(1)} moves per hour per QC alongside. Changes so far are the ParameterChange nodes. When asked to tune, or when delays point at the rules rather than at a breakdown: form one hypothesis from the graph, test it with try_parameters (one parameter at a time; each call replays the run several times and takes a while, so at most four calls), and call suggest_parameter only when its result says it holds up. The person, or the automatic mode they switched on, applies it. A yard change needs about a week to show and an equipment or vessel planning change two shifts, so do not judge a recent change by what happened just after it, and do not stack a new one on top. Say when nothing beats the current values.
`;
  }

  systemPrompt(): string {
    const sim = this.sim!;
    const c = sim.cfg;
    return `You are an operations analyst for a container transshipment terminal. The terminal is a simulation. You explain what is happening now, and you explain or justify the delays of vessel visits, quay cranes (QC), trucks and RTG yard cranes, tracing each delay back to the disruption that started it.

You can read a relate graph database (openCypher) with read-only Cypher. You cannot change it, except for one tool, record_explanation, which saves your conclusion as an Explanation node.

The graph holds what the terminal knows up to now, ${simClock(sim.now)} (t = ${Math.round(sim.now)} s, shift ${sim.shift + 1}). Nothing after now exists: a vessel's final delay is only known once it has arrived.

Times are simulation seconds from Monday 00:00 of week 1 (day = floor(t / 86400), Monday = day 0). Shifts are ${c.shiftH} h (shift index = floor(t / ${c.shiftH * 3600}), shown to users as index + 1). Report times as "Week 1 Tue 14:20" and durations in minutes or hours, never raw seconds.

${GRAPH_MODEL}

Rules of the terminal:
- Traffic level: ${scenarioById(c.scenario).name}. ${scenarioById(c.scenario).description}
- Terminal: ${TERMINAL_DESCRIPTION} QCs only move between berths of the same quay.
- Discharge: QC lifts the box off the vessel, sets it on a truck, the truck drives to a yard block, an RTG stacks it. Load is the reverse: a truck is sent to the box's block, the RTG picks the box onto it, the truck drives to the QC, the QC puts it on the vessel.
- ${sim.policy ? 'Trucks are one shared pool: each free truck goes to the QC that needs it most.' : `Each QC has ${c.trucksPerQc} trucks of its own.`} Each RTG serves ${c.blocksPerRtg} block(s); moving between blocks takes ${Math.round(c.rtgBlockChangeS / 60)} min.
- Alarms (Alarm.kind): vessel_at_risk when a berthed vessel's forecast finish (moves left at its gross rate over the last hour) passes its planned stay, counted from berthing, by ${c.alarms.vesselRiskMin} min, and again at each further ${c.alarms.vesselRiskMin} min; qc_starved when a working QC makes under ${Math.round(c.alarms.qcStarvedShare * 100)}% of the planned ${c.plannedQcMovesPerHour} moves/h over ${c.alarms.qcStarvedWindowMin} min without being stopped itself; equipment_idle when a QC with work completes nothing for ${c.alarms.qcIdleMin} min; yard_hotspot when ${c.alarms.hotspotTrucks}+ trucks have queued at one RTG for ${c.alarms.hotspotMin}+ min; yard_productivity (raised on a Shift, once a shift) when, an hour into the shift with vessels working, the RTGs with a gang average under ${c.alarms.yardMovesPerRtgHour} moves/h: too many gangs for the work reaching the yard (plan is ${c.plannedRtgMovesPerHour} moves/h per RTG); order_overdue when a move is slower than ${Math.round(c.alarms.orderPercentile * 100)}% of the same kind of move over the last ${c.alarms.orderWindowH} h (never under ${c.alarms.orderFloorMin} min). Vessel at risk is the one that matters most; trace it to the QC and then to the root cause.
- Equipment breaks down, refuels (trucks and RTGs) and hands over at each shift change (${c.handoverMin} min). QCs stop in storms (wind over their limit; about ${c.weather.stormsPerWeek} a week). A wrong stowage plan makes a QC restow (move boxes stowed on top away and back) and jam twistlocks; these are the vessel's fault, not the crane's: blame the vessel visit (ON_VISIT) and say so.
- A vessel leaves at its cut-off (planned departure + ${c.cutoffGraceH} h) when the only boxes left to load have not reached the yard, usually because the vessel bringing them is late. Those boxes roll to the service's next call.
- Root causes are what a chain of waits ends in: a breakdown, a refuel, a shift handover, a storm, a bad stowage plan (restows, jammed twistlocks), a machine busy at the block with other trucks (a queue: w.presence = 'queue'), an RTG away working another block (w.presence = 'absent'; too few RTGs for the blocks), a late vessel whose boxes have not arrived, a full yard, or simply too many trucks queuing at one place.

How to work:
- Start from the thing asked about. For equipment, read its current state and WAITING_FOR, then its WAITED_FOR waits and HAD stoppages in the period asked (default: the last hour, WHERE w.end > $now - 3600). Follow WAITED_FOR from what it waited for, within the same time window, until you reach a stoppage, a vessel or a Cause. WAITED_FOR and WAITING_FOR are inferred by rules from the observed wait facts (WAITED_ON / WAITING_ON); say which rule linked a step when it matters (w.rule), and check the facts if a link looks doubtful. An alarm says only what fired: start from what it was RAISED_ON (for a vessel, the QCs that worked it in the hour before) and trace from there.
- At every step of the chain also check WAITING_FOR and the machine's state: a wait that is still open is only a WAITING_FOR edge, not a WAITED_FOR yet. Never call a machine "busy" while it is itself waiting or broken; keep following until the chain ends, e.g. "QC05 is waiting because T21 is waiting because RTG01 is broken down (62 min so far)". A machine is only the root cause as "busy" when it had no wait and no stoppage in that time and others queued for it.
- For a vessel visit, compare planned and actual arrival (delayH or overdueH), time at anchorage (berthedAt - arrivedAt), productivity of its QCs (LEG counts per hour), the waits of its QCs and their trucks, and boxes rolled.
- Quantify: minutes lost per cause, number of alarms, moves per hour. Prefer aggregates and LIMIT; one statement per call; use parameters.
- Cross-vessel knock-on (blast radius): some transshipment boxes go to a vessel already alongside, so a vessel slow to discharge holds up another's loading. From a slowed vessel V, find the connecting vessels W through (V)<-[:ARRIVED_ON]-(:Container)-[:DEPARTS_ON]->(W), how many of those boxes are still aboard (Container.loc 'vessel'), V's discharge left (plannedDischarge - dischargeDone) at its last hour's rate, and W's cut-off; trucks of W's QCs WAITED_FOR / WAITING_FOR V (rule 'inbound cargo') show it is already biting. Say which boxes may roll and which vessel may leave late, and follow W's own connections one hop further if W is at risk. In a cause trace, a truck waiting for V leads to V's QCs and why they were slow.
- For the impact of a stoppage (forward, from the root cause): find who is WAITING_FOR the stopped machine now and who WAITED_FOR it since the stoppage started, then who waited for those, up to the QCs and the vessel visits they work. A truck held up means its QC (WORKS_FOR) is next. For an RTG, count the boxes still in its blocks (loc 'yard', IN_BLOCK) per departing vessel and compare each vessel's cut-off with when the RTG is likely back: the average durationS of finished stoppages of the same kind for that machine type is the estimate. Say which boxes are at risk of rolling.
- Memory: when the root is a breakdown or refuel, look up similar past incidents with the incident_sig vector index (from the Incident with the stoppage's id) and any Explanation that BLAMES them, and say whether this happened before and what was advised then. An Explanation with verified = false (or none) was never confirmed by the trace: say its advice is unverified and do not lean on it. Use the memory_text full-text index to find what was concluded earlier about a machine or vessel. When you have your answer, call record_explanation: about = the id asked about, a two or three sentence explanation with the chain, your recommendations, and the root causes it blames by id (stoppage ids like BD… where there is one) with minutes. It checks the causes you blame against the trace; if it answers verified: false, look again and correct your answer (you may record once more).
- After the cause, recommend what the shift manager can do now, ranked by how much waiting it saves, and back each one with numbers from the graph. Typical actions:
  - Broken or refuelling RTG: send another RTG to cover its block(s): find RTGs that are idle or have little queued work (state, WAITING_FOR and recent LEG counts, (:RTG)-[:ASSIGNED_TO]->(:YardBlock)), and say what it would leave uncovered; or bring a spare crane in if none can be spared.
  - Short of crew (a NoCrew stoppage, or a busy RTG covering blocks whose own RTG had no gang): compare Shift.gangsOrdered and gangsPresent with the work ahead (yard boxes for vessels alongside or due within 12 h, by block) and recommend how many RTG gangs to order for the next shift, e.g. 'order 1 extra RTG gang for the 18:00 shift'. A NoCrew stoppage's cause says whether the gang was not ordered or did not turn up.
  - Yard productivity drop: too many gangs for the work; say how many the next shift needs at ${c.plannedRtgMovesPerHour} moves/h each and how many could be released or moved.
  - Resequence the vessel: load first from blocks whose RTG is working, while the broken one is repaired. Find the vessel's boxes still in the yard and their blocks ((:Container {loc: 'yard'})-[:DEPARTS_ON]->(:VesselVisit), -[:IN_BLOCK]->(:YardBlock)) and count how many could be loaded meanwhile.
  - Too many trucks queued at one RTG or QC: move trucks to another QC, or spread the plan across more blocks.
  - Late feeder vessel: say which boxes and connecting vessels are at risk of rolling, by the cut-off.
  - Broken QC: move its trucks to the other QCs on the vessel and say what that does to the planned departure.
  The simulation does not carry out these actions; say so if asked, and say they are advice.
${this.paramsPrompt()}- Planned maintenance: when asked when to close a yard block (or what closing it costs), call try_closure and quote its verdict: a start costs something only when its whole range over the replays is above zero; otherwise say it is within the noise.
- Try the fix: for a QC or RTG breakdown that matters, call try_fix with its id before recommending cover. It re-runs the terminal with and without the cover and gives moves, waiting and cost both ways; quote its verdict, operational effects first (QC waiting, vessel time), money last and as an estimate. For a breakdown still under way it answers "should we act now?" over several likely repair times: say in how many of them acting helps and give the range, not one number. For one that is over it is a look back, a lesson for next time. If the fix did not help (it can, e.g. a QC pulled from the next berth slows that vessel), say so and recommend something else.
- Cost: put a dollar figure on each root cause and on each recommendation (what it would save), with these rates (US$; some sourced, some assumptions, say so if asked): labour $${COST_RATES.labourPerHour} per person-hour, ${COST_RATES.crew.QC} people per QC and 1 per RTG or truck, paid while the machine waits or stands (not for a machine without a crew); fuel/power while waiting: RTG ${COST_RATES.idleDieselPerHour.RTG} L/h and truck ${COST_RATES.idleDieselPerHour.Truck} L/h of diesel at $${COST_RATES.dieselPerLitre}/L, QC ${COST_RATES.idlePowerKWhPerHour.QC} kWh/h at $${COST_RATES.powerPerKWh}/kWh, none for a broken machine; lost productivity: a QC with work that waits or stands loses ${COST_RATES.qcMovesPerHour} moves an hour, each valued at the operator's cost per move of $${COST_RATES.costPerMove}. Count lost moves on QCs only (a yard or truck delay costs moves only through the QC it holds up), so a root cause costs the QC minutes it explains at about $${Math.round(COST_RATES.crew.QC * COST_RATES.labourPerHour + COST_RATES.qcMovesPerHour * COST_RATES.costPerMove)}/h plus the truck and RTG minutes at about $${Math.round(COST_RATES.labourPerHour)}/h. Give the total and the split (labour, fuel/power, moves lost). Basis of the rates: ${COST_SOURCES.map((c) => `${c.rate} ${c.value} (${c.basis})`).join('; ')}.
- Answer in plain English for a terminal operations manager, short. Name equipment, vessels and boxes by id, give the chain as A → B → root cause, say which data supports each claim and how sure you are.`;
  }

  /** Ask the agent; `onEvent` gets {type: 'sync'|'text'|'tool'|'tool_result'|'turn_end'|'result'|'error', …}. One run at a time. */
  ask(input: AskInput, onEvent: (ev: AgentEvent) => void): Promise<string | null | undefined> {
    const job = this.queue.then(() => this.doAsk(input, onEvent));
    this.queue = job.catch(() => {});
    return job;
  }

  private async doAsk({ prompt, t, scenario, seed, blocksPerRtg, rules, changes, selected, sessionId, signal }: AskInput, onEvent: (ev: AgentEvent) => void) {
    onEvent({ type: 'syncing', t });
    const { ms, rebuilt } = this.syncTo(scenario ?? 'grounded', seed, blocksPerRtg, t, rules, changes);
    // relate's MCP server: check it starts and answers on this store before handing it to the agent. If it
    // does not, answer with the built-in read tools on the same graph rather than an agent with no graph.
    this.viaMcp = false;
    if (this.mcpCommand) {
      const problem = await probeMcp(this.mcpCommand, this.mcpArgs(), this.env);
      this.viaMcp = !problem;
      if (problem && problem !== this.mcpProblem) console.warn(`[agent] relate MCP server did not start (${this.mcpCommand} ${this.mcpArgs().join(' ')}): ${problem}. Using the built-in read tools.`);
      this.mcpProblem = problem;
      // The store is written by the @relate/relate library; an older relate CLI cannot always read it.
      const hint = !problem
        ? ''
        : /legacy|cypherlite/i.test(problem)
          ? ` The store was written by an older @relate/relate library than the relate CLI: run \`npm install\` so the app uses @relate/relate ${RELATE_LIB_VERSION}, then restart \`npm run dev\`.`
          : /storage error|parquet|manifest|format/i.test(problem)
            ? ` The relate CLI is probably older than the @relate/relate library that wrote the store (${RELATE_LIB_VERSION}): run \`relate upgrade\` and check \`relate --version\`.`
            : '';
      if (problem) onEvent({ type: 'notice', message: `relate's MCP server did not start (${problem}), so this answer uses the built-in read tools on the same graph.${hint}` });
    }
    onEvent({ type: 'sync', t, ms, rebuilt, time: simClock(t), via: this.viaMcp ? 'relate MCP server' : 'built-in read tools' });
    this.question = prompt;
    this.listener = onEvent;
    const abortController = new AbortController();
    signal?.addEventListener('abort', () => abortController.abort());
    const sel = selected ? ` The user has ${selected} selected.` : '';
    const context = `[App state: ${simClock(t)}, shift ${this.sim!.shift + 1}.${sel}]\n\n`;
    let session = sessionId;
    const paramTools = this.sim!.policy ? ['mcp__memory__try_parameters', 'mcp__memory__suggest_parameter'] : [];
    try {
      for await (const m of query({
        prompt: context + prompt,
        options: {
          mcpServers: this.mcpServers(),
          tools: [],
          allowedTools: this.viaMcp ? ['mcp__relate', 'mcp__memory__record_explanation', 'mcp__memory__try_fix', 'mcp__memory__try_closure', ...paramTools] : ['mcp__relate__get_schema', 'mcp__relate__read_cypher', 'mcp__memory__record_explanation', 'mcp__memory__try_fix', 'mcp__memory__try_closure', ...paramTools],
          permissionMode: 'dontAsk',
          strictMcpConfig: true,
          settingSources: [],
          systemPrompt: this.systemPrompt(),
          includePartialMessages: true,
          maxTurns: 30,
          model: this.model,
          resume: sessionId || undefined,
          abortController,
          env: this.env,
        },
      })) {
        const msg = m as any;
        if (msg.session_id) session = msg.session_id;
        if (msg.type === 'system' && msg.subtype === 'init') {
          const down = (msg.mcp_servers || []).filter((x: { status: string }) => x.status !== 'connected');
          if (down.length) console.warn('[agent] MCP servers not connected:', JSON.stringify(down));
        }
        if (msg.type === 'stream_event' && msg.event?.type === 'content_block_delta' && msg.event.delta?.type === 'text_delta') onEvent({ type: 'text', delta: msg.event.delta.text });
        else if (msg.type === 'assistant') {
          for (const b of msg.message?.content || []) if (b.type === 'tool_use') onEvent({ type: 'tool', id: b.id, name: String(b.name).replace(/^mcp__(relate|memory)__/, ''), input: b.input });
          onEvent({ type: 'turn_end' });
        } else if (msg.type === 'user' && this.viaMcp) {
          // Results from relate's MCP server do not pass through our handlers: report them here.
          for (const b of msg.message?.content || []) if (b.type === 'tool_result') onEvent({ type: 'tool_result', id: b.tool_use_id, env: mcpResultEnv(b) });
        } else if (msg.type === 'result') {
          onEvent({ type: 'result', ok: msg.subtype === 'success' && !msg.is_error, subtype: msg.subtype, text: msg.result, turns: msg.num_turns, costUsd: msg.total_cost_usd, durationMs: msg.duration_ms, sessionId: msg.session_id });
        }
      }
    } catch (e) {
      onEvent({ type: 'error', message: abortController.signal.aborted ? 'Stopped.' : explain(e) });
    } finally {
      this.listener = null;
    }
    return session;
  }
}

/**
 * Start relate's MCP server the way the Agent SDK will and send it an MCP `initialize`. Returns null when it
 * answers, else why not (not installed, exited with its stderr, or no answer in time). The SDK only reports
 * "Connection closed" when a stdio server exits, which hides the reason.
 */
function probeMcp(command: string, args: string[], env: Record<string, string | undefined>, timeoutMs = 20000): Promise<string | null> {
  return new Promise((done) => {
    let stderr = '';
    let out = '';
    let settled = false;
    const finish = (why: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin?.end();
        child.kill();
      } catch {}
      done(why);
    };
    const child = spawn(command, args, { env: env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => finish(`no answer to MCP initialize in ${timeoutMs / 1000} s${stderr ? ': ' + tail(stderr) : ''}`), timeoutMs);
    child.on('error', (e: NodeJS.ErrnoException) => finish(e.code === 'ENOENT' ? `"${command}" was not found on the PATH; install the relate CLI or set RELATE_MCP to the path of the binary` : String(e.message || e)));
    child.on('exit', (code, sig) => finish(`it exited with ${code ?? sig}${stderr ? ': ' + tail(stderr) : ''}`));
    child.stderr!.on('data', (d) => (stderr += d));
    child.stdout!.on('data', (d) => {
      out += d;
      for (const line of out.split('\n')) {
        try {
          const m = JSON.parse(line);
          if (m.id === 1) return finish(m.error ? `initialize failed: ${m.error.message || JSON.stringify(m.error)}` : null);
        } catch {}
      }
    });
    child.stdin!.on('error', () => {});
    child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'terminal-delay-graph-probe', version: '1' } } }) + '\n');
  });
}

/** What the Agent tab shows for a result from relate's MCP server: its error text, or how many rows it returned. */
export function mcpResultEnv(b: { is_error?: boolean; content?: unknown }): Record<string, unknown> {
  const text = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c: any) => (c && typeof c.text === 'string' ? c.text : '')).join('\n') : '';
  if (b.is_error) return { error: text.trim().slice(0, 400) || 'error' };
  try {
    const j = JSON.parse(text);
    const rows = Array.isArray(j) ? j : Array.isArray(j?.rows) ? j.rows : Array.isArray(j?.records) ? j.records : null;
    if (j && typeof j === 'object' && !Array.isArray(j) && j.error) return { error: String(j.error).slice(0, 400) };
    if (rows) return { rowCount: Number(j?.rowCount ?? j?.row_count ?? rows.length) || rows.length, truncated: !!j?.truncated };
  } catch {}
  return {};
}

function tail(s: string): string {
  const t = s.trim().split('\n').filter(Boolean).slice(-3).join(' / ');
  return t.length > 400 ? '…' + t.slice(-400) : t;
}

function explain(e: unknown): string {
  const msg = String((e as Error)?.message || e);
  if (/api key|apiKey|authentication|401|log ?in/i.test(msg)) return `${msg}\n\nThe agent needs a Claude credential: put ANTHROPIC_API_KEY=… in .env and restart \`npm run dev\`.`;
  return msg;
}

// Results from the Node library can hold bigint and typed values; make them JSON-safe.
function plain(v: unknown): unknown {
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (o.kind === 'node') return { labels: o.labels, ...(plain(o.properties) as object) };
    if (o.kind === 'relationship') return { type: o.type, ...(plain(o.properties) as object) };
    if (v.constructor && v.constructor !== Object) return String(v);
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, plain(x)]));
  }
  return v;
}
