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

// Closing a yard block: nothing is stacked there or picked from there while it is closed, and it works again
// once it reopens.
{
  const blk = 'BA3';
  const from = 36 * 3600, to = from + 6 * 3600;
  const t: any = new Terminal({ ...(cfg as any), closures: [{ block: blk, from, to }] });
  t.advanceTo(to + 3600);
  const inBlock = t.closedTasks.filter((k: any) => k.block === blk && (k.step === 'rtg_stack' || k.step === 'rtg_pick'));
  // A move already under way when the block closed (its truck already sent there) may finish after; nothing
  // new is sent there.
  const id = (k: any) => k.order?.id ?? k.orderId;
  const sentBefore = new Set(t.closedTasks.filter((k: any) => k.step === 'truck_to_yard' && k.start < from).map(id));
  assert.equal(inBlock.filter((k: any) => k.start > from && k.start < to && !sentBefore.has(id(k))).length, 0, `no new moves in ${blk} while closed`);
  assert.ok(inBlock.some((k: any) => k.start >= to), `${blk} works again after it reopens`);
  const open: any = new Terminal(cfg as any);
  open.advanceTo(to + 3600);
  // Breakdowns come from each machine's own stream, so the closed run breaks down about as often.
  const n = (s: any) => s.equipmentEvents.filter((e: any) => e.kind === 'breakdown').length;
  assert.ok(Math.abs(n(t) - n(open)) <= Math.max(3, 0.1 * n(open)), 'about the same breakdowns with the block closed');
  const { tryClosure } = await import('../src/sim/whatif.ts');
  const c = tryClosure(cfg, blk, 6, [from, from + 3 * 3600], 2, 2);
  assert.equal(c.options.length, 2);
  assert.ok(c.options.every((o) => o.costLow <= o.cost && o.cost <= o.costHigh), 'average within the replays');
  console.log(`ok tryClosure: ${c.headline}`);
}

// Trucks waiting for an RTG or a QC say whether that machine was there (queue) or not (absent), and the
// RTG's state and block back it up.
{
  const t: any = new Terminal(cfg as any);
  t.advanceTo(DAY);
  const ws = t.closedWaits.filter((w: any) => w.eq.kind === 'TRUCK' && (w.on === 'RTG' || w.on === 'QC'));
  assert.ok(ws.length > 100 && ws.every((w: any) => w.presence === 'queue' || w.presence === 'absent'), 'every truck wait on a crane has a presence');
  const h = (p: string, on: string) => ws.filter((w: any) => w.presence === p && w.on === on).reduce((a: number, w: any) => a + (w.end - w.start), 0) / 3600;
  assert.ok(h('queue', 'RTG') > 0 && h('absent', 'RTG') > 0, 'both kinds of RTG wait happen');
  assert.ok(ws.filter((w: any) => w.presence === 'absent' && w.on === 'QC').every((w: any) => / \((broken|refuel|handover|stopped)\)$/.test(w.reason)), 'a QC is only absent when stopped');
  console.log(`ok presence: RTG queue ${h('queue', 'RTG').toFixed(1)} h, absent ${h('absent', 'RTG').toFixed(1)} h; QC queue ${h('queue', 'QC').toFixed(1)} h, absent ${h('absent', 'QC').toFixed(1)} h`);
}

