import { selectedForest } from '../domain/branches'
import { children, makeNode, uniqueName, validateMap, validateSpace } from '../domain/model'
import { mapGroupNameKey, validateMapGroups } from '../domain/map-groups'
import {
  assert,
  clone,
  LIMITS,
  safeId,
  type Context,
  type MapContent,
  type MapGroups,
  type MindMap,
  type Space,
  type TabState,
} from '../domain/types'
import type { ImportDraft, ImportResult } from './outline'
import type { AiContextSelection, AiConversationView } from '../../shared/ai'
export const BRANCHES_MIME = 'application/x-mindme-branches+json'
export interface Backup {
  format: 'mindme'
  schemaVersion: 1
  exportedAt: number
  maps: MapContent[]
  tabs: TabState[]
  mapGroups?: MapGroups
  /** 可选：AI 对话（含消息）。旧版没有此字段的备份仍可解析。 */
  aiConversations?: AiConversationView[]
}
export function exportBackup(
  space: Space,
  now: number,
  mapId?: string,
  aiConversations: AiConversationView[] = [],
): Backup {
  const maps = Object.values(space.maps)
    .filter((map) => map.deletedAt === null && (!mapId || map.id === mapId))
    .map(({ id, title, rootId, nodes, deletedAt }) =>
      clone({ id, title, rootId, nodes, deletedAt }),
    )
  const ids = new Set(maps.map((map) => map.id))
  const mapGroups = space.mapGroups
    ? {
        groups: clone(space.mapGroups.groups),
        assignments: Object.fromEntries(
          Object.entries(space.mapGroups.assignments).filter(([mapId]) => ids.has(mapId)),
        ),
      }
    : undefined
  const conversations = aiConversations
    .filter(
      (conversation) => conversation.deletedAt === null && (!mapId || conversation.mapId === mapId),
    )
    .map(clone)
  return {
    format: 'mindme',
    schemaVersion: 1,
    exportedAt: now,
    maps,
    tabs: Object.values(space.tabs)
      .filter((tab) => ids.has(tab.mapId))
      .sort((a, b) => a.order - b.order)
      .map(clone),
    ...(mapGroups ? { mapGroups } : {}),
    ...(conversations.length ? { aiConversations: conversations } : {}),
  }
}
export function parseBackup(text: string): Backup {
  assert(text.length <= LIMITS.fileBytes, `备份文件超过 ${LIMITS.fileBytes / (1024 * 1024)} MiB`)
  let value: Backup
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('备份 JSON 格式损坏')
  }
  assert(
    value &&
      value.format === 'mindme' &&
      value.schemaVersion === 1 &&
      Array.isArray(value.maps) &&
      Array.isArray(value.tabs) &&
      Number.isFinite(value.exportedAt),
    '不支持的备份格式或版本',
  )
  assert(value.maps.length <= LIMITS.maps, '备份脑图过多')
  const ids = new Set<string>()
  for (const map of value.maps) {
    validateMap(map)
    assert(map.deletedAt === null && !ids.has(map.id), '备份包含回收站内容或重复标识')
    ids.add(map.id)
  }
  const tabs = new Set<string>()
  for (const tab of value.tabs) {
    assert(
      tab &&
        ids.has(tab.mapId) &&
        !tabs.has(tab.mapId) &&
        typeof tab.pinned === 'boolean' &&
        typeof tab.open === 'boolean' &&
        Number.isFinite(tab.order),
      '备份标签数据损坏',
    )
    tabs.add(tab.mapId)
  }
  if (value.mapGroups !== undefined) {
    const mapsById = Object.fromEntries(value.maps.map((map) => [map.id, map]))
    validateMapGroups(value.mapGroups, mapsById)
  }
  validateBackupAiConversations(value.aiConversations, ids)
  return value
}

