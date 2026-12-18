import { describe, expect, it } from 'vitest'
import { addMapGroup, moveMapToGroup, renameMapGroup } from '../../src/domain/map-groups'
import { emptySpace, SPACE_SCOPE, type Space } from '../../src/domain/types'
import {
  filterClientChanges,
  mergeOperation,
  newServerState,
  spaceForClient,
  validateOperation,
} from '../../src/sync/protocol'
import { first, operation, seed } from '../helpers'

function withGroups() {
  const space = seed()
  return moveMapToGroup(addMapGroup(space, '工作', 'group-a'), first(space).id, 'group-a')
}

describe('分组同步协议', () => {
  it('分组字段经操作合并、持久化到服务端状态并被其他设备拉取', () => {
    const before = seed(),
      after = withGroups(),
      initial = mergeOperation(newServerState(), operation(emptySpace(), before), 1000)
    const op = operation(before, after, 'A', 2000, 1, initial.state.seq)
    expect(validateOperation(op)).toBe(true)
    const merged = mergeOperation(initial.state, op, 3000)
    expect(merged.result.status).toBe('accepted')
    expect(merged.state.space.mapGroups).toEqual(after.mapGroups)
    const renamed = renameMapGroup(after, 'group-a', '项目')
    const next = mergeOperation(
      merged.state,
      operation(after, renamed, 'B', 4000, 1, merged.state.seq),
      5000,
    )
    expect(next.result.status).toBe('accepted')
    expect(next.state.space.mapGroups!.groups[0].name).toBe('项目')
  })

  it('分组字段只允许空间作用域且旧客户端增量会过滤', () => {
    const space = withGroups(),
      op = operation(seed(), space)
    expect(
      validateOperation({
        ...op,
        changes: [
          { mapId: first(seed()).id, field: '$mapGroups', before: null, after: space.mapGroups },
        ],
      }),
    ).toBe(false)
    const changes = [
      { mapId: SPACE_SCOPE, field: '$mapGroups', before: null, after: space.mapGroups },
      { mapId: first(space).id, field: 'title', before: '旧', after: '新' },
    ]
    expect(filterClientChanges(changes)).toEqual([changes[1]])
    expect(filterClientChanges(changes, { mapGroups: true })).toEqual(changes)
    const stripped = spaceForClient(space, { mapGroups: false })
    expect(stripped).not.toHaveProperty('mapGroups')
    expect(spaceForClient(space, { mapGroups: true })).toHaveProperty('mapGroups')
  })

  it('旧客户端修改脑图字段不会覆盖已有分组', () => {
    const before = seed(),
      initial = mergeOperation(newServerState(), operation(emptySpace(), before), 1000),
      grouped = withGroups(),
      groupOp = operation(before, grouped, 'A', 2000, 1, initial.state.seq),
      state = mergeOperation(initial.state, groupOp, 3000).state,
      oldSpace: Space = { ...grouped, mapGroups: undefined },
      edited = structuredClone(oldSpace)
    first(edited).title = '新名称'
    first(edited).nodes[first(edited).rootId].text = '新名称'
    const oldOp = operation(oldSpace, edited, 'B', 4000, 1, state.seq)
    const merged = mergeOperation(state, oldOp, 5000)
    expect(merged.result.status).toBe('accepted')
    expect(first(merged.state.space).title).toBe('新名称')
    expect(merged.state.space.mapGroups).toEqual(grouped.mapGroups)
  })
})
