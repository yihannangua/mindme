import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { parseOutline } from '../../src/importers/outline'
import { extractContent, parseXmindContent } from '../../src/importers/xmind'
import {
  copyBranches,
  exportBackup,
  importBackup,
  importBackupAiConversations,
  importDrafts,
  parseBackup,
  type ImportedBackupMap,
} from '../../src/importers/backup'
import type { AiConversationView } from '../../shared/ai'
import { children, makeNode } from '../../src/domain/model'
import { addMapGroup, moveMapToGroup } from '../../src/domain/map-groups'
import { clone, LIMITS } from '../../src/domain/types'
import { ctx, first, seed } from '../helpers'
const xml = `<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0"><sheet><topic id="a"><title>第一张</title><children><topics type="attached"><topic id="b"><title>子主题</title><markers><marker-ref marker-id="task-half"/><marker-ref marker-id="flag-blue"/><marker-ref marker-id="unknown"/></markers></topic></topics></children></topic></sheet><sheet><topic id="c"><title>第二张</title></topic></sheet></xmap-content>`
describe('导入与备份原子边界', () => {
  it('Markdown 跳级、混合列表和多个顶层有稳定层级', () => {
    const result = parseOutline('# 计划\n### 跳级\n- 行动\n  - 子行动\n# 另一个主题')
    expect(result.drafts).toHaveLength(1)
    expect(result.drafts[0].nodes[0].text).toBe('导入的脑图')
    const nodes = result.drafts[0].nodes,
      child = nodes.find((n) => n.text === '子行动')!,
      parent = nodes.find((n) => n.text === '行动')!
    expect(child.parentId).toBe(parent.id)
  })
  it('空大纲不建图，超限和过深失败，无副作用', () => {
    const source = seed(),
      before = clone(source)
    expect(importDrafts(source, parseOutline(' \n\t'), ctx())).toEqual(before)
    expect(() =>
      parseOutline(
        Array(LIMITS.nodes + 2)
          .fill('- 节点')
          .join('\n'),
      ),
    ).toThrow(String(LIMITS.nodes))
    expect(() => parseOutline(' '.repeat(260) + '- 深层')).toThrow(String(LIMITS.depth))
    expect(source).toEqual(before)
  })
  it('XMind 多图、CRC、标记与未知项提示', () => {
    const bytes = zipSync({ 'content.xml': strToU8(xml), 'attachments/unused': new Uint8Array(50) })
    const result = parseXmindContent(extractContent(bytes))
    expect(result.drafts).toHaveLength(2)
    expect(result.drafts[0].nodes[1].markers).toEqual({ progress: '4/8', flag: 'blue' })
    expect(result.warnings.join()).toContain('unknown')
    const imported = importDrafts(seed(), result, ctx())
    expect(Object.keys(imported.maps)).toHaveLength(3)
    expect(Object.values(imported.tabs).filter((t) => t.open)).toHaveLength(3)
  })
  it.each([true, false])('插入多个分支保留目标折叠状态 %s、既有子树和源分支折叠', (collapsed) => {
    const source = seed(),
      map = first(source)
    map.nodes.a = {
      ...makeNode('a', map.rootId, '分支甲', 0),
      collapsed: true,
      markers: { flag: 'blue' },
    }
    map.nodes.child = makeNode('child', 'a', '子主题')
    map.nodes.b = makeNode('b', map.rootId, '分支乙', 1)
    map.nodes.target = { ...makeNode('target', map.rootId, '目标', 2), collapsed }
    map.nodes.existing = makeNode('existing', 'target', '原有子主题')
    const before = clone(source),
      result = { drafts: copyBranches(map, ['a', 'b']), warnings: [] },
      next = importDrafts(source, result, ctx(), { mapId: map.id, nodeId: 'target' }),
      targetMap = first(next)
    expect(targetMap.nodes.target).toEqual(before.maps[map.id].nodes.target)
    expect(children(targetMap, 'target').map((node) => node.text)).toEqual([
      '原有子主题',
      '分支甲',
      '分支乙',
    ])
    const pasted = children(targetMap, 'target')[1]
    expect(pasted.collapsed).toBe(true)
    expect(pasted.markers).toEqual({ flag: 'blue' })
    expect(children(targetMap, pasted.id).map((node) => node.text)).toEqual(['子主题'])
    expect(source).toEqual(before)
  })
  it('拒绝损坏 ZIP、CRC、重复内容、新版格式与 XML 实体', () => {
    expect(() => extractContent(new Uint8Array(50))).toThrow('损坏')
    const bytes = zipSync({ 'content.xml': strToU8(xml) }, { level: 0 })
    bytes[50] ^= 1
    expect(() => extractContent(bytes)).toThrow()
    expect(() => extractContent(zipSync({ 'content.json': strToU8('{}') }))).toThrow('新版')
    expect(() => parseXmindContent('<!DOCTYPE a [<!ENTITY x "hello">]>' + xml)).toThrow('实体')
    expect(() => parseXmindContent('<xmap-content><sheet><topic></sheet>')).toThrow('损坏')
    expect(() => parseXmindContent(xml.replace('id="b"', 'id="a"'))).toThrow('重复')
  })
  it('选中节点插入保留内容，损坏的第二张让整次失败', () => {
    const source = seed(),
      before = clone(source),
      map = first(source)
    const result = parseOutline('# 新分支\n- 新叶子')
    const next = importDrafts(source, result, ctx(), { mapId: map.id, nodeId: map.rootId })
    expect(Object.keys(next.maps)).toHaveLength(1)
    expect(Object.keys(first(next).nodes)).toHaveLength(3)
    expect(first(next).title).toBe(map.title)
    const drafts = parseXmindContent(xml)
    drafts.drafts[1].nodes[0].parentId = 'missing'
    expect(() => importDrafts(source, drafts, ctx())).toThrow()
    expect(source).toEqual(before)
  })
  it('备份往返只建新副本，保留标签相对顺序与固定状态，排除历史和回收站', () => {
    let source = seed(),
      map = first(source)
    source.tabs[map.id].pinned = true
    source = importDrafts(source, parseOutline('# 第二张\n- 内容'), ctx())
    const backup = parseBackup(JSON.stringify(exportBackup(source, 9000)))
    expect(backup.maps[0]).not.toHaveProperty('history')
    const restored = importBackup(source, backup, ctx())
    expect(Object.keys(restored.maps)).toHaveLength(4)
    expect(Object.values(restored.maps).map((m) => m.title)).toContain('测试脑图 (2)')
    const tabs = Object.values(restored.tabs).sort((a, b) => a.order - b.order)
    expect(tabs[2].pinned).toBe(true)
    expect(restored.maps[tabs[2].mapId].nodes[restored.maps[tabs[2].mapId].rootId].text).toBe(
      '测试脑图 (2)',
    )
    expect(new Set(Object.values(restored.maps).flatMap((m) => Object.keys(m.nodes))).size).toBe(6)
  })
  it('JSON 备份保留分组定义和归属并重映射新脑图', () => {
    let source = seed()
    const mapId = first(source).id
    source = moveMapToGroup(addMapGroup(source, '工作', 'group-a'), mapId, 'group-a')
    const backup = parseBackup(JSON.stringify(exportBackup(source, 9000)))
    expect(backup.mapGroups?.groups).toEqual([{ id: 'group-a', name: '工作', order: 0 }])
    expect(backup.mapGroups?.assignments).toEqual({ [mapId]: 'group-a' })
    const restored = importBackup(source, backup, ctx())
    expect(Object.keys(restored.maps)).toHaveLength(2)
    expect(restored.mapGroups?.groups).toHaveLength(1)
    const importedMapId = Object.keys(restored.maps).find((id) => id !== mapId)!
    expect(restored.mapGroups?.assignments[importedMapId]).toBe('group-a')
    const oldBackup = { ...backup }
    delete oldBackup.mapGroups
    expect(parseBackup(JSON.stringify(oldBackup)).mapGroups).toBeUndefined()
  })
  it('恶意 JSON、未知版本和悬空标签均拒绝', () => {
    expect(() => parseBackup('{')).toThrow('损坏')
    expect(() => parseBackup('{"format":"mindme","schemaVersion":999}')).toThrow('不支持')
    const backup = exportBackup(seed(), 1000)
    backup.tabs[0].mapId = 'missing'
    expect(() => parseBackup(JSON.stringify(backup))).toThrow('标签')
    const bad = exportBackup(seed(), 1000)
    Object.values(bad.maps[0].nodes)[0].markers.flag = 'invalid'
    expect(() => parseBackup(JSON.stringify(bad))).toThrow('标记')
  })
})

