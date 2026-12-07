import Schema from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { CodexTasks } from './tasks.js'
import { bounded, nativeEnv, taskPrompt, workspaceCwd } from './policy.js'

export const name = 'codex-native'
export const inject = ['tools', 'commands', 'jobs', 'workingDirectory']
export const Config = Schema.object({
  enabled: Schema.boolean().default(true),
  preferCodex: Schema.boolean().default(true),
  codexPath: Schema.string().default('codex'),
  stateDirectory: Schema.string(),
  allowedRoots: Schema.array(Schema.string()).default([]),
  access: Schema.union([Schema.const('read-only'), Schema.const('workspace-write'), Schema.const('interactive')]).default('workspace-write'),
  maxConcurrent: Schema.natural().min(1).max(8).default(2),
  timeoutMinutes: Schema.natural().min(1).max(240).default(30),
})

const actionNames = ['start', 'resume', 'steer', 'cancel', 'status', 'list', 'result', 'review']
const taskName = /^[a-z0-9][a-z0-9-]{0,47}$/
const clipLine = (text) => bounded(text, 300).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
const textBlock = (text) => [{ type: 'text', text }]
const viewText = (value) => JSON.stringify(value, null, 2)

function visible(row) {
  if (!row) return null
  const { name, status, mode, model, updatedAt, diagnostic, truncated, threadId } = row
  return { name, status, mode, model, updatedAt, diagnostic, truncated, resumable: Boolean(threadId) }
}

function allowsApproval(approval, session) {
  return approval && (approval.overrideOf(session) ?? approval.config?.policy) === 'ask'
}

function approvalDecision(ctx, agent, callId) {
  return async (method, params, signal) => {
    const approval = ctx.get('approval')
    if (signal?.aborted || !allowsApproval(approval, agent.session)) return { decision: 'decline' }
    const network = params?.networkApprovalContext
    const command = params?.command
    const paths = params?.paths
    const isCommand = method === 'item/commandExecution/requestApproval'
    const isFile = method === 'item/fileChange/requestApproval'
    if (!isCommand && !isFile) throw new Error('Unsupported interactive request.')
    // Approval must describe the requested effect, not just its model-authored reason.
    const effect = network ? `Network: ${network.protocol} ${network.host}` : isCommand && command
      ? `Command: ${Array.isArray(command) ? JSON.stringify(command) : command}\nDirectory: ${params.cwd ?? '(unspecified)'}`
      : isFile && Array.isArray(paths) && paths.length ? `Files: ${JSON.stringify(paths)}` : ''
    if (!effect || effect.length > 2000 || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(effect)) return { decision: 'decline' }
    if (Array.isArray(params?.availableDecisions) && !params.availableDecisions.includes('accept')) return { decision: 'decline' }
    try {
      const outcome = await approval.request({ agent, callId, signal, toolName: 'codex_native',
        reason: `${effect}${params?.reason ? `\nCodex explanation: ${clipLine(params.reason)}` : ''}` })
      return { decision: outcome === 'allowed-once' ? 'accept' : 'decline' }
    } catch { return { decision: 'decline' } }
  }
}

const runSchema = {
  type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: actionNames, description: 'Start a fresh named thread, resume it, steer an active turn, cancel it, inspect status, list threads, read a result, or run a native review.' },
    name: { type: 'string', description: 'Stable lowercase task name in this conversation; required except for list.' },
    prompt: { type: 'string', description: 'Start: objective, scope and constraints. Resume/steer: only new instructions. Review: optional custom focus.' },
    context: { type: 'string', description: 'Start only: relevant files, evidence or context not available in the repository.' },
    acceptance: { type: 'string', description: 'Start only: test or acceptance criteria. Leave implementation choices to Codex unless required.' },
    cwd: { type: 'string', description: 'Start/review only: optional directory within the allowed workspace.' },
    mode: { type: 'string', enum: ['read-only', 'workspace-write', 'interactive'], description: 'Start only; omit for read-only. Interactive requires profile opt-in, uses host approval and holds this tool call open.' },
    base: { type: 'string', description: 'Review only: compare with this base branch instead of uncommitted changes.' },
    offset: { type: 'integer', minimum: 0, description: 'Result only: offset returned by the previous result page.' },
  },
}

