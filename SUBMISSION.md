# Submission draft: Relate by Neo4j hackathon

First draft of the Devpost entry, kept in the repository so it can be reviewed like code. Deadline: **Friday 11 December 2026, 6:00 PM PST**. Items marked **TODO (owner)** can only be done by the repository owner.

## Checklist against the rules (section 4)

| Required item | Status |
|---|---|
| Project title and description of what it does and why it is useful | Drafted below |
| Link to the public GitHub repository, tagged with the topic `relate` | **TODO (owner)**: the repository is still private and has no topics. Make it public (Settings → General → Danger zone → Change visibility) and add the topic `relate` (About ⚙ → Topics). Also set the About description and website (the Pages link). |
| Setup instructions that let a judge install and run it | Done in the README (*Try it*), checked from a clean clone on Node 22: `npm install`, `npm run dev`, `npm test`, `npm run build` all pass |
| Demo: video of up to 2 minutes or a link to a working demo, plus screenshots | Script and shot list below. **TODO (owner)**: record and upload the video (YouTube unlisted or Vimeo, viewable without login). **TODO (owner)**: enable GitHub Pages (Settings → Pages → Source: GitHub Actions) so the hosted demo link in the README works |
| Statement of Product capabilities, third-party tools and AI tools used | Drafted below |
| Persistent Relate store judges can inspect, and the storage mode in the README (overview page checklist, not the rules) | Done: `stores/` holds one directory store per scenario; README *Where the data lives* states the modes (in memory in the app, directory stores committed, single file for agent memory) |

---

## Title

**Terminal Delay Graph: why is my vessel late?**

Tagline (Devpost "elevator pitch", 200 characters): *A live transshipment terminal simulator that writes every wait into an in-browser relate graph, so any alarm can be traced back to the breakdown, refuel or late vessel that started it.*

## Who it is for

**The terminal duty manager**, in the control room, when an alarm fires: a vessel is forecast to finish late, a quay crane is starved of trucks, or trucks pile up at a yard block. Their question is *why is this happening, which machine started it, and what will it hit next?* The cause is usually two or three machines away from the alarm, and equipment dashboards only show each machine's state. This app answers it in one click: the chain of waits back to its root, the vessels and boxes at risk downstream, similar past incidents and what was done about them, and a recommended next action. The value is time: the decision to send a spare RTG or resequence a load is made while it can still protect the vessel's departure. Afterwards, **the operations analyst** uses the same graph to rank which incidents cost the most and to back up a delay claim with a shipping line.

## What it does

A container terminal is a chain of machines handing boxes to each other: a quay crane lifts a box off the ship onto a truck, the truck drives it to a yard block, a yard crane (RTG) stacks it, and the reverse for loading. When one machine stops, the delay spreads. Trucks queue behind a broken RTG, the quay crane they serve runs out of trucks, the vessel finishes late, and the feeder waiting for its boxes misses its cut-off. By the time an alarm fires on the quay, the machine that caused it is three hops away and the shift manager is looking at the wrong thing.

Terminal Delay Graph simulates a transshipment hub (two quays with 4 berths, 14 quay cranes, 70 trucks, 24 RTGs, 46 yard blocks, 19 weekly liner services with a transshipment matrix, breakdowns, refuels, shift handovers and late vessels) on a live map. What a terminal operating system would observe (every task, every wait with where it happened and which job it was for, every stoppage and every alarm) is written as it happens into **relate**, running as WebAssembly in a worker inside the browser. The graph is never told who was to blame: Cypher rules infer who waited for whom from those facts, and the simulator's own record is kept apart as the answer key.

