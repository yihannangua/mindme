import { describe, expect, it } from 'vitest'
import { MapGroupStorage } from '../../src/persistence/map-groups'

const backend = (initial: Record<string, string> = {}) => {
  const values = new Map<string, string>(Object.entries(initial))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  }
}

describe('脑图分组本机折叠与旧数据迁移', () => {
  it('合并同步分组和本机折叠状态，折叠只写入本机偏好', () => {
    const storage = backend()
    const store = new MapGroupStorage(() => storage)
    const view = store.view(
      {
        groups: [{ id: 'group-a', name: '工作', order: 0 }],
        assignments: { 'map-1': 'group-a' },
      },
      store.loadCollapsed(),
    )
    expect(view).toEqual({
      version: 1,
      groups: [{ id: 'group-a', name: '工作', order: 0, collapsed: false }],
      assignments: { 'map-1': 'group-a' },
    })
    expect(store.toggleCollapsed('group-a')).toEqual({ 'group-a': true })
    const restored = new MapGroupStorage(() => storage)
    expect(restored.loadCollapsed()).toEqual({ 'group-a': true })
    expect(
      restored.view(
        view.groups.length ? { groups: view.groups, assignments: view.assignments } : undefined,
        restored.loadCollapsed(),
      ).groups[0].collapsed,
    ).toBe(true)
  })

  it('读取旧 localStorage 分组并保留折叠，迁移标记可重复读取', () => {
    const storage = backend({
      'mindme.map-groups.v1': JSON.stringify({
        version: 1,
        groups: [
          { id: 'group-a', name: ' 工作 ', order: 1, collapsed: true },
          { id: 'group-b', name: '生活', order: 0, collapsed: false },
        ],
        assignments: { 'map-1': 'group-a', 'map-2': 'missing' },
      }),
    })
    const store = new MapGroupStorage(() => storage)
    const legacy = store.legacyData()
    expect(legacy?.mapGroups).toEqual({
      groups: [
        { id: 'group-b', name: '生活', order: 0 },
        { id: 'group-a', name: '工作', order: 1 },
      ],
      assignments: { 'map-1': 'group-a' },
    })
    expect(legacy?.collapsed).toEqual({ 'group-a': true })
    expect(store.loadCollapsed()).toEqual({ 'group-a': true })
    expect(store.legacyMigrated()).toBe(false)
    store.markLegacyMigrated()
    expect(new MapGroupStorage(() => storage).legacyMigrated()).toBe(true)
  })

  it('损坏旧数据回退为空，存储不可用时仍可返回当前视图', () => {
    expect(
      new MapGroupStorage(() => backend({ 'mindme.map-groups.v1': '{bad' })).legacyData(),
    ).toBeNull()
    const store = new MapGroupStorage(() => ({
      getItem: () => {
        throw new Error('存储被禁用')
      },
      setItem: () => {
        throw new Error('存储额度不足')
      },
    }))
    expect(store.loadCollapsed()).toEqual({})
    expect(() => store.toggleCollapsed('group-a')).not.toThrow()
    expect(
      store.view(
        { groups: [{ id: 'group-a', name: '工作', order: 0 }], assignments: {} },
        store.loadCollapsed(),
      ).groups[0].collapsed,
    ).toBe(false)
  })
})
