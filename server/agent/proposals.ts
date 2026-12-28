import { createHash } from 'node:crypto'
import { pruneAnnotations } from '../../src/domain/annotations'
import {
  children,
  createMap,
  makeNode,
  nameKey,
  subtree,
  validateSpace,
} from '../../src/domain/model'
import { diffSpace } from '../../src/domain/operations'
import {
  LIMITS,
  MARKERS,
  safeId,
  trimHistorySnapshots,
  type Change,
  type MapContent,
  type MarkerCategory,
  type MindMap,
  type Operation,
  type Space,
} from '../../src/domain/types'
import { loadState } from '../../shared/state'
import { isValidWritableMarker } from '../../shared/marker-catalog'
import type { ServerState } from '../../src/sync/protocol'
import type { PersonalSpace } from '../space'
import type { AgentProposalRecord, AgentWriteScope } from './store'

/** 提案可包含新增/修改文字/删除/移动/图标；每个操作是否自动由连接策略决定。 */
export const PROPOSAL_LIMITS = {
  ops: 100,
  newNodes: 500,
  treeDepth: 32,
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
  /** 应用时创建的新节点标识；旧提案没有该字段，应用时再生成。 */
  nodeId?: string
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

export interface SubtreeSampleEntry {
  id: string
  text: string
}

export interface DeleteProposalOp {
  type: 'delete'
  nodeId: string
  text: string
  path: NodePathEntry[]
  subtreeCount: number
  subtreeHash: string
  subtreeSample: SubtreeSampleEntry[]
}

export interface MoveProposalOp {
  type: 'move'
  nodeId: string
  text: string
  path: NodePathEntry[]
  parentId: string
  index: number
  fromParentId: string
  sourceSiblings: string[]
  targetSiblings: string[]
  targetPath: NodePathEntry[]
  subtreeCount: number
}

export interface MarkerProposalOp {
  type: 'marker'
  nodeId: string
  text: string
  path: NodePathEntry[]
  category: MarkerCategory
  value: string | null
  before: string | null
}

export type ProposalOp =
  AddProposalOp | TextProposalOp | DeleteProposalOp | MoveProposalOp | MarkerProposalOp

function invalid(message: string): never {
  throw new ProposalError('invalid', message)
}

export const mapContent = (map: MindMap): MapContent => {
  const content: MapContent = {
    id: map.id,
    title: map.title,
    rootId: map.rootId,
    nodes: structuredClone(map.nodes),
    deletedAt: map.deletedAt,
  }
  if (map.links) content.links = structuredClone(map.links)
  if (map.summaries) content.summaries = structuredClone(map.summaries)
  return content
}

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

function subtreeFingerprint(map: MindMap, nodeId: string) {
  const entries = subtree(map, nodeId)
    .map((id) => {
      const node = map.nodes[id]!
      return { id: node.id, text: node.text, parentId: node.parentId }
    })
    .sort((a, b) => a.id.localeCompare(b.id))
  return {
    count: entries.length,
    hash: createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
    sample: entries.slice(0, 20).map((entry) => ({ id: entry.id, text: entry.text })),
  }
}

interface ProposalApplyContext {
  /** 同一批新增节点共用递增 order；移动进某个父节点后清掉该父节点缓存。 */
  nextOrder: Map<string, number>
}

function nextProposalOrder(map: MindMap, parentId: string, context: ProposalApplyContext) {
  let next = context.nextOrder.get(parentId)
  if (next === undefined) {
    let max = Number.NEGATIVE_INFINITY
    for (const sibling of Object.values(map.nodes))
      if (sibling.parentId === parentId) max = Math.max(max, sibling.order)
    next = Number.isFinite(max) ? max + 1 : 1
  }
  context.nextOrder.set(parentId, next + 1)
  return next
}

/**
 * 校验并执行一项已规范化操作。创建校验、应用前冲突重检与真正应用共用同一套顺序语义，
 * 避免同批前序操作改变子树指纹或同级列表后被误判为冲突。
 */
function applyProposalOp(
  space: Space,
  map: MindMap,
  op: ProposalOp,
  context: ProposalApplyContext,
): string | null {
  if (op.type === 'text') {
    const node = map.nodes[op.nodeId]
    if (!node) return '目标节点已不存在'
    if (node.text !== op.before) return '目标节点文字已被修改'
    if (node.id === map.rootId) {
      if (
        Object.values(space.maps).some(
          (candidate) => candidate.id !== map.id && nameKey(candidate.title) === nameKey(op.text),
        )
      )
        return '名称已被使用（包含回收站）'
      map.title = op.text
    }
    node.text = op.text
    return null
  }
  if (op.type === 'delete') {
    const node = map.nodes[op.nodeId]
    if (!node) return '删除目标节点已不存在'
    const fingerprint = subtreeFingerprint(map, node.id)
    if (fingerprint.count !== op.subtreeCount || fingerprint.hash !== op.subtreeHash)
      return '删除目标或子树内容已变化'
    for (const id of subtree(map, node.id)) delete map.nodes[id]
    return null
  }
  if (op.type === 'move') {
    const reason = applyMove(map, op)
    if (!reason) context.nextOrder.delete(op.parentId)
    return reason
  }
  if (op.type === 'marker') {
    const node = map.nodes[op.nodeId]
    if (!node) return '目标节点已不存在'
    if ((node.markers[op.category] ?? null) !== op.before) return '目标节点的图标已变化'
    if (op.value === null) delete node.markers[op.category]
    else node.markers[op.category] = op.value
    return null
  }
  const parent = map.nodes[op.parentId]
  if (!parent) return '目标父节点已不存在'
  if (parent.text !== op.parentText) return '目标父节点文字已被修改'
  let nodeId = op.nodeId
  if (nodeId === undefined) {
    do nodeId = crypto.randomUUID()
    while (map.nodes[nodeId])
  } else if (!safeId(nodeId) || map.nodes[nodeId]) {
    return '新增节点标识冲突'
  }
  if (Object.keys(map.nodes).length + 1 > LIMITS.nodes) return '脑图节点数已达上限'
  map.nodes[nodeId] = makeNode(
    nodeId,
    parent.id,
    op.text,
    nextProposalOrder(map, parent.id, context),
  )
  return null
}

/**
 * 校验提案操作并记录必要上下文（父节点文字、原文字、路径、子树快照、同级列表）。
 * 只基于当前服务端已同步状态，不信任调用方给出的 before/after。
 */
export function normalizeOps(
  state: ServerState,
  mapId: string,
  raw: unknown,
  options: { maxOps?: number; maxNewNodes?: number } = {},
): { map: MindMap; ops: ProposalOp[] } {
  const maxOps = options.maxOps ?? PROPOSAL_LIMITS.ops
  const maxNewNodes = options.maxNewNodes ?? PROPOSAL_LIMITS.newNodes
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > maxOps)
    invalid(`提案需包含 1–${maxOps} 项操作`)
  const originalMap = state.space.maps[mapId]
  if (!originalMap || originalMap.deletedAt !== null)
    throw new ProposalError('not_found', '目标脑图不存在或不可见')
  const map = structuredClone(originalMap)
  const applyContext: ProposalApplyContext = { nextOrder: new Map() }
  const advance = (op: ProposalOp) => {
    const reason = applyProposalOp(state.space, map, op, applyContext)
    if (reason) invalid(reason)
  }
  const seenText = new Set<string>()
  const seenMarker = new Set<string>()
  const ops: ProposalOp[] = []
  /** 本提案新增的节点（含完整路径），供后续新增项引用为父节点。 */
  const fresh = new Map<string, { path: NodePathEntry[]; text: string }>()
  let newNodeCount = 0

  const resolveParent = (parentId: unknown) => {
    if (!safeId(parentId)) invalid('父节点标识不合法')
    const existing = map.nodes[parentId]
    if (existing) {
      return { id: existing.id, text: existing.text, path: nodePath(map, existing.id) }
    }
    const pending = fresh.get(parentId)
    if (pending) return { id: parentId, text: pending.text, path: pending.path }
    throw new ProposalError('not_found', '目标父节点不存在或不可见')
  }

  const allocateNodeId = (requested: unknown) => {
    if (requested !== undefined) {
      if (!safeId(requested)) invalid('新节点标识不合法')
      if (Object.hasOwn(map.nodes, requested) || fresh.has(requested))
        invalid('提案包含重复的新节点标识')
      return requested
    }
    let id = crypto.randomUUID()
    while (Object.hasOwn(map.nodes, id) || fresh.has(id)) id = crypto.randomUUID()
    return id
  }

  const appendAdd = (
    parent: { id: string; text: string; path: NodePathEntry[] },
    text: string,
    requestedId?: unknown,
  ) => {
    newNodeCount++
    if (newNodeCount > maxNewNodes)
      throw new ProposalError('too_large', `单份提案最多新增 ${maxNewNodes} 个节点`)
    const nodeId = allocateNodeId(requestedId)
    const path = [...parent.path, { id: nodeId, text }]
    fresh.set(nodeId, { path, text })
    ops.push({
      type: 'add',
      nodeId,
      parentId: parent.id,
      text,
      parentText: parent.text,
      path: parent.path,
    })
    advance(ops[ops.length - 1]!)
    return { id: nodeId, text, path }
  }

  const appendTree = (
    parent: { id: string; text: string; path: NodePathEntry[] },
    nodes: unknown,
    depth = 1,
  ) => {
    if (!Array.isArray(nodes) || nodes.length === 0) invalid('add_tree 需包含至少一个节点')
    for (const rawNode of nodes) {
      if (!plainObject(rawNode)) invalid('树节点格式不合法')
      for (const key of Object.keys(rawNode))
        if (!['text', 'children'].includes(key)) invalid('树节点包含未知字段')
      if (depth > PROPOSAL_LIMITS.treeDepth)
        throw new ProposalError('too_large', `新增树最多 ${PROPOSAL_LIMITS.treeDepth} 层`)
      const text = cleanText(rawNode.text, '节点文字')
      const added = appendAdd(parent, text)
      if (rawNode.children !== undefined) {
        if (!Array.isArray(rawNode.children)) invalid('树节点的 children 必须是数组')
        if (rawNode.children.length) appendTree(added, rawNode.children, depth + 1)
      }
    }
  }

  for (const item of raw) {
    if (!plainObject(item)) invalid('提案操作格式不合法')
    if (item.type === 'add') {
      for (const key of Object.keys(item))
        if (!['type', 'parentId', 'nodeId', 'text'].includes(key)) invalid('提案操作包含未知字段')
      const text = cleanText(item.text, '节点文字')
      appendAdd(resolveParent(item.parentId), text, item.nodeId)
      continue
    }
    if (item.type === 'add_tree') {
      for (const key of Object.keys(item))
        if (!['type', 'parentId', 'nodes'].includes(key)) invalid('提案操作包含未知字段')
      appendTree(resolveParent(item.parentId), item.nodes)
      continue
    }
    if (item.type === 'text') {
      for (const key of Object.keys(item))
        if (!['type', 'nodeId', 'text'].includes(key)) invalid('提案操作包含未知字段')
      const text = cleanText(item.text, '节点文字')
      if (!safeId(item.nodeId)) invalid('节点标识不合法')
      const node = map.nodes[item.nodeId]
      if (!node) throw new ProposalError('not_found', '目标节点不存在或不可见')
      if (seenText.has(node.id)) invalid('同一节点不能在提案中重复修改')
      if (node.text.trim() === text) invalid('修改后的文字与原文字相同')
      seenText.add(node.id)
      ops.push({
        type: 'text',
        nodeId: node.id,
        text,
        before: node.text,
        path: nodePath(map, node.id),
      })
      advance(ops[ops.length - 1]!)
      continue
    }
    if (item.type === 'delete') {
      for (const key of Object.keys(item))
        if (!['type', 'nodeId'].includes(key)) invalid('提案操作包含未知字段')
      if (!safeId(item.nodeId)) invalid('节点标识不合法')
      const node = map.nodes[item.nodeId]
      if (!node) throw new ProposalError('not_found', '目标节点不存在或不可见')
      if (node.id === map.rootId) invalid('中心主题不能删除')
      const fingerprint = subtreeFingerprint(map, node.id)
      ops.push({
        type: 'delete',
        nodeId: node.id,
        text: node.text,
        path: nodePath(map, node.id),
        subtreeCount: fingerprint.count,
        subtreeHash: fingerprint.hash,
        subtreeSample: fingerprint.sample,
      })
      advance(ops[ops.length - 1]!)
      continue
    }
    if (item.type === 'move') {
      for (const key of Object.keys(item))
        if (!['type', 'nodeId', 'parentId', 'index'].includes(key)) invalid('提案操作包含未知字段')
      if (!safeId(item.nodeId) || !safeId(item.parentId)) invalid('节点标识不合法')
      const node = map.nodes[item.nodeId]
      if (!node) throw new ProposalError('not_found', '目标节点不存在或不可见')
      if (node.parentId === null) invalid('中心主题不能移动')
      const parent = map.nodes[item.parentId]
      if (!parent) throw new ProposalError('not_found', '目标父节点不存在或不可见')
      if (subtree(map, node.id).includes(parent.id)) invalid('不能移动到自身或后代')
      const source = children(map, node.parentId).map((entry) => entry.id)
      const target =
        parent.id === node.parentId
          ? source.filter((id) => id !== node.id)
          : children(map, parent.id).map((entry) => entry.id)
      const index = item.index
      if (
        typeof index !== 'number' ||
        !Number.isInteger(index) ||
        index < 0 ||
        index > target.length
      )
        invalid('移动后的同级位置不合法')
      if (parent.id === node.parentId && index === source.indexOf(node.id))
        invalid('移动后位置没有变化')
      ops.push({
        type: 'move',
        nodeId: node.id,
        text: node.text,
        path: nodePath(map, node.id),
        parentId: parent.id,
        index,
        fromParentId: node.parentId,
        sourceSiblings: source,
        targetSiblings: parent.id === node.parentId ? source : target,
        targetPath: nodePath(map, parent.id),
        subtreeCount: subtree(map, node.id).length,
      })
      advance(ops[ops.length - 1]!)
      continue
    }
    if (item.type === 'marker') {
      for (const key of Object.keys(item))
        if (!['type', 'nodeId', 'category', 'value'].includes(key)) invalid('提案操作包含未知字段')
      if (!safeId(item.nodeId)) invalid('节点标识不合法')
      const node = map.nodes[item.nodeId]
      if (!node) throw new ProposalError('not_found', '目标节点不存在或不可见')
      if (typeof item.category !== 'string' || !Object.hasOwn(MARKERS, item.category))
        invalid('图标类别不合法')
      if (item.value !== null && !isValidWritableMarker(item.category, item.value))
        invalid('图标值不合法')
      const category = item.category as MarkerCategory
      const value = item.value === null ? null : (item.value as string)
      const markerKey = `${node.id}\u0000${category}`
      if (seenMarker.has(markerKey)) invalid('同一节点同一类图标不能在提案中重复修改')
      const before = node.markers[category] ?? null
      if (before === value) invalid('图标没有变化')
      seenMarker.add(markerKey)
      ops.push({
        type: 'marker',
        nodeId: node.id,
        text: node.text,
        path: nodePath(map, node.id),
        category,
        value,
        before,
      })
      advance(ops[ops.length - 1]!)
      continue
    }
    invalid('只允许新增节点、修改文字、删除、移动或设置图标')
  }
  pruneAnnotations(map)
  return { map, ops }
}

