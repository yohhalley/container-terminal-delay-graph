// Shift and vessel reports, and "wait or act?". Grounded, seed 7, two and a half days synced into relate.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Terminal } from '../src/sim/terminal.ts';
import { scenarioConfig } from '../src/sim/scenarios.ts';
import { GraphExporter } from '../src/graph/export.ts';
import { buildShiftReport, buildVesselReport } from '../src/graph/reports.ts';
import { tryFix, tryShiftFix } from '../src/sim/whatif.ts';

const require = createRequire(import.meta.url);
const { Database } = require('@relate/relate');
const cfg = scenarioConfig('grounded', 7, 2);
const sim = new Terminal(cfg);
const ex = new GraphExporter(sim);
const conn = Database.open(':memory:').connect();
const plain = (v: any): any => (typeof v === 'bigint' ? Number(v) : Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v);
const relate: any = { exec: async (q: string, p: any) => ({ rows: conn.query(q, p).rows.map(plain) }) };
const run = (st: { cypher: string; params: Record<string, unknown> }[]) => { for (const s of st) conn.query(s.cypher, s.params); };
const T = 2.5 * 86400;
run(ex.init());
for (let t = 1800; t <= T; t += 1800) { sim.advanceTo(t); run(ex.delta()); }

// Shift report: the graph's moves per vessel match the simulator's.
const n = Math.floor(sim.now / 21600) - 1;
const sr = await buildShiftReport(relate, n, sim.now);
const from = n * 21600;
const to = from + 21600;
const simMoves = sim.completedOrders.filter((o) => o.completed !== null && o.completed >= from && o.completed < to).length;
assert.equal(sr.moves, simMoves, 'shift moves match the simulator');
assert.ok(sr.revenue > 0 && sr.delayCost > 0 && sr.byKind.length > 0 && sr.stoppages.length > 0);
assert.ok(sr.complete);
// Truck time by cause: waits on an RTG or QC are split by whether that machine was there (queue) or not.
assert.ok(sr.truck.fleet > 0 && sr.truck.causes.some((c) => c.key === 'RTG:queue') && sr.truck.causes.some((c) => c.key === 'RTG:absent'), 'truck breakdown splits queue and absent');
const lostH = sr.truck.causes.reduce((a, c) => a + c.minutes, 0) / 60;
assert.ok(lostH > 0 && lostH < sr.truck.hours, 'truck time lost is part of the truck-hours');
console.log(`shift ${n + 1} trucks: ${sr.truck.causes.slice(0, 4).map((c) => `${c.label} ${(c.minutes / 60).toFixed(1)} h`).join('; ')}`);
console.log(`shift ${n + 1}: ${sr.moves} moves, ${Math.round(sr.revenue)} earned, ${Math.round(sr.delayCost)} cost of delays, top cause ${sr.byKind[0].kind}`);

// Vessel reports: the hours past the window are split over the sides without loss, and what the terminal owes
// is never more than what it would owe without the split.
let checked = 0;
for (const v of sim.visits.filter((x) => x.berthedAt !== null)) {
  const r = await buildVesselReport(relate, v.id, sim.now, sim.cfg);
  const split = Object.values(r.overrunBySide).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(split - r.overrunH) < 1e-6, `${v.id}: overrun split adds up`);
  assert.ok(r.latePenalty + r.productivityRebate <= r.penaltyUnattributed + 1e-6, `${v.id}: attribution only lowers the penalty`);
  assert.ok(r.netMph >= r.grossMph - 1e-9, `${v.id}: net rate at least the gross rate`);
  // Moves are QC lifts (the QC legs in the graph), against the QC lifts the simulator logged for the call (a box
  // lifted but still on its way to the yard counts, though the vessel's own counters wait for it to arrive).
  const lifts = sim.closedTasks.filter((k) => (k.step === 'qc_discharge' || k.step === 'qc_load') && k.order.visit === v).length;
  assert.ok(Math.abs(r.moves - lifts) <= 3, `${v.id}: moves ${r.moves} match ${lifts}`);
  const lost = r.causes.reduce((a, c) => a + c.qcMin, 0);
  assert.ok(lost <= r.cranes.length * r.alongsideH * 60 + 1, `${v.id}: crane time lost fits in the stay`);
  if (r.stowage.reduce((a, s) => a + s.minutes, 0) >= 10) assert.ok(r.causes.some((c) => c.side === 'line'), `${v.id}: stowage-plan stops show as the line's`);
  checked++;
  console.log(`${v.id}: ${r.moves} moves, ${r.grossMph.toFixed(0)}/${r.netMph.toFixed(0)} per hour, ${r.overrunH.toFixed(1)} h past the window, owes ${Math.round(r.latePenalty + r.productivityRebate)} of ${Math.round(r.penaltyUnattributed)}`);
}
assert.ok(checked >= 3);

// Wait or act: the verdict's net is the waiting saved less what the fix costs.
const bd = sim.equipmentEvents.find((e) => e.kind === 'breakdown' && e.eq.kind === 'RTG' && e.end - e.start > 45 * 60 && e.end < T)!;
const f = tryFix(cfg, { id: bd.id, machine: bd.eq.id, start: bd.start }, bd.end + 4 * 3600);
assert.ok(Math.abs(f.verdict.net - (f.verdict.waitingSaved + f.verdict.penaltyAvoided - f.verdict.fixCost)) < 1e-6);
assert.ok(f.verdict.fixCost > 0 && /^(Act|Wait): /.test(f.verdict.headline));
const sf = tryShiftFix(cfg, 'spare RTG', from, to, to + 2 * 3600);
assert.ok(sf.verdict.fixCost > 0 && Math.abs(sf.verdict.net - (sf.verdict.waitingSaved + sf.verdict.penaltyAvoided - sf.verdict.fixCost)) < 1e-6);
console.log(`${f.verdict.headline} | shift ${n + 1}: ${sf.verdict.headline}`);
console.log('reports ok');
