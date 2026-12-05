// Example queries for the Graph query tab. $now is always the current simulation time; $eq, $visit and $box
// are filled from the selection (or a sensible default) when an example is picked.

export interface Example {
  group: 'Vessel' | 'Container' | 'Equipment' | 'Terminal' | 'Retrieval and memory';
  title: string;
  cypher: string;
  params: ('eq' | 'visit' | 'box')[];
}

import { costParams } from './cost.ts';

// Cost per hour of a machine held up or standing (labour, fuel/power, and for a QC the moves it should have
// made at the cost per move), written into the queries as numbers. See cost.ts and docs/costs.md.
// A machine without a crew costs nothing to stand (nobody is paid); its cost is in the waits it causes.
const C = costParams();
const perHour = (x: string) => `CASE WHEN '${'QC'}' IN labels(${x}) THEN ${C.perHourQC.toFixed(2)} WHEN 'RTG' IN labels(${x}) THEN ${C.perHourRTG.toFixed(2)} ELSE ${C.perHourTruck.toFixed(2)} END`;

export const EXAMPLES: Example[] = [
  {
    group: 'Vessel',
    title: 'Vessel visit: plan against actual',
    params: ['visit'],
    cypher: `MATCH (v:VesselVisit {id: $visit})-[:OF_SERVICE]->(s:Service)
RETURN v.id AS visit, v.vessel AS vessel, s.name AS service, v.state AS state, v.plannedArrival AS planned,
       v.delayH AS delayH, v.overdueH AS overdueSoFarH, round((v.berthedAt - v.arrivedAt) / 360.0) / 10 AS anchorageH,
       v.dischargeDone + '/' + v.plannedDischarge AS discharged, v.loadDone + '/' + v.plannedLoad AS loaded, v.rolled AS rolled`,
  },
  {
    group: 'Vessel',
    title: 'Vessel visit: what held up its QCs and their trucks',
    params: ['visit'],
    cypher: `MATCH (v:VesselVisit {id: $visit})-[:AT_BERTH]->(:Berth)<-[:AT_BERTH]-(q:QC)
OPTIONAL MATCH (t:Truck)-[:WORKS_FOR]->(q)
WITH v, collect(DISTINCT q) + collect(DISTINCT t) AS crew
UNWIND crew AS e
MATCH (e)-[w:WAITED_FOR]->(x)
WHERE w.start >= v.berthedAt AND (v.departedAt IS NULL OR w.end <= v.departedAt)
RETURN e.kind AS who, w.reason AS reason, labels(x)[-1] AS waitedFor, count(*) AS waits, round(sum(w.durationS) / 60.0) AS minutes
ORDER BY minutes DESC LIMIT 15`,
  },
  {
    group: 'Vessel',
    title: 'Vessel visit: QC moves per hour while alongside',
    params: ['visit'],
    cypher: `MATCH (v:VesselVisit {id: $visit})<-[:FOR_VISIT]-(o:WorkOrder)-[l:LEG]->(q:QC)
WITH v, q, count(l) AS moves, min(l.start) AS first, max(l.end) AS last
RETURN q.id AS qc, moves, round(moves * 3600.0 / (last - first)) AS movesPerHour, round((last - first) / 360.0) / 10 AS hours
ORDER BY qc`,
  },
  {
    group: 'Container',
    title: 'Container: its journey, leg by leg',
    params: ['box'],
    cypher: `MATCH (c:Container {id: $box})<-[:MOVES]-(o:WorkOrder)-[l:LEG]->(e:Equipment)
RETURN o.id AS order, o.kind AS kind, l.seq AS seq, l.step AS step, e.id AS equipment, l.block AS block,
       l.start AS start, round(l.durationS / 6.0) / 10 AS minutes, o.overdue AS overdue
ORDER BY o.created, l.seq`,
  },
  {
    group: 'Container',
    title: 'Container: where from, where to, rolled?',
    params: ['box'],
    cypher: `MATCH (c:Container {id: $box})
OPTIONAL MATCH (c)-[:ARRIVED_ON]->(a:VesselVisit)
OPTIONAL MATCH (c)-[:DEPARTS_ON]->(d:VesselVisit)
OPTIONAL MATCH (c)-[r:ROLLED_FROM]->(missed:VesselVisit)
OPTIONAL MATCH (c)-[:IN_BLOCK]->(b:YardBlock)
RETURN c.id AS box, c.loc AS location, b.id AS block, a.id AS arrivedOn, d.id AS departsOn, missed.id AS rolledFrom, missed.delayH AS missedVesselDelayH`,
  },
  {
    group: 'Equipment',
    title: 'Trucks: queueing vs. machine not there, last 6 hours',
    params: [],
    cypher: `MATCH (t:Truck)-[w:WAITED_ON]->()
WHERE w.end > $now - 21600 AND (w.on = 'RTG' OR w.on = 'QC')
RETURN w.on AS waitedOn,
       CASE w.presence WHEN 'queue' THEN 'queueing (machine there, serving another truck)' ELSE 'machine not there or stopped' END AS how,
       count(*) AS waits, round(sum(w.durationS) / 60.0) AS minutes, round(avg(w.durationS) / 6.0) / 10 AS avgMin
ORDER BY minutes DESC`,
  },
  {
    group: 'Equipment',
    title: 'Equipment: waits and stoppages in the last hour',
    params: ['eq'],
    cypher: `MATCH (e:Equipment {id: $eq})-[w:WAITED_FOR]->(x)
WHERE w.end > $now - 3600
RETURN 'wait' AS what, w.reason AS reason, x.id AS on, w.start AS start, round(w.durationS / 6.0) / 10 AS minutes
UNION ALL
MATCH (e:Equipment {id: $eq})-[:HAD]->(s:Stoppage)
WHERE coalesce(s.end, $now) > $now - 3600
RETURN s.kind AS what, CASE WHEN s.ongoing THEN 'ongoing' ELSE 'done' END AS reason, s.id AS on, s.start AS start,
       round((coalesce(s.end, $now) - s.start) / 6.0) / 10 AS minutes`,
  },
  {
    group: 'Equipment',
    title: 'Equipment: moves finished per hour today',
    params: ['eq'],
    cypher: `MATCH (o:WorkOrder)-[l:LEG]->(e:Equipment {id: $eq})
WHERE l.end > $now - 86400
WITH toInteger(l.end / 3600) AS hour, count(*) AS moves, round(avg(l.durationS)) AS avgSeconds
RETURN hour % 24 AS hourOfDay, moves, avgSeconds
ORDER BY hour`,
  },
  {
    group: 'Equipment',
    title: 'Equipment: who waited for it, and how long',
    params: ['eq'],
    cypher: `MATCH (other:Equipment)-[w:WAITED_FOR]->(e:Equipment {id: $eq})
WHERE w.end > $now - 6 * 3600
RETURN other.id AS waiting, w.reason AS reason, count(*) AS times, round(sum(w.durationS) / 60.0) AS minutes
ORDER BY minutes DESC LIMIT 20`,
  },
  {
    group: 'Equipment',
    title: 'Equipment: impact of its stoppage (who it holds up, two steps out)',
    params: ['eq'],
    cypher: `MATCH (e:Equipment {id: $eq})-[:HAD]->(s:Stoppage)
WITH e, s ORDER BY s.start DESC LIMIT 1
MATCH (a:Equipment)-[w:WAITED_FOR|WAITING_FOR]->(e)
WHERE coalesce(w.end, $now) > s.start
OPTIONAL MATCH (b:Equipment)-[w2:WAITED_FOR|WAITING_FOR]->(a)
WHERE coalesce(w2.end, $now) > s.start
RETURN s.id AS stoppage, s.kind AS kind, a.id AS heldUp, a.state AS nowState, type(w) AS how,
       round(sum(DISTINCT coalesce(w.durationS, $now - w.since)) / 60.0) AS minutes, collect(DISTINCT b.id) AS heldUpInTurn
ORDER BY minutes DESC`,
  },
  {
    group: 'Equipment',
    title: 'RTG: boxes still to load from its blocks, by vessel',
    params: ['eq'],
    cypher: `MATCH (g:RTG {id: $eq})-[:ASSIGNED_TO]->(b:YardBlock)<-[:IN_BLOCK]-(c:Container {loc: 'yard'})-[:DEPARTS_ON]->(v:VesselVisit)
WHERE v.state <> 'gone'
RETURN v.id AS visit, v.vessel AS vessel, v.state AS state, v.cutoff AS cutoff, count(c) AS boxes, collect(DISTINCT b.id) AS blocks
ORDER BY cutoff`,
  },
  {
    group: 'Equipment',
    title: 'Equipment: what was observed about its waits (facts only)',
    params: ['eq'],
    cypher: `MATCH (e:Equipment {id: $eq})-[w:WAITED_ON]->(t)
WHERE w.end > $now - 3600
RETURN w.start AS start, round(w.durationS / 6.0) / 10 AS minutes, w.reason AS status, w.on AS waitsForA, w.place AS place, t.id AS onJob, w.inferred AS linked
ORDER BY start`,
  },
  {
    group: 'Equipment',
    title: 'Equipment: who it waited for (inferred), and by which rule',
    params: ['eq'],
    cypher: `MATCH (e:Equipment {id: $eq})-[w:WAITED_FOR]->(x)
WHERE w.end > $now - 6 * 3600
RETURN x.id AS blocker, labels(x)[-1] AS kind, w.rule AS rule, count(*) AS waits, round(sum(w.durationS) / 60.0) AS minutes
ORDER BY minutes DESC`,
  },
  {
    group: 'Terminal',
    title: 'Who is waiting on whom right now',
    params: [],
    cypher: `MATCH (e:Equipment)-[w:WAITING_FOR]->(x)
RETURN e.id AS waiting, w.reason AS reason, x.id AS on, labels(x)[-1] AS onKind, x.state AS theirState, round(($now - w.since) / 60.0) AS minutes
ORDER BY minutes DESC`,
  },
  {
    group: 'Terminal',
    title: 'How the graph inferred who waited for whom, last 6 hours',
    params: [],
    cypher: `MATCH (e:Equipment)-[w:WAITED_FOR]->(x)
WHERE w.end > $now - 6 * 3600
RETURN w.rule AS rule, labels(e)[-1] AS waiter, labels(x)[-1] AS blocker, count(*) AS waits, round(sum(w.durationS) / 60.0) AS minutes
ORDER BY minutes DESC`,
  },
  {
    group: 'Terminal',
    title: 'What delays cost: stoppages by root cause, last 24 h (US$)',
    params: [],
    cypher: `MATCH (e:Equipment)-[:HAD]->(s:Stoppage)
WHERE coalesce(s.end, $now) > $now - 86400
WITH e, s, (coalesce(s.end, $now) - s.start) / 3600.0 AS h
OPTIONAL MATCH (other:Equipment)-[w:WAITED_FOR]->(e)
WHERE w.start < coalesce(s.end, $now) AND w.end > s.start AND w.rule <> 'pool truck down'
WITH e, s, h, sum(w.durationS / 3600.0 * (${perHour('other')})) AS heldUpCost, count(DISTINCT other) AS heldUp
WITH s.kind AS kind, count(s) AS stoppages, round(sum(h)) AS hoursStood, sum(heldUp) AS machinesHeldUp,
     round(sum(CASE WHEN s.kind = 'nocrew' THEN 0 ELSE h * (${perHour('e')}) END)) AS standingCost, round(sum(heldUpCost)) AS heldUpCost
RETURN kind, stoppages, hoursStood, machinesHeldUp, standingCost, heldUpCost, standingCost + heldUpCost AS totalCost
ORDER BY totalCost DESC`,
  },
  {
    group: 'Terminal',
    title: 'Breakdowns ranked by the waiting they caused',
    params: [],
    cypher: `MATCH (e:Equipment)-[:HAD]->(s:Breakdown)
OPTIONAL MATCH (other:Equipment)-[w:WAITED_FOR]->(e)
WHERE w.start < coalesce(s.end, $now) AND w.end > s.start
RETURN s.id AS breakdown, e.id AS equipment, s.start AS start, round((coalesce(s.end, $now) - s.start) / 60.0) AS repairMin,
       count(DISTINCT other) AS machinesHeldUp, round(coalesce(sum(w.durationS), 0) / 60.0) AS minutesLostDownstream
ORDER BY minutesLostDownstream DESC LIMIT 15`,
  },
  {
    group: 'Terminal',
    title: 'Late vessels: trucks waiting for boxes they bring',
    params: [],
    cypher: `MATCH (t:Truck)-[w:WAITED_FOR|WAITING_FOR]->(v:VesselVisit)
RETURN v.id AS vessel, v.state AS state, v.delayH AS delayH, v.overdueH AS overdueSoFarH,
       count(*) AS waits, round(sum(coalesce(w.durationS, $now - w.since)) / 60.0) AS truckMinutes
ORDER BY truckMinutes DESC`,
  },
  {
    group: 'Terminal',
    title: 'Rolled boxes: which vessel they missed and why',
    params: [],
    cypher: `MATCH (c:Container)-[r:ROLLED_FROM]->(missed:VesselVisit)
OPTIONAL MATCH (c)-[:ARRIVED_ON]->(feeder:VesselVisit)
RETURN missed.id AS missed, feeder.id AS cameOn, feeder.delayH AS feederDelayH, count(*) AS boxes
ORDER BY boxes DESC`,
  },
  {
    group: 'Terminal',
    title: 'Yard: truck minutes waiting for an RTG per block, last 6 h',
    params: [],
    cypher: `MATCH (t:Truck)-[w:WAITED_FOR]->(g:RTG)
WHERE w.end > $now - 6 * 3600 AND w.block IS NOT NULL
RETURN w.block AS block, g.id AS rtg, count(*) AS waits, round(sum(w.durationS) / 60.0) AS truckMinutes
ORDER BY truckMinutes DESC LIMIT 15`,
  },
  {
    group: 'Terminal',
    title: 'Yard clashes: blocks where trucks for two or more vessels waited in the same hour, last 12 h',
    params: [],
    cypher: `MATCH (t:Truck)-[w:WAITED_ON]->(o:WorkOrder)-[:FOR_VISIT]->(v)
WHERE w.on = 'RTG' AND w.end > $now - 12 * 3600
WITH w.place AS block, toInteger(w.start / 3600) AS h, v.id AS vessel, o.kind AS kind, count(DISTINCT t) AS trucks, sum(w.durationS) / 60.0 AS m
WITH block, h, collect(vessel + ' ' + kind + ': ' + toString(trucks) + ' trucks, ' + toString(toInteger(round(m))) + ' min') AS byVessel, count(DISTINCT vessel) AS vessels, sum(m) AS total
WHERE vessels > 1
OPTIONAL MATCH (g:RTG)-[:COVERS]->(:YardBlock {id: block})
RETURN block, collect(g.id) AS rtgNow, h * 3600 AS start, vessels, byVessel, toInteger(round(total)) AS truckMinutes
ORDER BY truckMinutes DESC LIMIT 15`,
  },
  {
    group: 'Terminal',
    title: 'Crew per shift against truck minutes waiting for RTGs',
    params: [],
    cypher: `MATCH (s:Shift)
OPTIONAL MATCH (t:Truck)-[w:WAITED_FOR]->(:RTG) WHERE w.start >= s.start AND w.start < s.end
WITH s, count(w) AS waits, round(coalesce(sum(w.durationS), 0) / 60.0) AS truckMinutes
OPTIONAL MATCH (:Equipment)-[:HAD]->(n:NoCrew)-[:IN_SHIFT]->(s)
RETURN s.n AS n, s.id AS shift, s.time AS start, s.gangsOrdered AS gangsOrdered, s.gangsPresent AS gangsPresent,
       s.driversPresent + '/' + s.driversOrdered AS drivers, count(n) AS noCrewStops, waits, truckMinutes
ORDER BY n DESC LIMIT 12`,
  },
  {
    group: 'Terminal',
    title: 'Blocks covered by another RTG right now (its own has no gang)',
    params: [],
    cypher: `MATCH (g:RTG)-[:COVERS]->(b:YardBlock)<-[:ASSIGNED_TO]-(home:RTG)
WHERE g <> home
OPTIONAL MATCH (home)-[:HAD]->(n:NoCrew {ongoing: true})
RETURN b.id AS block, home.id AS ownRtg, n.cause AS why, g.id AS coveredBy, g.state AS coverState
ORDER BY block`,
  },
  {
    group: 'Terminal',
    title: 'Orders over the limit by step (where the time goes)',
    params: [],
    cypher: `MATCH (o:WorkOrder {overdue: true})-[l:LEG]->(e)
WHERE o.completed > $now - 6 * 3600
RETURN o.kind AS kind, l.step AS step, count(*) AS legs, round(avg(l.durationS)) AS avgSeconds, max(l.durationS) AS maxSeconds
ORDER BY kind, avgSeconds DESC`,
  },
  {
    group: 'Retrieval and memory',
    title: 'Like this before: incidents similar to its latest stoppage (vector search)',
    params: ['eq'],
    cypher: `// The latest breakdown or refuel of $eq (or, if it has none, the costliest one so far)
MATCH (me:Incident)
WITH me ORDER BY CASE WHEN me.machine = $eq THEN 0 ELSE 1 END, CASE WHEN me.machine = $eq THEN -me.start ELSE -me.minutesHeld END LIMIT 1
MATCH (i:Incident)
SEARCH i IN (VECTOR INDEX incident_sig FOR me.sig LIMIT 10) SCORE AS similarity
WHERE i.id <> me.id
RETURN me.summary AS thisOne, i.summary AS before, i.start AS start, round(similarity * 1000) / 1000.0 AS similarity`,
  },
  {
    group: 'Retrieval and memory',
    title: 'Hybrid: incidents like the costliest one that also slowed a vessel, and its service',
    params: [],
    cypher: `MATCH (worst:Incident)
WITH worst ORDER BY worst.minutesHeld DESC LIMIT 1
MATCH (i:Incident)
SEARCH i IN (VECTOR INDEX incident_sig FOR worst.sig LIMIT 30) SCORE AS similarity
WHERE i.id <> worst.id
MATCH (i)-[:DELAYED]->(v:VesselVisit)-[:OF_SERVICE]->(s:Service)
OPTIONAL MATCH (i)-[:AT_BLOCK]->(b:YardBlock)
RETURN worst.summary AS costliest, i.summary AS similar, collect(DISTINCT v.id + ' (' + s.name + ')') AS vessels,
       collect(DISTINCT b.id) AS blocks, round(similarity * 1000) / 1000.0 AS similarity
ORDER BY similarity DESC LIMIT 8`,
  },
  {
    group: 'Retrieval and memory',
    title: 'Full-text search over incidents, explanations and alarms',
    params: [],
    cypher: `MATCH (n)
SEARCH n IN (FULLTEXT INDEX memory_text FOR 'spreader fault' LIMIT 15) SCORE AS score
RETURN labels(n)[0] AS kind, n.id AS id, coalesce(n.summary, n.text) AS text, round(score * 100) / 100.0 AS score`,
  },
  {
    group: 'Retrieval and memory',
    title: 'What the agent concluded: saved explanations and what they blame',
    params: [],
    cypher: `MATCH (x:Explanation)
OPTIONAL MATCH (x)-[:EXPLAINS]->(t)
OPTIONAL MATCH (x)-[b:BLAMES]->(c)
RETURN x.at AS at, x.time AS written, x.about AS about, x.text AS explanation, x.recommendations AS recommended,
       collect(DISTINCT labels(c)[-1] + ' ' + c.id + ' (' + toString(b.minutes) + ' min)') AS blames
ORDER BY at DESC LIMIT 20`,
  },
  {
    group: 'Terminal',
    title: 'Schema: labels and counts',
    params: [],
    cypher: `MATCH (n) RETURN labels(n) AS labels, count(*) AS nodes ORDER BY nodes DESC`,
  },
];
