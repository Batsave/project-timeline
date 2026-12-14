/**
 * Relit les transcripts Claude Code / Codex CLI du projet pour retrouver les demandes et les
 * fichiers modifiés sur une période. Lecture seule, à la demande, rien n'est enregistré.
 * Claude Code purge ses transcripts après ~30 jours : au-delà, seuls commits et fichiers restent.
 */
import { createReadStream, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { projectPathToClaudeSlug, isCwdUnder } from '../core/slug.js';
import { claudeSignals, codexSignals, type WorkSignal } from '../core/promptSignals.js';
import { log } from '../store/store.js';

export interface AgentDirs {
  claudeProjectsDir: string;
  codexSessionsDir: string;
}

export async function readWorkSignals(
  dirs: AgentDirs,
  root: string,
  since: number,
  until: number,
): Promise<WorkSignal[]> {
  const claudeDir = path.join(dirs.claudeProjectsDir, projectPathToClaudeSlug(root));
  const signals: WorkSignal[] = [];
  for (const file of await recentJsonl(claudeDir, since, false)) {
    signals.push(...(await readSignals(file, claudeSignals)));
  }
  for (const file of await recentJsonl(dirs.codexSessionsDir, since, true)) {
    if (await codexBelongsTo(file, root)) signals.push(...(await readSignals(file, codexSignals)));
  }

  return signals.flatMap((s) => {
    if (s.ts < since || s.ts > until) return [];
    if (s.kind === 'prompt') return [s];
    if (!isCwdUnder(root, s.text)) return [];
    return [{ ...s, text: path.relative(root, s.text).replace(/\\/g, '/') }];
  });
}

async function recentJsonl(dir: string, since: number, recursive: boolean): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir, { recursive });
  } catch {
    return []; // agent non installé
  }
  const out: string[] = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const full = path.join(dir, name);
    const st = await fs.stat(full).catch(() => null);
    if (st && st.mtimeMs >= since) out.push(full);
  }
  return out;
}

/** Le `cwd` est au début de la 1re ligne (session_meta) : inutile de lire tout le fichier. */
async function codexBelongsTo(file: string, root: string): Promise<boolean> {
  const fh = await fs.open(file, 'r').catch(() => null);
  if (!fh) return false;
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(4096), 0, 4096, 0);
    const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(buffer.toString('utf8', 0, bytesRead));
    return !!m && isCwdUnder(root, JSON.parse(m[1]));
  } catch {
    return false;
  } finally {
    await fh.close();
  }
}

async function readSignals(file: string, parse: (line: string) => WorkSignal[]): Promise<WorkSignal[]> {
  const out: WorkSignal[] = [];
  try {
    const lines = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) out.push(...parse(line));
  } catch (e) {
    log(`transcript ${path.basename(file)} not read: ${e}`);
  }
  return out;
}
