# From simulator events to answers

How the graph is filled and then read: simulator logs → observed facts in Cypher → inference rules → delay traces and impact → incidents and retrieval → the agent. The node and relationship types are in [ontology.md](ontology.md), the simulation in [simulation.md](simulation.md).

Every Cypher statement below was run on the committed store `stores/grounded` (seed 7, three days, clock at Week 1 Thu 00:00, `$now = 259200`), and the results shown are what came back. To run them yourself:

```bash
npm install
node -e "const {Database}=require('@relate/relate'); const c=Database.open('stores/grounded', true).connect(); console.table(c.query(process.argv[1], {now: 259200}).rows)" \
  "MATCH ()-[w:WAITED_FOR]->(x) RETURN w.rule AS rule, labels(x)[-1] AS blocker, count(*) AS waits"
```

The same statements work in the app's **Graph query** tab, where `$now` is the simulation clock.

```mermaid
flowchart LR
  sim["Simulator<br/>src/sim/terminal.ts"] -- "logs: tasks, waits,<br/>stoppages, alarms" --> exp["Export<br/>src/graph/export.ts"]
  exp -- "init: plan, fleet, boxes<br/>delta: facts since last sync" --> relate[("relate<br/>(WASM in a worker,<br/>or Node)")]
  exp -- "inference rules<br/>src/graph/infer.ts" --> relate
  exp -- "incidents<br/>src/graph/memory.ts" --> relate
  relate --> trace["Delay trace<br/>trace.ts + paths.ts"]
  relate --> impact["Impact<br/>impact.ts + paths.ts"]
  relate --> similar["Like this before<br/>vector + graph"]
  relate --> agent["Agent<br/>server/agent.ts"]
  agent -- "record_explanation" --> relate
  sim -. "answer key<br/>(blocker, alarm chain)" .-> test["test/graph.test.ts"]
  relate -.-> test
```

## 1. Sync: what gets written, and when

`GraphExporter` (`src/graph/export.ts`) turns the simulator's state into parameterised Cypher statements. It does not stream events one by one: it keeps a cursor into each of the simulator's append-only logs and, at each sync, writes everything after the cursor.

- **`init()`**, once: indexes (including the vector and full-text indexes), services and the `TRANSSHIPS_TO` matrix, berths, every planned vessel visit with its window and cut-off, yard blocks, the fleet with `AT_BERTH`, `WORKS_FOR` and `ASSIGNED_TO`, every box with `ARRIVED_ON`, `DEPARTS_ON` and `IN_BLOCK`, the `yard full` cause and the clock.
- **`delta()`**, at each sync, in this order: new work orders; finished legs (`LEG`) and the blocks they used; boxes that moved; completed orders; rolled boxes; finished waits of 30 s or more as `WAITED_ON` facts; storms; new shifts with their roster (`Shift`, `CREWED`); stoppages started and ended, with no-crew stops linked `IN_SHIFT`; alarms with `RAISED_ON`; snapshots of vessel visits and equipment; the open waits (`WAITING_ON`), `WORKING_ON` and `COVERS`, deleted and rewritten; then the **inference rules**, then the **incidents**, then the clock.
- **Only what is known then.** A vessel's `delayH` is written once it has arrived (before that, `overdueH` says how late it is so far). A stoppage's end is written when the repair is done. A wait is written as what was observed, never who was to blame.
- **Cadence.** In the browser the sync runs every 1.5 s of wall time against wherever the clock is (`src/main.ts`), in a web worker running relate's WebAssembly build (`src/graph/relate.worker.ts`, `client.ts`). A sync of three days' graph takes 60–80 ms. The committed stores are built by syncing every 30 simulated minutes (`scripts/build-stores.ts`). The agent sidecar syncs once per question, to the app's clock. All three write the same statements.

A wait fact as it lands (from `delta()`), here a truck waiting at a block for whichever RTG serves it:

```cypher
UNWIND $rows AS r
MATCH (e:Equipment {id: r.eq}) MATCH (x:WorkOrder {id: r.order})
CREATE (e)-[:WAITED_ON {start: r.start, end: r.end, durationS: r.dur, reason: r.reason,
                        on: r.on, place: r.place, order: r.order, shift: r.shift, block: r.block}]->(x)
```

with a row like `{eq: 'T14', reason: 'waiting for RTG01', on: 'RTG', place: 'BA2', order: 'WL…'}`. Nothing in it names RTG01 as a node.

## 2. Inference: who waited for whom