export function apply(ctx, rawConfig) {
  const config = Config(rawConfig ?? {})
  if (!config.enabled) return
  if (config.stateDirectory && !isAbsolute(config.stateDirectory)) throw new Error('State directory must be absolute.')
  const env = nativeEnv(process.env)
  const stateDir = config.stateDirectory || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'codex-native')
  const tasks = new CodexTasks({ stateDir: resolve(stateDir), bin: config.codexPath, env,
    maxConcurrent: config.maxConcurrent, timeoutMs: config.timeoutMinutes * 60_000 })
  const ranks = ['read-only', 'workspace-write', 'interactive']

  async function operate(agent, args, signal, callId, rootCallId = callId) {
    if (!agent?.session?.id) throw new Error('Codex delegation requires a DSH conversation.')
    const owner = String(agent.session.id)
    if (args.action === 'list') {
      const rows = await tasks.list(owner)
      return { tasks: rows.slice(0, 20).map(visible), total: rows.length }
    }
    const key = args.name
    if (typeof key !== 'string' || !taskName.test(key)) throw new Error('Provide a valid lowercase task name, for example implementation.')
    if (args.action === 'status') {
      return visible(await tasks.status(owner, key))
    }
    if (args.action === 'result') {
      const status = await tasks.status(owner, key)
      const offset = args.offset ?? 0
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid result offset.')
      const text = status.text ?? ''
      const next = Math.min(offset + 3000, text.length)
      return { name: key, status: status.status, text: text.slice(offset, next), truncated: status.truncated,
        ...(status.status !== 'completed' && text && { note: 'Result may be partial or from an earlier turn.' }),
        ...(next < text.length && { next }) }
    }
    if (args.action === 'cancel') return visible(await tasks.cancel(owner, key))
    if (args.action === 'steer') {
      await tasks.steer(owner, key, taskPrompt(args))
      return { name: key, status: 'steered' }
    }
    const resume = args.action === 'resume'
    const isReview = args.action === 'review'
    if (!resume && !isReview && args.action !== 'start') throw new Error('Unknown Codex action.')
    if (resume && (args.cwd || args.mode)) throw new Error('A follow-up keeps its thread working directory and access mode.')
    const existing = resume ? await tasks.status(owner, key) : null
    const mode = isReview ? 'read-only' : existing?.mode ?? args.mode ?? 'read-only'
    if (!ranks.includes(mode) || ranks.indexOf(mode) > ranks.indexOf(config.access)) {
      throw new Error('Requested task access exceeds the plugin profile limit.')
    }
    if (mode === 'interactive' && !callId) throw new Error('Interactive tasks require a model tool call held open for approvals.')
    if (mode === 'interactive' && !allowsApproval(ctx.get('approval'), agent.session)) {
      throw new Error('Interactive approvals are unavailable in this DSH session.')
    }
    const hostPolicy = ctx.get('sandboxPolicy')?.resolve({ session: agent.session })
    if (mode !== 'read-only' && (!hostPolicy || hostPolicy.mode === 'read-only')) {
      throw new Error('The DSH session does not authorize Codex to write.')
    }
    if (mode === 'interactive' && hostPolicy.mode !== 'danger-full-access') {
      throw new Error('The DSH sandbox cannot grant the interactive Codex escalation for this session.')
    }
    const current = await ctx.workingDirectory.ensure(agent, signal)
    const cwd = await workspaceCwd(current, existing?.cwd ?? args.cwd, config.allowedRoots)
    if (mode !== 'read-only' && hostPolicy.mode === 'workspace-write') {
      await workspaceCwd(hostPolicy.workspaceRoot, cwd, [hostPolicy.workspaceRoot])
    }
    if (signal?.aborted) throw new Error('Codex task was not admitted: request cancelled.')
    if (isReview && args.base && args.prompt) throw new Error('Choose either a base for review or custom focus.')
    const review = isReview ? args.base ? { type: 'baseBranch', branch: args.base }
      : args.prompt ? { type: 'custom', instructions: taskPrompt(args) } : { type: 'uncommittedChanges' } : undefined
    const prompt = isReview ? '' : taskPrompt(args)
    let work
    const jobId = ctx.jobs.start({
      kind: 'codex-native', owner: agent.session.id, label: `Codex · ${key}`,
      ...(callId && { toolCall: { callId, rootCallId } }),
      outputLimitBytes: 1600,
      run(job) {
        const abort = new AbortController()
        const jobSignal = mode === 'interactive' && signal ? AbortSignal.any([abort.signal, signal]) : abort.signal
        work = tasks.run({ owner, name: key, cwd, prompt, mode, review, resume, signal: jobSignal,
          onProgress(event) {
            const label = typeof event === 'string' ? event : event?.summary ?? event?.status ?? event?.type
            if (typeof label === 'string') job.updateProgress(clipLine(label))
          },
          onApproval: mode === 'interactive' ? approvalDecision(ctx, agent, callId) : undefined,
        })
        return { cancel: () => abort.abort(), done: work.then((outcome) => ({
          status: outcome.status === 'completed' ? 'completed' : outcome.status === 'interrupted' || abort.signal.aborted ? 'killed' : 'failed',
          result: `Codex ${key}: ${outcome.status}. ${bounded((outcome.status === 'completed' ? outcome.text : outcome.diagnostic) || '', 1000)}\nDetails: /codex-native result ${key}`,
        }), (error) => ({ status: abort.signal.aborted ? 'killed' : 'failed', detail: clipLine(error?.message ?? 'Codex task failed.') })) }
      },
    })
    if (mode === 'interactive') {
      const [settled] = await Promise.all([
        work,
        ctx.jobs.wait(jobId, config.timeoutMinutes * 60_000 + 5000, agent.session.id).catch(() => {}),
      ])
      return { name: key, jobId, status: settled.status, text: bounded(settled.text || settled.diagnostic || '', 1600) }
    }
    if (!callId) {
      // An explicit human command needs no completion turn from the DSH model.
      void ctx.jobs.wait(jobId, config.timeoutMinutes * 60_000 + 5000, agent.session.id).catch(() => {})
    }
    return { name: key, jobId, status: 'submitted' }
  }

  ctx.effect(function* () {
    yield () => tasks.close()
    yield ctx.tools.register({
      name: 'codex_native',
      description: 'Delegate coding work to locally authenticated Codex and control its named native threads. Background jobs report progress and completion; do not poll.',
      parameters: runSchema,
      output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
      timeoutMs: config.timeoutMinutes * 60_000 + 10_000,
      isConcurrencySafe: (args) => args?.mode !== 'interactive' && args?.action !== 'resume',
      execute: async (args, exec) => JSON.stringify(await operate(exec.agent, args, exec.signal, exec.callId, exec.rootCallId) ?? null),
    })
    yield ctx.commands.register({
      name: 'codex-native', description: 'Inspect or control native Codex threads without a model call',
      input: { hint: 'start NAME TEXT | resume NAME TEXT | list | status NAME | result NAME [OFFSET] | steer NAME TEXT | cancel NAME' },
      async handler({ agent, rawInput, signal }) {
        const [, action = 'list', key, rest] = /^\s*(?:(\S+)(?:\s+(\S+)(?:\s+([\s\S]+))?)?)?\s*$/.exec(rawInput) ?? []
        if (!['start', 'resume', 'list', 'status', 'result', 'steer', 'cancel'].includes(action)) {
          return { kind: 'error', text: 'Use start, resume, list, status, result, steer or cancel.' }
        }
        try {
          return { kind: 'success', text: viewText(await operate(agent, { action, name: key, prompt: rest,
            offset: action === 'result' && rest ? Number(rest) : undefined }, signal)) }
        } catch (error) { return { kind: 'error', text: clipLine(error?.message ?? 'Codex command failed.') } }
      },
    })
    if (config.preferCodex && ctx.get('systemPrompt')) yield ctx.get('systemPrompt').section({
      name: 'codex-native:delegation', order: 2850, interpolate: false,
      text: 'Prefer codex_native for substantive implementation, diagnosis, and independent review. Specify goal, relevant evidence, boundaries, and acceptance; let Codex choose the approach. For follow-ups send only changes to the same named thread. Use separate threads for independent tasks.',
    })
  }, 'codex-native lifecycle')
}
