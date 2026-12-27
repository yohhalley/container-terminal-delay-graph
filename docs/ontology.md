# Ontology: the terminal delay graph

This is the graph the simulator writes into relate, and the graph a judge finds in `stores/`. Everything here is taken from the code on `main`: the writes are in `src/graph/export.ts`, the inference rules in `src/graph/infer.ts`, retrieval and agent memory in `src/graph/memory.ts`, and the short description the agent reads in `src/graph/model-doc.ts`.

How the graph is filled, step by step, is in [pipeline.md](pipeline.md). How the simulation behind it works is in [simulation.md](simulation.md).

## The idea in one picture

The graph has four layers, and the line between the second and third is the point of the project:

1. **Plan and assets.** Services, vessel visits, berths, yard blocks, the fleet, and every box with its inbound and outbound vessel. Written once at the start.
2. **Observed facts.** What a terminal operating system (TOS) would log as it happens: finished legs of each work order, stoppages, alarms, and **wait facts** (`WAITED_ON`): which machine waited, from when to when, its status text, what *kind* of thing it waited for, where it stood and which work order it was on. A fact never says who was to blame.
3. **Inferred causality.** `WAITED_FOR` and `WAITING_FOR` edges, "this machine waited for that one", derived from the facts by Cypher rules. Every one carries `inferred: true` and the `rule` that made it. Delay chains, impact and incidents are all read from this layer.
4. **Memory.** `Incident` nodes (one per breakdown or refuel, with a vector signature and a full-text summary) and `Explanation` nodes (what the agent concluded and advised).

The simulator's own record of who blocked whom (`WaitRecord.blocker`, and the chain stored with each alarm) is never written to the graph. It is kept as an answer key, so the inferred layer can be checked against it (`test/graph.test.ts`).

## Diagram

```mermaid
flowchart LR
  subgraph plan [Plan and assets]
    Service -- "TRANSSHIPS_TO {boxesPerCall}" --> Service
    VesselVisit -- OF_SERVICE --> Service
    VesselVisit -- AT_BERTH --> Berth
    QC -- AT_BERTH --> Berth
    Truck -- WORKS_FOR --> QC
    RTG -- ASSIGNED_TO --> YardBlock
    RTG -- COVERS --> YardBlock
    Shift -- CREWED --> RTG
    Stoppage -- IN_SHIFT --> Shift
    Container -- ARRIVED_ON --> VesselVisit
    Container -- DEPARTS_ON --> VesselVisit
    Container -- "ROLLED_FROM {at}" --> VesselVisit
    Container -- IN_BLOCK --> YardBlock
  end
  subgraph work [Work and observed facts]
    WorkOrder -- MOVES --> Container
    WorkOrder -- FOR_VISIT --> VesselVisit
    WorkOrder -- PLANNED_ON --> QC
    WorkOrder -- AT_BLOCK --> YardBlock
    WorkOrder -- "LEG {seq, step, start, end}" --> Equipment
    Equipment -- "WAITED_ON / WAITING_ON {on, place, order, presence}" --> WorkOrder
    Equipment -- HAD --> Stoppage
    Equipment -- WORKING_ON --> WorkOrder
    Alarm -- RAISED_ON --> Equipment
  end
  subgraph inferred [Inferred by Cypher rules]
    Equipment -- "WAITED_FOR / WAITING_FOR {rule, inferred: true}" --> Equipment
    Equipment -. "rule: inbound cargo" .-> VesselVisit
    Equipment -. "rule: yard full" .-> Cause
  end
  subgraph memory [Retrieval and agent memory]
    Incident -- OF --> Stoppage
    Incident -- ON --> Equipment
    Incident -- DELAYED --> VesselVisit
    Explanation -- EXPLAINS --> Alarm
    Explanation -- "BLAMES {minutes}" --> Stoppage
  end
```

`Equipment` always carries a second label, `QC`, `Truck` or `RTG`; the diagram shows the sub-label where a relationship only applies to one kind. `Stoppage` likewise carries `Breakdown`, `Refuel`, `Handover`, `WeatherStop`, `Restow`, `Twistlock` or `NoCrew`.

## Mapping to TIC 4.0

