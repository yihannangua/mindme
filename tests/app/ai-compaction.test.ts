import { describe, expect, it } from 'vitest'
import {
  compactConversationMessages,
  estimateConversationTokens,
} from '../../src/workspace/AiPanel'

const message = (
  id: string,
  role: 'user' | 'assistant',
  content: string,
  extra: Record<string, unknown> = {},
) => ({ id, role, content, status: 'complete' as const, ...extra })

describe('M3 对话自动压缩', () => {
  it('未超预算时不改动；超预算时生成可展开摘要，覆盖旧消息且保留全部原文', () => {
    const messages = Array.from({ length: 6 }, (_, index) =>
      message(
        `m-${index}`,
        index % 2 === 0 ? 'user' : 'assistant',
        `历史消息 ${index}：` + '长'.repeat(200),
      ),
    )
    const under = compactConversationMessages(messages, 10000)
    expect(under.compacted).toBe(false)
    expect(under.messages).toBe(messages)

    const before = estimateConversationTokens(messages)
    const result = compactConversationMessages(messages, 500)
    expect(result.error).toBeUndefined()
    expect(result.compacted).toBe(true)
    const summary = result.messages.find((item) => item.summaryOf?.length)
    expect(summary).toBeTruthy()
    expect(summary!.summaryOf!.length).toBeGreaterThan(0)
    expect(result.messages.length).toBe(messages.length + 1)
    expect(result.messages.some((item) => item.id === 'm-0')).toBe(true)
    expect(estimateConversationTokens(result.messages)).toBeLessThan(before)
    expect(estimateConversationTokens(result.messages)).toBeLessThanOrEqual(500)
  })

  it('按关键句抽取：位于 160 字之后的约束仍会保留，不是直接截前 160 字', () => {
    const background = '过程记录：' + '这是一段普通的过程说明。'.repeat(22)
    const requirement = '最终决定：验收时必须保留原节点，且不能静默丢失本地修改。'
    const messages = [
      message('m-long', 'user', `${background}。${requirement}`),
      message('m-later', 'assistant', '收到，后续按这个约束执行。'),
    ]
    const result = compactConversationMessages(messages, 250)
    expect(result.compacted).toBe(true)
    const summary = result.messages.find((item) => item.summaryOf?.length)!
    expect(summary.content).toContain('本地关键句摘要')
    expect(summary.content).toContain(requirement)
    expect(summary.content).not.toBe(`${messages[0].content.slice(0, 160)}…`)
    expect(estimateConversationTokens(result.messages)).toBeLessThanOrEqual(250)
  })

  it('固定消息不被压缩；固定消息本身超出预算时返回暂停错误且不改动原消息', () => {
    const messages = [
      message('pinned', 'user', '必须保留的固定任务要求：' + '长'.repeat(300), { pinned: true }),
      message('plain', 'assistant', '普通回答'),
    ]
    const result = compactConversationMessages(messages, 250)
    expect(result.compacted).toBe(false)
    expect(result.error).toContain('已固定消息仍超出上下文预算')
    expect(result.messages).toBe(messages)
  })

  it('固定消息可随摘要一起保留，不被 summaryOf 覆盖', () => {
    const messages = [
      message('pinned', 'user', '固定事项', { pinned: true }),
      ...Array.from({ length: 4 }, (_, index) =>
        message(`plain-${index}`, 'user', '较长的旧消息' + '长'.repeat(120)),
      ),
    ]
    const result = compactConversationMessages(messages, 350)
    expect(result.compacted).toBe(true)
    const summary = result.messages.find((item) => item.summaryOf?.length)!
    expect(summary.summaryOf).not.toContain('pinned')
  })
})