const AI_BACKUP_LIMITS = { conversations: 1000, messages: 2000, contentChars: 500000 }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 备份内的 AI 对话是可选字段：旧备份没有此字段照常可用。 */
function validateBackupAiConversations(value: unknown, mapIds: Set<string>): void {
  if (value === undefined) return
  assert(Array.isArray(value), '备份 AI 对话格式损坏')
  assert(
    value.length <= AI_BACKUP_LIMITS.conversations,
    `备份 AI 对话超过 ${AI_BACKUP_LIMITS.conversations} 条`,
  )
  const conversationIds = new Set<string>()
  const allMessageIds = new Set<string>()
  for (const rawConversation of value) {
    assert(isRecord(rawConversation), '备份 AI 对话格式损坏')
    const conversation = rawConversation
    assert(
      typeof conversation.id === 'string' &&
        conversation.id.length > 0 &&
        conversation.id.length <= 200 &&
        !conversationIds.has(conversation.id),
      '备份 AI 对话标识不合法或重复',
    )
    conversationIds.add(conversation.id)
    assert(
      typeof conversation.title === 'string' &&
        conversation.title.trim().length > 0 &&
        conversation.title.length <= 200,
      '备份 AI 对话标题不合法',
    )
    assert(
      conversation.mapId === null ||
        (typeof conversation.mapId === 'string' && mapIds.has(conversation.mapId)),
      '备份 AI 对话关联了不存在的脑图',
    )
    assert(
      conversation.mode === 'map' || conversation.mode === 'independent',
      '备份 AI 对话模式不合法',
    )
    assert(
      Number.isFinite(conversation.createdAt) && Number.isFinite(conversation.updatedAt),
      '备份 AI 对话时间不合法',
    )
    assert(
      conversation.archivedAt === undefined ||
        conversation.archivedAt === null ||
        Number.isFinite(conversation.archivedAt),
      '备份 AI 对话归档时间不合法',
    )
    assert(
      conversation.deletedAt === undefined || conversation.deletedAt === null,
      '备份不应包含已删除的 AI 对话',
    )
    assert(
      conversation.draft === null ||
        conversation.draft === undefined ||
        isRecord(conversation.draft),
      '备份 AI 对话上下文选择不合法',
    )
    if (isRecord(conversation.draft)) {
      const draft = conversation.draft as unknown as AiContextSelection
      assert(
        typeof draft.mapId === 'string' &&
          mapIds.has(draft.mapId) &&
          Array.isArray(draft.primaryNodeIds) &&
          draft.primaryNodeIds.every((id) => typeof id === 'string') &&
          Array.isArray(draft.extraNodeIds) &&
          draft.extraNodeIds.every((id) => typeof id === 'string') &&
          typeof draft.includeAncestors === 'boolean' &&
          typeof draft.includeWholeMap === 'boolean',
        '备份 AI 对话上下文选择不合法',
      )
    }
    assert(
      Array.isArray(conversation.messages) &&
        conversation.messages.length <= AI_BACKUP_LIMITS.messages,
      '备份 AI 对话消息数量不合法',
    )
    const messageIds = new Set<string>()
    for (const rawMessage of conversation.messages as unknown[]) {
      assert(isRecord(rawMessage), '备份 AI 对话消息格式损坏')
      const message = rawMessage
      assert(
        typeof message.id === 'string' &&
          message.id.length > 0 &&
          message.id.length <= 200 &&
          !messageIds.has(message.id) &&
          !allMessageIds.has(message.id),
        '备份 AI 对话消息标识不合法或重复',
      )
      messageIds.add(message.id)
      allMessageIds.add(message.id)
      assert(message.role === 'user' || message.role === 'assistant', '备份 AI 对话消息角色不合法')
      assert(
        typeof message.content === 'string' &&
          message.content.length <= AI_BACKUP_LIMITS.contentChars,
        '备份 AI 对话消息正文不合法',
      )
      assert(
        message.status === 'streaming' ||
          message.status === 'complete' ||
          message.status === 'interrupted' ||
          message.status === 'error',
        '备份 AI 对话消息状态不合法',
      )
      assert(
        message.summaryOf === undefined ||
          (Array.isArray(message.summaryOf) &&
            message.summaryOf.every((id) => typeof id === 'string')),
        '备份 AI 对话摘要引用不合法',
      )
    }
    for (const rawMessage of conversation.messages as { summaryOf?: string[] }[]) {
      if (!rawMessage.summaryOf) continue
      assert(
        rawMessage.summaryOf.every((id) => messageIds.has(id)),
        '备份 AI 对话摘要引用了不存在的消息',
      )
    }
  }
}
export interface ImportedBackupMap {
  sourceMapId: string
  targetMapId: string
  nodeIds: Map<string, string>
}
export function importBackup(
  space: Space,
  backup: Backup,
  ctx: Context,
  onMapImported?: (mapping: ImportedBackupMap) => void,
): Space {
  const next = clone(space),
    remap = new Map<string, string>()
  for (const original of backup.maps) {
    const id = ctx.id(),
      nodeIds = new Map(Object.keys(original.nodes).map((id) => [id, ctx.id()])),
      title = uniqueName(next, original.title)
    const nodes = Object.fromEntries(
      Object.values(original.nodes).map((node) => {
        const copy = {
          ...clone(node),
          id: nodeIds.get(node.id)!,
          parentId: node.parentId ? nodeIds.get(node.parentId)! : null,
        }
        if (copy.parentId === null) copy.text = title
        return [copy.id, copy]
      }),
    )
    next.maps[id] = {
      ...clone(original),
      schemaVersion: 1,
      id,
      title,
      rootId: nodeIds.get(original.rootId)!,
      nodes,
      updatedAt: ctx.now,
      revision: 0,
      history: [],
      historyDirtySince: ctx.now,
    }
    remap.set(original.id, id)
    onMapImported?.({ sourceMapId: original.id, targetMapId: id, nodeIds })
  }
  let order = Math.max(-1, ...Object.values(next.tabs).map((tab) => tab.order)) + 1
  for (const tab of [...backup.tabs].sort((a, b) => a.order - b.order)) {
    const id = remap.get(tab.mapId)!
    next.tabs[id] = { ...tab, mapId: id, order: order++ }
  }
  for (const id of remap.values())
    if (!next.tabs[id]) next.tabs[id] = { mapId: id, order: order++, open: false, pinned: false }
  if (backup.mapGroups) {
    const current = next.mapGroups ?? { groups: [], assignments: {} }
    const groups = current.groups.map((group) => ({ ...group }))
    const groupRemap = new Map<string, string>()
    const groupIds = new Set(groups.map((group) => group.id))
    for (const group of [...backup.mapGroups.groups].sort(
      (a, b) => a.order - b.order || a.name.localeCompare(b.name),
    )) {
      const existing = groups.find(
        (item) => mapGroupNameKey(item.name) === mapGroupNameKey(group.name),
      )
      if (existing) {
        groupRemap.set(group.id, existing.id)
        continue
      }
      let id = group.id
      if (!safeId(id) || groupIds.has(id)) id = `group-${ctx.id()}`
      while (groupIds.has(id)) id = `group-${ctx.id()}`
      groups.push({
        id,
        name: group.name,
        order: Math.max(-1, ...groups.map((item) => item.order)) + 1,
      })
      groupIds.add(id)
      groupRemap.set(group.id, id)
    }
    const assignments = { ...current.assignments }
    for (const [oldMapId, oldGroupId] of Object.entries(backup.mapGroups.assignments)) {
      const newMapId = remap.get(oldMapId),
        newGroupId = groupRemap.get(oldGroupId)
      if (newMapId && newGroupId) assignments[newMapId] = newGroupId
    }
    next.mapGroups =
      groups.length || Object.keys(assignments).length ? { groups, assignments } : undefined
    if (!next.mapGroups) delete next.mapGroups
  }
  validateSpace(next)
  return next
}
export function importDrafts(
  space: Space,
  result: ImportResult,
  ctx: Context,
  target?: { mapId: string; nodeId: string },
): Space {
  const next = clone(space)
  for (const draft of result.drafts) {
    assert(draft.nodes.length > 0, '导入内容为空')
    const root = draft.nodes.filter((node) => node.parentId === null)
    assert(root.length === 1, '导入内容缺少唯一中心主题')
    const ids = new Map(draft.nodes.map((node) => [node.id, ctx.id()]))
    assert(ids.size === draft.nodes.length, '导入内容存在重复节点')
    let map: MindMap
    if (target) {
      map = next.maps[target.mapId]
      assert(map && map.deletedAt === null && map.nodes[target.nodeId], '选中的导入位置已不存在')
    } else {
      const id = ctx.id(),
        title = uniqueName(next, draft.title)
      map = {
        schemaVersion: 1,
        id,
        title,
        rootId: ids.get(root[0].id)!,
        nodes: {},
        updatedAt: ctx.now,
        revision: 0,
        deletedAt: null,
        history: [],
        historyDirtySince: ctx.now,
      }
      next.maps[id] = map
      next.tabs[id] = { mapId: id, order: Object.keys(next.tabs).length, pinned: false, open: true }
    }
    const offset = target ? children(map, target.nodeId).length : 0
    for (const [index, original] of draft.nodes.entries()) {
      const id = ids.get(original.id)!,
        parentId = original.parentId ? ids.get(original.parentId)! : (target?.nodeId ?? null)
      const node = {
        ...makeNode(id, parentId, parentId === null ? map.title : original.text, offset + index),
        markers: clone(original.markers),
        collapsed: !!original.collapsed,
        ...(original.fontFamily != null && { fontFamily: original.fontFamily }),
        ...(original.fontSize != null && { fontSize: original.fontSize }),
        ...(original.backgroundColor != null && { backgroundColor: original.backgroundColor }),
      }
      node.side = index % 4 < 2 ? 1 : -1
      map.nodes[id] = node
    }
    map.updatedAt = ctx.now
    map.historyDirtySince ??= ctx.now
  }
  validateSpace(next)
  return next
}
export function copyBranch(map: MindMap, nodeId: string): ImportDraft {
  const nodes: ImportDraft['nodes'] = []
  const visit = (id: string, parentId: string | null) => {
    const node = map.nodes[id]
    nodes.push({
      id,
      parentId,
      text: node.text,
      markers: clone(node.markers),
      collapsed: node.collapsed,
      fontFamily: node.fontFamily,
      fontSize: node.fontSize,
      backgroundColor: node.backgroundColor,
    })
    for (const child of children(map, id)) visit(child.id, id)
  }
  visit(nodeId, null)
  return { title: map.nodes[nodeId].text, nodes }
}

