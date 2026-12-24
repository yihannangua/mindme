import { describe, expect, it } from 'vitest'
import { buildContext, normalizeContextSelection } from '../../server/ai/context'
import { newServerState, type ServerState } from '../../src/sync/protocol'
import { createMap, makeNode } from '../../src/domain/model'
import { emptySpace, type MindMap, type Space } from '../../src/domain/types'
import { ctx } from '../helpers'

function stateWithMap(): { state: ServerState; map: MindMap } {
  let space: Space = createMap(emptySpace(), '项目总览', ctx(1000))
  const map = Object.values(space.maps)[0]
  const add = (id: string, parentId: string | null, text: string, order: number) => {
    space.maps[map.id].nodes[id] = makeNode(id, parentId, text, order)
  }
  add('a', map.rootId, '预算', 0)
  add('a1', 'a', '差旅', 0)
  add('a2', 'a', '人力', 1)
  add('b', map.rootId, '计划', 1)
  add('b1', 'b', '里程碑', 0)
  add('c', map.rootId, '归档', 2)
  const state = newServerState()
  state.space = space
  state.seq = 42
  return { state, map: state.space.maps[map.id] }
}

const budget = {
  budgetTokens: 5000,
  contextWindow: 8192,
  contextWindowKnown: true,
  maxOutputTokens: 1024,
}

function selection(mapId: string, overrides: Record<string, unknown> = {}) {
  return {
    mapId,
    primaryNodeIds: ['a'],
    includeAncestors: false,
    extraNodeIds: [],
    includeWholeMap: false,
    ...overrides,
  }
}

describe('上下文选择校验', () => {
  it('只接受合法字段并去重，数量或 id 非法则拒绝', () => {
    const raw = selection('map-1', { primaryNodeIds: ['a', 'a'], includeAncestors: 'yes' })
    const normalized = normalizeContextSelection(raw)
    expect(normalized.primaryNodeIds).toEqual(['a'])
    expect(normalized.includeAncestors).toBe(false)
    expect(() => normalizeContextSelection(null)).toThrow()
    expect(() => normalizeContextSelection({ ...raw, mapId: '../x' })).toThrow()
    expect(() => normalizeContextSelection({ ...raw, primaryNodeIds: ['a', 3] })).toThrow()
    expect(() => normalizeContextSelection({ ...raw, extraNodeIds: 'a' })).toThrow()
  })
})

