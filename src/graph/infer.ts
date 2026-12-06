// Inferring "who waited for whom" in the graph.
//
// The export writes only what a terminal operating system observes about a wait (WaitFact in model.ts):
// the machine, when, its status text, what kind of machine it waits for, where (the QC it queues at, the
// yard block it stands at) and the work order it is on. It never writes which machine was to blame. The
// statements below derive the causal edges from those facts and the rest of the graph:
//
//   same work order      a QC waiting for a truck waited for the truck that did the truck leg of that order;
//                        a truck waiting at a block waited for the RTG that did the RTG leg of its order
//   queued at the QC     a truck queueing at a QC waited for that QC
//   RTG of the block     (waits still open) a truck at a block waits for the RTG assigned to it
//   pool truck down      a QC that waited for a truck also waited for the trucks of its pool that were stopped
//                        through the whole wait (another truck ended the wait, but the pool was one short)
//   its trucks held up   (waits still open) a QC waits for the trucks of its pool that are stopped or
//                        waiting elsewhere, or if none are, for those still on their way
//   inbound cargo        a truck with nothing to load waits for the vessel that brings most of the boxes still
//                        missing from the yard: box -[:DEPARTS_ON]-> this vessel, box -[:ARRIVED_ON]-> the
//                        other, whose discharge had not finished when the wait began (two hops)
//   yard full            a truck that found no free slot
//
// Each derived edge is (:Equipment)-[:WAITED_FOR|WAITING_FOR {inferred: true, rule}]->(blocker), the same
// edges the path queries in paths.ts walk. Finished waits whose partner has not finished its leg yet are
// tried again when that leg is written: the export passes the work orders that got new facts.

import type { Statement } from './export.ts';

const copy = `start: w.start, end: w.end, durationS: w.durationS, reason: w.reason, presence: w.presence, shift: w.shift, block: w.block, inferred: true`;
const copyLive = `since: w.since, reason: w.reason, presence: w.presence, inferred: true`;

/** Finished waits on the work orders in $orders that have no inferred edge yet. */
export function inferByOrder(orders: string[]): Statement[] {
  return [
    {
      // Before the truck that came is linked: the trucks of the QC's pool that were stopped through the whole
      // wait (broken, refuelling, no driver...) held it up too, though another truck ended the wait.
      label: 'infer waits (QC pool truck down)',
      params: { orders },
      cypher: `UNWIND $orders AS oid
MATCH (o:WorkOrder {id: oid})<-[w:WAITED_ON]-(q)
WHERE w.inferred IS NULL AND w.pool IS NULL AND w.on = 'Truck' AND q.kind = 'QC'
SET w.pool = true
WITH q, w
MATCH (t)-[:WORKS_FOR]->(q)
MATCH (t)-[:HAD]->(s) WHERE s.start <= w.start AND (s.ongoing OR s.end >= w.end)
WITH DISTINCT q, w, t
CREATE (q)-[:WAITED_FOR {${copy}, rule: 'pool truck down'}]->(t)`,
    },
    {
      label: 'infer waits (same work order)',
      params: { orders },
      cypher: `UNWIND $orders AS oid
MATCH (o:WorkOrder {id: oid})<-[w:WAITED_ON]-(e)
WHERE w.inferred IS NULL AND (w.on = 'Truck' OR w.on = 'RTG')
MATCH (o)-[:LEG]->(x:Equipment) WHERE x.kind = w.on
CREATE (e)-[:WAITED_FOR {${copy}, rule: 'same work order'}]->(x)
SET w.inferred = true`,
    },
    {
      label: 'infer waits (QC queue)',
      params: { orders },
      cypher: `UNWIND $orders AS oid
MATCH (o:WorkOrder {id: oid})<-[w:WAITED_ON]-(e)
WHERE w.inferred IS NULL AND w.on = 'QC'
MATCH (x:QC {id: w.place})
CREATE (e)-[:WAITED_FOR {${copy}, rule: 'queued at the QC'}]->(x)
SET w.inferred = true`,
    },
    {
      label: 'infer waits (yard full)',
      params: { orders },
      cypher: `UNWIND $orders AS oid
MATCH (o:WorkOrder {id: oid})<-[w:WAITED_ON]-(e)
WHERE w.inferred IS NULL AND w.on = 'Yard'
MATCH (x:Cause {id: 'yard full'})
CREATE (e)-[:WAITED_FOR {${copy}, rule: 'yard full'}]->(x)
SET w.inferred = true`,
    },
  ];
}

