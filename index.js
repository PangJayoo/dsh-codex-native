import Schema from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { CodexTasks } from './tasks.js'
import { taskModes } from './state.js'
import { bounded, nativeEnv, taskPrompt, workspaceCwd } from './policy.js'
import { actions, hint, parseCommand } from './command.js'
import manifest from './package.json' with { type: 'json' }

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

const taskName = /^[a-z0-9][a-z0-9-]{0,47}$/
const clipLine = (text) => bounded(text, 300).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
const textBlock = (text) => [{ type: 'text', text }]
const viewText = (value) => JSON.stringify(value, null, 2)

function visible(row) {
  if (!row) return null
  const { name, status, mode, model, updatedAt, error, diagnostic, truncated, threadId } = row
  return { name, status, mode, model, updatedAt, ...(error && { error }), diagnostic, truncated, resumable: Boolean(threadId) }
}

function approvalPolicy(approval, session) {
  if (typeof approval?.effectivePolicy === 'function') return approval.effectivePolicy(session)
  return approval && (approval.overrideOf?.(session) ?? approval.config?.policy ?? 'ask')
}

// Only the standing session policy can authorize a background turn. A temporary
// escalation of an enclosing run_code invocation ends when that invocation returns.
function sessionMode(ctx, agent, policy) {
  const plan = ctx.get('planMode')?.get?.(agent)
  if (plan?.active || plan?.pending) return 'read-only'
  if (policy?.mode !== 'danger-full-access') return policy?.mode === 'workspace-write' ? 'workspace-write' : 'read-only'
  const approval = ctx.get('approval')
  const choice = approvalPolicy(approval, agent.session)
  if (choice === 'ask' && typeof approval?.request === 'function') return 'interactive'
  // Delegated Auto agents also use never. Their denied operations must stay denied.
  if (choice === 'never' && ctx.get('permissionPresets')?.current(agent.session) !== 'auto') return 'danger-full-access'
  return 'workspace-write'
}

const rank = mode => taskModes.indexOf(mode)
const minMode = (a, b) => taskModes[Math.min(rank(a), rank(b))]
const fileMode = mode => mode === 'interactive' ? 'workspace-write' : mode

function selectMode(config, args, previous, hostMode, callId) {
  if (args.action === 'review') return 'read-only'
  const steer = args.action === 'steer'
  const selection = steer ? previous : args.mode ??
    (config.defaultMode === 'inherit' ? 'inherit' : previous ?? 'read-only')
  // Only an open model tool call can carry approvals. Steer retains the original call.
  const interactive = hostMode === 'interactive' && (steer || Boolean(callId))
  const ceiling = interactive ? minMode(hostMode, config.access) : minMode(fileMode(hostMode), fileMode(config.access))
  if (selection === 'inherit') return ceiling
  if (rank(selection) < 0) throw new Error('Unknown Codex task access mode.')
  const mode = selection === 'interactive' && interactive ? ceiling : minMode(fileMode(selection), fileMode(ceiling))
  if (mode === selection || (args.action === 'resume' && args.mode === undefined)) return mode
  if (steer) throw new Error('Task access exceeds the current session policy. Cancel it and resume with reduced access.')
  if (rank(selection) > rank(config.access)) throw new Error('Requested task access exceeds the plugin profile limit.')
  if (selection === 'interactive' && !interactive) throw new Error('Interactive approvals are unavailable without a DSH model tool call and an approval service.')
  throw new Error('Requested task access exceeds the DSH session policy.')
}

function requireLocal(ctx, session, host) {
  const hosts = ctx.get('execHostPolicy')
  const allowed = hosts?.allowedHosts?.(session)
  if (host || ctx.workingDirectory.host?.(session) || hosts?.currentHost?.(session)?.kind === 'exec-host' ||
      (allowed !== undefined && !allowed.some(entry => entry.kind === 'local'))) {
    throw new Error('Codex runs on the local machine. Select an allowed local workspace first.')
  }
}

function approvalDecision(ctx, agent, callId) {
  const canAsk = () => {
    requireLocal(ctx, agent.session)
    const policy = ctx.get('sandboxPolicy')?.resolve({ session: agent.session })
    return sessionMode(ctx, agent, policy) === 'interactive'
  }
  return async (method, params, signal) => {
    if (signal?.aborted || !canAsk()) return { decision: 'decline' }
    const approval = ctx.get('approval')
    const network = params?.networkApprovalContext
    const command = params?.command
    const paths = params?.paths
    const isCommand = method === 'item/commandExecution/requestApproval'
    const isFile = method === 'item/fileChange/requestApproval'
    if (!isCommand && !isFile) throw new Error('Unsupported interactive request.')
    if (command != null && typeof command !== 'string' &&
        !(Array.isArray(command) && command.length && command.every(part => typeof part === 'string'))) {
      return { decision: 'decline' }
    }
    // Approval must describe the requested effect, not just its model-authored reason.
    const effect = network ? `Network: ${network.protocol} ${network.host}${command ? `\nCommand: ${JSON.stringify(command)}` : ''}` : isCommand && command
      ? `Command: ${Array.isArray(command) ? JSON.stringify(command) : command}\nDirectory: ${params.cwd ?? '(unspecified)'}`
      : isFile && Array.isArray(paths) && paths.length ? `Files: ${JSON.stringify(paths)}` : ''
    if (!effect || effect.length > 2000 || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(effect)) return { decision: 'decline' }
    if (Array.isArray(params?.availableDecisions) && !params.availableDecisions.includes('accept')) return { decision: 'decline' }
    try {
      const outcome = await approval.request({ agent, callId, signal, toolName: 'codex_native',
        reason: `${effect}${params?.reason ? `\nCodex explanation: ${clipLine(params.reason)}` : ''}` })
      return { decision: outcome === 'allowed-once' && !signal?.aborted && canAsk() ? 'accept' : 'decline' }
    } catch { return { decision: 'decline' } }
  }
}

