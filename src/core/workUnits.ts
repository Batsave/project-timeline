/**
 * Découpe le temps MESURÉ en blocs de travail (~15 min ou plus), chacun accompagné de ses
 * indices : demandes aux agents, fichiers touchés, commits. PURE.
 *
 * Invariant de facturation : la somme des blocs = l'union des sessions de la période.
 * Deux sessions qui se chevauchent ne sont jamais comptées deux fois, et une session
 * mesurée prime toujours sur une session estimée (backfill).
 */
import type {
  AgentTurnPayload,
  CommitPayload,
  FileEditPayload,
  FileFsPayload,
  SessionPayload,
  TrackEvent,
} from './types.js';
import type { WorkSignal } from './promptSignals.js';

/**
 * Temps facturable d'une session :
 *  - tracked     : toute la session, y compris l'inactivité tolérée
 *  - active      : interaction éditeur OU agent actif
 *  - interaction : interaction éditeur seule (exclut l'agent qui travaille seul)
 */
export type TimeBasis = 'tracked' | 'active' | 'interaction';

export interface WorkUnit {
  id: number;
  start: number;
  end: number;
  billableMs: number;
  /** true = issu d'une session reconstruite, pas mesurée. */
  estimated: boolean;
  prompts: string[];
  files: string[];
  commits: string[];
  /** commit suivant (< 24 h) : indice faible quand le travail n'a pas été commité dans le bloc. */
  nextCommit?: string;
  agentCostUSD: number;
}

export interface WorkUnitInput {
  events: TrackEvent[];
  signals: WorkSignal[];
  project: string;
  since: number;
  until: number;
  basis: TimeBasis;
}

interface Interval {
  start: number;
  end: number;
}

const MIN_UNIT_MS = 15 * 60_000;
const COMMIT_CLUSTER_MS = 5 * 60_000;
const PROMPT_CARRY_MS = 2 * 3600_000;
const NEXT_COMMIT_MS = 24 * 3600_000;
const MAX_PROMPTS = 6;
const MAX_FILES = 10;

export function buildWorkUnits(input: WorkUnitInput): WorkUnit[] {
  const events = input.events.filter((e) => e.project === input.project);
  const commits = events
    .filter((e) => e.type === 'commit')
    .map((e) => ({ ts: Date.parse(e.ts), message: (e.payload as CommitPayload).message }))
    .sort((a, b) => a.ts - b.ts);
  const prompts = input.signals.filter((s) => s.kind === 'prompt').sort((a, b) => a.ts - b.ts);
  const files = [
    ...events
      .filter((e) => e.type === 'file_edit' || e.type === 'file_fs')
      .map((e) => ({ ts: Date.parse(e.ts), file: (e.payload as FileEditPayload | FileFsPayload).file })),
    ...input.signals.filter((s) => s.kind === 'file').map((s) => ({ ts: s.ts, file: s.text })),
  ].sort((a, b) => a.ts - b.ts);

  const units: WorkUnit[] = [];
  for (const piece of billablePieces(events, input)) {
    for (const slice of slicePiece(piece, prompts.map((p) => p.ts), commits.map((c) => c.ts))) {
      const inside = <T extends { ts: number }>(xs: T[]) =>
        xs.filter((x) => x.ts >= slice.start && x.ts < slice.end);
      const own = inside(prompts).map((p) => p.text);
      // Un agent travaille souvent sur plusieurs blocs après une seule demande.
      const carried = prompts.filter((p) => p.ts < slice.start && slice.start - p.ts < PROMPT_CARRY_MS).at(-1);
      units.push({
        id: 0,
        start: slice.start,
        end: slice.end,
        billableMs: (slice.end - slice.start) * piece.ratio,
        estimated: piece.estimated,
        prompts: own.length ? own.slice(0, MAX_PROMPTS) : carried ? [carried.text] : [],
        files: [...new Set(inside(files).map((f) => f.file))].slice(0, MAX_FILES),
        commits: slice.commitIndexes.map((i) => commits[i].message),
        nextCommit: commits.find((c) => c.ts > slice.end && c.ts - slice.end < NEXT_COMMIT_MS)?.message,
        agentCostUSD: 0,
      });
    }
  }
  units.sort((a, b) => a.start - b.start);
  units.forEach((u, i) => (u.id = i + 1));
  attachAgentCost(units, events, input);
  return units;
}

