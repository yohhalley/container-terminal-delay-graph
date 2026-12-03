// The committed relate stores (one per scenario, built by `npm run stores`) open read-only and answer the
// same queries as the app: counts match stores/stores.json, the inferred waits are there, and a delay trace
// and the similar-incident search run on them.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildTrace } from '../src/graph/trace.ts';
import { Q_SIMILAR } from '../src/graph/memory.ts';

const require = createRequire(import.meta.url);
const { Database } = require('@relate/relate');
const root = resolve(process.env.STORES_ROOT ?? process.cwd());
const meta = JSON.parse(readFileSync(resolve(root, 'stores/stores.json'), 'utf8'));
const plain = (v: any): any => (typeof v === 'bigint' ? Number(v) : Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v);
for (const s of meta.stores) {
  const db = Database.open(resolve(root, s.file), true);
  const conn = db.connect();
  const q = (c: string, p = {}) => conn.query(c, p).rows.map(plain);
  assert.equal(q('MATCH (n) RETURN count(n) AS n')[0].n, s.nodes, `${s.scenario}: nodes`);
  assert.equal(q('MATCH ()-[r:WAITED_FOR]->() WHERE r.inferred RETURN count(r) AS n')[0].n, s.inferredWaits, `${s.scenario}: inferred waits`);
  const now = q("MATCH (k:Clock {id: 'sim'}) RETURN k.t AS t")[0].t;
  const relate: any = { exec: async (c: string, p: any) => ({ rows: q(c, p) }) };
  const [qc] = q('MATCH (e:QC)-[w:WAITED_FOR]->() WHERE w.end > $now - 3600 RETURN e.id AS id, sum(w.durationS) AS s ORDER BY s DESC LIMIT 1', { now });
  const tr = await buildTrace(relate, { kind: 'equipment', id: qc.id, from: now - 3600, to: now }, now);
  assert.ok(tr.queries.every((x) => !x.error) && tr.roots.length > 0, `${s.scenario}: trace`);
  const [inc] = q('MATCH (i:Incident {ongoing: false}) RETURN i.id AS id ORDER BY i.minutesHeld DESC LIMIT 1');
  assert.ok(q(Q_SIMILAR, { id: inc.id, now }).length > 0, `${s.scenario}: similar incidents`);
  console.log(`${s.scenario}: ${s.nodes} nodes, trace ${qc.id} → ${tr.roots.map((r) => r.title).join(', ')}; incidents like ${inc.id} found`);
  db.close?.();
}
console.log('stores ok');