describe('AI 对话的备份/迁移可选字段', () => {
  const sample = (mapId: string, nodeId: string): AiConversationView => ({
    id: 'conv-backup',
    title: '备份对话',
    mapId,
    mode: 'map',
    draft: {
      mapId,
      primaryNodeIds: [nodeId],
      includeAncestors: false,
      extraNodeIds: [],
      includeWholeMap: false,
    },
    messages: [
      { id: 'msg-user', role: 'user', content: '昨天的预算', status: 'complete', createdAt: 10 },
      {
        id: 'msg-assistant',
        role: 'assistant',
        content: '好的。',
        status: 'complete',
        createdAt: 11,
        summaryOf: ['msg-user'],
        proposals: [
          {
            id: 'prop-backup',
            mapId,
            mapTitle: '测试脑图',
            summary: '改文字',
            ops: [],
            status: 'pending',
            createdAt: 12,
            expiresAt: 13,
            decidedAt: null,
            appliedRevision: null,
            conflictReason: null,
            affectedNodes: 1,
            kinds: ['text'],
            version: 1,
          },
        ],
      },
    ],
    createdAt: 100,
    updatedAt: 200,
    archivedAt: null,
    deletedAt: null,
    rev: 4,
  })

  it('旧备份没有 aiConversations 字段照常解析；带对话时可选导出、单图过滤', () => {
    const source = seed()
    const map = first(source)
    const node = Object.keys(map.nodes)[1] ?? map.rootId
    const conversation = sample(map.id, node)
    const old = exportBackup(source, 9000)
    expect(old.aiConversations).toBeUndefined()
    expect(parseBackup(JSON.stringify(old)).aiConversations).toBeUndefined()

    const backup = parseBackup(
      JSON.stringify(exportBackup(source, 9000, undefined, [conversation])),
    )
    expect(backup.aiConversations).toEqual([conversation])
    expect(exportBackup(source, 9000, map.id, [conversation]).aiConversations).toEqual([
      conversation,
    ])
    expect(
      exportBackup(source, 9000, 'another-map', [conversation]).aiConversations,
    ).toBeUndefined()
  })

  it('导入生成新副本并重映射 mapId / 节点 id / 消息 id / summaryOf / proposal.mapId', () => {
    const source = seed()
    const map = first(source)
    const node = Object.keys(map.nodes)[1] ?? map.rootId
    const conversation = sample(map.id, node)
    const backup = parseBackup(
      JSON.stringify(exportBackup(source, 9000, undefined, [conversation])),
    )
    const importedMaps = new Map<string, ImportedBackupMap>()
    const restored = importBackup(source, backup, ctx(), (mapping) =>
      importedMaps.set(mapping.sourceMapId, mapping),
    )
    const newMapId = Object.keys(restored.maps).find((id) => id !== map.id)!
    const mapping = importedMaps.get(map.id)!
    const [copy] = importBackupAiConversations(
      backup,
      importedMaps,
      ctx(),
      new Set(['conv-backup']),
    )
    expect(copy).toBeTruthy()
    expect(copy.id).not.toBe(conversation.id)
    expect(copy.mapId).toBe(newMapId)
    expect(copy.rev).toBe(0)
    expect(copy.updatedAt).toBe(1000)
    expect(copy.draft?.mapId).toBe(newMapId)
    expect(copy.draft?.primaryNodeIds).toEqual([mapping.nodeIds.get(node)!])
    expect(copy.messages[0].id).not.toBe('msg-user')
    expect(copy.messages[1].id).not.toBe('msg-assistant')
    expect(copy.messages[1].summaryOf).toEqual([copy.messages[0].id])
    expect(copy.messages[1].proposals?.[0].mapId).toBe(newMapId)
  })

  it('拒绝悬空脑图、重复消息、无效摘要引用与已删除对话', () => {
    const source = seed()
    const map = first(source)
    const conversation = sample(map.id, map.rootId)
    const base = parseBackup(JSON.stringify(exportBackup(source, 9000, undefined, [conversation])))
    const badMap = clone(base)
    badMap.aiConversations![0].mapId = 'no-such-map'
    expect(() => parseBackup(JSON.stringify(badMap))).toThrow('AI 对话')
    const badMsg = clone(base)
    badMsg.aiConversations![0].messages[1].id = 'msg-user'
    expect(() => parseBackup(JSON.stringify(badMsg))).toThrow('消息标识')
    const badSummary = clone(base)
    badSummary.aiConversations![0].messages[1].summaryOf = ['missing']
    expect(() => parseBackup(JSON.stringify(badSummary))).toThrow('摘要引用')
    const deleted = clone(base)
    deleted.aiConversations![0].deletedAt = 1
    expect(() => parseBackup(JSON.stringify(deleted))).toThrow('已删除')
  })
})