describe('服务端上下文构建', () => {
  it('默认只取所选节点及其子树，不读其他分支', () => {
    const { state, map } = stateWithMap()
    const built = buildContext(state, selection(map.id), budget)
    expect(built.preview.nodeCount).toBe(3)
    expect(built.preview.totalNodes).toBe(3)
    expect(built.preview.includesWholeMap).toBe(false)
    expect(built.preview.truncated).toBe(false)
    expect(built.preview.seq).toBe(42)
    expect(built.preview.mapTitle).toBe('项目总览')
    expect(Object.values(built.aliases)).toEqual(['a', 'a1', 'a2'])
    expect(built.text).toContain('[n1] 预算')
    expect(built.text).toContain('  [n2] 差旅')
    expect(built.text).toContain('  [n3] 人力')
    expect(built.text).not.toContain('里程碑')
    expect(built.text).not.toContain('归档')
    expect(built.complete).toBe(true)
    expect(map.id).toBe(built.preview.mapId)
  })

  it('可显式加入上级路径、其他分支与整图', () => {
    const { state, map } = stateWithMap()
    const ancestors = buildContext(state, selection(map.id, { includeAncestors: true }), budget)
    expect(ancestors.preview.nodeCount).toBe(4)
    expect(ancestors.text).toContain('[n1] 项目总览')
    expect(ancestors.text).toContain('  [n2] 预算')

    const extra = buildContext(state, selection(map.id, { extraNodeIds: ['b'] }), budget)
    expect(extra.preview.nodeCount).toBe(5)
    expect(Object.values(extra.aliases)).toEqual(['a', 'a1', 'a2', 'b', 'b1'])
    expect(extra.text).toContain('[n4] 计划')
    expect(extra.text).toContain('  [n5] 里程碑')
    expect(extra.text).not.toContain('归档')

    const whole = buildContext(
      state,
      {
        mapId: map.id,
        primaryNodeIds: [],
        includeAncestors: false,
        extraNodeIds: [],
        includeWholeMap: true,
      },
      budget,
    )
    expect(whole.preview.nodeCount).toBe(7)
    expect(whole.preview.includesWholeMap).toBe(true)
    expect(whole.text).toContain('归档')
    expect(Object.values(whole.aliases)).toContain(state.space.maps[map.id].rootId)
  })

  it('拒绝跨脑图节点、回收站脑图与不存在的节点', () => {
    const { state, map } = stateWithMap()
    const other = createMap(state.space, '另一个脑图', ctx(2000))
    const otherMap = Object.values(other.maps).find((candidate) => candidate.id !== map.id)!
    state.space = other
    expect(() =>
      buildContext(state, selection(map.id, { primaryNodeIds: [otherMap.rootId] }), budget),
    ).toThrow('不属于当前脑图')
    state.space.maps[map.id].deletedAt = 1234
    expect(() => buildContext(state, selection(map.id), budget)).toThrow('回收站')
    state.space.maps[map.id].deletedAt = null
    expect(() =>
      buildContext(state, selection(map.id, { primaryNodeIds: ['missing'] }), budget),
    ).toThrow('不属于当前脑图')
  })

  it('超预算时明示截断与省略量，并标记上下文不完整', () => {
    const { state, map } = stateWithMap()
    const built = buildContext(state, selection(map.id, { includeWholeMap: true }), {
      ...budget,
      budgetTokens: 70,
    })
    expect(built.preview.truncated).toBe(true)
    expect(built.complete).toBe(false)
    expect(built.preview.nodeCount).toBeLessThan(built.preview.totalNodes)
    expect(built.preview.omittedNodes).toBe(built.preview.totalNodes - built.preview.nodeCount)
    expect(built.preview.omittedChars).toBeGreaterThan(0)
    expect(built.text).toContain('内容不完整')
    expect(built.text).toContain('不得声称已读全图')
    expect(built.preview.estimatedContextTokens).toBeLessThanOrEqual(70)
  })

  it('单个超长节点文字会被裁剪并明示省略', () => {
    const { state, map } = stateWithMap()
    state.space.maps[map.id].nodes.a.text = '很长的文字'.repeat(500)
    const built = buildContext(state, selection(map.id), { ...budget, budgetTokens: 260 })
    expect(built.preview.truncated).toBe(true)
    expect(built.text).toContain('…')
    expect(built.preview.nodeCount).toBe(1)
    expect(built.preview.omittedNodes).toBe(2)
    expect(built.text).toContain('内容不完整')
  })

  it('expectedSeq 过期时把 stale 标记出来（不自动当作已确认）', () => {
    const { state, map } = stateWithMap()
    expect(
      buildContext(state, selection(map.id), { ...budget, expectedSeq: 42 }).preview.stale,
    ).toBe(false)
    expect(
      buildContext(state, selection(map.id), { ...budget, expectedSeq: 41 }).preview.stale,
    ).toBe(true)
  })

  it('空选区只给标题行，不是整图', () => {
    const { state, map } = stateWithMap()
    const built = buildContext(
      state,
      {
        mapId: map.id,
        primaryNodeIds: [],
        includeAncestors: false,
        extraNodeIds: [],
        includeWholeMap: false,
      },
      budget,
    )
    expect(built.preview.nodeCount).toBe(0)
    expect(built.text).not.toContain('归档')
    expect(built.preview.includesWholeMap).toBe(false)
  })
})
