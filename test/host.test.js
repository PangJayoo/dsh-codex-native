import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'
import { fakeCodex } from './fake-codex.mjs'

async function fixture(t, config = {}) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-codex-host-'))
  const started = Promise.withResolvers()
  const cwd = join(dir, 'workspace')
  await mkdir(cwd)
  const bin = await fakeCodex(dir)
  const specs = [], output = [], undo = [], jobs = [], progress = [], prompts = [], approvals = [], waiters = []
  let tool, command
  let policy = 'ask'
  let hostMode = 'danger-full-access'
  const services = {
    approval: { config: { policy: 'ask' }, overrideOf: () => policy, async request(req) {
      approvals.push(req); return 'allowed-once'
    } },
    sandboxPolicy: { resolve: () => ({ mode: hostMode, workspaceRoot: cwd }) },
    systemPrompt: { section(value) { prompts.push(value); return () => {} } },
  }
  const ctx = {
    get: name => services[name],
    tools: { register(value) { tool = value; return () => {} } },
    commands: { register(value) { command = value; return () => {} } },
    workingDirectory: { ensure: async () => cwd },
    jobs: { start(spec) {
      const id = `codex-native-${jobs.length}`
      const hooks = spec.run({ id, append: text => output.push(text), updateProgress(text) {
        progress.push(text)
        if (text === 'Codex turn started') started.resolve()
      } })
      specs.push(spec)
      jobs.push(hooks)
      return id
    }, wait(id) { waiters.push(id); return jobs.at(-1).done } },
    effect: generate => undo.push(...generate()),
  }
  apply(ctx, { stateDirectory: join(dir, 'state'), codexPath: bin, ...config })
  t.after(async () => {
    for (const dispose of undo.reverse()) await dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const agent = { session: { id: 'owner' } }
  return { tool, command, dir, cwd, ctx, services, specs, output, jobs, progress, prompts, approvals, waiters,
    started: started.promise, setPolicy: value => { policy = value },
    setHostMode: value => { hostMode = value },
    async run(args, exec) { return JSON.parse(await tool.execute(args, { agent, callId: 'call', signal: new AbortController().signal, ...exec })) },
    slash: rawInput => command.handler({ agent, rawInput, signal: new AbortController().signal }) }
}

test('host submits via its jobs API, emits compact progress and resumes directly without a model wait loop', async t => {
  const f = await fixture(t, { defaultMode: 'read-only' })
  assert.equal(f.prompts.length, 1)
  assert.deepEqual(f.tool.output.schema, { type: 'string' })
  const start = await f.run({ action: 'start', name: 'hello', prompt: 'first objective', acceptance: 'pass' })
  assert.equal(start.status, 'submitted')
  assert.equal(start.mode, 'read-only')
  const result = await f.jobs[0].done
  assert.equal(result.status, 'completed')
  assert.match(result.result, /Details: \/codex-native result hello/)
  assert(f.progress.includes('Codex turn started'))
  assert.match(f.output.join(''), /Starting Codex.*Codex turn started.*completed: first objective/s)
  const resumed = await f.slash('resume hello follow-up only')
  assert.equal(resumed.kind, 'success')
  assert.equal((await f.jobs[1].done).status, 'completed')
  assert.deepEqual(f.waiters, ['codex-native-1'])
  const read = JSON.parse((await f.slash('result hello')).text)
  assert.equal(read.text, 'follow-up only')
  assert.equal(read.truncated, false)
  const list = await f.run({ action: 'list' })
  assert.equal(list.total, 1)
  assert.equal(list.tasks[0].text, undefined)
})

test('host routes only a one-shot request and never prompts when disabled', async t => {
  const f = await fixture(t, { access: 'interactive', preferCodex: false })
  assert.deepEqual(f.prompts, [])
  f.setPolicy('never')
  await assert.rejects(f.run({ action: 'start', name: 'denied', prompt: 'try', mode: 'interactive' }), /unavailable/)
  assert.equal(f.approvals.length, 0)
  assert.equal(f.jobs.length, 0)
  f.setPolicy('ask')
  const result = await f.run({ action: 'start', name: 'allowed', prompt: 'try', mode: 'interactive' })
  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'accept')
  assert.equal(f.approvals.length, 1)
  assert.equal(f.approvals[0].callId, 'call')
  assert.match(f.approvals[0].reason, /Command: echo test/)
})