/** Intervalles de session sans chevauchement, avec la part facturable de chacun. */
function billablePieces(
  events: TrackEvent[],
  { since, until, basis }: WorkUnitInput,
): Array<Interval & { ratio: number; estimated: boolean }> {
  const sessions = events
    .filter((e) => e.type === 'session')
    .map((e) => ({ payload: e.payload as SessionPayload, span: sessionSpan(e) }))
    .filter((s) => s.payload.durationMs > 0)
    .sort(
      (a, b) =>
        Number(!!a.payload.estimated) - Number(!!b.payload.estimated) || a.span.start - b.span.start,
    );

  const taken: Interval[] = [];
  const out: Array<Interval & { ratio: number; estimated: boolean }> = [];
  for (const { payload: p, span } of sessions) {
    const clipped = { start: Math.max(span.start, since), end: Math.min(span.end, until) };
    if (clipped.end <= clipped.start) continue;
    const billable =
      basis === 'tracked' ? p.durationMs : basis === 'active' ? p.durationMs - p.idleMs : p.interactionMs;
    const ratio = Math.min(1, Math.max(0, billable / p.durationMs));
    for (const free of subtract(clipped, taken)) {
      out.push({ ...free, ratio, estimated: !!p.estimated });
      taken.push(free);
    }
  }
  return out;
}

/** Le début exact d'une session mesurée est encodé dans son id (`s_2026-08-30T20-09-28-140_xxxx`). */
function sessionSpan(e: TrackEvent): Interval {
  const { durationMs } = e.payload as SessionPayload;
  const end = Date.parse(e.ts);
  const m = /s_(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})_/.exec(e.eventId);
  const start = m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : end - durationMs;
  return { start, end: start + durationMs };
}

function subtract(base: Interval, taken: Interval[]): Interval[] {
  let free = [base];
  for (const t of taken) {
    free = free.flatMap((f) => {
      if (t.end <= f.start || t.start >= f.end) return [f];
      return [
        { start: f.start, end: t.start },
        { start: t.end, end: f.end },
      ].filter((i) => i.end > i.start);
    });
  }
  return free;
}

/**
 * Coupe à chaque commit, et à chaque nouvelle demande dès que le bloc atteint 15 min.
 * Des commits rapprochés (travail découpé à la fin) se partagent le bloc à parts égales,
 * sinon le premier prendrait tout le temps.
 */
function slicePiece(
  piece: Interval,
  promptTs: number[],
  commitTs: number[],
): Array<Interval & { commitIndexes: number[] }> {
  const out: Array<Interval & { commitIndexes: number[] }> = [];
  const commits = commitTs.map((ts, i) => ({ ts, i })).filter((c) => c.ts > piece.start && c.ts <= piece.end);
  const clusters: Array<typeof commits> = [];
  for (const c of commits) {
    const last = clusters.at(-1);
    if (last && c.ts - last[last.length - 1].ts < COMMIT_CLUSTER_MS) last.push(c);
    else clusters.push([c]);
  }

  let cursor = piece.start;
  const cutAtPrompts = (end: number): void => {
    for (const ts of promptTs) {
      if (ts - cursor >= MIN_UNIT_MS && end - ts >= MIN_UNIT_MS) {
        out.push({ start: cursor, end: ts, commitIndexes: [] });
        cursor = ts;
      }
    }
  };
  for (const cluster of clusters) {
    const end = cluster[cluster.length - 1].ts;
    cutAtPrompts(end);
    const share = (end - cursor) / cluster.length;
    cluster.forEach((c, k) => {
      out.push({ start: cursor + share * k, end: cursor + share * (k + 1), commitIndexes: [c.i] });
    });
    cursor = end;
  }
  if (piece.end > cursor) {
    cutAtPrompts(piece.end);
    out.push({ start: cursor, end: piece.end, commitIndexes: [] });
  }
  return out;
}

/** Chaque tour d'agent de la période va au bloc qui le contient, sinon au plus proche. */
function attachAgentCost(units: WorkUnit[], events: TrackEvent[], { since, until }: WorkUnitInput): void {
  if (!units.length) return;
  for (const e of events) {
    if (e.type !== 'agent_turn') continue;
    const ts = Date.parse(e.ts);
    const cost = (e.payload as AgentTurnPayload).costEstimateUSD;
    if (!cost || ts < since || ts > until) continue;
    let best = units[0];
    let bestDistance = Infinity;
    for (const u of units) {
      const distance = ts < u.start ? u.start - ts : ts > u.end ? ts - u.end : 0;
      if (distance < bestDistance) {
        best = u;
        bestDistance = distance;
      }
    }
    best.agentCostUSD += cost;
  }
}
