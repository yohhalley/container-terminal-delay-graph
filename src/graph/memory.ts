// Retrieval and agent memory on relate.
//
// Incidents. Every breakdown and refuel gets an (:Incident) node, kept up to date while it lasts and
// finished when it ends. It carries a one-line summary (full-text index) and a numeric signature (vector
// index): what stopped, for how long, at what hour, and how much it held up (trucks, QCs, minutes of
// waiting, vessels slowed). The signature is plain features, not a text embedding, so it needs no model
// and works offline in the browser. "Has this happened before?" is then one hybrid statement: vector
// search over the signatures, filtered through the graph (same block, same kind of machine) and joined to
// what the agent concluded about those incidents.
//
// Explanations. When the agent explains a delay it records an (:Explanation) node: its text and
// recommendations (full-text index), linked to the alarm, machine or vessel it explains (EXPLAINS) and to
// the root causes it blames (BLAMES). The sidecar keeps them in a relate file (data/agent-memory.rl), so they
// survive restarts, and the browser writes the same nodes into its own graph.

import type { Statement } from './export.ts';

export const SIG_DIMS = 12;

/**
 * Fault causes, chosen from the stoppage id so the simulation's random stream is untouched. Breakdowns depend
 * on the machine: a QC is electric and runs on rails (no engine, no tyres), a truck has no spreader or hoist,
 * an RTG is a diesel crane on rubber tyres.
 */
const BREAKDOWN: Record<string, string[]> = {
  QC: ['spreader fault', 'hydraulic leak', 'trolley drive fault', 'electrical fault', 'hoist system fault', 'hoist brake fault', 'spreader lock fault', 'sensor fault'],
  RTG: ['spreader fault', 'hydraulic leak', 'engine fault', 'electrical fault', 'tyre puncture', 'hoist brake fault', 'spreader lock fault', 'sensor fault'],
  TRUCK: ['engine fault', 'hydraulic leak', 'gearbox fault', 'electrical fault', 'tyre puncture', 'brake fault', 'fifth wheel fault', 'sensor fault'],
};
const CAUSES: Record<string, string[]> = {
  refuel: ['low fuel'],
  handover: ['shift change'],
};
export function stoppageCause(id: string, kind: string, eqKind = 'RTG'): string {
  const list = kind === 'breakdown' ? (BREAKDOWN[eqKind] ?? BREAKDOWN.RTG) : (CAUSES[kind] ?? ['unknown']);
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return list[h % list.length];
}

export function memoryIndexes(): Statement[] {
  return [
    { label: 'index Incident.id', cypher: 'CREATE INDEX incident_id IF NOT EXISTS FOR (n:Incident) ON (n.id)', params: {} },
    { label: 'index Explanation.id', cypher: 'CREATE INDEX explanation_id IF NOT EXISTS FOR (n:Explanation) ON (n.id)', params: {} },
    {
      label: 'vector index on incident signatures',
      cypher: `CREATE VECTOR INDEX incident_sig IF NOT EXISTS FOR (n:Incident) ON n.sig OPTIONS {indexConfig: {\`vector.dimensions\`: ${SIG_DIMS}, \`vector.similarity_function\`: 'cosine'}}`,
      params: {},
    },
    {
      label: 'full-text index on incidents, explanations and alarms',
      cypher: 'CREATE FULLTEXT INDEX memory_text IF NOT EXISTS FOR (n:Incident|Explanation|Alarm) ON EACH [n.summary, n.text]',
      params: {},
    },
  ];
}

const clipStart = 'CASE WHEN coalesce(w.start, w.since) > a THEN coalesce(w.start, w.since) ELSE a END';
const clipEnd = 'CASE WHEN coalesce(w.end, $now) < b THEN coalesce(w.end, $now) ELSE b END';

/**
 * Create or refresh the Incident of each stoppage in $rows ({id}). What it held up is read from the graph
 * itself: the direct waits on the machine (minutes), and who waited within two hops (the same path pattern
 * as the impact view), the QCs among them and the vessels those QCs worked meanwhile.
 */
