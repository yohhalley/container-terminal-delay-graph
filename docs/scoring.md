# Does the graph find the right root cause?

The simulator knows exactly what went wrong; the graph is never told. This page measures how often the graph's delay trace names the disruption that really caused an alarm, over three traffic levels and 20 seeds each, against two baselines that do not use the graph. Run it with `npm run score` (about 25 minutes, and as long again for the holdout; each run gets its own process); it writes every case to [scoring.json](scoring.json).

## Method

**Runs.** Each traffic level (grounded, berth overlap, heavy disruption) with seeds 1 to 20, two simulated days each, blocks per RTG 2. The graph is filled the way the app fills it: the export writes only what a terminal operating system would log, every 30 simulated minutes, and the Cypher rules in `src/graph/infer.ts` infer who waited for whom.

**The answer key.** When an alarm fires, the simulator records its own chain of "waiting for" links from the alarm's machine to whatever is not waiting on anyone (`alarm.chain`), and it keeps every disruption it injected (`sim.disruptionLog()`). An alarm is scored when its chain ends at a disruption: a machine that was stopped right then (the stoppage it was in: breakdown, refuel, shift handover, no crew, jammed twistlock, weather), or a vessel more than an hour late. The other alarms end at a machine that was just busy (contention, not a disruption) and are counted but not scored. None of this reaches the graph.

**The graph's answer.** The same delay trace the app shows when you click the alarm (`buildTrace` in `src/graph/trace.ts`), run twice:

- **live**: the moment the alarm fires, with the graph synced up to then, as an operator clicking it would see it;
- **after the shift**: at the end of the run, when every wait has finished and the open-wait rules have been replaced by the finished-wait ones.

**Two measures, and which is the headline.** **Top cause** (top-1): the trace's first root cause is the injected disruption. This is the like-for-like comparison with the baselines, which each give one answer, and it is the headline. **Within its causes** (recall at 3): the injected disruption is among the root causes the trace lists, never more than three (2.2 on average). That is how an operator reads the trace, but it gives the graph up to three guesses against the baselines' one, so it is reported beside top-1, never instead of it, with **precision** (of the causes the trace names, the share that is the injected one). Root causes are ranked with stoppages still going on when the alarm fired first, then by the minutes they explain over the half hour before; the answer key is the cause at one instant, so a cause that explains more minutes can rightly differ from it.

**Baselines,** from what a dashboard without the graph shows when the alarm fires: the list of machines stopped right then, where they are, and since when.

- **Nearest stopped machine**: blame the stoppage of the stopped machine closest to the alarm's machine on the map.
- **Most recent stoppage**: blame whatever stopped last.
- **Dependency walk** (added after an external review, 6 Dec): what a developer would write in ordinary application code from the operating system's tables, with no graph and no inference over time. From the alarm's machine (or the QCs at the berth, for a vessel alarm) follow the assignments and job lists: a QC to its pool of trucks, a truck to its QC and to the RTG it is queued at or whose block its open job uses. Nearest first, blame the first machine stopped right then (longest stopped among equals), or the vessel being worked if it arrived more than an hour late. This tests whether the graph's inference beats a competent rule, not just a dashboard.

**Holdout.** The inference rules and the trace were tuned on seeds 1 to 20. Seeds 21 to 40 were scored once, after the last change, and never used for tuning (`node --experimental-strip-types scripts/score.ts 20 2 21 docs/scoring-holdout.json`).

## Results

Re-run on 8 Dec 2026 on the single two-quay terminal (14 QCs, 70 trucks, 24 RTGs), after the follow-up review. Until then the scorer re-sorted the trace's root causes by minutes before taking the top one, so the 71% reported on 6 Dec measured a different first cause from the one the app shows (stoppages still going on come first). The scorer now keeps the app's order and checks that its top cause is the first one shown. That change alone moved top-1 from 71% to 85% (69% to 85% on the holdout); recall within 3 causes and precision do not depend on order and did not change. The follow-up review's other fixes (no-crew minutes clipped to their overlap) touch few alarms.

Over 60 runs (3 traffic levels × 20 seeds × 2 days), 37,392 alarms fired. 14,688 of them (39%) end at a disruption and are scored; the other 61% end at a machine that was just busy, and every percentage below is of the scored share. Median 4 ms per trace, 95th percentile 16 ms. The trace names 2.2 causes on average (never more than 3); precision 52%.

| | Alarms scored | Graph, live: top cause | Baseline: dependency walk | Baseline: nearest stopped machine | Baseline: most recent stoppage | Graph, live: within its 3 causes | Graph, after the shift: within its 3 causes |
|---|---|---|---|---|---|---|---|
| grounded | 4429 | 85% | 80% | 53% | 9% | 94% | 90% |
| overlap | 4881 | 85% | 78% | 53% | 6% | 94% | 91% |
| heavy | 5378 | 84% | 79% | 51% | 5% | 94% | 89% |
| **All** | 14688 | 85% | 79% | 52% | 6% | 94% | 90% |
| Alarm machine itself stopped (1 hop) | 2804 | 94% | 95% | 97% | 7% | 96% | 99% |
| Cause 2 hops away | 10815 | 85% | 80% | 45% | 6% | 94% | 95% |
| Cause 3 or more hops away | 1069 | 60% | 26% | 5% | 4% | 85% | 12% |
| Cause: breakdown | 7963 | 90% | 84% | 58% | 6% | 97% | 89% |
| Cause: handover | 3690 | 71% | 64% | 35% | 6% | 87% | 86% |
| Cause: late vessel | 55 | 80% | 0% | 0% | 0% | 93% | 75% |
| Cause: nocrew | 430 | 96% | 58% | 51% | 0% | 99% | 96% |
| Cause: refuel | 1701 | 85% | 88% | 51% | 9% | 95% | 94% |
| Cause: twistlock | 396 | 79% | 87% | 87% | 11% | 79% | 99% |
| Cause: weather | 453 | 95% | 98% | 69% | 6% | 100% | 100% |
| Alarm: equipment_idle | 1985 | 85% | 70% | 62% | 6% | 95% | 77% |
| Alarm: order_overdue | 9107 | 87% | 87% | 48% | 7% | 94% | 98% |
| Alarm: qc_starved | 1745 | 71% | 40% | 24% | 5% | 92% | 60% |
| Alarm: vessel_at_risk | 560 | 63% | 56% | 69% | 6% | 85% | 79% |
| Alarm: yard_hotspot | 1205 | 100% | 98% | 98% | 6% | 100% | 100% |
| Alarm: yard_productivity | 86 | 73% | 98% | 98% | 21% | 97% | 97% |

