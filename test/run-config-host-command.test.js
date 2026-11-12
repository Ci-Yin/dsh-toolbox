import test from 'node:test'
import assert from 'node:assert/strict'
import { runCommandTask } from '../src/run-config/host/command.js'

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const tick = () => new Promise((resolve) => setImmediate(resolve))
const runtime = { createUserMessage: (message) => message, boundContextSummary: (value) => value }

function runner({ status = 'idle', notifyLlm = true, preflightError, execute } = {}) {
  const completed = deferred()
  const notices = []
  const waits = []
  const policies = []
  const specs = []
  let hooks
  const agent = {
    id: 'session-1', status, session: { header: { cwd: '/session' } },
    followup: (message) => notices.push(['followup', message]),
    inject: (message) => notices.push(['inject', message]),
  }
  const services = {
    sandboxPolicy: { resolve(input) { policies.push(input); return { mode: 'workspace-write' } } },
    jobs: {
      start(spec) {
        if (preflightError) throw preflightError
        assert.equal(spec.kind, 'task')
        assert.equal(spec.owner, agent.id)
        assert.equal(spec.outputLimitBytes, undefined)
        hooks = spec.run()
        hooks.done.then((result) => completed.resolve({ id: 'task-1', kind: 'task', label: spec.label, ...result }), completed.reject)
        return 'task-1'
      },
      wait(id, timeout, owner) { waits.push([id, timeout, owner]); return completed.promise },
    },
    shell: {
      resolve(spec) { specs.push(spec); return spec },
      execute: execute ?? (() => Promise.resolve({
        done: Promise.resolve(), exitCode: 0, status: 'completed', signal: null,
        readOutput: () => ({ delta: 'hello', lossy: false }), kill() {},
      })),
    },
  }
  let owner = agent
  const ctx = { get: (name) => services[name], agents: { get: () => owner }, logger: { warn() {} } }
  return {
    services, notices, waits, policies, specs, agent,
    hooks: () => hooks,
    clearOwner: () => { owner = undefined },
    run: () => runCommandTask(ctx, { name: 'Example', type: 'command', command: 'echo hello', notifyLlm }, agent, '/work', runtime),
    completed: completed.promise,
  }
}

test('command uses session policy, cwd root, unbounded deadline and owner-specific wait', async () => {
  const h = runner()
  assert.equal(h.run(), 'task-1')
  const outcome = await h.completed
  await tick()
  assert.deepEqual(h.policies, [{ session: h.agent.session }])
  assert.deepEqual(h.specs[0].sandboxPolicy, { mode: 'workspace-write', workspaceRoot: '/work' })
  assert.equal(h.specs[0].onExpiry, 'none')
  assert.equal(h.specs[0].workdir, '/work')
  assert.equal(h.waits[0][2], h.agent.id)
  assert.equal(outcome.status, 'completed')
  assert.equal(outcome.detail, 'exit code: 0')
  assert.equal(outcome.result, 'hello')
  assert.equal(h.notices[0][0], 'followup')
  assert.equal(h.notices[0][1].source.kind, 'task-runner')
})

test('busy owner receives inject; notify false suppresses plugin notice but still waits', async () => {
  for (const options of [{ status: 'busy' }, { notifyLlm: false }]) {
    const h = runner(options)
    h.run()
    await h.completed
    await tick()
    assert.equal(h.waits.length, 1)
    if (options.notifyLlm === false) assert.equal(h.notices.length, 0)
    else assert.equal(h.notices[0][0], 'inject')
  }
})

test('job admission failure never calls shell or schedules a waiter', () => {
  const h = runner({ preflightError: new Error('no controller for owner') })
  assert.throws(h.run, /no controller/)
  assert.equal(h.specs.length, 0)
  assert.equal(h.waits.length, 0)
})

test('cancel during preparation with no reason still kills a late process', async () => {
  const spawn = deferred()
  const done = deferred()
  let killed = 0
  const h = runner({ execute: () => spawn.promise })
  h.run()
  h.hooks().cancel()
  assert.equal(h.specs[0].signal.aborted, true)
  spawn.resolve({
    done: done.promise, exitCode: null, status: 'killed', signal: null,
    readOutput: () => ({ delta: '', lossy: false }),
    kill() { killed += 1; done.resolve() },
  })
  assert.equal((await h.completed).status, 'killed')
  assert.equal(killed, 1)
})

test('cancelled preparation rejection settles killed rather than failed', async () => {
  const spawn = deferred()
  const h = runner({ execute: () => spawn.promise })
  h.run()
  h.hooks().cancel('user stopped')
  spawn.reject(new Error('aborted preparation'))
  assert.equal((await h.completed).status, 'killed')
})

test('nonzero exit retains output and spill paths; disposed owner receives no notice', async () => {
  const h = runner({ execute: () => Promise.resolve({
    done: Promise.resolve(), exitCode: 2, status: 'failed', signal: null,
    readOutput: () => ({ delta: 'failure', lossy: true, stdoutSpillPath: '/temp/out', stderrSpillPath: '/temp/err' }),
    kill() {},
  }) })
  h.run()
  h.clearOwner()
  const result = await h.completed
  await tick()
  assert.equal(result.status, 'failed')
  assert.equal(result.detail, 'exit code: 2')
  assert.match(result.result, /failure/)
  assert.ok(result.result.includes('Output truncated; read /temp/out, /temp/err'))
  assert.equal(h.notices.length, 0)
})

test('missing shell or jobs fails before execution; current policy service is optional', async () => {
  const missing = runner()
  missing.services.shell = undefined
  assert.throws(missing.run, /shell service unavailable/)
  missing.services.jobs = undefined
  assert.throws(missing.run, /background jobs unavailable/)
  const h = runner()
  h.services.sandboxPolicy = undefined
  h.run()
  await h.completed
  assert.equal(h.specs[0].sandboxPolicy, undefined)
})
