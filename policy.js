import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const ENV = new Set([
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LANGUAGE', 'TERM',
  'SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'COMSPEC',
  'PATHEXT', 'SYSTEMDRIVE', 'HOMEDRIVE', 'HOMEPATH', 'CODEX_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
])

export function nativeEnv(source) {
  const env = Object.fromEntries(Object.entries(source).filter(([key, value]) =>
    typeof value === 'string' && (ENV.has(key.toUpperCase()) || /^LC_[A-Z_]+$/.test(key))))
  if (process.platform === 'darwin') env.PATH = `${env.PATH ?? '/usr/bin:/bin'}:/opt/homebrew/bin:/usr/local/bin`
  return env
}

function isWithin(root, candidate) {
  const path = relative(root, candidate)
  return !path || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
}

async function directory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('A valid absolute workspace directory is required.')
  const canonical = await realpath(path).catch(() => null)
  if (!canonical || !(await stat(canonical).catch(() => null))?.isDirectory()) {
    throw new Error('The Codex working directory is not available.')
  }
  return canonical
}

export async function workspaceCwd(current, requested, allowedRoots, { policy, mode } = {}) {
  const anchor = await directory(current)
  const homePath = await directory(homedir())
  if (requested !== undefined && (typeof requested !== 'string' || !requested.trim())) {
    throw new Error('Provide a non-empty working directory.')
  }
  const cwd = await directory(requested ? resolve(anchor, requested) : anchor)
  const covers = root => root !== resolve(root, sep) && !isWithin(root, homePath) && isWithin(root, cwd)
  // DSH grants extra directories by physical path. A stale grant or a symlink
  // replacing it must never silently authorize its new destination.
  const extra = Array.isArray(policy?.additionalWritableRoots) ? policy.additionalWritableRoots : []
  let granted = false
  for (const root of extra) {
    if (typeof root === 'string' && isAbsolute(root) && covers(root) && await realpath(root).catch(() => null) === root) {
      granted = true
      break
    }
  }
  const allowed = allowedRoots.length ? (await Promise.all(allowedRoots.map(directory))).some(covers) : covers(anchor) || granted
  if (!allowed) {
    throw new Error('Open a project workspace or configure a specific allowed project directory.')
  }
  if (mode !== 'read-only' && policy?.mode === 'workspace-write' && !granted &&
      !covers(await directory(policy.workspaceRoot))) {
    throw new Error('The selected directory is outside the DSH writable workspace.')
  }
  return cwd
}

function field(value, label, max) {
  if (value === undefined) return ''
  if (typeof value !== 'string' || value.length > max) throw new Error(`Invalid ${label} (maximum ${max} characters).`)
  return value.trim()
}

export function taskPrompt(args) {
  const objective = field(args.prompt, 'objective', 12000)
  if (!objective) throw new Error('Provide the task objective or follow-up.')
  const context = field(args.context, 'context', 8000)
  const acceptance = field(args.acceptance, 'acceptance', 4000)
  if (args.action !== 'start') {
    if (context || acceptance) throw new Error('Put only new information in the follow-up prompt.')
    return objective
  }
  return [objective, context && `Relevant context and constraints:\n${context}`,
    acceptance && `Acceptance criteria:\n${acceptance}`].filter(Boolean).join('\n\n')
}

export function bounded(text, n) {
  if (typeof text !== 'string') return ''
  if (text.length <= n) return text
  return `${text.slice(0, n - 40)}\n[…truncated; see Codex task result…]`
}
