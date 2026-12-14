import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { configureProjectGitIgnore } from '../src/store/projectStorage.js';
import { isTimelineDataFile } from '../src/core/projectFiles.js';
import { missingLegacyEvents } from '../src/store/legacyImport.js';
import type { TrackEvent } from '../src/core/types.js';

test('tracking data is excluded from work statistics', () => {
  assert.equal(isTimelineDataFile('B:\\work\\.project-timeline\\events.jsonl'), true);
  assert.equal(isTimelineDataFile('src/.project-timeline/offsets.json'), true);
  assert.equal(isTimelineDataFile('src/project-timeline.ts'), false);
});

test('legacy import adds only missing project events and preserves local versions', () => {
  const first: TrackEvent = { eventId: 'same', ts: '2026-01-01T00:00:00Z', project: 'app', sessionId: 's1', type: 'session', payload: { durationMs: 1000 } };
  const newer = { ...first, payload: { durationMs: 2000 } };
  const missing = { ...first, eventId: 'missing' };
  const otherProject = { ...first, eventId: 'other', project: 'other' };
  const selected = missingLegacyEvents([newer], [first, missing, missing, otherProject], 'app');
  assert.deepEqual(selected, [missing]);
  assert.deepEqual(missingLegacyEvents([newer, ...selected], [first, missing, otherProject], 'app'), []);
});

test('project data is ignored locally, and tracked mode removes only its own rule', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'timeline-storage-'));
  try {
    const workspace = path.join(root, 'app');
    const info = path.join(root, '.git', 'info');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(info, { recursive: true });
    const exclude = path.join(info, 'exclude');
    await fs.writeFile(exclude, '# Keep this rule\n/private/\n');

    assert.equal(await configureProjectGitIgnore(workspace, 'projectIgnored'), true);
    const ignored = await fs.readFile(exclude, 'utf8');
    assert.match(ignored, /\/app\/\.project-timeline\//);
    assert.match(ignored, /\/private\//);
    await configureProjectGitIgnore(workspace, 'projectIgnored');
    assert.equal(await fs.readFile(exclude, 'utf8'), ignored);

    await configureProjectGitIgnore(workspace, 'projectTracked');
    const tracked = await fs.readFile(exclude, 'utf8');
    assert.doesNotMatch(tracked, /\.project-timeline/);
    assert.match(tracked, /\/private\//);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('project data works with a Git worktree pointer', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'timeline-worktree-'));
  try {
    const worktree = path.join(root, 'worktree');
    const gitDir = path.join(root, 'git-data');
    const commonDir = path.join(root, 'common-git-data');
    await fs.mkdir(worktree);
    await fs.mkdir(gitDir);
    await fs.mkdir(commonDir);
    await fs.writeFile(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    await fs.writeFile(path.join(gitDir, 'commondir'), '../common-git-data\n');
    assert.equal(await configureProjectGitIgnore(worktree, 'projectIgnored'), true);
    assert.match(await fs.readFile(path.join(commonDir, 'info', 'exclude'), 'utf8'), /\/\.project-timeline\//);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