test('inherit caps permissions, rechecks resume, and follows restored host access', async t => {
  const f = await fixture(t, { defaultMode: 'inherit', access: 'danger-full-access' })
  f.setPolicy('never')
  assert.equal((await f.run({ action: 'start', name: 'full', prompt: 'start' })).mode, 'danger-full-access')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
  assert.equal(f.approvals.length, 0)
  f.setHostMode('workspace-write')
  await assert.rejects(f.run({ action: 'start', name: 'denied', prompt: 'try', mode: 'danger-full-access' }), /session policy/)
  assert.equal((await f.run({ action: 'resume', name: 'full', prompt: 'lower' })).mode, 'workspace-write')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
  f.setHostMode('read-only')
  assert.equal((await f.run({ action: 'resume', name: 'full', prompt: 'lower again' })).mode, 'read-only')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
  f.setHostMode('danger-full-access')
  assert.equal((await f.run({ action: 'resume', name: 'full', prompt: 'restored' })).mode, 'danger-full-access')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
})

test('inherited mode respects the plugin ceiling without implicitly requesting approvals', async t => {
  const f = await fixture(t, { defaultMode: 'inherit', access: 'interactive' })
  const start = JSON.parse((await f.slash('start capped do something')).text)
  assert.equal(start.mode, 'workspace-write')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
  assert.equal(f.approvals.length, 0)
  await assert.rejects(f.run({ action: 'start', name: 'full', prompt: 'try', mode: 'danger-full-access' }), /profile limit/)
  f.setHostMode('unknown')
  assert.equal((await f.run({ action: 'start', name: 'unknown', prompt: 'try' })).mode, 'read-only')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
})

test('disabled plug-in registers nothing and opens no state', async t => {
  const f = await fixture(t, { enabled: false })
  assert.equal(f.tool, undefined)
  assert.equal(f.command, undefined)
  assert.deepEqual(f.prompts, [])
})

test('same thread switches from explicit inspection to inherited writes and rejects excessive access', async t => {
  const f = await fixture(t, { defaultMode: 'inherit', access: 'workspace-write' })
  const name = 'switch'
  assert.equal((await f.run({ action: 'start', name, mode: 'read-only', prompt: 'inspect' })).mode, 'read-only')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
  f.setHostMode('workspace-write')
  assert.equal((await f.run({ action: 'resume', name, prompt: 'edit' })).mode, 'workspace-write')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
  f.setHostMode('read-only')
  await assert.rejects(f.run({ action: 'resume', name, mode: 'workspace-write', prompt: 'edit' }), /session policy/)
  assert.equal((await f.run({ action: 'resume', name, prompt: 'inspect' })).mode, 'read-only')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
  f.setHostMode('danger-full-access')
  assert.equal(JSON.parse((await f.slash('resume switch --mode workspace-write edit')).text).mode, 'workspace-write')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
})

test('defaults follow the parent from full access to approval and back on one thread', async t => {
  const f = await fixture(t)
  const name = 'parent'
  f.setPolicy('never')
  assert.equal((await f.run({ action: 'start', name, prompt: 'implement' })).mode, 'danger-full-access')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
  assert.equal(f.approvals.length, 0)
  f.setPolicy('ask')
  await assert.rejects(f.run({ action: 'resume', name, mode: 'danger-full-access', prompt: 'try' }), /session policy/)
  const reviewed = await f.run({ action: 'resume', name, prompt: 'continue' })
  assert.equal(reviewed.mode, 'interactive')
  assert.equal(reviewed.text, 'accept')
  assert.equal(f.approvals.length, 1)
  assert.equal(f.approvals[0].agent.session.id, 'owner')
  assert.equal(f.approvals[0].callId, 'call')
  f.setPolicy('never')
  assert.equal((await f.run({ action: 'resume', name, prompt: 'continue' })).mode, 'danger-full-access')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
  assert.equal(f.approvals.length, 1)
})

