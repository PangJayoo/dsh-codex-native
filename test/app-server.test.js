import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { CodexServer, CodexServerError } from '../app-server.js';
import manifest from '../package.json' with { type: 'json' };

const preamble = String.raw`
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
import { createInterface } from 'node:readline';
assert.deepEqual(process.argv.slice(2), ['app-server', '--listen', 'stdio://']);
assert.equal(process.cwd(), process.env.FIXTURE_CWD);
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const tag = 'dsh/0.173.0 (fixture) (dsh; 1.0.0)';
const lines = createInterface({ input: process.stdin });
setTimeout(() => process.exit(98), 10_000).unref();
`;

async function fixture(t, body, options = {}, agent = 'tag') {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), 'dsh-app-server-'));
  let server;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  const bin = join(cwd, 'fake codex.mjs');
  await writeFile(bin, '#!/bin/sh\nexec "$FIXTURE_NODE" "$0.mjs" "$@"\n', { mode: 0o700 });
  await writeFile(`${bin}.mjs`, `${preamble}
let initialized = false;
let finishFrame;
lines.on('line', line => {
  const { id, method, params, result, error } = JSON.parse(line);
  assert.equal(Object.hasOwn(JSON.parse(line), 'jsonrpc'), false);
  if (method === 'initialize') {
    assert.deepEqual(params, { clientInfo: { name: 'dsh', title: 'DSH', version: ${JSON.stringify(manifest.version)} } });
    ${agent === null ? '' : `send({ id, result: { userAgent: ${agent} } });`}
  } else if (method === 'initialized') {
    assert.equal(id, undefined);
    assert.equal(params, undefined);
    initialized = true;
  } else {
    assert.equal(initialized, true);
    ${body}
  }
});
`, { mode: 0o700 });
  server = new CodexServer({
    bin, cwd, env: { FIXTURE_CWD: cwd, FIXTURE_NODE: process.execPath,
      ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: '1' }), PATH: '/usr/bin:/bin' }, ...options,
  });
  return server;
}

const errorCode = code => error => error instanceof CodexServerError && error.code === code;

test('handshake, explicit argv, ordered UTF-8 frames, concurrent RPCs and approval with overlapping IDs', async t => {
  const events = [];
  const closed = [];
  const server = await fixture(t, String.raw`
    if (method === 'begin') {
      const first = Buffer.from(JSON.stringify({ method: 'event', params: '✓' }) + '\r\n');
      const split = first.indexOf(Buffer.from('✓')) + 1;
      process.stdout.write(first.subarray(0, split));
      finishFrame = () => process.stdout.write(Buffer.concat([
        first.subarray(split),
        Buffer.from('{"method":"event","params":2}\n'),
        Buffer.from(JSON.stringify({ id, method: 'approval', params: { saved: id } }) + '\n'),
      ]));
    } else if (method === 'echo') {
      setTimeout(() => {
        finishFrame?.();
        finishFrame = undefined;
        send({ id, result: params });
      }, 20);
    } else {
      assert.deepEqual(result, { decision: 'accept' });
      send({ id, result: 'done' });
    }
  `, {
    onEvent(method, params) {
      events.push([method, params]);
      if (params === '✓') throw new Error('observer failure');
      return Promise.reject(new Error('async observer failure'));
    },
    async onRequest(method, params) {
      assert.equal(method, 'approval');
      assert.equal(params.saved, 1);
      assert.equal(await server.request('echo', 'nested'), 'nested');
      return { decision: 'accept' };
    },
    onClose: error => closed.push(error),
  });
  await assert.rejects(server.request('echo'), errorCode('NOT_READY'));
  await Promise.all([server.start(), server.start()]);
  assert.equal(server.version, '0.173.0');
  const begin = server.request('begin');
  assert.deepEqual(await server.request('echo', { ok: true }), { ok: true });
  assert.equal(await begin, 'done');
  assert.deepEqual(events, [['event', '✓'], ['event', 2]]);
  await Promise.all([server.close(), server.close()]);
  assert.deepEqual(closed, [null]);
  await assert.rejects(server.start(), errorCode('CLOSED'));
});

test('rejects incompatible and malformed version banners without exposing their contents', async t => {
  for (const banner of ['dsh/0.169.4 secret', 'dsh/1.0.0 secret', 'secret dsh/0.173.0', 173]) {
    const closed = [];
    const server = await fixture(t, '', { onClose: error => closed.push(error) }, JSON.stringify(banner));
    await assert.rejects(server.start(), error => errorCode('VERSION')(error) && !String(error).includes('secret'));
    assert.equal(closed.length, 1);
    assert.equal(closed[0].code, 'VERSION');
  }
});

