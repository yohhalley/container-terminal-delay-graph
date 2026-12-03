# What delays cost

The trace, the impact view, the query console and the agent put a dollar figure on delays, so the
question "which root causes cost us the most" has an answer a terminal manager can act on. All amounts
are US dollars. The rates live in `src/graph/cost.ts` (`COST_RATES`) and can be changed there.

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

What is left out: vessel overstay charged by or to the shipping line, rolled boxes (rehandling and lost revenue), and overtime. These depend on contracts more than on physics, and would only add to the figures.

## Where costs show

- **Delay trace**: each root cause shows what its minutes cost on the machine traced (or the first machine of an alarm's chain).
- **Impact view**: *Cost so far* for the stoppage: the machine standing plus every machine it held up, split into labour, fuel/power and QC moves lost. Waiting by trucks of connecting vessels for its boxes is costed on a separate line, because that waiting has other causes too (a late arrival, for one).
- **Graph query**: *What delays cost: stoppages by root cause, last 24 h* sums, in Cypher, each stoppage's standing time and the waits it caused, at the rates above. Waits are counted on the machine they were for, so a crew shortfall shows as zero here: its waits fall on the RTG covering the blocks, and the delay trace makes the link ("covering for RTG09").
- **Try the fix** (impact view, and the agent's `try_fix`): the cost of waiting terminal-wide, as it happened and with the fix, so the difference is what the fix would have saved.
- **Agent**: given the rates, it puts a figure on each root cause and on what each recommendation would save.