/** 将已规范化的操作还原为调用方可提交的原始操作形态，用于按新顺序重新生成快照。 */
export function proposalOpsToRaw(ops: ProposalOp[]): unknown[] {
  return ops.map((op) => {
    if (op.type === 'text') return { type: 'text', nodeId: op.nodeId, text: op.text }
    if (op.type === 'add')
      return {
        type: 'add',
        ...(op.nodeId === undefined ? {} : { nodeId: op.nodeId }),
        parentId: op.parentId,
        text: op.text,
      }
    if (op.type === 'delete') return { type: 'delete', nodeId: op.nodeId }
    if (op.type === 'move')
      return { type: 'move', nodeId: op.nodeId, parentId: op.parentId, index: op.index }
    return { type: 'marker', nodeId: op.nodeId, category: op.category, value: op.value }
  })
}

export interface CreateMapProposalDraft {
  mapId: string
  rootId: string
  title: string
  summary: string
  ops: ProposalOp[]
}

/** 当前树中从根到父节点的稳定 ID 链；节点不存在或结构异常时返回 null。 */
export function writeScopeAncestors(map: MindMap, nodeId: string): string[] | null {
  const node = map.nodes[nodeId]
  if (!node) return null
  const seen = new Set<string>([nodeId])
  const ancestors: string[] = []
  let parentId = node.parentId
  while (parentId !== null) {
    if (seen.has(parentId)) return null
    const parent = map.nodes[parentId]
    if (!parent) return null
    seen.add(parentId)
    ancestors.push(parentId)
    parentId = parent.parentId
  }
  return ancestors.reverse()
}

