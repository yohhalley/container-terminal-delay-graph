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

---

## Title

**Terminal Delay Graph: patient zero for container terminal delays**

Tagline (Devpost "elevator pitch", 200 characters): *A live transshipment terminal simulator that writes every wait into an in-browser relate graph, so any alarm can be traced back to the breakdown, refuel or late vessel that started it.*

## What it does

A container terminal is a chain of machines handing boxes to each other: a quay crane lifts a box off the ship onto a truck, the truck drives it to a yard block, a yard crane (RTG) stacks it, and the reverse for loading. When one machine stops, the delay spreads. Trucks queue behind a broken RTG, the quay crane they serve runs out of trucks, the vessel finishes late, and the feeder waiting for its boxes misses its cut-off. By the time an alarm fires on the quay, the machine that caused it is three hops away and the shift manager is looking at the wrong thing.

Terminal Delay Graph simulates a transshipment hub (3 berths, 9 quay cranes, 45 trucks, 12 RTGs, 24 yard blocks, 12 weekly liner services with a transshipment matrix, breakdowns, refuels, shift handovers and late vessels) on a live map. Every task, every wait and *what it waited for*, every stoppage and every alarm is written as it happens into **relate**, running as WebAssembly in a worker inside the browser.

From there:
- **Delay trace**: click any alarm, or pick a machine and a time window. The trace follows `WAITED_FOR` edges in the graph, minute window by minute window, until it reaches a root: a breakdown, a refuel, a shift handover, a late vessel, or a machine that was simply overloaded. Each root is scored by the minutes of the original delay it explains, and the chain is drawn on the map.
- **Impact**: the same walk forwards. From a broken RTG, which trucks, quay cranes and vessels did it hold up, and for how long?
- **Graph query**: a Cypher console on the live graph with 17 examples per vessel, container, machine and terminal (a box's journey leg by leg, breakdowns ranked by the waiting they caused, alarm root causes, rolled cargo). Every query the trace runs can be opened here.
- **Agent**: a Claude agent that can only read the graph (schema plus read-only Cypher) explains the situation in plain language, justifies a vessel's delay with numbers, and ends with recommendations such as which RTG to cover or which loads to resequence. It sees the graph as of the app's clock and nothing from the future.

## Why it is useful

Terminals already log equipment states (TIC 4.0 names them: working, idle, fault). What they lack is the *why*: dashboards show that a crane is idle, not that it is idle because its trucks are queued behind an RTG that broke down twelve minutes ago at the other end of the yard. That question is a graph question, a walk over "waited for" edges bounded in time, and it is the question a shift manager has to answer several times a shift and a terminal has to answer again when a shipping line disputes a delay.

The project shows that:
- the causal structure of terminal delays fits naturally in a property graph (machines, work orders, containers, vessel visits, stoppages, and timed `WAITED_FOR` edges between them);
- an embedded graph that lives next to the operational app, with no server, is enough to answer "why" and "what will this affect" interactively, in tens of milliseconds;
- the same graph gives an LLM agent grounded, checkable answers: every claim it makes comes from a query the user can open and rerun.

The model is TIC 4.0 flavoured (equipment, carrier visits, job orders, tasks) so it maps onto data real terminals already collect.

## How we built it

- **Simulator** (TypeScript, in the browser): a discrete-event engine with a terminal layout generated from a few parameters, road routing for trucks, a weekly berth plan with random late arrivals, cut-offs and rolled cargo, and seeded randomness so a run can be replayed exactly.
- **Graph sync**: every 1.5 s the app turns what changed in the simulation into parameterised Cypher and writes it into relate-wasm in a module worker. A three-day run is about 50k nodes and 140k relationships; a sync takes 60 to 80 ms.
- **Trace and impact**: Cypher on relate, one hop per query with time-window filters, merged into a weighted tree in the app.
- **Agent sidecar**: the Claude Agent SDK, mounted on the Vite dev server. It replays the same deterministic simulation to the app's clock and writes the same Cypher into relate on Node (`@relate/relate`), then exposes two read-only tools to the agent. Writes are refused at plan time.

## Statement of Product capabilities, third-party tools and AI tools

**relate (the Product)**
- `@relate/relate-wasm` 1.2.0: the embedded graph engine in the browser, in a Web Worker, holding the whole terminal graph in memory and synced incrementally from the simulation.
- `@relate/relate` 1.2.0: the same engine on Node.js for the agent sidecar and the test suite, so the browser and the agent query identical graphs.
- Cypher: parameterised `MERGE`/`CREATE`/`SET` for the sync; `MATCH`, `OPTIONAL MATCH`, aggregation, `collect`, `EXPLAIN` and `PROFILE` for the trace, the impact view, 17 example queries and the agent's tools.
- Graph model: timed `WAITED_FOR` / `WAITING_FOR` edges between equipment, vessel visits and causes; `LEG` edges for each step of a work order; `CHAIN` and `ROOT` edges recorded on alarms.
- Agent use: the agent reads the graph schema and runs read-only Cypher against relate through two tools (`get_schema`, `read_cypher`); every query it runs is shown and can be reopened in the console.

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

## What's next

- Score the trace against the simulator's own disruption log (the answer key) and report how often the graph blames the right root cause.
- Feed real equipment telemetry (TIC 4.0 events) instead of the simulator.

---

## Demo video script (target 1:50, hard limit 2:00)

Record at 1920×1080, browser full screen, Seed 7, 2 blocks per RTG. Pre-run to about Day 2 before recording so the yard is busy. Voice-over is written to be read at a normal pace; trim if it runs long. No music, or only music you have rights to (the rules require permission for third-party material).

| Time | Screen | Voice-over |
|---|---|---|
| 0:00–0:12 | Map running at 300×, trucks moving, a few red alarms appearing in the right panel | "A container terminal is a chain of machines handing boxes to each other. When one stops, the delay spreads, and the alarm fires somewhere else." |
| 0:12–0:27 | Zoom on a queue of trucks at an RTG; turn on Waiting links so red arrows show | "This is a live simulation of a transshipment hub: nine quay cranes, forty-five trucks, twelve yard cranes, twelve weekly services. Every wait, and what it waited for, is written into relate, running right here in the browser." |
| 0:27–0:52 | Click **Trace** on an order or idle alarm on a QC. Clock freezes, chain lights up on the map, Delay trace tab shows root causes with minutes | "Here a quay crane has stopped. One click traces it through the graph: the crane waited for trucks, the trucks waited for RTG-ten, and RTG-ten broke down fifty-three minutes ago. That breakdown explains most of the delay." |
| 0:52–1:07 | Press **Impact** on the broken RTG; tree fans out to trucks, QCs, vessels | "Turn it around and ask what that one breakdown is holding up: these trucks, two quay cranes, and two vessels now at risk of leaving late." |
| 1:07–1:22 | Open *Cypher run on relate*, open one in **Graph query**, run *Breakdowns ranked by the waiting they caused* | "Every step is plain Cypher on relate, and you can open and rerun it. Here are all breakdowns this week, ranked by the waiting they caused downstream." |
| 1:22–1:45 | **Agent** tab: ask "Explain and justify the delay of vessel visit …". Show the answer streaming and the query list | "And for the shift manager, an agent that can only read the graph explains the delay in plain language, backs every number with a query, and recommends what to do now: cover the broken RTG, move these loads to another block." |
| 1:45–1:55 | Back to the map, wide shot, title card with repo URL | "Terminal Delay Graph. Patient zero for container terminal delays, built on relate." |

## Screenshots to upload

Existing ones in `docs/` (Devpost takes up to 3:2 JPG/PNG/GIF, 5 MB each):

1. `docs/overview.png` – the terminal map with alarms (cover image)
2. `docs/trace-truck.png` – tracing T15 to RTG10's 53-minute breakdown
3. `docs/trace-alarm.png` – tracing an order alarm along its recorded chain
4. Impact view from a broken RTG (to capture; a draft is in the project files as `screens/impact-rtg03.png`)
5. `docs/query-console.png` – breakdowns ranked by downstream waiting
6. `docs/agent.png` – the agent explaining a delay, with its queries
7. `docs/timeline-berth.png` – quay timeline, planned against actual
8. `docs/schedule.png` and `docs/matrix.png` – weekly services and transshipment matrix
