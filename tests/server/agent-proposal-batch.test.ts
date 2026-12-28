import { describe, expect, it } from 'vitest'
import { ServerDatabase } from '../../server/database'
import { PersonalSpace } from '../../server/space'
import { loadState } from '../../shared/state'
import { createMap, makeNode } from '../../src/domain/model'
import { emptySpace, type Space } from '../../src/domain/types'
import { operation } from '../helpers'
import {
  applyProposal,
  conflicts,
  normalizeOps,
  type ProposalOp,
} from '../../server/agent/proposals'

const A = 'a'
const G = 'g'
const B = 'b'
const C = 'c'

function seedSpace() {
  const before = emptySpace()
  let sequence = 0
  const space: Space = createMap(before, '组合审计', {
    now: 1000,
    id: () => (sequence++ === 0 ? 'audit-map' : 'audit-root'),
  })
  const mapId = Object.keys(space.maps)[0]
  const map = space.maps[mapId]
  space.maps[mapId] = {
    ...map,
    nodes: {
      ...map.nodes,
      [A]: makeNode(A, map.rootId, 'A', 0),
      [B]: makeNode(B, map.rootId, 'B', 1),
      [C]: makeNode(C, map.rootId, 'C', 2),
      [G]: makeNode(G, A, 'G', 0),
    },
  }
  return { before, space, mapId, rootId: map.rootId }
}

function fresh() {
  const seed = seedSpace()
  const db = new ServerDatabase(':memory:')
  const ps = new PersonalSpace(db)
  const synced = ps.sync(0, [operation(seed.before, seed.space, 'audit-seed', 1000)], Date.now())
  if (synced.results[0]?.status !== 'accepted') throw new Error('种子数据未写入')
  return { db, ps, state: loadState(db.sql), mapId: seed.mapId, rootId: seed.rootId }
}

const childIds = (space: Space, mapId: string, parentId: string) =>
  Object.values(space.maps[mapId].nodes)
    .filter((node) => node.parentId === parentId)
    .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
    .map((node) => node.id)

function candidateOps() {
  const { db, state, mapId, rootId } = fresh()
  db.close()
  const map = state.space.maps[mapId]
  const ops: { op: Record<string, unknown>; label: string }[] = []
  for (const id of [A, B, C, G]) {
    ops.push({ op: { type: 'text', nodeId: id, text: `改-${id}` }, label: `text:${id}` })
    ops.push({ op: { type: 'delete', nodeId: id }, label: `delete:${id}` })
    ops.push({
      op: { type: 'marker', nodeId: id, category: 'priority', value: '1' },
      label: `marker:${id}`,
    })
  }
  for (const parent of [rootId, A, B, C, G]) {
    ops.push({
      op: { type: 'add', parentId: parent, text: '新' },
      label: `add:${parent}`,
    })
  }
  for (const nodeId of [A, B, C, G]) {
    const node = map.nodes[nodeId]
    for (const parentId of [rootId, A, B, C, G]) {
      if (parentId === nodeId) continue
      const siblings = childIds(state.space, mapId, parentId).filter(
        (id) => parentId !== node.parentId || id !== nodeId,
      )
      for (let index = 0; index <= siblings.length; index++) {
        if (parentId === node.parentId && index === siblings.indexOf(nodeId)) continue
        ops.push({
          op: { type: 'move', nodeId, parentId, index },
          label: `move:${nodeId}->${parentId}@${index}`,
        })
      }
    }
  }
  return { ops, state, mapId }
}

describe('提案同批操作的顺序一致性', () => {
  it('44×44 组合：创建校验接受的同批操作均能通过重检并应用，且同级 order 不重复', () => {
    const { ops, state, mapId } = candidateOps()
    const applyFailures: string[] = []
    const orderDuplicates: string[] = []
    const preConflicts: string[] = []
    let accepted = 0
    let normalizeRejected = 0
    for (const first of ops) {
      for (const second of ops) {
        let normalized: ProposalOp[]
        try {
          normalized = normalizeOps(state, mapId, [first.op, second.op]).ops
        } catch {
          normalizeRejected++
          continue
        }
        accepted++
        const instance = fresh()
        try {
          const conflict = conflicts(instance.state, { mapId, ops: normalized })
          if (conflict) {
            preConflicts.push(`${first.label} + ${second.label}: ${conflict}`)
            continue
          }
          const applied = applyProposal({
            space: instance.ps,
            seq: instance.state.seq,
            proposal: { mapId },
            ops: normalized,
            now: Date.now(),
          })
          if (!applied.ok) {
            applyFailures.push(`${first.label} + ${second.label}: ${applied.reason}`)
            continue
          }
          const after = loadState(instance.db.sql).space.maps[mapId]
          const seen = new Set<string>()
          for (const node of Object.values(after.nodes)) {
            if (node.parentId === null) continue
            const key = `${node.parentId}/${node.order}`
            if (seen.has(key)) {
              orderDuplicates.push(`${first.label} + ${second.label}: ${key}`)
              break
            }
            seen.add(key)
          }
        } finally {
          instance.db.close()
        }
      }
    }
    expect(accepted).toBeGreaterThan(0)
    expect(normalizeRejected).toBeGreaterThan(0)
    expect(preConflicts).toEqual([])
    expect(applyFailures).toEqual([])
    expect(orderDuplicates).toEqual([])
  })
})
