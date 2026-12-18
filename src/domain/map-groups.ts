import { assert, own, safeId, type MapGroup, type MapGroups, type Space } from './types'

export const MAP_GROUPS_LIMIT = 100
export const MAP_GROUP_NAME_LIMIT = 40

export const cleanMapGroupName = (value: string) => value.trim().replace(/\s+/g, ' ')
export const mapGroupNameKey = (value: string) =>
  cleanMapGroupName(value).normalize('NFC').toLocaleLowerCase()

export function normalizeMapGroups(value: unknown, maps?: Record<string, unknown>): MapGroups {
  if (!value || typeof value !== 'object') return { groups: [], assignments: {} }
  const data = value as Partial<MapGroups>
  if (!Array.isArray(data.groups)) return { groups: [], assignments: {} }
  const ids = new Set<string>(),
    names = new Set<string>(),
    groups: MapGroup[] = []
  for (const item of data.groups) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Partial<MapGroup>,
      id = raw.id,
      name = typeof raw.name === 'string' ? cleanMapGroupName(raw.name) : ''
    if (
      !safeId(id) ||
      !name ||
      name.length > MAP_GROUP_NAME_LIMIT ||
      ids.has(id) ||
      names.has(mapGroupNameKey(name))
    )
      continue
    ids.add(id)
    names.add(mapGroupNameKey(name))
    groups.push({
      id,
      name,
      order:
        typeof raw.order === 'number' && Number.isFinite(raw.order) ? raw.order : groups.length,
    })
    if (groups.length >= MAP_GROUPS_LIMIT) break
  }
  groups.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
  const normalized = groups.map((group, index) => ({ ...group, order: index }))
  const assignments: Record<string, string> = {}
  if (data.assignments && typeof data.assignments === 'object' && !Array.isArray(data.assignments))
    for (const [mapId, groupId] of Object.entries(data.assignments))
      if (
        safeId(mapId) &&
        typeof groupId === 'string' &&
        ids.has(groupId) &&
        (!maps || own(maps, mapId))
      )
        assignments[mapId] = groupId
  return { groups: normalized, assignments }
}

export function validateMapGroups(value: MapGroups | undefined, maps: Record<string, unknown>) {
  if (value === undefined) return
  assert(value && typeof value === 'object' && !Array.isArray(value), '分组数据不合法')
  assert(Array.isArray(value.groups) && value.groups.length <= MAP_GROUPS_LIMIT, '分组数量不合法')
  const ids = new Set<string>(),
    names = new Set<string>()
  for (const group of value.groups) {
    assert(
      group &&
        typeof group === 'object' &&
        safeId(group.id) &&
        typeof group.name === 'string' &&
        group.name.length > 0 &&
        group.name.length <= MAP_GROUP_NAME_LIMIT &&
        cleanMapGroupName(group.name) === group.name &&
        mapGroupNameKey(group.name) === group.name.normalize('NFC').toLocaleLowerCase() &&
        Number.isFinite(group.order),
      '分组数据不合法',
    )
    const key = mapGroupNameKey(group.name)
    assert(!ids.has(group.id) && !names.has(key), '分组数据不合法')
    ids.add(group.id)
    names.add(key)
  }
  assert(
    value.assignments && typeof value.assignments === 'object' && !Array.isArray(value.assignments),
    '分组归属不合法',
  )
  for (const [mapId, groupId] of Object.entries(value.assignments))
    assert(
      safeId(mapId) && typeof groupId === 'string' && ids.has(groupId) && own(maps, mapId),
      '分组归属不合法',
    )
}

const currentMapGroups = (space: Space): MapGroups =>
  space.mapGroups ?? { groups: [], assignments: {} }

export function setSpaceMapGroups(space: Space, value: MapGroups | undefined): Space {
  const normalized = normalizeMapGroups(value, space.maps)
  if (!normalized.groups.length && !Object.keys(normalized.assignments).length) {
    const next = { ...space }
    delete next.mapGroups
    return next
  }
  return { ...space, mapGroups: normalized }
}

export function addMapGroup(
  space: Space,
  input: string,
  id = `group-${crypto.randomUUID()}`,
): Space {
  const name = cleanMapGroupName(input)
  assert(name.length > 0, '分组名称不能为空')
  assert(name.length <= MAP_GROUP_NAME_LIMIT, `分组名称不能超过 ${MAP_GROUP_NAME_LIMIT} 个字符`)
  assert(safeId(id), '分组标识不合法')
  const current = currentMapGroups(space)
  assert(current.groups.length < MAP_GROUPS_LIMIT, `最多支持 ${MAP_GROUPS_LIMIT} 个分组`)
  assert(
    !current.groups.some((group) => mapGroupNameKey(group.name) === mapGroupNameKey(name)),
    '分组名称已存在',
  )
  assert(!current.groups.some((group) => group.id === id), '分组标识已存在')
  return {
    ...space,
    mapGroups: {
      groups: [...current.groups, { id, name, order: current.groups.length }],
      assignments: { ...current.assignments },
    },
  }
}

export function renameMapGroup(space: Space, id: string, input: string): Space {
  const current = currentMapGroups(space)
  assert(
    current.groups.some((group) => group.id === id),
    '分组不存在',
  )
  const name = cleanMapGroupName(input)
  assert(name.length > 0, '分组名称不能为空')
  assert(name.length <= MAP_GROUP_NAME_LIMIT, `分组名称不能超过 ${MAP_GROUP_NAME_LIMIT} 个字符`)
  assert(
    !current.groups.some(
      (group) => group.id !== id && mapGroupNameKey(group.name) === mapGroupNameKey(name),
    ),
    '分组名称已存在',
  )
  return {
    ...space,
    mapGroups: {
      groups: current.groups.map((group) => (group.id === id ? { ...group, name } : group)),
      assignments: { ...current.assignments },
    },
  }
}

export function moveMapToGroup(space: Space, mapId: string, groupId: string | null): Space {
  assert(own(space.maps, mapId), '脑图不存在')
  const current = currentMapGroups(space)
  if (groupId !== null)
    assert(
      current.groups.some((group) => group.id === groupId),
      '分组不存在',
    )
  const assignments = { ...current.assignments }
  if (groupId) assignments[mapId] = groupId
  else delete assignments[mapId]
  if (!current.groups.length && !Object.keys(assignments).length) {
    const next = { ...space }
    delete next.mapGroups
    return next
  }
  return { ...space, mapGroups: { groups: current.groups, assignments } }
}

export function removeMapGroupAssignment(space: Space, mapId: string) {
  if (!space.mapGroups || !own(space.mapGroups.assignments, mapId)) return
  const assignments = { ...space.mapGroups.assignments }
  delete assignments[mapId]
  space.mapGroups = { groups: space.mapGroups.groups, assignments }
}
