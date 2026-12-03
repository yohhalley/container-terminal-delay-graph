# Does the graph find the right root cause?

The simulator knows exactly what went wrong; the graph is never told. This page measures how often the graph's delay trace names the disruption that really caused an alarm, over three scenarios and 20 seeds each, against two baselines that do not use the graph. Run it with `npm run score` (about 20 minutes); it writes every case to [scoring.json](scoring.json).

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

RESULTS

## What the scoring changed

The first run found three weak spots, and fixing them is what the scoring was for:

- **Vessel alarms** (23% found). The trace of a vessel-at-risk alarm started from the QCs that had made moves on the vessel in the last hour, so a QC that had broken down before making any was left out. It now starts from the QCs at the vessel's berth (and any other QC that worked it), slowest first: 100%.
- **Starved QCs** (63% found live, 4% after the shift). A QC waiting for a truck was linked to the truck that finally came. If a truck of its pool was broken down the whole time, the graph only said so while the wait was still open. A new rule, `pool truck down`, keeps that link once the wait is over.
- **Alarm machine itself stopped**: 68% to 98%, as a consequence of the vessel fix.

Over one seed per scenario these took the graph from 84% to 93% (live) and from 72% to 90% (after the shift), against 60% for the best baseline.

## Limits

- The answer key is the simulator's chain at the instant the alarm fired. For a QC waiting for a truck it is the truck the simulator expected next, which is a guess; the graph links the truck that actually came, and the trucks of its pool that were down.
- Chains of three or more machines are rare (about 6% of scored alarms) and the hardest: the trace stops expanding at 40 nodes and five branches per machine.
- Alarms whose chain ends at a busy machine (contention) are not scored: there is no injected disruption to find. The trace names the busy machine and how many others queued for it.