[TIC 4.0](https://tic40.atlassian.net/wiki/spaces/TIC40Definitions/pages/642842701/Definitions) is the terminal industry's effort to agree on common names for terminal concepts. The simulator's types (`src/sim/model.ts`) follow its names where one exists. The graph uses shorter, more familiar labels; this is how they line up:

| Graph label | TIC 4.0 concept | Notes |
|---|---|---|
| `VesselVisit` | Carrier visit | One call of a vessel at the terminal, planned in the berth plan. |
| `Service` | (liner service) | A weekly rotation; carrier visits are its calls. |
| `Equipment:QC` | CHE, ship-to-shore crane (STS) | Quay crane on the berth's rails. |
| `Equipment:Truck` | CHE, terminal truck / tractor | Internal truck, pooled per QC. |
| `Equipment:RTG` | CHE, rubber-tyred gantry crane | Yard crane, serving one or more blocks. |
| `Container` | Cargo (container) | Arrives on one visit, leaves on another. |
| `YardBlock` | Yard block | Bays × rows × tiers of stacking positions. |
| `WorkOrder` | Job order | Moving one container between vessel and yard. |
| `LEG` relationship | Task | One step of a job order done by one CHE (`step` names it). |
| `Equipment.state` | Working, idle | `working` and `idle` are TIC 4.0 states. `driving` and `waiting` refine them. |
| `Stoppage:Breakdown` | Fault | Our extension: a stoppage node with a start, end and cause. |
| `Stoppage:Refuel` | Energy | Our extension. |
| `Stoppage:Handover` | (shift change) | Our extension; shifts are 6 simulated hours. |
| `Stoppage:WeatherStop`, `Storm` | (none) | Our extension: a QC stopped for wind over its limit, during a storm. |
| `Stoppage:Restow`, `Stoppage:Twistlock` | (none) | Our extension: QC delays caused by the vessel's stowage plan (boxes stowed on top, jammed twistlocks). |
| `Stoppage:NoCrew`, `Shift`, `COVERS` | (none) | Our extension: the crew roster per shift, machines standing for lack of a gang or driver, and which RTG works each block meanwhile. |
| `Equipment.state = 'stopped'` | (none) | Our extension: stopped by the weather, a jammed twistlock, a restow or the lack of a crew, not by a fault of its own. |
| `Alarm`, `WAITED_ON`, `WAITED_FOR`, `Incident`, `Explanation`, `Cause` | (none) | Specific to delay analysis. |

The TIC 4.0 rows are our reading of their definitions, not a certified mapping.

## Nodes

Times are simulation seconds from Monday 00:00 of week 1. Properties marked *(now)* are a snapshot overwritten at every sync.

| Label | Key properties | Written | Example id |
|---|---|---|---|
| `Service` | `id`, `name`, `windowStart` (seconds into the week), `windowOpens` ("Tue 08:00"), `windowH` | at start | `AE1` |
| `VesselVisit` | `id`, `vessel`, `week`, `scheduledArrival`, `scheduledDeparture`, `plannedArrival` (text), `cutoff` (planned departure + 2 h), `plannedDischarge`, `plannedLoad`; *(now)* `state` (planned, anchorage, approaching, berthed, departing, gone), `arrivedAt`, `berthedAt`, `departedAt`, `delayH` (only once arrived), `overdueH` (before arrival: hours late so far), `anchorageReason`, `dischargeDone`, `loadDone`, `rolled`, `berth` | at start, then each sync | `AE1-W2` |
| `Berth` | `id`, `index`, `quay`, `qcs` | at start | `B1` (quay is the quay's name: the main quay or the short quay turned on a diagonal) |
| `YardBlock` | `id`, `row`, `bays`, `capacity` (boxes) | at start | `BA1` |
| `Equipment` + `QC` / `Truck` / `RTG` | `id`, `kind`; *(now)* `state` (idle, driving, working, waiting, broken, refuel, handover, stopped), `reason` (status text), `since`, `fuel` (0 to 1, not for QCs), `movesPerHour` (last 15 min), `order`, `box`, `block`, `idleAlarm`, `lastCompletion` | at start, then each sync | `QC05`, `T21`, `RTG01` |
| `Container` | `id`, `origin` (visit id, `…-W0` for boxes already in the yard at the start), `destination`; *(now)* `loc` (vessel, qc, truck, yard, loaded), `bay` | at start, then when it moves | `TCLU0001234` |
| `WorkOrder` | `id` (`WD…` discharge, `WL…` load), `kind`, `created`, `started`, `completed`, `durationS`, `overdue`, `alarmed`, `rolled`, `rolledAt` | when the vessel berths, updated as it runs | `WD4012` |
| `Stoppage` + `Breakdown` / `Refuel` / `Handover` / `WeatherStop` / `Restow` / `Twistlock` / `NoCrew` | `id` (`BD…`, `RF…`, `HO…`, `WX…`, `RS…`, `TL…`, `NC…`), `kind` (`breakdown`, `refuel`, `handover`, `weather`, `restow`, `twistlock`, `nocrew`), `cause` (e.g. "hydraulic leak", "low fuel", "shift change", "high wind 64 km/h", "2 boxes stowed on top", "twistlock jammed", "no gang ordered", "gang did not turn up", "driver did not turn up"), `start`, `end`, `durationS`, `shift`, `box` (restow and twistlock), `ongoing` | when it starts, closed when it ends | `BD13980` |
| `Storm` | `id` (`ST…`), `start`, `end`, `windKph`, `ongoing` | when the wind goes over the QC limit, closed when it drops | `ST1` |
| `Shift` | `id` (`SH…`), `n`, `start`, `end`, `time`, `gangsOrdered`, `gangsPresent`, `driversOrdered`, `driversPresent` | at the shift's start | `SH5` |
| `Alarm` | `id`, `kind` (vessel_at_risk, qc_starved, equipment_idle, yard_hotspot, yard_productivity, order_overdue), `at`, `time`, `shift`, `target`, `summary`, `block` | when it fires | `AL28255` |
| `Cause` | `id` | at start (`yard full`), or merged for a wait with no other place to hang | `yard full` |
| `Incident` | `id` (= the stoppage id), `kind`, `cause`, `machine`, `machineKind`, `start`, `end`, `ongoing`, `durationMin`, `trucksHeld`, `qcsHeld`, `minutesHeld`, `vessels`, `blocks`, `summary`, `sig` (12-number vector) | each sync while the stoppage lasts, once more when it ends | `BD13610` |
| `Explanation` | `id`, `at`, `time`, `run`, `about`, `question`, `text`, `recommendations`, `summary` | by the agent's `record_explanation` tool | `EX0001` |
| `Parameter` (new rules only) | `id`, `name`, `group`, `rule`, `unit`, `startValue`, `value` | at start; `value` at each change | `targetTrucks` |
| `ParameterChange` (new rules only) | `id`, `at`, `time`, `shift`, `oldValue`, `newValue`, `by`, `why`, `expectedGain`; `-[:CHANGED]->(:Parameter)` | when made | `PC1` |
| `Clock` | `id: 'sim'`, `t`, `shift`, `time`, `seed`, `blocksPerRtg` | at start, then each sync | `sim` |

## Relationships

### Plan and assets

| Type | From → To | Properties | Meaning |
|---|---|---|---|
| `TRANSSHIPS_TO` | Service → Service | `boxesPerCall` | One cell of the planned transshipment matrix. |
| `OF_SERVICE` | VesselVisit → Service | | The call belongs to this service. |
| `AT_BERTH` | VesselVisit → Berth, QC → Berth | | Where the visit lies once it is alongside; the QC's fixed berth. |
| `WORKS_FOR` | Truck → QC | | Each QC has its own pool of trucks. |
| `ASSIGNED_TO` | RTG → YardBlock | | The RTG's own blocks, from the plan. |
| `ARRIVED_ON` | Container → VesselVisit | | The inbound visit (missing for boxes already in the yard at the start). |
| `DEPARTS_ON` | Container → VesselVisit | | The outbound visit; moved to the next call when the box rolls. |
| `ROLLED_FROM` | Container → VesselVisit | `at` | The visit that left without it. |
| `IN_BLOCK` | Container → YardBlock | | Where the box is stacked now. |

### Work and observed facts

| Type | From → To | Properties | Meaning |
|---|---|---|---|
| `MOVES` | WorkOrder → Container | | The box this order moves. |
| `FOR_VISIT` | WorkOrder → VesselVisit | | The visit it discharges from or loads onto. |
| `PLANNED_ON` | WorkOrder → QC | | The QC whose section of the vessel holds the box. |
| `AT_BLOCK` | WorkOrder → YardBlock | | The yard block of its RTG leg. |
| `LEG` | WorkOrder → Equipment | `seq`, `step`, `start`, `end`, `durationS`, `block` | One finished task. Discharge: `qc_discharge` → `truck_to_yard` → `rtg_stack`. Load: `truck_to_quay` (starts first, when the truck is sent to the box's block) → `rtg_pick` → `qc_load`. |
| `WAITED_ON` | Equipment → WorkOrder, VesselVisit, QC or Cause | `start`, `end`, `durationS`, `reason`, `on` (QC, Truck, RTG, Vessel, Yard), `place`, `order`, `presence`, `shift`, `block`, `inferred` | **A fact**: a finished wait of 30 s or more. `on` is the kind of thing waited for; `place` is the QC the machine queued at or the yard block it stood at; `presence`, for a truck waiting on an RTG or a QC, is `queue` (that crane was there and working: serving another truck) or `absent` (in another block, or stopped). The inferred `WAITED_FOR` / `WAITING_FOR` copy it. Attached to the work order when there is one, else to the outbound vessel (waiting for cargo), else to the QC, else to a `Cause`. `inferred` is set once a rule has used it. |
| `WAITING_ON` | Equipment → WorkOrder, VesselVisit or Equipment | `since`, `reason`, `on`, `place`, `order`, `presence` | **A fact** about a wait still open. Deleted and rewritten at every sync. |
| `WORKING_ON` | Equipment → WorkOrder | | Busy with this order right now. Rewritten at every sync. |
| `HAD` | Equipment → Stoppage | | A stoppage of that machine: breakdown, refuel, handover, weather stop, restow, jammed twistlock or no crew. |
| `IN_SHIFT` | Stoppage:NoCrew → Shift | | The shift the machine had no crew in. |
| `CREWED` | Shift → RTG | | The RTG had a gang in that shift. |
| `COVERS` | RTG → YardBlock | | *(now)* The RTG working that block: its own, or the nearest RTG with a gang while its own has none. Replaced at each sync. |
| `ON_VISIT` | Stoppage → VesselVisit | | A restow or jammed twistlock: the vessel visit whose stowage plan caused it. |
| `DURING` | Stoppage → Storm | | A weather stop: the storm it happened in. |
| `RAISED_ON` | Alarm → Equipment, VesselVisit, WorkOrder or Shift | | What the alarm fired on: a vessel for `vessel_at_risk`, a QC for `qc_starved` and `equipment_idle`, an RTG for `yard_hotspot`, a work order for `order_overdue`, a shift for `yard_productivity`. |

### Inferred causality

| Type | From → To | Properties | Meaning |
|---|---|---|---|
| `WAITED_FOR` | Equipment → Equipment, VesselVisit or Cause | `start`, `end`, `durationS`, `reason`, `shift`, `block`, `inferred: true`, `rule`, (`boxes` for inbound cargo) | Who a finished wait was for. |
| `WAITING_FOR` | Equipment → Equipment, VesselVisit or Cause | `since`, `reason`, `inferred: true`, `rule` | Who an open wait is for right now. Rewritten at every sync. |

The rules, all in `src/graph/infer.ts`:

| `rule` | Applies to | From the facts | Edge |
|---|---|---|---|
| `same work order` | finished waits | a QC waited (`on: 'Truck'`) while on order WD123, and WD123's truck `LEG` went to T21; or a truck waited (`on: 'RTG'`) on WL456 and its RTG `LEG` went to RTG01 | QC → T21, truck → RTG01 |
| `queued at the QC` | finished and open | a truck waited with `on: 'QC'`, `place: 'QC05'` | truck → QC05 |
| `RTG of the block` | open | a truck stands at block BA1 (`on: 'RTG'`, `place: 'BA1'`); RTG01 `COVERS` BA1 now (its own block, or covering for an RTG without a gang) | truck → RTG01 |
| `pool truck down` | finished waits | QC05 waited for a truck; T24 `WORKS_FOR` QC05 and `HAD` a stoppage from before the wait began to after it ended (or still ongoing) | QC05 → T24, beside the `same work order` edge to the truck that came |
| `its trucks held up` / `its trucks on their way` | open | QC05 waits for a truck; the trucks that `WORKS_FOR` it and are not idle or queued at it: the stopped or waiting ones if any, otherwise all on their way | QC05 → T21, T24 |
| `inbound cargo` | finished and open | a truck waits to load for visit V with nothing in the yard; among V's boxes (`DEPARTS_ON` V) whose discharge had not finished when the wait began, most `ARRIVED_ON` visit U | truck → U (two hops through the boxes) |
| `yard full` | finished and open | a truck found no free slot (`on: 'Yard'`) | truck → `Cause {id: 'yard full'}` |

### Retrieval and memory

| Type | From → To | Properties | Meaning |
|---|---|---|---|
| `OF` | Incident → Stoppage | | The stoppage the incident describes. |
| `ON` | Incident → Equipment | | The machine that stopped. |
| `AT_BLOCK` | Incident → YardBlock | | For an RTG, the blocks it serves. |
| `DELAYED` | Incident → VesselVisit | | Vessels whose QCs were held up within two hops of the stoppage. |
| `EXPLAINS` | Explanation → Alarm, Equipment, VesselVisit or Stoppage | | What the agent was asked about. |
| `BLAMES` | Explanation → Stoppage, Equipment, VesselVisit or Cause | `minutes` | The root causes the agent named. |

## Indexes

| Index | On | Used by |
|---|---|---|
| `<label>_id` (range) | `id` of Service, VesselVisit, Berth, YardBlock, Equipment, Container, WorkOrder, Alarm, Stoppage, Cause, Clock, Storm, Shift, Incident, Explanation | every `MATCH … {id: …}` |
| `incident_sig` (vector, 12 dimensions, cosine) | `Incident.sig` | "like this before" |
| `memory_text` (full-text) | `summary` and `text` of Incident, Explanation and Alarm | the agent's recall, the query console |

The incident signature is plain features, not a text embedding, so it needs no model and runs offline in the browser:

| Dimensions | Feature |
|---|---|
| 1–2 | breakdown, refuel (one-hot) |
| 3–5 | QC, truck, RTG (one-hot) |
| 6 | duration in minutes / 120 |
| 7–8 | hour of day as 0.5·sin and 0.5·cos |
| 9 | trucks held up / 10 |
| 10 | QCs held up / 3 |
| 11 | machine-minutes of waiting / 300 |
| 12 | vessels slowed / 2 |

## What is in a committed store

`stores/grounded` after three simulated days, seed 7 (from `MATCH (n) UNWIND labels(n) …` and `MATCH ()-[r]->() …` on the store):

| Nodes | | Relationships | |
|---|---|---|---|
| Container | 64,125 | ARRIVED_ON | 54,414 |
| WorkOrder | 13,579 | DEPARTS_ON | 54,364 |
| Stoppage | 1,564 (209 breakdowns, 326 refuels, 846 handovers, 108 restows, 10 twistlocks, 65 no crew) | LEG | 30,787 |
| Alarm | 963 | WAITED_FOR | 25,434 |
| Incident | 718 | WAITED_ON | 22,958 |
| Equipment | 108 (14 QCs, 70 trucks, 24 RTGs) | MOVES, FOR_VISIT, PLANNED_ON | 13,579 each |
| VesselVisit | 57 | AT_BLOCK | 10,457 |
| YardBlock | 46 | IN_BLOCK | 9,547 |
| Shift | 13 | HAD | 1,564 |
| Service | 19 | CREWED | 276 |
| Berth | 4 | RAISED_ON | 963 |

Of the 22,958 wait facts, all but 15 have an inferred `WAITED_FOR` (14,546 trucks waiting for an RTG and 4,878 QCs waiting for a truck by `same work order`, 3,519 trucks by `queued at the QC`). Of the trucks' waits on an RTG, 7,088 were queueing while it was at the block and 7,466 were for an RTG that was not there or was stopped; at a QC, 3,275 queued and 244 waited for a stopped QC. On top of those, `pool truck down` adds 2,491 edges from QCs to trucks of their pool that were stopped through a wait. There is no storm in the first three days of seed 7, so this store has no `Storm` yet; `stores/heavy` has more of everything. The other two stores are listed in `stores/stores.json`.
