# How the simulation works

The simulator is a discrete-event model of a transshipment terminal, written in TypeScript and run in the browser (and headless on Node for tests, the committed stores and the agent sidecar). Everything below is taken from the code on `main`: parameters in `src/sim/config.ts`, the model in `src/sim/terminal.ts`, traffic levels in `src/sim/scenarios.ts`. How its output becomes a graph is in [pipeline.md](pipeline.md); the graph itself is in [ontology.md](ontology.md).

## Engine, randomness and seeds

- **Clock.** `src/sim/engine.ts` is a priority queue of callbacks ordered by time, with an insertion counter to break ties. `advanceTo(t)` runs every event up to `t`. The map interpolates movement between events, so it draws smoothly at any speed from 1× to 1200× without simulating every frame. Time is seconds from Monday 00:00 of week 1; a run covers 3 weeks.
- **Plan stream.** `Rng` is a seeded mulberry32 generator. The berth plan, matrix, arrival delays and starting fuel levels come from one main stream.
- **Operations streams.** Handling times (QC hoist and set, RTG lifts), where a truck stops along a block, and which block and bay a box goes to draw from one stream per machine and one for the yard (`ops` and `yardRng` in `src/sim/terminal.ts`). A what-if that changes one decision then leaves every other machine's draws where they were (common random numbers), instead of shifting one shared stream for the rest of the run. That cut the noise of a 15-minute block closure about threefold. `SimConfig.opsSeed` replays the same disruptions with different operational luck (0 is the run itself); the yard-closure what-if averages over a few of these.
- **Disruption streams.** Disruptions draw from their own streams (`src/sim/streams.ts`), keyed by the seed and what they happen to: each machine's breakdown times, repair times, refuel and handover durations (`Equipment.luck`), the storms (one weather stream), each call's stowage (one stream per vessel visit) and each shift's crew (one stream per shift). So a what-if run draws the same breakdowns, repair times, storms and stowage as the original. Their timing is not fixed, though: a breakdown starts at the machine's first decision point after its due time, and the next due time is counted from when the repair ends, so a run that does things differently shifts later breakdowns. Measured on grounded, seed 7, replaying one RTG breakdown with a spare RTG: the later breakdowns in the 4 h after the repair moved by a median of about 3 min, most under 15 min, one by 80 min (`test/fixes.test.ts` checks this stays small). With every fix on for two days they drift hours apart. A fixed external failure schedule would remove this; it would also move every committed example, so it is left for after the hackathon. The same traffic level, seed and blocks-per-RTG setting always give the same run, to the second.
- **Why it matters.** The agent sidecar does not receive the browser's graph: it re-runs the same simulation headless to the app's clock and writes the same Cypher, and gets an identical graph (`server/agent.ts`). The committed stores are rebuilt the same way (`scripts/build-stores.ts`), with seed 7.
- **Kept out of the stream.** The fault cause of a breakdown ("hydraulic leak", "spreader fault"…) is picked by hashing the stoppage id from a list for the kind of machine (a QC is electric and on rails, so no engine or tyre faults; a truck has no spreader or hoist) (`stoppageCause` in `src/graph/memory.ts`), so adding labels never changes a run.

## The terminal

The layout is generated from a few parameters (`src/sim/layout.ts`, `SimConfig.quays`): x runs along the quay, y inland. It is a generic two-quay terminal, not a model of any real one.

