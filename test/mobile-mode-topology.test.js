import test from 'node:test'
import assert from 'node:assert/strict'
import { readLoaderTopology } from '../src/mobile-mode/topology.js'

const rootParent = { ctx: { fiber: { entry: undefined } } }

function makeEntry({ id, name = 'plugin', options = {}, parent = rootParent, disabled = false, disabledGetter, group = false } = {}) {
  const entry = {
    options: { id, name, ...(group ? { group: true } : {}), ...options },
    parent,
  }
  Object.defineProperty(entry, 'id', { enumerable: true, get: () => id })
  Object.defineProperty(entry, 'disabled', {
    enumerable: true,
    get: disabledGetter ?? (() => disabled),
  })
  return entry
}

function ownerParent(owner) {
  return { ctx: { fiber: { entry: owner } } }
}

function context(entries, extra = {}) {
  const loader = { entries: () => entries }
  return { ...extra, get(name) { return name === 'loader' ? loader : extra[name] } }
}

test('missing optional loader fails closed without consulting configEditor', () => {
  let configReads = 0
  const result = readLoaderTopology({
    get(name) {
      if (name === 'configEditor') return { entries: () => { configReads += 1; return [] } }
      return undefined
    },
  })
  assert.deepEqual(result, { source: 'unavailable', dependenciesKnown: false, entries: [] })
  assert.equal(configReads, 0)
})

test('projects full loader ids and structural parent ids without colon heuristics', () => {
  const group = makeEntry({ id: 'vendor:group', name: 'group-module', group: true })
  const child = makeEntry({
    id: 'vendor:group:entry:with:colon', name: 'pkg/child', parent: ownerParent(group),
  })
  const result = readLoaderTopology(context([group, child]))
  assert.equal(result.source, 'loader')
  assert.equal(result.dependenciesKnown, false)
  assert.deepEqual(result.entries.map(entry => entry.entryId), ['vendor:group', 'vendor:group:entry:with:colon'])
  assert.deepEqual(result.entries[1], {
    entryId: 'vendor:group:entry:with:colon',
    moduleName: 'pkg/child',
    parentId: 'vendor:group',
    ancestorIds: ['vendor:group'],
    ownEnabled: true,
    effectiveEnabled: true,
    isGroup: false,
  })
})

test('omitted ancestor is projected as synthetic structural group', () => {
  const group = makeEntry({ id: 'group-root', name: 'group', group: true })
  const child = makeEntry({ id: 'group-root:item', name: 'child', parent: ownerParent(group) })
  const result = readLoaderTopology(context([child]))
  assert.equal(result.source, 'loader')
  const childRow = result.entries.find(entry => entry.entryId === 'group-root:item')
  const groupRow = result.entries.find(entry => entry.entryId === 'group-root')
  assert.ok(groupRow)
  assert.equal(groupRow.synthetic, true)
  assert.equal(groupRow.isGroup, true)
  assert.deepEqual(childRow.ancestorIds, ['group-root'])
  assert.equal(childRow.parentId, 'group-root')
})

test('nested ancestors retain exact structural order and ancestor ids', () => {
  const root = makeEntry({ id: 'root', name: 'root', group: true })
  const middle = makeEntry({ id: 'root:middle', name: 'middle', parent: ownerParent(root), group: true })
  const leaf = makeEntry({ id: 'root:middle:leaf', name: 'leaf', parent: ownerParent(middle) })
  const result = readLoaderTopology(context([root, middle, leaf]))
  assert.deepEqual(result.entries.find(entry => entry.entryId === leaf.id).ancestorIds, ['root:middle', 'root'])
  assert.equal(result.entries.find(entry => entry.entryId === leaf.id).parentId, 'root:middle')
})

test('duplicate full entry identity fails closed', () => {
  const first = makeEntry({ id: 'same:id', name: 'one' })
  const second = makeEntry({ id: 'same:id', name: 'two' })
  assert.deepEqual(readLoaderTopology(context([first, second])), {
    source: 'unavailable', dependenciesKnown: false, entries: [],
  })
})

test('parent cycle fails closed rather than recursing', () => {
  const a = makeEntry({ id: 'a', name: 'a' })
  const b = makeEntry({ id: 'b', name: 'b', parent: ownerParent(a) })
  a.parent = ownerParent(b)
  assert.deepEqual(readLoaderTopology(context([a, b])), {
    source: 'unavailable', dependenciesKnown: false, entries: [],
  })
})

test('incomplete parent chain fails closed', () => {
  const child = makeEntry({ id: 'child', parent: { ctx: {} } })
  assert.deepEqual(readLoaderTopology(context([child])), {
    source: 'unavailable', dependenciesKnown: false, entries: [],
  })
})

test('parent owner with an invalid identity fails closed', () => {
  const owner = makeEntry({ id: '' })
  const child = makeEntry({ id: 'child', parent: ownerParent(owner) })
  assert.deepEqual(readLoaderTopology(context([child])), {
    source: 'unavailable', dependenciesKnown: false, entries: [],
  })
})

test('disabled getter failures fail closed', () => {
  const broken = makeEntry({ id: 'broken', disabledGetter: () => { throw new Error('getter failed') } })
  assert.deepEqual(readLoaderTopology(context([broken])), {
    source: 'unavailable', dependenciesKnown: false, entries: [],
  })
})

test('raw JavaScript disabled expressions are not evaluated', () => {
  let evaluated = false
  const expression = makeEntry({
    id: 'expression', options: { disabled: { __jsExpr: 'throw new Error("must not evaluate")' } },
    disabledGetter: () => { evaluated = true; return false },
  })
  const result = readLoaderTopology(context([expression]))
  assert.equal(evaluated, true)
  assert.equal(result.entries[0].ownEnabled, null)
  assert.equal(result.entries[0].effectiveEnabled, true)
})

test('effective disabled state is distinct from raw own state', () => {
  const parent = makeEntry({ id: 'parent', name: 'parent', group: true, disabled: false })
  const child = makeEntry({ id: 'parent:child', name: 'child', parent: ownerParent(parent), options: { disabled: true }, disabled: true })
  const result = readLoaderTopology(context([parent, child]))
  const row = result.entries.find(entry => entry.entryId === child.id)
  assert.equal(row.ownEnabled, false)
  assert.equal(row.effectiveEnabled, false)
})

test('non-iterable entries result fails closed', () => {
  const result = readLoaderTopology({ get: () => ({ entries: () => ({}) }) })
  assert.deepEqual(result, { source: 'unavailable', dependenciesKnown: false, entries: [] })
})

test('entries iterator errors fail closed', () => {
  const result = readLoaderTopology({
    get: () => ({ entries: function* () { throw new Error('iterator failed') } }),
  })
  assert.deepEqual(result, { source: 'unavailable', dependenciesKnown: false, entries: [] })
})

test('adapter is read-only and does not use configEditor subset', () => {
  const plugin = makeEntry({ id: 'plugin', name: 'pkg/plugin' })
  let editorWrites = 0
  const result = readLoaderTopology({
    get(name) {
      if (name === 'loader') return { entries: () => [plugin] }
      if (name === 'configEditor') return { entries: () => { editorWrites += 1; return [] } }
      return undefined
    },
  })
  assert.equal(result.entries[0].entryId, 'plugin')
  assert.equal(editorWrites, 0)
  assert.equal(result.entries[0].effectiveEnabled, true)
})