test('prefers native Codex and routes slash reviews to read-only review/start', async t => {
  const f = await fixture(t)
  f.setPolicy('never')
  assert.match(f.prompts[0].text, /prefer codex_native over subagent_codex/)
  assert.match(f.prompts[0].text, /action=review/)
  for (const [args, expected] of [
    ['', { type: 'uncommittedChanges' }],
    [' --base main', { type: 'baseBranch', branch: 'main' }],
    [' --commit abc1234', { type: 'commit', sha: 'abc1234' }],
    [' 检查并发写入', { type: 'custom', instructions: '检查并发写入' }],
  ]) {
    const name = `review-${f.jobs.length}`
    const submitted = await f.slash(`review ${name}${args}`)
    assert.equal(submitted.kind, 'success')
    assert.equal((await f.jobs.at(-1).done).status, 'completed')
    assert.deepEqual(JSON.parse((await f.run({ action: 'result', name })).text), expected)
  }
  assert.equal((await f.slash('review bad --base')).kind, 'error')
  await assert.rejects(f.run({ action: 'review', name: 'bad', commit: 'abcd', base: 'main' }), /one review target/)
  assert.equal(f.jobs.length, 4)
})

test('DSH multi-directory tasks bind only the selected project and recheck grants for every follow-up', { timeout: 8000 }, async t => {
  const f = await fixture(t)
  const other = join(f.dir, 'other project')
  await mkdir(other)
  let grants = [join(f.dir, 'stale'), other]
  f.services.sandboxPolicy.resolve = () => ({ mode: 'workspace-write', workspaceRoot: f.cwd, additionalWritableRoots: grants })
  const start = await f.slash('start second --cwd "../other project" --mode workspace-write wait for steering')
  assert.equal(start.kind, 'success')
  await f.started
  assert.equal((await f.run({ action: 'status', name: 'second' })).cwd, other)
  grants = []
  assert.equal((await f.slash('steer second new instructions')).kind, 'error')
  grants = [other]
  assert.equal((await f.run({ action: 'steer', name: 'second', prompt: 'only this delta' })).status, 'steered')
  assert.equal((await f.jobs[0].done).status, 'completed')
  assert.equal((await f.run({ action: 'result', name: 'second' })).text, 'only this delta')
  grants = []
  await assert.rejects(f.run({ action: 'resume', name: 'second', prompt: 'try again' }), /allowed project/)
  await assert.rejects(f.run({ action: 'resume', name: 'second', cwd: f.cwd, prompt: 'try again' }), /different working directory/)
  await assert.rejects(f.run({ action: 'review', name: 'other', cwd: other }), /allowed project/)
  assert.equal(f.jobs.length, 1)
  grants = [other]
  assert.equal((await f.slash("review rev --base main --cwd '../other project'")).kind, 'success')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
  assert.equal((await f.run({ action: 'status', name: 'rev' })).cwd, other)
  assert.equal((await f.run({ action: 'resume', name: 'second', prompt: 'continued' })).mode, 'workspace-write')
  assert.equal((await f.jobs.at(-1).done).status, 'completed')
})

test('directory grants cannot follow symlinks or allow escapes from a selected project', async t => {
  const f = await fixture(t)
  const link = join(f.dir, 'linked')
  const outside = join(f.dir, 'outside')
  await mkdir(outside)
  await symlink(outside, link)
  await symlink(outside, join(f.cwd, 'escape'))
  f.services.sandboxPolicy.resolve = () => ({ mode: 'workspace-write', workspaceRoot: f.cwd, additionalWritableRoots: [link, '/'] })
  for (const cwd of [link, 'escape', outside]) {
    await assert.rejects(f.run({ action: 'start', name: 'invalid', cwd, prompt: 'test' }), /allowed project/)
  }
  assert.equal(f.jobs.length, 0)
})

test('remote selection or removal of local access blocks execution, but an owner can still cancel', async t => {
  const f = await fixture(t)
  const args = { action: 'start', name: 'stay', prompt: 'wait for steering', mode: 'read-only' }
  const remote = { id: 'remote', cwd: f.cwd }
  await assert.rejects(f.run(args, { host: remote }), /local machine/)
  f.services.execHostPolicy = { allowedHosts: () => [{ kind: 'exec-host', ...remote }] }
  await assert.rejects(f.run(args), /local machine/)
  f.services.execHostPolicy = { allowedHosts: () => [{ kind: 'local' }] }
  await f.run(args)
  f.ctx.workingDirectory.host = () => remote
  assert.equal((await f.slash('review remote')).kind, 'error')
  assert.equal((await f.slash('steer stay continue')).kind, 'error')
  assert.equal((await f.run({ action: 'cancel', name: 'stay' })).status, 'interrupted')
  assert.equal((await f.jobs[0].done).status, 'killed')
  assert.equal(f.jobs.length, 1)
  assert.equal((await f.run({ action: 'status', name: 'stay' })).error, 'CANCELLED')
})

