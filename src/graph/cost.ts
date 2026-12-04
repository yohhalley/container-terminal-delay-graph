// What delays cost the terminal operator: labour paid while machines wait or stand, fuel and power they
// burn meanwhile, and quay productivity lost (QC moves not made, at the operator's cost per move).
// Every rate is either taken from a public source or marked as an assumption; see docs/costs.md.
// Amounts are in US dollars.

export type MachineKind = 'QC' | 'RTG' | 'Truck';

export interface CostRates {
  /** Fully loaded labour cost per person-hour (wages plus benefits). */
  labourPerHour: number;
  /** People paid per machine while it waits or stands. */
  crew: Record<MachineKind, number>;
  /** Diesel per litre, electricity per kWh. */
  dieselPerLitre: number;
  powerPerKWh: number;
  /** What a machine burns while it waits with the engine or drives on: litres of diesel or kWh per hour. */
  idleDieselPerHour: Record<MachineKind, number>;
  idlePowerKWhPerHour: Record<MachineKind, number>;
  /** The operator's cost per move (lift), used to value QC moves not made. */
  costPerMove: number;
  /** Planned QC moves per hour (as in the simulator's config). */
  qcMovesPerHour: number;
  /** A spare RTG called out for a fix: ownership and maintenance per hour, diesel while working, minimum call-out. */
  spareRtgOwnPerHour: number;
  rtgWorkingDieselPerHour: number;
  spareMinHours: number;
}

export interface CostSource {
  rate: string;
  value: string;
  basis: 'sourced' | 'derived' | 'assumed';
  note: string;
  url?: string;
}

export const COST_RATES: CostRates = {
  labourPerHour: 166,
  crew: { QC: 4, RTG: 1, Truck: 1 },
  dieselPerLitre: 1.0,
  powerPerKWh: 0.15,
  idleDieselPerHour: { QC: 0, RTG: 5, Truck: 2.5 },
  idlePowerKWhPerHour: { QC: 25, RTG: 0, Truck: 0 },
  costPerMove: 188,
  qcMovesPerHour: 25,
  spareRtgOwnPerHour: 50,
  rtgWorkingDieselPerHour: 16,
  spareMinHours: 1,
};

export const COST_SOURCES: CostSource[] = [
  {
    rate: 'Labour per person-hour',
    value: '$166',
    basis: 'derived',
    note: 'US West Coast longshore: average earnings $225,848 for workers paid 2,000+ hours, plus benefit costs of $106,730 per registrant (fiscal 2024), over 2,000 hours. A high-wage port; other ports are lower.',
    url: 'https://pmanet.org/wp-content/uploads/2025/03/Pay-and-Benefits-Fact-Sheet-7.pdf',
  },
  { rate: 'People per machine', value: 'QC 4, RTG 1, truck 1', basis: 'assumed', note: 'QC: crane driver plus lashing and signalling crew; RTG and truck: one driver.' },
  {
    rate: 'Cost per move',
    value: '$188',
    basis: 'derived',
    note: 'Australian stevedores 2022-23: cost per lift A$284.5 (revenue A$372.3), converted at 0.66 US$ per A$. Values each QC move not made.',
    url: 'https://www.accc.gov.au/system/files/container-stevedoring-monitoring-report-2022-23.pdf',
  },
  {
    rate: 'RTG diesel while waiting',
    value: '5 L/h',
    basis: 'assumed',
    note: 'A conventional diesel RTG burns about 16 L/h working (Kalmar: a hybrid uses 60% less, about 6.5 L/h); idling at a third of that.',
    url: 'https://kalmarglobal.com/news--insights/articles/2021/20210408_rtg_eco-efficiency_article',
  },
  {
    rate: 'Truck diesel while waiting',
    value: '2.5 L/h',
    basis: 'assumed',
    note: 'Yard tractors use about 15 kWh per working hour (battery-electric demo, UC Irvine 2023), about 5 L/h of diesel; idling at half of that.',
    url: 'https://www.cleanenergy.uci.edu/PDF_White_Papers/PortTerminalBlueprint2023.pdf',
  },
  { rate: 'QC power while waiting', value: '25 kWh/h', basis: 'assumed', note: 'Auxiliaries, lights, drives on standby.' },
  { rate: 'Diesel', value: '$1.00/L', basis: 'assumed', note: 'Off-road diesel, order of magnitude.' },
  { rate: 'Electricity', value: '$0.15/kWh', basis: 'assumed', note: 'Industrial tariff, order of magnitude.' },
  { rate: 'Spare RTG, ownership and maintenance', value: '$50/h', basis: 'assumed', note: 'A new RTG costs on the order of $1.5-2M; over 15 years at about 5,000 hours a year that is $20-27/h, plus maintenance. Charged with its driver and its diesel (16 L/h working) for the hours it is called out, at least 1 h.' },
  { rate: 'QC moves per hour', value: '25', basis: 'assumed', note: 'The simulator\'s planned QC rate (config.plannedQcMovesPerHour).' },
];

