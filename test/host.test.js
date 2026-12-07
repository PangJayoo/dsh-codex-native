import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

const standIn = `
import { createInterface } from 'node:readline';
const send = (value) => console.log(JSON.stringify(value));
const t = 'native-thread'; const turn = 'native-turn';
let interactive = false;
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
    interactive = params.approvalPolicy === 'on-request';
    value = {cwd:params.cwd,model:'gpt-fixture',modelProvider:'openai',approvalPolicy:params.approvalPolicy,
      approvalsReviewer:'user',thread:{id:t,cwd:params.cwd,modelProvider:'openai',status:{type:'idle'}},
      sandbox:interactive ? {type:'workspaceWrite',excludeSlashTmp:true,excludeTmpdirEnvVar:true,writableRoots:[]} : {type:'readOnly'}};
  }
  if (method === 'turn/start') value = {turn:{id:turn,status:'inProgress'}};
  if (!value) process.exit(9);
  send({id,result:value});
  if (method === 'turn/start') {
    send({method:'turn/started',params:{threadId:t,turn:{id:turn}}});
    if (interactive) send({id:'approval',method:'item/commandExecution/requestApproval',params:{threadId:t,turnId:turn,itemId:'cmd',cwd:params.cwd,command:'echo test'}});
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
  const undo = [], jobs = [], progress = [], prompts = [], approvals = [], waiters = []
  let tool, command
  let policy = 'ask'
  const services = {
    approval: { config: { policy: 'ask' }, overrideOf: () => policy, async request(req) {
      approvals.push(req); return 'allowed-once'
    } },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: cwd }) },
    systemPrompt: { section(value) { prompts.push(value); return () => {} } },
  }
  const ctx = {
    get: name => services[name],
    tools: { register(value) { tool = value; return () => {} } },
    commands: { register(value) { command = value; return () => {} } },
    workingDirectory: { ensure: async () => cwd },
    jobs: { start(spec) {
      const id = `codex-native-${jobs.length}`
      const hooks = spec.run({ id, updateProgress: text => progress.push(text) })
      jobs.push(hooks)
      return id
    }, wait(id) { waiters.push(id); return jobs.at(-1).done } },
    effect: generate => undo.push(...generate()),
  }
  apply(ctx, { stateDirectory: join(dir, 'state'), codexPath: bin, ...config })
  t.after(async () => { for (const dispose of undo.reverse()) await dispose() })
  const agent = { session: { id: 'owner' } }
  return { tool, command, jobs, progress, prompts, approvals, waiters, setPolicy: value => { policy = value },
    async run(args) { return JSON.parse(await tool.execute(args, { agent, callId: 'call', signal: new AbortController().signal })) },
    slash: rawInput => command.handler({ agent, rawInput, signal: new AbortController().signal }) }
}

test('host submits via its jobs API, emits compact progress and resumes directly without a model wait loop', async t => {
  const f = await fixture(t)
  assert.equal(f.prompts.length, 1)
  assert.deepEqual(f.tool.output.schema, { type: 'string' })
  const start = await f.run({ action: 'start', name: 'hello', prompt: 'first objective', acceptance: 'pass' })
  assert.equal(start.status, 'submitted')
  const result = await f.jobs[0].done
  assert.equal(result.status, 'completed')
  assert.match(result.result, /Details: \/codex-native result hello/)
  assert(f.progress.includes('Codex turn started'))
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

test('disabled plug-in registers nothing and opens no state', async t => {
  const f = await fixture(t, { enabled: false })
  assert.equal(f.tool, undefined)
  assert.equal(f.command, undefined)
  assert.deepEqual(f.prompts, [])
})
