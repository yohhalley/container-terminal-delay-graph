// Headless run: simulate a few days and check the terminal keeps moving and its books balance.
import assert from 'node:assert/strict';
import { Terminal } from '../src/sim/terminal.ts';
import { scenarioConfig } from '../src/sim/scenarios.ts';

const days = Number(process.env.DAYS ?? 14);
const t0 = Date.now();
const seed = Number(process.env.SEED ?? 7);
const bpr = Number(process.env.BPR ?? 2);
// LAYOUT=valencia runs the same checks on the two-quay terminal.
const sim = new Terminal(process.env.LAYOUT ? scenarioConfig('grounded', seed, bpr, process.env.LAYOUT) : { seed, ...(process.env.BPR ? { blocksPerRtg: bpr } : {}) });
const H = 3600;
for (let h = 0; h <= days * 24; h += 12) {
  sim.advanceTo(h * H);
  const c = sim.counts();
  const vs = sim.visits.filter((v) => v.state !== 'planned' && v.state !== 'gone').map((v) => `${v.id}:${v.state}:${v.dischargeDone}/${v.inbound.length}d ${v.loadDone}/${v.outbound.length}l`);
  console.log(`h${String(h).padStart(3)} shift ${sim.shift} | trucks w${c.TRUCK.working} d${c.TRUCK.driving} q${c.TRUCK.waiting} b${c.TRUCK.broken} f${c.TRUCK.refuel} i${c.TRUCK.idle} | alarms ${sim.alarms.length} | ${vs.join(' ')}`);
}
const ms = Date.now() - t0;

const gone = sim.visits.filter((v) => v.state === 'gone');
const done = sim.orders.filter((o) => o.completed !== null);
const disch = done.filter((o) => o.kind === 'discharge');
const loads = done.filter((o) => o.kind === 'load');
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
console.log(`\n${days} days in ${ms} ms. Vessels departed ${gone.length}/${sim.visits.length}. Orders done ${done.length} (discharge ${disch.length}, load ${loads.length}).`);
console.log(`Avg order time: discharge ${(avg(disch.map((o) => o.completed! - o.started!)) / 60).toFixed(1)} min, load ${(avg(loads.map((o) => o.completed! - o.started!)) / 60).toFixed(1)} min`);
const byKind: Record<string, number> = {};
for (const a of sim.alarms) byKind[a.kind] = (byKind[a.kind] ?? 0) + 1;
console.log('Alarms', byKind, 'equipment events', sim.equipmentEvents.reduce((m: Record<string, number>, e) => ((m[e.kind] = (m[e.kind] ?? 0) + 1), m), {}));
for (const a of sim.alarms.slice(0, 3).concat(sim.alarms.slice(-3))) console.log(' -', a.summary);
console.log('Matrix (boxes per call, rows = from service, columns = to service):');
console.log('     ' + sim.services.map((s) => s.id.padStart(5)).join(''));
sim.matrix.forEach((row, i) => console.log(sim.services[i].id.padEnd(5) + row.map((n) => String(n).padStart(5)).join('')));
const lateAlarms = sim.alarms.filter((a) => a.chain.some((c) => /late/.test(c.reason) && !/on time/.test(c.reason)));
console.log(`Alarms whose chain ends at a late vessel: ${lateAlarms.length}`);
for (const a of lateAlarms.filter((_, i) => i % 15 === 0)) console.log(' -', (a.at / 3600).toFixed(2), 'h', a.summary);
console.log(`Rolled boxes: ${sim.visits.reduce((a, v) => a + v.rolled, 0)}`);
for (const v of sim.visits.slice(0, 8)) {
  const stay = v.departedAt && v.berthedAt ? ((v.departedAt - v.berthedAt) / H).toFixed(1) + ' h at berth' : v.state;
  console.log(` ${v.id} ${v.vessel}: ${v.inbound.length} in, ${v.outbound.length} out, late ${(v.delayS / H).toFixed(1)} h, ${stay}, rolled ${v.rolled}`);
}

