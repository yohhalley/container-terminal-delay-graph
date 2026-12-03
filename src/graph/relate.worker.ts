// relate runs here, in a module worker, so the page stays responsive while the graph is written.
// The engine files are served unchanged from <base>/relate/ (scripts/copy-relate.mjs); <base> is / locally
// and the repository path on GitHub Pages (BASE_PATH in vite.config.ts).

interface RelateDb {
  execute(query: string, params_json?: string | null): string;
  reset(): void;
  free(): void;
}
interface RelateModule {
  default(opts: { module_or_path: string }): Promise<unknown>;
  RelateDb: new () => RelateDb;
}

const engine = (file: string) => new URL(`${import.meta.env.BASE_URL}relate/${file}`, self.location.origin).href;
let relate: RelateModule;
let isWasmTrap: ((e: unknown) => boolean) | null = null;
let db: RelateDb | null = null;

const ready = (async () => {
  relate = await import(/* @vite-ignore */ engine('relate.js'));
  await relate.default({ module_or_path: engine('relate_bg.wasm') });
  ({ isWasmTrap } = await import(/* @vite-ignore */ engine('trap.js')));
})();

export interface Stmt {
  label: string;
  cypher: string;
  params: Record<string, unknown>;
}

function exec(statement: string, params: unknown) {
  return JSON.parse(db!.execute(statement, params ? JSON.stringify(params) : null));
}

async function handle(msg: { op: string; statement?: string; params?: unknown; statements?: Stmt[] }) {
  switch (msg.op) {
    case 'open':
      if (db) db.free();
      db = new relate.RelateDb();
      return { ok: true };
    case 'exec':
      return exec(msg.statement!, msg.params);
    case 'batch': {
      // Write a list of statements; stop at the first error. Returns timings and counters per statement.
      const out = [];
      for (const s of msg.statements!) {
        const t = performance.now();
        const env = exec(s.cypher, s.params);
        out.push({ label: s.label, ms: performance.now() - t, error: env.error ?? null, stats: env.stats ?? null, rows: (s.params.rows as unknown[] | undefined)?.length ?? null });
        if (env.error) break;
      }
      return out;
    }
    default:
      throw new Error('unknown op ' + msg.op);
  }
}

self.onmessage = async (event: MessageEvent) => {
  const { id } = event.data;
  try {
    await ready;
    self.postMessage({ id, result: await handle(event.data) });
  } catch (err) {
    self.postMessage({ id, error: String((err as Error)?.message || err), trap: isWasmTrap ? isWasmTrap(err) : false });
  }
};
