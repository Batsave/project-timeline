/**
 * Persistance disque dans le dossier sélectionné (projet par défaut, global en option).
 * - events.jsonl   : log append-only
 * - offsets.json   : cache d'optimisation {absPathSource: byteOffset} (pas une source de vérité)
 * - git-cursor.json: {repoRoot: lastHash}
 * - heartbeat.json : session ouverte pour recovery
 * - data-version.json : version de l'extension / du calcul ayant produit la log (migrations)
 * - legacy-sync.json : empreinte de l'ancien journal global déjà rapatrié
 * - git-history-cache.json : cache des statistiques Git au dernier commit
 */
import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { encodeEvent, decodeEvents } from '../core/jsonl.js';
import type { TrackEvent } from '../core/types.js';
import type { GitHistoryStats } from '../core/gitStats.js';
import { missingLegacyEvents } from './legacyImport.js';

interface SourceFingerprint {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

function fingerprint(st: import('node:fs').Stats): SourceFingerprint {
  return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
}

function sameFingerprint(a: SourceFingerprint | null, b: SourceFingerprint): boolean {
  return a?.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

export class Store {
  private dir: string;
  private eventsPath: string;
  private offsetsPath: string;
  private gitCursorPath: string;
  private heartbeatPath: string;
  private dataVersionPath: string;
  private legacySyncPath: string;
  private gitHistoryCachePath: string;
  private lockPath: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private eventsCache?: { mtimeMs: number; size: number; events: TrackEvent[] };

  constructor(ctx: vscode.ExtensionContext, directory = ctx.globalStorageUri.fsPath) {
    this.dir = directory;
    this.eventsPath = path.join(this.dir, 'events.jsonl');
    this.offsetsPath = path.join(this.dir, 'offsets.json');
    this.gitCursorPath = path.join(this.dir, 'git-cursor.json');
    this.heartbeatPath = path.join(this.dir, 'heartbeat.json');
    this.dataVersionPath = path.join(this.dir, 'data-version.json');
    this.legacySyncPath = path.join(this.dir, 'legacy-sync.json');
    this.gitHistoryCachePath = path.join(this.dir, 'git-history-cache.json');
    this.lockPath = path.join(this.dir, 'migration.lock');
  }

  get dataFolder(): string {
    return this.dir;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
  }

  /** Reconcile the old shared store on load. The old file remains untouched. */
  async importLegacyProject(legacy: Store, project: string): Promise<number> {
    if (this.dir === legacy.dir) return 0;
    let source: SourceFingerprint;
    try {
      source = fingerprint(await fs.stat(legacy.eventsPath));
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return 0;
      throw e;
    }
    let localExists = true;
    try {
      await fs.stat(this.eventsPath);
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'ENOENT') localExists = false;
      else throw e;
    }
    const synced = await this.readJson<SourceFingerprint | null>(this.legacySyncPath, null);
    if (localExists && sameFingerprint(synced, source)) return 0;

    const legacyEvents = await legacy.readAllEvents();
    const localEvents = await this.readAllEvents();
    const missing = missingLegacyEvents(localEvents, legacyEvents, project);
    if (missing.length) {
      // Newly imported events may use older token/pricing rules. Revisit them
      // before trackers and dashboards start, even if local data was current.
      if (missing.some((e) => e.type === 'agent_turn' || e.type === 'agent_session')) {
        await this.saveDataVersion({ extensionVersion: 'legacy-import', calcVersion: 0 });
      }
      await this.appendMany(missing);
    }
    const currentSource = fingerprint(await fs.stat(legacy.eventsPath));
    if (sameFingerprint(source, currentSource)) {
      await this.writeJson(this.legacySyncPath, source);
    }
    return missing.length;
  }

  /** Batch append for history recovery; serialized with regular live writes. */
  private appendMany(events: TrackEvent[]): Promise<void> {
    if (!events.length) return Promise.resolve();
    const write = this.writeQueue.then(async () => {
      try {
        for (let i = 0; i < events.length; i += 1_000) {
          await fs.appendFile(this.eventsPath, events.slice(i, i + 1_000).map(encodeEvent).join(''), 'utf8');
        }
      } finally {
        this.eventsCache = undefined;
      }
    });
    this.writeQueue = write.catch((e) => log(`batch append failed: ${e}`));
    return write;
  }

  /** Append sérialisé : jamais deux écritures concurrentes sur le fichier. */
  append(ev: TrackEvent): Promise<void> {
    const write = this.writeQueue.then(async () => {
      await fs.appendFile(this.eventsPath, encodeEvent(ev), 'utf8');
      this.eventsCache = undefined;
    });
    this.writeQueue = write.catch((e) => log(`append failed: ${e}`));
    return write;
  }

  async readAllEvents(): Promise<TrackEvent[]> {
    try {
      await this.writeQueue;
      const st = await fs.stat(this.eventsPath);
      if (this.eventsCache?.mtimeMs === st.mtimeMs && this.eventsCache.size === st.size) {
        return this.eventsCache.events;
      }
      const content = await fs.readFile(this.eventsPath, 'utf8');
      const events = decodeEvents(content);
      this.eventsCache = { mtimeMs: st.mtimeMs, size: st.size, events };
      return events;
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'ENOENT') {
        return [];
      }
      log(`readAllEvents failed: ${e}`);
      throw e;
    }
  }