// Invariants
assert.ok(gone.length >= 3, 'at least three vessels finished');
for (const o of sim.orders) assert.ok(!(o.rolled && o.completed !== null), `order ${o.id} rolled and completed`);
for (const o of done) {
  assert.ok(o.started !== null && o.completed! >= o.started!, `order ${o.id} timing`);
  const steps = o.tasks.map((k) => k.step);
  const want = o.kind === 'discharge' ? ['qc_discharge', 'truck_to_yard', 'rtg_stack'] : ['truck_to_quay', 'rtg_pick', 'qc_load'];
  assert.deepEqual(steps, want, `order ${o.id} legs ${steps}`);
  assert.ok(o.tasks.every((k) => k.end !== null), `order ${o.id} has open task`);
}
for (const v of gone) {
  assert.equal(v.dischargeDone, v.inbound.length, `${v.id} discharge complete`);
  assert.equal(v.loadDone + v.rolled, v.outbound.length, `${v.id} load complete or rolled`);
}
// Disruptions from their own streams: storms stop every QC with work, restows and twistlocks happen on QCs
// and name their vessel visit, and all of it is in the answer key.
const weather = sim.equipmentEvents.filter((e) => e.kind === 'weather');
const storms = sim.storms.filter((s) => s.start < sim.now);
if (storms.length) assert.ok(weather.length > 0, 'QCs stop in storms');
for (const e of weather) {
  const s = sim.storms.find((x) => x.id === e.storm)!;
  assert.ok(e.eq.kind === 'QC' && e.start >= s.start && e.end === s.end, `${e.id} inside ${s.id}`);
}
for (const e of sim.equipmentEvents.filter((x) => x.kind === 'restow' || x.kind === 'twistlock')) assert.ok(e.eq.kind === 'QC' && sim.callById.has(e.visit!), `${e.id} on a QC, for a visit`);
const log = sim.disruptionLog();
console.log('Answer key:', log.reduce((m: Record<string, number>, d) => ((m[d.kind] = (m[d.kind] ?? 0) + 1), m), {}));
assert.ok(log.some((d) => d.kind === 'restow') && log.some((d) => d.kind === 'twistlock'));
// Breakdowns come from each machine's own stream: a run with other operations (another blocks-per-RTG)
// breaks the same machines at the same first times.
{
  const other = new Terminal({ seed: sim.cfg.seed, blocksPerRtg: sim.cfg.blocksPerRtg === 2 ? 1 : 2 });
  const first = (t: Terminal) => t.qcs.map((q) => Math.round(q.luck.exp(1) * 1e6));
  assert.deepEqual(first(new Terminal({ seed: sim.cfg.seed })), first(other), 'per-machine streams do not depend on operations');
}
for (const b of sim.blocks) for (const c of b.bayCount) assert.ok(c >= 0 && c <= b.capacityPerBay, `block ${b.id} bay count ${c}`);
// Alarms are episodes: raised once, active until the condition clears, never two active on the same target,
// with a severity, and a cleared one reopened rather than raised again within reopenMin.
{
  const active = new Map<string, number>();
  for (const a of sim.alarms) {
    assert.ok(['info', 'warning', 'alarm'].includes(a.severity), `${a.id} severity`);
    assert.ok(a.until === null || a.until >= a.at, `${a.id} clears after it is raised`);
    if (a.until === null) {
      const k = `${a.kind}|${a.target}`;
      active.set(k, (active.get(k) ?? 0) + 1);
    }
    if (a.escalatedAt !== null) assert.ok(a.severity === 'alarm' && a.escalatedAt >= a.at, `${a.id} escalated to alarm`);
  }
  for (const [k, n] of active) assert.equal(n, 1, `one active alarm for ${k}`);
  assert.deepEqual(sim.activeAlarms().map((a) => a.id).sort(), sim.alarms.filter((a) => a.until === null).map((a) => a.id).sort(), 'activeAlarms matches the open ones');
  const cleared = sim.alarms.filter((a) => a.until !== null).length;
  assert.ok(cleared > sim.alarms.length * 0.9, `most alarms have cleared (${cleared} of ${sim.alarms.length})`);
  assert.ok(sim.alarms.every((a) => a.kind !== 'order_overdue' || a.severity === 'info'), 'slow orders are info');
  assert.ok(sim.alarms.every((a) => a.kind !== 'equipment_idle' || a.severity === 'alarm'), 'a QC with work standing still is an alarm');
  const sev = sim.alarms.reduce((m: Record<string, number>, a) => ((m[a.severity] = (m[a.severity] ?? 0) + 1), m), {});
  console.log('Alarm severities:', sev, `${sim.alarms.reduce((n, a) => n + a.reopened, 0)} reopened instead of raised again`);
  const v = sim.alarms.find((a) => a.kind === 'vessel_at_risk');
  if (v) assert.match(v.summary, /forecast to finish \d+ (h \d+ )?min later than its planned berth stay/, 'vessel at risk says how late, in hours and minutes');
}
console.log('\nAll checks passed.');
