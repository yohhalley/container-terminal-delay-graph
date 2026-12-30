// Guided tour: a spotlight walk through the UI that starts on the first visit.
// Steps anchor on data-tour attributes (not ids or classes), so panels can be restyled or
// reworked without breaking it. A step whose anchor is missing or hidden is shown centred.
// Replay any time from the Tour button, or open the app with ?tour in the URL.

export interface TourHooks {
  /** Switch the bottom pane: timeline, trace, console or agent. */
  showPane: (pane: string) => void;
  /** Set the simulation speed (times real time). */
  setSpeed: (speed: number) => void;
}

interface Step {
  /** data-tour anchors to spotlight; their bounding boxes are joined. None: a centred card. */
  at?: string[];
  title: string;
  body: string;
  /** Bottom pane to show for this step. */
  pane?: string;
}

const STEPS: Step[] = [
  {
    title: 'Welcome to Terminal Delay Graph',
    body: 'A transshipment hub running live in your browser: vessels at the berths, quay cranes, trucks and yard cranes. Every wait is written to a <b>relate</b> graph, so when something runs late you get a straight cause-and-effect answer. This tour takes about a minute.',
  },
  {
    at: ['controls'],
    title: 'Run the terminal',
    body: 'Play or pause (space), change the speed, traffic level and seed. <b>Seed 7</b> on <b>Grounded</b> is the demo run, and <b>Restart</b> replays the same week.',
  },
  {
    at: ['map'],
    title: 'The live terminal',
    body: 'Quay cranes (QCs) work the vessels, trucks carry the boxes, and yard cranes (RTGs) stack them in the blocks. Scroll to zoom, drag to pan, and <b>click any machine</b> to see what it is doing and what it waits for.',
  },
  {
    at: ['equipment'],
    title: 'Equipment at a glance',
    body: 'How many machines are working, waiting, broken, refuelling or without a crew right now.',
  },
  {
    at: ['berth-plan'],
    title: 'Berth plan',
    body: 'Every vessel alongside or due next, with its progress and how late it is running.',
  },
  {
    at: ['alarms'],
    title: 'Alarms',
    body: 'Idle cranes, slow moves and vessels at risk show up here. <b>Click an alarm</b> to freeze the clock and trace its delay chain to the root cause.',
  },
  {
    at: ['bottom'],
    pane: 'timeline',
    title: 'Quay timeline',
    body: 'Berths (or yard blocks) across, time going down: which vessel overran, which crane broke and when. Scroll over it to zoom in time.',
  },
  {
    at: ['bottom'],
    pane: 'trace',
    title: 'Delay trace',
    body: '<b>Why delayed</b> follows each wait back through the graph: a QC waits for a truck, which waits for a broken RTG. <b>Impact</b> goes forward from a breakdown to everyone it holds up, and <b>Try the fix</b> compares acting with waiting.',
  },
  {
    at: ['bottom'],
    pane: 'console',
    title: 'Ask the graph directly',
    body: 'Cypher runs on relate right here in the browser. Pick an example and press <b>Run</b>. Every query a trace used opens here too.',
  },
  {
    at: ['bottom'],
    pane: 'agent',
    title: 'Ask in plain words',
    body: 'With a Claude API key set, the agent answers questions such as <i>why is this vessel late?</i> by querying the graph, and ends with what to do about it.',
  },
  {
    at: ['reports', 'schedule'],
    pane: 'timeline',
    title: 'Reports and schedule',
    body: '<b>Reports</b>: per shift and per vessel, what delays cost the terminal and who caused them. <b>Schedule &amp; matrix</b>: the weekly berth windows and which boxes move between services.',
  },
  {
    title: 'You are set',
    body: 'Tip: run at <b>1200×</b> until about Day 2 so alarms build up, then click one to trace it. Replay this tour any time from the <b>Tour</b> button.',
  },
];

const DONE_KEY = 'tourDone';
const PAD = 6;
const GAP = 12;

