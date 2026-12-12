import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

const standIn = `
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
const send = (value) => console.log(JSON.stringify(value));
const t = 'native-thread'; const turn = 'native-turn';
let settings;
const done = (text) => {
  send({method:'item/completed',params:{threadId:t,turnId:turn,item:{type:'agentMessage',id:'msg',text}}});
  send({method:'turn/completed',params:{threadId:t,turn:{id:turn,status:'completed',items:[]}}});
};
for await (const line of createInterface({input:process.stdin})) {
  const { id, method, params, result } = JSON.parse(line);
  if (id === 'approval') { done(result?.decision); continue; }
  if (method === 'initialized') continue;
  let value;
  if (method === 'initialize') value = {userAgent:'dsh/0.173.0'};
  if (method === 'account/read') value = {requiresOpenaiAuth:true,account:{type:'chatgpt'}};
  if (method === 'config/read') value = {config:{}};
  if (method === 'thread/start' || method === 'thread/resume') {
    settings = params;
    value = {cwd:params.cwd,model:'gpt-fixture',modelProvider:'openai',approvalPolicy:params.approvalPolicy,
      approvalsReviewer:'user',thread:{id:t,cwd:params.cwd,modelProvider:'openai',status:{type:'idle'}},
      sandbox:params.sandbox === 'workspace-write' ? {type:'workspaceWrite',excludeSlashTmp:true,excludeTmpdirEnvVar:true,writableRoots:[]}
        : {type:params.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'readOnly'}};
  }
  if (method === 'review/start') {
    assert.equal(settings.sandbox, 'read-only');
    send({id,result:{reviewThreadId:t,turn:{id:turn,status:'inProgress'}}});
    const item={type:'exitedReviewMode',id:'review',review:JSON.stringify(params.target)};
    send({method:'turn/completed',params:{threadId:t,turn:{id:turn,status:'completed',items:[item]}}});
    continue;
  }
  if (method === 'turn/start') value = {turn:{id:turn,status:'inProgress'}};
  if (!value) process.exit(9);
  send({id,result:value});
  if (method === 'turn/start') {
    send({method:'turn/started',params:{threadId:t,turn:{id:turn}}});
    assert.equal(params.approvalPolicy, settings.approvalPolicy);
    assert.equal(params.sandboxPolicy.type, {'read-only':'readOnly','workspace-write':'workspaceWrite','danger-full-access':'dangerFullAccess'}[settings.sandbox]);
    if (settings.approvalPolicy === 'on-request') send({id:'approval',method:'item/commandExecution/requestApproval',params:{threadId:t,turnId:turn,itemId:'cmd',cwd:params.cwd,command:'echo test'}});
    else done(params.input[0].text);
  }
}
`

async function fixture(t, config = {}) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-codex-host-'))
  const cwd = join(dir, 'workspace')
  await mkdir(cwd)
  const bin = join(dir, 'codex-fixture')
  // Native shell wrapper preserves executable paths containing spaces.
  const shQuote = value => `'${value.replaceAll("'", "'\\''")}'`
  const electron = process.versions.electron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''
  await writeFile(bin, `#!/bin/sh\n${electron}exec ${shQuote(process.execPath)} "$0.mjs" "$@"\n`, { mode: 0o700 })
  await writeFile(`${bin}.mjs`, standIn)
  const output = [], undo = [], jobs = [], progress = [], prompts = [], approvals = [], waiters = []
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
      const hooks = spec.run({ id, append: text => output.push(text), updateProgress: text => progress.push(text) })
      jobs.push(hooks)
      return id
    }, wait(id) { waiters.push(id); return jobs.at(-1).done } },
    effect: generate => undo.push(...generate()),
  }
  apply(ctx, { stateDirectory: join(dir, 'state'), codexPath: bin, ...config })
  t.after(async () => { for (const dispose of undo.reverse()) await dispose() })
  const agent = { session: { id: 'owner' } }
  return { tool, command, output, jobs, progress, prompts, approvals, waiters, setPolicy: value => { policy = value },
    setHostMode: value => { hostMode = value },
    async run(args) { return JSON.parse(await tool.execute(args, { agent, callId: 'call', signal: new AbortController().signal })) },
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
