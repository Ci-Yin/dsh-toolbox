import test from 'node:test'
import assert from 'node:assert/strict'
import { buildStopPlan, projectPluginInventory } from '../src/mobile-mode/plan.js'

const bundle = (name, rows, overrides = {}) => ({
  name,
  official: false,
  availability: 'profile',
  installed: true,
  rows,
  ...overrides,
})

const plugin = (entryId, moduleName = entryId, overrides = {}) => ({
  entryId,
  moduleName,
  enabled: true,
  ...overrides,
})

const topology = (entries) => ({ source: 'loader', dependenciesKnown: false, entries })
const node = (entryId, overrides = {}) => ({
  entryId,
  moduleName: entryId,
  parentId: null,
  ancestorIds: [],
  ownEnabled: true,
  effectiveEnabled: true,
  isGroup: false,
  ...overrides,
})

function rowById(rows, entryId) {
  const row = rows.find(candidate => candidate.entryId === entryId)
  assert.ok(row, `missing projected row ${entryId}`)
  return row
}

test('bundle membership does not create a parent relationship', () => {
  const rows = projectPluginInventory(
    [plugin('same-bundle-a', 'pkg/a'), plugin('same-bundle-b', 'pkg/b')],
    [bundle('shared-bundle', [{ entryId: 'same-bundle-a' }, { entryId: 'same-bundle-b' }])],
    topology([node('same-bundle-a'), node('same-bundle-b')]),
  )
  const a = rowById(rows, 'same-bundle-a')
  const b = rowById(rows, 'same-bundle-b')
  assert.deepEqual(a.ancestorIds, [])
  assert.deepEqual(b.ancestorIds, [])
  assert.equal(a.parentId, null)
  assert.equal(b.parentId, null)
  const plan = buildStopPlan(rows, ['same-bundle-a'])
  assert.deepEqual(plan.directEntryIds, ['same-bundle-a'])
  assert.deepEqual(plan.indirectEffects, [])
})

test('selected parent and child are deduplicated to one direct operation', () => {
  const rows = [
    { ...plugin('group'), topologyKnown: true, ancestorIds: [], parentId: null, selectable: true },
    { ...plugin('group:child'), topologyKnown: true, ancestorIds: ['group'], parentId: 'group', selectable: true },
  ]
  const plan = buildStopPlan(rows, ['group', 'group:child'])
  assert.deepEqual(plan.directEntryIds, ['group'])
  assert.deepEqual(plan.indirectEffects, [{ entryId: 'group:child', causedBy: 'group' }])
  assert.deepEqual(plan.blockers, [])
})

test('selecting a child alone does not infer or operate its parent', () => {
  const rows = [
    { ...plugin('outer'), topologyKnown: true, ancestorIds: [], parentId: null, selectable: true },
    { ...plugin('outer:child'), topologyKnown: true, ancestorIds: ['outer'], parentId: 'outer', selectable: true },
  ]
  const plan = buildStopPlan(rows, ['outer:child'])
  assert.deepEqual(plan.directEntryIds, ['outer:child'])
  assert.deepEqual(plan.indirectEffects, [])
})

test('protected descendant blocks an ancestor even when it belongs to another bundle', () => {
  const rows = projectPluginInventory(
    [
      plugin('bundle-a-root', 'pkg/root'),
      plugin('bundle-b-protected', 'dsh-toolbox'),
    ],
    [
      bundle('ordinary-bundle', [{ entryId: 'bundle-a-root' }]),
      bundle('other-bundle', [{ entryId: 'bundle-b-protected' }]),
    ],
    topology([
      node('bundle-a-root', { moduleName: 'pkg/root' }),
      node('bundle-b-protected', {
        moduleName: 'dsh-toolbox',
        parentId: 'bundle-a-root',
        ancestorIds: ['bundle-a-root'],
      }),
    ]),
  )
  const root = rowById(rows, 'bundle-a-root')
  const protectedChild = rowById(rows, 'bundle-b-protected')
  assert.equal(protectedChild.protected, true)
  assert.equal(protectedChild.selectable, false)
  assert.equal(protectedChild.reason, 'protected-plugin')
  assert.equal(root.selectable, false)
  assert.equal(root.reason, 'protected-descendant')
  const plan = buildStopPlan(rows, ['bundle-a-root'])
  assert.deepEqual(plan.directEntryIds, [])
  assert.deepEqual(plan.blockers, [{ entryId: 'bundle-a-root', reason: 'protected-descendant' }])
})

