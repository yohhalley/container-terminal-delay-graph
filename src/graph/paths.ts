// Delay chains as one path query on relate.
//
// A chain is a run of "waited for" edges where each wait overlaps the one before it in time:
// QC05 waited for T21 between 10:02 and 10:14, and during that stretch T21 waited for RTG01, which was
// broken. The quantified path pattern below walks WAITED_FOR (finished waits) and WAITING_FOR (waits still
// open) up to MAX_HOPS deep, and allReduce() carries the overlap window along the path: each hop narrows
// it to the part of the wait that falls inside the hop before, and the path is dropped the moment the
// window is empty. Because the check runs while relate expands the path, not after, a busy QC with
// hundreds of short waits over six hours still answers in tens of milliseconds (the same query with the
// check in an outer WHERE runs out of memory).
//
// The same query read the other way (`<-[...]-`) gives the impact of a stopped machine: who waited for
// it, and who waited for those, in the same stretch of time.

export const MAX_HOPS = 5;

const begin = 'coalesce(r.start, r.since)';
const end = 'coalesce(r.end, $now)';

/** Narrow the window [lo, hi] to the part of wait r inside it. */
const narrow = (iv: string) =>
  `[CASE WHEN ${begin} > ${iv}[0] THEN ${begin} ELSE ${iv}[0] END, CASE WHEN ${end} < ${iv}[1] THEN ${end} ELSE ${iv}[1] END]`;

/**
 * Cypher for every time-consistent delay chain from $id within [$from, $to].
 * 'cause': follow what $id waited for. 'impact': follow who waited for $id.
 * One row per hop of each chain: the hop's two ends and the stretch of time it held the chain up.
 */
export function chainCypher(direction: 'cause' | 'impact', maxHops = MAX_HOPS): string {
  const hop = direction === 'cause' ? '()-[w:WAITED_FOR|WAITING_FOR]->()' : '()<-[w:WAITED_FOR|WAITING_FOR]-()';
  return `MATCH p = (s:Equipment {id: $id})
      (${hop} WHERE coalesce(w.end, $now) > $from AND coalesce(w.start, w.since) < $to){1,${maxHops}}
      (x)
WHERE allReduce(iv = [$from, $to], r IN w | ${narrow('iv')}, iv[1] > iv[0])
WITH p, w, reduce(ivs = [[$from, $to]], r IN w | ivs + [${narrow('last(ivs)')}]) AS ivs
UNWIND range(0, size(w) - 1) AS k
WITH nodes(p)[k] AS a, nodes(p)[k + 1] AS b, w[k] AS r, ivs[k + 1] AS iv, k + 1 AS depth
RETURN a.id AS from, b.id AS to, labels(b) AS labels, type(r) AS type, r.reason AS reason,
       elementId(r) AS rid, iv[0] AS start, iv[1] AS end, min(depth) AS depth`;
}

export interface ChainEdge {
  from: string;
  to: string;
  /** Labels of the far end (the blocker for 'cause', the one held up for 'impact'). */
  labels: string[];
  reason: string;
  /** Minutes of overlap, with the same stretch counted once even when several chains pass through it. */
  minutes: number;
  /** Distinct waits merged into this edge. */
  times: number;
  /** A wait that is still open (WAITING_FOR). */
  open: boolean;
  first: number;
  last: number;
  /** The stretches of time the edge held the chain up, merged and sorted. Not [first, last]: the gaps
   * between two waits are not part of the chain, and a stoppage in a gap explains none of it. */
  ivs: [number, number][];
  depth: number;
}

/** A set of intervals merged: sorted, overlapping or touching ones joined, empty ones dropped. */
export function mergeIntervals(ivs: [number, number][]): [number, number][] {
  const s = ivs.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const [a, b] of s) {
    const cur = out[out.length - 1];
    if (cur && a <= cur[1]) cur[1] = Math.max(cur[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Total length of a set of intervals, overlaps counted once. */
export function unionSeconds(ivs: [number, number][]): number {
  return mergeIntervals(ivs).reduce((t, [a, b]) => t + (b - a), 0);
}

/** Seconds of [a, b] that fall inside a set of intervals (merged, see mergeIntervals). */
export function overlapSeconds(ivs: [number, number][], a: number, b: number): number {
  let t = 0;
  for (const [x, y] of ivs) t += Math.max(0, Math.min(b, y) - Math.max(a, x));
  return t;
}

/** Fold the per-hop rows of chainCypher into one edge per (from, to). */
export function foldChains(rows: Record<string, unknown>[]): ChainEdge[] {
  const by = new Map<string, { e: ChainEdge; ivs: [number, number][]; rids: Set<string>; reasons: Map<string, number> }>();
  for (const r of rows) {
    const key = `${r.from}>${r.to}`;
    let g = by.get(key);
    const a = Number(r.start);
    const b = Number(r.end);
    if (!g) {
      g = {
        e: { from: String(r.from), to: String(r.to), labels: r.labels as string[], reason: '', minutes: 0, times: 0, open: false, first: a, last: b, ivs: [], depth: Number(r.depth) },
        ivs: [],
        rids: new Set(),
        reasons: new Map(),
      };
      by.set(key, g);
    }
    g.ivs.push([a, b]);
    g.rids.add(String(r.rid));
    g.reasons.set(String(r.reason), (g.reasons.get(String(r.reason)) ?? 0) + (b - a));
    if (r.type === 'WAITING_FOR') g.e.open = true;
    g.e.first = Math.min(g.e.first, a);
    g.e.last = Math.max(g.e.last, b);
    g.e.depth = Math.min(g.e.depth, Number(r.depth));
  }
  return [...by.values()].map((g) => {
    g.e.ivs = mergeIntervals(g.ivs);
    g.e.minutes = unionSeconds(g.e.ivs) / 60;
    g.e.times = g.rids.size;
    g.e.reason = [...g.reasons].sort((x, y) => y[1] - x[1])[0]?.[0] ?? '';
    return g.e;
  });
}

/**
 * Keep the strongest part of a chain graph: at most `fanout` edges out of each node (by minutes), only
 * what is still reachable from `start`, and at most `maxNodes` nodes (nearest and heaviest first).
 */
export function pruneChains(edges: ChainEdge[], start: string, fanout: number, maxNodes: number): ChainEdge[] {
  const out = new Map<string, ChainEdge[]>();
  for (const e of edges) out.set(e.from, [...(out.get(e.from) ?? []), e]);
  for (const [k, list] of out) out.set(k, list.sort((a, b) => b.minutes - a.minutes).slice(0, fanout));
  const keep: ChainEdge[] = [];
  const seen = new Set([start]);
  let frontier = [start];
  while (frontier.length && seen.size < maxNodes) {
    const next: string[] = [];
    const cand = frontier.flatMap((f) => out.get(f) ?? []).sort((a, b) => b.minutes - a.minutes);
    for (const e of cand) {
      if (!seen.has(e.to)) {
        if (seen.size >= maxNodes) continue;
        seen.add(e.to);
        next.push(e.to);
      }
      keep.push(e);
    }
    frontier = next;
  }
  return keep;
}