  /** Événements décodés + taille (octets) du fichier lu, pour `rewriteEvents`. */
  async readEventsSnapshot(): Promise<{ events: TrackEvent[]; size: number }> {
    try {
      const buf = await fs.readFile(this.eventsPath);
      return { events: decodeEvents(buf.toString('utf8')), size: buf.length };
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return { events: [], size: 0 };
      log(`readEventsSnapshot failed: ${e}`);
      throw e;
    }
  }

  /**
   * Remplace la log par `events` (compaction / migration). Le fichier est partagé par
   * toutes les fenêtres VS Code : ce qu'elles ont ajouté depuis le snapshot (octets au-delà
   * de `snapshotSize`) est recopié tel quel à la fin avant le remplacement atomique.
   */
  async rewriteEvents(events: TrackEvent[], snapshotSize: number): Promise<void> {
    const tmp = this.eventsPath + '.rewrite';
    const write = async (): Promise<void> => {
      const fh = await fs.open(tmp, 'w');
      try {
        const CHUNK = 5_000;
        for (let i = 0; i < events.length; i += CHUNK) {
          await fh.write(events.slice(i, i + CHUNK).map(encodeEvent).join(''));
        }
        const tail = await this.readFrom(snapshotSize);
        if (tail.length) {
          await fh.write(tail);
        }
      } finally {
        await fh.close();
      }
      await renameWithRetry(tmp, this.eventsPath);
      this.eventsCache = undefined;
    };
    this.writeQueue = this.writeQueue.then(write);
    await this.writeQueue;
  }

  private async readFrom(offset: number): Promise<Buffer> {
    const fh = await fs.open(this.eventsPath, 'r');
    try {
      const { size } = await fh.stat();
      if (size <= offset) {
        return Buffer.alloc(0);
      }
      const buf = Buffer.alloc(size - offset);
      await fh.read(buf, 0, buf.length, offset);
      return buf;
    } finally {
      await fh.close();
    }
  }

  async loadDataVersion(): Promise<{ extensionVersion: string; calcVersion: number } | null> {
    return this.readJson(this.dataVersionPath, null);
  }

  async saveDataVersion(v: { extensionVersion: string; calcVersion: number }): Promise<void> {
    await this.writeJson(this.dataVersionPath, v);
  }

  /** Verrou inter-fenêtres pour les migrations. Un verrou de plus de 10 min est ignoré. */
  async tryLock(): Promise<boolean> {
    try {
      const st = await fs.stat(this.lockPath);
      if (Date.now() - st.mtimeMs < 10 * 60_000) {
        return false;
      }
      await fs.rm(this.lockPath, { force: true });
    } catch {
      /* pas de verrou */
    }
    try {
      await (await fs.open(this.lockPath, 'wx')).close();
      return true;
    } catch {
      return false;
    }
  }

  async unlock(): Promise<void> {
    await fs.rm(this.lockPath, { force: true }).catch(() => undefined);
  }

  async loadOffsets(): Promise<Record<string, number>> {
    return this.readJson(this.offsetsPath, {});
  }

  async saveOffsets(offsets: Record<string, number>): Promise<void> {
    await this.writeJson(this.offsetsPath, offsets);
  }

  async loadGitCursor(): Promise<Record<string, string>> {
    return this.readJson(this.gitCursorPath, {});
  }

  async saveGitCursor(cursor: Record<string, string>): Promise<void> {
    await this.writeJson(this.gitCursorPath, cursor);
  }

  async loadGitHistoryCache(): Promise<{ version: number; root: string; head: string; stats: GitHistoryStats } | null> {
    return this.readJson(this.gitHistoryCachePath, null);
  }

  async saveGitHistoryCache(cache: { version: number; root: string; head: string; stats: GitHistoryStats }): Promise<void> {
    await this.writeJson(this.gitHistoryCachePath, cache);
  }

  async loadHeartbeat<T>(): Promise<T | null> {
    return this.readJson<T | null>(this.heartbeatPath, null);
  }

  async saveHeartbeat(hb: unknown): Promise<void> {
    await this.writeJson(this.heartbeatPath, hb);
  }

  async clearHeartbeat(): Promise<void> {
    try {
      await fs.rm(this.heartbeatPath, { force: true });
    } catch (e) {
      log(`clearHeartbeat failed: ${e}`);
    }
  }

  private async readJson<T>(p: string, fallback: T): Promise<T> {
    try {
      return JSON.parse(await fs.readFile(p, 'utf8')) as T;
    } catch {
      return fallback;
    }
  }

  private async writeJson(p: string, value: unknown): Promise<void> {
    const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(value), 'utf8');
      await renameWithRetry(tmp, p);
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      log(`writeJson ${path.basename(p)} failed: ${e}`);
      throw e;
    }
  }
}

/** Windows refuse de remplacer un fichier ouvert par un autre process : on réessaie. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (e) {
      if (attempt >= 20) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

let channel: vscode.OutputChannel | undefined;
export function setLogChannel(c: vscode.OutputChannel): void {
  channel = c;
}
export function log(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}`;
  channel?.appendLine(line);
}