export function copyBranches(map: MindMap, nodeIds: string[]): ImportDraft[] {
  return selectedForest(map, nodeIds).roots.map((id) => copyBranch(map, id))
}

export function branchText(drafts: ImportDraft[]): string {
  return drafts
    .map((draft) => {
      const depths = new Map<string, number>()
      return draft.nodes
        .map((node) => {
          const depth = node.parentId ? (depths.get(node.parentId) ?? 0) + 1 : 0
          depths.set(node.id, depth)
          return `${'  '.repeat(depth)}- ${node.text}`
        })
        .join('\n')
    })
    .join('\n')
}

/** 把备份中的 AI 对话恢复为新的本地副本：新对话/消息 id，并重映射 mapId 与节点 id。 */
export function importBackupAiConversations(
  backup: Backup,
  importedMaps: Map<string, ImportedBackupMap>,
  ctx: Context,
  usedConversationIds: Set<string> = new Set(),
): AiConversationView[] {
  const result: AiConversationView[] = []
  for (const conversation of backup.aiConversations ?? []) {
    const mappedMap = conversation.mapId ? importedMaps.get(conversation.mapId) : undefined
    if (conversation.mapId && !mappedMap) continue
    let conversationId = ctx.id()
    while (usedConversationIds.has(conversationId)) conversationId = ctx.id()
    usedConversationIds.add(conversationId)
    const messageIdMap = new Map(
      conversation.messages.map((message) => [message.id, ctx.id()] as const),
    )
    const messages = conversation.messages.map((message) => {
      const next = clone(message)
      next.id = messageIdMap.get(message.id)!
      if (next.status === 'streaming') next.status = 'interrupted'
      if (next.summaryOf)
        next.summaryOf = next.summaryOf
          .map((id) => messageIdMap.get(id))
          .filter((id): id is string => !!id)
      if (next.context) {
        const contextMapId = next.context.mapId ? importedMaps.get(next.context.mapId) : undefined
        next.context = { ...next.context, mapId: contextMapId?.targetMapId ?? null }
      }
      if (next.proposals)
        next.proposals = next.proposals.map((proposal) => {
          const proposalMap = importedMaps.get(proposal.mapId)
          return proposalMap ? { ...proposal, mapId: proposalMap.targetMapId } : proposal
        })
      return next
    })
    let draft: AiContextSelection | null = conversation.draft ? clone(conversation.draft) : null
    if (draft) {
      const draftMap = importedMaps.get(draft.mapId) ?? mappedMap
      if (!draftMap) draft = null
      else {
        const remapNode = (id: string) => draftMap.nodeIds.get(id)
        draft = {
          ...draft,
          mapId: draftMap.targetMapId,
          primaryNodeIds: draft.primaryNodeIds.map(remapNode).filter((id): id is string => !!id),
          extraNodeIds: draft.extraNodeIds.map(remapNode).filter((id): id is string => !!id),
        }
      }
    }
    result.push({
      ...clone(conversation),
      id: conversationId,
      mapId: mappedMap?.targetMapId ?? null,
      draft,
      messages,
      updatedAt: ctx.now,
      archivedAt: conversation.archivedAt ?? null,
      deletedAt: null,
      rev: 0,
    })
  }
  return result
}