| Part | Default | Notes |
|---|---|---|
| Footprint | a strip about 370 m deep along a 1.5 km quay, one end cut on a diagonal | Drawn with the water at the top: the long side is the main quay; at the left end the quay turns about 132° back inland, along the short side. |
| Quays | a main quay with 3 berths of 500 m (3 QCs each) and a short quay with 1 berth of 380 m (5 QCs): `QC01`–`QC14` | A QC only moves between berths of its own quay, also when it covers a broken QC. A vessel takes the free berth with the most QCs. Gantry along the rails at 0.7 m/s. Hoist 40–70 s, set down 18–32 s. QCs do not refuel. Apron lane under the cranes, back road behind it. |
| Trucks | 5 per QC (`T01`–`T70`) | Each truck belongs to one QC's pool (`WORKS_FOR`). 6 m/s along the road graph by shortest path; trucks for the short quay drive round the corner. Parked behind their QC when there is no work. |
| Yard | 8 rows × 6 sections of 33-bay blocks (`BA1`…`BH6`), cut on the diagonal: 46 blocks | Each block 33 bays × 6 rows × 5 tiers, 30% full of unrelated boxes at the start. The first section (left) gets shorter row by row, so no block reaches under the short quay's apron and back road. Trucks stop in the lane beside the block. |
| RTGs | one per 2 neighbouring blocks (`RTG01`–`RTG24`) | 2 m/s along the block, 3 min to change block, 45–75 s per lift. Blocks per RTG can be changed in the header. Crews scale with the fleet. |
| Services | 19 a week on grounded, 22 on berth overlap | |
| Fuel station | one, at the right end of the back road | Trucks drive there; RTGs are refuelled where they stand by a bowser. |

![The terminal: the main quay along the top, the short quay turned back inland at the left, the yard cut on the diagonal](terminal-layout.png)

The sim keeps every quay on one line along x; only the map turns the south quay (`drawn` in `src/sim/layout.ts`): before the main quay's start the quay line goes round a corner centred inland, then on along the turned quay (`QuaySpec.turnDeg`; a turned first quay is drawn at the left, a turned last quay at the right). Distances along the quay are the sim's, except in the corner, where inner lanes are drawn a little shorter. Gate and rail are not modelled: no external trucks or trains add to the yard's work.

## Weekly services, berth plan and transshipment matrix

Built once in `buildBerthPlan`:

1. **Services.** 12 liner services by default (up to 14), each with a code (`AE1`, `MED`, `SAM`…), a rotation of 4 vessels and a fixed weekly berth window. The window opens at a point spread across the week (plus 0–8 h of randomness) and lasts long enough for the call's moves at 25 moves per QC-hour on 3 QCs, plus 3 h.
2. **Transshipment matrix.** For each service *i*, a total discharge per call is drawn between 100 and 2000 boxes and spread over a random subset of the other services: `matrix[i][j]` is how many boxes one call of *i* discharges for *j*. Each call varies ±15% around it.
3. **Calls.** One visit per service per week (`AE1-W1`, `AE1-W2`, `AE1-W3`), plus week 0, which is not simulated: its discharged boxes are the yard inventory at the start, already waiting for their outbound vessel.
4. **Boxes.** Each discharged box is booked onto the next call of its target service that arrives at least 8 h later. So every box has an inbound and an outbound visit, and late inbound vessels can make outbound ones wait.
5. **Arrival delays.** Every call draws its actual arrival: on time within ±1 h (55%), 2–12 h late (33%), or 12–36 h late (12%).

**Hot transshipment.** A share of each call's boxes for another service (`hotTransship.share`, 5%; 15% in the berth-overlap traffic level) go to that service's vessel already alongside when this one arrives (berthed earlier, leaving at least 10 h later) instead of its next call. Those two vessels work together: the second's loading waits on the first's discharge, its trucks wait with `on: 'Vessel'`, and if the boxes are not ashore by its cut-off they roll. The choice comes from its own stream per call and service, so it does not move the rest of the plan. In the three-day overlap store this gives 1,794 hot boxes and about 150 truck waits for cargo still aboard another vessel.

## Vessel calls

