import { describe, expect, it } from 'vitest'
import { defaultSelectionForMap } from '../../src/ai/context'
import { createMap, makeNode } from '../../src/domain/model'
import { emptySpace } from '../../src/domain/types'
import { ctx } from '../helpers'

describe('内置 Agent 默认选区', () => {
  it('没有有效选区时回退当前脑图的根节点及其子节点；有选区时只使用选区', () => {
    const space = createMap(emptySpace(), '根节点回退', ctx(1))
    const map = Object.values(space.maps)[0]!
    map.nodes['child'] = makeNode('child', map.rootId, '子节点', 1)

    const fromEmpty = defaultSelectionForMap(map, [])
    expect(fromEmpty).toEqual({
      mapId: map.id,
      primaryNodeIds: [map.rootId],
      includeAncestors: false,
      extraNodeIds: [],
      includeWholeMap: false,
    })
    expect(defaultSelectionForMap(map, ['missing']).primaryNodeIds).toEqual([map.rootId])
    expect(defaultSelectionForMap(map, ['child']).primaryNodeIds).toEqual(['child'])
    expect(defaultSelectionForMap(map, ['child', 'missing']).primaryNodeIds).toEqual(['child'])
  })
})
