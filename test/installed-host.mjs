// Mount the real DSH services with a temporary Session and a local App Server double.
// This never opens the user's DSH profile or submits a Codex turn to a model.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fakeCodex } from './fake-codex.mjs'

const root = process.env.DSH_INSTALL_DIR
if (!root) throw new Error('Set DSH_INSTALL_DIR to the DSH CLI package or a host dependency fixture.')
const requireFromDsh = createRequire(resolve(root, 'package.json'))
const load = name => import(pathToFileURL(requireFromDsh.resolve(`@deepseek-ai/${name}`)))
const pluginRoot = process.env.PLUGIN_DIR ? pathToFileURL(resolve(process.env.PLUGIN_DIR) + '/') : new URL('../', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('package.json', pluginRoot), 'utf8'))
const { evaluatePluginCompatibility, getDshRuntimeVersion } = await load('dsh-app-boot')
assert.equal(evaluatePluginCompatibility(manifest), undefined, 'DSH rejected the plugin manifest')
assert(evaluatePluginCompatibility(manifest, {}, '0.5.0-alpha.1'), 'An untested DSH series should be excluded')

const { Context } = await load('cordis')
const { ToolsService, assertObjectJsonSchema } = await load('dsh-tools')
const modern = typeof ToolsService.prototype.setRoot === 'function'
const plugin = await import(new URL('index.js', pluginRoot))
const ctx = new Context()
const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-codex-installed-'))
const cwd = join(dir, 'project')
const stateDirectory = join(dir, 'state')
const id = 'host-contract-test'
const signal = AbortSignal.timeout(15000)
const mount = async (name, config) => ctx.plugin((await load(name)).default, config)
let installation
let release
try {
  await mkdir(cwd)
  const codexPath = await fakeCodex(dir)
  if (modern) await mount('dsh-session-data-persisted')
  await mount('dsh-session-projection')
  await mount(modern ? 'dsh-session-store' : 'dsh-session')
  await mount('dsh-system-prompt')
  await ctx.plugin(ToolsService)
  const native = await ctx.plugin(await load(modern ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native'))
  await mount('dsh-commands')
  await mount('dsh-fs-local')
  await mount('dsh-working-directory')
  await mount('dsh-sandbox-policy', { mode: 'workspace-write' })
  await mount('dsh-user-approval')

  let session
  if (modern) {
    const data = await ctx.sessionData.create(id, { cwd })
    session = ctx.sessions.prepare(data, { mode: 'create' })
    release = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
  } else session = ctx.sessions.create(id, { meta: { cwd } })

  const agent = { session, id, ctx }
  const recorded = []
  ctx.on('session/event', (source, event) => { if (source.id === id) recorded.push(event) })
  ctx.provide('agents', { get: owner => owner === id ? agent : undefined })
  await mount('dsh-jobs-local')
  ctx.jobs.attachController('test-controller')
  const events = []
  ctx.jobs.events.subscribe({ owner: id }, event => events.push(event))
  const install = () => ctx.plugin(plugin, { stateDirectory, codexPath })
  installation = await install()
  const tool = ctx.tools.get('codex_native', agent)
  assertObjectJsonSchema(tool.parameters)
  assert.equal(tool.output.schema.type, 'string')
  assert(tool.parameters.properties.action.enum.includes('resume'))
  const prompt = await ctx.systemPrompt.assemble({ scope: agent, agent, signal })
  assert(prompt.tools.some(schema => schema.name === 'codex_native'))
  assert.equal(prompt.sections.filter(section => section.name === 'codex-native:delegation').length, 1)
  let calls = 0
  const run = async (args) => {
    const call = { type: 'tool_call', id: 'codex-call-' + ++calls, name: tool.name, arguments: JSON.stringify(args) }
    const { results: [{ result }] } = await ctx.tools.execute({ calls: [call], signal, agent })
    assert.equal(result.isError, false, JSON.stringify(result.content))
    assert.equal(result.content[0].text, result.value)
    return JSON.parse(result.value)
  }
  const slash = async raw => {
    const { result } = await ctx.commands.execute(agent, '/codex-native ' + raw, [], signal)
    assert.equal(result.kind, 'success', result.text)
    return JSON.parse(result.text)
  }
  const done = async (task, awaited) => {
    // A model delegation must produce an unawaited settlement notification.
    // Calling jobs.wait here would suppress it just like a slash command does.
    if (!awaited && !events.some(e => e.type === 'settled' && e.job.id === task.jobId)) {
      await new Promise((resolve, reject) => {
        const off = ctx.jobs.events.subscribe({ owner: id }, event => {
          if (event.type === 'settled' && event.job.id === task.jobId) { off(); resolve() }
        })
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    const job = await ctx.jobs.wait(task.jobId, 5000, id, signal)
    assert.equal(job.status, 'completed', JSON.stringify(job))
    assert.equal(events.find(e => e.type === 'settled' && e.job.id === job.id).awaited, awaited)
    assert.match(ctx.jobs.read(job.id, id).result, /Details: \/codex-native result/)
  }
  assert.deepEqual(await run({ action: 'list' }), { tasks: [], total: 0 })
  const doctor = await slash('doctor')
  assert.equal(doctor.ready, true)
  assert.equal(doctor.pluginVersion, manifest.version)
  assert.equal(doctor.cliVersion, '0.180.0')
  assert.equal(ctx.jobs.list(id).length, 0)
  const started = await run({ action: 'start', name: 'check', description: '验证工作区', prompt: 'first' })
  assert.equal(started.mode, 'workspace-write')
  if (getDshRuntimeVersion().startsWith('0.4.')) assert.match(ctx.jobs.get(started.jobId, id).description, /验证工作区/)
  assert.equal((await slash('status check')).cwd, cwd)
  await done(started, false)
  assert.equal((await slash('result check')).text, 'first')
  await installation.dispose()
  assert.equal(ctx.tools.get('codex_native', agent), undefined)
  assert.equal(ctx.commands.find(agent, 'codex-native'), undefined)
  installation = await install()
  const resumed = await slash('resume check --mode read-only follow up')
  assert.equal(resumed.mode, 'read-only')
  await done(resumed, true)
  assert.equal((await run({ action: 'result', name: 'check' })).text, 'follow up')
  const review = await slash('review audit --base main')
  assert.equal(review.mode, 'read-only')
  await done(review, true)
  assert.deepEqual(JSON.parse((await slash('result audit')).text), { type: 'baseBranch', branch: 'main' })
  assert.equal((await slash('list')).total, 2)

  const { setSandboxMode } = await load('dsh-sandbox-policy')
  setSandboxMode(session, 'danger-full-access')
  ctx.on('approval/request', async () => 'allowed-once')
  session.append('turn/start', { turn: 1 })
  const interactive = await run({ action: 'start', name: 'approval', prompt: 'echo' })
  assert.equal(interactive.mode, 'interactive')
  assert.equal(interactive.text, 'accept')
  assert.deepEqual(recorded.filter(e => e.type.startsWith('approval/')).map(e => e.type),
    ['approval/asked', 'approval/decided'])
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  setSandboxMode(session, 'workspace-write')

  if (modern) {
    await native.dispose()
    const { PtcToolRegistry } = await load('dsh-tool-registry-ptc')
    const { ToolStep } = await load('dsh-tools/pipeline')
    // Exercise the actual PTC dispatcher. Only the TypeScript evaluator is substituted.
    const runtime = {
      language: 'typescript', retainsState: false, release() {},
      resolve: options => ({ ...options, timeoutMs: null }),
      async run({ bindings }) {
        const text = await bindings[0].functions.codex_native({ action: 'start', name: 'nested', prompt: 'ptc' })
        return { output: [{ type: 'text', text }] }
      },
    }
    const registry = new PtcToolRegistry(ctx, { name: 'run_code', runtime })
    const detach = registry.mountRoot()
    const toolStep = ToolStep.capture(ctx.tools, agent)
    const ptc = await ctx.systemPrompt.assemble({ scope: agent, agent, toolStep, signal })
    assert.deepEqual(ptc.tools.map(schema => schema.name), ['run_code'])
    const sdk = ptc.sections.find(section => section.name === 'tools:sdk').text
    assert.match(sdk, /codex_native: (?:\(args: )?\{/)
    assert.match(sdk, /action: "start" \| "resume"/)
    assert.match(sdk, /offset\?: number/)
    assert.equal(ptc.sections.filter(section => section.name === 'codex-native:delegation').length, 1)
    const call = { type: 'tool_call', id: 'ptc-parent', name: 'run_code',
      arguments: JSON.stringify({ description: 'Codex via PTC', code: 'inspect(await tools.codex_native(args))' }) }
    session.append('turn/start', { turn: 2 })
    const { results: [{ result }] } = await ctx.tools.execute({ calls: [call], signal, agent, toolStep })
    assert.equal(result.isError, false, JSON.stringify(result.content))
    const nested = JSON.parse(result.content[0].text)
    await done(nested, false)
    assert.equal((await slash('result nested')).text, 'ptc')
    assert.equal(recorded.findLast(e => e.type === 'job/registered').data.toolCall.rootCallId, call.id)
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await detach()
  }
  console.log(`DSH ${getDshRuntimeVersion()} + plugin ${manifest.version}: manifest, native tool, slash, jobs, reload, resume, review${modern ? ', PTC SDK' : ''} passed.`)
} finally {
  await installation?.dispose()
  release?.()
  await ctx.fiber.dispose()
  await rm(dir, { recursive: true, force: true })
}