/**
 * 授权分支根是否被移动到别处（或已不存在）：按稳定节点 ID 找回锚点，再比较授权时记录的祖先 ID 链。
 * 任一分支失效时整个连接暂停五类写入，直到用户在 Mindme 确认新位置或重新选择分支。
 */
export function writeScopePaused(state: ServerState, scope: AgentWriteScope): boolean {
  if (scope.mode !== 'branch') return false
  if (scope.branches.length === 0) return true
  return scope.branches.some((branch) => {
    const map = state.space.maps[branch.mapId]
    if (!map || map.deletedAt !== null) return true
    const ancestors = writeScopeAncestors(map, branch.nodeId)
    if (!ancestors || ancestors.length !== branch.ancestors.length) return true
    return ancestors.some((id, index) => id !== branch.ancestors[index])
  })
}

export interface WriteScopeFailure {
  code: 'WRITE_SCOPE_PAUSED' | 'WRITE_SCOPE_VIOLATION'
  message: string
}

/**
 * 校验一次五类写入是否越出分支写入范围。新增看父节点（含同提案新建的父节点），
 * 文字/图标/删除看目标节点，移动要求源节点与目标父节点都在范围内。
 */
export function writeScopeFailure(
  state: ServerState,
  scope: AgentWriteScope,
  mapId: string,
  ops: ProposalOp[],
): WriteScopeFailure | null {
  if (scope.mode !== 'branch') return null
  if (writeScopePaused(state, scope))
    return {
      code: 'WRITE_SCOPE_PAUSED',
      message: '授权分支的位置已变化，写入已暂停；请在 Mindme 的 Agent 连接设置中确认后恢复',
    }
  const map = state.space.maps[mapId]
  if (!map || map.deletedAt !== null) return null
  const allowed = new Set<string>()
  for (const branch of scope.branches)
    if (branch.mapId === mapId && map.nodes[branch.nodeId])
      for (const nodeId of subtree(map, branch.nodeId)) allowed.add(nodeId)
  const fresh = new Set<string>()
  for (const op of ops) {
    if (op.type === 'add') {
      if (!allowed.has(op.parentId) && !fresh.has(op.parentId))
        return { code: 'WRITE_SCOPE_VIOLATION', message: '新增节点只能放在授权写入分支内' }
      if (op.nodeId) fresh.add(op.nodeId)
      continue
    }
    if (op.type === 'move') {
      if (!allowed.has(op.nodeId))
        return { code: 'WRITE_SCOPE_VIOLATION', message: '移动的节点不在授权写入分支内' }
      // 同一父节点内调整顺序不改变成员资格；分支根也可在原子层重排。
      if (op.parentId !== op.fromParentId && !allowed.has(op.parentId))
        return {
          code: 'WRITE_SCOPE_VIOLATION',
          message: '不能把节点移出授权写入分支范围',
        }
      continue
    }
    if (!allowed.has(op.nodeId))
      return { code: 'WRITE_SCOPE_VIOLATION', message: '操作目标不在授权写入分支范围内' }
  }
  return null
}

