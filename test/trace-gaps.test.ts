// Regression test from the external review (6 Dec 2026): a stoppage that falls between two waits must not be
// blamed for them. QC01 waited for T01 over 0-100 s and again over 400-500 s; T01 broke down over 200-300 s,
// entirely in the gap. The trace used to keep only T01's first and last time (0-500 s) and blamed the breakdown
// for 1.67 min. A breakdown that does overlap a wait (T02 below) is still found, for that overlap only.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildTrace } from '../src/graph/trace.ts';

const require = createRequire(import.meta.url);
const { Database } = require('@relate/relate');
const conn = Database.open(':memory:').connect();
const plain = (r: Record<string, unknown>) => JSON.parse(JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
const relate: any = { exec: async (q: string, p: any) => ({ rows: conn.query(q, p).rows.map(plain) }) };

const wait = (a: string, b: string, start: number, end: number) =>
  conn.query(`MATCH (a:Equipment {id: $a}), (b:Equipment {id: $b})
CREATE (a)-[:WAITED_FOR {start: $start, end: $end, durationS: $end - $start, reason: 'waiting for a truck', inferred: true, rule: 'same work order'}]->(b)`, { a, b, start, end });
const stop = (eq: string, id: string, start: number, end: number) =>
  conn.query(`MATCH (e:Equipment {id: $eq}) CREATE (e)-[:HAD]->(:Stoppage:Breakdown {id: $id, kind: 'breakdown', start: $start, end: $end, ongoing: false})`, { eq, id, start, end });

conn.query(`CREATE (:Equipment:QC {id: 'QC01', kind: 'QC', state: 'working', reason: 'working', movesPerHour: 25}),
  (:Equipment:Truck {id: 'T01', kind: 'TRUCK', state: 'working', reason: 'working', movesPerHour: 0})`);
wait('QC01', 'T01', 0, 100);
wait('QC01', 'T01', 400, 500);
stop('T01', 'BD1', 200, 300);

{
  const tr = await buildTrace(relate, { kind: 'equipment', id: 'QC01', from: 0, to: 500 }, 600);
  assert.ok(!tr.nodes.some((n) => n.id === 'BD1'), 'a breakdown entirely between two waits is not in the trace');
  assert.ok(!tr.roots.some((r) => r.id === 'BD1'), 'nor a root cause');
  console.log('gap: roots', tr.roots.map((r) => `${r.id} ${r.lostMin.toFixed(2)} min`));
}

// The same shape, but T02's breakdown overlaps the second wait by 60 s: found, explaining 1 min, not 3.
conn.query(`CREATE (:Equipment:QC {id: 'QC02', kind: 'QC', state: 'working', reason: 'working', movesPerHour: 25}),
  (:Equipment:Truck {id: 'T02', kind: 'TRUCK', state: 'working', reason: 'working', movesPerHour: 0})`);
wait('QC02', 'T02', 0, 100);
wait('QC02', 'T02', 400, 500);
stop('T02', 'BD2', 200, 460);
{
  const tr = await buildTrace(relate, { kind: 'equipment', id: 'QC02', from: 0, to: 500 }, 600);
  const bd = tr.nodes.find((n) => n.id === 'BD2');
  assert.ok(bd, 'a breakdown overlapping a wait is found');
  assert.ok(tr.roots.some((r) => r.id === 'BD2'), 'and is a root cause');
  assert.ok(Math.abs(bd!.lostMin - 1) < 1e-6, `it explains the 60 s of overlap only (got ${bd!.lostMin} min)`);
  console.log('overlap: roots', tr.roots.map((r) => `${r.id} ${r.lostMin.toFixed(2)} min`));
}
console.log('trace gaps ok');
