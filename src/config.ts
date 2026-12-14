import * as vscode from 'vscode';
import * as os from 'node:os';
import * as path from 'node:path';
import type { StorageMode } from './store/projectStorage.js';
import type { TimeBasis } from './core/workUnits.js';

export interface Config {
  storageMode: StorageMode;
  idleTimeoutMs: number;
  agentGraceMs: number;
  suspendOnScreenLock: boolean;
  minSessionMs: number;
  fileEditFlushMs: number;
  diagnosticsDebounceMs: number;
  claudeProjectsDir: string;
  codexSessionsDir: string;
}

export function readConfig(): Config {
  const c = vscode.workspace.getConfiguration('projectTracker');
  const claudeDir = c.get<string>('claudeProjectsDir', '').trim();
  const codexDir = c.get<string>('codexSessionsDir', '').trim();
  return {
    storageMode: c.get<StorageMode>('storageMode', 'projectIgnored'),
    idleTimeoutMs: c.get<number>('idleTimeoutMinutes', 10) * 60_000,
    agentGraceMs: c.get<number>('agentGraceMinutes', 3) * 60_000,
    suspendOnScreenLock: c.get<boolean>('suspendOnScreenLock', true),
    minSessionMs: c.get<number>('minSessionSeconds', 30) * 1000,
    fileEditFlushMs: c.get<number>('fileEditFlushSeconds', 60) * 1000,
    diagnosticsDebounceMs: c.get<number>('diagnosticsDebounceSeconds', 30) * 1000,
    claudeProjectsDir: claudeDir || path.join(os.homedir(), '.claude', 'projects'),
    codexSessionsDir: codexDir || path.join(os.homedir(), '.codex', 'sessions'),
  };
}

export interface BillingConfig {
  /** 0 = pas de montant, temps seul. */
  hourlyRate: number;
  currency: string;
  timeBasis: TimeBasis;
  roundingMinutes: number;
  aiEndpoint: string;
  aiModel: string;
}

/** Relu à chaque analyse : changer le taux ne demande pas de recharger la fenêtre. */
export function readBillingConfig(): BillingConfig {
  const c = vscode.workspace.getConfiguration('projectTracker');
  return {
    hourlyRate: Math.max(0, c.get<number>('billing.hourlyRate', 0)),
    currency: c.get<string>('billing.currency', 'EUR').trim().toUpperCase() || 'EUR',
    timeBasis: c.get<TimeBasis>('billing.timeBasis', 'active'),
    roundingMinutes: Math.max(1, c.get<number>('billing.roundingMinutes', 1)),
    aiEndpoint: c.get<string>('localAi.endpoint', 'http://127.0.0.1:11434'),
    aiModel: c.get<string>('localAi.model', '').trim(),
  };
}
