// The scored rules: cargo split, stacks, parameter changes and their replay, influence, the search and the graph.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Terminal } from '../src/sim/terminal.ts';
import { runKey, scenarioConfig } from '../src/sim/scenarios.ts';
import { SERVICE_PORTS, WEIGHT_CLASSES, WEIGHT_RANK } from '../src/sim/cargo.ts';
import { PARAMS, SETTLE_S, startParams, type ParamChange } from '../src/sim/params.ts';
import { CONFIRM_SEEDS, findBetter, candidates, holds, readyGroups, runHere, score, tryParams, type Replay, type Score } from '../src/sim/tuning.ts';
import { GraphExporter } from '../src/graph/export.ts';

const D = 86400;
const trail = (s: Terminal) => s.closedTasks.map((t) => `${t.id} ${t.eq.id} ${t.start} ${t.end} ${t.block}`).join('\n');
const scored = (changes: ParamChange[] = []) => new Terminal(scenarioConfig('grounded', 7, 2, 'scored', changes));

// Cargo: every box has a port of its outbound service and a weight in its class, in about the configured mix.
const sim = scored();
const range = { E: [0, 4], L: [4, 10], M: [10, 20], H: [20, 31] } as const;
for (const b of sim.containers) {
  assert.ok(b.weightT >= range[b.weightClass][0] && b.weightT < range[b.weightClass][1], `${b.id} ${b.weightClass} ${b.weightT} t`);
  if (b.to) assert.ok(SERVICE_PORTS[sim.callById.get(b.to)!.service.id].includes(b.pod), `${b.pod} is on the rotation of ${b.to}`);
}
for (const k of WEIGHT_CLASSES) {
  const share = sim.containers.filter((b) => b.weightClass === k).length / sim.containers.length;
  assert.ok(Math.abs(share - sim.cfg.cargo.mix[k]) < 0.02, `share of ${k}: ${share}`);
}
// The same boxes and vessels as on today's rules.
assert.equal(sim.containers.length, new Terminal(scenarioConfig('grounded', 7, 2)).containers.length);

// Changes: applied, logged, refused when out of range, and applied at the same moment by a re-run.
sim.advanceTo(1 * D);
sim.setParam('maxTrucks', 10, 'user', 'test');
assert.throws(() => sim.setParam('maxTrucks', 99, 'user', 'test'), /between/);
sim.advanceTo(1.4 * D);
sim.setParam('outsideAllocation', 600, 'agent', 'test');
sim.advanceTo(3 * D);
assert.deepEqual(sim.paramLog().map((c) => [c.key, c.from, c.to, c.by]), [['maxTrucks', startParams().maxTrucks, 10, 'user'], ['outsideAllocation', startParams().outsideAllocation, 600, 'agent']]);
const again = scored(sim.paramLog());
again.advanceTo(3 * D);
assert.equal(trail(again), trail(sim), 'a re-run with the same changes is the same run');
const plain = scored();
plain.advanceTo(3 * D);
assert.notEqual(trail(plain), trail(sim), 'the changes made a difference');
assert.equal(plain.paramLog().length, 0, 'runs do not share their change log');
assert.throws(() => new Terminal(scenarioConfig('grounded', 7, 2)).setParam('maxTrucks', 8, 'user', ''), /no parameters/);

// Bookkeeping holds: boxes per bay never above capacity, each truck in one pool, heavy boxes load first within a bay.
for (const b of sim.blocks) for (const n of b.bayCount) assert.ok(n >= 0 && n <= b.capacityPerBay);
assert.equal(new Set(sim.qcs.flatMap((q) => q.trucks)).size, sim.trucks.length);
assert.equal(sim.qcs.reduce((n, q) => n + q.trucks.length, 0), sim.trucks.length);
for (const q of sim.qcs)
  q.loadPending.forEach((o, i) => {
    const n = q.loadPending[i + 1]?.container;
    if (n && n.vesselBay === o.container.vesselBay) assert.ok(n.slot > o.container.slot && WEIGHT_RANK[o.container.planClass] >= WEIGHT_RANK[n.planClass]);
  });

