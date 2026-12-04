# Does the graph find the right root cause?

The simulator knows exactly what went wrong; the graph is never told. This page measures how often the graph's delay trace names the disruption that really caused an alarm, over three scenarios and 20 seeds each, against two baselines that do not use the graph. Run it with `npm run score` (about 25 minutes; each run gets its own process); it writes every case to [scoring.json](scoring.json).

## Method

**Runs.** Each scenario (grounded, berth overlap, heavy disruption) with seeds 1 to 20, two simulated days each, blocks per RTG 2. The graph is filled the way the app fills it: the export writes only what a terminal operating system would log, every 30 simulated minutes, and the Cypher rules in `src/graph/infer.ts` infer who waited for whom.

**The answer key.** When an alarm fires, the simulator records its own chain of "waiting for" links from the alarm's machine to whatever is not waiting on anyone (`alarm.chain`), and it keeps every disruption it injected (`sim.disruptionLog()`). An alarm is scored when its chain ends at a disruption: a machine that was stopped right then (the stoppage it was in: breakdown, refuel, shift handover, no crew, jammed twistlock, weather), or a vessel more than an hour late. The other alarms end at a machine that was just busy (contention, not a disruption) and are counted but not scored. None of this reaches the graph.

**The graph's answer.** The same delay trace the app shows when you click the alarm (`buildTrace` in `src/graph/trace.ts`), run twice:

- **live**: the moment the alarm fires, with the graph synced up to then, as an operator clicking it would see it;
- **after the shift**: at the end of the run, when every wait has finished and the open-wait rules have been replaced by the finished-wait ones.

It counts as found if the true disruption is among the trace's root causes, and as **top** if it is the root cause that explains the most minutes. The trace looks at the half hour before the alarm, so a different disruption can rightly explain more minutes than the one the alarm's chain ended at in that instant: "among the root causes" is the main measure.

**Baselines,** from what a dashboard without the graph shows when the alarm fires: the list of machines stopped right then, where they are, and since when.

- **Nearest stopped machine**: blame the stoppage of the stopped machine closest to the alarm's machine on the map.
- **Most recent stoppage**: blame whatever stopped last.

## Results

Over 60 runs (3 scenarios × 20 seeds × 2 days), 25,636 alarms fired. 9,283 of them (36%) end at a disruption and are scored; the other 64% end at a machine that was just busy. Every scored alarm was traced: median 7 ms, 95th percentile 23 ms per trace.

| | Alarms scored | Graph, live: top root cause | Graph, live: among root causes | Graph, after the shift: among root causes | Baseline: nearest stopped machine | Baseline: most recent stoppage |
|---|---|---|---|---|---|---|
| grounded | 2648 | 67% | 91% | 88% | 57% | 18% |
| overlap | 3152 | 65% | 88% | 85% | 57% | 14% |
| heavy | 3483 | 66% | 89% | 84% | 55% | 10% |
| **All** | 9283 | 66% | 89% | 86% | 56% | 14% |
| Alarm machine itself stopped (1 hop) | 2281 | 87% | 92% | 97% | 97% | 16% |
| Cause 2 hops away | 6325 | 62% | 90% | 88% | 47% | 13% |
| Cause 3 or more hops away | 677 | 38% | 70% | 23% | 12% | 11% |
| Cause: breakdown | 4726 | 76% | 95% | 87% | 63% | 14% |
| Cause: handover | 2259 | 35% | 75% | 73% | 34% | 7% |
| Cause: late vessel | 52 | 85% | 98% | 87% | 0% | 0% |
| Cause: nocrew | 226 | 84% | 96% | 96% | 54% | 4% |
| Cause: refuel | 1190 | 79% | 95% | 93% | 57% | 25% |
| Cause: twistlock | 330 | 68% | 69% | 99% | 82% | 23% |
| Cause: weather | 500 | 78% | 98% | 98% | 90% | 16% |
| Alarm: equipment_idle | 1276 | 79% | 90% | 81% | 68% | 12% |
| Alarm: order_overdue | 5463 | 63% | 91% | 91% | 48% | 14% |
| Alarm: qc_starved | 1042 | 44% | 77% | 53% | 34% | 9% |
| Alarm: vessel_at_risk | 807 | 74% | 87% | 86% | 90% | 12% |
| Alarm: yard_hotspot | 628 | 97% | 100% | 100% | 98% | 21% |
| Alarm: yard_productivity | 67 | 58% | 93% | 93% | 97% | 15% |

**What it says.**

- **The graph finds the injected cause for 89% of alarms live, and 86% after the shift; the better baseline gets 56%.** Blaming whatever stopped last gets 14%.
- **The further away the cause, the bigger the gap.** When the alarm's own machine is stopped, a dashboard does as well (97% for the nearest stopped machine, 92% for the graph live). Two machines away (a QC starved because its truck waits for a broken RTG), the graph finds it 90% of the time and the baseline 47%. Three or more away, 70% against 12%. That is the case the graph is for.
- **Late vessels**: 98% for the graph, 0% for both baselines, which only see stopped machines.
- **The top root cause is right 66% of the time.** The trace ranks causes by the minutes they explain over the half hour before the alarm; the alarm's chain is the cause at one instant. They agree two times in three; when they differ, the true cause is still listed (89%).
- **Weakest: shift handovers (75%) and starved QCs (77%).** At a shift change many machines stop for ten minutes at once and any of them can be "the" cause; the trace usually lists several and the answer key names one. For starved QCs the answer key is the simulator's guess of which truck the QC expected next (see *Limits*).
- **Live against after the shift.** After the shift the open-wait rules (`its trucks held up`, `RTG of the block`) have been replaced by finished-wait ones, which find more for a stopped alarm machine (97%) and less for long chains (23% at three hops or more): a chain through a wait that was still open when the alarm fired is linked by the truck that finally came, not by the machine that held it then. Jammed twistlocks go the other way (69% live, 99% after); why is not yet investigated.

## What the scoring changed

The first run (one seed per scenario, 434 alarms) found these weak spots, and fixing them is what the scoring was for. The figures are from that run:

- **Vessel alarms** (23% found). The trace of a vessel-at-risk alarm started from the QCs that had made moves on the vessel in the last hour, so a QC that had broken down before making any was left out. It now starts from the QCs at the vessel's berth (and any other QC that worked it), slowest first: 100% on that run (87% over all 60 runs, where the nearest-machine baseline gets 90%).
- **Starved QCs** (63% found live, 4% after the shift). A QC waiting for a truck was linked to the truck that finally came. If a truck of its pool was broken down the whole time, the graph only said so while the wait was still open. A new rule, `pool truck down`, keeps that link once the wait is over.
- **Alarm machine itself stopped**: 68% to 98%, as a consequence of the vessel fix.

Over one seed per scenario these took the graph from 84% to 93% (live) and from 72% to 90% (after the shift), against 60% for the best baseline.

## Limits

- The answer key is the simulator's chain at the instant the alarm fired. For a QC waiting for a truck it is the truck the simulator expected next, which is a guess; the graph links the truck that actually came, and the trucks of its pool that were down.
- Chains of three or more machines are rare (about 6% of scored alarms) and the hardest: the trace stops expanding at 40 nodes and five branches per machine.
- Alarms whose chain ends at a busy machine (contention) are not scored: there is no injected disruption to find. The trace names the busy machine and how many others queued for it.