/** Which inbound vessel a truck waiting to load for vessel v is really waiting for (two hops through the boxes). */
// No labels on the far side of these hops: relate is much faster without them (about 30x here).
const inbound = (since: string) => `MATCH (v)<-[:DEPARTS_ON]-(c)-[:ARRIVED_ON]->(u)
OPTIONAL MATCH (c)<-[:MOVES]-(d) WHERE d.kind = 'discharge'
WITH e, w, u, c, d WHERE d IS NULL OR d.completed IS NULL OR d.completed > ${since}
WITH e, w, u, count(DISTINCT c) AS boxes ORDER BY boxes DESC
WITH e, w, collect({u: u, boxes: boxes})[0] AS top
WITH e, w, top.u AS u, top.boxes AS boxes WHERE u IS NOT NULL`;

/** Finished waits without a work order: trucks waiting for cargo, and the odd truck that queued at a QC with no job. */
export function inferOrderless(rows: { eq: string; start: number; visit: string | null; place: string | null }[]): Statement[] {
  const vessel = rows.filter((r) => r.visit);
  const qc = rows.filter((r) => !r.visit && r.place);
  const out: Statement[] = [];
  if (vessel.length)
    out.push({
      label: 'infer waits (inbound cargo, two hops)',
      params: { rows: vessel },
      cypher: `UNWIND $rows AS r
MATCH (e:Equipment {id: r.eq})-[w:WAITED_ON]->(v:VesselVisit {id: r.visit})
WHERE w.start = r.start AND w.inferred IS NULL
${inbound('w.start')}
CREATE (e)-[:WAITED_FOR {${copy}, rule: 'inbound cargo', boxes: boxes}]->(u)
SET w.inferred = true`,
    });
  if (qc.length)
    out.push({
      label: 'infer waits (QC queue, no job yet)',
      params: { rows: qc },
      cypher: `UNWIND $rows AS r
MATCH (e:Equipment {id: r.eq})-[w:WAITED_ON]->(q:QC {id: r.place})
WHERE w.start = r.start AND w.inferred IS NULL AND q <> e
CREATE (e)-[:WAITED_FOR {${copy}, rule: 'queued at the QC'}]->(q)
SET w.inferred = true`,
    });
  return out;
}

/** Waits still open: WAITING_ON facts become WAITING_FOR edges (both are rewritten at every sync). */
export function inferLive(): Statement[] {
  const stalled = "['waiting', 'broken', 'refuel', 'handover', 'stopped']";
  return [
    {
      label: 'infer open waits (QC queue)',
      params: {},
      cypher: `MATCH (e:Equipment)-[w:WAITING_ON {on: 'QC'}]->()
MATCH (q:QC {id: w.place}) WHERE q <> e
CREATE (e)-[:WAITING_FOR {${copyLive}, rule: 'queued at the QC'}]->(q)`,
    },
    {
      label: 'infer open waits (RTG of the block)',
      params: {},
      cypher: `MATCH (e:Equipment)-[w:WAITING_ON {on: 'RTG'}]->()
MATCH (g:RTG)-[:COVERS]->(:YardBlock {id: w.place})
CREATE (e)-[:WAITING_FOR {${copyLive}, rule: 'RTG of the block'}]->(g)`,
    },
    {
      label: 'infer open waits (QC waiting for its trucks)',
      params: {},
      cypher: `MATCH (q:QC)-[w:WAITING_ON {on: 'Truck'}]->()
MATCH (t:Truck)-[:WORKS_FOR]->(q)
WHERE t.state <> 'idle' AND NOT EXISTS { MATCH (t)-[x:WAITING_ON]->() WHERE x.on = 'QC' AND x.place = q.id }
WITH q, w, collect(t) AS pool
WITH q, w, CASE WHEN any(t IN pool WHERE t.state IN ${stalled}) THEN [t IN pool WHERE t.state IN ${stalled}] ELSE pool END AS pool
UNWIND pool AS t
CREATE (q)-[:WAITING_FOR {${copyLive}, rule: CASE WHEN t.state IN ${stalled} THEN 'its trucks held up' ELSE 'its trucks on their way' END}]->(t)`,
    },
    {
      label: 'infer open waits (inbound cargo, two hops)',
      params: {},
      cypher: `MATCH (e:Equipment)-[w:WAITING_ON {on: 'Vessel'}]->(v:VesselVisit)
${inbound('w.since')}
CREATE (e)-[:WAITING_FOR {${copyLive}, rule: 'inbound cargo', boxes: boxes}]->(u)`,
    },
    {
      label: 'infer open waits (yard full)',
      params: {},
      cypher: `MATCH (e:Equipment)-[w:WAITING_ON {on: 'Yard'}]->()
MATCH (c:Cause {id: 'yard full'})
CREATE (e)-[:WAITING_FOR {${copyLive}, rule: 'yard full'}]->(c)`,
    },
  ];
}
