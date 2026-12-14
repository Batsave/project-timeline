import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SessionPayload, TrackEvent } from '../src/core/types.js';
import { buildWorkUnits, type TimeBasis, type WorkUnit } from '../src/core/workUnits.js';
import { analyzeWithModel, fitLines, groupByCommits, unitsMs, type AskModel } from '../src/core/features.js';
import { claudeSignals, cleanPrompt, codexSignals, type WorkSignal } from '../src/core/promptSignals.js';
import { parseDay, statementCsv, statementLine } from '../src/core/statement.js';
import { parseLocalEndpoint, usableModels } from '../src/ai/ollama.js';

const MIN = 60_000;
const T0 = Date.parse('2026-10-05T09:00:00.000Z');
const at = (min: number) => new Date(T0 + min * MIN).toISOString();

function session(startMin: number, minutes: number, over: Partial<SessionPayload> = {}): TrackEvent {
  const id = new Date(T0 + startMin * MIN).toISOString().replace(/[:.]/g, '-').replace('Z', '');
  return {
    eventId: over.estimated ? `session:bf_${startMin}:0` : `session:s_${id}_abcd:0`,
    ts: at(startMin + minutes),
    project: 'p',
    sessionId: 'boot',
    type: 'session',
    payload: {
      durationMs: minutes * MIN,
      focusMs: 0,
      interactionMs: 0,
      agentPresentMs: 0,
      agentOnlyMs: 0,
      focusOnlyMs: 0,
      idleMs: 0,
      ...over,
    },
  };
}

function commit(min: number, message: string): TrackEvent {
  return {
    eventId: `commit:${min}`,
    ts: at(min),
    project: 'p',
    sessionId: 's',
    type: 'commit',
    payload: { hash: String(min), message, author: 'a', branch: 'main', insertions: 1, deletions: 0, filesChanged: 1 },
  };
}

const prompt = (min: number, text: string): WorkSignal => ({ ts: T0 + min * MIN, kind: 'prompt', text });

function units(events: TrackEvent[], signals: WorkSignal[] = [], basis: TimeBasis = 'tracked'): WorkUnit[] {
  return buildWorkUnits({ events, signals, project: 'p', since: 0, until: T0 + 1e10, basis });
}
const minutes = (us: WorkUnit[]) => Math.round(unitsMs(us) / MIN);

test('overlapping sessions are billed once, and measured time wins over reconstructed time', () => {
  const us = units([session(0, 120, { estimated: true }), session(30, 60), session(60, 60)]);
  assert.equal(minutes(us), 120);
  assert.equal(minutes(us.filter((u) => u.estimated)), 30);
});

test('splitting into units never changes the total', () => {
  const us = units(
    [session(0, 200), commit(50, 'feat: a'), commit(130, 'fix: b')],
    [prompt(1, 'x'), prompt(20, 'y'), prompt(22, 'z'), prompt(100, 'w')],
  );
  assert.ok(us.length > 3);
  assert.equal(minutes(us), 200);
});

test('commits made back to back share the time instead of the first one taking it all', () => {
  const us = units([session(0, 60), commit(58, 'feat: a'), commit(60, 'feat: b')]);
  assert.deepEqual(us.map((u) => [u.commits[0], Math.round(u.billableMs / MIN)]), [['feat: a', 30], ['feat: b', 30]]);
});

test('time basis and period bounds limit billable time', () => {
  const s = session(0, 60, { idleMs: 15 * MIN, interactionMs: 10 * MIN });
  assert.equal(minutes(units([s], [], 'tracked')), 60);
  assert.equal(minutes(units([s], [], 'active')), 45);
  assert.equal(minutes(units([s], [], 'interaction')), 10);
  const clipped = buildWorkUnits({
    events: [s], signals: [], project: 'p', since: T0 + 30 * MIN, until: T0 + 1e9, basis: 'tracked',
  });
  assert.equal(minutes(clipped), 30);
});

test('agent cost is fully distributed, even for turns outside a session', () => {
  const turn = (min: number, cost: number): TrackEvent => ({
    eventId: `t${min}`, ts: at(min), project: 'p', sessionId: 's', type: 'agent_turn',
    payload: { agent: 'claude', costEstimateUSD: cost },
  });
  const us = units([session(0, 30), session(100, 30), turn(10, 1), turn(90, 2)]);
  assert.deepEqual(us.map((u) => u.agentCostUSD), [1, 2]);
});

test('without AI, work is grouped by commit scope and uncommitted work stays visible', () => {
  const r = groupByCommits(
    units([session(0, 30), commit(30, 'feat(auth): login'), session(40, 30), commit(70, 'fix(auth): logout'), session(5000, 20)]),
  );
  assert.deepEqual(r.features.map((f) => [f.name, minutes(f.units)]), [['auth', 60]]);
  assert.equal(minutes(r.unattributed), 20);
});

function fakeModel(assign: (ids: number[]) => unknown): AskModel {
  return async (_system, _user, schema: any) => {
    if (schema.properties.features) {
      return { features: [{ name: 'Login', description: 'd' }, { name: 'login', description: 'dup' }, { name: 'Export', description: '' }] };
    }
    return assign(schema.properties.assignments.items.properties.block.enum);
  };
}

