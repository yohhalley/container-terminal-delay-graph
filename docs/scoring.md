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

Re-run on 6 Dec 2026 after the external review's fixes (trace keeps each machine's separate stretches of time; stoppages still going on rank first) and with the dependency-walk baseline added.

Over 60 runs (3 scenarios × 20 seeds × 2 days), 24,165 alarms fired. 8,557 of them (35%) end at a disruption and are scored; the other 65% end at a machine that was just busy, and every percentage below is of the scored third. Median 5 ms per trace, 95th percentile 19 ms. The trace names 2.3 causes on average (never more than 3); precision 48%.

| | Alarms scored | Graph, live: top cause | Baseline: dependency walk | Baseline: nearest stopped machine | Baseline: most recent stoppage | Graph, live: within its 3 causes | Graph, after the shift: within its 3 causes |
|---|---|---|---|---|---|---|---|
| grounded | 2438 | 69% | 78% | 53% | 17% | 93% | 91% |
| overlap | 2914 | 69% | 76% | 53% | 14% | 93% | 92% |
| heavy | 3205 | 72% | 78% | 53% | 10% | 94% | 88% |
| **All** | 8557 | 70% | 77% | 53% | 14% | 93% | 91% |
| Alarm machine itself stopped (1 hop) | 1676 | 87% | 94% | 95% | 16% | 93% | 99% |
| Cause 2 hops away | 6233 | 68% | 78% | 46% | 13% | 94% | 96% |
| Cause 3 or more hops away | 648 | 45% | 28% | 14% | 12% | 85% | 18% |
| Cause: breakdown | 4384 | 81% | 82% | 61% | 15% | 97% | 89% |
| Cause: handover | 2167 | 42% | 62% | 32% | 6% | 87% | 90% |
| Cause: late vessel | 40 | 85% | 0% | 0% | 0% | 95% | 63% |
| Cause: nocrew | 210 | 86% | 47% | 52% | 5% | 98% | 95% |
| Cause: refuel | 1183 | 78% | 90% | 50% | 23% | 95% | 95% |
| Cause: twistlock | 318 | 68% | 82% | 82% | 24% | 69% | 100% |
| Cause: weather | 255 | 82% | 98% | 83% | 11% | 100% | 100% |
| Alarm: equipment_idle | 1122 | 85% | 70% | 68% | 13% | 96% | 81% |
| Alarm: order_overdue | 5462 | 68% | 85% | 47% | 14% | 93% | 98% |
| Alarm: qc_starved | 899 | 51% | 37% | 31% | 10% | 91% | 59% |
| Alarm: vessel_at_risk | 448 | 65% | 54% | 68% | 7% | 91% | 81% |
| Alarm: yard_hotspot | 570 | 96% | 98% | 98% | 18% | 100% | 100% |
| Alarm: yard_productivity | 56 | 61% | 98% | 98% | 13% | 100% | 100% |

**Holdout, seeds 21 to 40** (never used for tuning; [scoring-holdout.json](scoring-holdout.json)): 23,605 alarms, 8,572 scored. Top cause: graph 70%, dependency walk 79%, nearest stopped machine 55%, most recent 14%. Within its 3 causes 93% live, 91% after the shift; precision 49%. Three or more hops away: graph 42%, dependency walk 32%, nearest 11%. The holdout is within a few points of the tuning seeds everywhere, so the rules are not fitted to seeds 1 to 20.

**What it says.**

- **One guess each, the dependency walk wins overall: 77% against the graph's 70%** (79% against 70% on the holdout). Both beat a dashboard (nearest stopped machine 53%, most recent stoppage 14%). Plain code that follows work orders and equipment assignments is a strong rule for the common case: a slow order whose truck waits at a stopped RTG, a QC whose own truck is refuelling, a shift handover.
- **The graph wins where the dependency is not in any one table.** Causes three or more machines away: 45% against 28% (42% against 32% on the holdout). Starved QCs 51% against 37%, idle QCs 85% against 70%, RTGs without a gang 86% against 47%, late vessels 85% against 0%, vessels at risk 65% against 54%. Those need the chain to be followed through time (a truck that waited for an RTG that was covering for another block's missing gang; a truck waiting for boxes still aboard a late vessel), which is what the path query over waits does.
- **The graph's top choice is weakest at shift handovers (42% against 62%)**: many machines stop for ten minutes at once, the trace ranks them by minutes explained over the half hour, and the answer key names the one at that instant. The right one is among its causes 87% of the time.
- **Within its 3 causes the graph finds 93%** (precision 48%). That is how an operator reads a trace, but it is three guesses against one, so it is not the headline.
- **After the shift, long chains collapse (18%, 20% on the holdout).** Once a wait finishes, the rule that links it to the truck that finally came replaces the link to the machine that held it then. See *Limits*.
- **Jammed twistlocks** go the other way (69% live, 100% after); why is not yet investigated.

## What the scoring changed

The first run (one seed per scenario, 434 alarms) found these weak spots, and fixing them is what the scoring was for. The figures are from that run:

- **Vessel alarms** (23% found). The trace of a vessel-at-risk alarm started from the QCs that had made moves on the vessel in the last hour, so a QC that had broken down before making any was left out. It now starts from the QCs at the vessel's berth (and any other QC that worked it), slowest first: 100% on that run (76% over all 60 runs now that each vessel episode counts once, where the nearest-machine baseline gets 68%).
- **Starved QCs** (63% found live, 4% after the shift). A QC waiting for a truck was linked to the truck that finally came. If a truck of its pool was broken down the whole time, the graph only said so while the wait was still open. A new rule, `pool truck down`, keeps that link once the wait is over.
- **Alarm machine itself stopped**: 68% to 98%, as a consequence of the vessel fix.

Over one seed per scenario these took the graph from 84% to 93% (live) and from 72% to 90% (after the shift), against 60% for the best baseline.

## Limits

- The answer key is the simulator's chain at the instant the alarm fired. For a QC waiting for a truck it is the truck the simulator expected next, which is a guess; the graph links the truck that actually came, and the trucks of its pool that were down.
- Chains of three or more machines are rare (about 8% of scored alarms) and the hardest: the trace stops expanding at 40 nodes and five branches per machine.
- Alarms whose chain ends at a busy machine (contention) are not scored: there is no injected disruption to find. The trace names the busy machine and how many others queued for it. That is about two alarms in three, so every percentage here is of the third that end at a disruption, not of all alarms.
- **After the shift, long chains get worse** (18% at three hops or more after the shift, against 45% live). Once a wait finishes, the finished-wait rules link it to the machine that finally served the order, and that replaces the open-wait link to the machine that was holding it at the time. So the explanation can get worse as more is known. The fix is to keep time-bounded "was blocked by" observations as they are made, apart from "who served this order", and have the history trace walk those. Not done before the hackathon.
- **Validation against a world we built.** The simulator gives clean identities, work orders and status messages. Robustness to missing or late events, wrong assignments and clock skew is not shown yet; a noisy-ingestion run (drop and delay a share of the facts the export writes) and an incident reviewed by someone from a terminal are the next steps.
