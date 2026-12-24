import {
  AI_WRITE_OPERATIONS,
  type AiProposalOpView,
  type AiProposalView,
  type AiWriteOperation,
} from '../../shared/ai'
import {
  agentMarkerCatalog,
  isValidWritableMarker,
  markerCategoryLabel,
  markerLabel,
} from '../../shared/marker-catalog'
import { PROPOSAL_LIMITS, ProposalError, normalizeOps, type ProposalOp } from '../agent/proposals'
import type { ServerState } from '../../src/sync/protocol'
import { subtree } from '../../src/domain/model'
import type { UpstreamToolDefinition } from './provider-client'
import type { AiProposalRecord } from './store'

export const AI_WRITE_TOOL_NAME = 'mindme_propose_changes'

export class AiWriteError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'AiWriteError'
    this.code = code
  }
}

const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** 五类五操作的结构化写入意图工具；模型只能引用本轮上下文别名，不能伪造 before/权限。 */
export function aiWriteToolDefinition(): UpstreamToolDefinition {
  const markerCatalog = agentMarkerCatalog()
  const markerCategories = markerCatalog.categories.map((category) => category.category)
  const markerValues = [
    ...new Set(
      markerCatalog.categories.flatMap((category) => category.values.map((item) => item.value)),
    ),
  ]
  return {
    type: 'function',
    function: {
      name: AI_WRITE_TOOL_NAME,
      description:
        '向 MindMe 用户提出脑图写入提案。只有在用户明确要求修改、新增、删除、移动节点或设置图标，并且本轮上下文提供了可引用节点别名时调用。工具只表达写入意图；服务端会按用户授权策略、本轮上下文范围与冲突重新校验，不保证一定会应用。只能引用上下文中的 n1、n2 等别名，不能使用真实节点 id。每轮最多调用一次。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['summary', 'ops'],
        properties: {
          summary: {
            type: 'string',
            description: '一句中文说明要做什么（最多 200 字）',
          },
          ops: {
            type: 'array',
            minItems: 1,
            maxItems: PROPOSAL_LIMITS.ops,
            description:
              '要提出的写入意图。type 只能是 text（改文字）、add（新增，含 children 整树）、delete（删除非根子树）、move（移动并指定同级位置）、marker（设置或清除图标）。',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['type'],
              properties: {
                type: { type: 'string', enum: [...AI_WRITE_OPERATIONS] },
                node: {
                  type: 'string',
                  description: 'text / delete / move / marker 的目标节点别名，例如 n3',
                },
                parent: {
                  type: 'string',
                  description: 'add / move 的父节点别名，例如 n1',
                },
                text: {
                  type: 'string',
                  description: 'text 的新文字，或 add 的新增节点文字（最多 2000 字）',
                },
                children: {
                  type: 'array',
                  description:
                    'add 可选：新增整树。每项是 { text: string, children?: 同样的数组 }，最多 500 个新增节点、32 层。',
                  items: { type: 'object' },
                },
                index: {
                  type: 'integer',
                  minimum: 0,
                  description: 'move 的最终同级下标（0 起）',
                },
                category: {
                  type: 'string',
                  enum: markerCategories,
                  description: 'marker 的图标类别（必须从这些合法类别中选择）',
                },
                value: {
                  type: ['string', 'null'],
                  enum: [...markerValues, null],
                  description:
                    'marker 的图标值；必须是该 category 的合法值（具体对应关系见系统提示的 marker 列表）。null 表示清除该类别图标。',
                },
              },
            },
          },
        },
      },
    },
  }
}

export interface AiWriteDraft {
  summary: string
  ops: ProposalOp[]
  allowedNodeIds: string[]
}

function readAlias(value: unknown, aliases: Record<string, string>, position: string): string {
  if (typeof value !== 'string' || !value.trim())
    throw new AiWriteError('AI_WRITE_INVALID', `模型提案缺少 ${position} 的节点别名`)
  const alias = value.trim().replace(/^\[/, '').replace(/\]$/, '')
  if (!/^n\d+$/.test(alias) || !Object.hasOwn(aliases, alias))
    throw new AiWriteError(
      'AI_WRITE_INVALID',
      `模型提案引用了本轮上下文之外的未知别名 ${value}，已拒绝。`,
    )
  return aliases[alias]
}

function readTreeNodes(value: unknown, depth: number): unknown[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new AiWriteError('AI_WRITE_INVALID', '模型提案的 children 必须是非空数组')
  if (depth > PROPOSAL_LIMITS.treeDepth)
    throw new AiWriteError('AI_WRITE_TOO_LARGE', `新增树最多 ${PROPOSAL_LIMITS.treeDepth} 层`)
  return value.map((item) => {
    if (!plainObject(item)) throw new AiWriteError('AI_WRITE_INVALID', '新增树节点格式不合法')
    const text = item.text
    if (typeof text !== 'string')
      throw new AiWriteError('AI_WRITE_INVALID', '新增节点文字必须是字符串')
    const node: Record<string, unknown> = { text }
    if (item.children !== undefined) node.children = readTreeNodes(item.children, depth + 1)
    return node
  })
}

