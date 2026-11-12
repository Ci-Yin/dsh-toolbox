import test from 'node:test'
import assert from 'node:assert/strict'
import { validateAndroidTask } from '../src/run-config/client/android.js'
import { validateAndroidTaskInput } from '../src/run-config/host/android/tasks.js'
import { androidGradleTask } from '../src/run-config/host/android/run.js'

const base = { name: 'Android Beta', type: 'android', scope: 'global', gradleTask: ':app:android:assembleBeta', apkPath: 'app/android/build/outputs/apk/beta/android-beta.apk', applicationId: 'com.ciyin.walikali.beta', launchActivity: 'com.ciyin.app.MainActivity' }

test('client and Host accept custom variants with identical task grammar', async () => {
  for (const gradleTask of [':app:android:assembleBeta', 'assembleAlpha', ':app:assembleRelease', 'assembleDebug', ':assembleDebug', 'app:assembleDemoDebug', ':one:two:assembleDemoDebug']) {
    const input = { ...base, gradleTask }
    assert.equal(validateAndroidTask(input).valid, true, gradleTask)
    assert.equal((await validateAndroidTaskInput(input)).gradleTask, gradleTask)
    assert.equal(androidGradleTask(gradleTask), gradleTask)
  }
})

test('neither boundary accepts shell arguments multiple tasks or malformed task paths', async () => {
  for (const gradleTask of ['assemble', 'assembleDebug --info', 'clean assembleBeta', 'assembleBeta&&whoami', ':app:installBeta', '--init-script=x', 'app::assembleDebug', '::app:assembleDebug', 'gradlew assembleBeta', 'assembleBeta\nwhoami', 'assemble' + 'A'.repeat(201)]) {
    assert.equal(validateAndroidTask({ ...base, gradleTask }).errors.gradleTask, 'invalid', gradleTask)
    await assert.rejects(validateAndroidTaskInput({ ...base, gradleTask }), /one assemble/)
    assert.throws(() => androidGradleTask(gradleTask), /one assemble/)
  }
})

test('save validation normalizes whitespace and identifies missing or invalid fields', async () => {
  const normalized = validateAndroidTask({ ...base, gradleTask: '  :app:android:assembleBeta  ', apkPath: ' app.apk ' })
  assert.equal(normalized.valid, true)
  assert.equal(normalized.value.gradleTask, ':app:android:assembleBeta')
  assert.equal(normalized.value.apkPath, 'app.apk')
  assert.equal((await validateAndroidTaskInput(normalized.value)).apkPath, 'app.apk')
  assert.deepEqual(validateAndroidTask({ ...base, name: '', gradleTask: ' ', scope: 'workspace', workspacePath: ' ' }).errors, { name: 'required', gradleTask: 'required', workspacePath: 'required' })
  for (const apkPath of ['app-beta', '*.apk', 'app?.apk', 'app.apk\n', 'bundle.aab']) {
    const result = validateAndroidTask({ ...base, apkPath })
    if (apkPath === 'app.apk\n') assert.equal(result.valid, true) // outer whitespace is normalized at both save boundaries
    else {
      assert.equal(result.errors.apkPath, 'invalid', apkPath)
      await assert.rejects(validateAndroidTaskInput({ ...base, apkPath }), /apkPath/)
    }
  }
})