test('admission rejects busy, duplicate, missing thread and over-capacity before returning a job id', async t => {
  const f = await fixture(t, { maxConcurrent: 1 })
  const request = { action: 'start', name: 'unique', prompt: 'first', mode: 'read-only' }
  await f.run(request)
  assert.equal((await f.run({ action: 'status', name: 'unique' })).status, 'running')
  assert.equal((await f.jobs[0].done).status, 'completed')
  await assert.rejects(f.run(request), { code: 'EXISTS' })
  await assert.rejects(f.run({ ...request, action: 'resume', name: 'missing' }), { code: 'NOT_FOUND' })
  const active = { ...request, name: 'active', prompt: 'wait for steering' }
  await f.run(active)
  await assert.rejects(f.run(active), { code: 'BUSY' })
  await assert.rejects(f.run({ ...request, name: 'overflow' }), { code: 'CAPACITY' })
  assert.equal(f.jobs.length, 2)
  f.jobs[1].cancel()
  assert.equal((await f.jobs[1].done).status, 'killed')
  assert.equal((await f.run({ action: 'list' })).total, 2)
})

test('uses effective approval policy and does not turn delegated Auto into full access', async t => {
  const f = await fixture(t)
  f.services.approval.effectivePolicy = () => 'never'
  f.services.permissionPresets = { current: () => 'auto' }
  const request = { action: 'start', name: 'limit', prompt: 'work' }
  assert.equal((await f.run(request)).mode, 'workspace-write')
  assert.equal((await f.jobs[0].done).status, 'completed')
  assert.equal(f.approvals.length, 0)
  f.services.permissionPresets.current = () => 'full'
  f.ctx.workingDirectory.ensure = async () => { f.setHostMode('read-only'); return f.cwd }
  assert.equal((await f.run({ ...request, action: 'resume' })).mode, 'read-only')
  assert.equal((await f.jobs[1].done).status, 'completed')
})

test('bad executable is diagnosed without exposing local spawn errors or registering a second job', async t => {
  const f = await fixture(t, { codexPath: '/nonexistent/codex-fixture-secret' })
  const check = JSON.parse((await f.slash('doctor')).text)
  assert.equal(check.ready, false)
  assert.equal(check.error, 'SPAWN')
  assert.doesNotMatch(JSON.stringify(check), /fixture-secret/)
  await f.slash('start missing test')
  const failed = await f.jobs[0].done
  assert.equal(failed.status, 'failed')
  assert.match(failed.detail, /executable path/)
  const row = await f.run({ action: 'status', name: 'missing' })
  assert.equal(row.error, 'SPAWN')
  assert.equal(row.resumable, false)
  assert.doesNotMatch(JSON.stringify([row, failed]), /fixture-secret/)
  await assert.rejects(f.run({ action: 'resume', name: 'missing', prompt: 'retry' }), { code: 'NO_THREAD' })
  assert.equal(f.jobs.length, 1)
})

test('doctor uses the selected project and current permission ceiling without recording a task', async t => {
  const f = await fixture(t)
  await mkdir(join(f.cwd, 'subdir'))
  const report = JSON.parse((await f.slash('doctor --cwd subdir')).text)
  assert.equal(report.cwd, join(f.cwd, 'subdir'))
  assert.equal(report.ready, true)
  assert.equal(report.mode, 'workspace-write')
  assert.equal(report.cliVersion, '0.180.0')
  assert.equal(report.account, 'chatgpt')
  assert.equal((await f.run({ action: 'doctor' })).mode, 'interactive')
  assert.equal((await f.slash('doctor --cwd ..')).kind, 'error')
  assert.equal((await f.slash('doctor text')).kind, 'error')
  assert.equal(f.jobs.length, 0)
  assert.equal(f.approvals.length, 0)
  assert.equal((await f.run({ action: 'list' })).total, 0)
})

