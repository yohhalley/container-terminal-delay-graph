// Scoring: how often does the graph's delay trace name the disruption that really caused an alarm?
//
// For every scenario and seed, run the terminal for two days, sync it into relate (in memory) every 30 min as
// the app does, and for each alarm whose cause the simulator knows (its own "waiting for" chain at the moment
// the alarm fired ends at a machine that was stopped, or at a late vessel), trace the alarm in the graph and
// compare the trace's root causes with that answer. The graph never sees the simulator's chain, its blockers
// or its disruption log (sim.disruptionLog()): it infers them from what a terminal would log.
//
// Baselines are what a dashboard without the graph could do at the moment the alarm fired, from the list of
// disruptions going on then: blame the stopped machine nearest the alarm's machine, or the one that stopped
// most recently. A third, stronger baseline is what a developer would write in ordinary application code
// from the operating system's own tables, with no graph and no temporal inference: follow the equipment
// assignments and job lists out of the alarm's machine (a QC to its pool of trucks, a truck to its QC and to
// the RTGs it is queued at or whose blocks its jobs use, an alarm on a vessel to the QCs at its berth),
// nearest first, and blame the first machine stopped right then (the longest-stopped one among equals), or the
// vessel being worked if it arrived more than an hour late. It uses only state at the moment of the alarm
// (never the simulator's "waiting for" links, which are the answer key).
//
// Usage: node --experimental-strip-types scripts/score.ts [seeds=20] [days=2] [firstSeed=1] [out=docs/scoring.json]
// Writes the JSON and prints a Markdown table (pasted into docs/scoring.md). Rules were tuned on seeds 1-20;
// `score.ts 20 2 21 docs/scoring-holdout.json` scores seeds 21-40, which no rule was ever tuned on.
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Terminal } from '../src/sim/terminal.ts';
import { scenarioConfig } from '../src/sim/scenarios.ts';
import { GraphExporter } from '../src/graph/export.ts';
import { buildTrace, rootIds } from '../src/graph/trace.ts';
import { STOPPED_STATES, type Alarm, type Equipment, type QC, type RTG, type Truck } from '../src/sim/model.ts';

const require = createRequire(import.meta.url);
const { Database } = require('@relate/relate');

// Each run goes in its own process (--one scenario seed), so its in-memory graph is freed when it ends.
const ONE = process.argv[2] === '--one';
const SEEDS = Number(process.argv[2] ?? 20);
const DAYS = Number(process.argv[ONE ? 5 : 3] ?? 2);
const FIRST = Number(process.argv[4] ?? 1);
const OUT = process.argv[5] ?? 'docs/scoring.json';
const SCENARIOS = ['grounded', 'overlap', 'heavy'];
const STEP = 120;
const SYNC = 1800;

interface Case {
  scenario: string;
  seed: number;
  alarm: string;
  kind: string;
  /** Machines in the simulator's chain, alarm machine first: 1 = the alarm's own machine was stopped. */
  hops: number;
  truth: string;
  truthKind: string;
  /** Traced right when the alarm fired (as in the app), and again at the end of the run (after the shift). */
  graphTop: string | null;
  graphRoots: string[];
  laterTop: string | null;
  laterRoots: string[];
  nearest: string | null;
  latest: string | null;
  /** Dependency-aware baseline: assignments and job lists followed in plain code (see the top of this file). */
  depends: string | null;
  traceMs: number;
}

const plain = (v: any): any => (typeof v === 'bigint' ? Number(v) : Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v);

