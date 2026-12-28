export const actions = ['start', 'resume', 'steer', 'cancel', 'status', 'list', 'result', 'review', 'doctor']

export const hint = 'start NAME [--cwd DIR] [--mode MODE] TEXT | resume NAME [--mode MODE] TEXT | review NAME [--cwd DIR] [--base BRANCH | --commit SHA | FOCUS] | list [OFFSET] | status NAME | result NAME [OFFSET] | steer NAME TEXT | cancel NAME | doctor [--cwd DIR]'

const options = {
  start: ['cwd', 'mode'],
  resume: ['mode'],
  review: ['cwd', 'base', 'commit'],
  doctor: ['cwd'],
}

// Parse only leading options. Preserve the rest of a multiline prompt verbatim.
export function parseCommand(rawInput) {
  const [, action = 'list', rest = ''] = /^(?:(\S+)(?:\s+([\s\S]*))?)?$/.exec(rawInput.trim())
  if (!actions.includes(action)) throw new Error(`Use ${actions.join(', ')}.`)
  const args = { action }
  let text = rest
  if (action !== 'list' && action !== 'doctor') {
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest)
    if (!match) throw new Error(`Use ${action} NAME.`)
    args.name = match[1]
    text = match[2] ?? ''
  }
  if (action === 'result' || action === 'list') {
    if (text && !/^\d+$/.test(text)) throw new Error('Invalid page offset.')
    if (text) args.offset = Number(text)
    return args
  }
  if (action === 'status' || action === 'cancel') {
    if (text) throw new Error(`Use ${action} NAME.`)
    return args
  }
  while (options[action] && text.startsWith('--')) {
    if (/^--(?:\s|$)/.test(text)) {
      text = text.slice(2).trimStart()
      break
    }
    const match = /^--(\S+)\s+(?:"([^"]+)"|'([^']+)'|([^"'\s]\S*))(?=\s|$)/.exec(text)
    const key = match?.[1]
    const value = match?.[2] ?? match?.[3] ?? match?.[4]
    if (!options[action].includes(key) || Object.hasOwn(args, key) || value.startsWith('--')) {
      throw new Error(`Invalid or repeated option. Use ${hint}.`)
    }
    args[key] = value
    text = text.slice(match[0].length).trimStart()
  }
  if (text && action === 'doctor') throw new Error('Use doctor [--cwd DIR].')
  if (text) args.prompt = text
  return args
}
