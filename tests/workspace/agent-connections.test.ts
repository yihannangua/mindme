import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AgentConnections } from '../../src/workspace/AgentConnections'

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
    expect(html).toContain('Agent 连接（未启用）')
    expect(html).toContain('AGENT_READONLY=false')
    expect(html).toContain('重新创建应用容器')
    expect(html).not.toContain('创建连接')
  })

  it('启用时展示创建连接界面', () => {
    const html = render(true)
    expect(html).toContain('Agent 连接')
    expect(html).toContain('创建连接')
    expect(html).not.toContain('Agent 连接（未启用）')
  })
})