export function incidentStatement(ids: string[], now: number): Statement {
  return {
    label: 'incidents (retrieval)',
    params: { rows: ids.map((id) => ({ id })), now },
    cypher: `UNWIND $rows AS r
MATCH (s:Stoppage {id: r.id})<-[:HAD]-(e)
WITH e, s, s.start AS a, coalesce(s.end, $now) AS b
OPTIONAL MATCH (h)-[w:WAITED_FOR|WAITING_FOR]->(e) WHERE coalesce(w.end, $now) > a AND coalesce(w.start, w.since) < b
WITH e, s, a, b, sum(CASE WHEN w IS NULL THEN 0 ELSE ${clipEnd} - ${clipStart} END) AS heldS
OPTIONAL MATCH (e) (()<-[w:WAITED_FOR|WAITING_FOR]-() WHERE coalesce(w.end, $now) > a AND coalesce(w.start, w.since) < b){1,2} (x:Equipment)
WITH e, s, a, b, heldS, collect(DISTINCT x) AS held
WITH e, s, a, b, heldS, [x IN held WHERE x:Truck] AS trucks, [x IN held WHERE x:QC] AS qcs
UNWIND (CASE WHEN size(qcs) = 0 THEN [null] ELSE qcs END) AS q
OPTIONAL MATCH (q)<-[l:LEG]-(o) WHERE l.end > a AND l.start < b
OPTIONAL MATCH (o)-[:FOR_VISIT]->(v)
WITH e, s, a, b, heldS, trucks, qcs, collect(DISTINCT v.id) AS vessels
OPTIONAL MATCH (e)-[:ASSIGNED_TO]->(blk)
WITH e, s, a, b, heldS, trucks, qcs, vessels, collect(DISTINCT blk) AS blocks,
     (b - a) / 60.0 AS durMin, ((a % 86400) / 3600.0) AS hour
MERGE (i:Incident {id: s.id})
SET i.kind = s.kind, i.cause = s.cause, i.machine = e.id, i.machineKind = e.kind, i.start = a, i.end = b, i.ongoing = s.ongoing,
    i.durationMin = toInteger(round(durMin)), i.trucksHeld = size(trucks), i.qcsHeld = size(qcs), i.minutesHeld = toInteger(round(heldS / 60.0)),
    i.vessels = vessels, i.blocks = [x IN blocks | x.id],
    i.summary = e.id + ' ' + s.kind + ' (' + s.cause + ')' +
      CASE WHEN size(blocks) > 0 THEN ' in ' + reduce(t = '', x IN blocks | t + CASE WHEN t = '' THEN '' ELSE ', ' END + x.id) ELSE '' END +
      ', ' + toString(toInteger(round(durMin))) + ' min' + CASE WHEN s.ongoing THEN ' so far' ELSE '' END +
      ', held ' + toString(size(trucks)) + ' trucks and ' + toString(size(qcs)) + ' QCs, ' + toString(toInteger(round(heldS / 60.0))) + ' machine-min of waiting' +
      CASE WHEN size(vessels) > 0 THEN ', slowing ' + reduce(t = '', x IN vessels | t + CASE WHEN t = '' THEN '' ELSE ', ' END + x) ELSE '' END,
    i.sig = vector([
      CASE WHEN s.kind = 'breakdown' THEN 1.0 ELSE 0.0 END,
      CASE WHEN s.kind = 'refuel' THEN 1.0 ELSE 0.0 END,
      CASE WHEN e:QC THEN 1.0 ELSE 0.0 END,
      CASE WHEN e:Truck THEN 1.0 ELSE 0.0 END,
      CASE WHEN e:RTG THEN 1.0 ELSE 0.0 END,
      durMin / 120.0,
      0.5 * sin(2 * pi() * hour / 24),
      0.5 * cos(2 * pi() * hour / 24),
      toFloat(size(trucks)) / 10.0,
      toFloat(size(qcs)) / 3.0,
      heldS / 60.0 / 300.0,
      toFloat(size(vessels)) / 2.0
    ], ${SIG_DIMS}, FLOAT32)
MERGE (i)-[:OF]->(s)
MERGE (i)-[:ON]->(e)
FOREACH (x IN blocks | MERGE (i)-[:AT_BLOCK]->(x))
WITH i, vessels
UNWIND (CASE WHEN size(vessels) = 0 THEN [null] ELSE vessels END) AS vid
OPTIONAL MATCH (v:VesselVisit {id: vid})
FOREACH (x IN CASE WHEN v IS NULL THEN [] ELSE [v] END | MERGE (i)-[:DELAYED]->(x))`,
  };
}

/** What the agent records when it explains a delay. Kept as plain data so it can be replayed into any graph. */
export interface ExplanationRecord {
  id: string;
  /** Simulation time it was written at, and the run it belongs to (seed/blocksPerRtg). */
  at: number;
  run: string;
  about: string;
  text: string;
  recommendations: string[];
  /** Ids of what it blames: stoppages, machines, vessel visits or causes. */
  blames: { id: string; minutes: number }[];
  question: string;
  /**
   * Checked against the deterministic trace when saved (see checkExplanation): true when the causes it blames,
   * and their minutes, match the trace of
   * what it explains, false when one is not, absent when there was nothing to check it against. The agent's
   * own words are a proposal; only a verified explanation is retrieved as advice without a warning.
   */
  verified?: boolean;
  /** What the check found, in a line. */
  check?: string;
}

/** What an explanation is checked against: the trace of what it explains, from buildTrace. */
export interface TraceCheck {
  /** The traced alarm or machine itself, which cannot be its own cause. */
  start: string;
  /** Minutes of the start's delay each trace node explains. */
  lostMin: Map<string, number>;
  /** The trace's root causes (the leaves it ranks). */
  roots: Set<string>;
}

/** The parts of a buildTrace result an explanation is checked against. */
export function traceCheckOf(tr: { nodes: { id: string; lostMin: number; depth: number }[]; roots: { id: string }[] }): TraceCheck {
  const start = tr.nodes.find((n) => n.depth === 0)?.id ?? '';
  return { start, lostMin: new Map(tr.nodes.map((n) => [n.id, n.lostMin])), roots: new Set(tr.roots.map((r) => r.id)) };
}