async function runOne(scenario: string, seed: number): Promise<{ cases: Case[]; alarms: number; contention: number; knownRoot: number }> {
  const sim = new Terminal(scenarioConfig(scenario, seed, 2));
  const ex = new GraphExporter(sim);
  const conn = Database.open(':memory:').connect();
  const exec = (st: { cypher: string; params: Record<string, unknown> }[]) => { for (const s of st) conn.query(s.cypher, s.params); };
  const relate: any = { exec: async (q: string, p: any) => { try { return { rows: conn.query(q, p).rows.map(plain) }; } catch (e) { return { rows: [], error: String(e) }; } } };
  const byId = new Map<string, Equipment>();
  // What a dashboard knows when an alarm fires: the machines stopped right then, where they are, since when.
  const snapshot = new Map<string, { truth: { id: string; kind: string } | null; hops: number; nearest: string | null; latest: string | null; depends: string | null }>();
  let seen = 0;
  const live = new Map<string, { roots: string[]; ms: number }>();
  const trace = async (id: string, now: number) => {
    const t0 = performance.now();
    let roots: string[] = [];
    try {
      const tr = await buildTrace(relate, { kind: 'alarm', id }, now);
      // Keep the app's order (live stoppages first): top-1 is the first cause the user is shown.
      roots = rootIds(tr);
      if (tr.roots.length && roots[0] !== tr.roots[0].id.replace(/:late$/, '')) throw new Error('scored top differs from the trace');
    } catch (e) {
      console.error(scenario, seed, id, String(e).slice(0, 200));
    }
    return { roots, ms: performance.now() - t0 };
  };
  let contention = 0;

  exec(ex.init());
  const end = DAYS * 86400;
  for (let t = STEP; t <= end; t += STEP) {
    sim.advanceTo(t);
    if (t % SYNC === 0) exec(ex.delta());
    if (sim.alarms.length === seen) continue;
    if (!byId.size) for (const e of sim.allEquipment()) byId.set(e.id, e);
    const stopped = sim.allEquipment().filter((e) => STOPPED_STATES.includes(e.state));
    const active = sim.equipmentEvents.filter((e) => e.start <= t && e.end > t);
    const fresh = sim.alarms.slice(seen);
    seen = sim.alarms.length;
    for (const a of fresh) snapshot.set(a.id, answer(sim, a, stopped, active));
    if (!fresh.some((a) => snapshot.get(a.id)?.truth)) continue;
    // Live: sync now and trace the new alarms, as clicking them in the app would.
    exec(ex.delta());
    for (const a of fresh) if (snapshot.get(a.id)?.truth) live.set(a.id, await trace(a.id, t));
  }
  exec(ex.delta());

  // The answer key for one alarm, and the two baselines (taken at the step the alarm fired in).
  function answer(s: Terminal, a: Alarm, stopped: Equipment[], active: typeof sim.equipmentEvents) {
    const root = a.chain[a.chain.length - 1];
    const first = a.chain[0] ? byId.get(a.chain[0].id) : undefined;
    let truth: { id: string; kind: string } | null = null;
    if (root) {
      const eq = byId.get(root.id);
      if (eq && STOPPED_STATES.includes(root.state as any)) {
        const ev = s.equipmentEvents.find((e) => e.eq === eq && e.start <= a.at && e.end > a.at) ?? s.equipmentEvents.filter((e) => e.eq === eq && e.start <= a.at).at(-1);
        if (ev) truth = { id: ev.id, kind: ev.kind };
      } else if (!eq) {
        const v = s.callById.get(root.id) ? s.visits.find((x) => x.id === root.id) : undefined;
        if (v && (v.delayS > 3600 || (v.arrivedAt === null && a.at - v.scheduledArrival > 3600))) truth = { id: root.id, kind: 'late vessel' };
      }
    }
    let nearest: string | null = null;
    let latest: string | null = null;
    if (first && active.length) {
      const p = s.posOf(first);
      const evOf = (e: Equipment) => active.find((x) => x.eq === e);
      const cands = stopped.filter((e) => evOf(e));
      if (cands.length) {
        const d = (e: Equipment) => { const q = s.posOf(e); return Math.hypot(q.x - p.x, q.y - p.y); };
        nearest = evOf(cands.reduce((b, e) => (d(e) < d(b) ? e : b)))!.id;
      }
      latest = active.reduce((b, e) => (e.start > b.start ? e : b)).id;
    }
    // Late vessels count as going on for the baselines too: the nearest-machine baseline cannot name one, the
    // latest one names the vessel if it is the most recent thing to go wrong.
    return { truth, hops: a.chain.length, nearest, latest, depends: dependsBaseline(s, a, first, active) };
  }

  // The dependency-aware baseline: breadth first over assignments and job lists, nearest dependency first.
  function dependsBaseline(s: Terminal, a: Alarm, first: Equipment | undefined, active: typeof sim.equipmentEvents): string | null {
    const lateVisit = (v: { id: string; delayS: number } | null | undefined) => (v && v.delayS > 3600 ? v.id : null);
    const target = s.callById.get(a.target) ? s.visits.find((v) => v.id === a.target) : undefined;
    const start: Equipment[] = target ? s.qcs.filter((q) => q.visit === target) : [];
    if (first && !start.includes(first)) start.unshift(first);
    if (!start.length) return null;
    const neighbours = (e: Equipment): Equipment[] => {
      if (e.kind === 'QC') return (e as QC).trucks;
      if (e.kind === 'TRUCK') {
        const t = e as Truck;
        // The RTGs it is queued at or being served by, and the RTGs of the blocks its open jobs use.
        const rtgs = s.rtgs.filter((r) => r.serving?.truck === t || r.queue.some((q) => q.truck === t));
        for (const o of s.orders) if (o.completed === null && (o.holder === t || o.tasks.some((k) => k.eq === t && k.end === null))) {
          const r = o.container.block?.rtg;
          if (r && !rtgs.includes(r)) rtgs.push(r);
        }
        return [t.qc, ...rtgs];
      }
      return [];
    };
    const seen = new Set<Equipment>(start);
    let frontier = start;
    for (let hop = 0; hop < 5 && frontier.length; hop++) {
      const hits = frontier
        .map((e) => active.find((x) => x.eq === e))
        .filter((x): x is NonNullable<typeof x> => !!x)
        .sort((x, y) => x.start - y.start);
      if (hits.length) return hits[0].id;
      for (const e of frontier) {
        const late = e.kind === 'QC' ? lateVisit((e as QC).visit) : null;
        if (late) return late;
      }
      const next: Equipment[] = [];
      for (const e of frontier) for (const n of neighbours(e)) if (!seen.has(n)) { seen.add(n); next.push(n); }
      frontier = next;
    }
    return lateVisit(target ?? null);
  }

  const all = sim.alarms.filter((a) => a.chain.length && byId.has(a.chain[0].id));
  const known = all.filter((a) => snapshot.get(a.id)?.truth);
  for (const a of all) if (!snapshot.get(a.id)?.truth) contention++;
  const cases: Case[] = [];
  for (const a of known) {
    const snap = snapshot.get(a.id)!;
    const now = live.get(a.id)!;
    const later = await trace(a.id, sim.now);
    cases.push({
      scenario, seed, alarm: a.id, kind: a.kind, hops: snap.hops,
      truth: snap.truth!.id, truthKind: snap.truth!.kind,
      graphTop: now.roots[0] ?? null, graphRoots: now.roots, laterTop: later.roots[0] ?? null, laterRoots: later.roots,
      nearest: snap.nearest, latest: snap.latest, depends: snap.depends, traceMs: now.ms,
    });
  }
  return { cases, alarms: sim.alarms.length, contention, knownRoot: known.length };
}

