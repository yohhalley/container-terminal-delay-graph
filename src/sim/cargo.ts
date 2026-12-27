// The cargo split: every box has a port of discharge and a weight class, drawn from their own stream so
// the rest of a run stays as it was. The ports are where a service's vessels go next. The mix is an assumption.

import type { Rng } from './config.ts';

/** Empty, under 10 t, 10 to under 20 t, 20 t and over. The order is the lifting order reversed: heavy boxes load first. */
export type WeightClass = 'E' | 'L' | 'M' | 'H';
export const WEIGHT_CLASSES: WeightClass[] = ['E', 'L', 'M', 'H'];
export const WEIGHT_LABEL: Record<WeightClass, string> = { E: 'Empty', L: '< 10 t', M: '10–20 t', H: '≥ 20 t' };
export const WEIGHT_RANK: Record<WeightClass, number> = { E: 0, L: 1, M: 2, H: 3 };
const TONNES: Record<WeightClass, [number, number]> = { E: [2.2, 3.9], L: [4, 9.9], M: [10, 19.9], H: [20, 30] };

export const SERVICE_PORTS: Record<string, string[]> = {
  AE1: ['Rotterdam', 'Hamburg', 'Antwerp', 'Felixstowe'],
  AE5: ['Singapore', 'Shanghai', 'Ningbo', 'Busan'],
  MED: ['Barcelona', 'Genoa', 'Fos'],
  WAF: ['Lagos', 'Abidjan', 'Tema', 'Dakar'],
  MEG: ['Jebel Ali', 'Dammam', 'Hamad'],
  IND: ['Nhava Sheva', 'Mundra', 'Colombo'],
  NEF: ['Le Havre', 'Dublin', 'Bilbao'],
  BLT: ['Gdansk', 'Gothenburg', 'Riga'],
  SAM: ['Callao', 'Guayaquil', 'Buenaventura'],
  RSX: ['Jeddah', 'Aqaba', 'Djibouti'],
  TPX: ['Los Angeles', 'Oakland', 'Seattle'],
  EAF: ['Mombasa', 'Dar es Salaam', 'Maputo'],
  ADR: ['Trieste', 'Koper', 'Ravenna'],
  BSF: ['Constanta', 'Varna', 'Poti'],
  CAN: ['Las Palmas', 'Tenerife'],
  MAG: ['Casablanca', 'Algiers', 'Tunis'],
  USG: ['Houston', 'New Orleans', 'Mobile'],
  ECS: ['Santos', 'Buenos Aires', 'Montevideo', 'Paranagua'],
  TYR: ['Naples', 'Livorno', 'Palermo'],
  BAL: ['Palma', 'Ibiza', 'Mahon'],
  CAR: ['Kingston', 'Cartagena', 'Caucedo'],
  LEV: ['Mersin', 'Beirut', 'Limassol'],
};

/** Port and weight of one box for a service. Earlier ports in the rotation take more boxes (4:3:2:1 for four ports). */
export function drawCargo(service: string, mix: Record<WeightClass, number>, rng: Rng): { pod: string; weightClass: WeightClass; weightT: number } {
  const ports = SERVICE_PORTS[service] ?? [service];
  const n = ports.length;
  let u = rng.next() * ((n * (n + 1)) / 2);
  let i = 0;
  while (i < n - 1 && u >= n - i) u -= n - i++;
  const total = WEIGHT_CLASSES.reduce((a, k) => a + mix[k], 0);
  let w = rng.next() * total;
  let c = 0;
  while (c < WEIGHT_CLASSES.length - 1 && w >= mix[WEIGHT_CLASSES[c]]) w -= mix[WEIGHT_CLASSES[c++]];
  const weightClass = WEIGHT_CLASSES[c];
  return { pod: ports[i], weightClass, weightT: Math.round(rng.range(...TONNES[weightClass]) * 10) / 10 };
}