// "Act from now" (review, 6 Dec): for a breakdown still under way, the cover starts at now + setup, gains count
// from now, and the simulator's drawn repair end is never used: each future replaces it with an estimate.
{
  const { tryFixNow, breakdownOngoing } = await import('../src/sim/whatif.ts');
  const now = bd.start + 20 * 60;
  const mid: any = new Terminal(cfg as any);
  mid.advanceTo(now);
  assert.ok(breakdownOngoing(mid, bd.id), 'the breakdown is under way 20 min in');
  const n = tryFixNow(cfg, { id: bd.id, machine: bd.eq.id, start: bd.start }, now, { futures: 3 });
  assert.equal(n.futures.length, 3);
  assert.equal(n.coverAt, now + 15 * 60, 'cover in place after the setup delay');
  for (const f of n.futures) {
    assert.ok(f.remainingMin > 0, 'every future still has repair to go');
    assert.equal(f.result.from, now, 'gains counted from now, not from the breakdown');
  }
  // The futures differ only by the estimated repair time, which spans the rest of the range, whatever the
  // simulator drew.
  const rem = n.futures.map((f) => f.remainingMin);
  assert.ok(rem[0] < rem[2], 'futures spread over the repair range');
  // The cover is not in place before coverAt: the spare RTG does nothing before then.
  const fixed: any = new Terminal({ ...(cfg as any), fixes: { qcCover: false, rtgCover: true, spareRtgs: 1, minRepairMin: 0, only: [bd.id], coverAt: n.coverAt, repairS: 90 * 60 } });
  fixed.advanceTo(bd.start + 90 * 60);
  const spare = fixed.rtgs.find((r: any) => r.spare);
  assert.ok(!fixed.closedTasks.some((k: any) => k.eq === spare && k.start < n.coverAt), 'spare RTG starts only once the cover is in place');
  assert.equal(fixed.equipmentEvents.find((e: any) => e.id === bd.id).end, bd.start + 90 * 60, 'repair time replaced by the estimate');
  console.log(`ok tryFixNow ${bd.id}: ${n.headline}`);
  // Follow-up review (8 Dec): late in the repair, the futures stay inside the configured range (no 5-min floor)
  // and still differ; past the top of the range it is reported as a model mismatch.
  const [lo, hi] = n.repairRangeMin;
  const late = tryFixNow(cfg, { id: bd.id, machine: bd.eq.id, start: bd.start }, bd.start + (hi - 4.72) * 60, { futures: 3 });
  assert.equal(late.modelMismatch, false);
  for (const f of late.futures) assert.ok(f.remainingMin > 0 && f.remainingMin < 4.72 + 1e-9, `remaining ${f.remainingMin} min is inside the range`);
  assert.equal(new Set(late.futures.map((f) => f.remainingMin.toFixed(3))).size, 3, 'the futures differ');
  assert.equal(n.modelMismatch, false);
  const past = tryFixNow(cfg, { id: bd.id, machine: bd.eq.id, start: bd.start }, bd.start + (hi + 10) * 60, { futures: 2 });
  assert.equal(past.modelMismatch, true, `down ${hi + 10} min, past the ${lo}-${hi} min range`);
  assert.match(past.headline, /past the .* repair range/);
  console.log(`ok tryFixNow late: ${late.futures.map((f) => f.remainingMin.toFixed(2)).join(', ')} min to go; past range flagged`);
}

// Disruption timing (review, 6 Dec): what-ifs draw the same breakdowns, but a breakdown starts at a decision
// point, so changing operations moves later ones a little. Over the 4 h after a covered RTG breakdown, the
// same machines' later breakdowns start within a few minutes of the run as it was (median under 15 min).
{
  const h = bd.end + 4 * 3600;
  const as: any = new Terminal(cfg as any);
  as.advanceTo(h);
  const fx: any = new Terminal({ ...(cfg as any), fixes: { qcCover: false, rtgCover: true, spareRtgs: 1, minRepairMin: 0, only: [bd.id] } });
  fx.advanceTo(h);
  const later = (t: any) => t.equipmentEvents.filter((e: any) => e.kind === 'breakdown' && e.start > bd.start && e.start < h && !e.eq.spare);
  const shifts: number[] = [];
  for (const e of later(as)) {
    const c = later(fx).filter((x: any) => x.eq.id === e.eq.id);
    if (c.length) shifts.push(Math.min(...c.map((x: any) => Math.abs(x.start - e.start))) / 60);
  }
  shifts.sort((a, b) => a - b);
  const med = shifts[Math.floor(shifts.length / 2)] ?? 0;
  // One moved past the end of the stretch, or a few minutes before its start, now and then: not the same times.
  assert.ok(shifts.length >= later(as).length / 2, 'mostly the same machines break down in both runs');
  assert.ok(med < 15, `later breakdowns start close to the run as it was (median shift ${med.toFixed(1)} min)`);
  console.log(`ok disruption timing: ${shifts.length} of ${later(as).length} later breakdowns matched, shifts ${shifts.map((x) => x.toFixed(1)).join(', ')} min`);
}