Right after the facts, the rules in `src/graph/infer.ts` derive the causal edges (the full list of rules is in [ontology.md](ontology.md#inferred-causality)). For finished waits they only look at the work orders that got a new wait or a new leg in this sync, so the cost stays flat as the graph grows, and a wait whose partner has not finished its leg yet is linked as soon as that leg is written.

The main rule, `same work order`: a machine that waited for a truck or an RTG while on an order waited for the machine that did that order's truck or RTG leg.

```cypher
UNWIND $orders AS oid
MATCH (o:WorkOrder {id: oid})<-[w:WAITED_ON]-(e)
WHERE w.inferred IS NULL AND (w.on = 'Truck' OR w.on = 'RTG')
MATCH (o)-[:LEG]->(x:Equipment) WHERE x.kind = w.on
CREATE (e)-[:WAITED_FOR {start: w.start, end: w.end, durationS: w.durationS, reason: w.reason,
                         shift: w.shift, block: w.block, inferred: true, rule: 'same work order'}]->(x)
SET w.inferred = true
```

The two-hop rule, `inbound cargo`: a truck waiting to load for vessel `v` with nothing in the yard is waiting for the inbound vessel that brings most of `v`'s missing boxes.

```cypher
MATCH (e:Equipment)-[w:WAITING_ON {on: 'Vessel'}]->(v:VesselVisit)
MATCH (v)<-[:DEPARTS_ON]-(c)-[:ARRIVED_ON]->(u)
OPTIONAL MATCH (c)<-[:MOVES]-(d) WHERE d.kind = 'discharge'
WITH e, w, u, c, d WHERE d IS NULL OR d.completed IS NULL OR d.completed > w.since
WITH e, w, u, count(DISTINCT c) AS boxes ORDER BY boxes DESC
WITH e, w, collect({u: u, boxes: boxes})[0] AS top
WITH e, w, top.u AS u, top.boxes AS boxes WHERE u IS NOT NULL
CREATE (e)-[:WAITING_FOR {since: w.since, reason: w.reason, inferred: true, rule: 'inbound cargo', boxes: boxes}]->(u)
```

Labels are left off the far side of the hops on purpose: with `(c:Container)`, `(u:VesselVisit)` and `(d:WorkOrder {kind: 'discharge'})` the same statement took about 30 times longer in relate (0.8 s against 25 ms on the overlap graph after two days).

What the rules produced in the grounded store:

```cypher
MATCH ()-[w:WAITED_FOR]->(x)
RETURN w.rule AS rule, labels(x)[-1] AS blocker, count(*) AS waits, round(sum(w.durationS) / 60.0) AS minutes
ORDER BY waits DESC
```

| rule | blocker | waits | minutes |
|---|---|---|---|
| same work order | RTG | 8,471 | 43,346 |
| queued at the QC | QC | 2,671 | 7,690 |
| same work order | Truck | 2,503 | 6,942 |
| pool truck down | Truck | 1,168 | 3,232 |
| inbound cargo | VesselVisit | 5 | 275 |

(`inbound cargo` fires early now that some boxes go to a vessel already alongside (hot transshipment): 5 truck waits in the three-day grounded store and about 150 in the overlap store. `yard full` needs longer runs: in two weeks of seed 7 the berth-overlap traffic level had 97 yard-full waits. The open-wait rules `RTG of the block` and `its trucks held up` show up as `WAITING_FOR` in the overlap and heavy stores.)

**Checked against the answer key.** `test/graph.test.ts` runs two weeks, exports them into relate on Node, and compares every inferred `WAITED_FOR` with the simulator's own blocker for that wait. 99.8% of truck waits are linked and every linked one agrees. For QC waits the graph is more precise than the simulator, which only guesses which truck a waiting QC expects; the rule links the truck that actually came, and `pool truck down` adds the trucks of its pool that were stopped the whole time. How often whole traces name the right root cause, against two baselines, is in [scoring.md](scoring.md).

## 3. Delay trace: one path query

A delay chain is a run of `WAITED_FOR` / `WAITING_FOR` edges where each wait overlaps the one before it in time. `chainCypher('cause')` in `src/graph/paths.ts` finds every such chain from one machine in one statement:

```cypher
MATCH p = (s:Equipment {id: $id})
      (()-[w:WAITED_FOR|WAITING_FOR]->() WHERE coalesce(w.end, $now) > $from AND coalesce(w.start, w.since) < $to){1,5}
      (x)
WHERE allReduce(iv = [$from, $to], r IN w |
        [CASE WHEN coalesce(r.start, r.since) > iv[0] THEN coalesce(r.start, r.since) ELSE iv[0] END,
         CASE WHEN coalesce(r.end, $now) < iv[1] THEN coalesce(r.end, $now) ELSE iv[1] END],
        iv[1] > iv[0])
WITH p, w, reduce(ivs = [[$from, $to]], r IN w | ivs + [[
        CASE WHEN coalesce(r.start, r.since) > last(ivs)[0] THEN coalesce(r.start, r.since) ELSE last(ivs)[0] END,
        CASE WHEN coalesce(r.end, $now) < last(ivs)[1] THEN coalesce(r.end, $now) ELSE last(ivs)[1] END]]) AS ivs
UNWIND range(0, size(w) - 1) AS k
WITH nodes(p)[k] AS a, nodes(p)[k + 1] AS b, w[k] AS r, ivs[k + 1] AS iv, k + 1 AS depth
RETURN a.id AS from, b.id AS to, labels(b) AS labels, type(r) AS type, r.reason AS reason,
       elementId(r) AS rid, iv[0] AS start, iv[1] AS end, min(depth) AS depth
```

- The quantified path pattern `(…){1,5}` walks up to five hops, keeping only waits that touch the window `[$from, $to]`.
- `allReduce()` carries a time window along the path: each hop narrows it to the part of that wait inside the hop before, and the path is dropped as soon as the window is empty. relate checks it while it expands the path, so a busy QC over six hours answers in tens of milliseconds; the same check in an outer `WHERE` ran out of memory.
- The second `reduce()` returns the narrowed window per hop, so each hop can say how many minutes of the original delay it carries.

Run on `QC03` from Week 1 Tue 14:14 to 15:37 (the span of RTG01's breakdown `BD13610`), it answered in 17 ms. (This example and the one below come from seed 7 before disruptions got their own random streams; the same seed now breaks down other machines at other times, so the ids differ, but the shape of the result is the same.) Folded per pair of machines (`foldChains`, overlapping minutes counted once):

| from | to | minutes | reason |
|---|---|---|---|
| QC03 | T12 | 29 | waiting for a truck with a box |
| QC03 | T13 | 26 | waiting for a truck with a box |
| T12 | RTG02 | 7 | waiting for RTG02 |
| T13 | RTG04 | 4 | RTG04 on its way |
| T14 | RTG01 | 2 | waiting for RTG01 |
| … | | | |

`buildTrace` in `src/graph/trace.ts` then:

1. Picks where to start. For a machine, the window chosen in the UI. For an alarm, the half hour before it, from what it was `RAISED_ON`: the machine itself; for a vessel, the QCs that worked it in the hour before (by `LEG` count); for a slow order, every machine that worked or waited on it; for a yard productivity alarm, the shift's roster and its four least busy RTGs with a gang.
2. Runs the path query, keeps the strongest edges (at most 5 out of each machine, 40 nodes).
3. Finds the stoppages of every machine on the chains during the stretch it held the chain up, in one more query:
   ```cypher
   UNWIND $spans AS sp
   MATCH (e:Equipment {id: sp.id})-[:HAD]->(s:Stoppage)
   WHERE s.start < sp.to AND coalesce(s.end, $now) > sp.from
   RETURN sp.id AS eq, s.id AS id, s.kind AS kind, s.start AS start, coalesce(s.end, $now) AS end, s.ongoing AS ongoing
   ```
4. Marks a machine that held others up without waiting or stopping itself as **busy**, with its moves and how many others queued for it (`LEG` and `WAITED_FOR` counts in the window).
   An RTG on the chains that worked blocks whose own RTG (`ASSIGNED_TO`) had a `NoCrew` stoppage at the time gets that stoppage as a cause too ("covering for RTG09"): with a gang on RTG09, the waits at those blocks would not have been for this RTG at all. It explains only the minutes it overlapped the RTG's waits, never more than the RTG itself carries.
5. Scores every leaf (a stoppage, a late vessel, a cause, a busy machine) by the minutes of the original delay it explains: the narrowest hop on the best path to it. The top leaf, and up to two more that explain at least a minute, are marked **root cause**, in the order the app shows them: a stoppage still going on at the end of the stretch first, then by minutes. The scorer keeps that order, so its top cause is the first one a user sees.

Every statement the trace ran is listed under it in the app and opens in the query console.

## 4. Impact: the same query read forward

`chainCypher('impact')` is the same pattern with the arrow reversed, `()<-[w:WAITED_FOR|WAITING_FOR]-()`: from a stopped machine to everyone who waited for it, then for them, within the stoppage. From RTG01 during `BD13610` (83 min, hydraulic leak), the first hop reaches T14 (83 min), T11 (79), T15 (75), T30 (74), T06, T21, T09 and more, and the second hop the QCs those trucks serve.

`buildImpact` (`src/graph/impact.ts`) adds what is still ahead: when the machine is likely back (start plus the average length of finished stoppages of that kind on that type of machine), the vessels its QCs are working with their moves left, and for an RTG the vessels that still need boxes from its blocks, flagged **at risk** when their cut-off falls within two hours of the expected return.

The same reading, as a plain aggregate the console offers ("Breakdowns ranked by the waiting they caused"):

```cypher
MATCH (e:Equipment)-[:HAD]->(s:Breakdown)
OPTIONAL MATCH (other:Equipment)-[w:WAITED_FOR]->(e)
WHERE w.start < coalesce(s.end, $now) AND w.end > s.start
RETURN s.id AS breakdown, e.id AS equipment, s.cause AS cause, round((coalesce(s.end, $now) - s.start) / 60.0) AS repairMin,
       count(DISTINCT other) AS machinesHeldUp, round(coalesce(sum(w.durationS), 0) / 60.0) AS minutesLostDownstream
ORDER BY minutesLostDownstream DESC LIMIT 5
```

| breakdown | equipment | cause | repairMin | machinesHeldUp | minutesLostDownstream |
|---|---|---|---|---|---|
| BD13610 | RTG01 | hydraulic leak | 83 | 17 | 1156 |
| BD27389 | QC04 | hoist brake fault | 118 | 5 | 581 |
| BD20145 | QC01 | engine fault | 114 | 5 | 562 |
| BD26913 | RTG01 | hoist brake fault | 65 | 9 | 484 |
| BD5161 | QC03 | hydraulic leak | 98 | 4 | 376 |


**Across vessels (blast radius).** After the vessels slowed through their QCs, the impact view follows the transshipment boxes they bring for other vessels:

```cypher
MATCH (v:VesselVisit {id: $id})<-[:ARRIVED_ON]-(c:Container)-[:DEPARTS_ON]->(w:VesselVisit)
WHERE w.state <> 'gone' AND w.id <> v.id AND (w.state <> 'planned' OR w.plannedArrival < $now + 24h)
WITH w, count(c) AS boxes, sum(CASE WHEN c.loc IN ['vessel', 'qc', 'truck'] THEN 1 ELSE 0 END) AS aboard
RETURN w.id, w.cutoff, boxes, aboard ORDER BY aboard DESC, boxes DESC LIMIT 4
```

For each connecting vessel it forecasts when the slowed vessel will have discharged everything (moves left at its last hour's rate, from when the stopped machine is likely back), and marks the connection **at risk** when that, plus two hours to move the boxes, passes the connecting vessel's cut-off, or when its trucks have already waited 5 minutes or more for those boxes (`WAITED_FOR` with rule `inbound cargo`). A vessel at risk has its own connections followed one hop further. The delay trace does the reverse: when a chain reaches a vessel that was being discharged at the time, it adds "arrived late" if it was, and continues to the QCs that discharged it (`LEG {step: 'qc_discharge'}` in that window) and why they were slow. `test/knockon.test.ts` checks both on the berth-overlap traffic level.

## 5. Incidents and retrieval

At each sync, every breakdown and refuel still going, and those that ended since the last sync, get an `Incident` (`incidentStatement` in `src/graph/memory.ts`). The statement reads from the graph what the stoppage held up: direct waits on the machine (machine-minutes), everyone within two hops of the impact pattern, the QCs among them and the vessels those QCs were working. It writes a summary for the full-text index and a 12-number signature for the vector index (dimensions in [ontology.md](ontology.md#indexes)):

> RTG01 breakdown (hydraulic leak) in BA2, BA1, 83 min, held 16 trucks and 5 QCs, 756 machine-min of waiting, slowing AE5-W1, MED-W1

**Like this before** is one hybrid statement: vector search over signatures, filtered through the graph to finished incidents on the same kind of machine, joined to whatever the agent concluded about them:

```cypher
MATCH (me:Incident {id: $id})
MATCH (i:Incident)
SEARCH i IN (VECTOR INDEX incident_sig FOR me.sig LIMIT 25) SCORE AS score
WHERE i.id <> me.id AND i.ongoing = false AND i.end <= $now AND i.machineKind = me.machineKind
OPTIONAL MATCH (x:Explanation)-[:BLAMES]->(:Stoppage {id: i.id})
WITH i, score, collect(DISTINCT x.recommendations)[0] AS advice, count(DISTINCT x) AS explained
RETURN i.id AS id, i.summary AS summary, round(score * 1000) / 1000.0 AS similarity, i.minutesHeld AS minutesHeld, explained, advice
ORDER BY score DESC LIMIT 5
```

For `$id = 'BD13610'`:

| id | summary | similarity |
|---|---|---|
| BD26913 | RTG01 breakdown (hoist brake fault) in BA2, BA1, 65 min, held 9 trucks and 3 QCs, 407 machine-min of waiting, slowing WAF-W1 | 0.983 |
| BD25855 | RTG01 breakdown (electrical fault) in BA2, BA1, 45 min, held 7 trucks and 4 QCs, 206 machine-min of waiting, slowing WAF-W1, MEG-W1 | 0.941 |
| BD26478 | RTG12 breakdown (sensor fault) in BD6, BD5, 45 min, held 6 trucks and 2 QCs, 108 machine-min of waiting, slowing WAF-W1 | 0.903 |

(The committed stores hold no agent explanations, so `explained` and `advice` are empty there; in the app they fill in as the agent answers.)

(This is the app's `Q_SIMILAR` with the start column left out.)

Full-text search over incidents, alarms and explanations together:

```cypher
MATCH (n) SEARCH n IN (FULLTEXT INDEX memory_text FOR 'RTG01 hydraulic' LIMIT 5) SCORE AS s
RETURN labels(n)[0] AS label, n.id AS id, n.summary AS summary, s
```

returns the incident `BD13610` first, then the yard hotspot alarms raised on RTG01 ("4 trucks queued at RTG01 (BA2) for 5+ min.").

## 6. The agent

The Agent tab talks to a Node sidecar (`server/agent.ts`, mounted on the Vite dev and preview servers by `server/vite-plugin.ts`):

1. **Same graph, rebuilt.** On each question the sidecar re-runs the simulation for the app's traffic level, seed and blocks per RTG up to the app's clock, and writes the same `init()` and `delta()` statements into `@relate/relate` (in memory, or a directory store at `data/terminal-graph/` with `RELATE_MCP` set). Because the simulation is deterministic it sees exactly what the browser sees, and nothing from the future.
2. **Read-only tools.** The agent (Claude Agent SDK) gets `get_schema` and `read_cypher`; relate classifies each statement at plan time and refuses writes. With `RELATE_MCP` set, it reads through relate's own MCP server (`relate serve --mcp stdio --read-only`) instead. It has no shell, files or web.
3. **Instructions.** The system prompt carries the graph model (`src/graph/model-doc.ts`), the rules of the terminal and the traffic level, and how to work: start from what was asked, follow `WAITED_FOR` and `WAITING_FOR` in the same time window until a stoppage, a vessel or a cause, never call a machine "busy" while it is itself waiting or broken, quantify, look up similar incidents and earlier explanations, and end with ranked recommendations (cover a broken RTG from an idle one, resequence loads to blocks whose RTG works, move trucks, flag boxes at risk of rolling).
4. **Try the fix.** `try_fix` (`src/sim/whatif.ts`) re-runs the simulation, not the graph, with and without a fix for one QC or RTG breakdown, to 4 h after the repair, and returns moves, waiting by kind, cost and boxes rolled both ways. The agent is told to call it before recommending cover and to quote the measured saving.
5. **One write: memory.** `record_explanation` saves the answer as an `Explanation` with `EXPLAINS` to what was asked about and `BLAMES {minutes}` to the root causes. Explanations are also kept per run in a single-file relate store, `data/agent-memory.rl`, replayed into the sidecar's graph once the clock passes them, and written into the browser's graph too, where **Like this before** shows the advice next to the similar incident.

## Where to look

| Step | Code | Test |
|---|---|---|
| Simulation | `src/sim/terminal.ts`, `config.ts`, `scenarios.ts` | `test/sim.test.ts` |
| Export (facts) | `src/graph/export.ts` | `test/graph.test.ts` |
| Inference rules | `src/graph/infer.ts` | `test/graph.test.ts` (against the answer key) |
| Path queries | `src/graph/paths.ts` | `test/graph.test.ts`, `test/stores.test.ts` |
| Trace, impact | `src/graph/trace.ts`, `impact.ts` | |
| Incidents, retrieval, explanations | `src/graph/memory.ts` | `test/stores.test.ts` |
| Example queries | `src/graph/queries.ts` | `test/graph.test.ts` |
| Scoring against the answer key | `scripts/score.ts` | [scoring.md](scoring.md) |
| Try the fix | `src/sim/whatif.ts` | `test/fixes.test.ts` |
| Agent | `server/agent.ts`, `src/graph/model-doc.ts` | |
| Committed stores | `scripts/build-stores.ts`, `stores/` | `test/stores.test.ts` |