- **Arrival.** At its actual arrival a vessel takes a free berth, or waits at **anchorage** if all three are taken (with the reason: which visit is next to leave, and how far over its window it is). Anchorage is first come, first served.
- **Berthing** takes 25 minutes. Once alongside, every box becomes a **work order**: discharge orders `WD…` for inbound boxes and load orders `WL…` for outbound ones. The vessel's bays are split into three sections, one per QC, and each order is planned on the QC of its box's bay. Each QC works its section bay by bay.
- **Discharge first, then load.** A QC discharges its whole queue, then loads.
- **Done.** When all three QCs are finished, the vessel leaves (20 minutes) and the berth goes to the next vessel at anchorage.
- **Cut-off and rolled cargo** (`checkCutoffs`, every minute). If a berthed vessel is past its planned departure plus 2 h, and the only work left on every QC is load boxes that have not reached the yard (usually because the vessel bringing them is late), it leaves without them. Those boxes **roll** to the next call of the same service.

## Moving a box

The two flows, as in `qcNext`, `qcServe`, `truckNext`, `truckToYard`, `requestRtg`, `rtgNext` and `rtgHandle`:

```mermaid
sequenceDiagram
  autonumber
  participant QC
  participant Truck
  participant RTG
  Note over QC,RTG: Discharge (WD…)
  QC->>QC: gantry to bay, lift box off vessel (qc_discharge)
  Truck->>QC: empty truck queues at the QC
  QC->>Truck: set box on truck
  Truck->>Truck: pick a block and bay, drive there (truck_to_yard)
  Truck->>RTG: wait at the block for its RTG
  RTG->>RTG: move to the bay, stack the box (rtg_stack)
  Note over QC,RTG: Load (WL…)
  Truck->>Truck: take a load order whose box is in the yard, drive to its block (truck_to_quay)
  Truck->>RTG: wait at the block for its RTG
  RTG->>Truck: pick the box onto the truck (rtg_pick)
  Truck->>QC: drive to the QC and queue
  QC->>QC: lift from truck, place on vessel (qc_load)
```

- **Trucks** decide at each free moment: if their QC still has discharge work they go to it empty; otherwise they take the next load order whose box is in the yard; otherwise, if load boxes are still missing, they park and **wait for cargo** ("cargo not in yard yet"). A box reaching the yard wakes the trucks of the QC that is loading it.
- **Yard slots** (`allocSlot`) are chosen by a score: distance from the quay position, row, the RTG's queue (a broken RTG counts as four more trucks), how full the block is, and some randomness. If no block has room the truck waits 2 minutes and tries again ("yard full").
- **RTGs** serve requests at their current block first, then the oldest request at another block (3 minutes to change block).
- **Tasks.** Each step is a task record with a start and end; finished tasks become the `LEG` relationships of the graph.

## Waits

A machine is `waiting` whenever it cannot go on without someone else. Each wait is recorded with:

- what a TOS could log (`WaitFact` in `src/sim/model.ts`): the status text, the **kind** of thing waited for (`on`: QC, Truck, RTG, Vessel or Yard), where (`place`: the QC queued at or the yard block stood at), the work order, and for cargo waits the outbound vessel;
- what only the simulator knows: the exact **blocker** (`T21`, `RTG01`, `SAM-W2`). This is the answer key and never reaches the graph.

| Who | Status text | `on` | Blocker (answer key) |
|---|---|---|---|
| QC with a box over the apron | waiting for a truck | Truck | the truck expected next |
| QC loading | waiting for a truck with a box | Truck | the truck expected next with a box |
| Truck at a QC, QC working | queue at QC05 | QC, `presence: queue` | the QC |
| Truck at a QC, QC stopped | waiting for QC05 (broken) | QC, `presence: absent` | the QC |
| Truck at a block, RTG there and working | queue for RTG01 / RTG01 on its way | RTG, `presence: queue` | the RTG |
| Truck at a block, RTG elsewhere or stopped | waiting for RTG01 (in another block) / RTG01 coming from another block / waiting for RTG01 (refuel) | RTG, `presence: absent` | the RTG |
| Truck with nothing to load | cargo not in yard yet | Vessel | the inbound visit bringing most of the missing boxes |
| Truck with a box and no slot | yard full | Yard | none |

