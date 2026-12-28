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
sim.setParam('targetTrucks', 8, 'user', 'test');
assert.throws(() => sim.setParam('targetTrucks', 99, 'user', 'test'), /between/);
sim.advanceTo(1.4 * D);
sim.setParam('scatterMin', 10, 'agent', 'test');
sim.advanceTo(3 * D);
assert.deepEqual(sim.paramLog().map((c) => [c.key, c.from, c.to, c.by]), [['targetTrucks', 5, 8, 'user'], ['scatterMin', 3, 10, 'agent']]);
const again = scored(sim.paramLog());
again.advanceTo(3 * D);
assert.equal(trail(again), trail(sim), 'a re-run with the same changes is the same run');
const plain = scored();
plain.advanceTo(3 * D);
assert.notEqual(trail(plain), trail(sim), 'the changes made a difference');
assert.equal(plain.paramLog().length, 0, 'runs do not share their change log');
assert.throws(() => new Terminal(scenarioConfig('grounded', 7, 2)).setParam('targetTrucks', 8, 'user', ''), /no parameters/);

// Bookkeeping holds: boxes per bay never above capacity, each truck in one pool, heavy boxes load first within a bay.
for (const b of sim.blocks) for (const n of b.bayCount) assert.ok(n >= 0 && n <= b.capacityPerBay);
assert.equal(new Set(sim.qcs.flatMap((q) => q.trucks)).size, sim.trucks.length);
assert.equal(sim.qcs.reduce((n, q) => n + q.trucks.length, 0), sim.trucks.length);
for (const q of sim.qcs)
  q.loadPending.forEach((o, i) => {
    const n = q.loadPending[i + 1]?.container;
    if (n && n.vesselBay === o.container.vesselBay) assert.ok(WEIGHT_RANK[o.container.weightClass] >= WEIGHT_RANK[n.weightClass]);
  });

// Stacks: planned stacking needs far fewer rehandles than stacking anywhere, and the scored rules move more boxes.
const today = new Terminal({ ...scenarioConfig('grounded', 7, 2), policy: { rules: 'today', stacks: true, start: startParams(), changes: [] } });
today.advanceTo(3 * D);
const a = score(today, 2 * D);
const b = score(plain, 2 * D);
assert.ok(b.digsPerPick < a.digsPerPick * 0.8, `rehandles per pick ${b.digsPerPick} vs ${a.digsPerPick}`);
assert.ok(b.mph > a.mph, `moves/h ${b.mph} vs ${a.mph}`);

// Box to fetch: only an interchangeable box replaces the planned one and the load plan keeps its order.
{
  const s = scored();
  s.advanceTo(1 * D);
  let swaps = 0;
  const choose = s.policy!.chooseBox.bind(s.policy!);
  s.policy!.chooseBox = (qc, next) => {
    const i = choose(qc, next);
    const [a, b] = [qc.loadPending[next].container, qc.loadPending[i].container];
    assert.deepEqual([b.to, b.pod, b.weightClass, b.loc, b.reserved], [a.to, a.pod, a.weightClass, 'yard', false]);
    if (i !== next) swaps++;
    return i;
  };
  s.advanceTo(1.5 * D);
  assert.ok(swaps > 50, `${swaps} boxes swapped`);
  for (const q of s.qcs) for (let i = 1; i < q.loadPending.length; i++) assert.ok(q.loadPending[i - 1].container.vesselBay <= q.loadPending[i].container.vesselBay, 'the load plan keeps its order');
}

// Influence: shares between 0 and 1, and none for a weight that is already off.
for (const p of PARAMS) {
  const i = plain.policy!.influence(p.key);
  assert.ok(i.decisions > 100 && i.steers >= 0 && i.steers <= 1 && i.sensitive >= 0 && i.sensitive <= 1, `${p.key} ${JSON.stringify(i)}`);
}
const off = new Terminal({ ...scenarioConfig('grounded', 7, 2), policy: { rules: 'scored', stacks: true, start: { ...startParams(), urgencyMin: 0 }, changes: [] } });
off.advanceTo(D);
assert.equal(off.policy!.influence('urgencyMin').steers, 0);

// The search, on made-up scores: it finds the step that helps in every replay, and drops one that only won its screening.
const fake = (gain: (r: Replay) => number) => async (jobs: Replay[]): Promise<Score[]> => jobs.map((j) => ({ mph: 20 + gain(j), moves: 0, rolled: 0, digsPerPick: 0 }));
const start = startParams();
const found = await findBetter(fake((r) => (r.params.targetTrucks > 5 ? 1 : 0)), {}, start, 4 * D, ['yard', 'dispatch']);
assert.deepEqual([found?.key, found?.from], ['targetTrucks', 5]);
assert.ok(found!.to > 5);
assert.equal(await findBetter(fake((r) => (r.params.targetTrucks > 5 && !CONFIRM_SEEDS.includes(r.opsSeed) ? 5 : 0)), {}, start, 4 * D, ['yard', 'dispatch']), null);
assert.equal(await findBetter(fake((r) => (r.params.targetTrucks > 5 ? 1 : 0)), {}, start, 4 * D, ['yard']), null, 'only the groups asked for');
assert.deepEqual(candidates('waitWeight', 0), [0.07, 0.2, 0.5, 1]);
// A change is left to settle before the next one to its group.
const change = { id: 'PC1', at: 4 * D, key: 'targetTrucks', from: 5, to: 6, by: 'auto', why: '' } as const;
assert.deepEqual(readyGroups(4.2 * D, [change]), ['yard']);
assert.deepEqual(readyGroups(4 * D + SETTLE_S.dispatch, [change]), ['yard', 'dispatch']);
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
  [['targetTrucks', 5, 8, 8, 'user'], ['scatterMin', 3, 10, 10, 'agent']],
);
const pools = rows('MATCH (t:Truck)-[:WORKS_FOR]->(q:QC) RETURN t.id AS t, q.id AS q');
assert.equal(pools.length, live.trucks.length);
for (const r of pools) assert.equal(live.trucks.find((t) => t.id === r.t)!.qc.id, r.q);

assert.equal(runKey('grounded', 7, 2, 'scored'), '7/2/scored');
console.log('policy tests passed', JSON.stringify({ today: a.mph.toFixed(1), scored: b.mph.toFixed(1), digs: [a.digsPerPick.toFixed(2), b.digsPerPick.toFixed(2)] }));
