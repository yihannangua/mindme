import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  AgentConnections,
  proposalItemDepths,
  proposalParentIndexes,
  withProposalInclude,
} from '../../src/workspace/AgentConnections'

function render(enabled: boolean) {
  return renderToStaticMarkup(
    createElement(AgentConnections, {
      close: () => undefined,
      csrf: 'test-csrf',
      maps: [],
      notify: () => undefined,
      enabled,
    }),
  )
}

describe('AgentConnections', () => {
  it('未启用时仍展示入口说明和服务器开启步骤', () => {
    const html = render(false)
    expect(html).toContain('外部 Agent（未启用）')
    expect(html).toContain('AGENT_READONLY=false')
    expect(html).toContain('重新创建应用容器')
    expect(html).not.toContain('创建连接')
  })

  it('启用时展示创建连接界面', () => {
    const html = render(true)
    expect(html).toContain('外部 Agent')
    expect(html).toContain('创建连接')
    expect(html).not.toContain('外部 Agent（未启用）')
    expect(html).toContain('写入操作授权')
    for (const label of ['修改文字', '新增节点', '删除节点', '移动节点', '添加图标']) {
      expect(html).toContain(label)
    }
    expect(html).toContain('单次最多节点数')
    expect(html).toContain('每日最多节点数')
    expect(html).toContain('留空 = 不限')
    expect(html).toContain('可设置的图标清单（9 类 / 93 个）')
    expect(html).toContain('mindme_get_marker_catalog')
    expect(html).toContain('允许该连接提交创建新脑图提案')
    expect(html).toContain('写入范围')
    expect(html).toContain('指定分支')
  })
})

describe('提案新增项的层级与级联选择', () => {
  const items = [
    { kind: 'add' as const, nodeId: 'a', parentId: 'root', path: [], after: 'A' },
    { kind: 'add' as const, nodeId: 'b', parentId: 'a', path: [], after: 'B' },
    { kind: 'add' as const, nodeId: 'c', parentId: 'a', path: [], after: 'C' },
    { kind: 'add' as const, nodeId: 'b1', parentId: 'b', path: [], after: 'B1' },
    { kind: 'text' as const, nodeId: 'old', path: [], after: '改写', before: '原文' },
    { kind: 'add' as const, nodeId: 'd', parentId: 'root', path: [], after: 'D' },
  ]
  const drafts = items.map((item) => ({ text: item.after, include: true }))

  it('按新增节点之间的父子关系计算层级', () => {
    const parents = proposalParentIndexes(items)
    expect(parents).toEqual([-1, 0, 0, 1, -1, -1])
    expect(proposalItemDepths(parents)).toEqual([0, 1, 1, 2, 0, 0])
  })

  it('取消父节点会级联取消后代，但保留其它分支和文字修改项', () => {
    const parents = proposalParentIndexes(items)
    const next = withProposalInclude(drafts, parents, 0, false)
    expect(next.map((entry) => entry.include)).toEqual([false, false, false, false, true, true])
    expect(next[4].text).toBe('改写')
  })

  it('重新勾选后代时会自动勾选祖先', () => {
    const parents = proposalParentIndexes(items)
    const unchecked = withProposalInclude(drafts, parents, 0, false)
    const next = withProposalInclude(unchecked, parents, 3, true)
    expect(next.map((entry) => entry.include)).toEqual([true, true, false, true, true, true])
  })
})
