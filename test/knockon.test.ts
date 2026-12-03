// Cross-vessel knock-on ("blast radius"). In the berth-overlap scenario some transshipment boxes go to a
// vessel already alongside, so a vessel slow to discharge holds up another vessel's loading. Seed 7, Wed
// 05:50: QC01 is down while discharging MED-W1 (itself 28 h late), and AE5-W1's trucks wait for MED-W1's
// boxes. The impact view follows the boxes to AE5-W1; the delay trace follows the trucks back to MED-W1's QCs.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Terminal } from '../src/sim/terminal.ts';
import { scenarioConfig } from '../src/sim/scenarios.ts';
import { GraphExporter } from '../src/graph/export.ts';
import { buildImpact } from '../src/graph/impact.ts';
import { buildTrace } from '../src/graph/trace.ts';

const require = createRequire(import.meta.url);
const { Database } = require('@relate/relate');
const sim = new Terminal(scenarioConfig('overlap', 7, 2));
const ex = new GraphExporter(sim);
const conn = Database.open(':memory:').connect();
const run = (st: { cypher: string; params: Record<string, unknown> }[]) => { for (const s of st) conn.query(s.cypher, s.params); };
const plain = (v: any): any => (typeof v === 'bigint' ? Number(v) : Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v);
const relate: any = { exec: async (q: string, p: any) => ({ rows: conn.query(q, p).rows.map(plain) }) };
const q = (c: string, p = {}) => conn.query(c, p).rows.map(plain);

const T = 2 * 86400 + 5 * 3600 + 50 * 60;
run(ex.init());
for (let t = 1800; t < T; t += 1800) { sim.advanceTo(t); run(ex.delta()); }
sim.advanceTo(T);
run(ex.delta());

const hot = sim.containers.filter((c) => { const f = sim.callById.get(c.from); const d = c.to ? sim.callById.get(c.to) : null; return f && d && f.week >= 0 && d.scheduledArrival < f.scheduledArrival; }).length;
assert.ok(hot > 500, 'hot transshipment boxes planned');
const qc = sim.qcs.find((x) => x.state === 'broken' && x.visit);
assert.ok(qc, 'a QC is down while working a vessel');
const im = await buildImpact(relate, { kind: 'equipment', id: qc!.id }, sim.now);
assert.ok(im.queries.every((x) => !x.error));
const k = im.totals.knockOn.find((x) => x.from === qc!.visit!.id && x.risk);
assert.ok(k, `${qc!.visit!.id}'s slow discharge puts a connecting vessel at risk`);
assert.ok(k!.aboard > 0 && k!.truckMin > 0, 'boxes still aboard, trucks already waiting for them');
// Costs: the stopped QC and what it held up, with the knock-on waiting kept apart (it has other causes too).
const c = im.totals.cost;
assert.ok(c.stopped.lostMoves > 0 && c.total.total >= c.stopped.total && c.knockOn.labour > 0, 'costed');
assert.ok(Math.abs(c.total.total - c.stopped.total - c.heldUp.total) < 1e-6, 'knock-on waiting is not in the total');
console.log(`impact ${qc!.id} (${qc!.visit!.id}): knock-on ${im.totals.knockOn.map((x) => `${x.from} → ${x.visit} ${x.aboard}/${x.boxes} aboard${x.risk ? ', at risk' : ''}`).join('; ')}`);

// The other way: a truck that waited for those boxes traces through the vessel to the QCs discharging it.
const [w] = q('MATCH (t:Truck)-[w:WAITED_FOR {rule: $rule}]->(v:VesselVisit {id: $v}) RETURN t.id AS id, w.start AS s, w.end AS e ORDER BY w.durationS DESC LIMIT 1', { rule: 'inbound cargo', v: k!.from });
assert.ok(w, 'inbound cargo rule links a truck to the vessel bringing its boxes');
const tr = await buildTrace(relate, { kind: 'equipment', id: w.id, from: w.s, to: w.e }, sim.now);
assert.ok(tr.queries.every((x) => !x.error));
assert.ok(tr.edges.some((e) => e.from === k!.from && tr.nodes.find((n) => n.id === e.to)?.sub === 'QC'), 'trace crosses to the QCs discharging that vessel');
console.log(`trace ${w.id}: roots ${tr.roots.map((r) => r.title).join(', ')}`);
console.log('knock-on ok');
