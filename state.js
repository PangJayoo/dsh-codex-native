import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class TaskError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TaskError';
    this.code = code;
  }
}

export const taskModes = Object.freeze(['read-only', 'workspace-write', 'interactive', 'danger-full-access']);

const diagnostics = {
  ACCOUNT: 'ChatGPT login is required. Run codex login and select ChatGPT.',
  CANCELLED: 'Task cancelled.',
  CWD: 'App-server returned a different workspace.',
  MODEL: 'App-server did not return a valid model.',
  PROVIDER: 'The task requires the native OpenAI provider. Check model_provider and endpoint overrides in Codex settings.',
  PLATFORM: 'The Codex runner requires macOS or Linux.',
  SPAWN: 'Could not start Codex. Check the executable path in plugin settings.',
  STARTUP: 'Codex exited during initialization. Check CLI settings and write access to CODEX_HOME.',
  UNSUPPORTED: 'Codex does not support a required App Server operation. Upgrade the CLI.',
  VERSION: 'This Codex CLI is outside the plugin’s supported version range.',
  RUNTIME_EXIT: 'The task runtime exited.',
  SANDBOX: 'App-server returned a different permission policy.',
  SERVER: 'App-server did not finish cleanly.',
  STATE: 'Could not access task state.',
  THREAD: 'Could not verify the saved thread.',
  TIMEOUT: 'Task timed out.',
  TURN: 'Could not verify the app-server turn.',
  QUOTA: 'Codex 使用额度已耗尽，请待额度恢复后续聊。',
  RATE_LIMIT: 'Codex 请求过于频繁，请稍后重试。',
  CONTEXT_LIMIT: 'Codex 上下文已满，请精简输入或新建线程。',
  STREAM: 'Codex 响应流中断，请检查网络后续聊。',
  AUTH: 'Codex 身份验证失败，请检查 ChatGPT 登录状态。',
  TURN_FAILED: 'Codex reported a failed turn.',
};

export function diagnosticFor(code) {
  return diagnostics[code] ?? null;
}

