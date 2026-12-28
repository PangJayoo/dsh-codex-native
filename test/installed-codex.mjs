// Optional real CLI contract check. No login, saved threads, or model turns.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexServer } from '../app-server.js'
import { nativeEnv } from '../policy.js'
import { CodexTasks } from '../tasks.js'

const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-codex-cli-'))
const cwd = join(dir, 'project')
const home = join(dir, 'home')
const env = nativeEnv({ HOME: home, CODEX_HOME: join(home, '.codex'), PATH: process.env.PATH,
  HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' })
const bin = process.env.CODEX_BIN || 'codex'
const server = new CodexServer({ bin, cwd, env })
const tasks = new CodexTasks({ stateDir: join(dir, 'state'), bin, env })
try {
  await mkdir(cwd)
  await mkdir(env.CODEX_HOME, { recursive: true, mode: 0o700 })
  const check = await tasks.diagnose(cwd)
  assert.equal(check.error, 'ACCOUNT', check.diagnostic)
  await server.start()
  assert.equal(check.cliVersion, server.version)
  for (const [sandbox, type] of [['read-only', 'readOnly'], ['workspace-write', 'workspaceWrite'],
    ['danger-full-access', 'dangerFullAccess']]) {
    const result = await server.request('thread/start', {
      cwd, ephemeral: true, sandbox, approvalPolicy: 'never', approvalsReviewer: 'user',
      ...(sandbox === 'workspace-write' && { config: { sandbox_workspace_write: {
        writable_roots: [], network_access: false, exclude_slash_tmp: true, exclude_tmpdir_env_var: true,
      } } }),
    })
    assert.equal(result.thread.cwd, cwd)
    assert.equal(result.modelProvider, 'openai')
    assert.equal(result.approvalPolicy, 'never')
    assert.equal(result.approvalsReviewer, 'user')
    assert.equal(result.sandbox.type, type)
    if (sandbox === 'workspace-write') {
      assert.equal(result.sandbox.excludeSlashTmp, true)
      assert.equal(result.sandbox.excludeTmpdirEnvVar, true)
      assert.equal(result.sandbox.networkAccess, false)
      assert.deepEqual(result.sandbox.writableRoots, [])
    }
  }
  console.log(`Codex ${server.version}: isolated login check and three temporary sandbox policies passed.`)
} finally {
  await Promise.all([server.close(), tasks.close()])
  await rm(dir, { recursive: true, force: true })
}