export function initTour(hooks: TourHooks): { start: () => void } {
  let i = -1;
  let root: HTMLDivElement | null = null;
  let spot: HTMLDivElement;
  let card: HTMLDivElement;
  let raf = 0;
  let paneChanged = false;

  const anchors = (s: Step): HTMLElement[] =>
    (s.at ?? [])
      .flatMap((a) => Array.from(document.querySelectorAll<HTMLElement>(`[data-tour="${a}"]`)))
      .filter((el) => el.getClientRects().length > 0);

  function build(): void {
    root = document.createElement('div');
    root.className = 'tour';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', 'Guided tour');
    spot = document.createElement('div');
    spot.className = 'tour-spot';
    card = document.createElement('div');
    card.className = 'tour-card';
    root.append(spot, card);
    // Clicks outside the card do nothing, so a stray click cannot change the sim mid-tour.
    root.addEventListener('click', (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
      if (!t) return;
      const act = t.dataset.act;
      if (act === 'next') go(i + 1);
      else if (act === 'back') go(i - 1);
      else if (act === 'skip') end();
      else if (act === 'fast') {
        hooks.setSpeed(1200);
        end();
      } else if (act === 'dot') go(Number(t.dataset.i));
    });
    document.body.append(root);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', place);
  }

  function onKey(e: KeyboardEvent): void {
    if (!root) return;
    if (e.key === 'Escape') end();
    else if (e.key === 'ArrowRight' || e.key === 'Enter') go(i + 1);
    else if (e.key === 'ArrowLeft') go(i - 1);
    else if (e.key !== 'Tab') return;
    if (e.key !== 'Tab') {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function go(n: number): void {
    if (n < 0) return;
    if (n >= STEPS.length) return end();
    i = n;
    const s = STEPS[i];
    if (s.pane) {
      hooks.showPane(s.pane);
      paneChanged = s.pane !== 'timeline';
    }
    const last = i === STEPS.length - 1;
    const dots = STEPS.map((_, k) => `<button class="tour-dot${k === i ? ' on' : ''}" data-act="dot" data-i="${k}" aria-label="Step ${k + 1}"></button>`).join('');
    card.innerHTML = `
      <div class="tour-step">${i + 1} / ${STEPS.length}</div>
      <h3>${s.title}</h3>
      <p>${s.body}</p>
      <div class="tour-dots">${dots}</div>
      <div class="tour-actions">
        ${last ? '' : '<button data-act="skip" class="tour-skip">Skip tour</button>'}
        <span class="grow"></span>
        ${i > 0 ? '<button data-act="back">Back</button>' : ''}
        ${last ? '<button data-act="skip">Done</button><button data-act="fast" class="primary">Run at 1200×</button>' : `<button data-act="next" class="primary">${i === 0 ? 'Show me' : 'Next'}</button>`}
      </div>`;
    card.classList.remove('in');
    void card.offsetWidth;
    card.classList.add('in');
    place();
    card.querySelector<HTMLButtonElement>('.primary')?.focus({ preventScroll: true });
  }

  /** Puts the spotlight on the step's anchors and the card beside them, inside the window. */
  function place(): void {
    if (!root || i < 0) return;
    const els = anchors(STEPS[i]);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cw = card.offsetWidth;
    const ch = card.offsetHeight;
    if (els.length === 0) {
      spot.classList.add('none');
      card.style.left = `${Math.round((vw - cw) / 2)}px`;
      card.style.top = `${Math.round((vh - ch) / 2)}px`;
      return;
    }
    const rs = els.map((el) => el.getBoundingClientRect());
    const r = {
      l: Math.max(4, Math.min(...rs.map((x) => x.left)) - PAD),
      t: Math.max(4, Math.min(...rs.map((x) => x.top)) - PAD),
      r: Math.min(vw - 4, Math.max(...rs.map((x) => x.right)) + PAD),
      b: Math.min(vh - 4, Math.max(...rs.map((x) => x.bottom)) + PAD),
    };
    spot.classList.remove('none');
    Object.assign(spot.style, { left: `${r.l}px`, top: `${r.t}px`, width: `${r.r - r.l}px`, height: `${r.b - r.t}px` });
    const clampX = (x: number) => Math.max(GAP, Math.min(vw - cw - GAP, x));
    const clampY = (y: number) => Math.max(GAP, Math.min(vh - ch - GAP, y));
    const midX = (r.l + r.r) / 2 - cw / 2;
    const midY = (r.t + r.b) / 2 - ch / 2;
    let x: number;
    let y: number;
    if (vh - r.b >= ch + GAP * 2) [x, y] = [clampX(midX), r.b + GAP];
    else if (r.t >= ch + GAP * 2) [x, y] = [clampX(midX), r.t - ch - GAP];
    else if (r.l >= cw + GAP * 2) [x, y] = [r.l - cw - GAP, clampY(midY)];
    else if (vw - r.r >= cw + GAP * 2) [x, y] = [r.r + GAP, clampY(midY)];
    else [x, y] = [clampX(r.r - cw - GAP * 2), clampY(r.b - ch - GAP * 2)]; // large target: inside its corner
    card.style.left = `${Math.round(x)}px`;
    card.style.top = `${Math.round(y)}px`;
  }

  // Layout shifts (panels filling in, pane switches) move anchors, so follow them each frame.
  function loop(): void {
    place();
    raf = requestAnimationFrame(loop);
  }

  function start(): void {
    if (root) return;
    build();
    paneChanged = false;
    go(0);
    raf = requestAnimationFrame(loop);
  }

  function end(): void {
    if (!root) return;
    cancelAnimationFrame(raf);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', place);
    root.remove();
    root = null;
    i = -1;
    if (paneChanged) hooks.showPane('timeline');
    try {
      localStorage.setItem(DONE_KEY, '1');
    } catch {
      /* storage blocked */
    }
  }

  let seen = false;
  try {
    seen = localStorage.getItem(DONE_KEY) === '1';
  } catch {
    /* storage blocked: show it */
  }
  const forced = new URLSearchParams(location.search).has('tour');
  const skipped = new URLSearchParams(location.search).has('notour');
  if ((forced || !seen) && !skipped) setTimeout(start, 700);
  return { start };
}
