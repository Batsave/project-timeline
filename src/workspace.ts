import * as vscode from 'vscode';
import * as path from 'node:path';
import { isCwdUnder } from './core/slug.js';

/** Le workspace « courant » suivi : le premier dossier ouvert (MVP mono-projet). */
export function currentWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/** Nom de projet = basename du dossier racine. */
export function currentProjectName(): string {
  const root = currentWorkspaceRoot();
  return root ? path.basename(root) : 'unknown';
}

export function relToWorkspace(fsPath: string): string {
  const root = currentWorkspaceRoot();
  if (root && isCwdUnder(root, fsPath)) {
    return path.relative(root, fsPath).replace(/\\/g, '/');
  }
  return fsPath.replace(/\\/g, '/');
}
