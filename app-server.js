import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import manifest from './package.json' with { type: 'json' };

const MIN_MINOR = 170;
const MAX_FRAME = 8 * 1024 * 1024;
const MAX_QUEUED_BYTES = 2 * MAX_FRAME;
const MAX_REQUESTS = 256;
const REQUEST_TIMEOUT = 30_000;
const EXIT_DRAIN = 100;
const SHUTDOWN_GRACE = 250;
const KILL_WAIT = 1_000;
const has = (object, key) => Object.hasOwn(object, key);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => typeof value === 'string' || Number.isSafeInteger(value);

export class CodexServerError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'CodexServerError';
    this.code = code;
    if (details) Object.assign(this, details);
  }
}

function encode(message) {
  let json;
  try {
    json = JSON.stringify(message);
  } catch {
    throw new CodexServerError('ENCODE', 'Cannot serialize app-server message');
  }
  if (Buffer.byteLength(json) > MAX_FRAME) {
    throw new CodexServerError('FRAME_LIMIT', 'App-server frame exceeds 8 MiB');
  }
  return json + '\n';
}

function observe(callback, ...args) {
  try {
    Promise.resolve(callback?.(...args)).catch(() => {});
  } catch {
    // Observer failures stay with the host.
  }
}

export class CodexServer {
  #options;
  #child;
  #state = 'new';
  #startPromise;
  #closePromise;
  #terminalError;
  #exited;
  #exitTimer;
  #pending = new Map();
  #incoming = new Map();
  #nextId = 0;
  #version;
  #partial = Buffer.alloc(0);
  #partialLength = 0;
  #decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  constructor({ bin, cwd, env = {}, onEvent, onRequest, onClose }) {
    this.#options = { bin, cwd, env, onEvent, onRequest, onClose };
  }

  get version() { return this.#version; }

  async start() {
    if (this.#state === 'closed') throw this.#terminalError;
    if (this.#startPromise) return this.#startPromise;
    this.#state = 'starting';
    this.#startPromise = this.#initialize();
    return this.#startPromise;
  }

  async #initialize() {
    try {
      if (process.platform === 'win32') {
        throw new CodexServerError('PLATFORM', 'App-server requires POSIX process groups');
      }
      const { bin, cwd, env } = this.#options;
      try {
        this.#child = spawn(bin, ['app-server', '--listen', 'stdio://'], {
          cwd, env: env ?? {}, shell: false, detached: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        });
      } catch {
        throw new CodexServerError('SPAWN', 'Could not launch app-server');
      }
      const child = this.#child;
      this.#exited = new Promise(resolve => {
        child.once('exit', () => {
          resolve();
          if (this.#state !== 'closed') {
            // Allow final frames already in the pipe to reach the reader.
            this.#exitTimer ??= setTimeout(() => this.#onOutputEnd(), EXIT_DRAIN);
          }
        });
        child.once('close', () => {
          resolve();
          this.#onOutputEnd();
        });
      });
      child.on('error', () => this.#stop(new CodexServerError('SPAWN', 'App-server process failed')));
      child.stdin.on('error', () => this.#brokenPipe());
      child.stdout.on('error', () => this.#brokenPipe());
      child.stdout.on('data', chunk => this.#read(chunk));
      child.stdout.once('end', () => {
        if (this.#state !== 'closed') {
          // EOF can arrive just before the exit status.
          this.#exitTimer ??= setTimeout(() => this.#onOutputEnd(), EXIT_DRAIN);
        }
      });

      const result = await this.#call('initialize', {
        clientInfo: { name: 'dsh', title: 'DSH', version: manifest.version },
      }, undefined, REQUEST_TIMEOUT);
      const agent = result?.userAgent;
      const version = typeof agent === 'string' && /^[\w.-]+\/0\.(\d{1,4})\.(\d+)(?:[-+][\w.+-]+)?(?:\s|$)/u.exec(agent);
      if (!version || Number(version[1]) < MIN_MINOR) {
        throw new CodexServerError('VERSION', `Expected a recent Codex CLI (0.${MIN_MINOR}.x or newer in the 0.x series)`);
      }
      this.#version = '0.' + version[1] + '.' + version[2];
      // Each feature is then checked by the server's response to its own RPC, not inferred from the banner.
      await this.#write(encode({ method: 'initialized' }));
      if (this.#state === 'closed') throw this.#terminalError;
      this.#state = 'ready';
    } catch (error) {
      this.#stop(error);
      await this.#closePromise.catch(() => {});
      throw this.#terminalError;
    }
  }

  async request(method, params, { signal, timeoutMs = REQUEST_TIMEOUT } = {}) {
    if (this.#state !== 'ready') {
      throw this.#terminalError ?? new CodexServerError('NOT_READY', 'App-server is not ready');
    }
    if (typeof method !== 'string' || !method || method === 'initialize' || method === 'initialized') {
      throw new CodexServerError('METHOD', 'Invalid app-server request method');
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new CodexServerError('TIMEOUT_VALUE', 'Invalid app-server request timeout');
    }
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      throw new CodexServerError('SIGNAL', 'Expected an AbortSignal');
    }
    return this.#call(method, params, signal, timeoutMs);
  }

  #call(method, params, signal, timeoutMs) {
    const aborted = () => new CodexServerError('ABORTED', 'App-server request aborted');
    if (signal?.aborted) throw aborted();
    if (this.#pending.size >= MAX_REQUESTS || this.#nextId >= Number.MAX_SAFE_INTEGER) {
      throw new CodexServerError('REQUEST_LIMIT', 'App-server request capacity exhausted');
    }
    const id = this.#nextId++;
    const frame = encode({ id, method, params });
    if (this.#state === 'closed') throw this.#terminalError;
    if (signal?.aborted) throw aborted();
    if (this.#pending.size >= MAX_REQUESTS) {
      throw new CodexServerError('REQUEST_LIMIT', 'App-server request capacity exhausted');
    }
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        abortListener?.[Symbol.dispose]();
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => finish(new CodexServerError('TIMEOUT', 'App-server request timed out')), timeoutMs);
      const abortListener = signal && addAbortListener(signal, () => finish(aborted()));
      this.#pending.set(id, finish);
      this.#write(frame).catch(finish);
    });
  }

  async #write(frame) {
    if (this.#state === 'closed') throw this.#terminalError;
    const input = this.#child.stdin;
    if (input.writableLength + Buffer.byteLength(frame) > MAX_QUEUED_BYTES) {
      throw new CodexServerError('WRITE_LIMIT', 'App-server input buffer is full');
    }
    try {
      await new Promise((resolve, reject) => {
        input.write(frame, error => error ? reject(error) : resolve());
      });
    } catch {
      this.#brokenPipe();
      throw this.#terminalError;
    }
  }

  #read(chunk) {
    try {
      let offset = 0;
      while (offset < chunk.length && this.#state !== 'closed') {
        const newline = chunk.indexOf(10, offset);
        const part = chunk.subarray(offset, newline < 0 ? chunk.length : newline);
        const length = this.#partialLength + part.length;
        if (length > MAX_FRAME) throw new CodexServerError('FRAME_LIMIT', 'App-server frame exceeds 8 MiB');
        if (newline < 0 || this.#partialLength) {
          if (this.#partial.length < length) {
            const buffer = Buffer.allocUnsafe(Math.min(MAX_FRAME, Math.max(length, this.#partial.length * 2, 1024)));
            this.#partial.copy(buffer, 0, 0, this.#partialLength);
            this.#partial = buffer;
          }
          part.copy(this.#partial, this.#partialLength);
          this.#partialLength = length;
        }
        if (newline < 0) break;
        const line = this.#partialLength ? this.#partial.subarray(0, length) : part;
        this.#partialLength = 0;
        this.#dispatch(JSON.parse(this.#decoder.decode(line)));
        offset = newline + 1;
      }
    } catch (error) {
      this.#stop(error instanceof CodexServerError ? error :
        new CodexServerError('PROTOCOL', 'Invalid app-server frame'));
    }
  }

  #dispatch(message) {
    if (!isObject(message) || (has(message, 'jsonrpc') && message.jsonrpc !== '2.0')) {
      throw new CodexServerError('PROTOCOL', 'Invalid app-server message');
    }
    const { id, method, params, result, error } = message;
    const hasId = has(message, 'id');
    const hasResult = has(message, 'result');
    const hasError = has(message, 'error');
    if (has(message, 'method')) {
      if (typeof method !== 'string' || !method || hasResult || hasError || (hasId && !isId(id))) {
        throw new CodexServerError('PROTOCOL', 'Invalid app-server request or notification');
      }
      if (hasId) {
        void this.#answer(id, method, params).catch(error => this.#stop(error));
      } else {
        if (method === 'serverRequest/resolved') {
          const request = this.#incoming.get(params?.requestId);
          this.#incoming.delete(params?.requestId);
          request?.abort();
        }
        observe(this.#options.onEvent, method, params);
      }
      return;
    }
    if (!isId(id) || hasResult === hasError ||
        (hasError && (!isObject(error) || !Number.isSafeInteger(error.code) || typeof error.message !== 'string'))) {
      throw new CodexServerError('PROTOCOL', 'Invalid app-server response');
    }
    this.#pending.get(id)?.(hasError
      ? new CodexServerError('RPC', 'App-server rejected the request', { rpcCode: error.code })
      : null, result);
  }

  async #answer(id, method, params) {
    if (this.#incoming.has(id)) {
      this.#stop(new CodexServerError('PROTOCOL', 'Duplicate app-server request ID'));
      return;
    }
    const token = new AbortController();
    const handler = this.#options.onRequest;
    let frame;
    if (!handler || this.#incoming.size >= MAX_REQUESTS) {
      const error = handler ? { code: -32000, message: 'Client is busy' } :
        { code: -32601, message: 'Client method unavailable' };
      frame = encode({ id, error });
    } else {
      this.#incoming.set(id, token);
      try {
        const result = await handler(method, params, token.signal);
        if (this.#incoming.get(id) !== token) return;
        frame = encode({ id, result: result === undefined ? null : result });
        // A toJSON hook may omit the value even when the handler returned one.
        if (frame === encode({ id })) throw new Error();
      } catch {
        frame = encode({ id, error: { code: -32603, message: 'Client request failed' } });
      }
      if (this.#incoming.get(id) !== token) return;
      this.#incoming.delete(id);
    }
    await this.#write(frame);
  }

  #brokenPipe() {
    this.#stop(new CodexServerError('PIPE', 'App-server pipe failed'));
  }

  #onOutputEnd() {
    if (this.#state === 'closed') return;
    if (this.#partialLength) {
      this.#stop(new CodexServerError('PROTOCOL', 'App-server ended with an incomplete frame'));
    } else if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
      this.#stop(new CodexServerError('EXIT', 'App-server exited', {
        exitCode: this.#child.exitCode, signal: this.#child.signalCode,
      }));
    } else {
      this.#stop(new CodexServerError('EOF', 'App-server closed its output'));
    }
  }

  async close() {
    this.#stop();
    return this.#closePromise;
  }

  #stop(error = null) {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.#terminalError = error ?? new CodexServerError('CLOSED', 'App-server is closed');
    clearTimeout(this.#exitTimer);
    for (const finish of this.#pending.values()) finish(this.#terminalError);
    for (const request of this.#incoming.values()) request.abort();
    this.#incoming.clear();
    this.#partial = Buffer.alloc(0);
    this.#partialLength = 0;
    this.#closePromise = Promise.resolve().then(async () => {
      let cleanupError;
      try {
        await this.#teardown();
      } catch {
        cleanupError = new CodexServerError('TEARDOWN', 'Could not stop app-server process group');
      }
      observe(this.#options.onClose, cleanupError ?? error);
      if (cleanupError) throw cleanupError;
    });
    void this.#closePromise.catch(() => {});
  }

  async #teardown() {
    const child = this.#child;
    if (!child) return;
    try {
      child.stdin.end();
      if (!child.pid) return;
      const signalGroup = signal => {
        try {
          process.kill(-child.pid, signal);
          return true;
        } catch (error) {
          if (error.code === 'ESRCH') return false;
          throw error;
        }
      };
      await this.#waitForExit(SHUTDOWN_GRACE);
      if (signalGroup('SIGTERM')) {
        // The group can still contain descendants after the CLI exits.
        await delay(SHUTDOWN_GRACE);
        signalGroup('SIGKILL');
      }
      if (!await this.#waitForExit(KILL_WAIT)) throw new Error();
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
      child.unref();
    }
  }

  async #waitForExit(ms) {
    const timer = new AbortController();
    try {
      return await Promise.race([this.#exited.then(() => true), delay(ms, false, { signal: timer.signal })]);
    } finally {
      timer.abort();
    }
  }
}