**Queue or absent.** A truck waiting for an RTG or a QC also records `presence`: `queue` when that machine is there and working (serving another truck, or coming along the block to this one), `absent` when it is not (an RTG in another block or driving over from one, or the crane stopped: broken, refuelling, handover, no crew, weather). A TOS knows this from the cranes' positions and states, so it is a fact, not blame. When the crane stops, starts or changes block, the trucks queued for it close their wait and open a new one with the new presence. On grounded, seed 7, the first two days: trucks spent 85 h queueing for an RTG that was there, 21 h with it gantrying to them, 221 h waiting for one that was in or coming from another block, and 82 h for one that was stopped.

## Disruptions

Breakdowns, handovers, refuels, weather stops and no-crew stops only start at a **decision point** (`checkpoint`), between two tasks, so a box is never dropped half-way. A machine that is due to stop finishes its current move first.

| Disruption | How it is drawn | Default |
|---|---|---|
| **Breakdown** | Each machine draws its next failure time from an exponential distribution with mean MTBF; once that time has passed, it breaks down at its next decision point, for a repair time drawn uniformly. Then a new failure time is drawn. | QC: MTBF 60 h, repair 30–120 min. Truck: 30 h, 20–60 min. RTG: 45 h, 30–90 min. |
| **Refuel** | Trucks burn fuel per metre driven (a 60 km tank), RTGs per move (350 moves). Below 12%, at a decision point and not carrying a box, the machine refuels. Starting fuel is random between 40% and 100%. | Truck: drive to the fuel station, 8–15 min. RTG: bowser comes to it, 15–25 min. |
| **Shift handover** | Every 6 simulated hours every machine is flagged; at its next decision point it stops for 10 min × 0.6–1.4. | 6 h shifts, 10 min |
| **Crew shortfall** | At each shift start (`assignCrews`): RTG gangs ordered for that shift of the day, how many turn up, and which truck drivers turn up (crew stream). Gangs go to the RTGs with the most work ahead (queued trucks, then yard boxes for vessels alongside or due within 12 h). An RTG or truck without a crew stops at its next decision point (state `stopped`, a `nocrew` stoppage to the end of the shift; idle ones at once). `coverBlocks` gives each block of an RTG without a gang to the nearest RTG with one, and moves its queued trucks there. The roster is kept in `crewLog`. | Gangs ordered 10, 12, 12, 11 of 12 (scaled with the fleet); 95% of gangs and 97% of drivers turn up |
| **Late vessel** | The arrival delay drawn in the berth plan. Shows up downstream as trucks waiting for cargo, anchorage queues and rolled boxes. | 55% / 33% / 12% |
| **Storm** | Storms are drawn over the whole plan with exponential gaps (weather stream). During one, every QC with work stops at its next decision point (state `stopped`) until the wind drops. | 1.5 a week, 1.5–5 h, 55–80 km/h (heavy: 3 a week) |
| **Wrong stowage plan** | Per call (its own stream): whether the plan is wrong, then per box whether it needs a restow (1–3 boxes stowed on top moved away and back, two extra QC cycles each) and, on discharge, whether its twistlock jams (the QC stops while lashers free it). | 20% of calls (heavy: 40%). Restows: 0.4% of boxes with a good plan, 6% with a bad one. Twistlocks: 0.2% / 1.2%, 5–20 min |
| **Yard full** | Emerges when no block has a free slot. | |

**The answer key.** `sim.disruptionLog()` lists every disruption the simulator injected up to now: each machine stoppage (breakdown, refuel, handover, weather stop, restow, twistlock, no crew), each storm, each vessel that arrived more than an hour late and each call with a wrong stowage plan. Together with the blockers above it is what the graph's traces are scored against, and none of it is written to the graph.

## Fixes and "Try the fix"

`config.fixes` holds what the terminal does about a stoppage. All of it is off by default, so the plain runs, the committed stores and every count in these docs are without it.

