/**
 * Commande « Facturer par fonctionnalité » : période -> blocs de travail mesurés ->
 * regroupement (IA locale ou commits) -> sélection -> relevé Markdown modifiable.
 */
import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { readBillingConfig, type BillingConfig } from './config.js';
import { chatJson, listModels, type LocalModel } from './ai/ollama.js';
import { analyzeWithModel, groupByCommits, type FeatureAnalysis } from './core/features.js';
import { localDay, parseDay, statementCsv, statementLine } from './core/statement.js';
import { buildWorkUnits, type WorkUnit } from './core/workUnits.js';
import { log, type Store } from './store/store.js';
import { readWorkSignals, type AgentDirs } from './tracker/promptReader.js';
import { money, statementMarkdown } from './ui/statementReport.js';
import { fmtDur } from './ui/report.js';
import { currentProjectName, currentWorkspaceRoot } from './workspace.js';

const LAST_MODEL_KEY = 'billing.lastModel';

interface Period {
  since: number;
  until: number;
}

export async function billByFeature(
  ctx: vscode.ExtensionContext,
  store: Store,
  dirs: AgentDirs,
  save: (defaultName: string, content: string) => Promise<void>,
): Promise<void> {
  const root = currentWorkspaceRoot();
  if (!root) return;
  const cfg = readBillingConfig();
  const project = currentProjectName();

  const period = await pickPeriod();
  if (!period) return;

  const units = buildWorkUnits({
    events: await store.readAllEvents(),
    signals: await readWorkSignals(dirs, root, period.since, period.until),
    project,
    ...period,
    basis: cfg.timeBasis,
  }).filter((u) => u.billableMs > 0);
  if (!units.length) {
    vscode.window.showInformationMessage(vscode.l10n.t('Project Timeline: no billable time in this period.'));
    return;
  }

  const method = await pickMethod(ctx, cfg);
  if (!method) return;
  const result = await analyze(units, method.model, cfg, root, project);
  if (!result) return;
  const { analysis, model } = result;

  const groups = [...analysis.features];
  if (analysis.unattributed.length) {
    groups.push({
      name: vscode.l10n.t('Not attributed to a feature'),
      description: '',
      units: analysis.unattributed,
    });
  }
  const lines = groups.map((g) => statementLine(g, cfg.hourlyRate, cfg.roundingMinutes));
  const picked = await vscode.window.showQuickPick(
    lines.map((line, i) => ({
      label: line.name,
      description: [fmtDur(line.minutes * 60_000), cfg.hourlyRate ? money(line.amount, cfg.currency) : '']
        .filter(Boolean)
        .join(' · '),
      detail: line.description,
      // Le temps non attribué ne part sur une facture que si on le coche.
      picked: i < analysis.features.length,
      line,
    })),
    {
      canPickMany: true,
      ignoreFocusOut: true,
      title: vscode.l10n.t('Features to include'),
      placeHolder: vscode.l10n.t('Uncheck the work you do not want to bill'),
    },
  );
  if (!picked?.length) return;
  const included = picked.map((p) => p.line);
  const from = localDay(Math.max(period.since, units[0].start));

  const doc = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: statementMarkdown({
      project,
      from,
      to: localDay(units[units.length - 1].end),
      included,
      excluded: lines.filter((l) => !included.includes(l)),
      cfg,
      grouping: model ? vscode.l10n.t('local AI ({0})', model) : vscode.l10n.t('by commits'),
      failedUnits: analysis.failedUnits,
    }),
  });
  await vscode.window.showTextDocument(doc);

  const exportCsv = vscode.l10n.t('Export as CSV');
  const openSettings = vscode.l10n.t('Open settings');
  const ready = vscode.l10n.t('Project Timeline: statement ready. Check the grouping before billing.');
  const choice = cfg.hourlyRate
    ? await vscode.window.showInformationMessage(ready, exportCsv)
    : await vscode.window.showInformationMessage(
        `${ready} ${vscode.l10n.t('Set an hourly rate to get amounts.')}`,
        exportCsv,
        openSettings,
      );
  if (choice === exportCsv) {
    await save(`${project}-${from}.csv`, statementCsv(included, cfg.currency));
  } else if (choice === openSettings) {
    await vscode.commands.executeCommand('workbench.action.openSettings', 'projectTracker.billing');
  }
}

