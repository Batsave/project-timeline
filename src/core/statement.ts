/** Lignes facturées : arrondi et montants. PURE. */
import { unitsMs } from './features.js';
import type { WorkUnit } from './workUnits.js';

export interface StatementLine {
  name: string;
  description: string;
  minutes: number;
  amount: number;
  estimatedMs: number;
  agentCostUSD: number;
  /** jours travaillés, en heure locale (AAAA-MM-JJ). */
  days: string[];
  commits: string[];
}

/** Le montant part du temps ARRONDI : temps affiché × taux = montant affiché, au centime. */
export function statementLine(
  f: { name: string; description: string; units: WorkUnit[] },
  hourlyRate: number,
  roundingMinutes: number,
): StatementLine {
  const minutes = Math.round(unitsMs(f.units) / 60_000 / roundingMinutes) * roundingMinutes;
  return {
    name: f.name,
    description: f.description,
    minutes,
    amount: Math.round((minutes / 60) * hourlyRate * 100) / 100,
    estimatedMs: unitsMs(f.units.filter((u) => u.estimated)),
    agentCostUSD: f.units.reduce((s, u) => s + u.agentCostUSD, 0),
    days: [...new Set(f.units.map((u) => localDay(u.start)))].sort(),
    commits: [...new Set(f.units.flatMap((u) => u.commits))],
  };
}

export function localDay(ts: number): string {
  const d = new Date(ts);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** Minuit local du jour saisi, ou null si la date n'existe pas (ex. 2026-02-31). */
export function parseDay(text: string): Date | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return localDay(d.getTime()) === text.trim() ? d : null;
}

export function statementCsv(lines: StatementLine[], currency: string): string {
  const rows: Array<Array<string | number>> = [
    ['feature', 'description', 'minutes', 'hours', `amount_${currency}`, 'reconstructed_minutes', 'agent_cost_usd', 'days'],
    ...lines.map((l) => [
      l.name,
      l.description,
      l.minutes,
      (l.minutes / 60).toFixed(2),
      l.amount.toFixed(2),
      Math.round(l.estimatedMs / 60_000),
      l.agentCostUSD.toFixed(2),
      l.days.join(' '),
    ]),
  ];
  return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

/** Les noms viennent de commits ou d'un modèle : neutralise aussi les formules de tableur. */
function csvCell(v: string | number): string {
  if (typeof v === 'number') return String(v);
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
