// A minimal discrete-event engine: a clock and a priority queue of callbacks.

interface Ev {
  t: number;
  seq: number;
  fn: () => void;
}

export class EventQueue {
  now = 0;
  private heap: Ev[] = [];
  private seq = 0;

  get size(): number {
    return this.heap.length;
  }

  schedule(t: number, fn: () => void): void {
    const ev = { t: Math.max(t, this.now), seq: this.seq++, fn };
    const h = this.heap;
    h.push(ev);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (less(h[p], h[i])) break;
      [h[p], h[i]] = [h[i], h[p]];
      i = p;
    }
  }

  after(dt: number, fn: () => void): void {
    this.schedule(this.now + dt, fn);
  }

  private pop(): Ev | undefined {
    const h = this.heap;
    if (!h.length) return undefined;
    const top = h[0];
    const last = h.pop()!;
    if (h.length) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && less(h[l], h[m])) m = l;
        if (r < h.length && less(h[r], h[m])) m = r;
        if (m === i) break;
        [h[m], h[i]] = [h[i], h[m]];
        i = m;
      }
    }
    return top;
  }

  /** Run every event up to and including time t, then set the clock to t. */
  advanceTo(t: number): void {
    while (this.heap.length && this.heap[0].t <= t) {
      const ev = this.pop()!;
      this.now = ev.t;
      ev.fn();
    }
    this.now = Math.max(this.now, t);
  }
}

function less(a: Ev, b: Ev): boolean {
  return a.t < b.t || (a.t === b.t && a.seq < b.seq);
}