test('negotiates nearby Codex versions without pinning to one patch', async t => {
  for (const banner of ['dsh/0.170.1', 'dsh/0.174.0-beta.1 (fixture)']) {
    const server = await fixture(t, '', {}, JSON.stringify(banner));
    await server.start();
    await server.close();
  }
});

test('handles spawn failure and closing during initialize exactly once', async t => {
  const closed = [];
  const missing = new CodexServer({
    bin: '/nonexistent/fake-codex', onClose: error => closed.push(error),
  });
  await assert.rejects(missing.start(), errorCode('SPAWN'));
  await missing.close();
  assert.equal(closed.length, 1);
  assert.doesNotMatch(String(closed[0]), /nonexistent/);
  const starting = await fixture(t, '', {}, null);
  const started = assert.rejects(starting.start(), errorCode('CLOSED'));
  await starting.close();
  await started;
});

test('abort and timeout are local; late replies and falsy results stay correctly correlated', async t => {
  const server = await fixture(t, `
    if (method === 'late') setTimeout(() => send({ id, result: 'old' }), 75);
    else if (method === 'never') assert.fail('pre-aborted request was sent');
    else setTimeout(() => send({ id, result: params }), 120);
  `);
  await server.start();
  const pre = AbortSignal.abort(new Error('secret'));
  await assert.rejects(server.request('never', {}, { signal: pre }), errorCode('ABORTED'));
  const controller = new AbortController();
  const aborted = assert.rejects(server.request('late', {}, { signal: controller.signal }), errorCode('ABORTED'));
  controller.abort(new Error('secret'));
  await aborted;
  await assert.rejects(server.request('late', {}, { timeoutMs: 15 }), errorCode('TIMEOUT'));
  assert.equal(await server.request('echo', false), false);
  assert.equal(await server.request('echo', null), null);
});

test('sanitizes RPC and handler failures and keeps the connection usable', async t => {
  const server = await fixture(t, `
    if (method === 'fail') {
      process.stderr.write('stderr secret');
      send({ id, error: { code: -32001, message: 'rpc secret', data: { token: 'secret' } } });
    } else if (method === 'ask') {
      send({ id: 'approval', method: 'ask', params: {} });
    } else if (id === 'approval') {
      send({ id: 2, result: error });
    } else {
      send({ id, result: 0 });
    }
  `, { onRequest() { throw new Error('handler secret'); } });
  await server.start();
  await assert.rejects(server.request('fail'), error => {
    assert.equal(error.code, 'RPC');
    assert.equal(error.rpcCode, -32001);
    assert.doesNotMatch(JSON.stringify(error) + String(error), /secret/);
    return true;
  });
  assert.deepEqual(await server.request('ask'), { code: -32603, message: 'Client request failed' });
  assert.equal(await server.request('echo'), 0);
});

test('answers unavailable requests and drops a cleared approval response', async t => {
  const unavailable = await fixture(t, `
    if (method) send({ id: 'missing', method: 'ask' });
    else send({ id: 1, result: error });
  `);
  await unavailable.start();
  assert.deepEqual(await unavailable.request('begin'), { code: -32601, message: 'Client method unavailable' });

  let resolveApproval;
  let requested = false;
  const server = await fixture(t, `
    if (method === 'begin') {
      send({ id: 'old', method: 'ask' });
      send({ method: 'serverRequest/resolved', params: { requestId: 'old' } });
      send({ id, result: true });
    } else if (method === 'ping') {
      send({ id, result: true });
    } else {
      assert.fail('cleared approval was answered');
    }
  `, {
    onRequest() {
      requested = true;
      return new Promise(resolve => { resolveApproval = resolve; });
    },
    onEvent(method) {
      if (method === 'serverRequest/resolved') resolveApproval({ decision: 'accept' });
    },
  });
  await server.start();
  assert.equal(await server.request('begin'), true);
  assert.equal(requested, true);
  assert.equal(await server.request('ping'), true);
});

test('rejects oversized or unserializable outgoing frames without breaking transport', async t => {
  const server = await fixture(t, 'send({ id, result: true });');
  await server.start();
  const circular = {};
  circular.self = circular;
  await assert.rejects(server.request('echo', circular), errorCode('ENCODE'));
  await assert.rejects(server.request('echo', '✓'.repeat(3 * 1024 * 1024)), errorCode('FRAME_LIMIT'));
  assert.equal(await server.request('echo'), true);
});