**Holdout, seeds 21 to 40** (never used for tuning; [scoring-holdout.json](scoring-holdout.json)): 36,462 alarms, 14,609 scored. Top cause: graph 85%, dependency walk 79%, nearest stopped machine 52%, most recent 6%. Within its 3 causes 94% live, 90% after the shift; precision 52%. Three or more hops away: graph 58%, dependency walk 22%, nearest 7%. The holdout is within a few points of the tuning seeds everywhere, so the rules are not fitted to seeds 1 to 20.

**What it says.**

- **One guess each, the graph's top cause is right 85% of the time, the dependency walk 79%** (85% against 79% on the holdout). Both beat a dashboard (nearest stopped machine 52%, most recent stoppage 6%). Plain code that follows work orders and equipment assignments is a strong rule for the common case, and still wins where the cause sits on the alarm's own machine or one assignment away: refuels 88% against 85%, jammed twistlocks 87% against 79%, weather 98% against 95%, yard productivity alarms 98% against 73%. On overdue orders the two tie (87%).
- **The graph wins where the dependency is not in any one table.** Causes three or more machines away: 60% against 26% (58% against 22% on the holdout). Starved QCs 71% against 40%, idle QCs 85% against 70%, RTGs without a gang 96% against 58%, late vessels 80% against 0%, shift handovers 71% against 64%. Those need the chain to be followed through time (a truck that waited for an RTG that was covering for another block's missing gang; a truck waiting for boxes still aboard a late vessel), which is what the path query over waits does.
- **Vessels at risk are the weakest alarm for the graph's top choice** (63%, where the nearest stopped machine gets 69%): a vessel is held up by several QCs at once, and the right one is among the graph's causes 85% of the time.
- **Within its 3 causes the graph finds 94%** (precision 52%). That is how an operator reads a trace, but it is three guesses against one, so it is not the headline.
- **After the shift, long chains collapse (12%, also 12% on the holdout).** Once a wait finishes, the rule that links it to the truck that finally came replaces the link to the machine that held it then. See *Limits*.
- **Jammed twistlocks** go the other way (79% live, 99% after); why is not yet investigated.

## What the scoring changed

The first run (one seed per traffic level, 434 alarms) found these weak spots, and fixing them is what the scoring was for. The figures are from that run:

- **Vessel alarms** (23% found). The trace of a vessel-at-risk alarm started from the QCs that had made moves on the vessel in the last hour, so a QC that had broken down before making any was left out. It now starts from the QCs at the vessel's berth (and any other QC that worked it), slowest first: 100% on that run (59% over all 60 runs now that each vessel episode counts once, where the nearest-machine baseline gets 69%).
- **Starved QCs** (63% found live, 4% after the shift). A QC waiting for a truck was linked to the truck that finally came. If a truck of its pool was broken down the whole time, the graph only said so while the wait was still open. A new rule, `pool truck down`, keeps that link once the wait is over.
- **Alarm machine itself stopped**: 68% to 98%, as a consequence of the vessel fix.

Over one seed per traffic level these took the graph from 84% to 93% (live) and from 72% to 90% (after the shift), against 60% for the best baseline.

## Limits

- The answer key is the simulator's chain at the instant the alarm fired. For a QC waiting for a truck it is the truck the simulator expected next, which is a guess; the graph links the truck that actually came, and the trucks of its pool that were down.
- Chains of three or more machines are rare (about 7% of scored alarms) and the hardest: the trace stops expanding at 40 nodes and five branches per machine.
- Alarms whose chain ends at a busy machine (contention) are not scored: there is no injected disruption to find. The trace names the busy machine and how many others queued for it. That is about three alarms in five, so every percentage here is of the two in five that end at a disruption, not of all alarms.
- **After the shift, long chains get worse** (18% at three hops or more after the shift, against 45% live). Once a wait finishes, the finished-wait rules link it to the machine that finally served the order, and that replaces the open-wait link to the machine that was holding it at the time. So the explanation can get worse as more is known. The fix is to keep time-bounded "was blocked by" observations as they are made, apart from "who served this order", and have the history trace walk those. Not done before the hackathon.
- **Validation against a world we built.** The simulator gives clean identities, work orders and status messages. Robustness to missing or late events, wrong assignments and clock skew is not shown yet; a noisy-ingestion run (drop and delay a share of the facts the export writes) and an incident reviewed by someone from a terminal are the next steps.