const runSchema = {
  type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: actions, description: 'Start a named thread, resume, steer, cancel, inspect status, list, read a result, review, or check the local setup without a model turn (doctor).' },
    name: { type: 'string', description: 'Stable lowercase task name in this conversation; required except for list and doctor.' },
    prompt: { type: 'string', description: 'Start: objective, scope and constraints. Resume/steer: only new instructions. Review: optional custom focus.' },
    context: { type: 'string', description: 'Start only: relevant files, evidence or context not available in the repository.' },
    acceptance: { type: 'string', description: 'Start only: test or acceptance criteria. Leave implementation choices to Codex unless required.' },
    cwd: { type: 'string', description: 'Start/review/doctor: one local project directory. Use an absolute path to select another authorized directory of this DSH workspace.' },
    description: { type: 'string', description: 'Optional short, non-sensitive title for the DSH background job, in the user’s language.' },
    mode: { type: 'string', enum: [...taskModes, 'inherit'], description: 'Start or resume. Omit by default to inherit session permissions and approvals. Explicit read-only or workspace-write narrows access. Interactive holds this tool call open for approvals. Full access requires both the session and plugin to allow it.' },
    commit: { type: 'string', description: 'Review only: a specific Git commit SHA instead of a base or custom focus.' },
    base: { type: 'string', description: 'Review only: compare with this base branch instead of uncommitted changes.' },
    // DSH's SDK generator reduces the whole input to unknown for unsupported keywords such as minimum.
    offset: { type: 'integer', description: 'List/result only: non-negative next offset returned by the previous page.' },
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
  async function operate(agent, args, signal, callId, rootCallId = callId, host) {
    if (!agent?.session?.id) throw new Error('Codex delegation requires a DSH conversation.')
    if (!actions.includes(args?.action)) throw new Error('Unknown Codex action.')
    const owner = String(agent.session.id)
    const offset = args.offset ?? 0
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid page offset.')
    if (args.action === 'list') {
      const { rows, total } = await tasks.listPage(owner, offset)
      const next = offset + rows.length
      return { tasks: rows.map(visible), total, ...(rows.length && next < total && { next }) }
    }
    const key = args.name
    if (args.action !== 'doctor' && (typeof key !== 'string' || !taskName.test(key))) {
      throw new Error('Provide a valid lowercase task name, for example implementation.')
    }
    if (args.action === 'status') {
      const row = await tasks.status(owner, key)
      return { ...visible(row), cwd: row.cwd }
    }
    if (args.action === 'result') {
      const status = await tasks.status(owner, key)
      const text = status.text ?? ''
      let next = Math.min(offset + 3000, text.length)
      if (next < text.length && /[\ud800-\udbff]/.test(text[next - 1])) next--
      return { name: key, status: status.status, ...(status.error && { error: status.error }), diagnostic: status.diagnostic, text: text.slice(offset, next), truncated: status.truncated,
        ...(status.status !== 'completed' && text && { note: 'This is the previous result, not the current turn.' }),
        ...(next < text.length && { next }) }
    }
    if (args.action === 'cancel') return visible(await tasks.cancel(owner, key))
    const resume = args.action === 'resume'
    const steer = args.action === 'steer'
    const isReview = args.action === 'review'
    if ((resume || steer) && args.cwd !== undefined) {
      throw new Error('An existing thread cannot select a different working directory.')
    }
    requireLocal(ctx, agent.session, host)
    const existing = resume || steer ? await tasks.status(owner, key) : null
    // ensure() may restore the original project. Read policy only after that move.
    const current = await ctx.workingDirectory.ensure(agent, signal)
    const hostPolicy = ctx.get('sandboxPolicy')?.resolve({ session: agent.session })
    const mode = selectMode(config, args, existing?.mode, sessionMode(ctx, agent, hostPolicy), callId)
    const cwd = await workspaceCwd(current, existing?.cwd ?? args.cwd, config.allowedRoots, { policy: hostPolicy, mode })
    requireLocal(ctx, agent.session, host)
    if (signal?.aborted) throw new Error('Codex task was not admitted: request cancelled.')
    if (args.action === 'doctor') {
      return { pluginVersion: manifest.version, cwd, mode, ...await tasks.diagnose(cwd, signal) }
    }
    if (steer) {
      await tasks.steer(owner, key, taskPrompt(args), existing.version)
      return { name: key, status: 'steered' }
    }
    if (isReview && [args.base, args.commit, args.prompt].filter(value => value !== undefined).length > 1) {
      throw new Error('Choose one review target: base branch, commit, or custom focus.')
    }
    if (isReview && args.commit !== undefined && !/^[0-9a-f]{4,64}$/i.test(args.commit)) throw new Error('Invalid review commit.')
    const review = isReview ? args.base !== undefined ? { type: 'baseBranch', branch: args.base }
      : args.commit !== undefined ? { type: 'commit', sha: args.commit }
      : args.prompt !== undefined ? { type: 'custom', instructions: taskPrompt(args) } : { type: 'uncommittedChanges' } : undefined
    const prompt = isReview ? '' : taskPrompt(args)
    const title = clipLine(args.description).trim().slice(0, 100)
    let work
    const jobId = ctx.jobs.start({
      kind: 'codex-native', owner: agent.session.id, label: `Codex · ${key}`,
      description: `Codex · ${key} · ${title || args.action}`,
      ...(callId && { toolCall: { callId, rootCallId } }),
      outputLimitBytes: 16384,
      run(job) {
        const abort = new AbortController()
        const jobSignal = mode === 'interactive' && signal ? AbortSignal.any([abort.signal, signal]) : abort.signal
        work = tasks.submit({ owner, name: key, cwd, prompt, mode, review, resume, allowModeChange: resume && (config.defaultMode === 'inherit' || args.mode !== undefined), signal: jobSignal,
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
            ...(outcome.diagnostic && { detail: clipLine(outcome.diagnostic) }),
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

  // DSH 0.3+ scopes guidance to the tool, including PTC bindings and per-agent restrictions.
  const scopedGuidance = typeof ctx.tools.setRoot === 'function'
  const guidance = {
    section: 'codex-native:delegation', order: 'TOOL_SUBAGENT',
    retirement: 'Native Codex delegation is no longer available.',
    text: 'When delegating to Codex, prefer codex_native over subagent_codex or a shell invocation. For Codex code reviews use codex_native action=review, not start: omit target for uncommitted changes, or choose exactly one of base, commit, or prompt for custom focus. Use start for implementation and diagnosis. Respect explicit user choices. Do not duplicate an active task or retry through another backend after a quota or permission failure. Specify goal, relevant evidence, boundaries, and acceptance; let Codex choose the approach. For follow-ups reuse the thread even when switching from diagnosis to edits; omit mode to follow session permissions and approvals unless a narrower mode is requested. Send only changes to the same named thread. Use separate threads for independent tasks.',
  }
  ctx.effect(function* () {
    yield () => tasks.close()
    yield ctx.tools.register({
      name: 'codex_native',
      ...(config.preferCodex && scopedGuidance && { guidance }),
      presentCall(args) {
        if (!actions.includes(args?.action)) return
        const key = typeof args.name === 'string' && taskName.test(args.name) ? ' · ' + args.name : ''
        return { card: 'generic', title: `Codex · ${args.action}${key}`,
          kind: ['list', 'result', 'status'].includes(args.action) ? 'read' : 'execute' }
      },
      description: 'Delegate coding work and native code reviews (action=review) to locally authenticated Codex and control its named native threads. Background jobs report progress and completion; do not poll.',
      parameters: runSchema,
      output: { schema: { type: 'string' }, render: (_args, value) => textBlock(value) },
      timeoutMs: config.timeoutMinutes * 60_000 + 10_000,
      isConcurrencySafe: (args) => !['start', 'resume'].includes(args?.action) || ['read-only', 'workspace-write', 'danger-full-access'].includes(args?.mode),
      execute: async (args, exec) => JSON.stringify(await operate(exec.agent, args, exec.signal, exec.callId, exec.rootCallId, exec.host) ?? null),
    })
    yield ctx.commands.register({
      name: 'codex-native', definitionId: '@pangjayoo/dsh-codex-native',
      description: 'Inspect or control native Codex threads without a model call',
      input: { hint },
      async handler({ agent, rawInput, signal }) {
        try {
          const result = await operate(agent, parseCommand(rawInput), signal)
          return { kind: 'success', text: viewText(result) }
        } catch (error) { return { kind: 'error', text: clipLine(error?.message ?? 'Codex command failed.') } }
      },
    })
    if (config.preferCodex && !scopedGuidance && ctx.get('systemPrompt')) yield ctx.get('systemPrompt').section({
      name: guidance.section, order: 2850, interpolate: false, text: guidance.text,
    })
  }, 'codex-native lifecycle')
}
