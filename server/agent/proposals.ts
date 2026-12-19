import { makeNode } from '../../src/domain/model'
import {
  safeId,
  type Change,
  type MapContent,
  type MindMap,
  type Operation,
} from '../../src/domain/types'
import { loadState } from '../../shared/state'
import type { ServerState } from '../../src/sync/protocol'
import type { PersonalSpace } from '../space'
import type { AgentProposalRecord } from './store'

/** 提案只允许新增节点与修改文字；删除、移动和层级重组不在范围内。 */
export const PROPOSAL_LIMITS = {
  ops: 100,
  text: 2000,
  summary: 200,
  ttlMs: 24 * 3600 * 1000,
  pendingPerConnection: 20,
} as const

export type ProposalErrorCode = 'invalid' | 'not_found' | 'conflict' | 'too_large'

export class ProposalError extends Error {
  constructor(
    readonly code: ProposalErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ProposalError'
  }
}

export interface NodePathEntry {
  id: string
  text: string
}

export interface AddProposalOp {
  type: 'add'
  parentId: string
  text: string
  /** 创建提案时的父节点文字，用于判断必要上下文是否变化。 */
  parentText: string
  path: NodePathEntry[]
}

export interface TextProposalOp {
  type: 'text'
  nodeId: string
  text: string
  /** 创建提案时的原文字，应用前必须保持不变。 */
  before: string
  path: NodePathEntry[]
}

export type ProposalOp = AddProposalOp | TextProposalOp

function invalid(message: string): never {
  throw new ProposalError('invalid', message)
}

export const mapContent = (map: MindMap): MapContent => ({
  id: map.id,
  title: map.title,
  rootId: map.rootId,
  nodes: structuredClone(map.nodes),
  deletedAt: map.deletedAt,
})

export function nodePath(map: MindMap, nodeId: string): NodePathEntry[] {
  const path: NodePathEntry[] = []
  let current: MindMap['nodes'][string] | undefined = map.nodes[nodeId]
  const seen = new Set<string>()
  while (current && path.length < 32 && !seen.has(current.id)) {
    seen.add(current.id)
    path.push({ id: current.id, text: current.text })
    current = current.parentId ? map.nodes[current.parentId] : undefined
  }
  return path.reverse()
}

const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const cleanText = (value: unknown, label: string) => {
  if (typeof value !== 'string') invalid(`${label}必须是文字`)
  const text = value.trim()
  if (!text) invalid(`${label}不能为空`)
  if (text.length > PROPOSAL_LIMITS.text) invalid(`${label}超过 ${PROPOSAL_LIMITS.text} 字上限`)
  return text
}

/**
 * 校验提案操作并记录必要上下文（父节点文字、原文字、路径）。
 * 只基于当前服务端已同步状态，不信任调用方给出的 before/after。
 */
export function normalizeOps(
  state: ServerState,
  mapId: string,
  raw: unknown,
): { map: MindMap; ops: ProposalOp[] } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > PROPOSAL_LIMITS.ops)
    invalid(`提案需包含 1–${PROPOSAL_LIMITS.ops} 项操作`)
  const map = state.space.maps[mapId]
  if (!map || map.deletedAt !== null) throw new ProposalError('not_found', '目标脑图不存在或不可见')
  const seen = new Set<string>()
  const ops: ProposalOp[] = []
  for (const item of raw) {
    if (!plainObject(item)) invalid('提案操作格式不合法')
    for (const key of Object.keys(item))
      if (!['type', 'parentId', 'nodeId', 'text'].includes(key)) invalid('提案操作包含未知字段')
    const text = cleanText(item.text, '节点文字')
    if (item.type === 'add') {
      if (!safeId(item.parentId)) invalid('父节点标识不合法')
      const parent = map.nodes[item.parentId]
      if (!parent) throw new ProposalError('not_found', '目标父节点不存在或不可见')
      if (seen.has(`add:${item.parentId}:${text}`)) invalid('提案包含重复的新增节点')
      seen.add(`add:${item.parentId}:${text}`)
      ops.push({
        type: 'add',
        parentId: parent.id,
        text,
        parentText: parent.text,
        path: nodePath(map, parent.id),
      })
      continue
    }
    if (item.type !== 'text') invalid('只允许新增节点或修改文字')
    if (!safeId(item.nodeId)) invalid('节点标识不合法')
    const node = map.nodes[item.nodeId]
    if (!node) throw new ProposalError('not_found', '目标节点不存在或不可见')
    if (seen.has(`text:${node.id}`)) invalid('同一节点不能在提案中重复修改')
    if (node.text.trim() === text) invalid('修改后的文字与原文字相同')
    seen.add(`text:${node.id}`)
    ops.push({
      type: 'text',
      nodeId: node.id,
      text,
      before: node.text,
      path: nodePath(map, node.id),
    })
  }
  return { map, ops }
}

