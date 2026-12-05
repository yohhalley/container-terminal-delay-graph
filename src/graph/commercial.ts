// The terminal's side of the money: what it earns (moves, storage) and what it owes a shipping line when it
// misses the service level in their terminal services agreement (the vessel's berth window, the berth
// productivity it guaranteed). Penalties are excused for what the line caused itself (a late arrival, a bad
// stowage plan) and for weather. Every rate is sourced or marked as an assumption; see docs/costs.md.
// Amounts are in US dollars.

import type { CostSource } from './cost.ts';

export interface CommercialRates {
  /** Revenue per move (lift) charged to the line. A transshipment box pays twice: discharge and load. */
  revenuePerMove: number;
  /** Storage: free days for transshipment boxes, then a charge per box per day. */
  storageFreeDays: number;
  storagePerBoxDay: number;
  /** Berth window: hours of grace on arrival; a vessel later than that gets its window moved by its delay. */
  arrivalGraceH: number;
  /** Liquidated damages per hour the vessel leaves after its (possibly moved) window, for the terminal's share. */
  latePenaltyPerHour: number;
  /** Berth productivity guarantee, as a share of the planned rate (planned QC rate × QCs), and the rebate if missed. */
  productivityGuarantee: number;
  productivityRebate: number;
}

export const COMMERCIAL: CommercialRates = {
  revenuePerMove: 246,
  storageFreeDays: 7,
  storagePerBoxDay: 44,
  arrivalGraceH: 2,
  latePenaltyPerHour: 5000,
  productivityGuarantee: 0.8,
  productivityRebate: 0.05,
};

export const COMMERCIAL_SOURCES: CostSource[] = [
  {
    rate: 'Revenue per move',
    value: '$246',
    basis: 'derived',
    note: 'Australian stevedores 2022-23: revenue per lift A$372.3 (cost A$284.5), at 0.66 US$ per A$.',
    url: 'https://www.accc.gov.au/system/files/container-stevedoring-monitoring-report-2022-23.pdf',
  },
  {
    rate: 'Storage',
    value: '7 free days, then $44 per box-day',
    basis: 'derived',
    note: 'HHLA Hamburg quay tariff (1 Dec 2024): transshipment boxes free for 7 calendar days, then EUR 40.30 per 20\' per day (EUR 80.60 per 40\'). Counted as 20\' at about 1.08 US$ per EUR.',
    url: 'https://hhla.de/fileadmin/download/HHLA_Kaitarif_2024_12_01_en.pdf',
  },
  {
    rate: 'Late departure',
    value: '$5,000 per hour past the berth window',
    basis: 'assumed',
    note: 'Terminal services agreements typically set liquidated damages per hour of berthing delay, and release the terminal when the vessel arrives late beyond a set period, for weather and for cargo not ready (HFW, "A good performance"). The amounts are confidential; $5,000/h is an order of magnitude for a large vessel\'s daily running cost.',
    url: 'https://www.hfw.com/insights/a-good-performance',
  },
  { rate: 'Arrival grace', value: '2 h', basis: 'assumed', note: 'A vessel more than 2 h late keeps the length of its window, moved by its delay.' },
  { rate: 'Productivity guarantee', value: '80% of planned, 5% rebate', basis: 'assumed', note: 'Gross berth productivity (moves per hour alongside) below 80% of the planned rate (25 moves per QC-hour × QCs) refunds 5% of the call\'s handling revenue, unless the shortfall was the line\'s own.' },
];

export const fmtUsd = (x: number) => {
  const a = Math.abs(x);
  const s = a >= 10000 ? `$${(a / 1000).toFixed(0)}k` : a >= 1000 ? `$${(a / 1000).toFixed(1)}k` : `$${Math.round(a)}`;
  return x < 0 ? `-${s}` : s;
};

/** Root-cause families for disputes: who caused the time, and so who pays for it. */
export type CauseSide = 'line' | 'other line' | 'weather' | 'terminal';

export function causeSide(kind: string): CauseSide {
  if (kind === 'restow' || kind === 'twistlock' || kind === 'late arrival') return 'line';
  if (kind === 'other vessel late') return 'other line';
  if (kind === 'weather') return 'weather';
  return 'terminal';
}

export const CAUSE_LABEL: Record<string, string> = {
  'late arrival': 'Arrived late',
  restow: 'Stowage plan: restows',
  twistlock: 'Stowage plan: jammed twistlocks',
  'other vessel late': "Another line's vessel late with its boxes",
  weather: 'Weather (high wind)',
  breakdown: 'Breakdowns',
  refuel: 'Refuels',
  handover: 'Shift handovers',
  nocrew: 'No crew',
  busy: 'Queueing: the machine was there, serving other trucks',
  away: 'Machine away: the RTG was working another block',
  'yard full': 'Yard full',
  unexplained: 'Not traced',
};