async function pickPeriod(): Promise<Period | undefined> {
  const now = new Date();
  const month = (offset: number) => new Date(now.getFullYear(), now.getMonth() + offset, 1).getTime();
  const picked = await vscode.window.showQuickPick(
    [
      { label: vscode.l10n.t('This month'), period: { since: month(0), until: now.getTime() } },
      { label: vscode.l10n.t('Last month'), period: { since: month(-1), until: month(0) - 1 } },
      {
        label: vscode.l10n.t('Last 30 days'),
        period: { since: now.getTime() - 30 * 24 * 3600_000, until: now.getTime() },
      },
      { label: vscode.l10n.t('All time'), period: { since: 0, until: now.getTime() } },
      { label: vscode.l10n.t('Custom period…'), period: undefined },
    ],
    { title: vscode.l10n.t('Bill by feature'), placeHolder: vscode.l10n.t('Period to bill') },
  );
  if (!picked || picked.period) return picked?.period;

  const invalid = vscode.l10n.t('Enter a valid date (YYYY-MM-DD)');
  const first = await vscode.window.showInputBox({
    prompt: vscode.l10n.t('First day (YYYY-MM-DD)'),
    value: localDay(month(0)),
    ignoreFocusOut: true,
    validateInput: (v) => (parseDay(v) ? undefined : invalid),
  });
  const since = first ? parseDay(first) : null;
  if (!since) return undefined;
  const last = await vscode.window.showInputBox({
    prompt: vscode.l10n.t('Last day, included (YYYY-MM-DD)'),
    value: localDay(Math.max(now.getTime(), since.getTime())),
    ignoreFocusOut: true,
    validateInput: (v) => {
      const d = parseDay(v);
      if (!d) return invalid;
      return d < since ? vscode.l10n.t('The last day must not be before the first day') : undefined;
    },
  });
  const end = last ? parseDay(last) : null;
  if (!end) return undefined;
  return {
    since: since.getTime(),
    until: new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1).getTime() - 1,
  };
}

/** `model` absent = regroupement par commits. undefined = annulé. */
async function pickMethod(
  ctx: vscode.ExtensionContext,
  cfg: BillingConfig,
): Promise<{ model?: string } | undefined> {
  let models: LocalModel[] = [];
  let problem = '';
  try {
    models = await listModels(cfg.aiEndpoint);
    if (!models.length) problem = vscode.l10n.t('Ollama has no usable local model installed.');
  } catch (e) {
    log(`Ollama unavailable: ${e}`);
    problem = vscode.l10n.t('Ollama is not reachable. Start it, then run the command again to use local AI.');
  }
  // Passe par la liste filtrée : un modèle « cloud » configuré par erreur n'est pas utilisé.
  const configured = models.find((m) => m.name === cfg.aiModel || m.name === `${cfg.aiModel}:latest`);
  if (configured) return { model: configured.name };

  const last = ctx.globalState.get<string>(LAST_MODEL_KEY);
  models.sort((a, b) => Number(b.name === last) - Number(a.name === last));
  const choices: Array<vscode.QuickPickItem & { model?: string }> = models.map((m) => ({
    label: m.name,
    description: `${vscode.l10n.t('Local AI')} · ${(m.sizeBytes / 1e9).toFixed(1)} GB`,
    model: m.name,
  }));
  choices.push({
    label: vscode.l10n.t('Group by commits, without AI'),
    detail: vscode.l10n.t('Uses the scope or subject of each commit'),
  });
  const picked = await vscode.window.showQuickPick(choices, {
    title: vscode.l10n.t('Bill by feature'),
    placeHolder: problem || vscode.l10n.t('How to group the work'),
    ignoreFocusOut: true,
  });
  if (picked?.model) await ctx.globalState.update(LAST_MODEL_KEY, picked.model);
  return picked && { model: picked.model };
}

async function analyze(
  units: WorkUnit[],
  model: string | undefined,
  cfg: BillingConfig,
  root: string,
  project: string,
): Promise<{ analysis: FeatureAnalysis; model?: string } | undefined> {
  if (!model) return { analysis: groupByCommits(units) };
  const abort = new AbortController();
  try {
    const context = await projectContext(root, project);
    const analysis = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t('Project Timeline: analyzing work by feature'),
        cancellable: true,
      },
      (progress, token) => {
        token.onCancellationRequested(() => abort.abort());
        return analyzeWithModel(
          units,
          context,
          vscode.env.language,
          (system, user, schema) => chatJson(cfg.aiEndpoint, model, system, user, schema, abort.signal),
          (done, total) =>
            progress.report({
              message: done
                ? vscode.l10n.t('step {0} of {1}', Math.min(done + 1, total), total)
                : vscode.l10n.t('identifying features…'),
              increment: done ? 100 / total : 0,
            }),
        );
      },
    );
    return { analysis, model };
  } catch (e) {
    if (abort.signal.aborted) return undefined;
    log(`local AI analysis failed: ${e}`);
    const fallback = vscode.l10n.t('Group by commits, without AI');
    const reason = e instanceof Error ? e.message : String(e);
    const choice = await vscode.window.showErrorMessage(
      vscode.l10n.t('Project Timeline: the local AI analysis failed ({0}).', reason),
      fallback,
    );
    return choice === fallback ? { analysis: groupByCommits(units) } : undefined;
  }
}

/** Nom, description et début du README : de quoi comprendre le métier du projet. */
async function projectContext(root: string, project: string): Promise<string> {
  const parts = [`Name: ${project}`];
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
    if (typeof pkg.description === 'string' && !pkg.description.startsWith('%')) {
      parts.push(`Description: ${pkg.description}`);
    }
  } catch {
    /* pas un projet npm */
  }
  const readme = (await fs.readdir(root)).find((f) => /^readme(\.(md|txt|rst))?$/i.test(f));
  if (readme) {
    const text = await fs.readFile(path.join(root, readme), 'utf8');
    parts.push(
      text
        .replace(/!\[[^\]]*\]\([^)]*\)|<[^>]+>/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, 2_500),
    );
  }
  return parts.join('\n');
}