/** 把模型给出的别名意图转成现有 `normalizeOps` 接受的原始操作（不信任任何 before）。 */
export function aiIntentToRawOps(value: unknown, aliases: Record<string, string>): unknown[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > PROPOSAL_LIMITS.ops)
    throw new AiWriteError('AI_WRITE_INVALID', `模型提案需包含 1–${PROPOSAL_LIMITS.ops} 项操作`)
  const raw: unknown[] = []
  for (const item of value) {
    if (!plainObject(item)) throw new AiWriteError('AI_WRITE_INVALID', '模型提案操作格式不合法')
    const type = item.type
    if (typeof type !== 'string' || !(AI_WRITE_OPERATIONS as readonly string[]).includes(type))
      throw new AiWriteError('AI_WRITE_INVALID', '模型提案包含不支持的写入操作类型')
    if (type === 'text') {
      raw.push({
        type: 'text',
        nodeId: readAlias(item.node, aliases, 'text 操作'),
        text: item.text,
      })
      continue
    }
    if (type === 'add') {
      if (item.children !== undefined) {
        raw.push({
          type: 'add_tree',
          parentId: readAlias(item.parent, aliases, 'add 操作'),
          nodes: readTreeNodes(item.children, 1),
        })
      } else {
        raw.push({
          type: 'add',
          parentId: readAlias(item.parent, aliases, 'add 操作'),
          text: item.text,
        })
      }
      continue
    }
    if (type === 'delete') {
      raw.push({ type: 'delete', nodeId: readAlias(item.node, aliases, 'delete 操作') })
      continue
    }
    if (type === 'move') {
      raw.push({
        type: 'move',
        nodeId: readAlias(item.node, aliases, 'move 操作'),
        parentId: readAlias(item.parent, aliases, 'move 操作'),
        index: item.index,
      })
      continue
    }
    raw.push({
      type: 'marker',
      nodeId: readAlias(item.node, aliases, 'marker 操作'),
      category: item.category,
      value: item.value === undefined ? null : item.value,
    })
  }
  return raw
}

/**
 * 解析工具参数并走现有 normalizeOps。服务端补全 before / path / 子树指纹等；
 * 随后校验每个操作都落在本轮上下文提供过的别名范围内。
 */
function withoutNoopOps(state: ServerState, mapId: string, rawOps: unknown[]): unknown[] {
  const map = state.space.maps[mapId]
  if (!map) return rawOps
  const validCategories = new Set(
    agentMarkerCatalog().categories.map((category) => category.category as string),
  )
  return rawOps.filter((raw) => {
    if (!plainObject(raw)) return true
    if (raw.type === 'text' && typeof raw.nodeId === 'string' && typeof raw.text === 'string') {
      const node = map.nodes[raw.nodeId]
      if (!node) return true
      return node.text.trim() !== raw.text.trim()
    }
    if (
      raw.type === 'marker' &&
      typeof raw.nodeId === 'string' &&
      typeof raw.category === 'string'
    ) {
      const node = map.nodes[raw.nodeId]
      if (!node || !validCategories.has(raw.category)) return true
      if (raw.value !== null && !isValidWritableMarker(raw.category, raw.value)) return true
      const before = node.markers[raw.category as keyof typeof node.markers] ?? null
      return before !== raw.value
    }
    return true
  })
}

