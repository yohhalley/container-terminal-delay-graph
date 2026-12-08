// Export the simulation into relate (Node library) in steps, as the app does, and check the graph.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Terminal } from '../src/sim/terminal.ts';
import { GraphExporter, simClock } from '../src/graph/export.ts';
import { buildTrace } from '../src/graph/trace.ts';
import { buildImpact } from '../src/graph/impact.ts';
import { EXAMPLES } from '../src/graph/queries.ts';
import { Q_SIMILAR, explanationStatements } from '../src/graph/memory.ts';
import { chainCypher } from '../src/graph/paths.ts';

const require = createRequire(import.meta.url);
const { Database } = require('@relate/relate');
const days = Number(process.env.DAYS ?? 1.5);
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
for (let t = 1800; t <= days * 86400; t += 1800) { sim.advanceTo(t); run(ex.delta()); }
console.log(`${days} days: ${n} statements, ${(ms / 1000).toFixed(1)} s in relate`);
const q = (s: string, p = {}) => conn.query(s, p).rows;
for (const r of q('MATCH (n) RETURN labels(n)[0] AS l, count(*) AS c ORDER BY c DESC')) console.log(' ', r.l, Number(r.c));
for (const r of q('MATCH ()-[r]->() RETURN type(r) AS t, count(*) AS c ORDER BY c DESC')) console.log(' ', r.t, Number(r.c));
const done = sim.orders.filter((o) => o.completed !== null).length;
assert.equal(Number(q('MATCH (o:WorkOrder) WHERE o.completed IS NOT NULL RETURN count(o) AS c')[0].c), done);
assert.equal(Number(q('MATCH (a:Alarm) RETURN count(a) AS c')[0].c), sim.alarms.length);
// Alarms in the graph follow the simulator: active ones have no until, cleared ones say when, severity kept.
assert.equal(Number(q('MATCH (a:Alarm) WHERE a.active RETURN count(a) AS c')[0].c), sim.alarms.filter((a) => a.until === null).length, 'active alarms match');
for (const r of q('MATCH (a:Alarm) RETURN a.id AS id, a.until AS until, a.severity AS sev')) {
  const a = sim.alarms.find((x) => x.id === r.id)!;
  assert.equal(r.until ?? null, a.until, `${a.id} until in the graph`);
  assert.equal(r.sev, a.severity, `${a.id} severity in the graph`);
}
const t0 = performance.now();
console.log(q(`MATCH ()-[r:WAITED_FOR]->() RETURN r.rule AS rule, count(*) AS n ORDER BY n DESC`).map((r: any) => `${r.rule} ${r.n}`));
// Nothing the simulator knows about blame reaches the graph: every WAITED_FOR is inferred from wait facts.
assert.equal(Number(q('MATCH ()-[r:WAITED_FOR]->() WHERE r.inferred IS NULL RETURN count(r) AS n')[0].n), 0);
assert.equal(Number(q('MATCH ()-[r:CHAIN|ROOT]->() RETURN count(r) AS n')[0].n), 0);
// The inferred blocker agrees with the simulator's ground truth for trucks (QC waits differ by design: the
// simulator only guesses which truck a QC waits for, the graph finds the one that came).
{
  const truth = new Map(sim.closedWaits.filter((w) => w.eq.kind === 'TRUCK' && w.end! - w.start >= 30).map((w) => [`${w.eq.id}@${w.start}`, w.blocker]));
  const inf = q(`MATCH (e:Truck)-[r:WAITED_FOR]->(x) RETURN e.id AS e, r.start AS s, x.id AS x`);
  const agree = inf.filter((r: any) => truth.get(`${r.e}@${Number(r.s)}`) === r.x).length;
  const covered = inf.length / truth.size;
  console.log(`truck waits: ${inf.length}/${truth.size} inferred, ${(100 * agree / inf.length).toFixed(1)}% agree with the simulator`);
  assert.ok(covered > 0.95 && agree / inf.length > 0.95, 'truck waits inferred and agree with ground truth');
}
console.log(q(`MATCH (o:WorkOrder)-[l:LEG]->(e) WHERE o.completed IS NOT NULL WITH o, l, e ORDER BY l.seq RETURN o.id AS id, collect(e.id + ':' + l.step) AS legs LIMIT 2`));
console.log(`queries ${(performance.now() - t0).toFixed(0)} ms`);
// Every example query runs.
const visit = sim.visits.find((v) => v.state !== 'planned')!.id;
const box = sim.completedOrders[sim.completedOrders.length - 1].container.id;
for (const e of EXAMPLES) conn.query(e.cypher, { now: sim.now, eq: 'T05', visit, box });
// Traces: a busy truck over the last hour, and an alarm with a chain.
const plain = (v: any): any => (typeof v === 'bigint' ? Number(v) : Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v);
const relate: any = { exec: async (q: string, p: any) => ({ rows: conn.query(q, p).rows.map(plain) }) };
const truck = [...sim.trucks].sort((a, b) => sim.closedWaits.filter((w) => w.eq === b).length - sim.closedWaits.filter((w) => w.eq === a).length)[0];
const tr = await buildTrace(relate, { kind: 'equipment', id: truck.id, from: sim.now - 3600, to: sim.now }, sim.now);
assert.ok(tr.nodes.length >= 1 && tr.queries.every((q) => !q.error));
const alarm = [...sim.alarms].reverse().find((a) => a.chain.length >= 2 && a.kind === 'qc_starved')!;
const ta = await buildTrace(relate, { kind: 'alarm', id: alarm.id }, sim.now);
assert.ok(ta.queries.every((q) => !q.error) && ta.nodes.length > 2, 'alarm trace runs from what it was raised on');
console.log(`alarm ${alarm.id} (${alarm.kind}): simulator chain ${alarm.chain.map((c) => c.id).join(' → ')}; graph roots ${ta.roots.map((r) => r.id).join(', ')}`);
console.log(`trace ${truck.id}: ${tr.nodes.length} nodes, roots ${tr.roots.map((r) => r.title).join(', ')}; alarm ${alarm.id}: ${ta.nodes.length} nodes`);
// A machine in the chain that is itself waiting (an open wait, only a WAITING_FOR so far) is never "busy":
// the trace follows its open wait. Seed 7, Day 2 12:50: QC02 waits for T07, which waits for RTG03, broken.
// (Refind this anchor after any change to the simulator: a QC waiting on a truck waiting on a broken RTG.)
const [A_QC, A_T, A_RTG] = ['QC02', 'T07', 'RTG03'];
const T_ANCHOR = 86400 + 12 * 3600 + 50 * 60;
if (sim.now <= T_ANCHOR) {
  for (let t = sim.now + 1800; t < T_ANCHOR; t += 1800) { sim.advanceTo(t); run(ex.delta()); }
  sim.advanceTo(T_ANCHOR);
  run(ex.delta());
  const tq = await buildTrace(relate, { kind: 'equipment', id: A_QC, from: T_ANCHOR - 120, to: T_ANCHOR }, T_ANCHOR);
  const has = (a: string, b: string) => tq.edges.some((e) => e.from === a && e.to === b);
  assert.ok(has(A_QC, A_T) && has(A_T, A_RTG), `${A_QC} → ${A_T} → ${A_RTG} (open wait followed)`);
  assert.ok(tq.edges.some((e) => e.from === A_RTG && tq.nodes.find((n) => n.id === e.to)?.sub === 'breakdown'), `${A_RTG} → breakdown`);
  assert.ok(!tq.nodes.some((n) => n.id === `${A_T}:busy` || n.id === `${A_T}:away`), `${A_T} is waiting, not busy`);
  // Over the last two minutes. (Over the whole hour the QC also waited for trucks held up at busy RTGs, and
  // those finished waits weigh more.)
  assert.equal(tq.roots[0].sub, 'breakdown', `top root cause is the ${A_RTG} breakdown`);
  console.log(`trace ${A_QC} at Day 2 12:50:`, tq.roots.map((r) => r.id).join(', '));
  // And the other way: from the RTG's breakdown forward to the truck, the QC and its vessel.
  const im = await buildImpact(relate, { kind: 'equipment', id: A_RTG }, T_ANCHOR);
  const imHas = (a: string, b: string) => im.edges.some((e) => e.from === a && e.to === b);
  assert.ok(im.queries.every((q) => !q.error));
  assert.equal(im.roots[0].sub, 'breakdown');
  assert.ok(imHas(A_RTG, A_T) && imHas(A_T, A_QC), `${A_RTG} → ${A_T} → ${A_QC}`);
  assert.ok(im.nodes.some((n) => n.kind === 'visit' && !n.future), 'reaches the vessel the QC works');
  assert.ok(im.totals.waitingNow.includes(A_T));
  console.log(`impact ${A_RTG}:`, im.totals.machines, 'machines held,', Math.round(im.totals.machineMin), 'min; vessels', im.totals.visits.join(', '));
  // The trace's chains come from one path query.
  assert.ok(tq.queries.some((q) => q.cypher === chainCypher('cause')), 'trace uses the path query');

  // Retrieval: the RTG breakdown is an Incident with a signature, and has look-alikes by vector search.
  const bd = tq.roots[0].id;
  const [inc] = q('MATCH (i:Incident {id: $id})-[:OF]->(:Stoppage) RETURN i.summary AS s, i.trucksHeld AS trucks, i.sig AS sig', { id: bd });
  assert.ok(inc && Number(inc.trucks) > 0 && inc.sig, 'incident with what it held up and a signature');
  const later = 3 * 86400;
  for (let t = sim.now + 1800; t <= later; t += 1800) { sim.advanceTo(t); run(ex.delta()); }
  const like = q(Q_SIMILAR, { id: bd, now: sim.now });
  assert.ok(like.length > 0, 'similar incidents found');
  console.log(`incident ${bd}: ${inc.s}\n  most like it: ${like[0].summary} (${like[0].similarity})`);

  // Agent memory: an explanation links to what it explains and blames, is found by full-text search, and
  // shows up next to the similar incident.
  run(explanationStatements([{ id: 'EX0001', at: sim.now, run: '7/2', about: 'QC06', text: 'QC06 waited for T29, which waited for RTG04, down with a hydraulic leak.', recommendations: ['Send RTG04 to cover BA1'], blames: [{ id: String(like[0].id), minutes: 40 }], question: 'test' }], simClock));
  assert.equal(Number(q("MATCH (:Explanation {id: 'EX0001'})-[:EXPLAINS]->(:QC {id: 'QC06'}) RETURN count(*) AS n")[0].n), 1);
  assert.equal(Number(q("MATCH (:Explanation {id: 'EX0001'})-[:BLAMES]->(:Stoppage) RETURN count(*) AS n")[0].n), 1);
  const ft = q("MATCH (n) SEARCH n IN (FULLTEXT INDEX memory_text FOR 'hydraulic leak' LIMIT 20) SCORE AS s RETURN n.id AS id");
  assert.ok(ft.some((r: any) => r.id === 'EX0001'), 'explanation found by full-text search');
  const like2 = q(Q_SIMILAR, { id: bd, now: sim.now });
  assert.ok(like2.some((r: any) => Number(r.explained) > 0 && (r.advice as string[])[0] === 'Send RTG04 to cover BA1'), 'similar incident carries the advice given');
  // Explanations are checked against the trace (review, 6 Dec): blaming something the trace of QC06 does not
  // contain is unverified, and similar-incident retrieval says so.
  const { checkExplanation } = await import('../src/graph/memory.ts');
  const tc = { start: 'QC06', lostMin: new Map([['QC06', 0], ['T29', 12], ['BD1', 10]]), roots: new Set(['BD1']) };
  assert.equal(checkExplanation([{ id: 'BD1', minutes: 10 }], tc).verified, true);
  assert.equal(checkExplanation([{ id: 'BD1' }, { id: 'RTG09' }], tc).verified, false, 'not in the trace');
  assert.equal(checkExplanation([{ id: 'QC06' }], tc).verified, false, 'blaming the traced crane itself fails (review, 8 Dec)');
  assert.equal(checkExplanation([{ id: 'BD1', minutes: 40 }], tc).verified, false, 'minutes beyond what the trace attributes fail');
  assert.equal(checkExplanation([{ id: 'T29' }], tc).verified, false, 'a chain machine alone, with no root cause, fails');
  assert.equal(checkExplanation([{ id: 'T29' }, { id: 'BD1' }], tc).verified, true);
  assert.equal(checkExplanation([{ id: 'BD1' }], null).verified, undefined);
  assert.ok(like2.some((r: any) => Number(r.explained) > 0 && r.adviceVerified === false), 'advice never checked comes back unverified');
  run(explanationStatements([{ id: 'EX0002', at: sim.now, run: '7/2', about: 'QC06', text: 'Checked.', recommendations: ['Checked advice'], blames: [{ id: String(like[0].id), minutes: 40 }], question: 'test', verified: true, check: 'ok' }], simClock));
  const like3 = q(Q_SIMILAR, { id: bd, now: sim.now });
  assert.ok(like3.some((r: any) => r.adviceVerified === true && (r.advice as string[])[0] === 'Checked advice'), 'verified advice comes first');
  console.log('memory: explanation linked, full-text and similar-incident retrieval ok');
}

