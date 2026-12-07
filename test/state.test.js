import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TaskState } from '../state.js';

const defaults = { owner: 'alice', name: 'job', cwd: '/workspace', mode: 'read-only', resume: false, maxConcurrent: 2 };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-state-'));
  const open = () => {
    const state = new TaskState(dir);
    t.after(() => state.close());
    return state;
  };
  return { dir, open };
}

test('isolates owners, persists snapshots and creates a private database file', t => {
  const { dir, open } = fixture(t);
  const store = open();
  const row = store.claim({ ...defaults, owner: '../alice', name: '../../job' });
  const saved = store.save({ ...row, threadId: 'thread-1', text: 'final text', status: 'completed' });
  const reopened = open();
  assert.deepEqual(reopened.status('../alice', '../../job'), saved);
  assert.deepEqual(reopened.list('../alice'), [saved]);
  assert.deepEqual(reopened.list('alice'), []);
  assert.throws(() => reopened.status('alice', '../../job'), { code: 'NOT_FOUND' });
  assert.equal(statSync(join(dir, 'tasks.sqlite')).mode & 0o777, 0o600);
});

test('serializes claims across stores, enforces capacity, and fences stale versions', t => {
  const { open } = fixture(t);
  const first = open();
  const second = open();
  const row = first.claim({ ...defaults, maxConcurrent: 1 });
  assert.throws(() => second.claim(defaults), { code: 'BUSY' });
  assert.throws(() => second.claim({ ...defaults, resume: true }), { code: 'BUSY' });
  assert.throws(() => second.claim({ ...defaults, owner: 'bob', maxConcurrent: 1 }), { code: 'CAPACITY' });
  first.save({ ...row, threadId: 'thread-1', status: 'completed' });
  const resumed = second.claim({ ...defaults, resume: true });
  assert.equal(resumed.version, row.version + 1);
  assert.equal(resumed.threadId, 'thread-1');
  assert.throws(() => first.save({ ...row, status: 'completed' }), { code: 'STALE' });
  assert.equal(first.status('alice', 'job').status, 'running');
});

test('recognizes an exited runtime and recovers only a saved thread through explicit resume', t => {
  const { dir, open } = fixture(t);
  const stateUrl = new URL('../state.js', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { TaskState } from ${JSON.stringify(stateUrl)};
    const store = new TaskState(${JSON.stringify(dir)});
    const row = store.claim(${JSON.stringify(defaults)});
    store.save({ ...row, threadId: 'thread-1', turnId: 'turn-1' });
    store.claim(${JSON.stringify({ ...defaults, name: 'unsaved' })});
  `], { stdio: 'ignore', timeout: 5000 });
  const store = open();
  assert.equal(store.status('alice', 'job').status, 'interrupted');
  assert.equal(store.status('alice', 'job').error, 'RUNTIME_EXIT');
  assert.throws(() => store.claim(defaults), { code: 'EXISTS' });
  assert.throws(() => store.claim({ ...defaults, name: 'unsaved', resume: true }), { code: 'NO_THREAD' });
  const resumed = store.claim({ ...defaults, resume: true, maxConcurrent: 1 });
  assert.equal(resumed.threadId, 'thread-1');
  assert.equal(resumed.turnId, 'turn-1');
  assert.equal(resumed.status, 'running');
});
