// Opt-in. Runs three short real Codex turns across two distinct Host processes.
import assert from 'node:assert/strict'
import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { CodexTasks } from '../tasks.js'
import { nativeEnv } from '../policy.js'

const [phase, dir] = process.argv.slice(2)
assert(['start', 'resume'].includes(phase) && dir, 'usage: node test/live-smoke.mjs start|resume <owned test directory>')
const root = await realpath(dir)
const cwd = join(root, 'workspace')
await mkdir(cwd, { recursive: true, mode: 0o700 })
const tasks = new CodexTasks({ stateDir: join(root, 'state'), bin: process.env.CODEX_BIN || 'codex',
  env: nativeEnv(process.env), maxConcurrent: 2, timeoutMs: 75_000 })
const owner = 'codex-native-release-smoke'
const markers = { implementation: 'maple-731', review: 'river-245' }
const label = row => `${row.name}=${row.status} (${row.error ?? row.model ?? 'no model'})`

try {
  if (phase === 'start') {
    const started = await Promise.all(Object.entries(markers).map(([name, marker]) => tasks.run({ owner, name, cwd,
      prompt: `Remember ${marker} as this conversation's marker. Do not use tools. Reply only OK.` })))
    for (const row of started) {
      console.log(label(row))
      assert.equal(row.status, 'completed', row.diagnostic)
      assert.equal(row.text.trim(), 'OK')
      assert.equal(row.account, 'chatgpt')
    }
    assert.notEqual(started[0].threadId, started[1].threadId)
    console.log('Two tasks completed on two distinct native Codex threads.')
  } else {
    const before = await tasks.status(owner, 'implementation')
    const other = await tasks.status(owner, 'review')
    assert.equal(other.status, 'completed')
    const after = await tasks.run({ owner, name: 'implementation', cwd, resume: true,
      prompt: 'Without using tools, reply only with this conversation’s marker.' })
    console.log(label(after))
    assert.equal(after.status, 'completed', after.diagnostic)
    assert.equal(after.threadId, before.threadId)
    assert.equal(after.text.trim(), markers.implementation)
    assert.deepEqual(await tasks.status(owner, 'review'), other)
    console.log('New Host process recovered the same thread and the right marker; the other thread was unchanged.')
  }
} finally { await tasks.close() }