if (ONE) {
  // Wait for the write to flush before exiting: on macOS a pipe write over 64 KB is cut off by process.exit.
  const json = JSON.stringify(await runOne(process.argv[3], Number(process.argv[4])));
  await new Promise<void>((done) => process.stdout.write(json, () => done()));
  process.exit(0);
}

const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : '–');
const all: Case[] = [];
const runs: { scenario: string; seed: number; alarms: number; contention: number; knownRoot: number; scored: number; ms: number }[] = [];
for (const sc of SCENARIOS) {
  for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
    const t = performance.now();
    const r = JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', fileURLToPath(import.meta.url), '--one', sc, String(seed), String(DAYS)], { maxBuffer: 1 << 28, encoding: 'utf8' })) as Awaited<ReturnType<typeof runOne>>;
    all.push(...r.cases);
    runs.push({ scenario: sc, seed, alarms: r.alarms, contention: r.contention, knownRoot: r.knownRoot, scored: r.cases.length, ms: performance.now() - t });
    const c = r.cases;
    console.error(`${sc} seed ${seed}: ${r.alarms} alarms, ${r.knownRoot} with a known root, scored ${c.length}: graph top ${pct(c.filter((x) => x.graphTop === x.truth).length, c.length)}, later ${pct(c.filter((x) => x.laterRoots.includes(x.truth)).length, c.length)}, any ${pct(c.filter((x) => x.graphRoots.includes(x.truth)).length, c.length)}, nearest ${pct(c.filter((x) => x.nearest === x.truth).length, c.length)}, latest ${pct(c.filter((x) => x.latest === x.truth).length, c.length)}, depends ${pct(c.filter((x) => x.depends === x.truth).length, c.length)} (${Math.round(performance.now() - t)} ms)`);
  }
}

