import { createRequire } from 'node:module';
import { Terminal } from '../src/sim/terminal.ts';
import { GraphExporter } from '../src/graph/export.ts';
const require = createRequire(import.meta.url);
const { Database } = require('@relate/relate');
const days = Number(process.env.DAYS ?? 3);
const sim = new Terminal({ seed: 7 }); const ex = new GraphExporter(sim);
const conn = Database.open(':memory:').connect();
const run = (ss: any[]) => { for (const s of ss) conn.query(s.cypher, s.params); };
run(ex.init()); for (let t = 1800; t <= days * 86400; t += 1800) { sim.advanceTo(t); run(ex.delta()); }
const now = days*86400;
const Q = `MATCH p = (s:Equipment {id: $id})
      (()-[w:WAITED_FOR|WAITING_FOR]->() WHERE coalesce(w.end, $now) > $from AND coalesce(w.start, w.since) < $to){1,5}
      (x)
WHERE allReduce(iv = [$from, $to], r IN w |
        [CASE WHEN coalesce(r.start, r.since) > iv[0] THEN coalesce(r.start, r.since) ELSE iv[0] END,
         CASE WHEN coalesce(r.end, $now) < iv[1] THEN coalesce(r.end, $now) ELSE iv[1] END],
        iv[1] > iv[0])
WITH p, w, reduce(iv = [[$from, $to]], r IN w |
       iv + [[CASE WHEN coalesce(r.start, r.since) > last(iv)[0] THEN coalesce(r.start, r.since) ELSE last(iv)[0] END,
              CASE WHEN coalesce(r.end, $now) < last(iv)[1] THEN coalesce(r.end, $now) ELSE last(iv)[1] END]]) AS iv
UNWIND range(0, size(w) - 1) AS k
RETURN nodes(p)[k].id AS from, nodes(p)[k+1].id AS to, type(w[k]) AS type, elementId(w[k]) AS rid, iv[k+1][0] AS a, iv[k+1][1] AS b, k + 1 AS depth`;
const ids = (process.env.IDS ?? 'QC05,QC01,T11,RTG07').split(',');
for (const win of [900, 3600, 10800, 21600]) for (const id of ids) {
  const t0 = performance.now();
  try { const rows = conn.query(Q, { id, from: now - win, to: now, now }).rows;
  const edges = new Set(rows.map((r: any) => r.from + '>' + r.to));
  console.log(win/60+'m', id, (performance.now()-t0).toFixed(0)+'ms', rows.length, 'rows', edges.size, 'edges', Math.max(0,...rows.map((r:any)=>Number(r.depth))));
  } catch (e) { console.log(win, id, 'ERR', (e as Error).message.slice(0,150)); }
}
