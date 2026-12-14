/** Relevé par fonctionnalité -> Markdown : partie client, puis notes internes. */
import * as vscode from 'vscode';
import type { BillingConfig } from '../config.js';
import type { StatementLine } from '../core/statement.js';
import { fmtDur } from './report.js';

export interface StatementInput {
  project: string;
  from: string;
  to: string;
  included: StatementLine[];
  excluded: StatementLine[];
  cfg: BillingConfig;
  grouping: string;
  failedUnits: number;
}

export function money(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(vscode.env.language, { style: 'currency', currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`; // code de devise invalide
  }
}

export function statementMarkdown(s: StatementInput): string {
  const { cfg, included, excluded } = s;
  const priced = cfg.hourlyRate > 0;
  const ms = (ls: StatementLine[]) => ls.reduce((n, l) => n + l.minutes, 0) * 60_000;
  const total = included.reduce((n, l) => n + l.amount, 0);
  const row = (...cells: string[]) => `| ${cells.join(' | ')} |`;

  const out = [
    `# ${vscode.l10n.t('Work statement')} — ${cell(s.project)}`,
    '',
    vscode.l10n.t('Period: {0} to {1}', s.from, s.to),
  ];
  if (priced) out.push('', vscode.l10n.t('Hourly rate: {0}', money(cfg.hourlyRate, cfg.currency)));
  out.push(
    '',
    row(
      vscode.l10n.t('Feature'),
      vscode.l10n.t('Description'),
      vscode.l10n.t('Time'),
      ...(priced ? [vscode.l10n.t('Amount')] : []),
    ),
    row('---', '---', '---:', ...(priced ? ['---:'] : [])),
    ...included.map((l) =>
      row(
        cell(l.name),
        cell(l.description),
        fmtDur(l.minutes * 60_000),
        ...(priced ? [money(l.amount, cfg.currency)] : []),
      ),
    ),
    row(
      `**${vscode.l10n.t('Total')}**`,
      '',
      `**${fmtDur(ms(included))}**`,
      ...(priced ? [`**${money(total, cfg.currency)}**`] : []),
    ),
    '',
    '---',
    '',
    `## ${vscode.l10n.t('Internal notes (remove before sending)')}`,
    '',
    `- ${vscode.l10n.t('Grouping: {0}. Durations come from tracked sessions, not from the AI. Check the grouping before billing.', s.grouping)}`,
    `- ${vscode.l10n.t('Billable time basis: {0}. Rounding: {1} min per feature.', cfg.timeBasis, cfg.roundingMinutes)}`,
    `- ${vscode.l10n.t('The session in progress is not included.')}`,
  );
  const estimated = included.reduce((n, l) => n + l.estimatedMs, 0);
  if (estimated >= 60_000) {
    out.push(`- ⚠️ ${vscode.l10n.t('{0} of the included time is reconstructed, not measured.', fmtDur(estimated))}`);
  }
  if (excluded.length) {
    const names = excluded.map((l) => l.name).join(', ');
    out.push(`- ${vscode.l10n.t('{0} left out of this statement: {1}.', fmtDur(ms(excluded)), names)}`);
  }
  if (s.failedUnits) {
    out.push(`- ⚠️ ${vscode.l10n.t('{0} block(s) could not be classified by the model.', s.failedUnits)}`);
  }
  out.push(
    '',
    row(
      vscode.l10n.t('Feature'),
      vscode.l10n.t('Days'),
      vscode.l10n.t('Reconstructed'),
      vscode.l10n.t('Agent cost'),
      vscode.l10n.t('Commits'),
    ),
    row('---', '---', '---:', '---:', '---'),
    ...included.map((l) =>
      row(
        cell(l.name),
        l.days.join(', '),
        l.estimatedMs >= 60_000 ? fmtDur(l.estimatedMs) : '—',
        l.agentCostUSD ? `$${l.agentCostUSD.toFixed(2)}` : '—',
        l.commits.map(cell).join('<br>') || '—',
      ),
    ),
    '',
  );
  return out.join('\n');
}

function cell(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/([|<\\])/g, '\\$1');
}
