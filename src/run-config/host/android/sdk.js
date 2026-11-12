/** Read only the project's SDK hint; never source scripts or mutate the environment. */
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

const MAX_PROPERTIES_BYTES = 64 * 1024
const invalid = message => Object.assign(new Error(message), { code: 'android-sdk-config-invalid' })
const whitespace = character => character === ' ' || character === '\t' || character === '\f'

function unescapeProperty(value) {
  let result = ''
  for (let index = 0; index < value.length; index++) {
    let character = value[index]
    if (character !== '\\') { result += character; continue }
    character = value[++index]
    if (character === undefined) throw invalid('Incomplete escape in local.properties SDK configuration')
    if (character === 'u') {
      const hex = value.slice(index + 1, index + 5)
      if (!/^[0-9a-f]{4}$/i.test(hex)) throw invalid('Invalid Unicode escape in local.properties SDK configuration')
      result += String.fromCharCode(parseInt(hex, 16))
      index += 4
    } else result += ({ t: '\t', n: '\n', r: '\r', f: '\f' })[character] ?? character
  }
  return result
}

/** java.util.Properties separators, escaped characters and continued logical lines. */
export function parseSdkDirectory(text) {
  const lines = []
  let pending = ''
  let continuing = false
  for (const physical of text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/)) {
    const line = physical.replace(/^[ \t\f]+/, '')
    if (!continuing && (!line || line.startsWith('#') || line.startsWith('!'))) continue
    pending += line
    let slashes = 0
    for (let index = pending.length - 1; index >= 0 && pending[index] === '\\'; index--) slashes++
    continuing = slashes % 2 === 1
    if (continuing) pending = pending.slice(0, -1)
    else { lines.push(pending); pending = '' }
  }
  if (continuing) throw invalid('Incomplete continued line in local.properties SDK configuration')
  let value
  for (const line of lines) {
    let end = 0
    for (; end < line.length; end++) {
      if (line[end] === '\\') { end++; continue }
      if (line[end] === '=' || line[end] === ':' || whitespace(line[end])) break
    }
    const key = unescapeProperty(line.slice(0, end))
    let start = end
    while (whitespace(line[start])) start++
    if (line[start] === '=' || line[start] === ':') start++
    while (whitespace(line[start])) start++
    if (key === 'sdk.dir') value = unescapeProperty(line.slice(start)).trim()
  }
  if (value === undefined) return undefined
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) throw invalid('sdk.dir in local.properties must be a nonempty SDK directory path')
  return value
}

export async function readProjectSdkRoot(cwd, signal) {
  signal?.throwIfAborted()
  let properties
  try { properties = await fs.realpath(path.join(cwd, 'local.properties')) } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
  const relative = path.relative(cwd, properties)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw invalid('local.properties must remain inside the current workspace')
  }
  const file = await fs.open(properties, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > MAX_PROPERTIES_BYTES) throw invalid('local.properties must be a regular file no larger than 64 KiB')
    const buffer = Buffer.alloc(MAX_PROPERTIES_BYTES + 1)
    let length = 0
    for (;;) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null)
      length += bytesRead
      if (length > MAX_PROPERTIES_BYTES) throw invalid('local.properties exceeds the 64 KiB read limit')
      if (!bytesRead) break
    }
    signal?.throwIfAborted()
    const directory = parseSdkDirectory(buffer.subarray(0, length).toString('utf8'))
    if (directory === undefined) return undefined
    // SDKs normally live outside the project; only the hint file is workspace-contained.
    return path.resolve(cwd, directory)
  } finally { await file.close() }
}
