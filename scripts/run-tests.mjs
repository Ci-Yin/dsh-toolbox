import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Test the shipped client, not just sources that the browser may never receive.
const bundleCheck = spawnSync(process.execPath, ['scripts/build-client.mjs', '--check'], { cwd: root, stdio: 'inherit' })
if (bundleCheck.error) throw bundleCheck.error
if (bundleCheck.status !== 0) process.exit(bundleCheck.status ?? 1)

const files = readdirSync(resolve(root, 'test'))
  .filter((file) => file.endsWith('.test.js'))
  .sort()
  .map((file) => `test/${file}`)
const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' })
if (result.error) throw result.error
process.exit(result.status ?? 1)
