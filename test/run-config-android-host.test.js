import test from 'node:test'
import assert from 'node:assert/strict'
import { ANDROID_ENDPOINTS, ANDROID_RUN_CONFIG_DOMAIN, androidRoutePath } from '../src/run-config/host/android/contract.js'
import { AndroidStore, ANDROID_STORE_SPEC, openAndroidStore } from '../src/run-config/host/android/tasks.js'
import { discoverAndroidDevices, parseAdbDevices } from '../src/run-config/host/android/devices.js'
import { runAndroidTask } from '../src/run-config/host/android/run.js'
import { registerAndroidRpc } from '../src/run-config/host/android/rpc.js'
import { installAndroidHost } from '../src/run-config/host/android/index.js'

function fakeStorage() {
  let domain
  let global = { taskOrder: [] }
  const records = new Map()
  return {
    records,
    get: () => domain,
    async open(spec) {
      assert.equal(spec.name, ANDROID_RUN_CONFIG_DOMAIN)
      assert.equal(spec.version, 1)
      const owned = {
        table: () => ({ entries: () => records.entries(), get: id => records.get(id), put: async (id, value) => { records.set(id, value) }, delete: async id => records.delete(id) }),
        global: { get: () => global, set: async value => { global = value } },
        async close() { if (domain === owned) domain = undefined },
      }
      domain = owned
      return owned
    },
  }
}

test('Android storage is independent, ordered, validated and CRUD-complete', async () => {
  const storage = fakeStorage()
  const store = await openAndroidStore({ storageDomain: storage })
  assert.equal(ANDROID_STORE_SPEC.name, 'toolbox_android_run_configs')
  const first = await store.create({ name: 'Demo', scope: 'global', gradleTask: 'assembleDebug', apkPath: 'app.apk', applicationId: 'com.example.app', launchActivity: '.MainActivity' })
  const second = await store.duplicate(first.id)
  assert.deepEqual(store.list().map(value => value.id), [first.id, second.id])
  await store.update(second.id, { name: 'Demo 2', deviceSerial: 'emulator-5554' })
  assert.equal(store.get(second.id).deviceSerial, 'emulator-5554')
  await store.reorder([second.id, first.id])
  assert.deepEqual(store.list().map(value => value.id), [second.id, first.id])
  assert.equal(await store.delete(first.id), true)
  await assert.rejects(store.create({ name: 'bad', scope: 'global', gradleTask: 'assembleDebug' }), /apkPath/)
  await store.close()
})


test('deprecated standalone installer never bypasses unified ownership or enabled flag', async () => {
  let touched = 0
  const host = installAndroidHost({ get storageDomain() { touched++; throw new Error('must not open') } }, { readConfig: () => ({ androidEnabled: true }) })
  await host.refresh()
  assert.equal(touched, 0)
  assert.equal(host.getStatus().reason, 'use-unified-run-config')
  await host.close()
})

test('Android metadata additions preserve old records and explicit device clearing', async () => {
  const store = await openAndroidStore({ storageDomain: fakeStorage() })
  const input = { name: 'Android', type: 'android', scope: 'global', gradleTask: 'assembleDebug', apkPath: 'app.apk', applicationId: 'com.example.app', launchActivity: '.MainActivity', description: 'keep', deviceSerial: 'serial', adbPath: 'adb', apkAnalyzerPath: 'aapt' }
  const task = await store.create(input)
  const updated = await store.update(task.id, { deviceSerial: null })
  assert.equal(updated.deviceSerial, undefined)
  assert.equal(updated.description, 'keep')
  assert.equal(updated.apkAnalyzerPath, 'aapt')
  assert.equal(updated.createdAt, task.createdAt)
  await assert.rejects(store.update(task.id, { type: 'command' }), /cannot change source/)
  await store.close()
})
