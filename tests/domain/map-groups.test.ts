import { describe, expect, it } from 'vitest'
import { execute } from '../../src/domain/commands'
import {
  addMapGroup,
  moveMapToGroup,
  normalizeMapGroups,
  renameMapGroup,
  validateMapGroups,
} from '../../src/domain/map-groups'
import { validateSpace } from '../../src/domain/model'
import { applyChanges, diffSpace, readField } from '../../src/domain/operations'
import { SPACE_SCOPE } from '../../src/domain/types'
import { ctx, first, seed } from '../helpers'

describe('脑图分组领域模型', () => {
  it('新建、重命名和移动分组保留约束', () => {
    const space = seed()
    const next = addMapGroup(space, ' 工作 ', 'group-a')
    expect(next.mapGroups).toEqual({
      groups: [{ id: 'group-a', name: '工作', order: 0 }],
      assignments: {},
    })
    expect(() => addMapGroup(next, '工作')).toThrow('分组名称已存在')
    expect(() => addMapGroup(next, '   ')).toThrow('分组名称不能为空')
    const renamed = renameMapGroup(next, 'group-a', '项目')
    expect(renamed.mapGroups?.groups[0].name).toBe('项目')
    const moved = moveMapToGroup(renamed, first(space).id, 'group-a')
    expect(moved.mapGroups?.assignments[first(space).id]).toBe('group-a')
    expect(moveMapToGroup(moved, first(space).id, null).mapGroups?.assignments).toEqual({})
  })

  it('变更产生空间级字段并可应用和读取', () => {
    const space = seed()
    const next = addMapGroup(space, '工作', 'group-a')
    expect(diffSpace(space, next)).toEqual([
      {
        mapId: SPACE_SCOPE,
        field: '$mapGroups',
        before: null,
        after: next.mapGroups,
      },
    ])
    expect(readField(next, { mapId: SPACE_SCOPE, field: '$mapGroups' })).toEqual(next.mapGroups)
    expect(applyChanges(space, diffSpace(space, next), 2000).mapGroups).toEqual(next.mapGroups)
  })

  it('校验分组及归属，永久删除脑图清理归属', () => {
    const space = seed()
    const mapId = first(space).id
    const next = moveMapToGroup(addMapGroup(space, '工作', 'group-a'), mapId, 'group-a')
    expect(() => validateSpace(next)).not.toThrow()
    expect(() =>
      validateSpace({
        ...next,
        mapGroups: { groups: next.mapGroups!.groups, assignments: { missing: 'group-a' } },
      }),
    ).toThrow('分组归属不合法')
    const trashed = execute(next, mapId, { type: 'trash' }, ctx(3000)).space
    expect(trashed.mapGroups?.assignments[mapId]).toBe('group-a')
    const purged = execute(trashed, mapId, { type: 'purge' }, ctx(4000)).space
    expect(purged.mapGroups?.assignments[mapId]).toBeUndefined()
  })

  it('规范化非法或未知引用数据', () => {
    expect(
      normalizeMapGroups(
        {
          groups: [
            { id: 'group-a', name: '工作', order: 1 },
            { id: 'group-b', name: '工作', order: 2 },
            { id: 'group-c', name: '生活', order: 0 },
          ],
          assignments: { map1: 'group-a', map2: 'missing' },
        },
        { map1: {} },
      ),
    ).toEqual({
      groups: [
        { id: 'group-c', name: '生活', order: 0 },
        { id: 'group-a', name: '工作', order: 1 },
      ],
      assignments: { map1: 'group-a' },
    })
    expect(() =>
      validateMapGroups(
        { groups: [{ id: 'group-a', name: ' 工作 ', order: 0 }], assignments: {} },
        {},
      ),
    ).toThrow('分组数据不合法')
  })
})
