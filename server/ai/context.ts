import type { StorageSql } from '../../shared/storage'
import { loadState } from '../../shared/state'
import {
  AI_LIMITS,
  estimateTextTokens,
  type AiContextPreview,
  type AiContextSelection,
} from '../../shared/ai'
import type { MindMap, MindNode } from '../../src/domain/types'
import type { ServerState } from '../../src/sync/protocol'

export class AiContextError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = 'AiContextError'
    this.code = code
    this.status = status
  }
}

const nodeIdPattern = /^[A-Za-z0-9_-]{1,100}$/

function readIdList(value: unknown, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value))
    throw new AiContextError('AI_CONTEXT_INVALID', `上下文选择中的 ${field} 必须是节点 id 数组`)
  if (value.length > AI_LIMITS.selectionIds)
    throw new AiContextError(
      'AI_CONTEXT_INVALID',
      `上下文选择中的节点过多（最多 ${AI_LIMITS.selectionIds} 项）`,
    )
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !nodeIdPattern.test(item))
      throw new AiContextError('AI_CONTEXT_INVALID', '上下文选择包含不合法的节点 id')
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

/** 只接受字段完整、数量受限的客户端选择描述；未知字段直接忽略。 */
export function normalizeContextSelection(raw: unknown): AiContextSelection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new AiContextError('AI_CONTEXT_INVALID', '上下文选择格式不正确')
  const record = raw as Record<string, unknown>
  if (typeof record.mapId !== 'string' || !nodeIdPattern.test(record.mapId))
    throw new AiContextError('AI_CONTEXT_INVALID', '上下文选择的脑图 id 不合法')
  const selection: AiContextSelection = {
    mapId: record.mapId,
    primaryNodeIds: readIdList(record.primaryNodeIds, 'primaryNodeIds'),
    includeAncestors: record.includeAncestors === true,
    extraNodeIds: readIdList(record.extraNodeIds, 'extraNodeIds'),
    includeWholeMap: record.includeWholeMap === true,
  }
  return selection
}

function compareNodes(a: MindNode, b: MindNode): number {
  return a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function childrenIndex(map: MindMap): Map<string | null, MindNode[]> {
  const index = new Map<string | null, MindNode[]>()
  for (const node of Object.values(map.nodes)) {
    const key = node.parentId
    const list = index.get(key)
    if (list) list.push(node)
    else index.set(key, [node])
  }
  for (const list of index.values()) list.sort(compareNodes)
  return index
}

function traverse(
  map: MindMap,
  index: Map<string | null, MindNode[]>,
  start: string,
  expectedSet: Set<string>,
  order: string[],
  visited: Set<string>,
) {
  const stack = [start]
  // 用显式栈的深度优先前序遍历；先压入反序子节点以保持 order 顺序。
  while (stack.length) {
    const id = stack.pop()!
    if (visited.has(id)) continue
    const node = map.nodes[id]
    if (!node) continue
    visited.add(id)
    if (expectedSet.has(id)) order.push(id)
    const children = index.get(id) ?? []
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i].id)
  }
}

interface OrderedContext {
  map: MindMap
  ordered: string[]
  index: Map<string | null, MindNode[]>
}

