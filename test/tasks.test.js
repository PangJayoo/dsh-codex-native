import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { test } from 'node:test';
import { CodexTasks } from '../tasks.js';

const account = {
  requiresOpenaiAuth: true,
  userId: 'private-user-id',
  account: { type: 'chatgpt', email: 'private@example.invalid', planType: 'plus' },
};
const commandApproval = 'item/commandExecution/requestApproval';
const modes = {
  'read-only': { type: 'readOnly', networkAccess: false },
  'workspace-write': {
    type: 'workspaceWrite', writableRoots: [], networkAccess: false,
    excludeSlashTmp: true, excludeTmpdirEnvVar: true,
  },
};

function setup(t, options = {}, handlers = {}, paths) {
  const workspace = paths ?? {
    cwd: realpathSync(mkdtempSync(join(tmpdir(), 'dsh-workspace-'))),
    stateDir: mkdtempSync(join(tmpdir(), 'dsh-tasks-')),
  };
  const calls = [];
  const servers = [];
  const manager = new CodexTasks({
    stateDir: workspace.stateDir, timeoutMs: 3000,
    serverFactory(callbacks) {
      const threadId = 'thread-' + (servers.length + 1);
      const server = {
        ...callbacks,
        turnId: 'turn-1',
        starts: 0,
        closes: 0,
        async start() { this.starts++; },
        async close() { this.closes++; this.onClose(new Error('private close information')); },
        async request(method, params, requestOptions) {
          calls.push({ method, params, options: requestOptions });
          if (handlers[method]) return handlers[method](params, this);
          switch (method) {
            case 'account/read': return account;
            case 'config/read': return { config: {} };
            case 'thread/start':
            case 'thread/resume': {
              this.threadId = params.threadId ?? threadId;
              return {
                model: 'gpt-test', modelProvider: 'openai', cwd: params.cwd,
                sandbox: modes[params.sandbox], approvalPolicy: params.approvalPolicy, approvalsReviewer: 'user',
                thread: { id: this.threadId, cwd: params.cwd, modelProvider: 'openai', status: { type: 'idle' } },
              };
            }
            case 'turn/start':
            case 'review/start':
              this.notify('turn/started', { turn: { id: this.turnId, status: 'inProgress' } });
              return { reviewThreadId: this.threadId, turn: { id: this.turnId, status: 'inProgress' } };
            case 'turn/steer': return { turnId: params.expectedTurnId };
            case 'turn/interrupt': return {};
            default: assert.fail('Unexpected method ' + method);
          }
        },
        notify(method, params) {
          this.onEvent(method, { threadId: this.threadId, turnId: this.turnId, ...params });
        },
        finish(status = 'completed', items = []) {
          this.notify('turn/completed', { turn: { id: this.turnId, status, items } });
        },
      };
      servers.push(server);
      return server;
    },
    ...options,
  });
  t.after(() => manager.close());
  const run = (overrides = {}) => manager.run({ owner: 'alice', name: 'job', cwd: workspace.cwd, prompt: 'hello', ...overrides });
  return { ...workspace, manager, run, servers, calls };
}

async function waitFor(predicate) {
  const limit = Date.now() + 2000;
  while (!predicate()) {
    assert.ok(Date.now() < limit, 'fake server did not reach the expected step');
    await tick();
  }
}