// Crews: shifts are in the graph with their roster, and a truck held up at a block whose own RTG had no gang
// traces through the busy RTG covering it to that missing gang.
if (sim.now >= 2 * 86400) {
  const shifts = q('MATCH (s:Shift) RETURN count(s) AS n, sum(s.gangsOrdered - s.gangsPresent) AS short')[0];
  assert.ok(Number(shifts.n) >= 8, 'shifts written');
  const [w] = q(`MATCH (t:Truck)-[w:WAITED_FOR]->(g:RTG) WHERE w.block IS NOT NULL
MATCH (h:RTG)-[:ASSIGNED_TO]->(:YardBlock {id: w.block}) WHERE h <> g
MATCH (h)-[:HAD]->(s:NoCrew) WHERE s.start < w.end AND s.end > w.start
RETURN t.id AS id, w.start AS start, w.end AS end, h.id AS home ORDER BY w.durationS DESC LIMIT 1`);
  assert.ok(w, 'some truck waited at a block covered for an RTG without a gang');
  const tn = await buildTrace(relate, { kind: 'equipment', id: String(w.id), from: Number(w.start), to: Number(w.end) }, sim.now);
  assert.ok(tn.queries.every((x) => !x.error));
  assert.ok(tn.nodes.some((n) => n.sub === 'nocrew' && n.title === `No crew on ${w.home}`), 'trace reaches the missing gang');
  const [yp] = q("MATCH (a:Alarm {kind: 'yard_productivity'})-[:RAISED_ON]->(:Shift) RETURN a.id AS id LIMIT 1");
  if (yp) {
    const ty = await buildTrace(relate, { kind: 'alarm', id: String(yp.id) }, sim.now);
    assert.ok(ty.queries.every((x) => !x.error) && ty.nodes.some((n) => n.sub === 'Shift'), 'yard productivity alarm traces from its shift');
  }
  console.log(`crews: ${shifts.n} shifts, ${shifts.short} gangs short in all; ${w.id} → no crew on ${w.home}: roots ${tn.roots.map((r) => r.title).join(', ')}`);
}
console.log('graph ok');
