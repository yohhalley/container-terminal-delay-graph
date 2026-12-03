# Container terminal delay graph

A transshipment hub simulator with a live terminal map, built for the [Relate by Neo4j hackathon](https://relate.devpost.com/). Vessels arrive and leave, quay cranes (QCs), terminal trucks and RTGs move boxes between ships and the yard, and every piece of equipment can break down, run out of fuel or stop for a shift handover. Delays spread from machine to machine. The goal is to trace an alarm back to the disruption that started the chain, the way contact tracing finds patient zero.

As the simulation runs, everything it does is written into **relate**, an embedded graph database running in the browser (WebAssembly). You can query that graph, trace any machine or alarm back to its root cause, and ask a Claude agent to explain the situation or justify a delay.

![Terminal overview](docs/overview.png)

## Try it

**In the browser, nothing to install:** https://neo4j-hackaton.github.io/container-terminal-delay-graph/ (the simulator, map, timeline, relate graph, delay trace, impact view and query console all run client-side; only the Agent tab needs a local install).

**Locally** (Node.js 22.6 or newer, npm, a recent Chrome, Edge or Firefox):

```bash
git clone https://github.com/neo4j-hackaton/container-terminal-delay-graph
cd container-terminal-delay-graph
npm install
npm run dev        # open http://localhost:5173 (copies the relate engine to public/relate first)
```

Optional checks: `npm test` (headless two-week run with invariant checks, then the graph export into relate on Node, the example queries and traces; about 10 s) and `npm run build` (type check and static build in `dist/`, which runs from any static file server).

**The Agent tab** needs a Claude credential for the Node sidecar: `cp .env.example .env`, set `ANTHROPIC_API_KEY` (or `ANTHROPIC_API_KEY_FILE`), and restart `npm run dev`. Being logged in to Claude Code on the same machine also works. Optionally set `AGENT_MODEL`. Without a credential the agent says so and everything else works.

### A three-minute tour for judges
1. Set **Speed** to 1200× and let it run to about Day 2 (around a minute). Seed 7 is the default and is what the screenshots use.
2. Click a red **Trace** link on any alarm in the right panel. The clock freezes, the chain is drawn on the map, and the **Delay trace** tab shows each root cause with the minutes of delay it explains.
3. Click a machine in the trace to trace it in turn, or press **Impact** on a broken RTG to see who it held up downstream.
4. Open **Graph query**, pick an example (try *Breakdowns ranked by the waiting they caused*) and press Run. Every query the trace ran is listed and opens here.
5. With a key set, open **Agent** and pick a suggested question.

Controls: play or pause (space), speed from 1× to 1200×, seed, blocks per RTG, restart, fit. Scroll to zoom, drag to pan, and click a machine to see what it is doing and what it is waiting for. Click an alarm to freeze the clock and highlight its delay chain on the map.

Under the map, the **quay timeline** puts place across and time going down, with three quarters of the window in the past and one quarter ahead:
- **Berth view**: berths across. Each vessel stay is a rectangle from berthing to departure, with its planned window dashed, so a late or overrunning call stands out. Each QC is a line moving across the bays of its vessel, coloured by state (red while broken, pink during a handover).
- **Yard view**: yard blocks across. Orange shading is truck time spent waiting for an RTG at that block per 15 minutes. Each RTG is a line moving along its blocks and jumping between them.
- Red circles in both views are alarms, grouped and sized by count. Hover for details.
- **Zoom in time**: scroll over the timeline to zoom (down to 5 minutes), drag to scroll back and forth, and press **Live** to follow the clock again. Zoomed in, every activity is labelled: "lifting from vessel", "waiting for a truck (T05)", "setting box on truck", "no work" and so on.

![Quay timeline, berth view](docs/timeline-berth.png)

![Timeline zoomed to 15 minutes, with moves per hour on the map and QC01's last hour](docs/timeline-zoom.png)

**Moves/h** in the header puts each machine's moves per hour over the last 15 minutes above it on the map (red when zero). Click a QC, truck or RTG to see its **last hour**: a strip coloured by state, its moves, the share of time per activity, and every activity with its start time, duration, what it waited for, and the work order and box.

![A truck's last hour](docs/history.png)

**Schedule & matrix** opens the weekly berth schedule (planned windows against actual stays, with arrival delays) and the service-to-service transshipment matrix, planned per call or counted so far.

![Weekly schedule](docs/schedule.png)

![Transshipment matrix](docs/matrix.png)

## What is simulated

| Part | Default | Where |
|---|---|---|
| Quay | 3 berths of 380 m, 3 QCs per berth | `src/sim/config.ts` |
| Trucks | 5 per QC (45), pooled per QC | |
| Yard | 4 rows × 6 blocks parallel to the quay; each block 30 TEU bays × 6 rows × 5 tiers, 30% full of unrelated boxes at the start | |
| RTGs | one per 2 neighbouring blocks (12), 3 minutes to change block | |
| Weekly schedule | 12 liner services, each calling once a week in a fixed berth window sized from its volume, with a rotation of 4 vessels; 3 simulated weeks. A vessel waits at anchorage when all berths are taken | `buildBerthPlan` |
| Transshipment matrix | `matrix[i][j]` = boxes one call of service *i* discharges for service *j* (100 to 2000 per call, ±15% call to call). Each box waits in the yard for *j*'s next call at least 8 h later. The week before the start is not simulated: its boxes are the yard inventory at t = 0 | `buildBerthPlan`, `matrixActual` |
| Late vessels | each call arrives on time (55%, within an hour), 2 to 12 h late (33%) or 12 to 36 h late (12%) | `config.delay` |
| Cut-off and rolled cargo | a vessel whose only remaining loads are boxes still on a late feeder leaves 2 h after its planned departure; those boxes roll to the next call of its service | `checkCutoffs` |
| Discharge | QC lifts from the vessel → sets on a truck → truck drives to a block → RTG stacks it | `qcNext`, `truckToYard`, `rtgHandle` |
| Load | truck drives to the box's block → RTG puts it on the truck → truck queues at the QC → QC puts it on the vessel | `truckNext`, `qcServe` |
| Breakdowns | random time between failures per kind (QC 60 h, truck 30 h, RTG 45 h) and a random repair time | `checkpoint` |
| Refuel | trucks drive to the fuel station below 12% fuel; RTGs get a fuel bowser | `refuel` |
| Shifts | every 6 simulated hours, each machine stops about 10 minutes for the handover | `scheduleClock` |
| Alarms | **equipment idle**: no completed task for 15 minutes while it has work. **Order over limit**: a move not finished 10 minutes after it started | `checkIdleAlarms`, `scheduleOrderAlarm` |

Breakdowns, refuels and handovers only start at a decision point, between two tasks, so a box is never dropped half-way.

## The graph, the trace and the agent

The bottom panel has four tabs: **Quay timeline**, **Delay trace**, **Graph query** and **Agent**. The strip on the right of the tabs shows how far the relate graph has been synced (it follows the clock every 1.5 s; a three-week run is about 50k nodes and 140k relationships after 3 days, with a sync taking 60–80 ms).

### Delay trace
Pick a truck, QC or RTG (or click **Trace its delays** in the Selected panel) and a window, or click **Trace** on any alarm. The trace follows what the machine waited for in that window, then what *that* waited for during the same minutes, until it reaches a breakdown, refuel, shift handover, a late vessel, or a machine that was simply busy elsewhere (with how many moves it made and how many others queued for it). Line thickness is minutes lost; each box says how many minutes of the original delay it explains, and the top leaves are marked **root cause**. Click any machine in the trace to trace it in turn. Every Cypher query the trace ran is listed and can be opened in the console.

![Tracing T15: an hour lost mostly to RTG10's 53-minute breakdown](docs/trace-truck.png)

![Tracing an order alarm along its recorded chain](docs/trace-alarm.png)

### Graph query
A Cypher console on the in-browser graph with 17 examples, grouped by **vessel** (plan against actual, what held up its QCs and trucks, QC moves per hour), **container** (its journey leg by leg, where from and to, rolled or not), **equipment** (last-hour waits and stoppages, moves per hour, who waited for it, alarms and roots) and **terminal** (who waits on whom now, alarm root causes, breakdowns ranked by downstream waiting, late vessels holding trucks, rolled boxes, RTG pressure per block, where overdue orders spend their time). `$eq`, `$visit` and `$box` are filled from the selection; `$now` is always the simulation time. Time columns show as week, day and clock.

![Breakdowns ranked by the waiting they caused downstream](docs/query-console.png)

### Agent
A Claude agent (Claude Agent SDK) that can only read the graph, through two read-only tools (`get_schema`, `read_cypher`; writes are refused at plan time). The Node sidecar re-runs the same deterministic simulation to the app's clock and writes the same Cypher into `@relate/relate`, so the agent sees what the browser sees and nothing from the future. Suggested questions name the selection and the most delayed vessel alongside. Every query the agent runs is shown and can be opened in the console.

![The agent explaining T15's delay](docs/agent.png)

### Graph model
- `(:VesselVisit)-[:OF_SERVICE]->(:Service)-[:TRANSSHIPS_TO {boxesPerCall}]->(:Service)`, `(:VesselVisit)-[:AT_BERTH]->(:Berth)`
- `(:Equipment:QC|Truck|RTG)` with its state now; `(:Truck)-[:WORKS_FOR]->(:QC)`, `(:RTG)-[:ASSIGNED_TO]->(:YardBlock)`
- `(:Container)-[:ARRIVED_ON|DEPARTS_ON|ROLLED_FROM]->(:VesselVisit)`, `-[:IN_BLOCK]->(:YardBlock)`
- `(:WorkOrder)-[:MOVES]->(:Container)`, `-[:FOR_VISIT]->(:VesselVisit)`, and one `-[:LEG {seq, step, start, end}]->(:Equipment)` per finished step: QC → truck → RTG for discharge, RTG → truck → QC for load
- `(:Equipment)-[:WAITED_FOR {start, end, durationS, reason}]->(:Equipment|:VesselVisit|:Cause)` for every wait of 30 s or more, plus `WAITING_FOR` and `WORKING_ON` for right now
- `(:Equipment)-[:HAD]->(:Stoppage:Breakdown|Refuel|Handover)`
- `(:Alarm)-[:RAISED_ON]->(...)`, `-[:CHAIN {pos}]->(...)` and `-[:ROOT]->(...)`: the chain found when the alarm fired

The full description, as given to the agent, is in `src/graph/model-doc.ts`.

### Delay chains
Whenever a machine waits, it records what it is waiting for: a truck waits for an RTG, a QC waits for the next truck in its pool, a truck waits for a QC, a truck waits for a box that is still on another vessel. When that vessel is late, the chain ends at the vessel visit ("SAM-W2 still discharging, arrived 33.4 h late"). The app only shows what is known at the time: before a late vessel arrives you see how overdue it is so far, not its final delay. The map draws these "waits for" links as red arrows, and an alarm follows them to the end. A broken, refuelling or handing-over machine at the end of a chain gets a red halo. Every task, wait, state change, breakdown, refuel and alarm is also kept in logs (`tasks`, `waits`, `states`, `equipmentEvents`, `alarms`), which is what the relate graph is built from.

## Code

| Path | What |
|---|---|
| `src/sim/config.ts` | every parameter, and a seeded random generator |
| `src/sim/layout.ts` | terminal geometry, road routing and movement along a path |
| `src/sim/engine.ts` | discrete-event clock and queue |
| `src/sim/model.ts` | types: equipment, blocks, containers, visits, work orders, tasks, waits, alarms (TIC 4.0 names where they exist) |
| `src/sim/terminal.ts` | the simulation |
| `src/render/map.ts` | canvas map |
| `src/main.ts` | app shell, panels and controls |
| `src/render/timeline.ts` | quay timeline, berth and yard views |
| `src/render/schedule.ts` | weekly schedule chart, service table and matrix |
| `src/graph/export.ts` | simulation → Cypher: the plan at the start, then what changed since the last sync |
| `src/graph/relate.worker.ts`, `client.ts` | relate (WebAssembly) in a worker, and the sync loop |
| `src/graph/trace.ts` | delay trace: queries and drawing |
| `src/graph/queries.ts`, `ui.ts` | example queries; the trace, console and agent tabs |
| `server/agent.ts`, `vite-plugin.ts` | agent sidecar (Claude Agent SDK, read-only relate tools) mounted on the Vite dev and preview servers |
| `test/sim.test.ts` | headless run with checks |
| `test/graph.test.ts` | graph export into relate (Node), example queries and traces |

The simulation runs on the main thread: two simulated weeks take well under a second in Node.

## Next
- Keep the injected disruptions as an answer key and score how often the graph blames the right root cause.

## License
Apache-2.0
