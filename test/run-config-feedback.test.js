import test from 'node:test'
import assert from 'node:assert/strict'
import { createRunFailureTracker } from '../src/run-config/client/core/run-feedback.js'
const run = (patch = {}) => ({ runId: 'one', configId: 'android:a', sessionId: 's', phase: 'failed', error: { code: 'sdk', message: 'aapt missing' }, ...patch })
test('historical restore is quiet; same error revisions and selection changes do not repeat notices', () => {
  const track = createRunFailureTracker()
  assert.deepEqual(track('s', [run()]), [])
  assert.deepEqual(track('s', [run({ revision: 99 })]), [])
  assert.equal(track('s', [run({ runId: 'two' })]).length, 1)
  assert.deepEqual(track('s', [run({ runId: 'two', revision: 20 })]), [])
  assert.equal(track('s', [run({ runId: 'two', error: { code: 'other', message: 'stop refused' } })]).length, 1)
  assert.deepEqual(track('other', [run({ sessionId: 'other' })]), [])
  assert.deepEqual(track('s', [run()]), [])
})
test('empty initial restore allows later asynchronous failures and unknown-state transitions', () => {
  const track = createRunFailureTracker()
  assert.deepEqual(track('s', []), [])
  assert.deepEqual(track('s', [run({ phase: 'deploying', error: undefined })]), [])
  assert.equal(track('s', [run()]).length, 1)
  assert.equal(track('s', [run({ phase: 'running', error: undefined, observationError: 'device disconnected' })]).length, 1)
})
