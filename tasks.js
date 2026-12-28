import { addAbortListener } from 'node:events';
import { lstat, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { CodexServer } from './app-server.js';
import { diagnosticFor, TaskError, TaskState, taskModes } from './state.js';

const DEFAULT_TIMEOUT = 10 * 60_000;
const INTERRUPT_TIMEOUT = 1_500;
const MAX_TEXT = 32_768;
const MAX_INPUT = 128 * 1024;
const commandApproval = 'item/commandExecution/requestApproval';
const fileApproval = 'item/fileChange/requestApproval';

function check(condition, code, message) {
  if (!condition) throw new TaskError(code, message);
}

function checkKey(value) {
  check(typeof value === 'string' && value.trim() && value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/u.test(value), 'INPUT', 'Invalid task owner or name');
}

function input(text) {
  check(typeof text === 'string' && text.trim() && Buffer.byteLength(text) <= MAX_INPUT,
    'INPUT', 'Task input is empty or too large');
  return [{ type: 'text', text }];
}

function reviewTarget(value) {
  const { type, branch, sha, title, instructions } = value ?? {};
  switch (type) {
    case 'uncommittedChanges': return { type };
    case 'baseBranch':
      check(typeof branch === 'string' && branch.length <= 1024 && /^(?!-)[^\s\u0000]+$/u.test(branch),
        'INPUT', 'Invalid review branch');
      return { type, branch };
    case 'commit':
      check(typeof sha === 'string' && /^[0-9a-f]{4,64}$/iu.test(sha) &&
        (title == null || (typeof title === 'string' && title.length <= 1024)),
      'INPUT', 'Invalid review commit');
      return { type, sha, ...(title == null ? {} : { title }) };
    case 'custom':
      input(instructions);
      return { type, instructions };
    default: throw new TaskError('INPUT', 'Invalid review target');
  }
}

function observe(callback, value) {
  try {
    Promise.resolve(callback?.({ ...value })).catch(() => {});
  } catch {
    // Observer failures stay with the host.
  }
}

async function untilAbort(promise, signal) {
  let listener;
  const aborted = new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

function nativeUrl(value, origins, path) {
  if (value == null) return true;
  try {
    const url = new URL(value);
    return origins.includes(url.origin) && ['', path].includes(url.pathname.replace(/\/+$/, '')) &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

function failureCode(error) {
  const info = error?.codexErrorInfo;
  const kind = typeof info === 'string' ? info : Object.keys(info ?? {})[0];
  const message = typeof error?.message === 'string' ? error.message.slice(0, 1024) : '';
  if (kind === 'usageLimitExceeded' || /usage[_ ]limit|quota exceeded/i.test(message)) return 'QUOTA';
  if (kind === 'rateLimitExceeded' || /rate[_ ]limit|too many requests/i.test(message)) return 'RATE_LIMIT';
  if (kind === 'contextWindowExceeded' || /context[_ ]window/i.test(message)) return 'CONTEXT_LIMIT';
  if (kind === 'unauthorized') return 'AUTH';
  if (/^(responseStream|httpConnection|responseTooMany)/.test(kind) || /stream disconnected/i.test(message)) return 'STREAM';
  return 'TURN_FAILED';
}

function serverFailure(error) {
  if (error?.rpcCode === -32601) return 'UNSUPPORTED';
  return ['SPAWN', 'VERSION', 'PLATFORM'].includes(error?.code) ? error.code : 'SERVER';
}

// Older servers omit phase. Explicit progress and partial answers may still be
// superseded by tooling or a later final answer.
function finalMessage(item) {
  return item?.type === 'agentMessage' && (item.phase == null || item.phase === 'final_answer');
}

function workspaceSandbox(cwd) {
  return {
    type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false,
    excludeSlashTmp: true, excludeTmpdirEnvVar: true,
  };
}

function verifyThread(result, task, approvalPolicy) {
  const { thread, sandbox, model, modelProvider, cwd } = result ?? {};
  check(modelProvider === 'openai' && thread?.modelProvider === 'openai',
    'PROVIDER', 'The task requires the OpenAI provider');
  check(cwd === task.cwd && thread.cwd === task.cwd, 'CWD', 'App-server workspace did not match task');
  check(typeof thread.id === 'string' && thread.id.length > 0 && thread.id.length <= 256 &&
    (!task.row.threadId || thread.id === task.row.threadId), 'THREAD', 'App-server thread did not match task');
  check(!task.resume || thread.status?.type === 'idle', 'THREAD', 'Saved thread is not idle');
  const sandboxMatches = task.mode === 'danger-full-access' ? sandbox?.type === 'dangerFullAccess'
    : (sandbox?.networkAccess ?? false) === false && (task.mode === 'read-only' ? sandbox?.type === 'readOnly'
      : sandbox?.type === 'workspaceWrite' && sandbox.excludeSlashTmp === true &&
        sandbox.excludeTmpdirEnvVar === true && Array.isArray(sandbox.writableRoots) &&
        sandbox.writableRoots.every(root => root === task.cwd));
  check(result.approvalPolicy === approvalPolicy && result.approvalsReviewer === 'user' && sandboxMatches,
    'SANDBOX', 'App-server permission policy did not match task');
  check(typeof model === 'string' && /^[\w.-]{1,128}$/u.test(model),
    'MODEL', 'App-server did not return a valid model');
  return { threadId: thread.id, model };
}

function inside(cwd, path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  const child = relative(cwd, path);
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

async function hasInsideAncestor(cwd, path) {
  for (let current = path; inside(cwd, current); current = dirname(current)) {
    try { return inside(cwd, await realpath(current)); }
    catch (error) {
      if (error.code !== 'ENOENT' || current === cwd) return false;
      try { if ((await lstat(current)).isSymbolicLink()) return false; }
      catch (checkError) { if (checkError.code !== 'ENOENT') return false; }
    }
  }
  return false;
}

export class CodexTasks {
  #state;
  #active = new Map();
  #closing;
  #maxConcurrent;
  #timeoutMs;
  #serverFactory;
  #serverOptions;
  #onUpdate;

  constructor({ stateDir, bin = 'codex', maxConcurrent = 2, timeoutMs = DEFAULT_TIMEOUT, env = {},
    serverFactory = options => new CodexServer(options), onUpdate } = {}) {
    check(typeof stateDir === 'string' && stateDir.length > 0, 'INPUT', 'Task state directory is required');
    check(Number.isSafeInteger(maxConcurrent) && maxConcurrent > 0 && Number.isInteger(timeoutMs) &&
      timeoutMs > 0 && timeoutMs <= 2_147_483_647, 'INPUT', 'Invalid task limits');
    this.#state = new TaskState(stateDir);
    this.#maxConcurrent = maxConcurrent;
    this.#timeoutMs = timeoutMs;
    this.#serverFactory = serverFactory;
    this.#serverOptions = { bin, env: { ...env } };
    delete this.#serverOptions.env.OPENAI_BASE_URL;
    this.#onUpdate = onUpdate;
  }

  async run(options) {
    return this.submit(options);
  }

  // JobSpec.run is synchronous. Claim before it returns so DSH never publishes
  // a job or reports submission for a duplicate, invalid or over-capacity task.
  submit({ owner, name, cwd, prompt, mode = 'read-only', review, resume = false,
    allowModeChange = false, onProgress, onApproval, signal } = {}) {
    check(!this.#closing, 'CLOSED', 'Task runner is closed');
    checkKey(owner);
    checkKey(name);
    check(typeof cwd === 'string' && isAbsolute(cwd), 'CWD', 'A verified absolute workspace is required');
    check(taskModes.includes(mode), 'MODE', 'Unsupported task mode');
    check(typeof resume === 'boolean' && (signal === undefined || signal instanceof AbortSignal),
      'INPUT', 'Invalid resume flag or signal');
    check(!signal?.aborted, 'CANCELLED', 'Task cancelled');
    const key = JSON.stringify([owner, name]);
    check(!this.#active.has(key), 'BUSY', 'Task is already running');
    check(this.#active.size < this.#maxConcurrent, 'CAPACITY', 'Task capacity reached');
    const target = review === undefined ? undefined : reviewTarget(review);
    const task = {
      cwd, mode: target ? 'read-only' : mode, resume, target, onProgress, onApproval,
      userInput: target ? undefined : input(prompt), control: new AbortController(),
      approvals: new AbortController(), text: '', truncated: false,
    };
    task.row = this.#state.claim({ owner, name, cwd, mode: task.mode, resume, allowModeChange, maxConcurrent: this.#maxConcurrent });
    task.priorResult = { text: task.row.text, truncated: task.row.truncated };
    return this.#track(key, task, signal, this.#timeoutMs, () => this.#execute(task));
  }

  // Check the same executable, login and project-specific route as a real task.
  // A probe has no SQLite row and never opens a thread or requests a turn.
  async diagnose(cwd, signal) {
    check(!this.#closing, 'CLOSED', 'Task runner is closed');
    check(this.#active.size < this.#maxConcurrent, 'CAPACITY', 'Task capacity reached');
    const task = { cwd, mode: 'read-only', control: new AbortController(), approvals: new AbortController() };
    return this.#track(Symbol('doctor'), task, signal, Math.min(this.#timeoutMs, 10000), async () => {
      try {
        await this.#connect(task);
        return { ready: true, cliVersion: task.server.version, account: 'chatgpt', provider: 'openai' };
      } catch (cause) {
        const failure = task.control.signal.reason ?? cause;
        const error = failure instanceof TaskError ? failure.code : serverFailure(failure);
        return { ready: false, cliVersion: task.server?.version, error, diagnostic: diagnosticFor(error) };
      } finally {
        task.finalizing = true;
        task.approvals.abort();
        await task.server?.close();
      }
    });
  }

  #track(key, task, externalSignal, timeoutMs, execute) {
    const cancel = () => this.#stop(task, 'CANCELLED', 'Task cancelled');
    const external = externalSignal && addAbortListener(externalSignal, cancel);
    if (externalSignal?.aborted) cancel();
    const timer = setTimeout(() => this.#stop(task, 'TIMEOUT', 'Task timed out'), timeoutMs);

    this.#active.set(key, task);
    task.done = Promise.resolve().then(execute).finally(() => {
      clearTimeout(timer);
      external?.[Symbol.dispose]();
      this.#active.delete(key);
    });
    return task.done;
  }

  async #connect(task) {
    const { cwd } = task;
    const { signal } = task.control;
    signal.throwIfAborted();
    let verified;
    try {
      verified = await realpath(cwd) === cwd && (await stat(cwd)).isDirectory();
    } catch {
      verified = false;
    }
    signal.throwIfAborted();
    check(verified, 'CWD', 'A verified canonical workspace is required');
    task.server = this.#serverFactory({
      ...this.#serverOptions, cwd,
      onEvent: (method, params) => this.#event(task, method, params),
      onRequest: (method, params, signal) => this.#approval(task, method, params, signal),
      onClose: error => {
        const code = serverFailure(error);
        this.#stop(task, !task.initialized && code === 'SERVER' ? 'STARTUP' : code, 'App-server closed during the task');
      },
    });
    await untilAbort(task.server.start(), signal);
    task.initialized = true;
    const account = await this.#request(task, 'account/read', { refreshToken: false });
    check(account?.requiresOpenaiAuth === true && account?.account?.type === 'chatgpt',
      'ACCOUNT', 'The task requires verified ChatGPT authentication');
    task.accountVerified = true;

    const { config } = await this.#request(task, 'config/read', { includeLayers: false, cwd });
    check(config && typeof config === 'object' && [null, undefined, 'openai'].includes(config.model_provider) &&
      !Object.hasOwn(config.model_providers ?? {}, 'openai') &&
      nativeUrl(config.chatgpt_base_url, ['https://chatgpt.com', 'https://chat.openai.com'], '/backend-api') &&
      nativeUrl(config.openai_base_url, ['https://api.openai.com'], '/v1'),
    'PROVIDER', 'The task requires the native OpenAI route');
  }

  async #execute(task) {
    const { cwd, mode, resume, target, control } = task;
    const { signal } = control;
    try {
      this.#update(task.row);
      this.#progress(task, resume ? 'Restoring the saved Codex thread' : 'Starting Codex');
      await this.#connect(task);
      const approvalPolicy = mode === 'interactive' ? 'on-request' : 'never';
      const sandbox = mode === 'interactive' ? 'workspace-write' : mode;
      const settings = {
        cwd, sandbox,
        approvalPolicy, approvalsReviewer: 'user',
        ...(sandbox === 'workspace-write' && { config: { sandbox_workspace_write: {
          writable_roots: [], network_access: false, exclude_slash_tmp: true, exclude_tmpdir_env_var: true,
        } } }),
      };
      const opened = resume
        ? await this.#request(task, 'thread/resume', { ...settings, threadId: task.row.threadId, excludeTurns: true })
        : await this.#request(task, 'thread/start', { ...settings, ephemeral: false });
      task.row = this.#state.save({ ...task.row, ...verifyThread(opened, task, approvalPolicy), account: 'chatgpt' });
      this.#update(task.row);

      const completed = new Promise(resolve => { task.finishTurn = resolve; });
      const started = target
        ? await this.#request(task, 'review/start', { threadId: task.row.threadId, target, delivery: 'inline' })
        : await this.#request(task, 'turn/start', {
          threadId: task.row.threadId, input: task.userInput, cwd, approvalPolicy, approvalsReviewer: 'user',
          sandboxPolicy: sandbox === 'danger-full-access' ? { type: 'dangerFullAccess' }
            : sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false } : workspaceSandbox(cwd),
        });
      if (target) check(started?.reviewThreadId === task.row.threadId, 'THREAD', 'Review thread did not match task');
      const turn = started?.turn;
      const turnId = turn?.id;
      check(this.#bindTurn(task, turnId), 'TURN', 'App-server turn did not match task');
      task.row = this.#state.save({ ...task.row, turnId });
      this.#update(task.row);
      if (!task.completed) this.#progress(task, target ? 'Codex is reviewing' : 'Codex turn started');
      if (task.earlyItem?.turnId === turnId && !task.hasOutput) this.#item(task, task.earlyItem.item);
      if (task.earlyFailure?.turnId === turnId && !task.failure) task.failure = task.earlyFailure.code;
      if (turn.status !== 'inProgress') this.#completeTurn(task, turn);
      else if (task.earlyTurn?.id === turnId) this.#completeTurn(task, task.earlyTurn);
      const status = await untilAbort(completed, signal);
      return await this.#finalize(task, status, status === 'failed' ? task.failure : null);
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error;
      const code = failure instanceof TaskError ? failure.code : serverFailure(failure);
      const status = code === 'CANCELLED' ? 'interrupted' : code === 'TIMEOUT' ? 'timed_out' : 'failed';
      if (task.finalizing) throw failure;
      return await this.#finalize(task, status, code);
    }
  }

  #request(task, method, params) {
    const { signal } = task.control;
    signal.throwIfAborted();
    return untilAbort(task.server.request(method, params, { signal, timeoutMs: this.#timeoutMs }), signal);
  }

  #bindTurn(task, id) {
    if (typeof id !== 'string' || !id || id.length > 256 || (task.turnId && task.turnId !== id)) return false;
    task.turnId = id;
    return true;
  }

  #event(task, method, params) {
    if (task.control.signal.aborted || task.finalizing) return;
    if (method === 'account/updated' && task.accountVerified &&
        params?.authMode !== 'chatgpt' && params?.authMode !== 'chatgptAuthTokens') {
      this.#stop(task, 'ACCOUNT', 'ChatGPT authentication changed during the task');
      return;
    }
    if (!task.finishTurn || task.completed || params?.threadId !== task.row.threadId) return;
    if (method === 'error' && !params.willRetry) {
      if (task.turnId && params.turnId === task.turnId) task.failure = failureCode(params.error);
      else if (!task.turnId && typeof params.turnId === 'string' && params.turnId.length <= 256) {
        task.earlyFailure = { turnId: params.turnId, code: failureCode(params.error) };
      }
    }
    if (method === 'turn/started') {
      // Inline review may announce the internal reviewer under a different turn ID.
      if (!task.target && !this.#bindTurn(task, params.turn?.id)) this.#stop(task, 'TURN', 'App-server turn did not match task');
      return;
    }
    // Several frames can arrive in the same stdout chunk as the start reply.
    // Bind only terminal data belonging to the eventual acknowledged turn.
    if (!task.turnId && method === 'item/completed' && typeof params.turnId === 'string' && params.turnId.length <= 256) {
      const [item] = this.#terminalItems({ items: [params.item] }, task.target);
      if (item) task.earlyItem = { turnId: params.turnId, item };
      return;
    }
    if (method === 'turn/completed') {
      const turn = params.turn;
      if (task.turnId && turn?.id === task.turnId) this.#completeTurn(task, turn);
      else if (!task.turnId && typeof turn?.id === 'string' && turn.id.length <= 256) {
        // Hold only the ID and terminal data while the start RPC is still pending.
        task.earlyTurn = { id: turn.id, status: turn.status, error: turn.error, items: this.#terminalItems(turn, task.target) };
      }
      return;
    }
    if (!task.turnId || params.turnId !== task.turnId) return;
    const kind = params.item?.type;
    if (method === 'turn/plan/updated' && Array.isArray(params.plan)) {
      const done = params.plan.filter(step => step?.status === 'completed').length;
      this.#progress(task, `Plan: ${done}/${params.plan.length} steps complete`);
    } else if (method === 'turn/diff/updated') {
      this.#progress(task, 'Codex updated the working diff');
    } else if (method === 'item/started') {
      if (kind === 'commandExecution') this.#progress(task, 'Codex is running a command');
      if (kind === 'fileChange') {
        const { id, changes } = params.item;
        task.fileChange = { id, paths: Array.isArray(changes) && changes.length <= 12
          ? changes.map(change => change?.path) : null };
        this.#progress(task, 'Codex is preparing file changes');
      }
      if (kind === 'mcpToolCall') this.#progress(task, 'Codex is using an MCP tool');
    } else if (method === 'item/completed') {
      if (kind === 'commandExecution') {
        const exit = params.item.exitCode;
        this.#progress(task, `Command: ${params.item.status ?? 'finished'}${Number.isInteger(exit) ? ` (exit ${exit})` : ''}`);
      }
      if (kind === 'fileChange') {
        if (task.fileChange?.id === params.item.id) task.fileChange = undefined;
        this.#progress(task, `Files: ${params.item.changes?.length ?? 0} (${params.item.status ?? 'finished'})`);
      }
      this.#item(task, params.item);
    } else if (!task.target && method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      this.#progress(task, 'Codex is responding');
    }
  }

  #terminalItems(turn, target) {
    if (!Array.isArray(turn.items)) return [];
    const item = turn.items.findLast(value => target ? value?.type === 'exitedReviewMode' : finalMessage(value));
    if (!item) return [];
    const payload = target ? 'review' : 'text';
    const value = item[payload];
    return [{ id: item.id, type: item.type, [payload]: typeof value === 'string' ? value.slice(0, MAX_TEXT + 1) : null }];
  }

  #item(task, item) {
    if (task.target && item?.type === 'exitedReviewMode') this.#output(task, item.id, item.review);
    if (!task.target && item?.type === 'agentMessage') {
      if (!finalMessage(item)) {
        if (typeof item.text === 'string') this.#progress(task, `Codex: ${item.text.slice(0, 280)}`);
      } else this.#output(task, item.id, item.text);
    }
  }

  #output(task, itemId, text) {
    if (typeof itemId !== 'string' || !itemId || itemId.length > 256 || typeof text !== 'string') return;
    task.hasOutput = true;
    task.truncated = text.length > MAX_TEXT;
    task.text = text.slice(0, MAX_TEXT).toWellFormed();
    this.#progress(task, task.target ? 'Codex review output received' : 'Codex is responding');
  }

  #progress(task, summary) {
    if (task.summary === summary) return;
    task.summary = summary;
    observe(task.onProgress, { summary });
  }

  #completeTurn(task, turn) {
    if (task.completed) return;
    const { status } = turn;
    if (status !== 'completed' && status !== 'interrupted' && status !== 'failed') {
      this.#stop(task, 'TURN', 'App-server returned an invalid terminal turn');
      return;
    }
    for (const item of this.#terminalItems(turn, task.target)) this.#item(task, item);
    if (status === 'failed') task.failure = turn.error ? failureCode(turn.error) : task.failure ?? 'TURN_FAILED';
    task.completed = true;
    task.approvals.abort();
    task.finishTurn(status);
  }

  async #approval(task, method, params, requestSignal) {
    if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
    if (method === 'item/tool/requestUserInput') return { answers: {} };
    if (method === 'mcpServer/elicitation/request') return { action: 'decline' };
    check(method === commandApproval || method === fileApproval, 'REQUEST', 'Unsupported app-server request');
    const decline = { decision: 'decline' };
    const signal = requestSignal ? AbortSignal.any([requestSignal, task.approvals.signal]) : task.approvals.signal;
    if (signal.aborted || task.mode !== 'interactive' || !task.turnId || !task.onApproval ||
        params?.threadId !== task.row.threadId || params.turnId !== task.turnId ||
        typeof params.itemId !== 'string' || !params.itemId) return decline;
    const network = params.networkApprovalContext;
    // Newer CLIs can use this RPC for terminal input and managed checkpoints.
    // DSH's command approval card can only describe a normal command.
    if (method === commandApproval && ((params.kind != null && params.kind !== 'command') ||
      params.additionalPermissions != null)) return decline;
    if (method === commandApproval && params.cwd != null && !inside(task.cwd, params.cwd)) return decline;
    if (network != null && (method !== commandApproval || typeof network.host !== 'string' ||
        !/^[a-z0-9.:[\]_-]{1,255}$/i.test(network.host) || typeof network.protocol !== 'string' ||
        !/^[a-z0-9_-]{1,32}$/i.test(network.protocol))) return decline;
    if (method === fileApproval && params.grantRoot != null) return decline;
    try {
      if (method === commandApproval && params.cwd != null && !inside(task.cwd, await realpath(params.cwd))) {
        return decline;
      }
      if (method === fileApproval) {
        const pending = task.fileChange;
        if (pending?.id !== params.itemId || !pending.paths?.length ||
          pending.paths.some(path => !inside(task.cwd, path))) return decline;
        for (const path of pending.paths) if (!await hasInsideAncestor(task.cwd, path)) return decline;
        params = { ...params, paths: pending.paths };
      }
      if (signal.aborted) return decline;
      this.#progress(task, 'Waiting for DSH approval');
      const answer = await untilAbort(Promise.resolve(task.onApproval(method, params, signal)), signal);
      const decision = answer?.decision ?? answer;
      if (!signal.aborted && (decision === 'accept' || decision === 'cancel')) return { decision };
    } catch {
      // Missing, cancelled, or failed host decisions are declines.
    }
    return decline;
  }

  #stop(task, code, message) {
    if (task.completed || task.finalizing || task.control.signal.aborted) return;
    task.control.abort(new TaskError(code, message));
    task.approvals.abort();
  }

  #update(row) {
    observe(this.#onUpdate, row);
  }

  async #finalize(task, status, error) {
    task.finalizing = true;
    task.approvals.abort();
    try {
      if (!task.completed && task.turnId) {
        const signal = AbortSignal.timeout(INTERRUPT_TIMEOUT);
        await untilAbort(task.server.request('turn/interrupt',
          { threadId: task.row.threadId, turnId: task.turnId }, { signal, timeoutMs: INTERRUPT_TIMEOUT }), signal)
          .catch(() => {});
      }
    } catch {
      // Close the app-server even if the interrupt could not be sent.
    } finally {
      try {
        await task.server?.close();
      } catch {
        if (!error) {
          status = 'failed';
          error = 'SERVER';
        }
      }
    }
    const keepPrior = status !== 'completed';
    const final = this.#state.save({
      ...task.row, status, error, turnId: task.turnId ?? task.row.turnId ?? null,
      text: keepPrior ? task.priorResult?.text ?? '' : task.text,
      truncated: keepPrior ? Boolean(task.priorResult?.truncated) : task.truncated,
    });
    this.#update(final);
    return final;
  }

  async status(owner, name) {
    checkKey(owner);
    checkKey(name);
    return this.#state.status(owner, name);
  }

  async list(owner) {
    checkKey(owner);
    return this.#state.list(owner);
  }

  async listPage(owner, offset) {
    checkKey(owner);
    check(Number.isSafeInteger(offset) && offset >= 0, 'INPUT', 'Invalid list offset');
    return this.#state.listPage(owner, offset, 20);
  }

  async steer(owner, name, prompt, expectedVersion) {
    const task = this.#running(owner, name);
    check(expectedVersion === undefined || expectedVersion === task.row.version,
      'STALE', 'The active task changed. Check its status before steering.');
    check(task.turnId && !task.target && !task.finalizing && !task.completed,
      'NOT_STEERABLE', 'Task has no steerable turn');
    let result;
    const expectedTurnId = task.turnId;
    const userInput = input(prompt);
    try {
      result = await this.#request(task, 'turn/steer', {
        threadId: task.row.threadId, expectedTurnId, input: userInput,
      });
    } catch {
      throw new TaskError('STEER', 'App-server did not acknowledge steering');
    }
    check(result?.turnId === expectedTurnId, 'TURN', 'App-server turn did not match task');
    return { threadId: task.row.threadId, turnId: expectedTurnId };
  }

  async cancel(owner, name) {
    const task = this.#running(owner, name);
    this.#stop(task, 'CANCELLED', 'Task cancelled');
    return task.done;
  }

  #running(owner, name) {
    checkKey(owner);
    checkKey(name);
    const task = this.#active.get(JSON.stringify([owner, name]));
    if (task) return task;
    this.#state.status(owner, name);
    throw new TaskError('NOT_RUNNING', 'Task is not running in this runtime');
  }

  async close() {
    this.#closing ??= Promise.resolve().then(() => this.#shutdown());
    return this.#closing;
  }

  async #shutdown() {
    const active = [...this.#active.values()];
    for (const task of active) this.#stop(task, 'CANCELLED', 'Task cancelled');
    await Promise.allSettled(active.map(task => task.done));
    this.#state.close();
  }
}