export function normalizeAiWriteArguments(
  state: ServerState,
  mapId: string,
  aliases: Record<string, string>,
  argumentsRaw: string,
): AiWriteDraft {
  let parsed: unknown
  try {
    parsed = JSON.parse(argumentsRaw)
  } catch {
    throw new AiWriteError('AI_WRITE_INVALID', '模型提案不是合法的 JSON，已拒绝。')
  }
  if (!plainObject(parsed)) throw new AiWriteError('AI_WRITE_INVALID', '模型提案格式不合法')
  const summaryRaw = parsed.summary
  if (typeof summaryRaw !== 'string' || !summaryRaw.trim())
    throw new AiWriteError('AI_WRITE_INVALID', '模型提案缺少 summary')
  const summary = summaryRaw.trim()
  if (summary.length > PROPOSAL_LIMITS.summary)
    throw new AiWriteError(
      'AI_WRITE_INVALID',
      `提案 summary 超过 ${PROPOSAL_LIMITS.summary} 字上限`,
    )

  let normalized: { map: unknown; ops: ProposalOp[] }
  try {
    const rawOps = aiIntentToRawOps(parsed.ops, aliases)
    const effectiveOps = withoutNoopOps(state, mapId, rawOps)
    if (!effectiveOps.length)
      throw new AiWriteError(
        'AI_WRITE_NOOP',
        '模型提议的修改与当前内容相同（例如图标已经是该值，或文字没有变化），没有需要应用的修改。',
      )
    normalized = normalizeOps(state, mapId, effectiveOps, { maxOps: PROPOSAL_LIMITS.ops })
  } catch (error) {
    if (error instanceof ProposalError) {
      if (error.message === '图标没有变化')
        throw new AiWriteError(
          'AI_WRITE_NOOP',
          '模型提议的图标与节点当前图标相同，没有需要应用的修改。',
        )
      if (error.message.includes('图标'))
        throw new AiWriteError(
          'AI_WRITE_INVALID',
          `图标提案未通过校验：${error.message}。请重新描述要设置的图标类别和值再试。`,
        )
      throw new AiWriteError('AI_WRITE_INVALID', `模型提案未通过服务端校验：${error.message}`)
    }
    throw error
  }
  const map = state.space.maps[mapId]
  if (!map) throw new AiWriteError('AI_WRITE_INVALID', '目标脑图不存在或不可见')
  const allowedNodeIds = Object.values(aliases)
  const allowed = new Set(allowedNodeIds)
  const newIds = new Set(
    normalized.ops
      .filter((op): op is Extract<ProposalOp, { type: 'add' }> => op.type === 'add')
      .map((op) => op.nodeId)
      .filter((id): id is string => typeof id === 'string'),
  )
  const requireAllowed = (nodeId: string, label: string) => {
    if (!allowed.has(nodeId))
      throw new AiWriteError(
        'AI_WRITE_OUT_OF_SCOPE',
        `模型提案的${label}不在本轮已确认的上下文范围内，已拒绝。`,
      )
  }
  for (const op of normalized.ops) {
    if (op.type === 'add') {
      if (!newIds.has(op.parentId)) requireAllowed(op.parentId, '新增父节点')
      continue
    }
    if (op.type === 'text' || op.type === 'marker') {
      requireAllowed(op.nodeId, op.type === 'text' ? '文字修改目标' : '图标设置目标')
      continue
    }
    if (op.type === 'delete') {
      requireAllowed(op.nodeId, '删除目标')
      if (!subtree(map, op.nodeId).every((id) => allowed.has(id)))
        throw new AiWriteError(
          'AI_WRITE_OUT_OF_SCOPE',
          '模型提案的删除目标包含上下文范围外的子节点，已拒绝。',
        )
      continue
    }
    if (op.type === 'move') {
      requireAllowed(op.nodeId, '移动目标')
      requireAllowed(op.parentId, '移动目标父节点')
      if (!subtree(map, op.nodeId).every((id) => allowed.has(id)))
        throw new AiWriteError(
          'AI_WRITE_OUT_OF_SCOPE',
          '模型提案的移动目标包含上下文范围外的子节点，已拒绝。',
        )
    }
  }
  return { summary, ops: normalized.ops, allowedNodeIds }
}

function pathText(entries: { text: string }[]): string {
  return entries.map((entry) => entry.text.replace(/\s+/g, ' ').trim() || '（空）').join(' › ')
}

function opView(op: ProposalOp, index: number): AiProposalOpView {
  const path = pathText(op.path)
  if (op.type === 'text') return { index, type: 'text', path, before: op.before, text: op.text }
  if (op.type === 'add')
    return { index, type: 'add', path, text: op.text, depth: op.path.length + 1 }
  if (op.type === 'delete')
    return { index, type: 'delete', path, text: op.text, subtreeCount: op.subtreeCount }
  if (op.type === 'move')
    return {
      index,
      type: 'move',
      path,
      text: op.text,
      targetParentPath: pathText(op.targetPath),
      targetIndex: op.index,
      subtreeCount: op.subtreeCount,
    }
  return {
    index,
    type: 'marker',
    path,
    text: op.text,
    category: op.category,
    categoryLabel: markerCategoryLabel(op.category),
    beforeValue: op.before,
    value: op.value,
    beforeValueLabel: op.before ? markerLabel(op.category, op.before) : null,
    valueLabel: op.value ? markerLabel(op.category, op.value) : null,
  }
}

export function toAiProposalView(record: AiProposalRecord): AiProposalView {
  return {
    id: record.id,
    mapId: record.mapId,
    mapTitle: record.mapTitle,
    summary: record.summary,
    ops: record.ops.map(opView),
    status: record.status,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    decidedAt: record.decidedAt,
    appliedRevision: record.appliedRevision,
    conflictReason: record.conflictReason,
    affectedNodes: record.affectedNodes,
    kinds: record.kinds,
    version: record.version,
  }
}

/**
 * 对用户编辑做白名单校验：只允许修改 text/add 的文字，移除新增（add）操作。
 * before/path/权限等仍使用服务端创建时的快照，不接受客户端伪造。
 */