test('entry names and colon syntax never invent ownership or ancestry', () => {
  const rows = projectPluginInventory(
    [plugin('outer:child', 'outer-name'), plugin('outer', 'child-name')],
    [bundle('ordinary', [{ entryId: 'outer:child' }, { entryId: 'outer' }])],
    topology([
      node('outer:child', { moduleName: 'outer-name' }),
      node('outer', { moduleName: 'child-name' }),
    ]),
  )
  assert.deepEqual(rowById(rows, 'outer:child').ancestorIds, [])
  assert.deepEqual(rowById(rows, 'outer').ancestorIds, [])
  const plan = buildStopPlan(rows, ['outer'])
  assert.deepEqual(plan.directEntryIds, ['outer'])
  assert.deepEqual(plan.indirectEffects, [])
})

test('expression-managed entries are visible but not selectable', () => {
  const rows = projectPluginInventory(
    [plugin('conditional', 'pkg/conditional')],
    [bundle('ordinary', [{ entryId: 'conditional' }])],
    topology([node('conditional', { ownEnabled: null })]),
  )
  const row = rowById(rows, 'conditional')
  assert.equal(row.ownEnabled, null)
  assert.equal(row.selectable, false)
  assert.equal(row.reason, 'conditional-enable')
  const plan = buildStopPlan(rows, ['conditional'])
  assert.deepEqual(plan.directEntryIds, [])
  assert.deepEqual(plan.blockers, [{ entryId: 'conditional', reason: 'conditional-enable' }])
})

test('parent-managed descendants are not independently selectable', () => {
  const rows = projectPluginInventory(
    [plugin('managed-parent', 'pkg/parent'), plugin('managed-child', 'pkg/child')],
    [bundle('ordinary', [{ entryId: 'managed-parent' }])],
    topology([
      node('managed-parent', { moduleName: 'pkg/parent' }),
      node('managed-child', {
        moduleName: 'pkg/child',
        parentId: 'managed-parent',
        ancestorIds: ['managed-parent'],
      }),
    ]),
  )
  const child = rowById(rows, 'managed-child')
  assert.equal(child.bundleName, 'ordinary')
  assert.equal(child.selectable, false)
  assert.equal(child.reason, 'parent-managed')
  const plan = buildStopPlan(rows, ['managed-child'])
  assert.deepEqual(plan.directEntryIds, [])
  assert.deepEqual(plan.blockers, [{ entryId: 'managed-child', reason: 'parent-managed' }])
})

test('unknown topology produces warning and does not infer descendants', () => {
  const rows = projectPluginInventory(
    [plugin('unknown', 'pkg/unknown'), plugin('unknown:future', 'pkg/future')],
    [bundle('ordinary', [{ entryId: 'unknown' }, { entryId: 'unknown:future' }])],
    { source: 'unavailable', dependenciesKnown: false, entries: [] },
  )
  assert.equal(rowById(rows, 'unknown').topologyKnown, false)
  assert.equal(rowById(rows, 'unknown:future').topologyKnown, false)
  const plan = buildStopPlan(rows, ['unknown'])
  assert.deepEqual(plan.directEntryIds, ['unknown'])
  assert.ok(plan.warnings.includes('dependencies-unverified'))
  assert.ok(plan.warnings.includes('topology-unavailable'))
})

test('future or unknown target ids are blockers, not explicit selections', () => {
  const rows = [
    { ...plugin('current'), selectable: true, topologyKnown: true, ancestorIds: [] },
  ]
  const plan = buildStopPlan(rows, ['current', 'future-plugin'])
  assert.deepEqual(plan.directEntryIds, ['current'])
  assert.deepEqual(plan.blockers, [{ entryId: 'future-plugin', reason: 'missing-entry' }])
  assert.deepEqual(plan.selectedEntryIds, ['current', 'future-plugin'])
})

test('ambiguous bundle attribution is not silently assigned', () => {
  const rows = projectPluginInventory(
    [plugin('ambiguous', 'pkg/ambiguous')],
    [
      bundle('first', [{ entryId: 'ambiguous' }]),
      bundle('second', [{ entryId: 'ambiguous' }]),
    ],
    topology([node('ambiguous', { moduleName: 'pkg/ambiguous' })]),
  )
  const row = rowById(rows, 'ambiguous')
  assert.equal(row.bundleName, '')
  assert.equal(row.selectable, false)
  assert.equal(row.reason, 'not-profile-installed')
})
