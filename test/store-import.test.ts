import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TrackEvent } from '../src/core/types.js';
import type { Store as StoreType } from '../src/store/store.js';

test('opening a project imports missing legacy events even when local history already exists', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'timeline-reconcile-'));
  try {
    // Store only needs VS Code's storage URI. The test uses real files.
    const { Store } = require('../src/store/store.js') as { Store: typeof StoreType };
    const global = path.join(root, 'global');
    const projectDir = path.join(root, 'project', '.project-timeline');
    const ctx = { globalStorageUri: { fsPath: global } } as ConstructorParameters<typeof StoreType>[0];
    const legacy = new Store(ctx);
    const local = new Store(ctx, projectDir);
    await legacy.init();
    await local.init();

    const event = (eventId: string, project = 'project', durationMs = 1000): TrackEvent => ({
      eventId, project, ts: '2026-01-01T00:00:00Z', sessionId: 's1', type: 'session', payload: { durationMs },
    });
    await legacy.append(event('shared'));
    await legacy.append({
      ...event('missing'), type: 'agent_turn',
      payload: { agent: 'claude', sessionUuid: 'u1', model: 'old', input: 1, output: 1, cacheCreate: 0, cacheRead: 0, costEstimateUSD: null, pricingVersion: null, calcVersion: 1 },
    });
    await legacy.append(event('other-project', 'other'));
    await local.append(event('shared', 'project', 2000));
    await local.append(event('local-only'));

    assert.equal(await local.importLegacyProject(legacy, 'project'), 1);
    assert.equal(await local.importLegacyProject(legacy, 'project'), 0);
    let imported = await local.readAllEvents();
    assert.deepEqual(imported.map((e) => e.eventId), ['shared', 'local-only', 'missing']);
    assert.deepEqual(imported[0].payload, { durationMs: 2000 });
    assert.deepEqual(await local.loadDataVersion(), { extensionVersion: 'legacy-import', calcVersion: 0 });

    await legacy.append(event('arrived-later'));
    assert.equal(await local.importLegacyProject(legacy, 'project'), 1);
    imported = await local.readAllEvents();
    assert.equal(imported.filter((e) => e.eventId === 'arrived-later').length, 1);
    assert.equal(imported.length, 4);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
