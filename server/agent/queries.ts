import type { MindMap, MindNode } from '../../src/domain/types'
import type { ServerState } from '../../src/sync/protocol'

/** 单次结果容量上限；超出必须显式截断并说明原因。 */
export const QUERY_LIMITS = {
  mapsPerPage: 100,
  mapsDefault: 50,
  searchResults: 50,
  searchDefault: 20,
  searchKeywords: 100,
  subtreeDepth: 8,
  subtreeDepthDefault: 3,
  subtreeNodes: 500,
  subtreeNodesDefault: 200,
  outlineDepth: 4,
  outlineNodes: 500,
  batchNodes: 200,
  batchDefault: 100,
  resultBytes: 200 * 1024,
  textSnippet: 120,
  pathDepth: 32,
} as const

export type AgentQueryErrorCode = 'not_found' | 'invalid' | 'too_large' | 'stale'

export class AgentQueryError extends Error {
  constructor(
    readonly code: AgentQueryErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'AgentQueryError'
  }
}

export interface AuthorizedScope {
  mode: 'all' | 'maps'
  mapIds: string[]
}

export interface PageInfo {
  nextCursor: boolean
  nextPosition: unknown
  complete: boolean
  truncated: boolean
  truncation?: 'depth' | 'nodes' | 'bytes' | 'limit'
}

export interface NodeView {
  id: string
  parentId: string | null
  order: number
  text: string
  collapsed: boolean
  markers?: Record<string, string>
}

/** 字段白名单：不返回历史、草稿、认证资料、坐标样式或内部数据库字段。 */
export function nodeView(node: MindNode): NodeView {
  const view: NodeView = {
    id: node.id,
    parentId: node.parentId,
    order: node.order,
    text: node.text,
    collapsed: node.collapsed === true,
  }
  const markers: Record<string, string> = { ...(node.markers ?? {}) }
  const keys = Object.keys(markers).filter((key) => typeof markers[key] === 'string')
  if (keys.length) view.markers = Object.fromEntries(keys.sort().map((key) => [key, markers[key]!]))
  return view
}

export interface MapView {
  id: string
  title: string
  rootId: string
  updatedAt: number
  nodeCount: number
}

function mapView(map: MindMap): MapView {
  return {
    id: map.id,
    title: map.title,
    rootId: map.rootId,
    updatedAt: map.updatedAt,
    nodeCount: Object.keys(map.nodes).length,
  }
}