test('bounds pending calls and queued stdin bytes', async t => {
  const server = await fixture(t, `
    if (method === 'pause') {
      lines.pause();
      send({ id, result: true });
    }
  `);
  await server.start();
  const controller = new AbortController();
  const subs = Array.from({ length: 256 }, () =>
    assert.rejects(server.request('hold', {}, { signal: controller.signal }), errorCode('ABORTED')));
  await assert.rejects(server.request('overflow'), errorCode('REQUEST_LIMIT'));
  controller.abort();
  await Promise.all(subs);
  assert.equal(await server.request('pause'), true);
  const payload = 'x'.repeat(7 * 1024 * 1024);
  const writes = [1, 2].map(() => assert.rejects(server.request('write', payload), errorCode('CLOSED')));
  await assert.rejects(server.request('overflow', payload), errorCode('WRITE_LIMIT'));
  await server.close();
  await Promise.all(writes);
});

test('rejects oversized, malformed, invalid UTF-8 and truncated inbound frames', async t => {
  for (const [code, body] of [
    ['FRAME_LIMIT', 'process.stdout.write(Buffer.alloc(8 * 1024 * 1024 + 1, 32));'],
    ['PROTOCOL', String.raw`process.stdout.write('private broken JSON\n');`],
    ['PROTOCOL', String.raw`process.stdout.write('{"id":1,"result":true,"error":{"code":-1,"message":"secret"}}\n');`],
    ['PROTOCOL', 'process.stdout.write(Buffer.from([0xff, 10]));'],
    ['PROTOCOL', "process.stdout.write('{', () => process.exit(0));"],
  ]) {
    const closed = [];
    const server = await fixture(t, body, { onClose: error => closed.push(error) });
    await server.start();
    await assert.rejects(server.request('fail'), errorCode(code));
    await server.close();
    assert.equal(closed.length, 1);
    assert.doesNotMatch(String(closed[0]), /private/);
  }
});

test('rejects pending requests on stdout EOF while the child is still alive', async t => {
  const server = await fixture(t, 'closeSync(1); setInterval(() => {}, 1000);');
  await server.start();
  await assert.rejects(server.request('eof'), errorCode('EOF'));
  await server.close();
});

test('detects a broken stdin pipe even while stdout is open', { timeout: 3000 }, async t => {
  let signalBroken;
  const broken = new Promise(resolve => { signalBroken = resolve; });
  const server = await fixture(t, `
    closeSync(0);
    send({ method: 'inputClosed' });
    setInterval(() => {}, 1000);
  `, { onEvent: signalBroken });
  await server.start();
  const pending = assert.rejects(server.request('break'), errorCode('PIPE'));
  assert.equal(await broken, 'inputClosed');
  await assert.rejects(server.request('write'), errorCode('PIPE'));
  await pending;
  await server.close();
});

test('drains a final response and closes when the subprocess exits', async t => {
  let signalClose;
  const closed = new Promise(resolve => { signalClose = resolve; });
  const server = await fixture(t, `
    process.stdout.write(JSON.stringify({ id, result: 42 }) + '\\n', () => process.exit(7));
  `, { onClose: signalClose });
  await server.start();
  assert.equal(await server.request('final'), 42);
  const error = await closed;
  assert.equal(error.code, 'EXIT');
  assert.equal(error.exitCode, 7);
});

async function running(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
    }
    return true;
  } catch (error) {
    if (error.code === 'ESRCH' || error.code === 'ENOENT') return false;
    throw error;
  }
}

test('bounds close and kills a TERM-resistant CLI and descendant', async t => {
  const server = await fixture(t, `
    process.on('SIGTERM', () => {});
    const child = spawn(process.execPath, ['-e',
      'process.on("SIGTERM", () => {}); console.log("ready"); setTimeout(() => {}, 10000);',
    ], { env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}, stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.once('data', () => send({ id, result: [process.pid, child.pid] }));
  `);
  await server.start();
  const pids = await server.request('pids');
  const started = performance.now();
  await server.close();
  for (const pid of pids) {
    for (let attempt = 0; attempt < 30 && await running(pid); attempt++) await delay(10);
    assert.equal(await running(pid), false);
  }
  assert.ok(performance.now() - started < 2_500);
});
