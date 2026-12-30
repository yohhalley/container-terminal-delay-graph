# Container terminal delay graph

A transshipment hub simulator with a live terminal map, built for the [Relate by Neo4j hackathon](https://relate.devpost.com/). Vessels arrive and leave, quay cranes (QCs), terminal trucks and RTGs move boxes between ships and the yard, and every piece of equipment can break down, run out of fuel or stop for a shift handover. Delays spread from machine to machine. The goal is to trace an alarm back to the disruption that started the chain, and forward to what it will hold up next.

### How it uses Relate and why
**Mode.** In the app, relate runs **in memory** (WebAssembly, in a worker), because the graph is rebuilt from a deterministic simulation as the clock runs and nothing has to outlive the tab. The agent sidecar does the same on Node.

**Why this mode.** The app keeps relate in memory because the graph is rebuilt from a deterministic simulation as the clock runs, so nothing has to outlive the tab. So judges can inspect the graph without running anything, the repo also commits relate directory stores in `stores/`, one per traffic level plus the demo day the app opens on (`stores/demo-day`).

# Demo Video

<video width="560" height="315" src="https://www.youtube.com/embed/9B37Gs2Rva0?si=YzTJpcEbLvBefdFn" title="YouTube video player" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></video>
[![Terminal Delay Graph: 2-minute demo video](https://img.youtube.com/vi/zp2MfNh-fds/maxresdefault.jpg)](https://youtu.be/zp2MfNh-fds)


**[Watch the 2-minute demo on YouTube](https://youtu.be/zp2MfNh-fds)**

### Who it is for and what it changes

| | |
|---|---|
| **User** | The terminal duty manager (shift manager) in the control room, and the operations analyst who reviews a shift afterwards. |
| **Moment** | An alarm fires: a vessel is forecast to finish late, a quay crane is starved of trucks, or trucks pile up at a yard block. |
| **Question** | *Why is this happening, which machine started it, and what will it hit next?* The cause is usually two or three machines away from the alarm. |
| **Today** | Equipment dashboards show states (working, idle, fault) per machine. Finding the cause means radioing drivers and scrolling event logs, and by the time it is found the delay has usually spread further. |
| **With this** | One click on the alarm traces the chain of waits back to its root (a broken RTG, a refuel at the wrong moment, a late feeder) in under a second, shows which vessels and boxes are at risk downstream, recalls similar past incidents and what was done about them, and an agent proposes the next action. |
| **Does it work?** | Scored against the simulator's own record of what went wrong (which the graph never sees), over the 14,688 alarms (of 37,392) whose cause was a disruption, in three traffic levels and 20 seeds, plus 20 unseen holdout seeds. One guess each, the graph's top cause is right 85% of the time (85% on the holdout too), a rule in plain code that follows work orders and equipment assignments 79%, the nearest stopped machine 52%. The graph wins most where the chain runs through time and several machines: three or more machines away 60% against 26%, starved QCs 71% against 40%, missing crews 96% against 58%, late vessels 80% against 0%; the plain rule still wins on refuels, twistlocks and weather, where the cause is one assignment away. Its three causes contain the right one 94% of the time ([scoring](docs/scoring.md)). |
| **Value** | Every root cause and every stoppage's impact comes with a cost: an hour of a QC with work standing costs about $5,400 in labour and lost moves, an hour of a truck or RTG held up about $170 ([how](docs/costs.md)). Minutes saved per alarm are crane minutes on the quay: the decision to send a spare RTG or resequence a load happens while it still protects the vessel's departure. After the shift, the same graph answers "which incidents cost us the most" and settles delay disputes with a shipping line. |

As the simulation runs, everything it does is written into **relate**, an embedded graph database running in the browser (WebAssembly). The app uses relate's graph, retrieval and agent sides together:

- **Graph**: a delay chain is one Cypher path query, a quantified path pattern over "waited for" edges where `allReduce()` keeps each hop inside the time window of the hop before it ([Delay trace](#delay-trace)).
- **Retrieval**: every breakdown and refuel becomes an `Incident` with a vector signature and a full-text summary, so "has this happened before, and what did we do?" is one hybrid query: vector search, a graph filter and the agent's past advice ([Retrieval and memory](#retrieval-and-memory)).
- **Agent**: a Claude agent reads the graph with read-only Cypher (or through relate's own MCP server), and saves each conclusion back into the graph as an `Explanation` it can find again later ([Agent](#agent)).

![Terminal overview](docs/overview.png)

### Documentation

- [How the simulation works](docs/simulation.md): the terminal, weekly services and the transshipment matrix, how a box moves, waits, breakdowns, refuels, shifts, alarms, seeds and the three traffic levels.
- [The ontology](docs/ontology.md): every node and relationship type with its properties, a diagram, the mapping to TIC 4.0 terms, the inference rules and the indexes.
- [What delays cost](docs/costs.md): labour, fuel/power and QC moves lost, the rates and their sources, and where costs show in the app.
- [Does the graph find the right root cause?](docs/scoring.md): 14,688 alarms over three traffic levels and 20 seeds, scored against the simulator's answer key and two baselines that do not use the graph.
- [From simulator events to answers](docs/pipeline.md): how the graph is filled at each sync, how the rules infer who waited for whom, and how the delay trace, impact, retrieval and agent read it, with example Cypher run on the committed store.
- [Built with](#built-with): the relate capabilities, third-party tools and AI tools this project uses.

## Try it

**In the browser, nothing to install:** https://neo4j-hackaton.github.io/container-terminal-delay-graph/ (the simulator, map, timeline, relate graph, delay trace, impact view and query console all run client-side; only the Agent tab needs a local install).

**Locally** (Node.js 22.6 or newer, npm, a recent Chrome, Edge or Firefox):

```bash
git clone https://github.com/neo4j-hackaton/container-terminal-delay-graph
cd container-terminal-delay-graph
npm install
npm run dev        # open http://localhost:5173 (copies the relate engine to public/relate first)
```

**Demo day.** The app opens with a day of history already in place: on startup it runs the grounded traffic level with seed 7 through Day 1 and builds its graph (about 10 seconds in the browser), then carries on from Day 2 00:00, so the shift and vessel reports, alarms and incidents have something to show straight away. The **Demo day** button loads it again; **Restart**, or `?fresh` in the address, starts at Day 1 00:00 instead. The simulation is deterministic, so it is the same day every time, and the same graph as the committed store `stores/demo-day` (`npm run stores:day`).

Optional checks: `npm test` (headless two-week run with invariant checks, then the graph export into relate on Node with the inferred waits checked against the simulator, the example queries and traces, and the committed stores; about three minutes) and `npm run build` (type check and static build in `dist/`, which runs from any static file server).

**The Agent tab** needs a Claude credential for the Node sidecar: `cp .env.example .env`, set `ANTHROPIC_API_KEY` (or `ANTHROPIC_API_KEY_FILE`), and restart `npm run dev`. Being logged in to Claude Code on the same machine also works. Optionally set `AGENT_MODEL`. Without a credential the agent says so and everything else works.

**The agent through relate's own MCP server** (recommended): install the relate CLI, 1.5.0 or newer, and switch the mode on in `.env`:

```bash
curl -sSfL https://relatedb.ai/install.sh | bash    # or: brew install relatedb/tap/relate
relate --version                                     # 1.5.0 or newer; `relate upgrade` if older
echo "RELATE_MCP=1" >> .env                          # then restart npm run dev
```

The agent then reads the graph through `relate serve --mcp stdio --read-only`, and the Agent tab says "via relate MCP server" at the top of each answer. If the CLI is missing or too old, it says why and answers with the built-in read tools on the same graph ([details](#agent)).

### A three-minute tour for judges
The app opens with a one-minute **guided tour** of the screen on the first visit. Replay it from **Tour** in the header, force it with `?tour` in the URL, or keep it away (for screenshots) with `?notour`.

1. Set **Speed** to 1200× and let it run to about Day 2 (around a minute). Seed 7 is the default and is what the screenshots use.
2. In the alarm panel, pick **Vessels** and click **Trace** on a *vessel at risk* alarm. The clock freezes, the chain is drawn on the map, and the **Delay trace** tab shows each root cause with the minutes of delay it explains, then **Like this before**: the most similar past incidents, found by vector search.
3. Click a machine in the trace to trace it in turn, or click a breakdown (or press **Impact** with a broken RTG picked) to see who it held up downstream.
4. On a breakdown's impact, press **Try the fix**: act or wait, in hours and dollars. Then open **Reports** in the header: the last shift's cost of delays, and for a vessel, who caused the time it lost and what the terminal owes the line.
5. Open **Graph query**, pick an example (try *Breakdowns ranked by the waiting they caused*, or anything under *Retrieval and memory*) and press Run. Every query the trace ran is listed under *Cypher run on relate* and opens here.
6. With a key set, open **Agent** and pick a suggested question. The answer ends with recommendations and is saved to the graph as an `Explanation`.

Controls: play or pause (space), speed from 1× to 1200×, traffic level, seed, blocks per RTG, restart, fit. Scroll to zoom, drag to pan, and click a machine to see what it is doing and what it is waiting for. Click an alarm to freeze the clock and highlight its delay chain on the map.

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

### Traffic levels
Pick one in the header, then **Restart**:

| Traffic level | What changes | 3 days, seed 7 |
|---|---|---|
| **Grounded** (default) | 19 weekly services, about half the vessels on time, breakdowns every 30 to 60 operating hours per machine | 209 breakdowns, 963 alarms |
| **Stress: berth overlap** | all 22 services, bigger exchanges and more late arrivals, so all four berths work at once for long stretches | 226 breakdowns, 1,288 alarms, a graph two thirds larger |
| **Stress: heavy disruption** | machines break down twice as often and take longer to repair, trucks and RTGs refuel more often, a third of the vessels very late, twice the storms, 40% of stowage plans wrong | 353 breakdowns, 1,009 alarms |

The presets are in `src/sim/scenarios.ts`.

### Where the data lives
- **Mode.** In the app, relate runs **in memory** (WebAssembly, in a worker), because the graph is rebuilt from a deterministic simulation as the clock runs and nothing has to outlive the tab. The agent sidecar does the same on Node.
- **Committed stores.** So the graph can be inspected without running anything, `stores/` holds one relate **directory store** per traffic level: `stores/grounded`, `stores/overlap` and `stores/heavy`, each the graph after three simulated days with seed 7 (81k to 139k nodes, 248k to 409k relationships, 9 to 14 MB). A directory store is a manifest plus Parquet files, ten times smaller than the single-file `.rl` format for the same graph, and it opens read-only. `stores/stores.json` lists what is in each. `stores/demo-day` is the demo day the app opens on: the grounded traffic level through Day 1 (71k nodes, 155k relationships, 3.8 MB). Rebuild them with `npm run stores` and `npm run stores:day`; `npm test` opens them, checks the counts and runs a trace and a similar-incident search on each.
  ```bash
  relate serve --mcp stdio --database stores/grounded --read-only     # any MCP client, e.g. Claude Desktop
  node -e "const {Database}=require('@relate/relate'); const c=Database.open('stores/grounded', true).connect(); console.log(c.query('MATCH ()-[w:WAITED_FOR]->() RETURN w.rule AS rule, count(*) AS n').rows)"
  ```
- **Agent memory.** The agent's explanations are kept in a **single-file** store, `data/agent-memory.rl`, written by the sidecar so they survive restarts (not committed: it is per machine).
- **MCP mode.** With `RELATE_MCP=1`, the sidecar also writes its graph to a directory store at `data/terminal-graph/` for relate's MCP server.

## Built with

**relate (the Product)**, version 1.5.0, library and CLI kept on the same version:
- **Embedded graph in the browser**: `@relate/relate-wasm` runs in a Web Worker, holds the whole terminal graph in memory and is synced from the simulation every 1.5 s with parameterised Cypher.
- **The same engine on Node.js**: `@relate/relate` for the agent sidecar, the tests and the scoring, so the browser and the agent query identical graphs.
- **Persistent stores**: four committed **directory stores** (`stores/grounded`, `stores/overlap`, `stores/heavy`, `stores/demo-day`) that judges can open read-only, a **single-file** store for the agent's memory (`data/agent-memory.rl`) and a directory store for the MCP mode (`data/terminal-graph/`). See [Where the data lives](#where-the-data-lives).
- **Cypher**: quantified path patterns with `allReduce()` for the delay trace and impact, inference rules that write `WAITED_FOR` edges, `EXISTS` subqueries, aggregation, `EXPLAIN`/`PROFILE`.
- **Retrieval**: `CREATE VECTOR INDEX` over incident signatures, `CREATE FULLTEXT INDEX` over incidents, alarms and explanations, and the `SEARCH` clause combined with graph patterns for hybrid retrieval.
- **relate's own MCP server**: the agent reads the graph through `relate serve --mcp stdio --read-only` (`RELATE_MCP=1`), and the same command opens any committed store in an MCP client such as Claude Desktop. Read-only queries are checked by relate's plan-time query type.

**Third-party tools**: TypeScript, Vite, Node.js, Zod, Canvas 2D (no charting or map library), Google Fonts (Righteous, Josefin Sans), GitHub Actions and GitHub Pages for the hosted demo. Terminal vocabulary follows the public TIC 4.0 concept definitions. No third-party data: every vessel, service, container and breakdown is simulated.

**AI tools**:
- In the app: the **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`) with Anthropic's Claude models, on the user's own API key, for the Agent tab.
- To build it: **Claude Code** (Anthropic) as a pair programmer for the code, tests and documentation; commits it co-wrote carry a `Co-Authored-By: Claude` line in the git history. **Claude** also helped draft the pitch decks and the demo script. The terminal scenario, the delay causes and the design decisions came from the author.

## What is simulated

| Part | Default | Where |
|---|---|---|
| Quay | a 1.5 km main quay with 3 berths of 3 QCs, and a short quay turned back inland on a diagonal with 1 berth of 5 QCs (14 QCs); a QC stays on its own quay | `src/sim/config.ts` |
| Trucks | 5 per QC (70), pooled per QC | |
| Yard | 8 rows × 6 sections parallel to the quay, cut on the diagonal (46 blocks); each block 33 TEU bays × 6 rows × 5 tiers, 30% full of unrelated boxes at the start | |
| RTGs | one per 2 neighbouring blocks (24), 3 minutes to change block | |
| Weekly schedule | 12 liner services, each calling once a week in a fixed berth window sized from its volume, with a rotation of 4 vessels; 3 simulated weeks. A vessel waits at anchorage when all berths are taken | `buildBerthPlan` |
| Transshipment matrix | `matrix[i][j]` = boxes one call of service *i* discharges for service *j* (100 to 2000 per call, ±15% call to call). Each box waits in the yard for *j*'s next call at least 8 h later. The week before the start is not simulated: its boxes are the yard inventory at t = 0 | `buildBerthPlan`, `matrixActual` |
| Hot transshipment | 5% of a call's boxes for another service (15% in the berth-overlap traffic level) go to that service's vessel already alongside, not its next call, so the two vessels work together and a slow discharge on one holds up loading on the other | `buildBerthPlan`, `config.hotTransship` |
| Late vessels | each call arrives on time (55%, within an hour), 2 to 12 h late (33%) or 12 to 36 h late (12%) | `config.delay` |
| Cut-off and rolled cargo | a vessel whose only remaining loads are boxes still on a late feeder leaves 2 h after its planned departure; those boxes roll to the next call of its service | `checkCutoffs` |
| Discharge | QC lifts from the vessel → sets on a truck → truck drives to a block → RTG stacks it | `qcNext`, `truckToYard`, `rtgHandle` |
| Load | truck drives to the box's block → RTG puts it on the truck → truck queues at the QC → QC puts it on the vessel | `truckNext`, `qcServe` |
| Breakdowns | random time between failures per kind (QC 60 h, truck 30 h, RTG 45 h) and a random repair time | `checkpoint` |
| Storms | about 1.5 a week, 1.5 to 5 h each: every QC with work stops at its next decision point until the wind drops | `buildWeather`, `config.weather` |
| Stowage plans | 20% of calls have a wrong plan. Boxes stowed under others need restows (1 to 3 boxes moved away and back, two extra cycles each): 0.4% of boxes with a good plan, 6% with a bad one. Discharged boxes can have a jammed twistlock that stops the QC for 5 to 20 min: 0.2% and 1.2% | `drawStowage`, `vesselPlanDelay`, `config.vesselPlan` |
| Refuel | trucks drive to the fuel station below 12% fuel; RTGs get a fuel bowser | `refuel` |
| Shifts | every 6 simulated hours, each machine stops about 10 minutes for the handover | `scheduleClock` |
| Crews | RTG gangs ordered per shift of the day: 10, 12, 12 and 11 of 12 RTGs (00-06, 06-12, 12-18, 18-24); each gang turns up with 95% chance and each truck driver with 97% (own stream per shift). Gangs go to the RTGs with the most work ahead. An RTG without a gang stands still for the shift (a `NoCrew` stoppage) and its blocks go to the nearest RTG with one; a truck without a driver stands still too | `assignCrews`, `coverBlocks`, `config.crews` |
| Alarms | **Vessel at risk**: a berthed vessel's forecast finish (moves left at the last hour's rate) passes its planned stay, counted from berthing, by 30 min, and again at each further 30 min. **QC starved**: a working QC under half its planned 25 moves/h over 30 min without being stopped itself. **QC idle**: a QC with work completed nothing for 15 min. **Yard hotspot**: 4 or more trucks queued at one RTG for 5 min or more. **Yard productivity**: an hour into a shift, with vessels working, the RTGs with a gang average under 5 moves/h (too many gangs for the work), once a shift; it says how many gangs would cover the work at 10 moves/h. **Slow order**: a move slower than 95% of the same kind of move over the last 2 h (never under 10 min); these are listed apart from the main feed. Each is raised once per episode. In the two-week test run this is about 15 alarms a shift outside slow orders, against more than 500 a shift with the earlier fixed 10-minute order limit | `checkAlarms`, `scheduleOrderAlarm`, `config.alarms` |

Breakdowns, refuels, handovers, weather stops and no-crew stops only start at a decision point, between two tasks, so a box is never dropped half-way.

**Disruptions have their own random streams** (`src/sim/streams.ts`). Each machine's breakdowns, repair times, refuel and handover times, the storms and each call's stowage come from a stream keyed by the seed and what they happen to, not from the generator that drives operations. So a what-if run gets the same draws: the same machines break down, with the same repair times, storms and stowage. It does not get exactly the same times: a breakdown only starts at the machine's next decision point and the next one is counted from the end of the repair, so changing operations moves later breakdowns, by a few minutes in most cases over the hours a what-if covers (once in a while by more than an hour, and further apart over days). What-ifs are therefore paired replays with common random numbers, not a fixed external failure schedule, and the yard-closure what-if averages several replays for that reason. `sim.disruptionLog()` is the answer key for scoring the graph's traces (it never goes into the graph).

## The graph, the trace and the agent

The bottom panel has four tabs: **Quay timeline**, **Delay trace**, **Graph query** and **Agent**. The strip on the right of the tabs shows how far the relate graph has been synced (it follows the clock every 1.5 s; a three-week run is about 50k nodes and 140k relationships after 3 days, with a sync taking 60–80 ms).

### The graph sees facts, and infers the blame
The simulator knows exactly who waited for whom, but the graph is never told. What goes into relate is what a terminal operating system would log: a machine's status text ("waiting for RTG01", "queue at QC05"), what kind of machine it waits for, where it stands (the QC it queues at, the yard block it stands at) and the work order it is on. Cypher rules in `src/graph/infer.ts` then derive the causal `WAITED_FOR` and `WAITING_FOR` edges from those facts and the rest of the graph, each marked `inferred: true` with the `rule` that made it:

| Rule | From the facts | Inferred edge |
|---|---|---|
| same work order | a QC waited for a truck while on order WD123; the truck leg of WD123 was done by T21 | QC → T21 |
| same work order | a truck waited at block BA1 while on WL456; the RTG leg of WL456 was done by RTG01 | truck → RTG01 |
| queued at the QC | a truck queued at QC05 | truck → QC05 |
| RTG of the block | (still waiting) a truck stands at block BA1; RTG01 is assigned to BA1 | truck → RTG01 |
| pool truck down | QC05 waited for a truck; T24 of its pool was broken down through the whole wait (T21 came in the end) | QC05 → T24 (as well as → T21) |
| its trucks held up | (still waiting) QC05 waits for a truck; T21 and T24 of its pool are stopped or waiting elsewhere | QC05 → T21, T24 |
| inbound cargo | a truck has nothing to load for vessel V; most boxes still missing for V `ARRIVED_ON` vessel U, whose discharge had not finished | truck → U (two hops through the boxes) |
| yard full | a truck found no free slot | truck → *yard full* |

The rules are re-run on the work orders that got new facts at each sync, so a wait whose partner has not finished its leg yet is linked as soon as it has. The simulator's own record of who was to blame is kept out of the graph and serves as the answer key: in the test run, 99.8% of truck waits are linked and every one of them agrees with the simulator. For QC waits the graph is more precise than the simulator, which only guesses which truck a waiting QC expects; the graph links the truck that actually came. Alarms carry only what fired; the trace starts from what they were raised on. The map's red "waits for" arrows still show the simulator's live view, as the world the graph observes.

### Delay trace
Pick a truck, QC or RTG (or click **Trace its delays** in the Selected panel) and a window, or click any alarm (a vessel alarm starts from the QCs that worked the vessel in the hour before, a QC or RTG alarm from that machine, a slow order from the machines that worked on it). The trace follows what the machine waited for in that window, then what *that* waited for during the same minutes, until it reaches a breakdown, refuel, shift handover, a late vessel, or a machine that was simply busy, split in two: **busy here** (the crane was at the block or QC, serving other trucks: a queue) and **away** (the RTG was working another block while the trucks waited for it), with how many moves it made and how many others queued for it. Line thickness is minutes lost; each box says how many minutes of the original delay it explains, and the top leaves are marked **root cause**. Click any machine in the trace to trace it in turn. Every Cypher query the trace ran is listed and can be opened in the console.

The chains come from one path query on relate (`src/graph/paths.ts`):

```cypher
MATCH p = (s:Equipment {id: $id})
      (()-[w:WAITED_FOR|WAITING_FOR]->() WHERE coalesce(w.end, $now) > $from AND coalesce(w.start, w.since) < $to){1,5}
      (x)
WHERE allReduce(iv = [$from, $to], r IN w |
        [max of iv[0] and the wait's start, min of iv[1] and the wait's end],   -- written out with CASE
        iv[1] > iv[0])
...
```

It walks finished waits (`WAITED_FOR`) and open ones (`WAITING_FOR`) up to five hops. `allReduce()` carries the stretch of time along the path, narrowing it at each hop to the part that overlaps the wait before, and drops the path as soon as that stretch is empty. Because relate checks it while it expands the path, a busy QC over six hours answers in under 40 ms; the same query with the check in an outer `WHERE` ran out of memory. One more query finds the stoppages of every machine on the chains. **Impact** is the same pattern read the other way (`<-[...]-`), from a stopped machine to everyone it held up, then to their QCs and vessels. Then it crosses to other vessels (the blast radius): the transshipment boxes the slowed vessel brings for connecting vessels (`(:VesselVisit)<-[:ARRIVED_ON]-(:Container)-[:DEPARTS_ON]->(:VesselVisit)`), how many are still aboard, when its discharge will be done at its current rate, and whether that leaves the connecting vessel enough time before its cut-off; trucks already waiting for those boxes are counted. A connecting vessel at risk is followed one hop further. The delay trace crosses the same way back: a truck waiting for boxes on another vessel leads to that vessel's late arrival and to the QCs discharging it, and on to why they were slow.

![Tracing T15: an hour lost mostly to RTG10's 53-minute breakdown](docs/trace-truck.png)

![Tracing an order alarm](docs/trace-alarm.png)

### Try the fix
Under the impact of a QC or RTG breakdown, **Try the fix** re-runs the whole terminal twice from the start, as it happened and with a fix for that one breakdown, and compares them up to 4 h after the repair: moves done, QC and truck waiting, its cost, boxes rolled and moves left per vessel. It opens with a verdict, **act** or **wait**: *"Act: a spare RTG for RTG04 saves 2.0 h of QC waiting, saves 6.5 h of truck and RTG waiting, gains 2.0 h of vessel time, saves about $21k net"*, net of what the fix costs (the spare RTG and its driver) and counting late-departure penalties avoided. For a QC the other QCs on the vessel spread over its bays, joined by an idle QC from the next berth; for an RTG a spare RTG with a standby gang takes its blocks. Disruptions come from their own random streams, so both runs draw the same breakdowns, storms and late vessels; only the response differs. For a breakdown that is over this is a look back. For one still under way the button is **Act now?**: the cover starts now plus 15 min, gains count from now, and since nobody knows yet when the repair ends, it answers over five likely repair times ("Probably act: … comes out ahead in 4 of 5 likely repair times"), operational effects first and money last. Both runs take a few hundred milliseconds in the browser. The answer is not always yes: a QC pulled from the next berth can cost that vessel more than it saves. The agent has the same tool (`try_fix`) and uses it to put a measured number on its recommendations. How the fixes work: [docs/simulation.md](docs/simulation.md#fixes-and-try-the-fix).

![Try the fix: a spare RTG for RTG12's breakdown](docs/try-fix.png)

**When to close part of the yard?** The shift report has a second what-if for planned maintenance: pick a yard row or block and how long, and it compares four start times 3 h apart, each with and without the closure, four replays each with the same disruptions and different operational luck. A start is costly only when every replay agrees: *"Avoid closing BB1–BB6 at Tue 09:00, Tue 15:00 or Tue 12:00: about $31k at Tue 09:00 ($27k to $33k; 5.1 h more QC waiting, 18.8 h more truck and RTG waiting). Close it at Tue 06:00 instead: there the cost is within the noise."* The sim predicts; the graph explains the waits it causes. Details: [docs/simulation.md](docs/simulation.md#closing-part-of-the-yard-for-maintenance).

![Planning a yard closure: four start times compared](docs/yard-closure.png)

### Reports: what the shift cost, and who pays for a late vessel
**Reports** in the header opens two screens, both read from the relate graph and printable:

- **Shift report**: moves and moves per hour per vessel against the guarantee, revenue, the cost of delays by root cause, **where truck time went** (queueing for an RTG or QC that was there serving another truck, against waiting for one that was not there or was stopped, waiting for cargo, and the trucks' own stoppages, in truck-hours and dollars) and the costliest stoppages. *Would one more machine have paid for itself?* re-runs the terminal with a spare RTG on standby for the whole shift (or covering broken QCs) and gives a verdict: act or wait, the hours saved, and the money net of the machine's cost.
- **Vessel report**: plan against actual, and *who caused the time lost alongside*: the line (its stowage plan, its late arrival), another line (boxes late on its vessel), the weather, or the terminal (breakdowns, refuels, handovers, crews, a crane busy at the block with other trucks, an RTG away in another block), in crane-hours, vessel-hours and dollars. The hours past the berth window are split the same way, so the report says what penalty the terminal owes and how much it can push back, and ends with a statement for the line: *"It arrived 4.1 h late, beyond the 2 h grace, so its window moved… of the 1.5 h past the window, the terminal accepts 1.4 h ($6.9k)."*

Rates, the penalty structure and their sources: [docs/costs.md](docs/costs.md#revenue-and-penalties).

![Vessel report: who caused the time lost alongside](docs/vessel-report.png)

### Retrieval and memory
Every breakdown and refuel becomes an `(:Incident)`, written by a Cypher statement at each sync while it lasts and once more when it ends (`src/graph/memory.ts`). The statement reads from the graph what the stoppage held up: direct waits on the machine (machine-minutes), everyone who waited within two hops (the impact pattern), the QCs among them and the vessels those QCs were working. It stores:

- a **summary** in a full-text index (`memory_text`, shared with alarm summaries and the agent's explanations): *"RTG01 breakdown (hydraulic leak) in BA2, BA1, 83 min, held 17 trucks and 5 QCs, 839 machine-min of waiting, slowing AE5-W1, MED-W1"*;
- a 12-number **signature** in a vector index (`incident_sig`, cosine): kind, machine type, duration, hour of day, trucks, QCs, machine-minutes and vessels held. These are plain features, not a text embedding, so they need no model and run offline in the browser.

Under each trace and impact, **Like this before** runs one hybrid statement: vector search from this incident's signature, filtered through the graph to finished incidents on the same kind of machine, joined through `BLAMES` to whatever the agent concluded and advised about them. An explanation is marked verified only if every cause it blames is in the deterministic trace of what it explains (not the alarm or machine itself), explains some of that delay, is not blamed for more minutes than the trace gives it, and at least one is a trace root cause; its recommendations are not checked. Unverified advice comes back with a warning. The *Retrieval and memory* examples in the query console show the same building blocks on their own (vector, hybrid with the vessels and services hit, full-text, saved explanations).

### Graph query
A Cypher console on the in-browser graph with 28 examples, grouped by **retrieval and memory** (above), **vessel** (plan against actual, what held up its QCs and trucks, QC moves per hour), **container** (its journey leg by leg, where from and to, rolled or not), **equipment** (last-hour waits and stoppages, moves per hour, who waited for it, alarms and roots) and **terminal** (who waits on whom now, alarm root causes, what delays cost by root cause, breakdowns ranked by downstream waiting, crews per shift, blocks covered by another RTG, late vessels holding trucks, rolled boxes, RTG pressure per block, yard clashes between vessels, where overdue orders spend their time). `$eq`, `$visit` and `$box` are filled from the selection; `$now` is always the simulation time. Time columns show as week, day and clock.

![Breakdowns ranked by the waiting they caused downstream](docs/query-console.png)

### Agent
A Claude agent (Claude Agent SDK) that reads the graph with read-only Cypher (`get_schema`, `read_cypher`; writes are refused at plan time). The Node sidecar re-runs the same deterministic simulation to the app's clock and writes the same Cypher into `@relate/relate`, so the agent sees what the browser sees and nothing from the future. Suggested questions name the selection and the most delayed vessel alongside. Every query the agent runs is shown and can be opened in the console.

**Try the fix.** `try_fix` re-runs the simulation with and without a fix for a QC or RTG breakdown and returns moves, waiting and cost both ways, so a recommendation comes with a measured saving (or the finding that the fix would not help). It is a projection: it runs past the app's clock.

**Memory.** The agent has one tool that writes: `record_explanation`. When it has an answer it saves it as an `(:Explanation)` with its text and recommendations, linked by `EXPLAINS` to what was asked about and by `BLAMES {minutes}` to the root causes. Before answering about a breakdown or refuel it looks up similar incidents (vector index) and earlier explanations (full-text index), and says whether this happened before and what was advised then. Explanations are kept in a relate file, `data/agent-memory.rl`, so they survive a restart; the sidecar replays them into its graph as the clock passes them, and the browser writes the same nodes into its own graph, where **Like this before** shows the advice next to the similar incident.

**relate's own MCP server.** Set `RELATE_MCP=1` in `.env` (or the path to the `relate` binary) and install the relate CLI (`curl -sSfL https://relatedb.ai/install.sh | bash`, or `brew install relatedb/tap/relate`) no older than the `@relate/relate` library in package.json (1.5.0; `relate upgrade` brings an older one up to date: CLI 1.0.1 cannot open the Parquet parts a newer library writes for a week-sized store, and CLI 1.5.0 refuses a read-only open of a store written by library 1.2.0). The sidecar then writes its graph to a relate store on disk (`data/terminal-graph/`) and the agent reads it through `relate serve --mcp stdio --database data/terminal-graph --read-only` instead of the built-in read tools; `record_explanation` stays. The same store can be opened by any MCP client, such as Claude Desktop. This mode was tested on macOS: the agent answered the default question through relate's MCP server (19 `read_cypher` calls, one day of seed 7). Before each question the sidecar checks that the server starts and answers; if it does not (CLI not on the PATH, an older CLI without `--mcp stdio`, a store it cannot open), the agent answers with the built-in read tools on the same graph, and the Agent tab and the dev server log say why.

![The agent explaining T15's delay](docs/agent.png)

### Graph model
- `(:VesselVisit)-[:OF_SERVICE]->(:Service)-[:TRANSSHIPS_TO {boxesPerCall}]->(:Service)`, `(:VesselVisit)-[:AT_BERTH]->(:Berth)`
- `(:Equipment:QC|Truck|RTG)` with its state now; `(:Truck)-[:WORKS_FOR]->(:QC)`, `(:RTG)-[:ASSIGNED_TO]->(:YardBlock)` (its own blocks) and `-[:COVERS]->(:YardBlock)` (what it works now)
- `(:Shift {gangsOrdered, gangsPresent, driversOrdered, driversPresent})-[:CREWED]->(:RTG)`: the roster
- `(:Container)-[:ARRIVED_ON|DEPARTS_ON|ROLLED_FROM]->(:VesselVisit)`, `-[:IN_BLOCK]->(:YardBlock)`
- `(:WorkOrder)-[:MOVES]->(:Container)`, `-[:FOR_VISIT]->(:VesselVisit)`, and one `-[:LEG {seq, step, start, end}]->(:Equipment)` per finished step: QC → truck → RTG for discharge, truck → RTG → QC for load (the truck's leg starts first, when it is sent to the box's block)
- `(:Equipment)-[:WAITED_ON {start, end, reason, on, place, order}]->(:WorkOrder|...)`: what was observed about each wait of 30 s or more (`WAITING_ON` for waits still open)
- `(:Equipment)-[:WAITED_FOR {start, end, durationS, reason, inferred, rule}]->(:Equipment|:VesselVisit|:Cause)`: who it waited for, inferred from the facts (`WAITING_FOR` for right now), plus `WORKING_ON` for right now
- `(:Equipment)-[:HAD]->(:Stoppage:Breakdown|Refuel|Handover|WeatherStop|Restow|Twistlock|NoCrew)`, with `-[:ON_VISIT]->(:VesselVisit)` for restows and twistlocks, `-[:DURING]->(:Storm)` for weather stops and `-[:IN_SHIFT]->(:Shift)` for no-crew stops
- `(:Alarm {kind: vessel_at_risk|qc_starved|equipment_idle|yard_hotspot|yard_productivity|order_overdue})-[:RAISED_ON]->(...)`: what fired, and on what
- `(:Incident {summary, sig})-[:OF]->(:Stoppage)`, `-[:ON]->(:Equipment)`, `-[:AT_BLOCK]->(:YardBlock)`, `-[:DELAYED]->(:VesselVisit)`: retrieval, with the vector index `incident_sig` and the full-text index `memory_text`
- `(:Explanation {text, recommendations})-[:EXPLAINS]->(...)`, `-[:BLAMES {minutes}]->(...)`: what the agent concluded

Every type with its properties, the TIC 4.0 mapping and a diagram are in [docs/ontology.md](docs/ontology.md). The description given to the agent is in `src/graph/model-doc.ts`.

### Delay chains
Whenever a machine waits, it records what it is waiting for: a truck waits for an RTG, a QC waits for the next truck in its pool, a truck waits for a QC, a truck waits for a box that is still on another vessel. When that vessel is late, the chain ends at the vessel visit ("SAM-W2 still discharging, arrived 33.4 h late"). The app only shows what is known at the time: before a late vessel arrives you see how overdue it is so far, not its final delay. The map draws these "waits for" links as red arrows (the simulator's view). A broken, refuelling or handing-over machine at the end of a chain gets a red halo. Every task, wait, state change, breakdown, refuel and alarm is also kept in logs (`tasks`, `waits`, `states`, `equipmentEvents`, `alarms`). The relate graph is built from these logs, but only from what a terminal could observe: who a wait was for is left out and inferred in the graph (see *The graph sees facts* above).

## Code

| Path | What |
|---|---|
| `src/sim/config.ts` | every parameter, and a seeded random generator |
| `src/sim/layout.ts` | terminal geometry, road routing and movement along a path |
| `src/sim/engine.ts` | discrete-event clock and queue |
| `src/sim/model.ts` | types: equipment, blocks, containers, visits, work orders, tasks, waits, alarms (TIC 4.0 names where they exist) |
| `src/sim/terminal.ts` | the simulation |
| `src/sim/scenarios.ts` | the three traffic levels and the two terminal layouts |
| `src/sim/policy.ts`, `params.ts`, `cargo.ts`, `stacks.ts` | the new yard planning, equipment control and vessel planning rules (Rules: New), their settings, the cargo split by port and weight, and real stacks |
| `src/sim/tuning.ts`, `src/params-ui.ts` | the search for better parameter values by replay, and the Parameters tab |
| `src/sim/whatif.ts` | "Try the fix": the same run with and without a fix for one breakdown (or for a shift), and the act-or-wait verdict |
| `src/graph/commercial.ts`, `reports.ts`, `reports-ui.ts` | revenue and penalties; the shift and vessel reports |
| `src/render/map.ts` | canvas map |
| `src/main.ts` | app shell, panels and controls |
| `src/render/timeline.ts` | quay timeline, berth and yard views |
| `src/render/schedule.ts` | weekly schedule chart, service table and matrix |
| `src/graph/export.ts` | simulation → Cypher: the plan at the start, then what was observed since the last sync |
| `src/graph/infer.ts` | Cypher rules that infer who waited for whom from the wait facts |
| `src/graph/relate.worker.ts`, `client.ts` | relate (WebAssembly) in a worker, and the sync loop |
| `src/graph/paths.ts` | the delay-chain path query (cause and impact) and folding its rows into edges |
| `src/graph/trace.ts`, `impact.ts` | delay trace and impact: queries and drawing |
| `src/graph/memory.ts` | incidents (vector and full-text), the similar-incidents query, the agent's explanations |
| `src/graph/queries.ts`, `ui.ts` | example queries; the trace, console and agent tabs |
| `server/agent.ts`, `vite-plugin.ts` | agent sidecar (Claude Agent SDK, read-only relate tools) mounted on the Vite dev and preview servers |
| `test/sim.test.ts` | headless run with checks |
| `test/graph.test.ts` | graph export into relate (Node), inferred waits against the simulator's ground truth, example queries and traces |
| `scripts/score.ts` | scoring the delay trace against the simulator's answer key (`npm run score`, [docs/scoring.md](docs/scoring.md)) |
| `test/knockon.test.ts`, `test/fixes.test.ts`, `test/reports.test.ts` | cross-vessel knock-on; fixes on every traffic level and "Try the fix"; reports and the verdict |
| `test/policy.test.ts` | the new rules: cargo mix, replayed parameter changes, stacks, the search and the graph export |
| `scripts/spsa.ts` | tuning the settings of the new rules with SPSA from random starts (`npm run spsa`) |
| `test/stores.test.ts`, `scripts/build-stores.ts` | the committed relate stores: built by `npm run stores`, opened and queried by the test |

The simulation runs on the main thread: two simulated weeks take well under a second in Node.

## Next
- Text embeddings for explanations (a small in-browser model), next to the feature signatures of incidents.

## License
Apache-2.0