| Fix | What the simulator does |
|---|---|
| **QC cover** (`qcCover`) | When a QC breaks down with work left, the vessel's other QCs take over its bays (`rebalance`): the bays left are split again into contiguous stretches over the cranes still working, sorted along the quay, so the neighbour takes the nearest bays and so on down the line (QC04 covers QC03's bays, QC03 covers QC02's…). Loads already sent to the broken QC are redirected, its trucks are shared out, and a QC of the next berth that is idle (its berth empty or its vessel not yet alongside) joins as a helper, one per berth. When the repair is done the helper finishes the box in hand and goes home, and the bays are split again. Every change is logged in `qcCovers`. |
| **Spare RTG** (`spareRtgs`, `rtgCover`) | Spare RTGs with a standby gang wait out of the way. When an RTG is out of service, `coverBlocks` gives its blocks to a spare if there is one, else to the nearest working RTG, and moves its queued trucks there. Spares are built without drawing from the main random stream, so a run with a spare matches the run without it until the spare first moves. |
| **Faster repair** (`minRepairMin`) | The shortest repair a breakdown can have once a fix applies (0 lets the fix act from the first minute). |
| **Only** (`only`) | Apply the fixes to these stoppage ids only (`null`: to all). |
| **Window** (`window`) | Apply them only to breakdowns starting in [from, to): the shift report's "a spare RTG on standby this shift" (`tryShiftFix`). |

**Try the fix** (`src/sim/whatif.ts`, `tryFix`) runs the same traffic level and seed twice from the start: as it happened, and with the fix applied to one QC or RTG breakdown only. Disruptions come from their own streams, so both runs draw the same breakdowns, storms, late vessels and crews, though later breakdowns can start a few minutes apart (see *Random streams*). This is a look back: had it been covered when it broke. For a breakdown still under way the button is **Act now?** (`tryFixNow`): the cover starts now plus 15 min to set it up, only what happens from now counts, and the simulator's own repair end is never used. Nobody knows it yet, so the answer is given over five repair times spread evenly over what is left of the machine kind's repair range given how long it has been down already (uniform over [max(low, elapsed), high]), each a pair of runs, with how many of them favour acting. If it has been down longer than the top of the range, the range no longer describes it: the result says so (`modelMismatch`, and a caution in the verdict) and the repair times become a guess over one range-width. The futures vary the repair time only; they are not odds over everything else that could happen. It compares them from the stoppage's start to 4 h after the repair, terminal-wide: moves done, machine-minutes of waiting by kind, what the waiting cost ([costs](costs.md)), boxes rolled, and moves left on each vessel alongside. Both runs together take 100–350 ms. The result opens with a verdict (`verdict()`), act or wait: the cost of waiting saved plus the late-departure penalties avoided, less what the fix costs (see [costs](costs.md)). The fix does not always pay: on grounded, seed 7, the spare RTG saved money on 4 of the 7 longest RTG breakdowns of the first two and a half days (up to about $16k and 87 more moves) and cost $500–1,500 more on the other 3, and QC cover saved a little on two of three QC breakdowns and cost a little on the third, where the trucks spread over more cranes waited longer. `test/fixes.test.ts` runs every traffic level with all fixes on and checks the bookkeeping, and checks that the "as run" side of `tryFix` matches a plain run.

### Closing part of the yard for maintenance

