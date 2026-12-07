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
  if (!isAbsolute(path)) throw new Error('A valid absolute workspace directory is required.')
  const canonical = await realpath(path).catch(() => null)
  if (!canonical || !(await stat(canonical).catch(() => null))?.isDirectory()) {
    throw new Error('The Codex working directory is not available.')
  }
  return canonical
}

export async function workspaceCwd(current, requested, allowedRoots, home = homedir()) {
  const anchor = await directory(current)
  const homePath = await directory(home)
  const roots = allowedRoots.length ? await Promise.all(allowedRoots.map(directory)) : [anchor]
  const cwd = await directory(requested ? resolve(anchor, requested) : anchor)
  // A profile root authorizes descendants, not the home directory or a disk root.
  if (!roots.some(root => root !== resolve(root, sep) && !isWithin(root, homePath) && isWithin(root, cwd))) {
    throw new Error('Open a project workspace or configure a specific allowed project directory.')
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
