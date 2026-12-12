import Schema from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { CodexTasks } from './tasks.js'
import { taskModes } from './state.js'
import { bounded, nativeEnv, taskPrompt, workspaceCwd } from './policy.js'

export const name = 'codex-native'
export const inject = ['tools', 'commands', 'jobs', 'workingDirectory']
export const Config = Schema.object({
  enabled: Schema.boolean().default(true),
  preferCodex: Schema.boolean().default(true),
  codexPath: Schema.string().default('codex'),
  stateDirectory: Schema.string(),
  allowedRoots: Schema.array(Schema.string()).default([]),
  access: Schema.union(taskModes.map(mode => Schema.const(mode))).default('danger-full-access'),
  defaultMode: Schema.union([Schema.const('read-only'), Schema.const('inherit')]).default('inherit'),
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

function approvalPolicy(approval, session) {
  return approval && (approval.overrideOf(session) ?? approval.config?.policy ?? 'ask')
}

function allowsApproval(approval, session) {
  return approvalPolicy(approval, session) === 'ask'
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
    const effect = network ? `Network: ${network.protocol} ${network.host}${command ? `\nCommand: ${JSON.stringify(command)}` : ''}` : isCommand && command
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
    mode: { type: 'string', enum: [...taskModes, 'inherit'], description: 'Start or resume. Omit by default to inherit session permissions and approvals. Explicit read-only or workspace-write narrows access. Interactive holds this tool call open for approvals. Full access requires both the session and plugin to allow it.' },
    commit: { type: 'string', description: 'Review only: a specific Git commit SHA instead of a base or custom focus.' },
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
  const rank = mode => taskModes.indexOf(mode)
  const minMode = (...modes) => taskModes[Math.min(...modes.map(rank))]
  const fileMode = mode => mode === 'interactive' ? 'workspace-write' : mode
  const hostModeOf = policy => ['workspace-write', 'danger-full-access'].includes(policy?.mode) ? policy.mode : 'read-only'

  function sessionMode(policy, session) {
    const mode = hostModeOf(policy)
    if (mode !== 'danger-full-access') return mode
    const approval = approvalPolicy(ctx.get('approval'), session)
    if (approval === 'ask') return 'interactive'
    if (approval !== 'never' || ctx.get('permissionPresets')?.current(session) === 'auto') return 'workspace-write'
    return mode
  }

  function limitMode(requested, hostMode, canAsk) {
    const approvalLimit = requested === 'interactive' && (hostMode !== 'interactive' || !canAsk)
      ? 'workspace-write' : 'danger-full-access'
    return minMode(requested, requested === 'interactive' ? config.access : fileMode(config.access), requested === 'interactive' ? hostMode : fileMode(hostMode), approvalLimit)
  }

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
      return { name: key, status: status.status, diagnostic: status.diagnostic, text: text.slice(offset, next), truncated: status.truncated,
        ...(status.status !== 'completed' && text && { note: 'This is the previous result, not the current turn.' }),
        ...(next < text.length && { next }) }
    }
    if (args.action === 'cancel') return visible(await tasks.cancel(owner, key))
    if (args.action === 'steer') {
      const active = await tasks.status(owner, key)
      const policy = ctx.get('sandboxPolicy')?.resolve({ session: agent.session })
      if (limitMode(active.mode, sessionMode(policy, agent.session), allowsApproval(ctx.get('approval'), agent.session)) !== active.mode) {
        throw new Error('Task access exceeds the current session policy. Cancel it and resume with reduced access.')
      }
      if (active.mode !== 'read-only' && policy?.mode === 'workspace-write') {
        await workspaceCwd(policy.workspaceRoot, active.cwd, [policy.workspaceRoot])
      }
      await tasks.steer(owner, key, taskPrompt(args))
      return { name: key, status: 'steered' }
    }
    const resume = args.action === 'resume'
    const isReview = args.action === 'review'
    if (!resume && !isReview && args.action !== 'start') throw new Error('Unknown Codex action.')
    if (resume && args.cwd !== undefined) {
      throw new Error('Resume cannot select a different working directory.')
    }
    const existing = resume ? await tasks.status(owner, key) : null
    const hostPolicy = ctx.get('sandboxPolicy')?.resolve({ session: agent.session })
    const hostMode = sessionMode(hostPolicy, agent.session)
    const canAsk = allowsApproval(ctx.get('approval'), agent.session)
    const selection = isReview ? 'read-only' : args.mode ??
      (config.defaultMode === 'inherit' ? 'inherit' : existing?.mode ?? 'read-only')
    // Slash commands have no open model turn for DSH approvals.
    const inherited = hostMode === 'interactive' && callId ? minMode(hostMode, config.access)
      : minMode(fileMode(hostMode), fileMode(config.access))
    const requested = selection === 'inherit' ? inherited : selection
    if (rank(requested) < 0) throw new Error('Unknown Codex task access mode.')
    const mode = limitMode(requested, hostMode, canAsk)
    if ((!resume || args.mode !== undefined) && mode !== requested) {
      if (rank(requested) > rank(config.access)) throw new Error('Requested task access exceeds the plugin profile limit.')
      if (requested === 'interactive' && !canAsk) throw new Error('Interactive approvals are unavailable in this DSH session.')
      throw new Error('Requested task access exceeds the DSH session policy.')
    }
    if (mode === 'interactive' && !callId) throw new Error('Interactive tasks require a model tool call held open for approvals.')
    const current = await ctx.workingDirectory.ensure(agent, signal)
    const cwd = await workspaceCwd(current, existing?.cwd ?? args.cwd, config.allowedRoots)
    if (mode !== 'read-only' && hostPolicy.mode === 'workspace-write') {
      await workspaceCwd(hostPolicy.workspaceRoot, cwd, [hostPolicy.workspaceRoot])
    }
    if (signal?.aborted) throw new Error('Codex task was not admitted: request cancelled.')
    if (isReview && [args.base, args.commit, args.prompt].filter(value => value !== undefined).length > 1) {
      throw new Error('Choose one review target: base branch, commit, or custom focus.')
    }
    if (isReview && args.commit !== undefined && !/^[0-9a-f]{4,64}$/i.test(args.commit)) throw new Error('Invalid review commit.')
    const review = isReview ? args.base ? { type: 'baseBranch', branch: args.base }
      : args.commit ? { type: 'commit', sha: args.commit }
      : args.prompt ? { type: 'custom', instructions: taskPrompt(args) } : { type: 'uncommittedChanges' } : undefined
    const prompt = isReview ? '' : taskPrompt(args)
    let work
    const jobId = ctx.jobs.start({
      kind: 'codex-native', owner: agent.session.id, label: `Codex · ${key}`,
      ...(callId && { toolCall: { callId, rootCallId } }),
      outputLimitBytes: 16384,
      run(job) {
        const abort = new AbortController()
        const jobSignal = mode === 'interactive' && signal ? AbortSignal.any([abort.signal, signal]) : abort.signal
        work = tasks.run({ owner, name: key, cwd, prompt, mode, review, resume, allowModeChange: resume && (selection === 'inherit' || args.mode !== undefined), signal: jobSignal,
          onProgress(event) {
            const label = typeof event === 'string' ? event : event?.summary ?? event?.status ?? event?.type
            if (typeof label === 'string') {
              job.updateProgress(clipLine(label))
              job.append(clipLine(label) + '\n', { channel: 'log' })
            }
          },
          onApproval: mode === 'interactive' ? approvalDecision(ctx, agent, callId) : undefined,
        })
        return { cancel: () => abort.abort(), done: work.then((outcome) => {
          const summary = outcome.status === 'completed' ? outcome.text : outcome.diagnostic
          job.append(`${outcome.status}: ${clipLine(summary || '')}\n`, { channel: 'log' })
          return {
            status: outcome.status === 'completed' ? 'completed' : outcome.status === 'interrupted' || abort.signal.aborted ? 'killed' : 'failed',
            result: `Codex ${key}: ${outcome.status}. ${bounded(summary || '', 1000)}\nDetails: /codex-native result ${key}`,
          }
        }, (error) => ({ status: abort.signal.aborted ? 'killed' : 'failed', detail: clipLine(error?.message ?? 'Codex task failed.') })) }
      },
    })
    if (mode === 'interactive') {
      const [settled] = await Promise.all([
        work,
        ctx.jobs.wait(jobId, config.timeoutMinutes * 60_000 + 5000, agent.session.id).catch(() => {}),
      ])
      return { name: key, jobId, mode, status: settled.status, text: bounded(settled.diagnostic || settled.text || '', 1600) }
    }
    if (!callId) {
      // An explicit human command needs no completion turn from the DSH model.
      void ctx.jobs.wait(jobId, config.timeoutMinutes * 60_000 + 5000, agent.session.id).catch(() => {})
    }
    return { name: key, jobId, status: 'submitted', mode }
  }

  ctx.effect(function* () {
    yield () => tasks.close()
    yield ctx.tools.register({
      name: 'codex_native',
      description: 'Delegate coding work and native code reviews (action=review) to locally authenticated Codex and control its named native threads. Background jobs report progress and completion; do not poll.',
      parameters: runSchema,
      output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
      timeoutMs: config.timeoutMinutes * 60_000 + 10_000,
      isConcurrencySafe: (args) => !['start', 'resume'].includes(args?.action) || ['read-only', 'workspace-write', 'danger-full-access'].includes(args?.mode),
      execute: async (args, exec) => JSON.stringify(await operate(exec.agent, args, exec.signal, exec.callId, exec.rootCallId) ?? null),
    })
    yield ctx.commands.register({
      name: 'codex-native', description: 'Inspect or control native Codex threads without a model call',
      input: { hint: 'review NAME [--base BRANCH | --commit SHA | FOCUS] | start NAME TEXT | resume NAME [--mode MODE] TEXT | list | status NAME | result NAME [OFFSET] | steer NAME TEXT | cancel NAME' },
      async handler({ agent, rawInput, signal }) {
        const [, action = 'list', key, rest] = /^\s*(?:(\S+)(?:\s+(\S+)(?:\s+([\s\S]+))?)?)?\s*$/.exec(rawInput) ?? []
        if (!['start', 'resume', 'review', 'list', 'status', 'result', 'steer', 'cancel'].includes(action)) {
          return { kind: 'error', text: 'Use start, resume, review, list, status, result, steer or cancel.' }
        }
        try {
          if (action === 'review') {
            const target = { action, name: key }
            if (rest?.startsWith('--')) {
              const match = /^--(base|commit)\s+(\S+)\s*$/.exec(rest)
              if (!match) throw new Error('Use --base BRANCH or --commit SHA.')
              target[match[1]] = match[2]
            } else if (rest) target.prompt = rest
            return { kind: 'success', text: viewText(await operate(agent, target, signal)) }
          }
          const option = ['start', 'resume'].includes(action) && /^--mode\s+(\S+)\s+([\s\S]+)$/.exec(rest ?? '')
          return { kind: 'success', text: viewText(await operate(agent, { action, name: key,
            prompt: option ? option[2] : rest, mode: option ? option[1] : undefined,
            offset: action === 'result' && rest ? Number(rest) : undefined }, signal)) }
        } catch (error) { return { kind: 'error', text: clipLine(error?.message ?? 'Codex command failed.') } }
      },
    })
    if (config.preferCodex && ctx.get('systemPrompt')) yield ctx.get('systemPrompt').section({
      name: 'codex-native:delegation', order: 2850, interpolate: false,
      text: 'When delegating to Codex, prefer codex_native over subagent_codex or a shell invocation. For Codex code reviews use codex_native action=review, not start: omit target for uncommitted changes, or choose exactly one of base, commit, or prompt for custom focus. Use start for implementation and diagnosis. Respect explicit user choices. Do not duplicate an active task or retry through another backend after a quota or permission failure. Specify goal, relevant evidence, boundaries, and acceptance; let Codex choose the approach. For follow-ups reuse the thread even when switching from diagnosis to edits; omit mode to follow session permissions and approvals unless a narrower mode is requested. Send only changes to the same named thread. Use separate threads for independent tasks.',
    })
  }, 'codex-native lifecycle')
}