`tryClosure` in `src/sim/whatif.ts` answers *"when should we close this block (or this yard row) for maintenance?"*. `SimConfig.closures` lists blocks closed between two times: nothing new is stacked there (`allocSlot` skips it), nothing is picked from there (`takeLoadOrder` skips its boxes, and a truck with only such boxes to fetch parks with *block closed for maintenance*), and moves already under way finish. When the block opens, parked trucks go back to work. For each start time (four, 3 h apart, from the shift's start in the shift report), the terminal runs from the start with the closure and without it, to 4 h after the last option, and the two are compared: extra QC, truck and RTG waiting, its cost, vessel time and boxes rolled.

One changed decision still reshuffles the rest of the day a little, so each comparison is run four times with different operational luck (`opsSeed`) and the same disruptions, and the report keeps the range. A start counts as costly only when every replay agrees; otherwise it is *within the noise*. A single block for 4–6 h is usually within the noise (the yard absorbs it); a whole row is not. On grounded, seed 7, closing row B (BB1–BB6) for 6 h on Tuesday costs nothing measurable from 06:00, but about $31k ($27k to $33k) from 09:00, $18k from 12:00 and $25k from 15:00. Late-departure penalties are left out of that cost and vessel time is shown apart, because it swings much more between replays. Twenty runs take 3 to 5 s on Day 2. The agent has the same tool (`try_closure`).

## The new planning and dispatch rules

**Rules: New** in the header (or `?rules=scored`) replaces the fixed rules above with scoring rules (`src/sim/policy.ts`), set up the way terminal operating systems do it: three sets of penalties, one each for yard planning, equipment control and vessel planning. Every decision lists its options, adds up their penalty points and takes the lowest total. One point is worth one second of delay, so penalties compare across sets. Today's rules stay the default, and a run on them is unchanged to the second.

All trucks are one pool. Every load box has three stow factors: outbound vessel call, port of discharge and weight class.

### Yard planning

Picks the block and stack for every box coming off a vessel. A stack of the same vessel, port and weight class costs nothing; everything else adds penalties.

| Setting | Used in | Start | What it does |
|---|---|---|---|
| Boxes per allocated block | Allocation | 55 boxes | Load boxes of one vessel call planned in each block. Lower spreads the call over more blocks and RTGs. |
| Outside allocation | Allocation | 120 points | Penalty for a block that is not allocated to the box's vessel call. |
| Empty stack | Stack | 120 points | Penalty for starting a new stack. Higher fills matching stacks first. |
| Weight mismatch | Stack | 65 points / class | Penalty per weight class lighter than the box below, which loads first. A heavier box on top counts half. |
| Mixed stack | Stack | 40 points | Penalty for a stack with boxes of another port or vessel that leave no earlier. |
| Likely rehandle | Stack | 300 points / box | Penalty per box in the stack that leaves before this one, which would then be in its way. |
| RTG busy | RTG | 370 points / job | Penalty per job already waiting at, or on its way to, the block's RTG. |
| RTG in another block | RTG | 530 points | Penalty when the RTG would have to change block to stack the box. |
| Block fullness | Block | 200 points | Penalty for a block over 75% full. Doubles over 85% and triples over 95%. |
| Distance to block | Block | 18 points / 100 m | Penalty for the drive from the quay crane to the block. |

### Equipment control

Sends free trucks, all in one pool, to a quay crane, and picks the next truck each RTG serves.

| Setting | Used in | Start | What it does |
|---|---|---|---|
| QC push rate | Truck dispatch | 35 moves/h | Rate trucks are sent to feed. Higher asks for the next truck sooner, so distance counts for less. |
| Min trucks per QC | Truck dispatch | 4 trucks | A quay crane with fewer trucks than this, counting those on their way, is served first. |
| Max trucks per QC | Truck dispatch | 9 trucks | A quay crane never gets more trucks than this, counting those on their way. |
| Empty travel | Truck dispatch | 35 points / min | Penalty per minute a truck drives empty to a quay crane. |
| Load priority | Trucks and RTGs | 85 points | Bonus for load jobs over discharge jobs, both when sending trucks and in the RTG's job list. |
| Truck waiting | RTG job list | 6 points / min | Bonus per minute a truck has waited at the RTG. |
| QC waiting | RTG job list | 240 points | Bonus for a truck whose quay crane is standing still for it. |
| RTG block change | RTG job list | 730 points | Penalty for a job in another block. Higher makes the RTG finish its block first. |

### Vessel planning

Picks which box from the yard fills the next slot of the load plan, among boxes for the same vessel and port.

| Setting | Used in | Start | What it does |
|---|---|---|---|
| Yard rehandle | Box for the slot | 40 points / box | Penalty per box to move out of the way in the yard. |
| RTG delay to QC | Box for the slot | 40 % | How much of the wait expected at the box's RTG counts. 100% counts it in full. |
| RTG in another block | Box for the slot | 160 points | Penalty when the RTG would have to change block to fetch the box. |
| Same block in a row | Box for the slot | 140 points | Penalty for taking a box from the block the quay crane's last box came from. Higher alternates between blocks. |
| Distance to QC | Box for the slot | 2 points / 100 m | Penalty for the drive along the quay from the block to the quay crane. |
| Weight class mismatch (limit) | Stowage limits | 600 points / class | Penalty per weight class between the box and the one planned in the slot. High keeps to the plan. |
| Weight inversion (limit) | Stowage limits | 300 points | Penalty for a box heavier than the one below it on board, by more than the tolerance. |
| Weight tolerance (limit) | Stowage limits | 3 t | How much heavier than the box below a box may be before it counts as an inversion. |
| Load sequence window (limit) | Stowage limits | 3 boxes | How many of the next boxes in the load sequence the quay crane may take in any order. 1 is strict sequence. |

Settings marked *limit* are set by people only: the automatic search and the agent leave them alone, because the score does not see what loosening them costs on board. Fixed safety rules: a truck that has waited 25 min goes first, and a block takes no boxes over 97% full.

**Load sequence.** A box that fills a slot planned for another trades places with it, so the plan keeps its sequence. The quay crane loads from its queue only boxes within the *load sequence window*; if none is, it waits for the truck that is holding it up. A truck that has broken down may be passed.

**Weight on board.** Each bay is filled in layers of ten boxes, heavy classes first. A box rests on the one ten slots earlier. If it is heavier by more than the *weight tolerance*, that is an inversion; the Parameters tab shows the share of the last 24 h's boxes loaded that way. Real plans also check total stack weight, box size and lashing, which are not modelled.

**Cargo split** (`src/sim/cargo.ts`). Every box has a port of discharge on its outbound service and a weight class: empty, under 10 t, 10 to under 20 t, or 20 t and over (20%, 20%, 35% and 25% of boxes, an assumption). Each bay of a load plan is for one port, and heavy boxes load first within a bay. Boxes of the same call, port and class are interchangeable.

**Real stacks** (`src/sim/stacks.ts`). Every stack is modelled, and each box in the way of a pick costs the RTG 90 s. Which stack a box goes on follows the stack penalties of yard planning, and so does where a box in the way is moved to.

**Parameter changes** are logged with time, old and new value, who made them and why (`Terminal.setParam`). A re-run applies them at the same moments, so what-ifs and the agent's copy see the same run.

**Steering.** Every decision with more than one option is scored again with each parameter switched off, and halved and doubled. The Parameters tab shows the share that would have gone another way. That is how often a parameter decides, not how much it is worth: a parameter that rarely decides can still move productivity a lot.

**Finding better values** (`src/sim/tuning.ts`). The search replays the run so far with one value changed, on the same vessels, breakdowns and crews. It screens every ladder value on one replay, then confirms the best three on three others. A change holds when it wins all three, by 0.3 moves per hour or more on average, with at most 10 more boxes left behind. Only history is replayed, never what comes after now. It searches one set at a time. Equipment control and vessel planning need 24 h of history and yard planning 72 h, and after a change the search leaves that set alone for 12 h, or a week for the yard. In **Suggest** mode it runs every 6 simulated hours and proposes; in **Automatic** it applies.

## Alarms

Checked every simulated minute (`checkAlarms`), except slow orders, which are scheduled per order (`scheduleOrderAlarm`). An alarm records only what fired and on what; the cause is left to the graph.

**Alarms are episodes, not events.** An alarm is raised once and stays active (`until` is null) while its condition holds; it is never raised again on the same target while active, only updated (a new forecast, a higher severity). When the condition clears, `until` records when. If the same alarm comes back on the same target within 30 min of clearing (`alarms.reopenMin`), the old alarm is reopened (`reopened` counts how often) instead of a new one being raised, so a queue that flickers around the threshold is one alarm, not ten. `Terminal.activeAlarms(t)` lists those active at a time.

**Severity**, after how a control room sorts them: **info** is worth keeping an eye on, maybe not a problem; **warning** can become a problem; **alarm** needs action now. A warning still active after 30 min (`alarms.escalateMin`) becomes an alarm (`escalatedAt` says when).

| Alarm (`kind`) | Fires when | Clears when | Severity | Raised on |
|---|---|---|---|---|
| **Vessel at risk** (`vessel_at_risk`) | A vessel berthed for 30 min or more is forecast to finish (moves left at its gross rate over the last hour) 30 min or more later than its planned stay allows, counted from when it actually berthed so its own lateness is not counted. The summary is updated at each further 30 min, e.g. "forecast to finish 2 h 31 min later than its planned berth stay: 659 moves left at 62 moves/h". | the forecast is back within 30 min, or the vessel leaves | warning; alarm from 2 h over (`alarms.vesselAlarmH`) | the vessel visit |
| **QC starved** (`qc_starved`) | A QC with work, not stopped itself, makes fewer than half its planned 25 moves/h over 30 min. | 70% of plan, or no work | warning, alarm after 30 min | the QC |
| **QC idle** (`equipment_idle`) | A QC with work completed nothing for 15 min (counted from its last move, the start of its work or the shift, whichever is latest). | its next move, or its work ends | alarm | the QC |
| **Yard hotspot** (`yard_hotspot`) | 4 or more trucks have each waited 5 min or more for the same RTG. | fewer than 3 such trucks | warning, alarm after 30 min | the RTG |
| **Yard productivity** (`yard_productivity`) | An hour or more into a shift, with a vessel berthed, the RTGs with a gang average under 5 moves/h over the last hour (and the yard moved something). Too many gangs for the work reaching the yard. Once a shift; the summary says how many gangs would cover the work at the planned 10 moves/h. | the average is back to 5, or the shift ends | info | the shift |
| **Slow order** (`order_overdue`) | A move is still open after the 95th percentile of the same kind of move (discharge or load) completed over the last 2 h, and never under 10 min. Listed apart from the main feed. | the move is done | info | the work order |

In the app the alarm list shows active alarms first, each with its severity and from when to when it was active ("Day 3 15:58 → 16:21 · 23 min · cleared"); "Active only" and the severity filter narrow it. A machine's Last hour panel has an alarm status strip with the alarms on it in that hour. In the graph, `(:Alarm)` carries `severity`, `until`, `untilTime`, `active`, `durationS`, `escalatedAt` and `reopened`, updated at each sync while they change.

## Traffic levels

Each traffic level is a set of overrides on the defaults (`src/sim/scenarios.ts`). Seed and blocks per RTG are set in the header on top of them.

| Traffic level | Overrides | 3 days, seed 7 |
|---|---|---|
| **Grounded** (`grounded`, default) | none | 209 breakdowns, 963 alarms |
| **Stress: berth overlap** (`overlap`) | 22 services; 600–2200 boxes per call; 40% on time, 45% 2–12 h late, the rest 12–30 h late; 15% hot transshipment | 226 breakdowns, 1,288 alarms |
| **Stress: heavy disruption** (`heavy`) | MTBF halved for every machine, longer repairs (QC 45–150, truck 30–75, RTG 45–120 min); 40 km truck tank; 250 moves per RTG tank; 40% on time, 27% late, 33% very late | 353 breakdowns, 1,009 alarms |

The counts are from `stores/stores.json`.

## What the simulation keeps

Besides the live state of every machine, vessel and box, `Terminal` keeps append-only logs that the graph export reads with cursors: finished tasks (`closedTasks`), finished waits (`closedWaits`), completed and rolled orders, equipment events (every stoppage), the crew roster (`crewLog`) and alarms. It also keeps per-machine histories for the timeline and "last hour" panels (`eqStates`, `eqActivity`, `qcTrack`, `rtgTrack`, `yardWait`), which do not go into the graph.

Two weeks of simulation take well under a second on Node (`npm test` runs two weeks with invariant checks in `test/sim.test.ts`).
