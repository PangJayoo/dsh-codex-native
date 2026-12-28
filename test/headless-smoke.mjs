// Opt-in DSH 0.4 headless test. Installs the tarball in a fresh profile. Both
// model endpoints are doubles. No user's DSH settings or credentials are needed.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { fakeCodex } from './fake-codex.mjs'

const run = promisify(execFile)
const dsh = process.env.DSH_BIN || 'dsh'
const dir = await mkdtemp(join(await realpath(tmpdir()), 'dsh-native-e2e-'))
const cwd = join(dir, 'project')
const other = join(dir, 'second project')
const home = join(dir, 'home')
const env = {
  PATH: process.env.PATH, HOME: home, TMPDIR: dir, LANG: 'en_US.UTF-8',
  DSH_HOME: join(dir, 'profile'), CODEX_HOME: join(home, '.codex'),
  XDG_CACHE_HOME: join(dir, 'cache'), XDG_DATA_HOME: join(dir, 'data'),
  PNPM_HOME: join(dir, 'pnpm'), npm_config_cache: join(dir, 'cache', 'npm'),
}
const options = { cwd, env, timeout: 60000, maxBuffer: 8 * 1024 * 1024 }

// DSH's Messages client receives one scripted tool call per step. The result
// of each actual dispatch is checked before the next instruction is sent.
function answer(res, block) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const event = (type, fields = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  event('message_start', { message: { id: 'fixture', role: 'assistant', type: 'message',
    content: [], usage: { input_tokens: 1, output_tokens: 0 } } })
  event('content_block_start', { index: 0, content_block: block })
  event('content_block_stop', { index: 0 })
  event('message_delta', { delta: { stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } })
  event('message_stop')
  res.end()
}

let respond, failure
const server = createServer(async (req, res) => {
  try {
    assert.match(req.url, /\/messages$/)
    let input = ''
    for await (const data of req) input += data
    const body = JSON.parse(input)
    // The optional title generator also uses this local endpoint.
    answer(res, body.tools?.length ? respond(body) : { type: 'text', text: 'Local test' })
  } catch (error) {
    failure ??= error
    res.writeHead(400)
    res.end('Unexpected test request')
  }
})

async function conversation(ptc, sessionId) {
  const name = 'cli-task'
  const prompt = sessionId ? 'new information' : 'initial instructions'
  let step = 0
  respond = body => {
    if (ptc) {
      assert(body.tools.some(t => t.name === 'run_code'))
      assert.match(JSON.stringify(body.system), /tools\.codex_native/)
    } else {
      const schema = body.tools.find(t => t.name === 'codex_native')?.input_schema
      assert(schema?.properties.action.enum.includes('resume'))
    }
    const previous = body.messages.flatMap(m => m.content).findLast(b => b.type === 'tool_result')
    const result = JSON.stringify(previous?.content)
    assert(!previous?.is_error, result)
    let tool = 'codex_native', args
    switch (++step) {
      case 1:
        args = sessionId ? { action: 'resume', name, prompt } : { action: 'start', name, prompt, cwd: other }
        break
      case 2: {
        const job = result.match(/codex-native-[a-z0-9]+/)?.[0]
        assert(job && result.includes('workspace-write'), result)
        tool = 'job_output'
        args = { job_id: job, wait: true, timeout_ms: 5000 }
        break
      }
      case 3:
        assert(result.includes(prompt), result)
        args = { action: 'status', name }
        break
      case 4:
        assert(result.includes(other) && result.includes('completed'), result)
        args = { action: 'result', name }
        break
      case 5:
        assert(result.includes(prompt), result)
        return { type: 'text', text: 'TEST_OK' }
      default: throw new Error('Unexpected additional model step')
    }
    const input = ptc ? { description: 'Check Codex', code: `inspect(await tools.${tool}(${JSON.stringify(args)}))` } : args
    return { type: 'tool_use', id: (sessionId ? 'resume_' : 'start_') + step, name: ptc ? 'run_code' : tool, input }
  }
  const args = ['headless', '--patch', join(dir, 'test.yml'), '--json', '--add-dir', other]
  if (sessionId) args.push('--session-id', sessionId)
  const { stdout } = await run(dsh, [...args, 'Test local delegation.'], options).catch(error => { throw failure ?? error })
  if (failure) throw failure
  const events = stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(step, 5)
  assert.equal(events.at(-1).text, 'TEST_OK')
  const id = events.find(event => event.type === 'session').sessionId
  assert(id)
  if (sessionId) assert.equal(id, sessionId)
  return id
}

try {
  for (const path of [cwd, other, env.CODEX_HOME]) await mkdir(path, { recursive: true })
  const codexPath = await fakeCodex(dir)
  const repo = fileURLToPath(new URL('../', import.meta.url))
  const { stdout } = await run('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', dir], { ...options, cwd: repo })
  await run(dsh, ['plugin', '--profile', 'headless', 'add', join(dir, stdout.trim()), '--ignore-scripts'], options)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseURL = `http://127.0.0.1:${server.address().port}/anthropic`
  Object.assign(env, { DEEPSEEK_BASE_URL: baseURL, DEEPSEEK_API_KEY: 'fixture-only',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' })
  for (const ptc of [false, true]) {
    const patch = join(dir, 'test.yml')
    await writeFile(patch, JSON.stringify([
      { id: 'codex-native', config: { codexPath, stateDirectory: join(dir, 'state'), timeoutMinutes: 1 } },
      { id: 'llm-deepseek', config: { baseURL } },
      { id: 'tool-registry-native', disabled: ptc },
      { id: 'tool-registry-ptc', disabled: !ptc },
    ]))
    const dump = await run(dsh, ['headless', '--patch', patch, '--dump-config'], options)
    assert(dump.stdout.includes(codexPath) && dump.stdout.includes(baseURL), 'Test overrides were not applied')
    const sessionId = await conversation(ptc)
    await conversation(ptc, sessionId)
    console.log(`DSH headless ${ptc ? 'PTC' : 'native'}: package, second workspace, job_output, status, result and cross-process resume passed.`)
  }
} finally {
  server.closeAllConnections()
  server.close()
  await rm(dir, { recursive: true, force: true })
}