/**
 * 校验“创建新脑图”提案：标题成为新图的中心主题，nodes 是挂在中心主题下的有序森林。
 * 沿用 add_tree 的单份 500 节点、32 层、节点文字 2000 字限制；创建权限独立于五类写操作。
 * 返回的 mapId/rootId 在提交时确定，真正创建发生在用户确认之后。
 */
export function normalizeCreateMapProposal(
  state: ServerState,
  raw: unknown,
  now: number,
): CreateMapProposalDraft {
  if (!plainObject(raw)) invalid('params 必须是对象')
  for (const key of Object.keys(raw))
    if (!['title', 'summary', 'nodes'].includes(key)) invalid('params 包含未知字段')
  if (typeof raw.title !== 'string') invalid('脑图标题必须是文字')
  const title = raw.title.trim()
  if (!title) invalid('脑图标题不能为空')
  if (title.length > LIMITS.text) invalid(`脑图标题不能超过 ${LIMITS.text} 字`)
  if (!Array.isArray(raw.nodes)) invalid('nodes 必须是节点数组')
  let summary = '创建新脑图'
  if (raw.summary !== undefined) {
    if (typeof raw.summary !== 'string') invalid('summary 必须是文字')
    const text = raw.summary.trim()
    if (!text || text.length > PROPOSAL_LIMITS.summary)
      invalid(`summary 必须为 1–${PROPOSAL_LIMITS.summary} 字`)
    summary = text
  }
  const titleKey = nameKey(title)
  if (Object.values(state.space.maps).some((map) => nameKey(map.title) === titleKey))
    invalid('脑图名称已被使用（包含回收站）')
  if (Object.keys(state.space.maps).length >= LIMITS.maps)
    throw new ProposalError('too_large', `空间最多支持 ${LIMITS.maps} 张脑图`)

  const mapId = crypto.randomUUID()
  const rootId = crypto.randomUUID()
  let idIndex = 0
  let nextSpace: ReturnType<typeof createMap>
  try {
    nextSpace = createMap(state.space, title, {
      now,
      id: () => (idIndex++ === 0 ? mapId : rootId),
    })
  } catch (error) {
    invalid(error instanceof Error ? error.message : '脑图标题不合法')
  }
  let ops: ProposalOp[] = []
  if (raw.nodes.length > 0) {
    try {
      ops = normalizeOps(
        { ...state, space: nextSpace },
        mapId,
        [{ type: 'add_tree', parentId: rootId, nodes: raw.nodes }],
        { maxNewNodes: PROPOSAL_LIMITS.newNodes },
      ).ops
    } catch (error) {
      if (error instanceof ProposalError) throw error
      invalid(error instanceof Error ? error.message : '节点树不合法')
    }
  }
  return { mapId, rootId, title, summary, ops }
}

