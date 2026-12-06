# What delays cost

The trace, the impact view, the query console and the agent put a dollar figure on delays, so the
question "which root causes cost us the most" has an answer a terminal manager can act on. All amounts
are US dollars. The rates live in `src/graph/cost.ts` (`COST_RATES`) and can be changed there.

## How to read these figures

The dollar amounts are **estimates of scale, not validated savings**. Read the operational effects first (QC waiting, vessel time, moves, boxes rolled); every view shows those beside the money, and *Act now?* leads with them.

- **What kind of money.** The figures mix three kinds of money that a finance team would keep apart: **cash spent** (labour paid while machines wait, fuel and power, a spare RTG's call-out), **capacity opportunity cost** (QC moves not made, priced at the average cost per move) and **contractual penalties** (late-departure damages and the productivity rebate, from assumed terms). Only the first is money out of the door for certain.
- **Lost moves are not lost revenue.** A delayed move is usually made later, so its handling revenue is not lost; what is lost is quay capacity, which only turns into money when the quay is the bottleneck (a vessel leaves late, another waits for the berth, overtime is needed). Pricing an hour of lost moves at the average cost per move is a stand-in for that, not a measurement.
- **Overlap.** The average cost per move already includes labour and energy in part, so adding the labour and energy of the same idle hour counts some of it twice. The labour and energy lines are shown apart so they can be read alone.
- **Mixed markets.** Labour is US West Coast, cost and revenue per move Australian, storage Hamburg, penalties assumed. Each is sourced below, but together they describe no real terminal. The rates are in one file each (`src/graph/cost.ts`, `src/graph/commercial.ts`), so a terminal can put its own in.
- **Does the advice survive other rates?** Every *act* or *wait* verdict is checked with the savings halved and the fix cost doubled, and the other way round (`Verdict.robust`). If it flips, the headline says so and points to the waiting and vessel time instead.

## Three parts

| Part | What it counts | Applies to |
|---|---|---|
| **Labour** | People paid while their machine waits or stands: QC 4, RTG 1, truck 1, at the loaded hourly rate | every machine held up or stopped, except one stood down for lack of a crew (nobody is paid) |
| **Fuel / power** | What a machine burns while it waits with the engine on or drives on standby | waiting machines; a broken, crewless or wind-stopped one burns nothing |
| **Lost productivity** | QC moves not made: 25 moves an hour of QC time lost while it has work, each at the operator's cost per move | QCs only. A yard or truck delay costs moves only through the QC it holds up, and is counted there, so moves are not counted twice |

So an hour of a QC with work standing or waiting costs about **$5,370** (4 × $166 labour, about $4 power, 25 × $188 moves), and an hour of a truck or RTG held up about **$170**. The quay dominates, which is why the trace follows waits to the QCs.

## Rates and where they come from

| Rate | Value | Basis | Source and reasoning |
|---|---|---|---|
| Labour per person-hour | $166 | derived | US West Coast longshore (PMA, fiscal 2024): average earnings $225,848 for workers paid 2,000+ hours, plus benefit costs of $106,730 per registrant, over 2,000 hours. A high-wage port; other ports are lower. [PMA pay and benefits fact sheet](https://pmanet.org/wp-content/uploads/2025/03/Pay-and-Benefits-Fact-Sheet-7.pdf) |
| People per machine | QC 4, RTG 1, truck 1 | assumed | QC: crane driver plus lashing and signalling crew; RTG and truck: one driver. |
| Cost per move | $188 | derived | Australian container stevedores 2022-23: cost per lift A$284.5 (revenue A$372.3, margin 24.9%), at 0.66 US$ per A$. [ACCC container stevedoring monitoring report 2022-23](https://www.accc.gov.au/system/files/container-stevedoring-monitoring-report-2022-23.pdf) |
| RTG diesel while waiting | 5 L/h | assumed | A conventional diesel RTG burns about 16 L/h working: Kalmar gives about 6.5 L/h for a hybrid that uses 60% less. Idling taken at a third of that. [Kalmar, RTG eco-efficiency](https://kalmarglobal.com/news--insights/articles/2021/20210408_rtg_eco-efficiency_article) |
| Truck diesel while waiting | 2.5 L/h | assumed | Yard tractors use about 15 kWh per working hour in a battery-electric demonstration, roughly 5 L/h of diesel; idling taken at half. [UC Irvine, port terminal blueprint 2023](https://www.cleanenergy.uci.edu/PDF_White_Papers/PortTerminalBlueprint2023.pdf) |
| QC power while waiting | 25 kWh/h | assumed | Auxiliaries, lights and drives on standby. |
| Diesel | $1.00/L | assumed | Off-road diesel, order of magnitude. |
| Electricity | $0.15/kWh | assumed | Industrial tariff, order of magnitude. |
| QC moves per hour | 25 | assumed | The simulator's planned QC rate (`plannedQcMovesPerHour`). |

| Spare RTG, ownership and maintenance | $50/h | assumed | A new RTG costs on the order of $1.5-2M; over 15 years at about 5,000 hours a year that is $20-27/h, plus maintenance. A spare called out for a fix is charged with its driver ($166/h) and its diesel working (16 L/h), at least 1 h; on standby for a shift, for the whole shift. |

## Revenue and penalties

The terminal earns per move and for storage, and owes the shipping line liquidated damages when it misses the service level in their terminal services agreement. Those agreements are confidential; the structure below follows what lawyers describe as usual (HFW, [A good performance](https://www.hfw.com/insights/a-good-performance)): damages per hour of berthing delay, a productivity guarantee, and release from both when the vessel itself is late, for weather, and for what the line's cargo or stowage caused. The rates live in `src/graph/commercial.ts`.

| Rate | Value | Basis | Source and reasoning |
|---|---|---|---|
| Revenue per move | $246 | derived | Australian stevedores 2022-23: revenue per lift A$372.3, at 0.66 US$ per A$. A transshipment box pays twice, on and off. [ACCC 2022-23](https://www.accc.gov.au/system/files/container-stevedoring-monitoring-report-2022-23.pdf) |
| Storage | 7 free days, then $44 per box-day | derived | HHLA Hamburg quay tariff from 1 Dec 2024: transshipment boxes are free for 7 calendar days, then EUR 40.30 per 20' per day. Counted as 20' at about 1.08 US$ per EUR. Boxes stay one to three days in the simulation, so this is almost always zero. [HHLA quay tariff](https://hhla.de/fileadmin/download/HHLA_Kaitarif_2024_12_01_en.pdf) |
| Late departure | $5,000 per hour past the berth window | assumed | Order of magnitude of a large vessel's running cost per hour. Charged only for the terminal's share of the hours. |
| Arrival grace | 2 h | assumed | A vessel later than this keeps the length of its window, moved by its delay. Within the grace the window stays, and the first hours past it are the line's own. |
| Productivity guarantee | 80% of planned, 5% rebate | assumed | Net moves per hour alongside (without the hours the line's stowage plan, other lines' late boxes or the weather took) under 80% of the planned rate (25 per QC-hour × QCs) refunds 5% of the call's handling revenue. |

**Who caused the time.** The vessel report runs the delay trace of each crane over the stay, three hours at a time. A crane's own stoppages count as they are: a restow or a jammed twistlock is the line's (its stowage plan), a weather stop is force majeure, a breakdown, refuel, handover or missing crew is the terminal's. Its waits are shared out over the root causes the trace found beyond it, in proportion to the minutes each explains: a truck that waited for a broken RTG is the terminal's, a truck that waited for boxes still on another line's late vessel is that line's. The hours past the window are then split in proportion to the vessel-hours each side took.

What is left out: rolled boxes (rehandling and lost revenue) and overtime.

## Where costs show

- **Delay trace**: each root cause shows what its minutes cost on the machine traced (or the first machine of an alarm's chain).
- **Impact view**: *Cost so far* for the stoppage: the machine standing plus every machine it held up, split into labour, fuel/power and QC moves lost. Waiting by trucks of connecting vessels for its boxes is costed on a separate line, because that waiting has other causes too (a late arrival, for one).
- **Graph query**: *What delays cost: stoppages by root cause, last 24 h* sums, in Cypher, each stoppage's standing time and the waits it caused, at the rates above. Waits are counted on the machine they were for, so a crew shortfall shows as zero here: its waits fall on the RTG covering the blocks, and the delay trace makes the link ("covering for RTG09").
- **Try the fix / Act now?** (impact view, and the agent's `try_fix`): for a breakdown still under way, *Act now?* gives QC waiting, truck and RTG waiting, vessel time and net, over five likely repair times. For one that is over, a look back with a verdict, *act* or *wait*: the cost of waiting saved terminal-wide, plus the late-departure penalties avoided (vessels leaving earlier, or projected to, against their windows), less what the fix costs (a spare RTG and its driver; QC cover uses cranes already crewed). Also the hours of QC, truck and vessel time saved.
- **Reports** (header button): the shift report (moves and revenue, what delays cost by root cause, the costliest stoppages, and whether a spare RTG on standby or covering broken QCs would have paid for itself over the shift) and the vessel report (plan against actual, who caused the time lost alongside, the penalty the terminal owes and what it can push back to the line, with a statement for the line).
- **Agent**: given the rates, it puts a figure on each root cause and on what each recommendation would save.