const beforeOf = (proposal: AgentProposalRecord, op: ProposalOp) => {
  const stored = proposal.ops.find((candidate) =>
    op.type === 'text'
      ? candidate.type === 'text' && candidate.nodeId === op.nodeId
      : candidate.type === 'add' &&
        candidate.parentId === op.parentId &&
        candidate.text === op.text,
  )
  return stored
}

/**
 * 应用前重检：目标脑图、目标节点与必要上下文（父节点文字、原文字）必须与提案时一致。
 * 不因脑图其它位置的无关变化一律阻止。
 */
export function conflicts(state: ServerState, proposal: AgentProposalRecord): string | null {
  const map = state.space.maps[proposal.mapId]
  if (!map || map.deletedAt !== null) return '目标脑图已不存在或已移入回收站'
  for (const op of proposal.ops) {
    const stored = beforeOf(proposal, op)
    if (op.type === 'text') {
      const node = map.nodes[op.nodeId]
      if (!node) return '目标节点已不存在'
      const expected = stored && stored.type === 'text' ? stored.before : op.before
      if (node.text !== expected) return '目标节点文字已被修改'
      continue
    }
    const parent = map.nodes[op.parentId]
    if (!parent) return '目标父节点已不存在'
    if (parent.text !== op.parentText) return '目标父节点文字已被修改'
  }
  return null
}

/**
 * 单条 Operation 内完成历史快照与全部写入，保证整份应用或全部停止。
 * 复用现有同步合并逻辑，因此版本号、增量与其它设备广播保持一致。
 */
export function applyProposal(input: {
  space: PersonalSpace
  seq: number
  proposal: AgentProposalRecord
  ops: ProposalOp[]
  now: number
}): { ok: true; seq: number } | { ok: false; reason: string } {
  const state = loadState(input.space.database.sql)
  const map = state.space.maps[input.proposal.mapId]
  if (!map || map.deletedAt !== null) return { ok: false, reason: '目标脑图已不存在或已移入回收站' }
  const changes: Change[] = [
    {
      mapId: map.id,
      field: 'history-add',
      before: null,
      after: {
        schemaVersion: 1,
        id: crypto.randomUUID(),
        at: input.now,
        reason: 'agent',
        content: mapContent(map),
      },
    },
  ]
  const nodes = new Map(Object.entries(map.nodes))
  const nextOrder = new Map<string, number>()
  const orderFor = (parentId: string) => {
    let next = nextOrder.get(parentId)
    if (next === undefined) {
      let max = Number.NEGATIVE_INFINITY
      for (const sibling of nodes.values())
        if (sibling.parentId === parentId) max = Math.max(max, sibling.order)
      next = Number.isFinite(max) ? max + 1 : 1
    }
    nextOrder.set(parentId, next + 1)
    return next
  }
  for (const op of input.ops) {
    if (op.type === 'text') {
      const node = nodes.get(op.nodeId)
      if (!node) return { ok: false, reason: '目标节点已不存在' }
      changes.push({
        mapId: map.id,
        nodeId: node.id,
        field: 'text',
        before: node.text,
        after: op.text,
      })
      continue
    }
    const parent = nodes.get(op.parentId)
    if (!parent) return { ok: false, reason: '目标父节点已不存在' }
    const node = makeNode(crypto.randomUUID(), parent.id, op.text, orderFor(parent.id))
    nodes.set(node.id, node)
    changes.push({ mapId: map.id, nodeId: node.id, field: '$node', before: null, after: node })
  }
  const operation: Operation = {
    schemaVersion: 1,
    opId: `agent-${crypto.randomUUID()}`,
    stamp: { deviceId: 'agent-proposal', deviceSeq: 1, at: input.now, uncertainty: 0 },
    baseRevision: input.seq,
    intent: 'edit',
    changes,
    state: 'pending',
    attempts: 0,
  }
  const result = input.space.sync(input.seq, [operation], input.now)
  const outcome = result.results[0]
  if (!outcome || outcome.status !== 'accepted')
    return { ok: false, reason: outcome?.reason ?? '写入未被服务端接受' }
  return { ok: true, seq: result.seq }
}