export function applyAiProposalEdits(
  ops: ProposalOp[],
  input: { edits?: unknown; remove?: unknown },
): ProposalOp[] {
  const next = ops.map((op) => ({ ...op })) as ProposalOp[]
  if (input.edits !== undefined) {
    if (!Array.isArray(input.edits) || input.edits.length > PROPOSAL_LIMITS.ops)
      throw new AiWriteError('AI_WRITE_INVALID', '提案编辑格式不合法')
    for (const raw of input.edits) {
      if (!plainObject(raw)) throw new AiWriteError('AI_WRITE_INVALID', '提案编辑条目格式不合法')
      const index = raw.index
      const text = raw.text
      if (
        typeof index !== 'number' ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= next.length
      )
        throw new AiWriteError('AI_WRITE_INVALID', '提案编辑的操作序号不合法')
      const op = next[index]
      if (op.type !== 'text' && op.type !== 'add')
        throw new AiWriteError('AI_WRITE_INVALID', '这类提案操作不支持修改文字')
      if (typeof text !== 'string')
        throw new AiWriteError('AI_WRITE_INVALID', '修改后的文字必须是字符串')
      const trimmed = text.trim()
      if (!trimmed) throw new AiWriteError('AI_WRITE_INVALID', '修改后的文字不能为空')
      if (trimmed.length > PROPOSAL_LIMITS.text)
        throw new AiWriteError(
          'AI_WRITE_INVALID',
          `修改后的文字超过 ${PROPOSAL_LIMITS.text} 字上限`,
        )
      if (op.type === 'text' && trimmed === op.before)
        throw new AiWriteError('AI_WRITE_INVALID', '修改后的文字与原文字相同')
      ;(op as { text: string }).text = trimmed
    }
  }

  let removes: Set<number> | null = null
  if (input.remove !== undefined) {
    if (!Array.isArray(input.remove) || input.remove.length > PROPOSAL_LIMITS.ops)
      throw new AiWriteError('AI_WRITE_INVALID', '提案移除格式不合法')
    removes = new Set<number>()
    for (const raw of input.remove) {
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw >= next.length)
        throw new AiWriteError('AI_WRITE_INVALID', '提案移除的操作序号不合法')
      if (next[raw].type !== 'add')
        throw new AiWriteError('AI_WRITE_INVALID', '只有新增节点的操作可以从提案中移除')
      removes.add(raw)
    }
  }

  if (removes && removes.size) {
    const removedNodeIds = new Set(
      [...removes]
        .map((index) => next[index])
        .filter((op): op is Extract<ProposalOp, { type: 'add' }> => op.type === 'add')
        .map((op) => op.nodeId)
        .filter((id): id is string => typeof id === 'string'),
    )
    const filtered = next.filter((_, index) => !removes!.has(index))
    if (!filtered.length) throw new AiWriteError('AI_WRITE_INVALID', '移除后至少保留一项提案操作')
    for (const op of filtered) {
      if (
        ('nodeId' in op && typeof op.nodeId === 'string' && removedNodeIds.has(op.nodeId)) ||
        ('parentId' in op && removedNodeIds.has(op.parentId))
      )
        throw new AiWriteError(
          'AI_WRITE_INVALID',
          '被移除的新增节点仍被其他操作引用，请一并移除其子操作',
        )
    }
    return filtered
  }
  return next
}

/** 确认/自动应用前再核对：提案目标及受影响子树仍在本轮允许的节点集合内。 */
export function aiWriteScopeError(
  state: ServerState,
  mapId: string,
  ops: ProposalOp[],
  allowedNodeIds: Iterable<string>,
): string | null {
  const map = state.space.maps[mapId]
  if (!map || map.deletedAt !== null) return '目标脑图已不存在或已移入回收站'
  const allowed = new Set(allowedNodeIds)
  const newIds = new Set(
    ops
      .filter((op): op is Extract<ProposalOp, { type: 'add' }> => op.type === 'add')
      .map((op) => op.nodeId)
      .filter((id): id is string => typeof id === 'string'),
  )
  for (const op of ops) {
    if (op.type === 'add') {
      if (!newIds.has(op.parentId) && !allowed.has(op.parentId))
        return '提案的新增父节点已不在本轮确认的上下文范围内'
      continue
    }
    if (!allowed.has(op.nodeId)) return '提案目标已不在本轮确认的上下文范围内'
    if (op.type === 'move' && !allowed.has(op.parentId))
      return '提案的移动目标父节点不在本轮确认的上下文范围内'
    if (
      (op.type === 'delete' || op.type === 'move') &&
      !subtree(map, op.nodeId).every((id) => allowed.has(id))
    )
      return '提案将影响本轮确认的上下文范围之外的子节点'
  }
  return null
}