// Stacks: planned stacking needs far fewer rehandles than stacking anywhere, and the scored rules move more boxes.
const today = new Terminal({ ...scenarioConfig('grounded', 7, 2), policy: { rules: 'today', stacks: true, start: startParams(), changes: [] } });
today.advanceTo(3 * D);
const a = score(today, 2 * D);
const b = score(plain, 2 * D);
assert.ok(b.digsPerPick < a.digsPerPick * 0.8, `rehandles per pick ${b.digsPerPick} vs ${a.digsPerPick}`);
assert.ok(b.mph > a.mph, `moves/h ${b.mph} vs ${a.mph}`);

// Box to fetch: only a box for the same vessel and port replaces the planned one and the load plan keeps its order.
{
  const s = scored();
  s.advanceTo(1 * D);
  let swaps = 0;
  const choose = s.policy!.chooseBox.bind(s.policy!);
  s.policy!.chooseBox = (qc, next) => {
    const i = choose(qc, next);
    const [a, b] = [qc.loadPending[next].container, qc.loadPending[i].container];
    assert.deepEqual([b.to, b.pod, b.loc, b.reserved], [a.to, a.pod, 'yard', false]);
    if (i !== next) swaps++;
    return i;
  };
  s.advanceTo(1.5 * D);
  assert.ok(swaps > 50, `${swaps} boxes swapped`);
  for (const q of s.qcs) for (let i = 1; i < q.loadPending.length; i++) assert.ok(q.loadPending[i - 1].container.vesselBay <= q.loadPending[i].container.vesselBay, 'the load plan keeps its order');
}

// Vessel planning: a strict sequence loads every quay crane's boxes in the order they were planned, a window of
// three never lets a box pass more than two others, and the weight limits do what they say.
{
  const run = (p: Partial<typeof startP>) => {
    const s = new Terminal({ ...scenarioConfig('grounded', 7, 2), policy: { rules: 'scored', stacks: true, start: { ...startP, ...p }, changes: [] } });
    s.advanceTo(1.5 * D);
    return s;
  };
  const startP = startParams();
  // Boxes still on their way when a later one was loaded. Trucks that break down or change crane may be passed.
  const passed = (s: Terminal) => {
    const loads = s.completedOrders.filter((o) => o.kind === 'load').map((o) => ({ qc: o.qc.id, seq: o.seq, on: o.tasks.find((t) => t.step === 'qc_load')!.start }));
    let n = 0;
    for (const o of loads) if (loads.filter((x) => x.qc === o.qc && x.seq < o.seq && x.on > o.on).length >= s.policy!.params.loadWindow) n++;
    return n / loads.length;
  };
  assert.ok(passed(run({ loadWindow: 1 })) < 0.03);
  assert.ok(passed(run({ loadWindow: 3 })) < 0.03);
  const loose = run({ weightInversion: 0, stowWeight: 0 });
  const tight = run({ weightInversion: 5000, stowWeight: 0 });
  assert.ok(score(tight, 0).inversions < score(loose, 0).inversions / 2, `${score(tight, 0).inversions} vs ${score(loose, 0).inversions}`);
  // Loaded boxes in a slot planned for another weight class.
  const offPlan = (s: Terminal) => {
    const loads = s.completedOrders.filter((o) => o.kind === 'load').map((o) => o.container);
    return loads.filter((c) => c.weightClass !== c.planClass).length / loads.length;
  };
  assert.equal(offPlan(run({ stowWeight: 5000 })), 0);
  assert.ok(offPlan(run({})) < offPlan(loose) / 3);
  // Stowage limits are never searched.
  for (const p of PARAMS) assert.equal(candidates(p.key, p.start).length === 0, !!p.limit, p.key);
  // Every set has between 5 and 10 settings, and each start value is allowed.
  for (const g of ['yard', 'equipment', 'vessel']) {
    const n = PARAMS.filter((p) => p.group === g).length;
    assert.ok(n >= 5 && n <= 10, `${g}: ${n}`);
  }
  for (const p of PARAMS) assert.ok(p.start >= p.min && p.start <= p.max && p.ladder.every((x) => x >= p.min && x <= p.max), p.key);
}

