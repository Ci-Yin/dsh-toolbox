import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import { parseSdkDirectory, readProjectSdkRoot } from '../src/run-config/host/android/sdk.js'
import { createAndroidExecution, resolveAndroidTool } from '../src/run-config/host/android/execution.js'
import { fixture } from './run-config-android-process-fixture.test.js'

const missing = () => Object.assign(new Error('not found'), { name: 'SubprocessExecutableNotFoundError' })
const escaped = value => value.replaceAll('\\', '\\\\').replaceAll(':', '\\:')
const execution = f => createAndroidExecution(f.ctx, { sessionId: 'session-one', signal: new AbortController().signal }, { platform: 'win32' })

test('sdk.dir parses Android Studio Windows escapes, comments, whitespace and Unicode', () => {
  assert.equal(parseSdkDirectory('# generated\r\n sdk.dir=D\\:\\\\Documents\\\\AndroidStudio\\\\AndroidSdk\r\n'), 'D:\\Documents\\AndroidStudio\\AndroidSdk')
  assert.equal(parseSdkDirectory('\uFEFF! comment\n sdk.dir : C:/SDK with spaces\n'), 'C:/SDK with spaces')
  assert.equal(parseSdkDirectory('sdk\\.dir=C:/\\u4e2d\\u6587/sdk\n'), 'C:/中文/sdk')
  assert.equal(parseSdkDirectory('sdk.dir=C:/first\nsdk.dir C:/second\n'), 'C:/second')
  assert.equal(parseSdkDirectory('sdk.dir=C:/Android/\\\n  sdk\n'), 'C:/Android/sdk')
  assert.equal(parseSdkDirectory('key=another\n# sdk.dir=ignored\n'), undefined)
  for (const value of ['sdk.dir=', 'sdk.dir=\\u00xz', 'sdk.dir=C:/bad\\npath', 'sdk.dir=C:/bad\\u0000path']) assert.throws(() => parseSdkDirectory(value), { code: 'android-sdk-config-invalid' })
})

test('project SDK is bounded and relative hints resolve against only the workspace', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'android-sdk-hint-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'workspace'); await fs.mkdir(cwd)
  assert.equal(await readProjectSdkRoot(cwd), undefined)
  await fs.writeFile(path.join(cwd, 'local.properties'), 'sdk.dir=../SDK with spaces\n')
  assert.equal(await readProjectSdkRoot(cwd), path.join(root, 'SDK with spaces'))
  const controller = new AbortController(); controller.abort(new Error('cancelled'))
  await assert.rejects(readProjectSdkRoot(cwd, controller.signal), /cancelled/)
  await fs.writeFile(path.join(cwd, 'local.properties'), 'x'.repeat(65537))
  await assert.rejects(readProjectSdkRoot(cwd), /64 KiB/)
})

test('SDK hints cannot follow local.properties links outside the workspace', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'android-sdk-link-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'workspace'); await fs.mkdir(cwd)
  const outside = path.join(root, 'external'); await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'props'), 'sdk.dir=../private-sdk\n')
  await fs.symlink(outside, path.join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  await fs.symlink(path.join(cwd, 'linked', 'props'), path.join(cwd, 'local.properties'), 'file')
  await assert.rejects(readProjectSdkRoot(cwd), /remain inside/)
})

test('project SDK resolves installed stable build-tools in numeric order and keeps adb separate', async t => {
  const f = await fixture(t, { async resolve(command) {
    if (!path.isAbsolute(command)) throw missing()
    try { if ((await fs.stat(command)).isFile()) return command } catch (error) { if (error.code !== 'ENOENT') throw error }
    throw missing()
  } })
  const sdk = path.join(f.root, 'SDK with spaces')
  for (const version of ['9.0.0', '35.0.0', '36.0.0', '36.1.0-rc1']) {
    await fs.mkdir(path.join(sdk, 'build-tools', version), { recursive: true })
    if (version !== '36.0.0') await fs.writeFile(path.join(sdk, 'build-tools', version, 'aapt.exe'), 'never execute')
  }
  await fs.mkdir(path.join(sdk, 'platform-tools'))
  await fs.writeFile(path.join(sdk, 'platform-tools', 'adb.exe'), 'never execute')
  await fs.writeFile(path.join(f.cwd, 'local.properties'), 'sdk.dir=' + escaped(sdk) + '\n')
  const env = { ...process.env }, ex = await execution(f)
  assert.equal(await resolveAndroidTool(ex, 'aapt'), path.join(sdk, 'build-tools', '35.0.0', 'aapt.exe'))
  assert.equal(await resolveAndroidTool(ex, 'adb'), path.join(sdk, 'platform-tools', 'adb.exe'))
  assert.equal(JSON.stringify({ ...process.env }) === JSON.stringify(env), true, 'tool discovery must not mutate the environment')
  assert.equal(f.calls.length, 0)
  assert.ok(f.resolves.find(call => call.command === path.join(sdk, 'build-tools', '36.0.0', 'aapt.exe')))
})

test('explicit path and PATH keep priority without reading a malformed project hint', async t => {
  const f = await fixture(t)
  await fs.writeFile(path.join(f.cwd, 'local.properties'), 'sdk.dir=\\uXXYY\n')
  const ex = await execution(f)
  const manual = path.join(f.root, 'manual', 'aapt.exe')
  assert.equal(await resolveAndroidTool(ex, 'aapt', manual), manual)
  assert.equal(await resolveAndroidTool(ex, 'aapt'), path.join(f.root, 'tools', 'aapt.exe'))
  assert.equal(f.calls.length, 0)
})

test('explicit tool failures and permission failures never silently fall back', async t => {
  const f = await fixture(t, { resolve() { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } })
  await assert.rejects(resolveAndroidTool(await execution(f), 'aapt'), { code: 'EACCES' })
  assert.equal(f.resolves.length, 1)
  const g = await fixture(t, { resolve() { throw missing() } })
  await assert.rejects(resolveAndroidTool(await execution(g), 'aapt', path.join(g.root, 'missing.exe')), { name: 'SubprocessExecutableNotFoundError' })
  assert.equal(g.resolves.length, 1)
})

test('deployment discovers aapt from the project SDK when PATH cannot resolve it', async t => {
  let sdk
  const f = await fixture(t, { resolve(command) {
    if (command === 'aapt.exe') throw missing()
    if (path.isAbsolute(command)) return command
    return path.join(sdk, 'tools', command)
  } })
  sdk = path.join(f.root, 'Android SDK')
  const aapt = path.join(sdk, 'build-tools', '36.0.0', 'aapt.exe')
  await fs.mkdir(path.dirname(aapt), { recursive: true })
  await fs.writeFile(aapt, 'fake native executable never executed')
  await fs.writeFile(path.join(f.cwd, 'local.properties'), 'sdk.dir=' + escaped(sdk) + '\n')
  const result = await f.run({}, {}, { platform: 'win32' })
  assert.equal(result.status, 'completed')
  const analysis = f.calls.filter(call => call.argv.includes('badging') || call.argv.includes('xmltree'))
  assert.equal(analysis.length, 2)
  assert.ok(analysis.every(call => call.argv[0] === aapt))
})
