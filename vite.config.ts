import { defineConfig } from 'vite';
import agent from './server/vite-plugin.ts';

// The relate engine lives in public/relate/ and is loaded at runtime by URL, so the bundler never touches it.
// The agent plugin adds the Node sidecar behind /api/agent/ (see server/agent.ts).
export default defineConfig({
  plugins: [agent()],
  worker: { format: 'es' },
});