/** 审批页对创建提案改文字或取消节点后，重新校验扁平 add ops（空数组表示只创建标题根节点）。 */
export function normalizeCreateMapOps(
  state: ServerState,
  proposal: Pick<AgentProposalRecord, 'mapId' | 'mapTitle' | 'rootId'>,
  raw: unknown,
): ProposalOp[] {
  if (!Array.isArray(raw)) invalid('ops 不合法')
  if (raw.length === 0) return []
  if (!proposal.rootId || !safeId(proposal.rootId)) invalid('创建脑图提案缺少根节点标识')
  let idIndex = 0
  let nextSpace: ReturnType<typeof createMap>
  try {
    nextSpace = createMap(state.space, proposal.mapTitle, {
      now: 0,
      id: () => (idIndex++ === 0 ? proposal.mapId : proposal.rootId!),
    })
  } catch (error) {
    invalid(error instanceof Error ? error.message : '创建脑图提案无效')
  }
  const edited = normalizeOps({ ...state, space: nextSpace }, proposal.mapId, raw, {
    maxOps: PROPOSAL_LIMITS.newNodes + PROPOSAL_LIMITS.ops,
  }).ops
  if (edited.some((op) => op.type !== 'add')) invalid('创建脑图提案只允许新增节点')
  return edited
}