export interface Cost {
  labour: number;
  energy: number;
  lostMoves: number;
  productivity: number;
  total: number;
}

export const kindOf = (sub: string): MachineKind | null => (sub === 'QC' ? 'QC' : sub === 'RTG' ? 'RTG' : sub === 'Truck' || sub === 'TRUCK' ? 'Truck' : null);

/**
 * Cost of a machine held up (waiting) or standing (stopped) for some minutes. A broken machine burns no
 * fuel; a waiting one does. Only QC minutes count as lost moves: the quay is what the terminal sells, and a
 * yard or truck delay costs moves only when it holds up a QC (which is then counted on that QC).
 */
export function machineCost(kind: MachineKind, minutes: number, opts: { engineOff?: boolean } = {}, r: CostRates = COST_RATES): Cost {
  const h = Math.max(0, minutes) / 60;
  const labour = h * r.crew[kind] * r.labourPerHour;
  const energy = opts.engineOff ? 0 : h * (r.idleDieselPerHour[kind] * r.dieselPerLitre + r.idlePowerKWhPerHour[kind] * r.powerPerKWh);
  const lostMoves = kind === 'QC' ? h * r.qcMovesPerHour : 0;
  const productivity = lostMoves * r.costPerMove;
  return { labour, energy, lostMoves, productivity, total: labour + energy + productivity };
}

export const addCost = (a: Cost, b: Cost): Cost => ({
  labour: a.labour + b.labour,
  energy: a.energy + b.energy,
  lostMoves: a.lostMoves + b.lostMoves,
  productivity: a.productivity + b.productivity,
  total: a.total + b.total,
});

export const ZERO_COST: Cost = { labour: 0, energy: 0, lostMoves: 0, productivity: 0, total: 0 };

export const fmtMoney = (x: number) => (x >= 10000 ? `$${(x / 1000).toFixed(0)}k` : x >= 1000 ? `$${(x / 1000).toFixed(1)}k` : `$${Math.round(x)}`);

/** One line: total, then the split. */
export function costLine(c: Cost): string {
  const parts = [`labour ${fmtMoney(c.labour)}`, `fuel/power ${fmtMoney(c.energy)}`];
  if (c.lostMoves >= 0.5) parts.push(`${Math.round(c.lostMoves)} QC moves lost ${fmtMoney(c.productivity)}`);
  return `${fmtMoney(c.total)} (${parts.join(', ')})`;
}

/** What calling out a spare RTG with its driver costs for some hours (at least the minimum call-out). */
export function spareRtgCost(hours: number, r: CostRates = COST_RATES): { hours: number; labour: number; energy: number; machine: number; total: number } {
  const h = Math.max(r.spareMinHours, hours);
  const labour = h * r.crew.RTG * r.labourPerHour;
  const energy = h * r.rtgWorkingDieselPerHour * r.dieselPerLitre;
  const machine = h * r.spareRtgOwnPerHour;
  return { hours: h, labour, energy, machine, total: labour + energy + machine };
}

/** The rates as Cypher parameters, for queries that cost delays inside relate. */
export function costParams(r: CostRates = COST_RATES): Record<string, number> {
  const idle = (k: MachineKind) => r.idleDieselPerHour[k] * r.dieselPerLitre + r.idlePowerKWhPerHour[k] * r.powerPerKWh;
  return {
    perHourQC: r.crew.QC * r.labourPerHour + idle('QC') + r.qcMovesPerHour * r.costPerMove,
    perHourRTG: r.crew.RTG * r.labourPerHour + idle('RTG'),
    perHourTruck: r.crew.Truck * r.labourPerHour + idle('Truck'),
  };
}
