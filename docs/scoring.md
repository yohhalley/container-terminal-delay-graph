# Does the graph find the right root cause?

The simulator knows exactly what went wrong; the graph is never told. This page measures how often the graph's delay trace names the disruption that really caused an alarm, over three scenarios and 20 seeds each, against two baselines that do not use the graph. Run it with `npm run score` (about 25 minutes; each run gets its own process); it writes every case to [scoring.json](scoring.json).

## Method

**Runs.** Each scenario (grounded, berth overlap, heavy disruption) with seeds 1 to 20, two simulated days each, blocks per RTG 2. The graph is filled the way the app fills it: the export writes only what a terminal operating system would log, every 30 simulated minutes, and the Cypher rules in `src/graph/infer.ts` infer who waited for whom.

**The answer key.** When an alarm fires, the simulator records its own chain of "waiting for" links from the alarm's machine to whatever is not waiting on anyone (`alarm.chain`), and it keeps every disruption it injected (`sim.disruptionLog()`). An alarm is scored when its chain ends at a disruption: a machine that was stopped right then (the stoppage it was in: breakdown, refuel, shift handover, no crew, jammed twistlock, weather), or a vessel more than an hour late. The other alarms end at a machine that was just busy (contention, not a disruption) and are counted but not scored. None of this reaches the graph.

**The graph's answer.** The same delay trace the app shows when you click the alarm (`buildTrace` in `src/graph/trace.ts`), run twice:

- **live**: the moment the alarm fires, with the graph synced up to then, as an operator clicking it would see it;
- **after the shift**: at the end of the run, when every wait has finished and the open-wait rules have been replaced by the finished-wait ones.

**Two measures, and which is the headline.** **Top cause** (top-1): the trace's first root cause is the injected disruption. This is the like-for-like comparison with the baselines, which each give one answer, and it is the headline. **Within its causes** (recall at 3): the injected disruption is among the root causes the trace lists, never more than three (2.3 on average). That is how an operator reads the trace, but it gives the graph up to three guesses against the baselines' one, so it is reported beside top-1, never instead of it, with **precision** (of the causes the trace names, the share that is the injected one). Root causes are ranked with stoppages still going on when the alarm fired first, then by the minutes they explain over the half hour before; the answer key is the cause at one instant, so a cause that explains more minutes can rightly differ from it.

**Baselines,** from what a dashboard without the graph shows when the alarm fires: the list of machines stopped right then, where they are, and since when.

- **Nearest stopped machine**: blame the stoppage of the stopped machine closest to the alarm's machine on the map.
- **Most recent stoppage**: blame whatever stopped last.
- **Dependency walk** (added after an external review, 6 Dec): what a developer would write in ordinary application code from the operating system's tables, with no graph and no inference over time. From the alarm's machine (or the QCs at the berth, for a vessel alarm) follow the assignments and job lists: a QC to its pool of trucks, a truck to its QC and to the RTG it is queued at or whose block its open job uses. Nearest first, blame the first machine stopped right then (longest stopped among equals), or the vessel being worked if it arrived more than an hour late. This tests whether the graph's inference beats a competent rule, not just a dashboard.

**Holdout.** The inference rules and the trace were tuned on seeds 1 to 20. Seeds 21 to 40 were scored once, after the last change, and never used for tuning (`node --experimental-strip-types scripts/score.ts 20 2 21 docs/scoring-holdout.json`).

## Results

Over 60 runs (3 scenarios × 20 seeds × 2 days), 24,165 alarms fired. 8,557 of them (35%) end at a disruption and are scored; the other 65% end at a machine that was just busy. Every scored alarm was traced: median 8 ms, 95th percentile 29 ms per trace. (Re-run on 6 Dec 2026, after alarms became episodes: an alarm stays active until its condition clears and is reopened, not raised again, if it comes back within 30 min. That removed repeats, mostly of vessel-at-risk alarms, which were raised again at every further 30 min of forecast overrun. The run before, on 5 Dec, gave 88% live and 56% for the baseline over 9,528 alarms.)

