import { promises as fs } from 'node:fs';
import * as path from 'node:path';

export type StorageMode = 'projectIgnored' | 'projectTracked' | 'global';
export const PROJECT_DATA_DIR = '.project-timeline';

/** Git's local exclude file keeps frequent, private data out of commits. */
export async function configureProjectGitIgnore(
  workspaceRoot: string,
  mode: Exclude<StorageMode, 'global'>,
): Promise<boolean> {
  const git = await findGitDirectory(workspaceRoot);
  if (!git) return false;
  const rel = path.relative(git.repoRoot, workspaceRoot).replace(/\\/g, '/');
  if (rel.startsWith('../') || rel === '..') return false;
  const pattern = `/${rel ? rel + '/' : ''}${PROJECT_DATA_DIR}/`;
  const marker = `# Project Timeline managed ignore: ${pattern}`;
  const excludePath = path.join(git.gitDir, 'info', 'exclude');
  await fs.mkdir(path.dirname(excludePath), { recursive: true });
  let content = '';
  try {
    content = await fs.readFile(excludePath, 'utf8');
  } catch (e) {
    if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
  }
  if (mode === 'projectTracked' && !content.includes(marker)) return true;
  if (mode === 'projectIgnored' && content.replace(/\r\n/g, '\n').includes(`${marker}\n${pattern}\n`)) return true;
  const lines = content.split(/\r?\n/);
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === marker && lines[i + 1] === pattern) {
      i++;
    } else {
      kept.push(lines[i]);
    }
  }
  if (mode === 'projectIgnored') kept.push(marker, pattern);
  const next = kept.join('\n').replace(/\n*$/, '\n');
  if (next !== content) await fs.writeFile(excludePath, next, 'utf8');
  return true;
}

async function findGitDirectory(start: string): Promise<{ repoRoot: string; gitDir: string } | undefined> {
  let current = path.resolve(start);
  for (;;) {
    const dotGit = path.join(current, '.git');
    try {
      const st = await fs.stat(dotGit);
      if (st.isDirectory()) return { repoRoot: current, gitDir: dotGit };
      if (st.isFile()) {
        const pointer = (await fs.readFile(dotGit, 'utf8')).match(/^gitdir:\s*(.+)\s*$/m);
        if (pointer) {
          const worktreeGitDir = path.resolve(current, pointer[1].trim());
          let commonDir = worktreeGitDir;
          try {
            const commonPointer = (await fs.readFile(path.join(worktreeGitDir, 'commondir'), 'utf8')).trim();
            if (commonPointer) commonDir = path.resolve(worktreeGitDir, commonPointer);
          } catch (e) {
            if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
          }
          return { repoRoot: current, gitDir: commonDir };
        }
      }
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}
