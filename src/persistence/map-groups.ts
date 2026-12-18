import { normalizeMapGroups } from '../domain/map-groups'
import type { MapGroup, MapGroups } from '../domain/types'

export interface LocalMapGroup extends MapGroup {
  collapsed: boolean
}

export interface MapGroupState {
  version: 1
  groups: LocalMapGroup[]
  assignments: Record<string, string>
}

export interface LegacyMapGroups {
  mapGroups: MapGroups
  collapsed: Record<string, boolean>
}

type StorageAccess = () => Pick<Storage, 'getItem' | 'setItem'>
const legacyKey = 'mindme.map-groups.v1'
const uiKey = 'mindme.map-groups.ui.v1'
const migratedKey = 'mindme.map-groups.migrated.v1'

const normalizeCollapsed = (value: unknown): Record<string, boolean> => {
  const result: Record<string, boolean> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  for (const [id, collapsed] of Object.entries(value as Record<string, unknown>))
    if (id && id !== '__proto__' && collapsed === true) result[id] = true
  return result
}

export class MapGroupStorage {
  constructor(private storage: StorageAccess = () => window.localStorage) {}

  private read(key: string): unknown {
    try {
      const raw = this.storage().getItem(key)
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
  }

  loadCollapsed(): Record<string, boolean> {
    const value = this.read(uiKey) as { collapsed?: unknown } | null
    if (value && typeof value === 'object') return normalizeCollapsed(value.collapsed)
    return this.legacyData()?.collapsed ?? {}
  }

  toggleCollapsed(groupId: string): Record<string, boolean> {
    const current = this.loadCollapsed()
    const next = { ...current }
    if (next[groupId]) delete next[groupId]
    else next[groupId] = true
    try {
      this.storage().setItem(uiKey, JSON.stringify({ version: 1, collapsed: next }))
    } catch {
      // 本机存储不可用时仍保留本次页面内的折叠状态。
    }
    return next
  }

  legacyData(): LegacyMapGroups | null {
    const value = this.read(legacyKey) as {
      version?: unknown
      groups?: unknown
      assignments?: unknown
    } | null
    if (!value || value.version !== 1 || !Array.isArray(value.groups)) return null
    const mapGroups = normalizeMapGroups({
      groups: value.groups,
      assignments: value.assignments,
    })
    if (!mapGroups.groups.length) return null
    const validIds = new Set(mapGroups.groups.map((group) => group.id))
    const collapsed: Record<string, boolean> = {}
    for (const item of value.groups)
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as { id?: unknown }).id === 'string' &&
        validIds.has((item as { id: string }).id) &&
        (item as { collapsed?: unknown }).collapsed === true
      )
        collapsed[(item as { id: string }).id] = true
    return { mapGroups, collapsed }
  }

  legacyMigrated(): boolean {
    try {
      return this.storage().getItem(migratedKey) === '1'
    } catch {
      return false
    }
  }

  markLegacyMigrated() {
    try {
      this.storage().setItem(migratedKey, '1')
    } catch {
      // 存储不可用时下次打开仍会检查旧数据；迁移后的空间字段优先。
    }
  }

  view(mapGroups: MapGroups | undefined, collapsed: Record<string, boolean>): MapGroupState {
    const normalized = normalizeMapGroups(mapGroups)
    return {
      version: 1,
      groups: normalized.groups.map((group) => ({
        ...group,
        collapsed: collapsed[group.id] === true,
      })),
      assignments: normalized.assignments,
    }
  }
}

export const mapGroupStorage = new MapGroupStorage()

export const groupIdForMap = (state: MapGroupState, mapId: string) =>
  state.groups.some((group) => group.id === state.assignments[mapId])
    ? state.assignments[mapId]
    : null
