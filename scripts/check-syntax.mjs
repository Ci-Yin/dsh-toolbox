import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
function sourceFiles(directory) {
  return readdirSync(resolve(root, directory), { withFileTypes: true })
    .flatMap((entry) => entry.isDirectory()
      ? sourceFiles(`${directory}/${entry.name}`)
      : /\.(?:js|mjs)$/u.test(entry.name) ? [`${directory}/${entry.name}`] : [])
    .sort()
}

const files = ['index.js', 'client.js', ...['scripts', 'src', 'test'].flatMap(sourceFiles)]
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { cwd: root, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
console.log(`syntax OK (${files.length} files)`)