test('persists final agent text and resumes the same thread explicitly', async t => {
  const updates = [];
  const progress = [];
  const f = setup(t, { onUpdate: row => updates.push(row) });
  const first = f.run({ onProgress: row => progress.push(row) });
  await assert.rejects(f.run(), { code: 'BUSY' });
  await waitFor(() => f.calls.some(call => call.method === 'turn/start'));
  assert.deepEqual(f.calls.map(call => call.method), ['account/read', 'config/read', 'thread/start', 'turn/start']);
  assert.deepEqual(f.calls[0].params, { refreshToken: false });
  assert.equal(f.calls[2].params.sandbox, 'read-only');
  assert.equal(f.calls[2].params.approvalPolicy, 'never');
  assert.deepEqual(f.calls[3].params.input, [{ type: 'text', text: 'hello' }]);

  const s = f.servers[0];
  s.notify('item/agentMessage/delta', { threadId: 'unrelated', itemId: 'id', delta: 'ignore' });
  s.notify('item/agentMessage/delta', { turnId: 'unrelated', itemId: 'id', delta: 'ignore' });
  s.notify('item/agentMessage/delta', { itemId: 'id', delta: 'draft' });
  s.notify('item/completed', { item: { type: 'agentMessage', id: 'id', text: 'final' } });
  s.finish();
  const result = await first;
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'final');
  assert.equal(result.threadId, 'thread-1');
  assert.equal(result.model, 'gpt-test');
  assert.equal(result.account, 'chatgpt');
  assert.equal(s.closes, 1);
  assert.deepEqual(progress.map(row => row.summary), ['Starting Codex', 'Codex turn started', 'Codex is responding']);
  assert(progress.every(row => !Object.hasOwn(row, 'text')));
  assert.deepEqual(updates.at(-1), result);
  assert.doesNotMatch(JSON.stringify({ updates, progress, result }), /private-user-id|private@example\.invalid|private diagnostic|private close information/);
  assert.deepEqual(await f.manager.status('alice', 'job'), result);
  assert.deepEqual(await f.manager.list('bob'), []);
  await assert.rejects(f.manager.status('bob', 'job'), { code: 'NOT_FOUND' });
  await assert.rejects(f.run(), { code: 'EXISTS' });
  await assert.rejects(f.run({ name: 'unknown', resume: true }), { code: 'NOT_FOUND' });
  await assert.rejects(f.run({ resume: true, mode: 'workspace-write' }), { code: 'MODE' });
  const otherCwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-other-')));
  await assert.rejects(f.run({ resume: true, cwd: otherCwd }), { code: 'CWD' });
  await f.manager.close();

  const reopened = setup(t, {}, {}, f);
  const resumed = reopened.run({ resume: true, prompt: 'continue' });
  await waitFor(() => reopened.calls.some(call => call.method === 'turn/start'));
  assert.equal(reopened.calls[2].method, 'thread/resume');
  assert.equal(reopened.calls[2].params.threadId, result.threadId);
  assert.equal(reopened.calls[2].params.excludeTurns, true);
  reopened.servers[0].finish('completed', [{ type: 'agentMessage', id: 'final', text: 'continued' }]);
  assert.equal((await resumed).text, 'continued');
});

