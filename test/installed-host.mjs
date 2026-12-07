// Run with the installed Desktop Electron's Node mode. Never mounts the active profile.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as plugin from '../index.js'

const root = process.env.DSH_INSTALL_DIR
if (!root) throw new Error('DSH_INSTALL_DIR must point to the installed DSH CLI package.')
const requireFromDsh = createRequire(join(root, 'package.json'))
const load = name => import(pathToFileURL(requireFromDsh.resolve(`@deepseek-ai/${name}`)))
const [{ Context }, { ToolsService }, { SystemPrompt }, { CommandRuntime }] = await Promise.all([
  load('cordis'), load('dsh-tools'), load('dsh-system-prompt'), load('dsh-commands'),
])
const ctx = new Context()
ctx.plugin(SystemPrompt)
ctx.plugin(ToolsService)
ctx.plugin(CommandRuntime)
ctx.provide('jobs', {})
ctx.provide('workingDirectory', {})
const stateDirectory = mkdtempSync(join(tmpdir(), 'dsh-codex-native-host-state-'))
const installation = ctx.plugin({ ...plugin, apply: (scope, config) => plugin.apply(scope, config) }, { stateDirectory })
const ready = async (predicate) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('Installed Cordis failed to register the plug-in.')
}
await ready(() => ctx.tools?.get('codex_native') && ctx.commands?.find({}, 'codex-native'))
try {
  const tool = ctx.tools.get('codex_native')
  assert(ctx.tools.schemas().some(schema => schema.name === 'codex_native'))
  assert.equal(tool.output.schema.type, 'string')
  assert(tool.parameters.properties.action.enum.includes('resume'))
  const fake = { session: { id: 'host-contract-test', append() {} } }
  const signal = new AbortController().signal
  const output = await tool.execute({ action: 'list' }, { agent: fake, signal })
  assert.deepEqual(JSON.parse(output), { tasks: [], total: 0 })
  const command = await ctx.commands.execute(fake, '/codex-native list', [], signal)
  assert.equal(command.result.kind, 'success')
  assert.deepEqual(JSON.parse(command.result.text), JSON.parse(output))
  console.log('Installed ToolRegistry + CommandRuntime registered the native plugin and executed matching list operations.')
} finally {
  await installation.dispose?.()
}