// Influence: shares between 0 and 1, and none for a weight that is already off.
for (const p of PARAMS) {
  const i = plain.policy!.influence(p.key);
  assert.ok(i.decisions > 100 && i.steers >= 0 && i.steers <= 1 && i.sensitive >= 0 && i.sensitive <= 1, `${p.key} ${JSON.stringify(i)}`);
}
const off = new Terminal({ ...scenarioConfig('grounded', 7, 2), policy: { rules: 'scored', stacks: true, start: { ...startParams(), qcWaiting: 0 }, changes: [] } });
off.advanceTo(D);
assert.equal(off.policy!.influence('qcWaiting').steers, 0);

// The search, on made-up scores: it finds the step that helps in every replay, and drops one that only won its screening.
const fake = (gain: (r: Replay) => number) => async (jobs: Replay[]): Promise<Score[]> => jobs.map((j) => ({ mph: 20 + gain(j), moves: 0, rolled: 0, digsPerPick: 0, inversions: 0 }));
const start = { ...startParams(), maxTrucks: 7 };
const found = await findBetter(fake((r) => (r.params.maxTrucks > 7 ? 1 : 0)), {}, start, 4 * D, ['yard', 'equipment']);
assert.deepEqual([found?.key, found?.from], ['maxTrucks', 7]);
assert.ok(found!.to > 7);
assert.equal(await findBetter(fake((r) => (r.params.maxTrucks > 7 && !CONFIRM_SEEDS.includes(r.opsSeed) ? 5 : 0)), {}, start, 4 * D, ['yard', 'equipment']), null);
assert.equal(await findBetter(fake((r) => (r.params.maxTrucks > 7 ? 1 : 0)), {}, start, 4 * D, ['yard']), null, 'only the groups asked for');
assert.deepEqual(candidates('truckWait', 0), [4, 10, 30]);
// A change is left to settle before the next one to its group.
const change = { id: 'PC1', at: 4 * D, key: 'maxTrucks', from: 7, to: 9, by: 'auto', why: '' } as const;
assert.deepEqual(readyGroups(4.2 * D, [change]), ['yard', 'vessel']);
assert.deepEqual(readyGroups(4 * D + SETTLE_S.equipment, [change]), ['yard', 'equipment', 'vessel']);
assert.deepEqual(readyGroups(0.5 * D, []), []);
// A real pair of replays: the same values against themselves are exactly even.
const even = await tryParams(runHere, scenarioConfig('grounded', 7, 2), start, {}, D);
assert.ok(even.gain === 0 && even.replays === 3 && !holds(even));

// Graph: ports and weights on boxes, every change on its parameter, one QC per truck.
const { Database } = createRequire(import.meta.url)('@relate/relate');
const db = Database.open(':memory:').connect();
const live = scored(sim.paramLog());
const ex = new GraphExporter(live);
const write = (st: { cypher: string; params: object }[]) => st.forEach((s) => db.query(s.cypher, s.params));
write(ex.init());
for (const t of [0.5, 1.2, 1.5]) {
  live.advanceTo(t * D);
  write(ex.delta());
}
const rows = (q: string) => db.query(q).rows as Record<string, unknown>[];
assert.equal(Number(rows('MATCH (c:Container) WHERE c.pod IS NULL OR c.weightClass IS NULL RETURN count(c) AS n')[0].n), 0);
assert.deepEqual(
  rows('MATCH (c:ParameterChange)-[:CHANGED]->(p:Parameter) RETURN p.id AS id, c.oldValue AS o, c.newValue AS n, p.value AS v, c.by AS by ORDER BY c.at').map((r) => [r.id, Number(r.o), Number(r.n), Number(r.v), r.by]),
  [['maxTrucks', startParams().maxTrucks, 10, 10, 'user'], ['outsideAllocation', startParams().outsideAllocation, 600, 600, 'agent']],
);
const pools = rows('MATCH (t:Truck)-[:WORKS_FOR]->(q:QC) RETURN t.id AS t, q.id AS q');
assert.equal(pools.length, live.trucks.length);
for (const r of pools) assert.equal(live.trucks.find((t) => t.id === r.t)!.qc.id, r.q);

assert.equal(runKey('grounded', 7, 2, 'scored'), '7/2/scored');
console.log('policy tests passed', JSON.stringify({ today: a.mph.toFixed(1), scored: b.mph.toFixed(1), digs: [a.digsPerPick.toFixed(2), b.digsPerPick.toFixed(2)] }));
