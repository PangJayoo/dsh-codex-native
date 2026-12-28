import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { bounded, nativeEnv, taskPrompt, workspaceCwd } from '../policy.js'

const root = fileURLToPath(new URL('..', import.meta.url))

test('keeps native Codex configuration and strips injected providers and launch hooks', () => {
  const env = nativeEnv({ HOME: '/home/account', CODEX_HOME: '/home/account/.codex', PATH: '/usr/bin',
    OPENAI_API_KEY: 'secret', CODEX_API_KEY: 'secret', OPENAI_BASE_URL: 'secret', DSH_TOKEN: 'secret',
    CODEX_CONFIG: 'secret', MODEL_PROVIDER: 'proxy', NODE_OPTIONS: '--require bad.js',
    DYLD_INSERT_LIBRARIES: '/tmp/bad.dylib', LC_ALL: 'C.UTF-8' })
  assert.equal(env.CODEX_HOME, '/home/account/.codex')
  assert.equal(env.LC_ALL, 'C.UTF-8')
  assert(!JSON.stringify(env).includes('secret'))
  assert.equal(env.MODEL_PROVIDER, undefined)
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.equal(env.DYLD_INSERT_LIBRARIES, undefined)
})

test('first assignment preserves objective, context and acceptance; follow-up sends exactly the delta', () => {
  const spec = { action: 'start', prompt: 'Fix flaky search tests.', context: 'Only change search. Avoid migrations.', acceptance: 'Reproduce, fix and run the targeted suite.' }
  const start = taskPrompt(spec)
  for (const k of ['prompt', 'context', 'acceptance']) assert(start.includes(spec[k]))
  assert.equal(taskPrompt({ action: 'resume', prompt: 'Include the Unicode regression.' }), 'Include the Unicode regression.')
  assert.throws(() => taskPrompt({ action: 'resume', prompt: 'Continue', context: start }), /only new/)
  assert.throws(() => taskPrompt({ action: 'start', prompt: 'x'.repeat(12001) }), /maximum/)
  assert.equal(bounded('ok', 200), 'ok')
  assert.match(bounded('x'.repeat(220), 200), /truncated/)
})

test('enforces real project descendants and rejects a home-as-project grant', async () => {
  const scope = await workspaceCwd(root, 'test', [])
  assert.match(scope, /\/test$/)
  await assert.rejects(workspaceCwd(root, '..', []), /specific allowed project/)
  await assert.rejects(workspaceCwd(homedir(), undefined, []), /specific allowed project/)
  await assert.rejects(workspaceCwd(root, undefined, [homedir()]), /specific allowed project/)
})

test('explicit allowedRoots and the DSH workspace-write boundary both apply to an additional directory', async () => {
  const other = await workspaceCwd(root, 'locale', [])
  const main = await workspaceCwd(root, 'test', [])
  const policy = { mode: 'workspace-write', workspaceRoot: main }
  const options = { policy, mode: 'workspace-write' }
  await assert.rejects(workspaceCwd(main, other, [other], options), /outside the DSH writable workspace/)
  policy.additionalWritableRoots = [other]
  await assert.rejects(workspaceCwd(main, other, [main], options), /allowed project/)
  assert.equal(await workspaceCwd(main, other, [other], options), other)
  assert.equal(await workspaceCwd(main, undefined, [], options), main)
  await assert.rejects(workspaceCwd(main, '', [], options), /non-empty/)
})
