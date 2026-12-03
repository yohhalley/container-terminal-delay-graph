// Fixes in the simulator (QC cover cascade, spare RTG) and "Try the fix". The fixes are off by default, so
// the plain runs (and the committed stores) do not change; with them on every scenario must still run three
// days without breaking its bookkeeping, and tryFix must leave the run as it happened untouched.
import assert from 'node:assert/strict';
import { Terminal } from '../src/sim/terminal.ts';
import { scenarioConfig } from '../src/sim/scenarios.ts';
import { tryFix } from '../src/sim/whatif.ts';

const DAY = 86400;
const openLoads = (q: any) =>
  q.visit ? q.loadPending.length + q.visit.orders.filter((o: any) => o.kind === 'load' && o.qc === q && o.started && o.completed === null && !o.rolled).length : 0;

for (const sc of ['grounded', 'overlap', 'heavy']) {
  const cfg: any = scenarioConfig(sc, 7, 2);
  const t: any = new Terminal({ ...cfg, fixes: { qcCover: true, rtgCover: true, spareRtgs: 1, minRepairMin: 30, only: null } });
  for (let s = 0; s <= 3 * DAY; s += 600) {
    t.advanceTo(s);
    for (const q of t.qcs) if (q.visit && !q.done) assert.equal(q.loadOpen, openLoads(q), `${sc} ${q.id} open loads at ${s}`);
  }
  assert.ok(t.completedOrders.length > 1000, `${sc}: moves done with fixes on`);
  assert.ok(t.rtgs.some((r: any) => r.spare), `${sc}: spare RTG built`);
  console.log(`ok ${sc}: fixes on, ${t.completedOrders.length} moves, ${t.qcCovers.length} QC cover changes`);
}

// tryFix: an RTG breakdown on grounded, seed 7.
const cfg = scenarioConfig('grounded', 7, 2);
const base: any = new Terminal(cfg as any);
base.advanceTo(2 * DAY);
const bd = base.equipmentEvents
  .filter((e: any) => e.kind === 'breakdown' && e.eq.kind === 'RTG' && e.end - e.start > 45 * 60 && e.end < 2 * DAY)
  .sort((a: any, b: any) => b.end - b.start - (a.end - a.start))[0];
assert.ok(bd, 'a long RTG breakdown in two days');
const horizon = bd.end + 4 * 3600;
const r = tryFix(cfg, { id: bd.id, machine: bd.eq.id, start: bd.start }, horizon);
assert.equal(r.log.some((l) => l.includes('did not happen')), false, 'breakdown recurs in the re-run');
assert.ok(r.log.some((l) => l.startsWith('spare')), 'spare RTG logged');
// The run as it happened matches a plain run to the same time.
const plain: any = new Terminal(cfg as any);
plain.advanceTo(horizon);
assert.equal(r.asRun.moves, plain.completedOrders.filter((o: any) => o.completed > bd.start).length, 'as-run moves match a plain run');
assert.ok(r.asRun.cost.total >= 0 && r.withFix.cost.total >= 0);
console.log(`ok tryFix ${bd.id} ${bd.eq.id}: moves ${r.asRun.moves} -> ${r.withFix.moves}, cost ${Math.round(r.asRun.cost.total)} -> ${Math.round(r.withFix.cost.total)}`);
