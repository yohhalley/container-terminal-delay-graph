// Vite plugin: mounts the agent sidecar on the dev and preview servers, so `npm run dev` is all you start.
//   GET  /api/agent/status  -> {hasKey, model, syncedTo}
//   GET  /api/agent/memory?scenario=&seed=&bpr=&rules=&t=  -> the explanations the agent saved for that run, up to t
//   POST /api/agent/ask     {prompt, t, scenario, seed, blocksPerRtg, rules, changes, selected, sessionId} -> text/event-stream
import { loadEnv, type Plugin, type ViteDevServer, type PreviewServer } from 'vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AgentSidecar, checkChanges } from './agent.ts';
import { runKey } from '../src/sim/scenarios.ts';

export default function agentPlugin(): Plugin {
  let sidecar: AgentSidecar | null = null;
  let env: Record<string, string> = {};
  const get = () => (sidecar ??= new AgentSidecar({ env: { ...process.env, ...env }, model: env.AGENT_MODEL }));
  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.statusCode = code;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  };
  const body = (req: IncomingMessage) =>
    new Promise<any>((ok, bad) => {
      let s = '';
      req.on('data', (c) => (s += c));
      req.on('end', () => {
        try {
          ok(JSON.parse(s || '{}'));
        } catch (e) {
          bad(e);
        }
      });
    });

  const mount = (server: ViteDevServer | PreviewServer): void => {
    server.middlewares.use(async (req, res, next) => {
      if (!req.url?.startsWith('/api/agent/')) return next();
      const sc = get();
      if (req.url === '/api/agent/status') {
        return json(res, 200, { model: sc.model || 'Agent SDK default', tools: sc.mcpCommand && !sc.mcpProblem ? `relate MCP server (${sc.mcpCommand} serve --mcp stdio)` : sc.mcpProblem ? `built-in read tools (relate MCP server did not start: ${sc.mcpProblem})` : 'built-in read tools', hasKey: !!(env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY), syncedTo: sc.syncedTo });
      }
      if (req.url.startsWith('/api/agent/memory')) {
        const q = new URL(req.url, 'http://x').searchParams;
        try {
          return json(res, 200, sc.savedExplanations(runKey(q.get('scenario') ?? 'grounded', Number(q.get('seed')), Number(q.get('bpr')), q.get('rules') === 'scored' ? 'scored' : 'today'), Number(q.get('t'))));
        } catch (e) {
          return json(res, 500, { error: (e as Error).message });
        }
      }
      if (req.url === '/api/agent/ask' && req.method === 'POST') {
        let a: any;
        try {
          a = await body(req);
        } catch {
          return json(res, 400, { error: 'bad JSON' });
        }
        if (!a.prompt || typeof a.t !== 'number' || !Number.isInteger(a.seed) || !Number.isInteger(a.blocksPerRtg)) return json(res, 400, { error: 'prompt, t, seed and blocksPerRtg are required' });
        const bad = checkChanges(a.changes);
        if (bad) return json(res, 400, { error: bad });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const send = (ev: unknown) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        };
        const stop = new AbortController();
        res.on('close', () => {
          if (!res.writableFinished) stop.abort();
        });
        try {
          await sc.ask({ ...a, signal: stop.signal }, send);
        } catch (e) {
          send({ type: 'error', message: (e as Error).message });
        }
        send({ type: 'done' });
        res.end();
        return;
      }
      json(res, 404, { error: 'unknown endpoint' });
    });
  };

  return {
    name: 'relate-agent-sidecar',
    configResolved(cfg) {
      // Empty values would hide a Claude Code login, so drop them.
      env = Object.fromEntries(Object.entries(loadEnv(cfg.mode, cfg.root, '')).filter(([, v]) => v !== ''));
      // ANTHROPIC_API_KEY_FILE: read the key from a file kept outside the repo.
      if (env.ANTHROPIC_API_KEY_FILE && !env.ANTHROPIC_API_KEY) {
        const f = resolve(cfg.root, env.ANTHROPIC_API_KEY_FILE);
        try {
          env.ANTHROPIC_API_KEY = readFileSync(f, 'utf8').trim();
        } catch (e) {
          cfg.logger.warn(`[agent] could not read ANTHROPIC_API_KEY_FILE ${f}: ${(e as NodeJS.ErrnoException).code || (e as Error).message}`);
        }
      }
    },
    configureServer: mount,
    configurePreviewServer: mount,
  };
}
