/**
 * Extrait d'une ligne de transcript (Claude Code / Codex CLI) ce qui aide à comprendre
 * SUR QUOI portait le travail : la demande de l'utilisateur et les fichiers modifiés par
 * l'agent. PURE. Ces textes ne sont jamais enregistrés : ils servent le temps d'une analyse.
 */
export interface WorkSignal {
  ts: number;
  kind: 'prompt' | 'file';
  text: string;
}

const MAX_PROMPT_CHARS = 300;

/** Retire les blocs injectés par les outils (<system-reminder>…, <ide_selection>…). */
export function cleanPrompt(raw: string): string {
  let text = raw;
  for (let previous = ''; previous !== text; ) {
    previous = text;
    text = text.replace(/<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (/^(\[Request interrupted|Caveat: )/.test(text)) return '';
  return text.length > MAX_PROMPT_CHARS ? text.slice(0, MAX_PROMPT_CHARS - 1) + '…' : text;
}

export function claudeSignals(line: string): WorkSignal[] {
  const obj = parse(line);
  const ts = Date.parse(obj?.timestamp);
  if (!obj || Number.isNaN(ts)) return [];
  const content = obj.message?.content;

  if (obj.type === 'user') {
    if (obj.isMeta || obj.isSidechain || obj.isCompactSummary) return [];
    const raw =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n')
          : '';
    return promptSignal(ts, raw);
  }
  if (obj.type === 'assistant' && Array.isArray(content)) {
    return content
      .filter((b) => b?.type === 'tool_use' && /^(Edit|MultiEdit|Write|NotebookEdit)$/.test(b.name))
      .map((b) => b.input?.file_path ?? b.input?.notebook_path)
      .filter((p): p is string => typeof p === 'string' && p !== '')
      .map((text) => ({ ts, kind: 'file' as const, text }));
  }
  return [];
}

export function codexSignals(line: string): WorkSignal[] {
  const obj = parse(line);
  const ts = Date.parse(obj?.timestamp);
  if (!obj || Number.isNaN(ts) || obj.payload?.type !== 'user_message') return [];
  return promptSignal(ts, String(obj.payload.message ?? ''));
}

function promptSignal(ts: number, raw: string): WorkSignal[] {
  const text = cleanPrompt(raw);
  return text ? [{ ts, kind: 'prompt', text }] : [];
}

function parse(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
