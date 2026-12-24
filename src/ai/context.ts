import type { MindMap, MindNode } from '../domain/types'
import type { AiContextSelection } from '../../shared/ai'

/** 打开面板时的默认范围：当前选区（含可见节点的子树），不自动加父级/其他分支/整图。 */
export function defaultSelection(mapId: string, primaryNodeIds: string[]): AiContextSelection {
  return {
    mapId,
    primaryNodeIds: [...new Set(primaryNodeIds)],
    includeAncestors: false,
    extraNodeIds: [],
    includeWholeMap: false,
  }
}

/**
 * 打开面板/新建对话时的默认范围：有选区用选区；没有有效选区时回退到根节点
 * （根节点及其全部子节点即整张脑图，但仍是显式选中根节点的语义，不自动跨图）。
 */
export function defaultSelectionForMap(map: MindMap, primaryNodeIds: string[]): AiContextSelection {
  const valid = primaryNodeIds.filter((id) => !!map.nodes[id])
  return defaultSelection(map.id, valid.length ? valid : map.nodes[map.rootId] ? [map.rootId] : [])
}

function childrenOf(map: MindMap): Map<string | null, MindNode[]> {
  const index = new Map<string | null, MindNode[]>()
  for (const node of Object.values(map.nodes)) {
    const list = index.get(node.parentId)
    if (list) list.push(node)
    else index.set(node.parentId, [node])
  }
  for (const list of index.values())
    list.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  return index
}

/** 仅用于界面提示本地估算节点数；真正发送的正文与数量由服务端重新构建。 */
export function selectionNodeIds(map: MindMap, selection: AiContextSelection): Set<string> {
  const index = childrenOf(map)
  const included = new Set<string>()
  if (selection.includeWholeMap) {
    for (const node of Object.values(map.nodes)) included.add(node.id)
    return included
  }
  const addSubtree = (start: string) => {
    const stack = [start]
    while (stack.length) {
      const id = stack.pop()!
      if (included.has(id) || !map.nodes[id]) continue
      included.add(id)
      for (const child of index.get(id) ?? []) stack.push(child.id)
    }
  }
  for (const id of selection.primaryNodeIds) addSubtree(id)
  for (const id of selection.extraNodeIds) addSubtree(id)
  if (selection.includeAncestors) {
    for (const id of selection.primaryNodeIds) {
      let parent = map.nodes[id]?.parentId ?? null
      while (parent && map.nodes[parent]) {
        included.add(parent)
        parent = map.nodes[parent].parentId
      }
    }
  }
  return included
}

export function nodePath(map: MindMap, nodeId: string): string {
  const parts: string[] = []
  const seen = new Set<string>()
  let node: MindNode | undefined = map.nodes[nodeId]
  while (node && !seen.has(node.id)) {
    seen.add(node.id)
    parts.push(node.text || '（无文字）')
    node = node.parentId ? map.nodes[node.parentId] : undefined
  }
  return parts.reverse().join(' / ')
}

/** 查找「其他分支」候选：只匹配当前脑图，排除已在范围内的节点。 */
export function findBranchCandidates(
  map: MindMap,
  query: string,
  included: Set<string>,
  limit = 30,
): { id: string; path: string }[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const out: { id: string; path: string }[] = []
  for (const node of Object.values(map.nodes)) {
    if (included.has(node.id)) continue
    if (!node.text.toLowerCase().includes(needle)) continue
    out.push({ id: node.id, path: nodePath(map, node.id) })
    if (out.length >= limit) break
  }
  return out
}

export function truncateLabel(text: string, max = 36): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}
