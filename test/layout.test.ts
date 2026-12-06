// The Valencia layout: a main quay with 9 QCs and, at the southern tip, a quay turned back inland on a diagonal
// with 5 QCs; a yard 8 blocks deep in 6 sections, cut on the diagonal; and QCs that never cross from one quay to the other. The classic layout stays as it was.
import assert from 'node:assert/strict';
import { Terminal } from '../src/sim/terminal.ts';
import { scenarioConfig, runKey } from '../src/sim/scenarios.ts';
import { drawn } from '../src/sim/layout.ts';

const classic = new Terminal(scenarioConfig('grounded', 7, 2));
assert.equal(classic.layout.berths.length, 3);
assert.equal(classic.qcs.length, 9);
assert.equal(classic.blocks.length, 24);
assert.equal(classic.layout.bend, null);
assert.equal(runKey('grounded', 7, 2), '7/2');

const cfg = { ...scenarioConfig('grounded', 7, 2, 'valencia'), fixes: { qcCover: true, rtgCover: true, spareRtgs: 0, minRepairMin: 30, only: null } };
const sim = new Terminal(cfg);
const L = sim.layout;
assert.equal(L.quays.length, 2);
assert.deepEqual(L.berths.map((b) => [b.quay, b.qcs]), [[0, 3], [0, 3], [0, 3], [1, 5]]);
assert.equal(sim.qcs.length, 14);
assert.equal(sim.trucks.length, 70);
// 8 rows of 6 sections, the south end cut on the diagonal: full rows at the top, shorter ones further inland.
const perRow = Array.from({ length: 8 }, (_, r) => sim.blocks.filter((b) => b.geom.row === r));
assert.equal(perRow[0].length, 6);
assert.ok(perRow[7].length < 6 && perRow[7].length >= 4);
const rowEnd = (r: number) => Math.max(...perRow[r].map((b) => b.geom.x0 + b.geom.length));
for (let r = 1; r < 8; r++) assert.ok(rowEnd(r) <= rowEnd(r - 1), 'each row ends at or before the one above it');
assert.ok(sim.rtgs.length >= 22);
assert.equal(runKey('grounded', 7, 2, 'valencia'), 'valencia/7/2');
// Drawn: the main quay runs along x; the south quay turns back inland (down and to the left) at the tip.
const b = L.bend!;
assert.ok(b && Math.abs((b.phi * 180) / Math.PI - 132) < 0.01);
assert.deepEqual(drawn(L, { x: b.xc - 5, y: 26 }), { x: b.xc - 5, y: 26 });
const s0 = drawn(L, { x: L.berths[3].x0, y: 0 });
const s1 = drawn(L, { x: L.berths[3].x1, y: 0 });
assert.ok(s1.x < s0.x && s1.y > s0.y + 200, 'the south quay runs inland, away from the main quay');
// Its water side is outside the yard: a point off its edge is further from the yard than the edge.
const off = drawn(L, { x: (L.berths[3].x0 + L.berths[3].x1) / 2, y: -40 });
const edge = drawn(L, { x: (L.berths[3].x0 + L.berths[3].x1) / 2, y: 0 });
assert.ok(off.x > edge.x, 'vessels lie off the south quay, away from the yard');
// No yard block reaches under the south quay's apron band.
for (const blk of sim.blocks) {
  const corner = { x: blk.geom.x0 + blk.geom.length, y: blk.geom.laneY };
  const m = (L.berths[3].x0 + L.berths[3].x1) / 2;
  const a = drawn(L, { x: m, y: 64 });
  const d = drawn(L, { x: m + 1, y: 64 });
  const cross = (d.x - a.x) * (corner.y - a.y) - (d.y - a.y) * (corner.x - a.x);
  assert.ok(cross < 0 === ((d.x - a.x) * (b.R - a.y) - (d.y - a.y) * (b.xc - 200 - a.x) < 0), `${blk.id} stays on the yard side of the south quay's back road`);
}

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