function orderIncludedNodes(state: ServerState, selection: AiContextSelection): OrderedContext {
  const map = state.space.maps[selection.mapId]
  if (!map) throw new AiContextError('AI_CONTEXT_MAP_NOT_FOUND', '找不到选择范围所在的脑图', 404)
  if (map.deletedAt !== null)
    throw new AiContextError('AI_CONTEXT_MAP_DELETED', '该脑图在回收站中，不能作为上下文')
  const index = childrenIndex(map)
  for (const id of [...selection.primaryNodeIds, ...selection.extraNodeIds])
    if (!map.nodes[id])
      throw new AiContextError(
        'AI_CONTEXT_NODE_NOT_FOUND',
        '选择范围包含不属于当前脑图的节点，已拒绝（不会自动跨脑图读取）',
      )
  const included = new Set<string>()
  const addSubtree = (start: string) => {
    const stack = [start]
    while (stack.length) {
      const id = stack.pop()!
      if (included.has(id) || !map.nodes[id]) continue
      included.add(id)
      const children = index.get(id) ?? []
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i].id)
    }
  }
  if (selection.includeWholeMap) {
    for (const node of Object.values(map.nodes)) included.add(node.id)
  } else {
    for (const id of selection.primaryNodeIds) addSubtree(id)
    for (const id of selection.extraNodeIds) addSubtree(id)
    if (selection.includeAncestors) {
      for (const id of selection.primaryNodeIds) {
        let current = map.nodes[id]?.parentId ?? null
        while (current && map.nodes[current]) {
          included.add(current)
          current = map.nodes[current].parentId
        }
      }
    }
  }
  const ordered: string[] = []
  const visited = new Set<string>()
  if (map.nodes[map.rootId]) traverse(map, index, map.rootId, included, ordered, visited)
  // 概括节点、孤儿节点不属于中心树；按稳定顺序补到末尾，保证整图语义覆盖所有节点。
  const rest = [...included]
    .filter((id) => !visited.has(id))
    .sort((a, b) => {
      const left = map.nodes[a]
      const right = map.nodes[b]
      return left && right ? compareNodes(left, right) : 0
    })
  for (const id of rest) traverse(map, index, id, included, ordered, visited)
  return { map, ordered, index }
}

function outlineLine(
  alias: string,
  text: string,
  depth: number,
  markers?: Record<string, string | null>,
): string {
  const flat = text.replace(/\r?\n/g, ' ')
  const iconEntries = Object.entries(markers ?? {}).filter(
    ([, value]) => typeof value === 'string' && value.length > 0,
  )
  const icons = iconEntries.length
    ? `（当前图标：${iconEntries.map(([category, value]) => `${category}=${value}`).join('，')}）`
    : ''
  return `${'  '.repeat(depth)}[${alias}] ${flat}${icons}`
}

function depthOf(map: MindMap, included: Set<string>, id: string): number {
  let depth = 0
  let current = map.nodes[id]?.parentId ?? null
  const seen = new Set<string>()
  while (current && included.has(current) && !seen.has(current)) {
    seen.add(current)
    depth++
    current = map.nodes[current]?.parentId ?? null
  }
  return depth
}

function headerText(map: MindMap, seq: number): string {
  return `脑图《${map.title}》· 已同步修订 ${seq}`
}

export interface BuiltContext {
  preview: AiContextPreview
  /** 发给模型的上下文正文（未截断或明确标记不完整）。 */
  text: string
  /** 别名 → 真实节点 id；只在服务端保留。 */
  aliases: Record<string, string>
  complete: boolean
}

export interface ContextBudgetOptions {
  budgetTokens: number
  contextWindow: number
  contextWindowKnown: boolean
  maxOutputTokens: number
  expectedSeq?: number | null
}

/**
 * 从服务端已同步 state 构建上下文：不信任客户端正文；默认只取所选节点子树；
 * 父级、其他分支、整图需调用方明确传入。超出预算时明确截断并报告省略量。
 */