/**
 * Check an explanation's blamed causes against the trace of what it explains (follow-up review, 8 Dec: being a
 * trace node was too weak; blaming the traced crane itself passed). Each blamed id must be a node of the trace
 * other than the traced alarm or machine, on a chain that explains some of its delay; at least one must be a
 * root cause of the trace; and the minutes it is blamed for must not exceed what the trace attributes to it
 * (with a minute or 25% of slack for rounding). Recommendations are not checked.
 */
export function checkExplanation(blames: { id: string; minutes?: number }[], trace: TraceCheck | null): { verified?: boolean; check: string } {
  if (!trace) return { check: 'not checked: no trace for what it explains' };
  if (!blames.length) return { verified: false, check: 'blames nothing' };
  const key = (id: string) => (trace.lostMin.has(id) ? id : trace.lostMin.has(`${id}:late`) ? `${id}:late` : null);
  const problems: string[] = [];
  for (const b of blames) {
    const k = key(b.id);
    if (b.id === trace.start) problems.push(`${b.id} is what it explains, not a cause`);
    else if (!k) problems.push(`${b.id} is not in the trace`);
    else {
      const has = trace.lostMin.get(k) ?? 0;
      if (has <= 0) problems.push(`${b.id} explains none of the delay in the trace`);
      else if ((b.minutes ?? 0) > Math.max(has * 1.25, has + 1)) problems.push(`${b.id} blamed for ${Math.round(b.minutes!)} min, the trace gives it ${Math.round(has)}`);
    }
  }
  if (!problems.length && !blames.some((b) => { const k = key(b.id); return k !== null && trace.roots.has(k); })) problems.push('none of the causes it blames is a root cause of the trace');
  return problems.length
    ? { verified: false, check: problems.join('; ') }
    : { verified: true, check: `causes, minutes and a root match the trace (${blames.map((b) => b.id).join(', ')}); recommendations not checked` };
}

/** Write (or rewrite) explanations into a terminal graph and link them to what they explain and blame. */
export function explanationStatements(rows: ExplanationRecord[], time: (t: number) => string): Statement[] {
  if (!rows.length) return [];
  const data = rows.map((r) => ({ ...r, verified: r.verified ?? null, check: r.check ?? null, time: time(r.at), recText: r.recommendations.join(' · ') }));
  return [
    {
      label: 'agent explanations (memory)',
      params: { rows: data },
      cypher: `UNWIND $rows AS r
MERGE (x:Explanation {id: r.id})
SET x.at = r.at, x.time = r.time, x.run = r.run, x.about = r.about, x.question = r.question,
    x.verified = r.verified, x.check = r.check,
    x.text = r.text, x.recommendations = r.recommendations,
    x.summary = r.about + ': ' + r.text + CASE WHEN r.recText = '' THEN '' ELSE ' Recommended: ' + r.recText END
WITH x, r
OPTIONAL MATCH (t {id: r.about}) WHERE t:Alarm OR t:Equipment OR t:VesselVisit OR t:Stoppage
FOREACH (y IN CASE WHEN t IS NULL THEN [] ELSE [t] END | MERGE (x)-[:EXPLAINS]->(y))
WITH x, r
UNWIND (CASE WHEN size(r.blames) = 0 THEN [null] ELSE r.blames END) AS bl
OPTIONAL MATCH (c {id: bl.id}) WHERE c:Stoppage OR c:Equipment OR c:VesselVisit OR c:Cause
FOREACH (y IN CASE WHEN c IS NULL THEN [] ELSE [c] END | MERGE (x)-[k:BLAMES]->(y) SET k.minutes = bl.minutes)`,
    },
  ];
}

/**
 * Hybrid retrieval: the incidents most like this one (vector search over signatures), only finished ones
 * before it, on the same kind of machine, with what the agent concluded about each (through BLAMES).
 */
export const Q_SIMILAR = `MATCH (me:Incident {id: $id})
MATCH (i:Incident)
SEARCH i IN (VECTOR INDEX incident_sig FOR me.sig LIMIT 25) SCORE AS score
WHERE i.id <> me.id AND i.ongoing = false AND i.end <= $now AND i.machineKind = me.machineKind
OPTIONAL MATCH (x:Explanation)-[:BLAMES]->(:Stoppage {id: i.id})
// Verified explanations first; advice that was never checked against the trace comes back marked as such.
WITH i, score, x ORDER BY coalesce(x.verified, false) DESC
WITH i, score, collect(x) AS xs
RETURN i.id AS id, i.summary AS summary, i.start AS start, round(score * 1000) / 1000.0 AS similarity,
       i.minutesHeld AS minutesHeld, size(xs) AS explained, xs[0].recommendations AS advice,
       coalesce(xs[0].verified, false) AS adviceVerified
ORDER BY score DESC LIMIT 5`;