/** 只包含服务端已同步且不在回收站的脑图；范围外对象与不存在对象表现一致。 */
export function visibleMaps(state: ServerState, scope: AuthorizedScope): MindMap[] {
  const limited = scope.mode === 'maps' ? new Set(scope.mapIds) : null
  return Object.values(state.space.maps)
    .filter((map) => map.deletedAt === null && (!limited || limited.has(map.id)))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export function requireMap(state: ServerState, scope: AuthorizedScope, mapId: unknown): MindMap {
  if (typeof mapId !== 'string' || !mapId) throw new AgentQueryError('invalid', 'mapId 不合法')
  const map = visibleMaps(state, scope).find((candidate) => candidate.id === mapId)
  if (!map) throw new AgentQueryError('not_found', '目标脑图不存在或不可见')
  return map
}

function childrenOf(map: MindMap, parentId: string): MindNode[] {
  return Object.values(map.nodes)
    .filter((node) => node.parentId === parentId)
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** 稳定排序的节点遍历顺序：根节点开始按 order 与 id 广度优先，未连接的节点按 id 追加。 */
export function orderedNodes(map: MindMap): MindNode[] {
  const result: MindNode[] = []
  const seen = new Set<string>()
  const root = map.nodes[map.rootId]
  const queue: MindNode[] = root ? [root] : []
  while (queue.length) {
    const node = queue.shift()!
    if (seen.has(node.id)) continue
    seen.add(node.id)
    result.push(node)
    queue.push(...childrenOf(map, node.id).filter((child) => !seen.has(child.id)))
  }
  const orphans = Object.values(map.nodes)
    .filter((node) => !seen.has(node.id))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return [...result, ...orphans]
}

function nodePath(map: MindMap, nodeId: string) {
  const path: { id: string; text: string }[] = []
  let current = map.nodes[nodeId]
  const seen = new Set<string>()
  while (current && path.length < QUERY_LIMITS.pathDepth && !seen.has(current.id)) {
    seen.add(current.id)
    path.push({ id: current.id, text: current.text })
    current = current.parentId ? map.nodes[current.parentId] : undefined!
  }
  return path.reverse()
}

export function listMaps(
  state: ServerState,
  scope: AuthorizedScope,
  options: { limit?: number; position?: unknown } = {},
) {
  const limit = Math.min(
    Math.max(Number(options.limit ?? QUERY_LIMITS.mapsDefault), 1),
    QUERY_LIMITS.mapsPerPage,
  )
  const maps = visibleMaps(state, scope)
    .map(mapView)
    .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  let start = 0
  if (Array.isArray(options.position) && options.position.length === 2) {
    const [updatedAt, id] = options.position
    if (Number.isFinite(updatedAt) && typeof id === 'string')
      start = maps.findIndex(
        (map, index) =>
          map.updatedAt < Number(updatedAt) || (map.updatedAt === Number(updatedAt) && map.id > id),
      )
    if (start < 0) start = maps.length
  }
  const page = maps.slice(start, start + limit)
  const hasMore = start + page.length < maps.length
  const last = page[page.length - 1]
  return {
    data: { maps: page },
    page: {
      nextCursor: hasMore,
      nextPosition: hasMore && last ? [last.updatedAt, last.id] : null,
      complete: !hasMore,
      truncated: false,
    } satisfies PageInfo,
  }
}

function snippet(text: string, keyword: string) {
  const index = text.toLowerCase().indexOf(keyword.toLowerCase())
  if (index < 0) return text.slice(0, QUERY_LIMITS.textSnippet)
  const start = Math.max(0, index - 40)
  const value = text.slice(start, start + QUERY_LIMITS.textSnippet)
  return `${start > 0 ? '…' : ''}${value}${start + QUERY_LIMITS.textSnippet < text.length ? '…' : ''}`
}

export function searchNodes(
  state: ServerState,
  scope: AuthorizedScope,
  options: { keyword?: unknown; mapId?: unknown; limit?: number; offset?: number } = {},
) {
  const keyword = typeof options.keyword === 'string' ? options.keyword.trim() : ''
  if (!keyword || keyword.length > QUERY_LIMITS.searchKeywords)
    throw new AgentQueryError('invalid', '搜索词不合法')
  const limit = Math.min(
    Math.max(Number(options.limit ?? QUERY_LIMITS.searchDefault), 1),
    QUERY_LIMITS.searchResults,
  )
  const offset = Math.max(Number(options.offset ?? 0), 0)
  const maps =
    options.mapId === undefined
      ? visibleMaps(state, scope)
      : [requireMap(state, scope, options.mapId)]
  const hits: {
    mapId: string
    mapTitle: string
    nodeId: string
    snippet: string
    path: { id: string; text: string }[]
  }[] = []
  const lowered = keyword.toLowerCase()
  for (const map of maps) {
    for (const node of orderedNodes(map)) {
      if (!node.text.toLowerCase().includes(lowered)) continue
      hits.push({
        mapId: map.id,
        mapTitle: map.title,
        nodeId: node.id,
        snippet: snippet(node.text, keyword),
        path: nodePath(map, node.id),
      })
      if (hits.length > offset + limit) break
    }
    if (hits.length > offset + limit) break
  }
  const page = hits.slice(offset, offset + limit)
  const hasMore = hits.length > offset + limit
  return {
    data: { keyword, results: page },
    page: {
      nextCursor: hasMore,
      nextPosition: hasMore ? offset + limit : null,
      complete: !hasMore,
      truncated: false,
    } satisfies PageInfo,
  }
}

export function getSubtree(
  state: ServerState,
  scope: AuthorizedScope,
  options: { mapId?: unknown; nodeId?: unknown; depth?: number; limit?: number } = {},
) {
  const map = requireMap(state, scope, options.mapId)
  if (typeof options.nodeId !== 'string' || !options.nodeId)
    throw new AgentQueryError('invalid', 'nodeId 不合法')
  const start = map.nodes[options.nodeId]
  if (!start) throw new AgentQueryError('not_found', '目标节点不存在或不可见')
  const depth = Math.min(
    Math.max(Number(options.depth ?? QUERY_LIMITS.subtreeDepthDefault), 0),
    QUERY_LIMITS.subtreeDepth,
  )
  const limit = Math.min(
    Math.max(Number(options.limit ?? QUERY_LIMITS.subtreeNodesDefault), 1),
    QUERY_LIMITS.subtreeNodes,
  )
  const nodes: NodeView[] = []
  let truncated: PageInfo['truncation']
  const queue: { node: MindNode; level: number }[] = [{ node: start, level: 0 }]
  const seen = new Set<string>()
  let bytes = 0
  while (queue.length) {
    const { node, level } = queue.shift()!
    if (seen.has(node.id)) continue
    if (nodes.length >= limit) {
      truncated = 'nodes'
      break
    }
    const view = nodeView(node)
    const size = Buffer.byteLength(JSON.stringify(view), 'utf8')
    if (bytes + size > QUERY_LIMITS.resultBytes) {
      truncated = 'bytes'
      break
    }
    bytes += size
    nodes.push(view)
    seen.add(node.id)
    if (level >= depth) {
      if (childrenOf(map, node.id).length) truncated ??= 'depth'
      continue
    }
    for (const child of childrenOf(map, node.id)) queue.push({ node: child, level: level + 1 })
  }
  const complete = !truncated && queue.length === 0
  return {
    data: { mapId: map.id, nodeId: start.id, depth, nodes },
    page: {
      nextCursor: false,
      nextPosition: null,
      complete,
      truncated: !!truncated,
      ...(truncated ? { truncation: truncated } : {}),
    } satisfies PageInfo,
  }
}

export function getMapOutline(
  state: ServerState,
  scope: AuthorizedScope,
  options: { mapId?: unknown; depth?: number; limit?: number } = {},
) {
  const map = requireMap(state, scope, options.mapId)
  const depth = Math.min(Math.max(Number(options.depth ?? 2), 1), QUERY_LIMITS.outlineDepth)
  const limit = Math.min(
    Math.max(Number(options.limit ?? QUERY_LIMITS.subtreeNodesDefault), 1),
    QUERY_LIMITS.outlineNodes,
  )
  const nodes: NodeView[] = []
  let truncated: PageInfo['truncation']
  const queue: { node: MindNode; level: number }[] = map.nodes[map.rootId]
    ? [{ node: map.nodes[map.rootId], level: 0 }]
    : []
  const seen = new Set<string>()
  while (queue.length) {
    const { node, level } = queue.shift()!
    if (seen.has(node.id)) continue
    if (nodes.length >= limit) {
      truncated = 'nodes'
      break
    }
    nodes.push(nodeView(node))
    seen.add(node.id)
    if (level >= depth) {
      if (childrenOf(map, node.id).length) truncated ??= 'depth'
      continue
    }
    for (const child of childrenOf(map, node.id)) queue.push({ node: child, level: level + 1 })
  }
  return {
    data: { mapId: map.id, title: map.title, depth, nodes },
    page: {
      nextCursor: false,
      nextPosition: null,
      complete: !truncated && queue.length === 0,
      truncated: !!truncated,
      ...(truncated ? { truncation: truncated } : {}),
    } satisfies PageInfo,
  }
}

/** 整图分批读取：只在用户明确要求时使用，游标绑定版本，跨页不拼接不同版本。 */
export function getMapBatch(
  state: ServerState,
  scope: AuthorizedScope,
  options: { mapId?: unknown; limit?: number; offset?: number; fields?: unknown } = {},
) {
  const map = requireMap(state, scope, options.mapId)
  const limit = Math.min(
    Math.max(Number(options.limit ?? QUERY_LIMITS.batchDefault), 1),
    QUERY_LIMITS.batchNodes,
  )
  const offset = Math.max(Number(options.offset ?? 0), 0)
  const fields = options.fields
  const nodes: NodeView[] = []
  let bytes = 0
  const all = orderedNodes(map)
  let truncated: PageInfo['truncation']
  for (let index = offset; index < all.length; index++) {
    let view = nodeView(all[index])
    if (Array.isArray(fields) && fields.length) {
      const allowed = new Set(fields.filter((field) => typeof field === 'string'))
      view = Object.fromEntries(
        Object.entries(view).filter(
          ([key]) =>
            allowed.has(key) &&
            ['id', 'parentId', 'order', 'text', 'collapsed', 'markers'].includes(key),
        ),
      ) as NodeView
    }
    const size = Buffer.byteLength(JSON.stringify(view), 'utf8')
    if (bytes + size > QUERY_LIMITS.resultBytes) {
      truncated = 'bytes'
      break
    }
    bytes += size
    nodes.push(view)
    if (nodes.length >= limit) break
  }
  const consumed = offset + nodes.length
  const hasMore = consumed < all.length
  return {
    data: { mapId: map.id, title: map.title, nodes, total: all.length },
    page: {
      nextCursor: hasMore,
      nextPosition: hasMore ? consumed : null,
      complete: !hasMore,
      truncated: !!truncated,
      ...(truncated ? { truncation: truncated } : {}),
    } satisfies PageInfo,
  }
}
