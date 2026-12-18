import { validateMap, validateSpace } from './model'
import { removeMapGroupAssignment } from './map-groups'
import {
  assert,
  clone,
  equal,
  MARKERS,
  own,
  SPACE_SCOPE,
  type Change,
  type HistoryChange,
  type MarkerCategory,
  type Space,
  trimHistorySnapshots,
} from './types'

const mapFields = ['title', 'deletedAt', 'historyDirtySince', 'links', 'summaries'] as const
const nodeFields = [
  'parentId',
  'order',
  'text',
  'collapsed',
  'position',
  'side',
  'fontFamily',
  'fontSize',
  'backgroundColor',
  'summaryOf',
] as const
const markerCategories = Object.keys(MARKERS) as MarkerCategory[]
export function diffSpace(before: Space, after: Space): Change[] {
  const changes: Change[] = []
  const add = (
    mapId: string,
    field: string,
    beforeValue: unknown,
    afterValue: unknown,
    nodeId?: string,
  ) => {
    const previous = beforeValue ?? null,
      next = afterValue ?? null
    if (Object.is(previous, next) || equal(previous, next)) return
    changes.push(
      nodeId
        ? { mapId, nodeId, field, before: previous, after: next }
        : { mapId, field, before: previous, after: next },
    )
  }
  for (const mapId of Object.keys(before.maps)) {
    const a = before.maps[mapId],
      b = after.maps[mapId]
    if (!b) {
      add(mapId, '$map', a, null)
      continue
    }
    for (const field of mapFields) add(mapId, field, a[field], b[field])
    const previousHistory = new Set(a.history.map((version) => version.id))
    for (const version of b.history)
      if (!previousHistory.has(version.id))
        changes.push({
          mapId,
          field: 'history-add',
          before: null,
          after: clone(version),
        } as HistoryChange)
    for (const nodeId of Object.keys(a.nodes)) {
      const an = a.nodes[nodeId],
        bn = b.nodes[nodeId]
      if (!bn) {
        add(mapId, '$node', an, null, nodeId)
        continue
      }
      for (const field of nodeFields) add(mapId, field, an[field], bn[field], nodeId)
      for (const category of markerCategories)
        add(mapId, `marker:${category}`, an.markers[category], bn.markers[category], nodeId)
    }
    for (const nodeId of Object.keys(b.nodes)) {
      if (own(a.nodes, nodeId)) continue
      add(mapId, '$node', null, b.nodes[nodeId], nodeId)
    }
  }
  for (const mapId of Object.keys(after.maps))
    if (!own(before.maps, mapId)) add(mapId, '$map', null, after.maps[mapId])
  for (const mapId of Object.keys(before.tabs)) {
    const a = before.tabs[mapId],
      b = after.tabs[mapId]
    if (!b) add(mapId, '$tab', a, null)
    else
      for (const field of ['order', 'pinned', 'open'] as const)
        add(mapId, `tab:${field}`, a[field], b[field])
  }
  for (const mapId of Object.keys(after.tabs))
    if (!own(before.tabs, mapId)) add(mapId, '$tab', null, after.tabs[mapId])
  add(SPACE_SCOPE, '$mapGroups', before.mapGroups, after.mapGroups)
  return changes
}
export function readField(
  space: Space,
  change: Pick<Change, 'mapId' | 'nodeId' | 'field'>,
): unknown {
  const map = space.maps[change.mapId]
  if (change.field === '$map') return map ?? null
  if (change.field === '$tab') return space.tabs[change.mapId] ?? null
  if (change.field === '$mapGroups') return space.mapGroups ?? null
  if (change.field.startsWith('tab:'))
    return space.tabs[change.mapId]?.[change.field.slice(4) as 'open'] ?? null
  if (!map) return null
  if (!change.nodeId) return map[change.field as 'title'] ?? null
  const node = map.nodes[change.nodeId]
  if (change.field === '$node') return node ?? null
  if (!node) return null
  return change.field.startsWith('marker:')
    ? (node.markers[change.field.slice(7) as MarkerCategory] ?? null)
    : (node[change.field as 'text'] ?? null)
}
export function applyChanges(space: Space, changes: Change[], now: number): Space {
  const next = clone(space)
  for (const change of changes) {
    const { mapId, nodeId, field, after } = change
    if (field === '$map') {
      if (after === null) {
        delete next.maps[mapId]
        removeMapGroupAssignment(next, mapId)
      } else next.maps[mapId] = clone(after) as Space['maps'][string]
      continue
    }
    if (field === '$mapGroups') {
      assert(mapId === SPACE_SCOPE, '分组字段不合法')
      if (after === null) delete next.mapGroups
      else next.mapGroups = clone(after) as Space['mapGroups']
      continue
    }
    if (field === '$tab') {
      if (after === null) delete next.tabs[mapId]
      else next.tabs[mapId] = clone(after) as Space['tabs'][string]
      continue
    }
    if (field.startsWith('tab:')) {
      assert(
        next.tabs[mapId] && ['open', 'order', 'pinned'].includes(field.slice(4)),
        '标签字段不存在',
      )
      Object.assign(next.tabs[mapId], { [field.slice(4)]: after })
      continue
    }
    const map = next.maps[mapId]
    assert(map, '脑图已删除')
    if (field === 'history-add') {
      const version = clone(after) as Space['maps'][string]['history'][number]
      if (!map.history.some((item) => item.id === version.id)) {
        assert(
          version &&
            version.schemaVersion === 1 &&
            typeof version.id === 'string' &&
            Number.isFinite(version.at) &&
            version.content?.id === mapId &&
            ['window', 'leave', 'restore', 'agent'].includes(version.reason),
          '历史版本数据不合法',
        )
        validateMap(version.content)
        map.history = trimHistorySnapshots(
          [...map.history, version].sort((a, b) => a.at - b.at),
          Object.keys(map.nodes).length,
        )
      }
    } else if (!nodeId) {
      assert((mapFields as readonly string[]).includes(field), '脑图字段不合法')
      Object.assign(map, { [field]: clone(after) })
    } else if (field === '$node') {
      if (after === null) delete map.nodes[nodeId]
      else map.nodes[nodeId] = clone(after) as (typeof map.nodes)[string]
    } else {
      assert(own(map.nodes, nodeId), '节点已删除')
      if (field.startsWith('marker:')) {
        const category = field.slice(7) as MarkerCategory
        assert(markerCategories.includes(category), '标记类别不合法')
        if (after === null) delete map.nodes[nodeId].markers[category]
        else map.nodes[nodeId].markers[category] = after as string
      } else {
        assert((nodeFields as readonly string[]).includes(field), '节点字段不合法')
        Object.assign(map.nodes[nodeId], { [field]: clone(after) })
      }
    }
    map.updatedAt = now
  }
  validateSpace(next, { history: false })
  return next
}
export interface UndoEntry {
  forward: Change[]
  inverse: Change[]
}
export function undoEntry(changes: Change[]): UndoEntry {
  const forward = changes.filter(
    (change) => !['history', 'history-add', 'historyDirtySince'].includes(change.field),
  )
  return {
    forward: clone(forward),
    inverse: [...forward]
      .reverse()
      .map((change) => ({ ...clone(change), before: change.after, after: change.before })),
  }
}
export function guardedChanges(space: Space, changes: Change[]) {
  // 只修改仍等于本机写入值的字段，防止撤销覆盖远端更新。
  return changes.filter((change) => equal(readField(space, change), change.before))
}
