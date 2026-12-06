// Page side of the relate worker, and the loop that keeps the graph in step with the simulation.

import type { Terminal } from '../sim/terminal.ts';
import { GraphExporter, type Statement } from './export.ts';

export interface Envelope {
  columns?: string[];
  rows?: Record<string, unknown>[];
  error?: string | { message?: string; code?: string };
  stats?: Record<string, number> | null;
  elapsed_ms?: number;
  queryType?: string;
  plan?: unknown;
  [k: string]: unknown;
}

export interface BatchItem {
  label: string;
  ms: number;
  error: unknown;
  stats: Record<string, number> | null;
  rows: number | null;
}

export class RelateClient {
  private worker!: Worker;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error & { trap?: boolean }) => void }>();

  constructor() {
    this.start();
  }

  private start(): void {
    this.worker = new Worker(new URL('./relate.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e: MessageEvent) => {
      const p = this.pending.get(e.data.id);
      if (!p) return;
      this.pending.delete(e.data.id);
      if (e.data.error) p.reject(Object.assign(new Error(e.data.error), { trap: e.data.trap }));
      else p.resolve(e.data.result);
    };
  }

  call<T>(msg: Record<string, unknown>): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...msg, id });
    });
  }

  open(): Promise<unknown> {
    return this.call({ op: 'open' });
  }

  async exec(statement: string, params: Record<string, unknown> | null = null): Promise<Envelope> {
    const t = performance.now();
    try {
      return await this.call<Envelope>({ op: 'exec', statement, params });
    } catch (e) {
      if ((e as { trap?: boolean }).trap) {
        this.worker.terminate();
        this.start();
      }
      return { error: (e as Error).message, rows: [], elapsed_ms: performance.now() - t };
    }
  }

  batch(statements: Statement[]): Promise<BatchItem[]> {
    return this.call<BatchItem[]>({ op: 'batch', statements });
  }
}

export function errorText(e: Envelope['error']): string | null {
  if (!e) return null;
  return typeof e === 'string' ? e : (e.message ?? JSON.stringify(e));
}

export interface SyncLogEntry {
  at: Date;
  simT: number;
  statements: number;
  ms: number;
  created: { nodes: number; rels: number };
  error: string | null;
  items: BatchItem[];
}

/** Writes the simulation into relate: everything at the start, then what changed at each sync. */
export class GraphSync {
  readonly relate = new RelateClient();
  private exporter: GraphExporter | null = null;
  private sim: Terminal | null = null;
  private busy = false;
  private generation = 0;
  ready = false;
  error: string | null = null;
  log: SyncLogEntry[] = [];
  totals = { statements: 0, ms: 0, nodes: 0, rels: 0 };
  onSync: (() => void) | null = null;

  /** Start over with a new simulation (new seed or settings). */
  async reset(sim: Terminal): Promise<void> {
    const gen = ++this.generation;
    this.sim = sim;
    this.ready = false;
    this.error = null;
    this.log = [];
    this.totals = { statements: 0, ms: 0, nodes: 0, rels: 0 };
    while (this.busy) await new Promise((r) => setTimeout(r, 20));
    if (gen !== this.generation) return;
    this.busy = true;
    try {
      await this.relate.open();
      this.exporter = new GraphExporter(sim);
      await this.run(this.exporter.init(), 0);
      this.ready = !this.error;
    } catch (e) {
      this.error = (e as Error).message;
    } finally {
      this.busy = false;
    }
    this.onSync?.();
  }

  /**
   * Start over and fast-forward: run the simulation to `until`, writing the graph every `stepS` of simulated time
   * (larger steps write the same graph in fewer, bigger batches). Used to open with a week of history.
   */
  async resetTo(sim: Terminal, until: number, stepS: number, onProgress: (share: number) => void): Promise<void> {
    await this.reset(sim);
    if (!this.ready || !this.exporter) return;
    const gen = this.generation;
    this.busy = true;
    try {
      for (let t = Math.min(until, sim.now + stepS); ; t = Math.min(until, t + stepS)) {
        if (gen !== this.generation) return;
        sim.advanceTo(t);
        await this.run(this.exporter.delta(), sim.now);
        onProgress(t / until);
        this.onSync?.();
        if (this.error || t >= until) break;
      }
    } catch (e) {
      this.error = (e as Error).message;
    } finally {
      this.busy = false;
    }
    this.onSync?.();
  }

  /**
   * Bring the graph up to the simulation's current time. Skipped while a sync is running, and stopped after a
   * failed one: the exporter has already moved past the events of the batch that failed, and statements run
   * one by one with no transaction, so writing on top would leave facts missing for good. Rebuild instead.
   */
  async sync(): Promise<void> {
    if (!this.ready || this.busy || this.error || !this.exporter || !this.sim || this.exporter.synced === this.sim.now) return;
    const gen = this.generation;
    this.busy = true;
    try {
      const stmts = this.exporter.delta();
      if (gen === this.generation) await this.run(stmts, this.sim.now);
    } catch (e) {
      this.error = (e as Error).message;
    } finally {
      this.busy = false;
    }
    this.onSync?.();
  }

  /** After a failed sync: start a fresh graph and write the whole run so far into it again, in one pass. */
  async rebuild(): Promise<void> {
    if (!this.sim) return;
    await this.resetTo(this.sim, this.sim.now, 6 * 3600, () => {});
  }

  get syncedTo(): number {
    return this.exporter?.synced ?? -1;
  }

  private async run(stmts: Statement[], simT: number): Promise<void> {
    const t = performance.now();
    const items = await this.relate.batch(stmts);
    const ms = performance.now() - t;
    let nodes = 0;
    let rels = 0;
    for (const i of items) {
      nodes += i.stats?.nodes_created ?? 0;
      rels += i.stats?.relationships_created ?? 0;
    }
    const failed = items.find((i) => i.error);
    const error = failed ? `${failed.label}: ${errorText(failed.error as Envelope['error'])}` : null;
    if (error) this.error = error;
    this.totals.statements += items.length;
    this.totals.ms += ms;
    this.totals.nodes += nodes;
    this.totals.rels += rels;
    this.log.push({ at: new Date(), simT, statements: items.length, ms, created: { nodes, rels }, error, items });
    if (this.log.length > 200) this.log.shift();
  }
}