test('job titles, PTC call identity and paged results preserve Unicode and avoid leaking the prompt into the heading', async t => {
  const f = await fixture(t)
  const prompt = 'a'.repeat(2999) + '🌊' + '尾部'
  const args = { action: 'start', name: 'unicode', description: '检查\n分页', mode: 'read-only', prompt }
  await f.run(args, { callId: 'ptc-child', rootCallId: 'model-call' })
  assert.equal(f.specs[0].description, 'Codex · unicode · 检查 分页')
  assert.deepEqual(f.specs[0].toolCall, { callId: 'ptc-child', rootCallId: 'model-call' })
  assert.equal(f.tool.presentCall(args).title, 'Codex · start · unicode')
  assert.equal(f.tool.presentCall({ action: 'missing' }), undefined)
  await f.jobs[0].done
  const first = await f.run({ action: 'result', name: 'unicode' })
  assert.equal(first.next, 2999)
  const last = JSON.parse((await f.slash('result unicode ' + first.next)).text)
  assert.equal(first.text + last.text, prompt)
  assert.equal(last.text, '🌊尾部')
  for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(f.run({ action: 'list', offset }), /offset/)
    await assert.rejects(f.run({ action: 'result', name: 'unicode', offset }), /offset/)
  }
})

test('malformed slash options never become prompts under the default permissions', async t => {
  const f = await fixture(t)
  f.setPolicy('never')
  for (const line of [
    'start unsafe --mode read-only', 'start unsafe --mode', 'start unsafe --mode typo go',
    'start unsafe --mode read-only --mode inherit go', 'start unsafe --cwd "no end text',
    'start unsafe --unknown things', 'resume unsafe --cwd . go', 'review rev --base main extra',
    'review rev --base main --commit 1234', 'review rev --base -x', 'review rev --commit ...',
    'list 1.2', 'list -1', 'status x extra', 'cancel x extra', 'start',
  ]) assert.equal((await f.slash(line)).kind, 'error', line)
  assert.equal(f.jobs.length, 0)
  const first = await f.slash('start literal --mode read-only -- --mode literal\n第二行')
  assert.equal(first.kind, 'success')
  await f.jobs[0].done
  assert.equal((await f.run({ action: 'result', name: 'literal' })).text, '--mode literal\n第二行')
})

test('plan mode limits new tasks and follow-ups until the host has actually exited planning', async t => {
  const f = await fixture(t)
  f.setPolicy('never')
  let plan = { active: true, pending: false }
  f.services.planMode = { get: () => plan }
  const request = { action: 'start', name: 'plan', prompt: 'inspect' }
  assert.equal((await f.run(request)).mode, 'read-only')
  await f.jobs[0].done
  plan = { active: false, pending: true }
  await assert.rejects(f.run({ ...request, action: 'resume', mode: 'workspace-write' }), /session policy/)
  plan = { active: false }
  assert.equal((await f.run({ ...request, action: 'resume' })).mode, 'danger-full-access')
  await f.jobs[1].done
  assert.equal(f.approvals.length, 0)
})

test('an approval is declined if session access was reduced while the question was open', async t => {
  const f = await fixture(t)
  f.services.approval.request = async () => {
    f.setHostMode('read-only')
    return 'allowed-once'
  }
  const result = await f.run({ action: 'start', name: 'restricted', prompt: 'work' })
  assert.equal(result.mode, 'interactive')
  assert.equal(result.text, 'decline')
})

test('list paginates within the current session and never includes saved answers', async t => {
  const f = await fixture(t)
  const { TaskState } = await import('../state.js')
  const state = new TaskState(join(f.dir, 'state'))
  try {
    for (let i = 0; i < 24; i++) {
      const row = state.claim({ name: 'task-' + i, owner: i === 23 ? 'other' : 'owner', cwd: f.cwd,
        mode: 'read-only', maxConcurrent: 1, resume: false })
      state.save({ ...row, threadId: 'private-id-' + i, status: 'completed', text: 'private text' })
    }
  } finally { state.close() }
  const first = await f.run({ action: 'list' })
  assert.equal(first.total, 23)
  assert.equal(first.tasks.length, 20)
  assert.equal(first.next, 20)
  const last = JSON.parse((await f.slash('list ' + first.next)).text)
  assert.equal(last.tasks.length, 3)
  assert.equal(last.next, undefined)
  const rows = first.tasks.concat(last.tasks)
  assert.equal(new Set(rows.map(row => row.name)).size, 23)
  assert.doesNotMatch(JSON.stringify(rows), /private|task-23/)
  assert.deepEqual(await f.run({ action: 'list', offset: 25 }), { total: 23, tasks: [] })
})