test('the model can only move time between features: invalid answers stay unattributed', async () => {
  const us = units([session(0, 30), commit(30, 'a'), session(40, 30), commit(70, 'b'), session(80, 30), commit(110, 'c')]);
  const r = await analyzeWithModel(us, 'ctx', 'fr', fakeModel((ids) => ({
    assignments: [
      { block: ids[0], feature: 1, minutes: 9999 },
      { block: ids[0], feature: 2 },
      { block: ids[1], feature: 99 },
      { block: 4242, feature: 1 },
    ],
  })));
  assert.deepEqual(r.features.map((f) => [f.name, minutes(f.units)]), [['Login', 30]]);
  assert.equal(minutes(r.unattributed), 60);
});

test('an unreadable batch is reported, while a stopped server aborts the analysis', async () => {
  const us = units([session(0, 30), commit(30, 'a')]);
  const broken = await analyzeWithModel(us, '', 'fr', fakeModel(() => JSON.parse('{"assig')));
  assert.equal(broken.failedUnits, 1);
  assert.equal(minutes(broken.unattributed), 30);
  await assert.rejects(
    analyzeWithModel(us, '', 'fr', fakeModel(() => { throw new Error('ECONNREFUSED'); })),
    /ECONNREFUSED/,
  );
});

test('a long work log is sampled over the whole period within the size limit', () => {
  const lines = Array.from({ length: 900 }, (_, i) => `${i} ${'x'.repeat(400)}`);
  const text = fitLines(lines, 15_000);
  assert.ok(text.length <= 15_000);
  const kept = text.split('\n');
  assert.ok(kept[0].startsWith('0 ') && Number(kept.at(-1)!.split(' ')[0]) > 850);
});

test('transcripts yield the user request and edited files, without injected blocks', () => {
  assert.equal(cleanPrompt('<ide_selection>secret</ide_selection> fix\n the <b>login</b>'), 'fix the');
  const user = (extra: object, content: unknown) =>
    JSON.stringify({ type: 'user', timestamp: at(0), message: { content }, ...extra });
  assert.deepEqual(claudeSignals(user({}, 'add export')).map((s) => s.text), ['add export']);
  assert.deepEqual(claudeSignals(user({}, [{ type: 'tool_result', content: 'noise' }])), []);
  assert.deepEqual(claudeSignals(user({ isMeta: true }, 'noise')), []);
  assert.deepEqual(claudeSignals('{broken'), []);
  const tool = { type: 'assistant', timestamp: at(0), message: { content: [
    { type: 'tool_use', name: 'Edit', input: { file_path: 'C:\\p\\a.ts' } },
    { type: 'tool_use', name: 'Read', input: { file_path: 'C:\\p\\b.ts' } },
  ] } };
  assert.deepEqual(claudeSignals(JSON.stringify(tool)).map((s) => s.text), ['C:\\p\\a.ts']);
  const codex = { timestamp: at(0), type: 'event_msg', payload: { type: 'user_message', message: 'hello' } };
  assert.deepEqual(codexSignals(JSON.stringify(codex)).map((s) => s.text), ['hello']);
});

test('the amount always matches the displayed rounded time', () => {
  const [u] = units([session(0, 52)]);
  const line = statementLine({ name: 'a', description: '', units: [u] }, 80, 15);
  assert.equal(line.minutes, 45);
  assert.equal(line.amount, 60);
});

test('CSV cells are quoted and cannot start a spreadsheet formula', () => {
  const [u] = units([session(0, 30)]);
  const csv = statementCsv([statementLine({ name: '=HYPERLINK("x")', description: 'a, b', units: [u] }, 0, 1)], 'EUR');
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")","a, b",30,0.50`));
});

test('impossible dates are rejected', () => {
  assert.equal(parseDay('2026-02-31'), null);
  assert.equal(parseDay('2026-2-1'), null);
  assert.equal(parseDay('2026-02-28')?.getDate(), 28);
});

test('only this machine is contacted, and Ollama cloud models are excluded', () => {
  for (const ok of ['http://127.0.0.1:11434', 'http://localhost:11434', 'http://[::1]:11434']) {
    assert.ok(parseLocalEndpoint(ok));
  }
  for (const bad of ['http://192.168.1.10:11434', 'https://ollama.com', 'http://localhost.evil.com', 'http://127.0.0.1@evil.com']) {
    assert.throws(() => parseLocalEndpoint(bad));
  }
  const tags = { models: [
    { name: 'gemma3:12b', size: 8e9 },
    { name: 'gpt-oss:120b-cloud', size: 300 },
    { name: 'mine:latest', remote_host: 'https://ollama.com' },
    { name: 'nomic-embed-text:latest' },
    { name: 'bge-m3:latest', details: { family: 'bert' } },
  ] };
  assert.deepEqual(usableModels(tags).map((m) => m.name), ['gemma3:12b']);
});