test('a pre-thread failure can be retried and a failed resume preserves the prior result', async t => {
  let gateway = true;
  const f = setup(t, {}, {
    'config/read': () => ({ config: gateway ? { openai_base_url: 'https://gateway.invalid' } : {} }),
    'thread/resume': () => { throw new Error('transport disconnected'); },
  });
  assert.equal((await f.run()).error, 'PROVIDER');
  assert.equal(f.calls.some(call => call.method === 'turn/start'), false);
  gateway = false;
  const retry = f.run();
  await waitFor(() => f.calls.some(call => call.method === 'turn/start'));
  f.servers.at(-1).finish('completed', [{ id: 'answer', type: 'agentMessage', text: 'keep me' }]);
  const result = await retry;
  const failed = await f.run({ resume: true, prompt: 'New detail' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.threadId, result.threadId);
  assert.equal(failed.text, 'keep me');
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
});

test('runs an inline read-only review and handles completion before the RPC response', async t => {
  const f = setup(t, {}, {
    'review/start': (params, server) => {
      assert.deepEqual(params, {
        delivery: 'inline', target: { type: 'baseBranch', branch: 'main' }, threadId: server.threadId,
      });
      server.notify('turn/started', { turn: { id: 'internal-reviewer-turn', status: 'inProgress' } });
      server.notify('item/completed', { item: { type: 'exitedReviewMode', id: 'review', review: 'x'.repeat(100_000) } });
      server.finish();
      return { reviewThreadId: server.threadId, turn: { id: server.turnId, status: 'inProgress' } };
    },
  });
  const result = await f.run({ mode: 'workspace-write', review: { type: 'baseBranch', branch: 'main' } });
  assert.deepEqual(f.calls.map(call => call.method), ['account/read', 'config/read', 'thread/start', 'review/start']);
  assert.equal(f.calls[2].params.sandbox, 'read-only');
  assert.equal(result.status, 'completed');
  assert.equal(result.mode, 'read-only');
  assert.equal(result.text.length, 32_768);
  assert.equal(result.truncated, true);
});

test('blocks unverified auth, wrong provider and mismatched permission settings', async t => {
  for (const invalid of [
    { account: { requiresOpenaiAuth: true, account: { type: 'apiKey' } }, expected: 'ACCOUNT' },
    { account: { account: { type: 'chatgpt', email: 'private@example.invalid' } }, expected: 'ACCOUNT' },
    { account: { ...account, requiresOpenaiAuth: false }, expected: 'ACCOUNT' },
    { provider: 'gateway', expected: 'PROVIDER' },
    { reviewer: 'auto_review', expected: 'SANDBOX' },
    { sandbox: { type: 'readOnly', networkAccess: true }, expected: 'SANDBOX' },
  ]) {
    const f = setup(t, {}, {
      'account/read': () => invalid.account ?? account,
      'thread/start': ({ cwd, approvalPolicy }) => ({
        cwd, approvalPolicy, approvalsReviewer: invalid.reviewer ?? 'user',
        model: 'gpt-test', modelProvider: invalid.provider ?? 'openai',
        sandbox: invalid.sandbox ?? modes['read-only'],
        thread: { id: 'unverified', cwd, modelProvider: 'openai' },
      }),
    });
    const result = await f.run();
    assert.equal(result.status, 'failed');
    assert.equal(result.error, invalid.expected);
    assert.equal(result.threadId, null);
    assert.equal(f.calls.some(call => call.method.endsWith('turn/start')), false);
    assert.doesNotMatch(JSON.stringify(result), /private-user-id|private@example\.invalid|private diagnostic|private close information/);
    await assert.rejects(f.run({ resume: true }), { code: 'NO_THREAD' });
  }
});

test('correlates approvals, supports steering, and aborts outstanding approval on cancel', async t => {
  const f = setup(t);
  let answer = 'accept';
  const approvals = [];
  const running = f.run({
    mode: 'interactive',
    onApproval(method, params, signal) {
      approvals.push({ method, params, signal });
      return answer ?? new Promise(() => {});
    },
  });
  await waitFor(() => f.calls.some(call => call.method === 'turn/start'));
  const server = f.servers[0];
  const valid = { threadId: server.threadId, turnId: server.turnId, itemId: 'cmd', cwd: f.cwd };
  for (const unrelated of [
    { ...valid, threadId: 'different' }, { ...valid, turnId: 'different' },
    { ...valid, cwd: '/' }, { ...valid, networkApprovalContext: {} },
    { ...valid, kind: 'writeStdin' }, { ...valid, kind: 'humanCommand' },
    { ...valid, additionalPermissions: { network: { enabled: true } } },
  ]) assert.deepEqual(await server.onRequest(commandApproval, unrelated), { decision: 'decline' });
  assert.equal(approvals.length, 0);
  assert.deepEqual(await server.onRequest('item/permissions/requestApproval', valid), { permissions: {}, scope: 'turn' });
  assert.deepEqual(await server.onRequest(commandApproval, valid), { decision: 'accept' });
  answer = { decision: 'acceptForSession' };
  assert.deepEqual(await server.onRequest(commandApproval, valid), { decision: 'decline' });
  await assert.rejects(f.manager.steer('alice', 'job', 'do not send', 99), { code: 'STALE' });
  assert.deepEqual(await f.manager.steer('alice', 'job', 'adjust'), { threadId: server.threadId, turnId: server.turnId });
  const steer = f.calls.find(call => call.method === 'turn/steer');
  assert.deepEqual(steer.params, {
    threadId: server.threadId, expectedTurnId: server.turnId, input: [{ type: 'text', text: 'adjust' }],
  });
  answer = null;
  const pendingApproval = server.onRequest(commandApproval, valid);
  await waitFor(() => approvals.length === 3);
  await assert.rejects(f.manager.cancel('bob', 'job'), { code: 'NOT_FOUND' });
  const cancelled = await f.manager.cancel('alice', 'job');
  assert.equal(cancelled.status, 'interrupted');
  assert.equal(cancelled.error, 'CANCELLED');
  assert.deepEqual(await running, cancelled);
  assert.deepEqual(await pendingApproval, { decision: 'decline' });
  assert.equal(approvals.at(-1).signal.aborted, true);
  assert.deepEqual(f.calls.at(-1).params, { threadId: server.threadId, turnId: server.turnId });
  assert.equal(f.calls.at(-1).method, 'turn/interrupt');
  assert.equal(server.closes, 1);
});

test('file approval requires matched in-workspace paths and rejects grants', async t => {
  const f = setup(t);
  const path = join(f.cwd, 'document.txt');
  const work = f.run({ mode: 'interactive', onApproval(method, params) {
    assert.equal(method, 'item/fileChange/requestApproval');
    assert.deepEqual(params.paths, [path]);
    return 'accept';
  } });
  await waitFor(() => f.calls.some(call => call.method === 'turn/start'));
  const s = f.servers[0];
  const method = 'item/fileChange/requestApproval';
  const params = { threadId: s.threadId, turnId: s.turnId, itemId: 'pending' };
  assert.deepEqual(await s.onRequest(method, params), { decision: 'decline' });
  s.notify('item/started', { item: { type: 'fileChange', id: 'pending', changes: [{ path }] } });
  assert.deepEqual(await s.onRequest(method, { ...params, grantRoot: '/' }), { decision: 'decline' });
  assert.deepEqual(await s.onRequest(method, params), { decision: 'accept' });
  s.notify('item/completed', { item: { type: 'fileChange', id: 'pending', changes: [{ path }] } });
  assert.deepEqual(await s.onRequest(method, params), { decision: 'decline' });
  const out = join(f.cwd, 'outside');
  symlinkSync(realpathSync(tmpdir()), out);
  s.notify('item/started', { item: { type: 'fileChange', id: 'pending', changes: [{ path: join(out, 'new-file') }] } });
  assert.deepEqual(await s.onRequest(method, params), { decision: 'decline' });
  s.finish();
  assert.equal((await work).status, 'completed');
});

test('read-only approvals cannot be granted and timeouts close the server without resending', async t => {
  const f = setup(t, { timeoutMs: 250 });
  const running = f.run({ onApproval: () => assert.fail('read-only callback must not run') });
  await waitFor(() => f.calls.some(call => call.method === 'turn/start'));
  const server = f.servers[0];
  assert.deepEqual(await server.onRequest(commandApproval, {
    threadId: server.threadId, turnId: server.turnId, itemId: 'cmd',
  }), { decision: 'decline' });
  const result = await running;
  assert.equal(result.status, 'timed_out');
  assert.equal(result.error, 'TIMEOUT');
  assert.equal(server.closes, 1);
  assert.deepEqual(f.calls.map(call => call.method), ['account/read', 'config/read', 'thread/start', 'turn/start', 'turn/interrupt']);
});

test('workspace writes keep the sandbox and deny approvals without interactive mode', async t => {
  const f = setup(t);
  const work = f.run({ mode: 'workspace-write', onApproval: () => assert.fail('unexpected approval') });
  await waitFor(() => f.calls.some(call => call.method === 'turn/start'));
  const server = f.servers[0];
  const { sandboxPolicy, approvalPolicy } = f.calls.find(call => call.method === 'turn/start').params;
  assert.deepEqual(sandboxPolicy, { ...modes['workspace-write'], writableRoots: [f.cwd] });
  assert.equal(approvalPolicy, 'never');
  assert.deepEqual(await server.onRequest(commandApproval, {
    threadId: server.threadId, turnId: server.turnId, itemId: 'cmd',
  }), { decision: 'decline' });
  server.notify('account/updated', { authMode: 'apikey' });
  assert.equal((await work).error, 'ACCOUNT');
  await assert.rejects(f.run({ resume: true, mode: 'interactive' }), { code: 'MODE' });
});

test('enforces local capacity and separates same-named tasks by owner', async t => {
  const f = setup(t, { maxConcurrent: 2 });
  const a = f.run();
  const b = f.run({ owner: 'bob' });
  await assert.rejects(f.run({ name: 'overflow' }), { code: 'CAPACITY' });
  await waitFor(() => f.calls.filter(call => call.method === 'turn/start').length === 2);
  await f.manager.close();
  assert.equal((await a).status, 'interrupted');
  assert.equal((await b).status, 'interrupted');
  assert.notEqual((await a).threadId, (await b).threadId);
  await assert.rejects(f.run(), { code: 'CLOSED' });
});

test('does not resend a turn after app-server exits mid-run', async t => {
  const f = setup(t);
  const pending = f.run();
  await waitFor(() => f.calls.some(call => call.method === 'turn/start'));
  f.servers[0].onClose(new Error('private diagnostic'));
  const result = await pending;
  assert.equal(result.error, 'SERVER');
  assert.equal(result.status, 'failed');
  assert.equal(result.threadId, 'thread-1');
  assert.doesNotMatch(JSON.stringify(result), /private-user-id|private@example\.invalid|private diagnostic|private close information/);
  assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
  await assert.rejects(f.run(), { code: 'EXISTS' });
});

test('reports failure categories without persisting commentary, drafts or raw errors', async t => {
  for (const [info, code] of [['usageLimitExceeded', 'QUOTA'], ['rateLimitExceeded', 'RATE_LIMIT'],
    ['contextWindowExceeded', 'CONTEXT_LIMIT'], [{ responseStreamDisconnected: {} }, 'STREAM']]) {
    const f = setup(t);
    const progress = [];
    const run = f.run({ onProgress: event => progress.push(event.summary) });
    await waitFor(() => f.calls.some(call => call.method === 'turn/start'));
    const server = f.servers[0];
    const item = { id: 'a', type: 'agentMessage', phase: 'commentary', text: 'checking files' };
    server.notify('item/completed', { item });
    server.notify('item/agentMessage/delta', { itemId: 'b', delta: 'draft' });
    server.notify('turn/completed', { turn: { id: server.turnId, status: 'failed', items: [item],
      error: { codexErrorInfo: info, message: 'private diagnostic' } } });
    const row = await run;
    assert.equal(row.error, code);
    assert.ok(row.diagnostic);
    assert.equal(row.text, '');
    assert.ok(progress.includes('Codex: checking files'));
    assert.doesNotMatch(JSON.stringify(row), /private diagnostic|checking files|draft/);
  }
});

test('diagnostics stop before thread creation, redact configuration and leave no task state', async t => {
  for (const code of [undefined, 'ACCOUNT', 'PROVIDER']) {
    const f = setup(t, {}, {
      'account/read': () => code === 'ACCOUNT' ? { requiresOpenaiAuth: true, account: null } : account,
      'config/read': () => ({ config: { ...(code === 'PROVIDER' && { model_provider: 'private-gateway' }), api_key: 'private-key' } }),
    });
    const report = await f.manager.diagnose(f.cwd);
    assert.equal(report.ready, !code);
    assert.equal(report.error, code);
    assert.doesNotMatch(JSON.stringify(report), /private/);
    assert.deepEqual(f.calls.map(c => c.method), code === 'ACCOUNT' ? ['account/read'] : ['account/read', 'config/read']);
    assert.deepEqual(await f.manager.list('alice'), []);
    assert.equal(f.servers[0].closes, 1);
  }
});

test('an in-flight diagnostic honours cancellation, capacity and plugin teardown', async t => {
  for (const teardown of [true, false]) {
    const f = setup(t, { maxConcurrent: 1 }, { 'account/read': () => new Promise(() => {}) });
    const abort = new AbortController();
    const pending = f.manager.diagnose(f.cwd, abort.signal);
    await waitFor(() => f.calls.length === 1);
    await assert.rejects(f.manager.diagnose(f.cwd), { code: 'CAPACITY' });
    if (teardown) await f.manager.close();
    else abort.abort();
    assert.equal((await pending).error, 'CANCELLED');
    assert.equal(f.servers[0].closes, 1);
  }
});

test('captures terminal messages delivered before turn/start resolves, ignoring commentary and unrelated turns', async t => {
  for (const [turnId, expected] of [['turn-1', 'fast answer'], ['other', '']]) {
    const f = setup(t, {}, {
      'turn/start': (_params, server) => {
        server.notify('item/completed', { turnId, item: { type: 'agentMessage', id: 'answer', text: 'fast answer' } });
        server.notify('item/completed', { item: { type: 'agentMessage', phase: 'commentary', id: 'progress', text: 'private draft' } });
        server.finish();
        return { turn: { id: server.turnId, status: 'inProgress' } };
      },
    });
    const result = await f.run();
    assert.equal(result.status, 'completed');
    assert.equal(result.text, expected);
  }
});

test('keeps an early quota diagnosis when the failed turn notification has no error details', async t => {
  const f = setup(t, {}, {
    'turn/start': (_params, server) => {
      server.notify('error', { error: { codexErrorInfo: 'usageLimitExceeded', message: 'sensitive error details' }, willRetry: false });
      server.finish('failed');
      return { turn: { id: server.turnId, status: 'inProgress' } };
    },
  });
  const result = await f.run();
  assert.equal(result.error, 'QUOTA');
  assert.doesNotMatch(JSON.stringify(result), /sensitive error details/);
});

test('a partial answer cannot overwrite the final answer or become one on its own', async t => {
  const f = setup(t);
  const progress = [];
  const pending = f.run({ onProgress: event => progress.push(event.summary) });
  await waitFor(() => f.calls.some(call => call.method === 'turn/start'));
  const server = f.servers[0];
  const partial = { type: 'agentMessage', id: 'partial', phase: 'partial_answer', text: 'intermediate' };
  const final = { type: 'agentMessage', id: 'done', phase: 'final_answer', text: 'confirmed' };
  server.notify('item/completed', { item: partial });
  server.notify('item/completed', { item: final });
  server.finish('completed', [partial]);
  assert.equal((await pending).text, 'confirmed');
  assert.ok(progress.includes('Codex: intermediate'));
  const next = f.run({ resume: true });
  await waitFor(() => f.calls.filter(call => call.method === 'turn/start').length === 2);
  f.servers[1].finish('completed', [partial]);
  assert.equal((await next).text, '');
});