// Top-1 columns first: every method gets one guess. Then the graph's recall within its (at most three)
// root causes, and after the shift.
const row = (label: string, c: Case[]) =>
  `| ${label} | ${c.length} | ${pct(c.filter((x) => x.graphTop === x.truth).length, c.length)} | ${pct(c.filter((x) => x.depends === x.truth).length, c.length)} | ${pct(c.filter((x) => x.nearest === x.truth).length, c.length)} | ${pct(c.filter((x) => x.latest === x.truth).length, c.length)} | ${pct(c.filter((x) => x.graphRoots.includes(x.truth)).length, c.length)} | ${pct(c.filter((x) => x.laterRoots.includes(x.truth)).length, c.length)} |`;
const lines = [
  '| | Alarms scored | Graph, live: top cause | Baseline: dependency walk | Baseline: nearest stopped machine | Baseline: most recent stoppage | Graph, live: within its 3 causes | Graph, after the shift: within its 3 causes |',
  '|---|---|---|---|---|---|---|---|',
  ...SCENARIOS.map((sc) => row(sc, all.filter((c) => c.scenario === sc))),
  row('**All**', all),
  row('Alarm machine itself stopped (1 hop)', all.filter((c) => c.hops === 1)),
  row('Cause 2 hops away', all.filter((c) => c.hops === 2)),
  row('Cause 3 or more hops away', all.filter((c) => c.hops >= 3)),
  ...[...new Set(all.map((c) => c.truthKind))].sort().map((k) => row(`Cause: ${k}`, all.filter((c) => c.truthKind === k))),
  ...[...new Set(all.map((c) => c.kind))].sort().map((k) => row(`Alarm: ${k}`, all.filter((c) => c.kind === k))),
];
const totalAlarms = runs.reduce((a, r) => a + r.alarms, 0);
const known = runs.reduce((a, r) => a + r.knownRoot, 0);
const ms = all.map((c) => c.traceMs).sort((a, b) => a - b);
const rootsMean = all.reduce((a, c) => a + c.graphRoots.length, 0) / Math.max(1, all.length);
// Precision: of the causes the graph names, the share that is the injected one (averaged over alarms).
const precision = all.reduce((a, c) => a + (c.graphRoots.includes(c.truth) ? 1 / c.graphRoots.length : 0), 0) / Math.max(1, all.length);
const summary = {
  seeds: SEEDS, firstSeed: FIRST, days: DAYS, scenarios: SCENARIOS,
  rootsMean: Math.round(rootsMean * 100) / 100, precision: Math.round(precision * 1000) / 1000,
  alarms: totalAlarms, withKnownRoot: known, contentionOnly: runs.reduce((a, r) => a + r.contention, 0), scored: all.length,
  traceMsMedian: Math.round(ms[Math.floor(ms.length / 2)] ?? 0), traceMsP95: Math.round(ms[Math.floor(ms.length * 0.95)] ?? 0),
  table: lines,
};
// Cases as rows under caseColumns, to keep the file small.
const caseColumns = Object.keys(all[0] ?? {}) as (keyof Case)[];
writeFileSync(new URL(`../${OUT}`, import.meta.url), JSON.stringify({ summary, runs, caseColumns, cases: all.map((c) => caseColumns.map((k) => c[k])) }));
console.log(lines.join('\n'));
console.log(`\n${totalAlarms} alarms; ${known} with a disruption at the end of the simulator's chain; ${all.length} traced. Trace median ${summary.traceMsMedian} ms, p95 ${summary.traceMsP95} ms. The graph names ${summary.rootsMean} causes on average; precision ${Math.round(precision * 100)}%.`);
