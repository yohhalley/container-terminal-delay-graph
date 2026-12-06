// Writes one relate store per scenario into stores/, so the graph can be inspected without running the app:
//   npm run stores            (or: node --experimental-strip-types scripts/build-stores.ts [days] [dir|rl] [scenario] [name])
//   npm run stores:week       the demo week: grounded, all of Week 1, in stores/demo-week (the app's Demo week button)
//   LAYOUT=valencia builds them on the Valencia layout; STORES_DIR=... writes them elsewhere.
// Each store holds what the app's graph holds after `days` simulated days of that scenario (seed 7, two blocks
// per RTG): the plan, the observed facts, the inferred waits, incidents and indexes. Open one with the relate
// CLI (`relate serve --mcp stdio --database stores/grounded --read-only`)
// or from Node with `Database.open('stores/grounded', true)`. A directory store is a manifest plus Parquet files
// (about 6 MB for three days); the single-file .rl format is ten times larger for the same graph.

import { createRequire } from 'node:module';
import { mkdirSync, rmSync, statSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Terminal } from '../src/sim/terminal.ts';
import { GraphExporter, simClock } from '../src/graph/export.ts';
import { SCENARIOS, scenarioConfig } from '../src/sim/scenarios.ts';

const require = createRequire(import.meta.url);
const { Database } = require('@relate/relate');

const days = Number(process.argv[2] ?? 3);
const format = process.argv[3] === 'rl' ? 'rl' : 'dir';
const only = process.argv[4];
const layout = process.env.LAYOUT ?? 'classic';
const name = process.argv[5];
const OUT = resolve(process.cwd(), process.env.STORES_DIR ?? 'stores');
mkdirSync(OUT, { recursive: true });

const size = (p: string): number => {
  const st = statSync(p);
  return st.isDirectory() ? readdirSync(p).reduce((a, f) => a + size(join(p, f)), 0) : st.size;
};

const summary: Record<string, unknown>[] = [];
for (const s of SCENARIOS.filter((x) => !only || x.id === only)) {
  const t0 = performance.now();
  const id = name ?? s.id;
  const path = join(OUT, format === 'rl' ? `${id}.rl` : id);
  rmSync(path, { recursive: true, force: true });
  const db = Database.open(path);
  const conn = db.connect();
  const sim = new Terminal(scenarioConfig(s.id, 7, 2, layout));
  const ex = new GraphExporter(sim);
  const run = (stmts: { cypher: string; params: Record<string, unknown> }[]) => {
    for (const st of stmts) conn.query(st.cypher, st.params);
  };
  run(ex.init());
  for (let t = 1800; t <= days * 86400; t += 1800) {
    sim.advanceTo(t);
    run(ex.delta());
  }
  db.checkpoint();
  const n = (q: string) => Number(conn.query(q).rows[0].n);
  const row = {
    scenario: s.id,
    name: s.name,
    file: `stores/${format === 'rl' ? `${id}.rl` : id}`,
    until: simClock(sim.now),
    nodes: n('MATCH (x) RETURN count(x) AS n'),
    relationships: n('MATCH ()-[r]->() RETURN count(r) AS n'),
    inferredWaits: n('MATCH ()-[r:WAITED_FOR]->() RETURN count(r) AS n'),
    alarms: n('MATCH (a:Alarm) RETURN count(a) AS n'),
    breakdowns: n('MATCH (b:Breakdown) RETURN count(b) AS n'),
    sizeMB: 0,
  };
  db.close?.();
  row.sizeMB = Math.round(size(path) / 1e5) / 10;
  summary.push(row);
  console.log(`${id}: ${row.nodes} nodes, ${row.relationships} relationships, ${row.sizeMB} MB, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
}
if (!only) writeFileSync(join(OUT, 'stores.json'), JSON.stringify({ days, seed: 7, blocksPerRtg: 2, ...(layout !== 'classic' ? { layout } : {}), stores: summary }, null, 2) + '\n');