| | Alarms scored | Graph, live: top root cause | Graph, live: among root causes | Graph, after the shift: among root causes | Baseline: nearest stopped machine | Baseline: most recent stoppage |
|---|---|---|---|---|---|---|
| grounded | 2438 | 66% | 87% | 85% | 53% | 17% |
| overlap | 2914 | 66% | 87% | 86% | 53% | 14% |
| heavy | 3205 | 68% | 89% | 83% | 53% | 10% |
| **All** | 8557 | 67% | 87% | 85% | 53% | 14% |
| Alarm machine itself stopped (1 hop) | 1676 | 86% | 91% | 97% | 95% | 16% |
| Cause 2 hops away | 6233 | 65% | 89% | 89% | 46% | 13% |
| Cause 3 or more hops away | 648 | 37% | 64% | 16% | 14% | 12% |
| Cause: breakdown | 4384 | 77% | 93% | 86% | 61% | 15% |
| Cause: handover | 2167 | 38% | 75% | 76% | 32% | 6% |
| Cause: late vessel | 40 | 88% | 93% | 63% | 0% | 0% |
| Cause: nocrew | 210 | 81% | 94% | 91% | 52% | 5% |
| Cause: refuel | 1183 | 78% | 92% | 91% | 50% | 23% |
| Cause: twistlock | 318 | 68% | 69% | 100% | 82% | 24% |
| Cause: weather | 255 | 82% | 95% | 95% | 83% | 11% |
| Alarm: equipment_idle | 1122 | 80% | 91% | 80% | 68% | 13% |
| Alarm: order_overdue | 5462 | 66% | 89% | 91% | 47% | 14% |
| Alarm: qc_starved | 899 | 41% | 73% | 50% | 31% | 10% |
| Alarm: vessel_at_risk | 448 | 57% | 76% | 71% | 68% | 7% |
| Alarm: yard_hotspot | 570 | 96% | 100% | 100% | 98% | 18% |
| Alarm: yard_productivity | 56 | 61% | 88% | 88% | 98% | 13% |

**What it says.**

- **The graph finds the injected cause for 87% of alarms live, and 85% after the shift; the better baseline gets 53%.** Blaming whatever stopped last gets 14%.
- **The further away the cause, the bigger the gap.** When the alarm's own machine is stopped, a dashboard does as well (95% for the nearest stopped machine, 91% for the graph live). Two machines away (a QC starved because its truck waits for a broken RTG), the graph finds it 89% of the time and the baseline 46%. Three or more away, 64% against 14%. That is the case the graph is for.
- **Late vessels**: 93% for the graph, 0% for both baselines, which only see stopped machines.
- **The top root cause is right 67% of the time.** The trace ranks causes by the minutes they explain over the half hour before the alarm; the alarm's chain is the cause at one instant. They agree two times in three; when they differ, the true cause is still listed (87%).
- **Weakest: shift handovers (75%), starved QCs (73%) and vessels at risk (76%; 88% before repeats were removed).** At a shift change many machines stop for ten minutes at once and any of them can be "the" cause; the trace usually lists several and the answer key names one. For starved QCs the answer key is the simulator's guess of which truck the QC expected next (see *Limits*).
- **Live against after the shift.** After the shift the open-wait rules (`its trucks held up`, `RTG of the block`) have been replaced by finished-wait ones, which find more for a stopped alarm machine (98%) and less for long chains (16% at three hops or more): a chain through a wait that was still open when the alarm fired is linked by the truck that finally came, not by the machine that held it then. Jammed twistlocks go the other way (69% live, 100% after); why is not yet investigated.

## What the scoring changed

The first run (one seed per scenario, 434 alarms) found these weak spots, and fixing them is what the scoring was for. The figures are from that run:

- **Vessel alarms** (23% found). The trace of a vessel-at-risk alarm started from the QCs that had made moves on the vessel in the last hour, so a QC that had broken down before making any was left out. It now starts from the QCs at the vessel's berth (and any other QC that worked it), slowest first: 100% on that run (76% over all 60 runs now that each vessel episode counts once, where the nearest-machine baseline gets 68%).
- **Starved QCs** (63% found live, 4% after the shift). A QC waiting for a truck was linked to the truck that finally came. If a truck of its pool was broken down the whole time, the graph only said so while the wait was still open. A new rule, `pool truck down`, keeps that link once the wait is over.
- **Alarm machine itself stopped**: 68% to 98%, as a consequence of the vessel fix.

Over one seed per scenario these took the graph from 84% to 93% (live) and from 72% to 90% (after the shift), against 60% for the best baseline.

## Limits

- The answer key is the simulator's chain at the instant the alarm fired. For a QC waiting for a truck it is the truck the simulator expected next, which is a guess; the graph links the truck that actually came, and the trucks of its pool that were down.
- Chains of three or more machines are rare (about 6% of scored alarms) and the hardest: the trace stops expanding at 40 nodes and five branches per machine.
- Alarms whose chain ends at a busy machine (contention) are not scored: there is no injected disruption to find. The trace names the busy machine and how many others queued for it. That is about two alarms in three, so every percentage here is of the third that end at a disruption, not of all alarms.
- **After the shift, long chains get worse** (16% at three hops or more before the 6 Dec changes). Once a wait finishes, the finished-wait rules link it to the machine that finally served the order, and that replaces the open-wait link to the machine that was holding it at the time. So the explanation can get worse as more is known. The fix is to keep time-bounded "was blocked by" observations as they are made, apart from "who served this order", and have the history trace walk those. Not done before the hackathon.
- **Validation against a world we built.** The simulator gives clean identities, work orders and status messages. Robustness to missing or late events, wrong assignments and clock skew is not shown yet; a noisy-ingestion run (drop and delay a share of the facts the export writes) and an incident reviewed by someone from a terminal are the next steps.
