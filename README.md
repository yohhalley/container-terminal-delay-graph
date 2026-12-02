# Container terminal delay graph

A transshipment hub simulator with a live terminal map, built for the [Relate by Neo4j hackathon](https://relate.devpost.com/). Vessels arrive and leave, quay cranes (QCs), terminal trucks and RTGs move boxes between ships and the yard, and every piece of equipment can break down, run out of fuel or stop for a shift handover. Delays spread from machine to machine. The goal is to trace an alarm back to the disruption that started the chain, the way contact tracing finds patient zero.

This first version is the simulator and the map. The relate graph that stores the moves and explains each alarm comes next.

![Terminal overview](docs/overview.png)

## Run it

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # headless 6-day run with invariant checks
npm run build
```

Controls: play or pause (space), speed from 1× to 1200×, seed, blocks per RTG, restart, fit. Scroll to zoom, drag to pan, and click a machine to see what it is doing and what it is waiting for. Click an alarm to freeze the clock and highlight its delay chain on the map.

![Close-up of berth 1 and the yard](docs/zoom.png)

## What is simulated

| Part | Default | Where |
|---|---|---|
| Quay | 3 berths of 380 m, 3 QCs per berth | `src/sim/config.ts` |
| Trucks | 5 per QC (45), pooled per QC | |
| Yard | 4 rows × 6 blocks parallel to the quay; each block 30 TEU bays × 6 rows × 5 tiers, 30% full of unrelated boxes at the start | |
| RTGs | one per 2 neighbouring blocks (12), 3 minutes to change block | |
| Berth plan | 14 vessels, each discharging and loading 100 to 2000 boxes; a vessel waits at anchorage if all berths are taken | `buildBerthPlan` |
| Transshipment matrix | each vessel's discharge is spread over the next 5 vessels in the plan; each vessel loads what earlier vessels brought for it, topped up from the yard | |
| Discharge | QC lifts from the vessel → sets on a truck → truck drives to a block → RTG stacks it | `qcNext`, `truckToYard`, `rtgHandle` |
| Load | truck drives to the box's block → RTG puts it on the truck → truck queues at the QC → QC puts it on the vessel | `truckNext`, `qcServe` |
| Breakdowns | random time between failures per kind (QC 60 h, truck 30 h, RTG 45 h) and a random repair time | `checkpoint` |
| Refuel | trucks drive to the fuel station below 12% fuel; RTGs get a fuel bowser | `refuel` |
| Shifts | every 6 simulated hours, each machine stops about 10 minutes for the handover | `scheduleClock` |
| Alarms | **equipment idle**: no completed task for 15 minutes while it has work. **Order over limit**: a move not finished 10 minutes after it started | `checkIdleAlarms`, `scheduleOrderAlarm` |

Breakdowns, refuels and handovers only start at a decision point, between two tasks, so a box is never dropped half-way.

### Delay chains
Whenever a machine waits, it records what it is waiting for: a truck waits for an RTG, a QC waits for the next truck in its pool, a truck waits for a QC, a truck waits for a box that is still on another vessel. The map draws these "waits for" links as red arrows, and an alarm follows them to the end. A broken, refuelling or handing-over machine at the end of a chain gets a red halo. Every task, wait, state change, breakdown, refuel and alarm is also kept in logs (`tasks`, `waits`, `states`, `equipmentEvents`, `alarms`), which is what the relate graph will be built from.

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
| `test/sim.test.ts` | headless run with checks |

The simulation runs on the main thread: six simulated days take about half a second in Node.

## Next
- Write tasks, waits and equipment events into relate (WebAssembly) as the simulation runs, and explain alarms with Cypher path queries.
- Keep the injected disruptions as an answer key and score how often the graph blames the right root cause.

## License
Apache-2.0
