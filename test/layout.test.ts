// The Valencia layout: two quays (a diagonal one with 5 QCs, a main one with 9), a yard 8 blocks deep in 6
// sections, and QCs that never cross from one quay to the other. The classic layout stays as it was.
import assert from 'node:assert/strict';
import { Terminal } from '../src/sim/terminal.ts';
import { scenarioConfig, runKey } from '../src/sim/scenarios.ts';
import { drawn, undrawn } from '../src/sim/layout.ts';

const classic = new Terminal(scenarioConfig('grounded', 7, 2));
assert.equal(classic.layout.berths.length, 3);
assert.equal(classic.qcs.length, 9);
assert.equal(classic.blocks.length, 24);
assert.equal(classic.layout.tilt, null);
assert.equal(runKey('grounded', 7, 2), '7/2');

const cfg = { ...scenarioConfig('grounded', 7, 2, 'valencia'), fixes: { qcCover: true, rtgCover: true, spareRtgs: 0, minRepairMin: 30, only: null } };
const sim = new Terminal(cfg);
const L = sim.layout;
assert.equal(L.quays.length, 2);
assert.deepEqual(L.berths.map((b) => [b.quay, b.qcs]), [[0, 3], [0, 2], [1, 3], [1, 3], [1, 3]]);
assert.equal(sim.qcs.length, 14);
assert.equal(sim.trucks.length, 70);
assert.equal(sim.blocks.length, 48);
assert.equal(sim.rtgs.length, 24);
assert.equal(sim.services.length, 17);
assert.equal(runKey('grounded', 7, 2, 'valencia'), 'valencia/7/2');
// The yard sits behind the main quay; the diagonal quay is drawn rising to the water, joined at the yard's edge.
assert.ok(L.tilt && L.tilt.joinX === L.berths[2].x0);
assert.ok(Math.min(...L.blocks.map((b) => b.x0)) > L.tilt!.joinX);
const p = { x: L.berths[0].x0 + 10, y: 26 };
assert.ok(drawn(L, p).y < -100, 'the diagonal quay rises towards the water');
assert.deepEqual(undrawn(L, drawn(L, p)), p);
assert.deepEqual(drawn(L, { x: L.tilt!.joinX + 5, y: 26 }), { x: L.tilt!.joinX + 5, y: 26 });

// Three days: QCs only ever work vessels on their own quay, also when covering a broken QC.
const quayOf = (berth: number) => L.berths[berth].quay;
let crossed = 0;
let covered = 0;
for (let h = 1; h <= 72; h++) {
  sim.advanceTo(h * 3600);
  for (const q of sim.qcs) {
    if (q.helping) covered++;
    if (q.visit && q.visit.berth >= 0 && quayOf(q.visit.berth) !== quayOf(q.berth)) crossed++;
  }
}
assert.equal(crossed, 0, 'no QC works a vessel on the other quay');
const used = new Set(sim.visits.filter((v) => v.berth >= 0).map((v) => quayOf(v.berth)));
assert.deepEqual([...used].sort(), [0, 1], 'both quays get vessels');
console.log(`Valencia layout: ${sim.visits.filter((v) => v.departedAt).length} vessels departed in 3 days, ${covered} QC-hours covering a broken QC, none across quays.`);
console.log('All checks passed.');
