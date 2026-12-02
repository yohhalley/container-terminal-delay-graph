// Serve relate's browser engine as static files, unchanged, from public/relate/
// (see https://relatedb.ai/docs/guides/embed/browser/ "Add the client").
import { cpSync, mkdirSync } from 'node:fs';
const src = 'node_modules/@relate/relate-wasm';
mkdirSync('public/relate', { recursive: true });
for (const f of ['relate.js', 'relate_bg.wasm', 'trap.js', 'snippets']) cpSync(`${src}/${f}`, `public/relate/${f}`, { recursive: true });
console.log('copied relate engine to public/relate/');
