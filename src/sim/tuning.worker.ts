// Replays for the Parameters tab, off the page's thread so the map keeps moving.

import { replay, type Replay } from './tuning.ts';

self.onmessage = (e: MessageEvent<{ id: number; job: Replay }>) => {
  const { id, job } = e.data;
  try {
    self.postMessage({ id, score: replay(job) });
  } catch (err) {
    self.postMessage({ id, error: (err as Error).message });
  }
};