export function buildContext(
  state: ServerState,
  rawSelection: unknown,
  options: ContextBudgetOptions,
): BuiltContext {
  const selection = normalizeContextSelection(rawSelection)
  const { map, ordered } = orderIncludedNodes(state, selection)
  const includedSet = new Set(ordered)
  const lines = ordered.map((id, index) => {
    const node = map.nodes[id]
    return outlineLine(
      `n${index + 1}`,
      node?.text ?? '',
      depthOf(map, includedSet, id),
      node?.markers,
    )
  })
  const header = headerText(map, state.seq)
  const fullBody = lines.length ? `${header}\n${lines.join('\n')}` : header
  const fullChars = fullBody.length
  const totalNodes = ordered.length
  const budget = options.budgetTokens

  let includedLines: string[] = []
  let includedCount = 0
  let omittedNodes = 0
  let truncated = false
  const aliases: Record<string, string> = {}

  if (totalNodes === 0) {
    const preview: AiContextPreview = {
      mapId: map.id,
      mapTitle: map.title,
      seq: state.seq,
      nodeCount: 0,
      charCount: header.length,
      totalNodes: 0,
      totalChars: fullChars,
      omittedNodes: 0,
      omittedChars: 0,
      truncated: false,
      includesWholeMap: selection.includeWholeMap,
      estimatedContextTokens: estimateTextTokens(header),
      budgetTokens: budget,
      contextWindow: options.contextWindow,
      contextWindowKnown: options.contextWindowKnown,
      maxOutputTokens: options.maxOutputTokens,
      stale: options.expectedSeq != null && options.expectedSeq !== state.seq,
    }
    return { preview, text: header, aliases, complete: true }
  }

  const noticeReserve = 64
  let usedTokens = estimateTextTokens(header)
  let usedChars = header.length
  for (let index = 0; index < ordered.length; index++) {
    const id = ordered[index]
    const node = map.nodes[id]
    const depth = depthOf(map, includedSet, id)
    const alias = `n${index + 1}`
    const line = outlineLine(alias, node?.text ?? '', depth, node?.markers)
    const lineTokens = estimateTextTokens(line)
    const remainingTokens = budget - noticeReserve - usedTokens
    const remainingChars = AI_LIMITS.contextChars - usedChars
    if (lineTokens <= remainingTokens && line.length <= remainingChars) {
      includedLines.push(line)
      aliases[alias] = id
      includedCount = index + 1
      usedTokens += lineTokens
      usedChars += line.length + 1
      continue
    }
    // 当前节点超出预算：尝试截断其文字本身以将这一段纳入并明示省略。
    const prefix = `${'  '.repeat(depth)}[${alias}] `
    const flat = (node?.text ?? '').replace(/\r?\n/g, ' ')
    const canFit =
      remainingTokens > estimateTextTokens(`${prefix}…`) + 4 && remainingChars > prefix.length + 2
    if (canFit) {
      let low = 0
      let high = flat.length
      let best = -1
      while (low <= high) {
        const middle = Math.floor((low + high) / 2)
        const candidate = `${prefix}${flat.slice(0, middle)}…`
        if (
          estimateTextTokens(candidate) <= remainingTokens &&
          candidate.length <= remainingChars
        ) {
          best = middle
          low = middle + 1
        } else high = middle - 1
      }
      if (best > 0) {
        includedLines.push(`${prefix}${flat.slice(0, best)}…`)
        aliases[alias] = id
        includedCount = index + 1
        usedTokens += estimateTextTokens(`${prefix}${flat.slice(0, best)}…`)
        usedChars += prefix.length + best + 1 + 1
      }
    }
    omittedNodes = totalNodes - includedCount
    truncated = true
    break
  }
  if (includedCount === totalNodes) truncated = false
  // 如果因为字符上限或预算提前结束，先把省略节点数算准。
  omittedNodes = totalNodes - includedCount

  let text = includedCount ? `${header}\n${includedLines.join('\n')}` : header
  const includedChars = text.length
  if (truncated) {
    text += `\n（注意：内容不完整，已省略 ${omittedNodes} 个节点。不得声称已读全图，如需完整内容请让用户缩小上下文范围。）`
  }
  const preview: AiContextPreview = {
    mapId: map.id,
    mapTitle: map.title,
    seq: state.seq,
    nodeCount: includedCount,
    charCount: includedChars,
    totalNodes,
    totalChars: fullChars,
    omittedNodes,
    omittedChars: Math.max(0, fullChars - includedChars),
    truncated,
    includesWholeMap: selection.includeWholeMap,
    estimatedContextTokens: estimateTextTokens(text),
    budgetTokens: budget,
    contextWindow: options.contextWindow,
    contextWindowKnown: options.contextWindowKnown,
    maxOutputTokens: options.maxOutputTokens,
    stale: options.expectedSeq != null && options.expectedSeq !== state.seq,
  }
  return { preview, text, aliases, complete: !truncated }
}

export function previewFromState(
  state: ServerState,
  rawSelection: unknown,
  options: ContextBudgetOptions,
): BuiltContext {
  return buildContext(state, rawSelection, options)
}

export function loadStateForContext(sql: StorageSql): ServerState {
  return loadState(sql)
}
