// The Parameters tab: the settings of the scored rules in three sets (yard planning, equipment control, vessel planning), how much each one steers decisions, what was
// changed when, by whom and what came of it, and suggestions. Three modes: manual (only the user changes values), suggest
// (the search proposes, the user decides) and automatic (a change that holds up in the replays is made).

import { simClock } from './graph/export.ts';
import { GROUPS, PARAMS, SETTLE_S, paramDef, paramError, type Evidence, type ParamChange, type ParamGroup, type ParamKey } from './sim/params.ts';
import { MIN_HISTORY_S, findBetter, holds, readyGroups, score, type Replay, type RunReplays, type Score, type Suggestion } from './sim/tuning.ts';
import type { Terminal } from './sim/terminal.ts';

type Mode = 'manual' | 'suggest' | 'auto';
interface Pending extends Suggestion {
  by: 'auto' | 'agent';
  why: string;
}

/** Between two searches, in simulated time. */
const SEARCH_EVERY_S = 6 * 3600;
const BY: Record<ParamChange['by'], string> = { user: 'you', agent: 'agent', auto: 'automatic' };
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const label = (g: ParamGroup) => GROUPS.find((x) => x.id === g)!.label.toLowerCase();
const signed = (x: number, digits = 1) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(digits)}`;
const pct = (x: number) => (x > 0 && x < 0.01 ? '< 1%' : `${Math.round(x * 100)}%`);

/** Runs replays in a few workers, and drops everything when stopped. */
class ReplayPool {
  private workers: Worker[] = [];
  private abort: ((e: Error) => void) | null = null;

  run(onDone: () => void): RunReplays {
    return (jobs: Replay[]) =>
      new Promise<Score[]>((resolve, reject) => {
        this.abort = reject;
        const out: Score[] = [];
        let next = 0;
        let left = jobs.length;
        const n = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 2, jobs.length));
        while (this.workers.length < n) this.workers.push(new Worker(new URL('./sim/tuning.worker.ts', import.meta.url), { type: 'module' }));
        for (const w of this.workers) {
          const give = () => {
            if (next < jobs.length) w.postMessage({ id: next, job: jobs[next++] });
          };
          w.onerror = (e) => reject(new Error(e.message || 'the replay worker stopped'));
          w.onmessage = (e) => {
            if (e.data.error) return reject(new Error(e.data.error));
            out[e.data.id] = e.data.score;
            onDone();
            if (--left === 0) resolve(out);
            else give();
          };
          give();
        }
      });
  }

  stop(): void {
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.abort?.(new Error('stopped'));
    this.abort = null;
  }
}

function evidenceText(e: Evidence): string {
  return `${signed(e.gain)} moves/h per QC in ${e.replays} replays of the last ${e.hours} h (${signed(e.low)} to ${signed(e.high)}, from ${e.base.toFixed(1)})${Math.abs(e.rolled) >= 0.5 ? `, ${signed(e.rolled, 0)} boxes left behind` : ''}`;
}

export interface ParamsUi {
  /** Called often: refreshes the tab when it is open and starts searches when they are due. */
  tick(open: boolean): void;
  reset(): void;
  /** A change the agent recommends, with the replays behind it. */
  suggest(s: Suggestion, why: string): void;
}

export function initParams(ctx: { sim: () => Terminal; useScored: () => void; askAgent: (q: string) => void; changed: () => void }): ParamsUi {
  const root = $('params');
  const pool = new ReplayPool();
  let mode: Mode = 'manual';
  let set: ParamGroup = 'yard';
  /** The set searched last: automatic searches take the sets in turn. */
  let searched: ParamGroup | null = null;
  let pending: Pending[] = [];
  let searching: { done: number } | null = null;
  let lastSearch = -Infinity;
  let note = '';
  let run = 0;
  let last = '';
  /** Before and after of settled changes; they no longer move. */
  const outcomes = new Map<string, string>();

  function apply(key: ParamKey, value: number, by: ParamChange['by'], why: string, evidence?: Evidence): void {
    ctx.sim().setParam(key, value, by, why, evidence);
    // Every other suggestion was measured against the old values.
    pending = [];
    ctx.changed();
    render(true);
  }

  function offer(s: Pending): void {
    if (mode === 'auto' && holds(s.evidence)) return apply(s.key, s.to, s.by, s.why, s.evidence);
    pending = [...pending.filter((p) => p.key !== s.key), s];
    render(true);
  }

  async function search(asked: boolean): Promise<void> {
    const sim = ctx.sim();
    if (searching || !sim.policy) return;
    const ready = readyGroups(sim.now, sim.paramLog(), asked);
    // A search by hand looks at the set on screen.
    const turn = GROUPS.map((g) => g.id);
    const next = [...turn.slice(turn.indexOf(searched!) + 1), ...turn].find((g) => ready.includes(g));
    const group = asked ? (ready.includes(set) ? set : null) : next;
    if (!group) {
      if (asked) note = `Searching ${label(set)} needs ${MIN_HISTORY_S[set] / 3600} h of history. Let the terminal run a little longer.`;
      return render(true);
    }
    searched = group;
    const id = run;
    const from = { ...sim.policy.params };
    const now = sim.now;
    lastSearch = now;
    searching = { done: 0 };
    note = '';
    render(true);
    try {
      const { policy: _policy, ...cfg } = sim.cfg;
      const s = await findBetter(pool.run(() => searching && searching.done++), cfg, from, now, [group]);
      if (id !== run) return;
      const cur = ctx.sim().policy!.params;
      if (PARAMS.some((p) => cur[p.key] !== from[p.key])) note = 'The values changed while the search ran, so its result was dropped.';
      else if (!s) note = `${simClock(now)}: no single ${label(group)} change beat the current values in every replay.`;
      else offer({ ...s, by: 'auto', why: 'Best of the single changes tried' });
    } catch (e) {
      if (id === run) note = `The search stopped: ${(e as Error).message}.`;
    } finally {
      if (id === run) {
        searching = null;
        render(true);
      }
    }
  }

  /** What a change came to: the same length of time before and after it, once it has had time to show. */
  function outcome(sim: Terminal, c: ParamChange): string {
    const known = outcomes.get(c.id);
    if (known) return known;
    const settle = SETTLE_S[paramDef(c.key)!.group];
    if (sim.now < c.at + settle) return `<span class="muted">settling until ${simClock(c.at + settle)}</span>`;
    const span = Math.min(settle, c.at);
    if (span < 6 * 3600) return '<span class="muted">too little history before it to compare</span>';
    const a = score(sim, c.at - span, c.at).mph;
    const b = score(sim, c.at, c.at + settle).mph;
    const text = `${a.toFixed(1)} → ${b.toFixed(1)} moves/h measured`;
    outcomes.set(c.id, text);
    return text;
  }

  function render(force = false): void {
    const sim = ctx.sim();
    if (!sim.policy) {
      if (last === 'today') return;
      last = 'today';
      root.innerHTML = `<div class="pm-off"><p>This run uses today's fixed rules, which have no parameters: a box goes to a near block with room, an RTG finishes its block before the next, every quay crane keeps its own trucks, and boxes are loaded as planned.</p>
        <p>The new algorithms score every choice in penalty points and take the lowest, with ${PARAMS.length} settings in three sets: yard planning, equipment control and vessel planning. They also split cargo by port and weight and model real stacks.</p>
        <button class="primary" data-pm="scored">Restart on the new algorithms</button></div>`;
      return;
    }
    // Leave the table alone while someone types a value.
    if (!force && root.contains(document.activeElement) && document.activeElement instanceof HTMLInputElement) return;
    const key = `${Math.floor(sim.now / 300)}|${searching?.done}|${pending.length}|${sim.paramLog().length}|${mode}|${set}|${note}`;
    if (!force && key === last) return;
    last = key;
    const log = sim.paramLog();
    const day = score(sim, Math.max(0, sim.now - 86400));
    const row = (k: ParamKey) => {
      const d = paramDef(k)!;
      const v = sim.policy!.params[k];
      const inf = sim.policy!.influence(k);
      const steer = inf.decisions ? `<div class="pm-bar" title="${inf.decisions.toLocaleString()} decisions with a choice in the last 24 h"><i style="width:${Math.round(inf.steers * 100)}%"></i></div><span>${pct(inf.steers)}</span>` : '<span class="muted">no decisions yet</span>';
      return `<tr><td class="pm-name"><b>${d.label}</b><small>${d.rule}${d.limit ? ' · set by people only' : ''}</small></td><td class="pm-help">${d.help}</td>
        <td class="pm-val"><form data-key="${k}"><input type="number" step="any" min="${d.min}" max="${d.max}" value="${v}" aria-label="${d.label}" title="${d.min} to ${d.max}, started at ${d.start}" /> <span>${d.unit}</span> <button>Set</button></form></td>
        <td class="pm-steer">${steer}</td><td class="pm-num">${inf.decisions ? pct(inf.sensitive) : ''}</td></tr>`;
    };
    const table = PARAMS.filter((p) => p.group === set).map((p) => row(p.key)).join('');
    const about = GROUPS.find((g) => g.id === set)!.about;
    const cards = pending
      .map(
        (p, i) => `<div class="pm-card"><b>${paramDef(p.key)!.label}: ${p.from} → ${p.to}</b><span class="pm-by">${p.by === 'agent' ? 'from the agent' : 'from the search'}</span>
          <p>${esc(evidenceText(p.evidence))}.${p.by === 'agent' ? ` ${esc(p.why)}` : ''}${holds(p.evidence) ? '' : ' <b>Not clearly better: some replays disagree or it leaves more boxes behind.</b>'}</p>
          <button class="primary" data-pm="accept" data-i="${i}">Apply</button> <button data-pm="dismiss" data-i="${i}">Dismiss</button></div>`,
      )
      .join('');
    const history = [...log]
      .reverse()
      .map(
        (c) => `<li><b>${paramDef(c.key)!.label}: ${c.from} → ${c.to}</b> <span class="pm-by">${BY[c.by]}</span>
          <div class="muted">${simClock(c.at)}${c.why && c.by !== 'auto' ? ` · ${esc(c.why)}` : ''}</div>${c.evidence ? `<div>Expected ${esc(evidenceText(c.evidence))}</div>` : ''}<div>${outcome(sim, c)}</div></li>`,
      )
      .join('');
    const modes: [Mode, string, string][] = [
      ['manual', 'Manual', 'Only you change values'],
      ['suggest', 'Suggest', 'Every 6 simulated hours, look for a better value in one of the three sets and propose it'],
      ['auto', 'Automatic', 'The same, and make the change when every replay agrees'],
    ];
    const side = root.querySelector('.pm-side');
    const main = root.querySelector('.pm-main');
    const at = [main?.scrollTop ?? 0, side?.scrollTop ?? 0];
    root.innerHTML = `<div class="pm-head"><div class="tabs">${modes.map(([m, l, t]) => `<button data-mode="${m}" class="${m === mode ? 'on' : ''}" title="${t}">${l}</button>`).join('')}</div>
        <button data-pm="search" ${searching ? 'disabled' : ''}>${searching ? `Replaying… ${searching.done} done` : 'Find a better value'}</button>
        <button data-pm="ask">Ask the agent</button>
        <span class="tl-note">Last 24 h: <b>${day.mph.toFixed(1)}</b> moves/h per QC · <b>${day.digsPerPick.toFixed(2)}</b> rehandles per box picked · <b>${pct(day.inversions)}</b> loaded onto a lighter box</span></div>
      <div class="pm-body"><div class="pm-main"><div class="tabs pm-sets">${GROUPS.map((g) => `<button data-set="${g.id}" class="${g.id === set ? 'on' : ''}">${g.label}</button>`).join('')}</div><p class="pm-about">${about} The lowest total wins; one point is worth one second.</p><table class="pm-table"><thead><tr><th>Setting</th><th>What it does</th><th>Value</th><th title="Share of the last 24 h's decisions that would have gone another way with this setting switched off">Steers</th><th title="Share of decisions that would change if the value were halved or doubled">If halved or doubled</th></tr></thead><tbody>${table}</tbody></table>
        <p class="tl-note">Steers: share of the last 24 h's decisions that would have gone another way without the setting.</p></div>
        <div class="pm-side"><div id="pm-msg" class="pm-msg" ${note ? '' : 'hidden'}>${esc(note)}</div>${cards ? `<h2>Suggestions</h2>${cards}` : ''}<h2>History</h2>${history ? `<ol class="pm-hist">${history}</ol><p class="tl-note">Measured before and after also reflects which vessels were in port. The replays compare like with like.</p>` : '<p class="muted">No changes yet. Every change is listed here with who made it and what came of it.</p>'}</div></div>`;
    root.querySelector('.pm-main')!.scrollTop = at[0];
    root.querySelector('.pm-side')!.scrollTop = at[1];
  }

  root.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const input = form.querySelector('input')!;
    const key = form.dataset.key as ParamKey;
    const value = input.value.trim() === '' ? NaN : Number(input.value);
    const bad = paramError(key, value);
    note = bad ? `${bad}.` : '';
    if (bad) {
      // Keep what was typed, so it can be corrected.
      $('pm-msg').hidden = false;
      $('pm-msg').textContent = note;
      return;
    }
    input.blur();
    if (value === ctx.sim().policy!.params[key]) return render(true);
    apply(key, value, 'user', 'Set by hand');
  });
  root.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b) return;
    if (b.dataset.set) {
      set = b.dataset.set as ParamGroup;
      return render(true);
    }
    if (b.dataset.mode) {
      mode = b.dataset.mode as Mode;
      // A search result already waiting is applied when it holds; the agent's proposals wait for a click.
      const ready = mode === 'auto' ? pending.find((p) => p.by === 'auto' && holds(p.evidence)) : undefined;
      if (ready) apply(ready.key, ready.to, 'auto', ready.why, ready.evidence);
      return render(true);
    }
    const p = b.dataset.i !== undefined ? pending[Number(b.dataset.i)] : undefined;
    switch (b.dataset.pm) {
      case 'scored':
        return ctx.useScored();
      case 'search':
        return void search(true);
      case 'ask':
        return ctx.askAgent('Look at the yard planning, equipment control and vessel planning settings and how the terminal has been running. Which one change would help most? Test it in replays, and suggest it only if it holds up.');
      case 'accept':
        if (p) apply(p.key, p.to, p.by === 'agent' ? 'agent' : 'user', p.by === 'agent' ? p.why : 'Accepted from the search', p.evidence);
        return;
      case 'dismiss':
        pending = pending.filter((x) => x !== p);
        return render(true);
    }
  });

  return {
    tick(open) {
      const sim = ctx.sim();
      if (mode !== 'manual' && sim.policy && !searching && !pending.length && sim.now - lastSearch >= SEARCH_EVERY_S && readyGroups(sim.now, sim.paramLog()).length) void search(false);
      if (open) render();
    },
    reset() {
      run++;
      pool.stop();
      pending = [];
      searching = null;
      searched = null;
      lastSearch = -Infinity;
      note = '';
      last = '';
      outcomes.clear();
    },
    suggest(s, why) {
      const p = ctx.sim().policy?.params;
      if (!p || p[s.key] !== s.from) return;
      offer({ ...s, by: 'agent', why });
    },
  };
}