/** 创建新脑图应用前的重检：拟建标识、图数量上限、标题唯一性。 */
export function createMapConflicts(
  state: ServerState,
  proposal: Pick<AgentProposalRecord, 'mapId' | 'mapTitle'>,
): string | null {
  if (state.space.maps[proposal.mapId]) return '拟创建脑图的标识已被使用'
  if (Object.keys(state.space.maps).length >= LIMITS.maps)
    return `空间最多支持 ${LIMITS.maps} 张脑图`
  const titleKey = nameKey(proposal.mapTitle)
  if (Object.values(state.space.maps).some((map) => nameKey(map.title) === titleKey))
    return '脑图名称已被使用（包含回收站）'
  return null
}

/**
 * 用户确认创建提案后：用已确定的 mapId/rootId 建图，按已校验的 add ops 加入子节点，
 * 再走与普通提案相同的同步操作与 SEQ 流程。整份成功或整份不写。
 * 授权范围变更由调用方在成功后把新图加入指定范围连接的 mapIds。
 */
export function applyCreateMapProposal(input: {
  space: PersonalSpace
  seq: number
  proposal: AgentProposalRecord
  ops: ProposalOp[]
  now: number
  inTransaction?: boolean
  afterPersist?: (seq: number) => void
}): { ok: true; seq: number } | { ok: false; reason: string } {
  const state = loadState(input.space.database.sql)
  const conflict = createMapConflicts(state, input.proposal)
  if (conflict) return { ok: false, reason: conflict }
  if (!input.proposal.rootId || !safeId(input.proposal.rootId))
    return { ok: false, reason: '创建脑图提案缺少根节点标识' }
  if (input.ops.some((op) => op.type !== 'add'))
    return { ok: false, reason: '创建脑图提案只允许新增节点' }

  let idIndex = 0
  let nextSpace: ReturnType<typeof createMap>
  try {
    nextSpace = createMap(state.space, input.proposal.mapTitle, {
      now: input.now,
      id: () => (idIndex++ === 0 ? input.proposal.mapId : input.proposal.rootId!),
    })
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : '创建脑图失败' }
  }
  const nextMap = nextSpace.maps[input.proposal.mapId]!
  const nextOrder = new Map<string, number>()
  const orderFor = (parentId: string) => {
    let next = nextOrder.get(parentId)
    if (next === undefined) {
      let max = Number.NEGATIVE_INFINITY
      for (const sibling of Object.values(nextMap.nodes))
        if (sibling.parentId === parentId) max = Math.max(max, sibling.order)
      next = Number.isFinite(max) ? max + 1 : 1
    }
    nextOrder.set(parentId, next + 1)
    return next
  }
  for (const op of input.ops) {
    if (op.type !== 'add') return { ok: false, reason: '创建脑图提案只允许新增节点' }
    const parent = nextMap.nodes[op.parentId]
    if (!parent) return { ok: false, reason: '目标父节点不存在' }
    if (!op.nodeId || !safeId(op.nodeId) || nextMap.nodes[op.nodeId])
      return { ok: false, reason: '新增节点标识冲突' }
    if (Object.keys(nextMap.nodes).length + 1 > LIMITS.nodes)
      return { ok: false, reason: '脑图节点数已达上限' }
    nextMap.nodes[op.nodeId] = makeNode(op.nodeId, parent.id, op.text, orderFor(parent.id))
  }
  try {
    pruneAnnotations(nextMap)
    validateSpace(nextSpace)
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : '创建脑图失败' }
  }
  const changes = diffSpace(state.space, nextSpace)
  if (!changes.length) return { ok: false, reason: '写入未产生任何变化' }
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
  const result = input.space.sync(input.seq, [operation], input.now, undefined, {
    inTransaction: input.inTransaction,
    afterPersist: input.afterPersist,
  })
  const outcome = result.results[0]
  if (!outcome || outcome.status !== 'accepted')
    return { ok: false, reason: outcome?.reason ?? '写入未被服务端接受' }
  return { ok: true, seq: result.seq }
}

