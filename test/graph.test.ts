// Export the simulation into relate (Node library) in steps, as the app does, and check the graph.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Terminal } from '../src/sim/terminal.ts';
import { GraphExporter } from '../src/graph/export.ts';

const require = createRequire(import.meta.url);
const { Database } = require('@relate/relate');
const days = Number(process.env.DAYS ?? 3);
const sim = new Terminal({ seed: 7 });
const ex = new GraphExporter(sim);
const conn = Database.open(':memory:').connect();
let ms = 0, n = 0;
const run = (stmts: { label: string; cypher: string; params: Record<string, unknown> }[]) => {
  for (const s of stmts) {
    const t = performance.now();
    try { conn.query(s.cypher, s.params); } catch (e) { console.error('FAILED', s.label, '\n', s.cypher); throw e; }
    ms += performance.now() - t; n++;
  }
};
run(ex.init());
console.log(`init ${n} statements ${ms.toFixed(0)} ms`);
for (let t = 600; t <= days * 86400; t += 600) { sim.advanceTo(t); run(ex.delta()); }
console.log(`${days} days: ${n} statements, ${(ms / 1000).toFixed(1)} s in relate`);
const q = (s: string, p = {}) => conn.query(s, p).rows;
for (const r of q('MATCH (n) RETURN labels(n)[0] AS l, count(*) AS c ORDER BY c DESC')) console.log(' ', r.l, Number(r.c));
for (const r of q('MATCH ()-[r]->() RETURN type(r) AS t, count(*) AS c ORDER BY c DESC')) console.log(' ', r.t, Number(r.c));
const done = sim.orders.filter((o) => o.completed !== null).length;
assert.equal(Number(q('MATCH (o:WorkOrder) WHERE o.completed IS NOT NULL RETURN count(o) AS c')[0].c), done);
assert.equal(Number(q('MATCH (a:Alarm) RETURN count(a) AS c')[0].c), sim.alarms.length);
const t0 = performance.now();
console.log(q(`MATCH (a:Alarm)-[r:ROOT]->(x) RETURN labels(x)[0] AS kind, r.reason AS reason, count(*) AS n ORDER BY n DESC LIMIT 6`).map((r: any) => `${r.kind} ${r.reason} ${r.n}`));
console.log(q(`MATCH (o:WorkOrder)-[l:LEG]->(e) WHERE o.completed IS NOT NULL WITH o, l, e ORDER BY l.seq RETURN o.id AS id, collect(e.id + ':' + l.step) AS legs LIMIT 2`));
console.log(`queries ${(performance.now() - t0).toFixed(0)} ms`);
console.log('graph ok');