function ownerIsAlive(pid) {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

const columns = `owner, name, cwd, mode, status, text, truncated, error,
  thread_id AS threadId, turn_id AS turnId, model, account, version,
  updated_at AS updatedAt`;

// The state directory is private to the host. PID leases assume a local
// filesystem and a shared PID namespace. A reused PID conservatively stays busy.
export class TaskState {
  #db;

  constructor(stateDir) {
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const dir = lstatSync(stateDir);
      if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || dir.uid !== process.getuid?.()) {
        throw new TaskError('STATE', 'State directory must be private and owned by the host user (0700).');
      }
      const path = join(stateDir, 'tasks.sqlite');
      const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        const file = fstatSync(fd);
        if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077) !== 0 || file.uid !== dir.uid) {
          throw new TaskError('STATE', 'State database must be a private local file (0600).');
        }
      } finally { closeSync(fd); }
      this.#db = new DatabaseSync(path);
      this.#db.exec(`
        PRAGMA busy_timeout = 1000;
        CREATE TABLE IF NOT EXISTS tasks (
          owner TEXT NOT NULL, name TEXT NOT NULL, cwd TEXT NOT NULL, mode TEXT NOT NULL,
          status TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', truncated INTEGER NOT NULL DEFAULT 0,
          error TEXT, thread_id TEXT, turn_id TEXT, model TEXT, account TEXT,
          pid INTEGER, version INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY (owner, name)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS tasks_running ON tasks(pid) WHERE pid IS NOT NULL;
      `);
    } catch (error) {
      this.#db?.close();
      if (error instanceof TaskError) throw error;
      throw new TaskError('STATE', 'Could not open task state');
    }
  }

  #access(operation) {
    try {
      return operation();
    } catch (error) {
      if (error instanceof TaskError) throw error;
      throw new TaskError('STATE', 'Could not access task state');
    }
  }

  #snapshot({ pid, truncated, ...row }) {
    if (row.status === 'running' && !ownerIsAlive(pid)) {
      row.status = 'interrupted';
      row.error = 'RUNTIME_EXIT';
    }
    return { ...row, truncated: Boolean(truncated), diagnostic: diagnosticFor(row.error) };
  }

  status(owner, name) {
    return this.#access(() => {
      const row = this.#db.prepare(`SELECT ${columns}, pid FROM tasks WHERE owner = ? AND name = ?`).get(owner, name);
      if (!row) throw new TaskError('NOT_FOUND', 'Unknown task');
      return this.#snapshot(row);
    });
  }

  list(owner) {
    return this.#access(() => this.#db.prepare(`
      SELECT ${columns}, pid FROM tasks WHERE owner = ? ORDER BY updated_at DESC, name
    `).all(owner).map(row => this.#snapshot(row)));
  }

  listPage(owner, offset, limit) {
    return this.#access(() => {
      // Avoid materializing saved answers for a list view, even in a long-lived conversation.
      const rows = this.#db.prepare(`
        SELECT name, mode, model, status, truncated, error, thread_id AS threadId, updated_at AS updatedAt, pid
        FROM tasks WHERE owner = ? ORDER BY updated_at DESC, name LIMIT ? OFFSET ?
      `).all(owner, limit, offset);
      const { total } = this.#db.prepare('SELECT count(*) AS total FROM tasks WHERE owner = ?').get(owner);
      return { rows: rows.map(row => this.#snapshot(row)), total };
    });
  }

  claim({ owner, name, cwd, mode, resume, allowModeChange = false, maxConcurrent }) {
    return this.#access(() => {
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        const row = this.#db.prepare('SELECT * FROM tasks WHERE owner = ? AND name = ?').get(owner, name);
        if (row && ownerIsAlive(row.pid)) throw new TaskError('BUSY', 'Task is already running');
        if (row?.thread_id && !resume) throw new TaskError('EXISTS', 'Task already exists; explicit resume is required');
        if (!row && resume) throw new TaskError('NOT_FOUND', 'Unknown task');
        if (resume && !row.thread_id) throw new TaskError('NO_THREAD', 'Task has no verified thread to resume');
        if (row && row.cwd !== cwd) throw new TaskError('CWD', 'Task workspace cannot change');
        if (row && !(resume && allowModeChange) && taskModes.indexOf(mode) > taskModes.indexOf(row.mode)) {
          throw new TaskError('MODE', 'A resumed task cannot increase its access mode');
        }
        const activePids = this.#db.prepare('SELECT pid FROM tasks WHERE pid IS NOT NULL').all();
        if (activePids.filter(({ pid }) => ownerIsAlive(pid)).length >= maxConcurrent) {
          throw new TaskError('CAPACITY', 'Task capacity reached');
        }

        if (row) {
          this.#db.prepare(`
            UPDATE tasks SET mode = ?, status = 'running', error = NULL,
              pid = ?, version = version + 1, updated_at = ?
            WHERE owner = ? AND name = ?
          `).run(mode, process.pid, Date.now(), owner, name);
        } else {
          this.#db.prepare(`
            INSERT INTO tasks (owner, name, cwd, mode, status, pid, version, updated_at)
            VALUES (?, ?, ?, ?, 'running', ?, 1, ?)
          `).run(owner, name, cwd, mode, process.pid, Date.now());
        }
        const claimed = this.status(owner, name);
        this.#db.exec('COMMIT');
        return claimed;
      } catch (error) {
        this.#db.exec('ROLLBACK');
        throw error;
      }
    });
  }

  save(row) {
    return this.#access(() => {
      const saved = this.#db.prepare(`
        UPDATE tasks SET status = ?, text = ?, truncated = ?, error = ?, thread_id = ?, turn_id = ?,
          model = ?, account = ?, pid = ?, updated_at = ?
        WHERE owner = ? AND name = ? AND pid = ? AND version = ?
        RETURNING ${columns}, pid
      `).get(row.status, row.text, Number(row.truncated), row.error, row.threadId, row.turnId,
        row.model, row.account, row.status === 'running' ? process.pid : null, Date.now(),
        row.owner, row.name, process.pid, row.version);
      if (!saved) throw new TaskError('STALE', 'Task state lease changed');
      return this.#snapshot(saved);
    });
  }

  close() {
    this.#db.close();
  }
}
