import { defineConfig } from 'vite';
import agent from './server/vite-plugin.ts';

// The relate engine lives in public/relate/ and is loaded at runtime by URL, so the bundler never touches it.
// The agent plugin adds the Node sidecar behind /api/agent/ (see server/agent.ts).
export default defineConfig({
  // BASE_PATH lets the static build live under a sub-path, e.g. /container-terminal-delay-graph/ on GitHub Pages.
  base: process.env.BASE_PATH || '/',
  plugins: [agent()],
  worker: { format: 'es' },
});