/** 自动操作共享的「受影响节点数」：新增/文字/图标按节点计，删除/移动按整棵子树计。 */
export function affectedNodeCount(ops: ProposalOp[]): number {
  let total = 0
  for (const op of ops) {
    if (op.type === 'delete' || op.type === 'move') total += op.subtreeCount
    else total += 1
  }
  return total
}

/**
 * 应用前重检：目标脑图、目标节点与必要上下文（父节点文字、原文字、子树快照、同级列表、原图标）
 * 必须与创建时一致。不因无关节点变化一律阻止。
 */
export function conflicts(
  state: ServerState,
  proposal: { mapId: string; ops: ProposalOp[] },
): string | null {
  const initialMap = state.space.maps[proposal.mapId]
  if (!initialMap || initialMap.deletedAt !== null) return '目标脑图已不存在或已移入回收站'
  const map = structuredClone(initialMap)
  const applyContext: ProposalApplyContext = { nextOrder: new Map() }
  for (const op of proposal.ops) {
    const reason = applyProposalOp(state.space, map, op, applyContext)
    if (reason) return reason
  }
  return null
}

function applyMove(map: MindMap, op: MoveProposalOp): string | null {
  const node = map.nodes[op.nodeId]
  if (!node) return '移动目标节点已不存在'
  if (node.parentId !== op.fromParentId) return '移动目标父节点已变化'
  if (node.parentId === null) return '中心主题不能移动'
  if (
    children(map, op.fromParentId)
      .map((entry) => entry.id)
      .join('\u0000') !== op.sourceSiblings.join('\u0000')
  )
    return '移动前的同级列表已变化'
  if (op.parentId !== op.fromParentId) {
    const parent = map.nodes[op.parentId]
    if (!parent) return '目标父节点已不存在'
    if (subtree(map, node.id).includes(op.parentId)) return '不能移动到自身或后代'
    if (
      children(map, op.parentId)
        .map((entry) => entry.id)
        .join('\u0000') !== op.targetSiblings.join('\u0000')
    )
      return '目标父节点的同级列表已变化'
    // 与现有 reparent 命令一致：父节点改到末尾，清理整棵子树的自由位置。
    node.parentId = op.parentId
    node.order = children(map, op.parentId).length
    node.side = parent.side || 1
    for (const id of subtree(map, node.id)) map.nodes[id].position = null
  }

  let at = children(map, op.parentId).findIndex((entry) => entry.id === op.nodeId)
  if (at < 0) return '移动目标节点不在父节点下'
  // 与现有 sort 命令一致：每次相邻交换时重排 order，并交换 side / 清 position。
  while (at > op.index) {
    const siblings = children(map, op.parentId)
    const target = siblings[at - 1]
    siblings.forEach((entry, index) => (entry.order = index))
    const old = node.order
    node.order = target.order
    target.order = old
    ;[node.side, target.side] = [target.side, node.side]
    node.position = null
    target.position = null
    at--
  }
  while (at < op.index) {
    const siblings = children(map, op.parentId)
    const target = siblings[at + 1]
    if (!target) return '移动后的同级位置不合法'
    siblings.forEach((entry, index) => (entry.order = index))
    const old = node.order
    node.order = target.order
    target.order = old
    ;[node.side, target.side] = [target.side, node.side]
    node.position = null
    target.position = null
    at++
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
  proposal: Pick<AgentProposalRecord, 'mapId'>
  ops: ProposalOp[]
  now: number
  inTransaction?: boolean
  afterPersist?: (seq: number) => void
}): { ok: true; seq: number } | { ok: false; reason: string } {
  const state = loadState(input.space.database.sql)
  const map = state.space.maps[input.proposal.mapId]
  if (!map || map.deletedAt !== null) return { ok: false, reason: '目标脑图已不存在或已移入回收站' }

  const nextSpace = structuredClone(state.space)
  const nextMap = nextSpace.maps[input.proposal.mapId]!
  nextMap.history.push({
    schemaVersion: 1,
    id: crypto.randomUUID(),
    at: input.now,
    reason: 'agent',
    content: mapContent(map),
  })
  nextMap.history = trimHistorySnapshots(nextMap.history, Object.keys(nextMap.nodes).length)

  const applyContext: ProposalApplyContext = { nextOrder: new Map() }
  for (const op of input.ops) {
    const reason = applyProposalOp(nextSpace, nextMap, op, applyContext)
    if (reason) return { ok: false, reason }
  }

  pruneAnnotations(nextMap)
  const changes: Change[] = diffSpace(state.space, nextSpace)
  if (!changes.length) return { ok: false, reason: '写入未产生任何变化' }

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
  const result = input.space.sync(input.seq, [operation], input.now, undefined, {
    inTransaction: input.inTransaction,
    afterPersist: input.afterPersist,
  })
  const outcome = result.results[0]
  if (!outcome || outcome.status !== 'accepted')
    return { ok: false, reason: outcome?.reason ?? '写入未被服务端接受' }
  return { ok: true, seq: result.seq }
}