From there:
- **Alarms that matter**: *vessel at risk* (the forecast finish passes the planned stay), *QC starved*, *QC idle* and *yard hotspot*, about 15 a shift, with slow orders listed apart.
- **Delay trace**: click any alarm, or pick a machine and a time window. One Cypher path query on relate follows `WAITED_FOR` and `WAITING_FOR` edges, keeping only chains where each wait overlaps the one before it, until it reaches a root: a breakdown, a refuel, a shift handover, a late vessel, or a machine that was simply overloaded. Each root is scored by the minutes of the original delay it explains, and the chain is drawn on the map.
- **Impact**: the same path query read forwards. From a broken RTG, which trucks, quay cranes and vessels did it hold up, and for how long?
- **Like this before**: every breakdown and refuel is an `Incident` with a vector signature and a full-text summary. Under each trace, one hybrid query (vector search plus graph filters) lists the most similar past incidents and what the agent advised about them.
- **Graph query**: a Cypher console on the live graph with 23 examples per vessel, container, machine and terminal, plus retrieval and memory. Every query the trace runs can be opened here.
- **Agent**: a Claude agent reads the graph with read-only Cypher (or through relate's own MCP server), explains the situation in plain language, checks whether the same thing happened before, and ends with recommendations such as which RTG to cover or which loads to resequence. It saves each conclusion back into the graph as an `Explanation` linked to what it blames, so the next answer and the next trace can find it. It sees the graph as of the app's clock and nothing from the future.

## Why it is useful

Terminals already log equipment states (TIC 4.0 names them: working, idle, fault). What they lack is the *why*: dashboards show that a crane is idle, not that it is idle because its trucks are queued behind an RTG that broke down twelve minutes ago at the other end of the yard. That question is a graph question, a walk over "waited for" edges bounded in time, and it is the question a shift manager has to answer several times a shift and a terminal has to answer again when a shipping line disputes a delay.

The project shows that:
- the causal structure of terminal delays fits naturally in a property graph (machines, work orders, containers, vessel visits, stoppages, and timed `WAITED_FOR` edges between them);
- an embedded graph that lives next to the operational app, with no server, is enough to answer "why" and "what will this affect" interactively, in tens of milliseconds;
- the same graph gives an LLM agent grounded, checkable answers: every claim it makes comes from a query the user can open and rerun.

The model is TIC 4.0 flavoured (equipment, carrier visits, job orders, tasks) so it maps onto data real terminals already collect.

## How we built it

- **Simulator** (TypeScript, in the browser): a discrete-event engine with a terminal layout generated from a few parameters, road routing for trucks, a weekly berth plan with random late arrivals, cut-offs and rolled cargo, and seeded randomness so a run can be replayed exactly.
- **Inference**: Cypher rules (`src/graph/infer.ts`) turn the wait facts into causal `WAITED_FOR` edges, e.g. a QC that waited while on order WD123 waited for the truck that did WD123's truck leg, and a truck with nothing to load waited for the inbound vessel bringing most of the missing boxes (two hops through `DEPARTS_ON` and `ARRIVED_ON`). Checked against the simulator's ground truth in the tests: every inferred truck wait agrees.
- **Graph sync**: every 1.5 s the app turns what changed in the simulation into parameterised Cypher and writes it into relate-wasm in a module worker. A three-day run is about 50k nodes and 140k relationships; a sync takes 60 to 80 ms.
- **Trace and impact**: one Cypher statement per trace: a quantified path pattern over the wait edges, with `allReduce()` carrying the overlapping time window along the path so relate prunes as it expands (a six-hour trace of a busy crane takes under 40 ms). A second statement finds the stoppages along the chains.
- **Retrieval**: an `Incident` per breakdown and refuel, computed by a Cypher statement from the graph itself, with a feature vector in a vector index and a summary in a full-text index; a hybrid statement combines vector search, graph filters and the agent's saved advice.
- **Agent sidecar**: the Claude Agent SDK, mounted on the Vite dev server. It replays the same deterministic simulation to the app's clock and writes the same Cypher into relate on Node (`@relate/relate`). The agent reads with read-only Cypher (writes are refused at plan time) or through `relate serve --mcp`, and writes only its own `Explanation` nodes, which are kept in a relate file so they survive restarts.

## Statement of Product capabilities, third-party tools and AI tools

**relate (the Product)**
- `@relate/relate-wasm` 1.5.0: the embedded graph engine in the browser, in a Web Worker, holding the whole terminal graph in memory and synced incrementally from the simulation.
- `@relate/relate` 1.5.0: the same engine on Node.js for the agent sidecar and the tests, so the browser and the agent query identical graphs; also a single-file store (`data/agent-memory.rl`) for the agent's memory, a directory store for the MCP mode, and three committed directory stores (`stores/grounded`, `stores/overlap`, `stores/heavy`: the graph after three days of each scenario) that judges can open read-only.
- **Graph**: parameterised Cypher for the sync; quantified path patterns with inline predicates and `allReduce()` for the delay trace and impact; `EXISTS` subqueries, `OPTIONAL MATCH`, aggregation, `EXPLAIN`/`PROFILE` for the 23 example queries. Observed wait facts (`WAITED_ON` / `WAITING_ON` to the work order or place) and causal `WAITED_FOR` / `WAITING_FOR` edges inferred from them by Cypher rules, including a two-hop rule through the boxes to the inbound vessel; `LEG` edges for each step of a work order.
- **Retrieval**: `CREATE VECTOR INDEX` (cosine, 12 dimensions) over incident signatures and `CREATE FULLTEXT INDEX` over incidents, alarms and explanations, queried with the `SEARCH` clause, alone and combined with graph patterns in one statement (hybrid retrieval).
- **Agent**: the agent reads the graph schema and runs read-only Cypher, checked by relate's plan-time query type; it writes `Explanation` nodes (`EXPLAINS`, `BLAMES`) as its memory. Optionally it connects to relate's own MCP server (`relate serve --mcp stdio --read-only`) on the sidecar's store.

**Third-party tools**: TypeScript, Vite, Node.js, Zod, Canvas 2D; Google Fonts (Righteous, Josefin Sans); GitHub Actions and GitHub Pages for the hosted demo. Terminal vocabulary follows TIC 4.0 public concept definitions. No third-party data: all vessels, services and containers are simulated.

**AI tools**: the in-app agent uses the **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`) with Anthropic's Claude models, using the user's own API key. The code was written with **Claude Code** (Anthropic) as a pair programmer; commits it co-authored are marked in the git history.

## Setup instructions (for the Devpost field)

Hosted demo, no install: https://neo4j-hackaton.github.io/container-terminal-delay-graph/ (everything except the Agent tab).

Local, with Node.js 22.6+:

```bash
git clone https://github.com/neo4j-hackaton/container-terminal-delay-graph
cd container-terminal-delay-graph
npm install
npm run dev   # http://localhost:5173
```

For the Agent tab: `cp .env.example .env`, set `ANTHROPIC_API_KEY`, restart `npm run dev`. `npm test` runs a headless two-week simulation, writes it into relate on Node and runs the example queries and traces. Full details and a three-minute tour are in the README.

## Challenges

- Making delay causal, not just correlated: the simulator records *what* each machine is waiting for at the moment it starts waiting, including waits that are still open, so a chain like "QC05 waits for T21, which waits for RTG01, which is broken" is exact rather than inferred from timestamps.
- Keeping the browser responsive while writing tens of thousands of nodes: relate runs in a worker and the sync only sends what changed.
- Giving the agent the same view as the user without shipping the browser's graph to a server: the sidecar replays the seeded simulation to the same clock.
- Path queries that stay fast: a crane makes hundreds of short waits a shift, so an unconstrained path pattern explodes. Moving the time-overlap test into `allReduce()` inside the pattern lets relate prune while it expands, from out-of-memory to under 40 ms.
- Being honest about the numbers: an external review asked for one guess against one guess and a baseline that follows dependencies in plain code. A follow-up review then found our scorer ranked causes differently from the app; scored in the app's order, the graph's top cause is right 85% of the time against the baseline's 79% (same on unseen holdout seeds). The graph wins most on long, time-dependent chains (60% against 26% three or more machines away); the plain rule still wins where the cause is one assignment away. We report both ([scoring](docs/scoring.md)).
- Alarms people would act on: a fixed 10-minute order limit flagged half of all moves. Alarming on the vessel's forecast and on crane productivity, with a relative limit for slow orders, brought it to about 15 a shift.

## What's next

- Keep time-bounded "was blocked by" observations, so a trace after the shift is as good as a live one on long chains (18% against 45% today).
- Robustness: feed the graph noisy events (missing, late, wrong assignments, clock skew) and have a terminal incident reviewed by someone from a terminal. The scoring so far is against a world we built.
- A fixed external failure schedule, so what-if runs share breakdown times exactly, not only their draws.
- Text embeddings for the agent's explanations, next to the feature signatures of incidents.
- Feed real equipment telemetry (TIC 4.0 events) instead of the simulator.

---

## Demo video script (target 1:50, hard limit 2:00)

Record at 1920×1080, browser full screen, Seed 7, 2 blocks per RTG. Pre-run to about Day 2 before recording so the yard is busy. Voice-over is written to be read at a normal pace; trim if it runs long. No music, or only music you have rights to (the rules require permission for third-party material).

| Time | Screen | Voice-over |
|---|---|---|
| 0:00–0:12 | Map running at 300×, trucks moving, a few red alarms appearing in the right panel | "A container terminal is a chain of machines handing boxes to each other. When one stops, the delay spreads, and the alarm fires somewhere else." |
| 0:12–0:27 | Zoom on a queue of trucks at an RTG; turn on Waiting links so red arrows show | "This is a live simulation of a transshipment hub: nine quay cranes, forty-five trucks, twelve yard cranes, twelve weekly services. Every wait, and what it waited for, is written into relate, running right here in the browser." |
| 0:27–0:50 | Alarm panel on **Vessels**; click **Trace** on a *vessel at risk* alarm. Clock freezes, chain lights up on the map, Delay trace tab shows root causes with minutes | "This vessel is now forecast to overrun its berth window. One click traces it through the graph: its slowest crane waited for trucks, the trucks waited for an RTG, and that RTG broke down fifty minutes ago. It's one Cypher path query that keeps only waits that overlap in time." |
| 0:50–1:05 | Scroll to **Like this before**; then click the breakdown to open **Impact** | "Vector search over past incidents finds the same kind of breakdown last week, and what we advised then. Turn it around, and the impact view shows everyone this breakdown is holding up right now." |
| 1:05–1:15 | Open *Cypher run on relate*, open the path query in **Graph query** and run it | "Every step is plain Cypher on relate, and you can open and rerun it." |
| 1:15–1:45 | **Agent** tab: ask a suggested question about the vessel. Show queries streaming, the recommendations, and "Saved to the graph as EX…" | "For the shift manager, an agent reads the same graph, checks whether this happened before, explains the delay with numbers, and recommends what to do now: cover the broken RTG, load from other blocks. Its answer is saved back into the graph, so the next trace can find it." |
| 1:45–1:55 | Back to the map, wide shot, title card with repo URL | "Terminal Delay Graph. Why is my vessel late, answered by a graph, built on relate." |

## Screenshots to upload

Existing ones in `docs/` (Devpost takes up to 3:2 JPG/PNG/GIF, 5 MB each):

1. `docs/overview.png` – the terminal map with alarms (cover image)
2. `docs/trace-truck.png` – tracing T15 to RTG10's 53-minute breakdown
3. `docs/trace-alarm.png` – tracing an order alarm along its recorded chain
4. Impact view from a broken RTG with **Like this before** under it (to capture; a draft is in the project files as `screens/impact-rtg03.png`)
5. A *vessel at risk* alarm traced to its root cause (to capture)
6. `docs/query-console.png` – breakdowns ranked by downstream waiting
7. `docs/agent.png` – the agent explaining a delay, with its queries
8. `docs/timeline-berth.png` – quay timeline, planned against actual
9. `docs/schedule.png` and `docs/matrix.png` – weekly services and transshipment matrix
