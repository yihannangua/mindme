import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { chooseOption } from './select-helpers'
import { strToU8, zipSync } from 'fflate'

// 与 playwright.node.config.ts 的 webServer 对应：Node 服务端 + 本地 mock provider。
const base = process.env.MINDME_TEST_ORIGIN ?? 'http://localhost:8792'
const e2eApiKey = 'sk-e2e-mock-key-9876'

interface MockRequest {
  url: string
  authorization: string | undefined
  body: Record<string, any>
}

async function startMockProvider() {
  const requests: MockRequest[] = []
  let slowAborted = false
  const server = createServer(async (incoming: IncomingMessage, response: ServerResponse) => {
    const parts: Buffer[] = []
    for await (const part of incoming) parts.push(Buffer.from(part))
    const raw = Buffer.concat(parts).toString('utf8')
    const body = raw ? (JSON.parse(raw) as Record<string, any>) : {}
    requests.push({ url: incoming.url ?? '/', authorization: incoming.headers.authorization, body })
    if (incoming.url?.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          data: [
            { id: 'mock-chat' },
            { id: 'mock-slow' },
            { id: 'mock-long' },
            { id: 'mock-flicker' },
          ],
        }),
      )
      return
    }
    if (!incoming.url?.endsWith('/chat/completions')) {
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    response.write('data: {"choices":[{"delta":{"reasoning_content":"先思考上下文。"}}]}\n\n')
    const lastUser = Array.isArray(body.messages)
      ? [...body.messages].reverse().find((item: any) => item?.role === 'user')
      : undefined
    const userText =
      typeof lastUser?.content === 'string'
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content
              .filter((part: any) => part?.type === 'text')
              .map((part: any) => part.text)
              .join('\n')
          : ''
    const editPrompt = /E2E_修改[:：]\s*(.+)/.exec(userText)
    if (
      editPrompt &&
      Array.isArray(body.tools) &&
      body.tools.some((tool: any) => tool?.function?.name === 'mindme_propose_changes')
    ) {
      const systemText =
        Array.isArray(body.messages) && typeof body.messages[0]?.content === 'string'
          ? body.messages[0].content
          : ''
      const aliasMatch =
        /\[(n\d+)\] (?:子主题预算甲|自动写入后的文字|确认前的新文字|编辑后的文字)/.exec(systemText)
      if (aliasMatch) {
        response.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '好的，我来提出修改提案。' } }] })}\n\n`,
        )
        const args = JSON.stringify({
          summary: '修改子主题预算甲的文字',
          ops: [{ type: 'text', node: aliasMatch[1], text: editPrompt[1].trim() }],
        })
        const cut = Math.max(1, Math.floor(args.length / 2))
        response.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_e2e_write',
                      type: 'function',
                      function: { name: 'mindme_propose_changes', arguments: args.slice(0, cut) },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        )
        response.write(
          `data: ${JSON.stringify({
            choices: [
              { delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(cut) } }] } },
            ],
          })}\n\n`,
        )
        response.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
        response.write(
          'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":8}}\n\ndata: [DONE]\n\n',
        )
        response.end()
        return
      }
    }
    if (body.model === 'mock-slow') {
      slowAborted = false
      const longReasoning = Array.from(
        { length: 32 },
        (_, index) => `思考第 ${index + 1} 行：为了找出最佳答案，继续分析上下文与约束条件。`,
      ).join('\n')
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: longReasoning } }] })}\n\n`,
      )
      const reasoningTimer = setTimeout(() => {
        if (response.destroyed) return
        response.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '\n追加思考：继续查看最新内容。' } }] })}\n\n`,
        )
      }, 80)
      response.write('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n')
      const timer = setTimeout(() => {
        if (response.destroyed) return
        response.write(
          'data: {"choices":[{"delta":{"content":"第二段"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        )
        response.end()
      }, 1000)
      response.on('close', () => {
        if (!response.writableFinished) slowAborted = true
        clearTimeout(timer)
        clearTimeout(reasoningTimer)
      })
      return
    }
    if (body.model === 'mock-flicker') {
      const reasoning = Array.from(
        { length: 18 },
        (_, index) => `思考第 ${index + 1} 行：分析上下文与约束条件，继续推导结论。`,
      ).join('\n')
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] })}\n\n`,
      )
    }
    if (body.model === 'mock-long') {
      const lines = Array.from(
        { length: 80 },
        (_, index) => `第 ${index + 1} 行：这是很长的本地 mock 回答内容。`,
      ).join('\n')
      const half = Math.floor(lines.length / 2)
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: lines.slice(0, half) } }] })}\n\n`,
      )
      setTimeout(() => {
        if (response.destroyed) return
        response.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: lines.slice(half) }, finish_reason: 'stop' }] })}\n\n`,
        )
        response.write(
          'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":800}}\n\ndata: [DONE]\n\n',
        )
        response.end()
      }, 20)
      return
    }
    const markdown = [
      '## 分析结论',
      '',
      '根据已发送的 **上下文** 回答：',
      '',
      '引用节点：[n1] 及其子树。',
      '',
      '- 要点一',
      '- 要点二',
      '',
      '```json',
      '{"ok":true}',
      '```',
      '',
      '行内代码 `inline-code`，以及 [文档链接](https://example.com)。',
    ].join('\n')
    const half = Math.floor(markdown.length / 2)
    response.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: markdown.slice(0, half) } }] })}\n\n`,
    )
    setTimeout(() => {
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: markdown.slice(half) }, finish_reason: 'stop' }] })}\n\ndata: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":8}}\n\ndata: [DONE]\n\n`,
      )
      response.end()
    }, 20)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    slowAborted: () => slowAborted,
    resetSlow: () => {
      slowAborted = false
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test.describe.serial('AI 助手 M1–M3 核心流程（拆分场景）', () => {
  let mock: Awaited<ReturnType<typeof startMockProvider>>
  let context: BrowserContext
  let page: Page
  let panel: Locator
  let node: Locator
  let dialog: Locator
  let trigger: Locator
  let composer: Locator
  let chat: MockRequest
  let pngBase64: string
  let panelAfterReload: Locator
  let anchorMarker: (name: string) => Locator

  test.beforeAll(async ({ browser }) => {
    mock = await startMockProvider()
    context = await browser.newContext()
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const login = await context.request.post(`${base}/auth/dev-login`, {
      headers: { origin: base },
      data: {},
    })
    expect(login.status()).toBe(200)
    page = await context.newPage()
    await page.addInitScript(() => {
      const anyWindow = window as any
      anyWindow.__agentToneStarts = 0
      const proto = anyWindow.OscillatorNode?.prototype
      if (!proto) return
      const originalStart = proto.start
      proto.start = function (...args: unknown[]) {
        anyWindow.__agentToneStarts += 1
        return originalStart.apply(this, args)
      }
    })
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    expect(await page.evaluate(() => (window as any).__agentToneStarts)).toBe(0)
  })

  test.afterAll(async () => {
    await context.close()
    await mock.close()
  })

  test('AI 助手 1/5：上下文选区、面板布局与宽度', async () => {
    // 无选区时点「对话」：默认以当前脑图的根节点为选区（根节点及其全部子节点）。
    await page.getByRole('button', { name: '节点 想要探索的事', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(page.locator('.mind-node.selected')).toHaveCount(0)
    await page.getByRole('button', { name: '对话', exact: true }).click()
    const rootDefaultPanel = page.getByRole('complementary', { name: 'AI 助手面板' })
    await expect(rootDefaultPanel).toBeVisible()
    await expect(rootDefaultPanel.locator('.ai-context-anchor')).toContainText('《我的第一个脑图》')
    await expect(rootDefaultPanel.getByText(/将发送/)).toContainText(/个节点/)
    const rootNode = page.getByRole('button', { name: '节点 我的第一个脑图', exact: true })
    await expect(rootNode).toHaveAttribute('aria-pressed', 'true')
    await expect(rootNode.locator('.node-ai-anchor-bot')).toBeVisible()
    await rootDefaultPanel.getByRole('button', { name: '关闭AI 助手面板' }).click()
    await expect(rootDefaultPanel).toBeHidden()

    // 准备一个带子节点的选区。
    node = page.getByRole('button', { name: '节点 想要探索的事', exact: true })
    await expect(node).toBeVisible()
    await node.click()
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: '节点 新主题', exact: true })).toHaveClass(
      /selected/,
    )
    await page.keyboard.press('Space')
    const nodeInput = page.getByLabel('编辑节点文字', { exact: true })
    await expect(nodeInput).toBeFocused()
    await nodeInput.fill('子主题预算甲')
    await nodeInput.press('Enter')
    await expect(page.getByRole('button', { name: '节点 子主题预算甲', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await node.click()

    // 右侧节点面板的旧入口已去掉。
    await expect(
      page.getByRole('button', { name: '询问 Agent / 展开主题', exact: true }),
    ).toHaveCount(0)

    // 左侧栏底部入口打开面板，并明确显示上下文来自所选节点及子树。
    const layoutBeforeOpen = await page.locator('.layout').boundingBox()
    await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
    panel = page.getByRole('complementary', { name: 'AI 助手面板' })
    await expect(panel).toBeVisible()
    await expect(panel.locator('.ai-panel-head h2')).toHaveText('AI 助手')
    const layoutAfterOpen = await page.locator('.layout').boundingBox()
    const openPanelBox = await panel.boundingBox()
    expect(layoutBeforeOpen).not.toBeNull()
    expect(layoutAfterOpen).not.toBeNull()
    expect(openPanelBox).not.toBeNull()
    // 对话窗从右侧挤出：主布局宽度缩小，右沿与面板左沿对齐，右侧节点属性仍可见且未遮挡。
    expect(layoutAfterOpen!.width).toBeLessThan(layoutBeforeOpen!.width - 100)
    expect(Math.abs(layoutAfterOpen!.x + layoutAfterOpen!.width - openPanelBox!.x)).toBeLessThan(2)
    const propertiesPanel = page.getByRole('complementary', { name: '节点属性' })
    const propertiesBox = await propertiesPanel.boundingBox()
    expect(propertiesBox).not.toBeNull()
    expect(propertiesBox!.x + propertiesBox!.width).toBeLessThanOrEqual(openPanelBox!.x + 1)
    await expect(propertiesPanel.locator('.panel-heading')).toBeInViewport()
    await expect(page.getByRole('button', { name: '收起节点面板', exact: true })).toBeInViewport()
    await expect(panel.getByRole('heading', { name: 'AI 助手', exact: true })).toBeVisible()
    await expect(panel.getByText(/M3 · 对话保存在本机/)).toHaveCount(0)
    await expect(panel.getByRole('button', { name: '当前节点', exact: true })).toBeVisible()
    await expect(panel.getByRole('button', { name: '父级', exact: true })).toBeVisible()
    await expect(panel.getByRole('button', { name: '整图', exact: true })).toBeVisible()
    await expect(panel.getByText(/真正发送的节点与正文/)).toHaveCount(0)
    anchorMarker = (name: string) =>
      page.getByRole('button', { name: `节点 ${name}`, exact: true }).locator('.node-ai-anchor')
    const parentButton = panel.getByRole('button', { name: '父级', exact: true })
    await expect(parentButton).toBeEnabled()
    await parentButton.click()
    await expect(panel.locator('.ai-context-anchor')).toContainText('《我的第一个脑图》')
    await expect(anchorMarker('我的第一个脑图')).toBeVisible()
    await expect(anchorMarker('想要探索的事')).toHaveCount(0)
    await expect(parentButton).toBeDisabled()
    await expect(parentButton).toHaveAttribute('title', '当前选区已是根节点，没有上级节点')
    await expect(panel.getByRole('button', { name: '当前节点', exact: true })).toBeDisabled()
    // 父级同时移动画布选区（蓝框）；重新点原节点并点顶栏「对话」恢复，继续后续断言。
    await page.getByRole('button', { name: '节点 想要探索的事', exact: true }).click()
    await page.getByRole('button', { name: '对话', exact: true }).click()
    await expect(panel.locator('.ai-context-anchor')).toContainText('《想要探索的事》')
    await expect(anchorMarker('想要探索的事')).toBeVisible()
    await expect(panel.getByText('本次提问基于所选：')).toBeVisible()
    await expect(panel.getByText('及其所有子节点')).toBeVisible()
    await expect(panel.getByRole('region', { name: '当前对话上下文（已收起）' })).toHaveCount(0)
    await expect(anchorMarker('想要探索的事').locator('.node-ai-anchor-bot')).toBeVisible()
    await expect(anchorMarker('想要探索的事').locator('text')).toHaveCount(0)
    await expect(anchorMarker('子主题预算甲')).toHaveCount(0)

    // 选中另一个节点后点顶栏「对话」，上下文重新锚定；节点徽标同步跟随。
    await panel.getByRole('button', { name: '关闭AI 助手面板' }).click()
    await expect(panel).toBeHidden()
    await expect(anchorMarker('想要探索的事')).toHaveCount(0)
    await page.getByRole('button', { name: '节点 下一步行动', exact: true }).click()
    await page.getByRole('button', { name: '对话', exact: true }).click()
    await expect(panel).toBeVisible()
    await expect(panel.getByText('《下一步行动》')).toBeVisible()
    await expect(panel.getByText(/将发送/)).toContainText(/1 个节点/)
    await expect(anchorMarker('下一步行动')).toBeVisible()
    await expect(anchorMarker('想要探索的事')).toHaveCount(0)
    await panel.getByRole('button', { name: '关闭AI 助手面板' }).click()
    await node.click()
    await page.getByRole('button', { name: '对话', exact: true }).click()
    await expect(panel).toBeVisible()
    await expect(panel.getByText('《想要探索的事》')).toBeVisible()
    await expect(panel.getByText(/将发送/)).toContainText(/2 个节点/)
    await expect(anchorMarker('想要探索的事')).toBeVisible()

    // 拖动面板左边缘调整宽度。
    const resizer = panel.getByRole('separator', { name: '调整AI 助手面板宽度' })
    await expect(resizer).toBeVisible()
    const before = await panel.boundingBox()
    const handle = await resizer.boundingBox()
    expect(before?.width).toBeGreaterThan(400)
    expect(handle).not.toBeNull()
    await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2)
    await page.mouse.down()
    await page.mouse.move(handle!.x - 120, handle!.y + handle!.height / 2, { steps: 6 })
    await page.mouse.up()
    const after = await panel.boundingBox()
    expect(after!.width).toBeGreaterThan(before!.width + 80)
  })

  test('AI 助手 2/5：模型设置、模型选择与基础问答', async () => {
    // 模型设置：密钥只写不回显，列表只显示尾号。
    await panel.getByRole('button', { name: '模型设置', exact: true }).click()
    dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('heading', { name: 'AI 助手模型设置' })).toBeVisible()
    await expect(dialog.getByRole('region', { name: '已配置的模型连接' })).toBeVisible()
    await dialog.getByRole('button', { name: '添加模型连接', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: '新增模型连接' })).toBeVisible()
    await expect(dialog.getByRole('region', { name: '已配置的模型连接' })).toHaveCount(0)
    await expect(dialog.getByRole('region', { name: 'AI 助手写入授权与限额' })).toHaveCount(0)
    await expect(dialog.getByRole('region', { name: 'AI 助手调用限额与用量' })).toHaveCount(0)
    await expect(dialog.getByText(/API 密钥只在服务器端加密保存/)).toHaveCount(0)
    await dialog.getByLabel('模型连接名称').fill('Mock E2E')
    await dialog.getByLabel('模型连接接口地址').fill(mock.baseUrl)
    await dialog.getByLabel('模型连接 API 密钥').fill(e2eApiKey)
    await dialog.getByLabel('模型连接默认模型').fill('mock-chat')
    await dialog.getByRole('button', { name: '保存模型连接' }).click()
    await expect(dialog.getByText(/已添加模型连接/)).toBeVisible()
    await expect(dialog.getByRole('heading', { name: '模型连接已添加' })).toBeVisible()
    await expect(dialog.getByRole('region', { name: '已配置的模型连接' })).toHaveCount(0)
    await dialog.getByRole('button', { name: '获取模型列表' }).click()
    const modelSelect = dialog.getByRole('combobox', { name: '从已获取的模型列表选择默认模型' })
    await expect(modelSelect).toBeVisible()
    await chooseOption(page, modelSelect, 'mock-slow')
    await expect(dialog.getByLabel('模型连接默认模型', { exact: true })).toHaveValue('mock-slow')
    await chooseOption(page, modelSelect, 'mock-chat')
    await expect(dialog.getByLabel('模型连接默认模型', { exact: true })).toHaveValue('mock-chat')
    expect(await dialog.textContent()).not.toContain(e2eApiKey)
    const settingsResponse = await context.request.get(`${base}/api/ai/settings`)
    expect(settingsResponse.status()).toBe(200)
    const settingsText = await settingsResponse.text()
    expect(settingsText).not.toContain(e2eApiKey)
    expect(settingsText).toContain('9876')
    // 取消新增表单回到已添加模型列表，可看到尾号与模型数量。
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    const providerCard = dialog.getByRole('article', { name: '模型连接 Mock E2E' })
    await expect(providerCard).toBeVisible()
    await expect(providerCard.getByText('••••9876')).toBeVisible()
    await expect(providerCard).toContainText('mock-chat')
    await expect(providerCard).toContainText('已获取 4 个模型')
    await expect(dialog.getByRole('region', { name: 'AI 助手写入授权与限额' })).toBeVisible()
    await expect(dialog.getByRole('region', { name: 'AI 助手调用限额与用量' })).toBeVisible()
    await dialog.getByRole('button', { name: '关闭对话框' }).click()

    // 设置保存后，底部模型选择器显示默认连接与模型。
    trigger = panel.getByRole('button', { name: '选择模型连接、模型与思考深度' })
    await expect(trigger).toContainText('Mock E2E')
    await expect(trigger).toContainText('mock-chat')
    await expect(panel.getByText(/将发送/)).toContainText(/2 个节点/)

    // 底部模型选择器向上弹出：切换连接/模型与思考深度。
    await trigger.click()
    const picker = panel.getByRole('dialog', { name: '选择模型连接、模型与思考深度' })
    await expect(picker).toBeVisible()
    await expect(picker.getByRole('button', { name: /Mock E2E/ })).toBeVisible()
    await expect(picker.getByRole('button', { name: 'mock-chat', exact: true })).toBeVisible()
    await expect(picker.getByRole('button', { name: 'mock-slow', exact: true })).toBeVisible()
    await expect(picker.getByRole('group', { name: '选择思考深度' })).toHaveCount(0)
    await expect(picker.getByText('该模型没有已确认支持的思考深度')).toBeVisible()
    await expect(picker.getByRole('textbox')).toHaveCount(0)
    await expect(picker.getByRole('button', { name: '模型设置', exact: true })).toHaveCount(0)
    await expect(picker.getByRole('button', { name: '新增模型连接' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(picker).toHaveCount(0)

    // 齿轮按钮为纯图标，与上传附件按钮同尺寸。
    const settingsButton = panel.getByRole('button', { name: '模型设置', exact: true })
    const uploadButton = panel.getByRole('button', { name: '上传附件', exact: true })
    await expect(settingsButton).toHaveText('')
    const settingsBox = await settingsButton.boundingBox()
    const uploadBox = await uploadButton.boundingBox()
    expect(settingsBox?.width).toBe(uploadBox?.width)
    expect(settingsBox?.height).toBe(uploadBox?.height)
    // 添加模型入口只在模型设置里；对话旁的加号已改为上传附件。
    await expect(panel.getByRole('button', { name: '添加模型连接', exact: true })).toHaveCount(0)
    await expect(uploadButton).toBeVisible()

    // Enter 发送；回复按 Markdown 渲染。
    composer = panel.getByLabel('向AI 助手提问')
    await composer.fill('请分析这份预算')
    await composer.press('Enter')
    await expect(panel.getByRole('heading', { name: '分析结论' })).toBeVisible({ timeout: 15000 })
    await expect.poll(() => page.evaluate(() => (window as any).__agentToneStarts)).toBe(2)
    await expect(panel.locator('.ai-message.assistant strong').first()).toContainText('上下文')
    await expect(panel.locator('.ai-message.assistant .ai-markdown li').first()).toContainText(
      '要点一',
    )
    await expect(
      panel.locator('.ai-message.assistant .ai-markdown pre code').first(),
    ).toContainText('ok')
    await expect(panel.locator('.ai-message.assistant .ai-md-inline-code').first()).toHaveText(
      'inline-code',
    )
    const mdLink = panel.getByRole('link', { name: '文档链接' }).first()
    await expect(mdLink).toHaveAttribute('href', 'https://example.com')
    await expect(mdLink).toHaveAttribute('target', '_blank')
    await expect(panel.locator('.ai-message.assistant .ai-markdown').first()).not.toContainText(
      '**',
    )
    await expect(panel.getByText(/输入 15 · 输出 8 tokens/)).toBeVisible()
    await expect(panel.getByText(/回答依据：修订/)).toBeVisible()
    await expect(panel.getByText(/mock-chat · 思考跟随模型/)).toBeVisible()
    await expect(panel.locator('.ai-message.assistant .ai-message-head b').first()).toHaveText(
      'Mindme AI',
    )
    const firstMarkdown = panel.locator('.ai-message.assistant .ai-markdown').first()
    await expect(firstMarkdown).toContainText('【想要探索的事】')
    await expect(firstMarkdown).not.toContainText('[n1]')
    await expect(firstMarkdown.locator('strong.ai-node-name')).toContainText('【想要探索的事】')
    await expect(firstMarkdown).not.toContainText('先思考上下文')
    const firstReasoning = panel.locator('.ai-reasoning').first()
    await expect(firstReasoning).toBeVisible()
    await expect(firstReasoning.locator('summary')).toHaveText('思考过程')
    await expect(firstReasoning).toHaveJSProperty('open', false)
    await firstReasoning.locator('summary').click()
    await expect(firstReasoning).toHaveJSProperty('open', true)
    await expect(firstReasoning.locator('.ai-reasoning-text')).toBeVisible()
    await expect(firstReasoning.locator('.ai-reasoning-text')).toContainText('先思考上下文。')
    const firstStats = panel.locator('.ai-message.assistant .ai-stream-stats').first()
    await expect(firstStats).toContainText(/用时 \d+\.\d 秒/)
    await expect(firstStats).toContainText('输入 15 · 输出 8 tokens')
    await expect(panel.getByText(/历史约 \d+ tokens/)).toBeVisible()

    // 复制按钮：纯图标、提问 hover 才出现、回答在整条消息底部常显；回答只复制正文。
    const userCopy = panel.getByRole('button', { name: '复制这条提问', exact: true }).first()
    const answerCopy = panel.getByRole('button', { name: '复制这条回答', exact: true }).first()
    const userMessage = panel.locator('.ai-message.user').first()
    const answerMessage = panel.locator('.ai-message.assistant').first()
    await expect(answerCopy).toBeVisible()
    await expect(answerCopy.locator('svg')).toHaveCount(1)
    await expect(answerCopy).toHaveText('')
    await expect(answerMessage.locator(':scope > .ai-message-box')).toHaveCount(1)
    await expect(answerMessage.locator(':scope > .ai-message-actions-assistant')).toHaveCount(1)
    await expect(
      answerMessage.locator(':scope > .ai-message-actions-assistant:last-child'),
    ).toHaveCount(1)
    await expect(
      answerMessage.locator('.ai-message-box .ai-message-actions-assistant'),
    ).toHaveCount(0)
    await expect(userMessage.locator(':scope > .ai-message-box')).toHaveCount(1)
    await expect(userMessage.locator('.ai-message-box .ai-message-actions-user')).toHaveCount(0)
    await page.mouse.move(0, 0)
    await expect(userCopy).toBeHidden()
    await userMessage.hover()
    await expect(userCopy).toBeVisible()
    await expect(userCopy.locator('svg')).toHaveCount(1)
    await expect(userCopy).toHaveText('')
    const userBox = await userMessage.locator(':scope > .ai-message-box').boundingBox()
    const userActionsBox = await userMessage
      .locator(':scope > .ai-message-actions-user')
      .boundingBox()
    const userCopyBox = await userCopy.boundingBox()
    const answerBox = await answerMessage.locator(':scope > .ai-message-box').boundingBox()
    const answerCopyBox = await answerCopy.boundingBox()
    expect(userBox).not.toBeNull()
    expect(userActionsBox).not.toBeNull()
    expect(userCopyBox).not.toBeNull()
    expect(answerBox).not.toBeNull()
    expect(answerCopyBox).not.toBeNull()
    expect(userCopyBox!.y).toBeGreaterThanOrEqual(userBox!.y + userBox!.height - 1)
    expect(userActionsBox!.x).toBeGreaterThanOrEqual(userBox!.x)
    expect(
      Math.abs(userActionsBox!.x + userActionsBox!.width - (userBox!.x + userBox!.width)),
    ).toBeLessThan(2)
    expect(answerCopyBox!.y).toBeGreaterThanOrEqual(answerBox!.y + answerBox!.height - 1)
    expect(Math.abs(answerCopyBox!.x - answerBox!.x)).toBeLessThan(2)
    // 提问框与回答框之间留出放得下复制按钮的间距。
    expect(answerBox!.y - (userBox!.y + userBox!.height)).toBeGreaterThan(20)
    await userCopy.click()
    await expect(userCopy).toHaveAttribute('data-copied', 'true')
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe('请分析这份预算')
    await answerCopy.click()
    await expect(answerCopy).toHaveAttribute('data-copied', 'true')
    await expect(userCopy).toBeHidden()
    const copiedAnswer = await page.evaluate(() => navigator.clipboard.readText())
    expect(copiedAnswer).toContain('## 分析结论')
    expect(copiedAnswer).toContain('【想要探索的事】')
    expect(copiedAnswer).not.toContain('[n1]')
    expect(copiedAnswer).not.toContain('先思考上下文')
    expect(copiedAnswer).not.toContain('已用时')
    expect(copiedAnswer).not.toContain('输入 15 · 输出 8 tokens')

    chat = mock.requests.filter((item) => item.url.endsWith('/chat/completions')).at(-1)!
    const system = chat.body.messages[0].content as string
    expect(system).toContain('想要探索的事')
    expect(system).toContain('子主题预算甲')
    expect(system).toContain('[n1]')
    expect(system).toContain('写入授权')
    expect(system).toContain('mindme_propose_changes')
    expect(system).not.toContain('下一步行动')
    expect(system).not.toContain('灵感与收集')
    expect(system).not.toContain('值得记住的事')
    expect(chat.body.tools[0].function.name).toBe('mindme_propose_changes')
    expect(chat.body.tool_choice).toBe('auto')
    expect(chat.body).not.toHaveProperty('reasoning_effort')
    expect(JSON.stringify(chat.body)).not.toContain(e2eApiKey)
    expect(chat.authorization).toBe(`Bearer ${e2eApiKey}`)
  })

  test('AI 助手 3/5：附件、长对话、停止与滚动', async () => {
    // 上传附件：Markdown、Word（.docx）、Excel（.xlsx）与图片。
    const docx = Buffer.from(
      zipSync({
        'word/document.xml': strToU8(
          '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Word 附件正文：差旅报销标准</w:t></w:r></w:p></w:body></w:document>',
        ),
      }),
    )
    const xlsx = Buffer.from(
      zipSync({
        'xl/workbook.xml': strToU8(
          '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="预算表" sheetId="1" r:id="rId1"/></sheets></workbook>',
        ),
        'xl/sharedStrings.xml': strToU8(
          '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>项目</t></si><si><t>金额</t></si></sst>',
        ),
        'xl/worksheets/sheet1.xml': strToU8(
          '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>差旅</t></is></c><c r="B2"><v>1200</v></c></row></sheetData></worksheet>',
        ),
      }),
    )
    pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const fileInput = panel.locator('.ai-file-input')
    expect(await fileInput.getAttribute('accept')).toContain('.docx')
    // 不支持的类型被拒绝且不会加入待发送列表。
    await fileInput.setInputFiles({
      name: '程序.exe',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('x'),
    })
    await expect(panel.getByText('不支持的文件类型')).toBeVisible()
    await fileInput.setInputFiles([
      {
        name: '说明.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from('## 附件说明\n- 预算要点：差旅 1200 元'),
      },
      {
        name: '制度.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: docx,
      },
      {
        name: '预算.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer: xlsx,
      },
      { name: '截图.png', mimeType: 'image/png', buffer: Buffer.from(pngBase64, 'base64') },
    ])
    const pendingAttachments = panel.getByRole('list', { name: '待发送附件' })
    await expect(pendingAttachments.locator('li')).toHaveCount(4)
    await expect(pendingAttachments).toContainText('说明.md')
    await expect(pendingAttachments).toContainText('制度.docx')
    await expect(pendingAttachments).toContainText('预算.xlsx')
    await expect(pendingAttachments).toContainText('截图.png')
    await composer.fill('请阅读这些附件')
    await panel.getByRole('button', { name: '发送', exact: true }).click()
    await expect(pendingAttachments).toHaveCount(0)
    await expect(panel.locator('.ai-message')).toHaveCount(4)
    await expect(panel.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    await expect(
      panel.getByRole('list', { name: '消息附件' }).filter({ hasText: '制度.docx' }),
    ).toBeVisible()

    const attachmentRequest = mock.requests
      .filter((item) => item.url.endsWith('/chat/completions'))
      .at(-1)!.body as {
      messages: { role: string; content: unknown; reasoning_content?: string }[]
    }
    expect(
      attachmentRequest.messages.find((message) => message.role === 'assistant')?.reasoning_content,
    ).toContain('先思考上下文')
    const attachmentMessage = attachmentRequest.messages.at(-1)!
    expect(Array.isArray(attachmentMessage.content)).toBe(true)
    const attachmentParts = attachmentMessage.content as {
      type: string
      text?: string
      image_url?: { url: string }
    }[]
    const attachmentText = attachmentParts.find((part) => part.type === 'text')?.text ?? ''
    expect(attachmentText).toContain('请阅读这些附件')
    expect(attachmentText).toContain('说明.md')
    expect(attachmentText).toContain('预算要点：差旅 1200 元')
    expect(attachmentText).toContain('制度.docx')
    expect(attachmentText).toContain('差旅报销标准')
    expect(attachmentText).toContain('预算.xlsx')
    expect(attachmentText).toContain('预算表')
    expect(attachmentText).toContain('1200')
    expect(attachmentText).toContain('截图.png')
    expect(
      attachmentParts.some(
        (part) =>
          part.type === 'image_url' && part.image_url?.url.startsWith('data:image/png;base64,'),
      ),
    ).toBe(true)

    // Shift+Enter 换行；Command+Enter 发送（与 Enter 一样）。
    await composer.fill('第一行')
    await composer.press('Shift+Enter')
    await composer.pressSequentially('第二行')
    await expect(composer).toHaveValue('第一行\n第二行')
    await composer.press('Meta+Enter')
    await expect(panel.locator('.ai-message')).toHaveCount(6)
    await expect(panel.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    await expect(panel.locator('.ai-message.user').last()).toContainText('第二行')

    // 通过弹层手填模型名 mock-long，发送长回答并验证固定头部/底部与中段滚动。
    await trigger.click()
    const pickerForLong = panel.getByRole('dialog', {
      name: '选择模型连接、模型与思考深度',
    })
    await expect(pickerForLong).toBeVisible()
    await expect(panel.locator('.ai-model-notice')).toHaveCount(0)
    await pickerForLong.getByRole('button', { name: 'mock-long', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(trigger).toContainText('mock-long')
    await expect(panel.locator('.ai-model-notice')).toContainText('后续内容将发往该服务')
    await expect(panel.locator('.ai-model-notice')).toContainText('Mock E2E · mock-long')
    await composer.fill('给我一个长回答')
    await panel.getByRole('button', { name: '发送', exact: true }).click()
    await expect(panel.getByText('第 80 行：这是很长的本地 mock 回答内容。')).toBeVisible({
      timeout: 15000,
    })
    await expect(panel.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0)
    const layout = await page.evaluate(() => {
      const panelElement = document.querySelector('.ai-panel') as HTMLElement
      const head = panelElement.querySelector('.ai-panel-head') as HTMLElement
      const footer = panelElement.querySelector('.ai-panel-footer') as HTMLElement
      const scroll = panelElement.querySelector('.ai-panel-scroll') as HTMLElement
      const panelRect = panelElement.getBoundingClientRect()
      const headRect = head.getBoundingClientRect()
      const footerRect = footer.getBoundingClientRect()
      return {
        headTop: headRect.top,
        panelTop: panelRect.top,
        panelBottom: panelRect.bottom,
        footerBottom: footerRect.bottom,
        scrollHeight: scroll.scrollHeight,
        clientHeight: scroll.clientHeight,
        headVisible: headRect.top >= 0 && headRect.bottom <= innerHeight,
        footerVisible: footerRect.top >= 0 && footerRect.bottom <= innerHeight,
      }
    })
    expect(Math.abs(layout.headTop - layout.panelTop)).toBeLessThan(1)
    expect(layout.headVisible).toBe(true)
    expect(Math.abs(layout.footerBottom - layout.panelBottom)).toBeLessThan(1)
    expect(layout.footerVisible).toBe(true)
    expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight)
    await expect(panel.getByRole('button', { name: '关闭AI 助手面板' })).toBeInViewport()
    await expect(composer).toBeInViewport()
    // 对话很长时，新对话与切换历史也必须固定在面板顶部可见。
    await expect(panel.getByRole('button', { name: '新对话', exact: true })).toBeInViewport()
    await expect(panel.getByRole('button', { name: /切换历史对话/ })).toBeInViewport()

    // 滚到最上面时，对话区底部中央出现悬浮的向下箭按钮；点击一下回到底部并消失。
    const scrollArea = panel.locator('.ai-panel-scroll')
    const scrollBottom = panel.getByRole('button', { name: '回到底部', exact: true })
    // 长回答结束后的滚动落点可能因平台字体度量有少量偏差：若按钮已出现就先归位，
    // 后续仍验证按钮的显隐、位置与点击回到底部流程。
    if (await scrollBottom.count()) await scrollBottom.click()
    await expect(scrollBottom).toHaveCount(0)
    await scrollArea.evaluate((element) => {
      element.scrollTop = 0
      element.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect(scrollBottom).toBeVisible()
    const scrollButtonBox = await scrollBottom.boundingBox()
    const scrollerBox = await scrollArea.boundingBox()
    const footerBox = await panel.locator('.ai-panel-footer').boundingBox()
    expect(scrollButtonBox).not.toBeNull()
    expect(scrollerBox).not.toBeNull()
    expect(footerBox).not.toBeNull()
    expect(scrollButtonBox!.y + scrollButtonBox!.height).toBeLessThanOrEqual(footerBox!.y + 1)
    expect(
      Math.abs(
        scrollButtonBox!.x + scrollButtonBox!.width / 2 - (scrollerBox!.x + scrollerBox!.width / 2),
      ),
    ).toBeLessThan(2)
    await scrollBottom.click()
    await expect(scrollBottom).toHaveCount(0)
    await expect
      .poll(() =>
        scrollArea.evaluate(
          (element) => element.scrollHeight - element.scrollTop - element.clientHeight,
        ),
      )
      .toBeLessThan(60)

    // 对话被顶上去后：顶部上下文收起为关键信息条，可展开恢复完整选区与预览。
    const compactContext = panel.getByRole('region', { name: '当前对话上下文（已收起）' })
    await expect(compactContext).toBeVisible()
    await expect(compactContext).toContainText('《我的第一个脑图》')
    await expect(compactContext).toContainText('基于 想要探索的事 及其子节点')
    await expect(compactContext).toContainText('2 个节点')
    const contextExpand = compactContext.getByRole('button', {
      name: '展开上下文信息与选区设置',
    })
    await expect(contextExpand).toHaveText('')
    await expect(contextExpand.locator('svg')).toHaveCount(1)
    const expandBox = await contextExpand.boundingBox()
    await contextExpand.click()
    await expect(panel.getByRole('region', { name: '上下文选择' })).toBeVisible()
    await expect(panel.getByText('本次提问基于所选：')).toBeVisible()
    await expect(panel.getByText(/将发送/)).toContainText(/2 个节点/)
    const contextCollapse = panel.getByRole('button', { name: '收起上下文信息与选区设置' })
    await expect(contextCollapse).toBeVisible()
    await expect(contextCollapse).toHaveText('')
    await expect(contextCollapse.locator('svg')).toHaveCount(1)
    const collapseBox = await contextCollapse.boundingBox()
    const modeRowBox = await panel.locator('.ai-context-controls .ai-mode-row').boundingBox()
    expect(expandBox).not.toBeNull()
    expect(collapseBox).not.toBeNull()
    expect(modeRowBox).not.toBeNull()
    expect(Math.abs(expandBox!.width - collapseBox!.width)).toBeLessThan(0.5)
    expect(Math.abs(expandBox!.x - collapseBox!.x)).toBeLessThan(0.5)
    expect(Math.abs(expandBox!.height - collapseBox!.height)).toBeLessThan(0.5)
    expect(
      Math.abs(expandBox!.y + expandBox!.height / 2 - (collapseBox!.y + collapseBox!.height / 2)),
    ).toBeLessThan(1.5)
    expect(
      Math.abs(collapseBox!.y + collapseBox!.height / 2 - (modeRowBox!.y + modeRowBox!.height / 2)),
    ).toBeLessThan(1.5)

    // 通过弹层的模型选项切到 mock-slow：停止后标记不完整，后续分片不会追加。
    await trigger.click()
    const pickerForSlow = panel.getByRole('dialog', {
      name: '选择模型连接、模型与思考深度',
    })
    await expect(pickerForSlow).toBeVisible()
    await pickerForSlow.getByRole('button', { name: 'mock-slow', exact: true }).click()
    await page.keyboard.press('Escape')
    mock.resetSlow()
    const toneStartsBeforeSlow = await page.evaluate(() => (window as any).__agentToneStarts)
    await composer.fill('慢慢回答')
    await panel.getByRole('button', { name: '发送', exact: true }).click()
    await expect(compactContext).toBeVisible()
    await expect(panel.getByText('第一段', { exact: true })).toBeVisible({ timeout: 15000 })
    const slowAssistant = panel.locator('.ai-message.assistant').last()
    await expect(slowAssistant.locator('.ai-stream-stats')).toContainText(/已用时 \d+ 秒/)
    await expect(slowAssistant.locator('.ai-stream-stats')).not.toContainText(/已用时 \d+\.\d 秒/)
    await expect(slowAssistant.locator('.ai-stream-stats')).toContainText('tokens（估算，含思考）')
    await expect(slowAssistant.locator('.ai-reasoning summary')).toHaveText('思考中…')
    const reasoningText = slowAssistant.locator('.ai-reasoning-text')
    await expect(reasoningText).toContainText('追加思考：继续查看最新内容。')
    await expect
      .poll(() => reasoningText.evaluate((element) => element.scrollHeight - element.clientHeight))
      .toBeGreaterThan(100)
    await expect
      .poll(() =>
        reasoningText.evaluate(
          (element) => element.scrollHeight - element.scrollTop - element.clientHeight,
        ),
      )
      .toBeLessThan(2)
    await expect
      .poll(() => reasoningText.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(100)
    await expect(slowAssistant.locator('.ai-reasoning')).toHaveJSProperty('open', true)
    await panel.getByRole('button', { name: '停止生成', exact: true }).click()
    await expect(panel.getByText(/已停止 · 回答不完整/)).toBeVisible({ timeout: 10000 })
    await expect(slowAssistant.locator('.ai-reasoning summary')).toHaveText('思考过程')
    await expect(slowAssistant.locator('.ai-reasoning')).toHaveJSProperty('open', false)
    await expect(slowAssistant.locator('.ai-stream-stats')).toContainText(/用时 \d+\.\d 秒/)
    const frozenStats = await slowAssistant.locator('.ai-stream-stats').innerText()
    await expect.poll(() => mock.slowAborted(), { timeout: 5000 }).toBe(true)
    await page.waitForTimeout(1200)
    await expect(panel.getByText('第二段', { exact: true })).toHaveCount(0)
    await expect(slowAssistant.locator('.ai-stream-stats')).toHaveText(frozenStats)
    expect(await page.evaluate(() => (window as any).__agentToneStarts)).toBe(toneStartsBeforeSlow)
  })

  test('AI 助手 4/5：刷新持久化、对话管理与多脑图', async () => {
    // M3：刷新后对话仍保留（IndexedDB v2 本地持久化）；随后删除旧对话，回到干净对话继续既有 M2 流程。
    await page.reload()
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: '对话', exact: true }).click()
    panelAfterReload = page.getByRole('complementary', { name: 'AI 助手面板' })
    await expect(panelAfterReload).toBeVisible()
    await expect(panelAfterReload.locator('.ai-message.user').first()).toContainText(
      '请分析这份预算',
    )
    await expect(
      panelAfterReload.locator('.ai-message.assistant .ai-markdown').first(),
    ).toContainText('分析结论')
    await expect(panelAfterReload.locator('.ai-reasoning').first()).toBeVisible()
    const persistedTitle = panelAfterReload.getByRole('button', { name: /切换历史对话/ })
    await expect(persistedTitle).toContainText('请分析这份预算')

    // M3：消息固定可持久化（Pin → 刷新后仍为已固定）。
    const firstAssistantAfterReload = panelAfterReload.locator('.ai-message.assistant').first()
    await firstAssistantAfterReload
      .getByRole('button', { name: '固定这条消息', exact: true })
      .click()
    await expect(
      firstAssistantAfterReload.getByRole('button', { name: '取消固定这条消息', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true')
    await page.waitForTimeout(500)
    await page.reload()
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: '对话', exact: true }).click()
    await expect(panelAfterReload).toBeVisible()
    await expect(panelAfterReload.locator('.ai-message.user').first()).toContainText(
      '请分析这份预算',
    )
    await expect(
      panelAfterReload.locator('.ai-message.assistant').first().locator('.ai-pin-button'),
    ).toHaveAttribute('aria-pressed', 'true')

    // M3 Plan B：对话标题打开整页「对话管理」：搜索、日期分组、筛选与每行 ⋯ 管理。
    const headerBefore = await panelAfterReload.locator('.ai-conversation-head').boundingBox()
    const newBefore = await panelAfterReload.locator('.ai-conversation-new').boundingBox()
    await persistedTitle.click()
    const m3History = panelAfterReload.getByRole('region', { name: '对话管理' })
    await expect(m3History).toBeVisible()
    const headerAfter = await panelAfterReload.locator('.ai-conversation-head').boundingBox()
    const newAfter = await panelAfterReload.locator('.ai-conversation-new').boundingBox()
    expect(headerBefore).not.toBeNull()
    expect(headerAfter).not.toBeNull()
    expect(newBefore).not.toBeNull()
    expect(newAfter).not.toBeNull()
    expect(Math.abs(headerBefore!.height - headerAfter!.height)).toBeLessThan(0.5)
    expect(Math.abs(newBefore!.width - newAfter!.width)).toBeLessThan(0.5)
    expect(Math.abs(newBefore!.height - newAfter!.height)).toBeLessThan(0.5)
    expect(Math.abs(newBefore!.x - newAfter!.x)).toBeLessThan(0.5)
    expect(Math.abs(newBefore!.y - newAfter!.y)).toBeLessThan(0.5)
    await expect(m3History.locator('.ai-conversation-history-main').first()).toHaveCSS(
      'font-size',
      '14px',
    )
    await expect(
      panelAfterReload.getByRole('button', { name: '返回对话', exact: true }),
    ).toBeVisible()
    await expect(m3History.getByLabel('搜索对话', { exact: true })).toBeVisible()
    await expect(m3History.getByRole('button', { name: /^活跃/ })).toBeVisible()
    await expect(m3History.getByRole('button', { name: /^已归档/ })).toBeVisible()
    await expect(m3History.locator('.ai-conversation-group h4').first()).toBeVisible()
    await expect(m3History.locator('li').first()).toContainText('10 条 · ')
    const activeRow = m3History.locator('li.active .ai-conversation-history-row')
    await expect(activeRow).toHaveCount(1)
    await expect(activeRow).toHaveCSS('background-color', 'rgb(231, 242, 250)')
    const activeMore = activeRow.locator('.ai-conversation-history-more')
    await expect(activeMore).toHaveCSS('border-top-width', '0px')
    const rowBox = await activeRow.boundingBox()
    const moreBox = await activeMore.boundingBox()
    expect(rowBox).not.toBeNull()
    expect(moreBox).not.toBeNull()
    expect(
      Math.abs(rowBox!.y + rowBox!.height / 2 - (moreBox!.y + moreBox!.height / 2)),
    ).toBeLessThan(1.5)
    await expect(panelAfterReload.getByRole('button', { name: '重命名', exact: true })).toHaveCount(
      0,
    )
    const managerSearch = m3History.getByLabel('搜索对话', { exact: true })
    await managerSearch.fill('不存在的标题 xyz')
    await expect(m3History.getByText('没有匹配的对话。')).toBeVisible()
    await expect(m3History.locator('li')).toHaveCount(0)
    await m3History.getByRole('button', { name: '清除搜索', exact: true }).click()
    await expect(m3History.locator('li')).toHaveCount(1)

    const rowMore = (title: string) =>
      m3History.getByRole('button', { name: `对话操作：${title}`, exact: true })
    await rowMore('请分析这份预算').click()
    await m3History
      .getByRole('menu', { name: '对话操作：请分析这份预算' })
      .getByRole('menuitem', { name: '重命名', exact: true })
      .click()
    const renameDialog = page.getByRole('dialog')
    await expect(renameDialog).toBeVisible()
    await expect(renameDialog.getByRole('heading', { name: '重命名对话' })).toBeVisible()
    const viewport = page.viewportSize()!
    const dialogBox = await renameDialog.boundingBox()
    expect(dialogBox).not.toBeNull()
    expect(Math.abs(dialogBox!.x + dialogBox!.width / 2 - viewport.width / 2)).toBeLessThan(2)
    expect(Math.abs(dialogBox!.y + dialogBox!.height / 2 - viewport.height / 2)).toBeLessThan(2)
    await expect(renameDialog.getByRole('button', { name: '取消', exact: true })).toBeVisible()
    const renameInput = renameDialog.getByLabel('对话名称', { exact: true })
    await expect(renameInput).toHaveValue('请分析这份预算')
    await renameInput.fill('   ')
    await renameDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(renameDialog.getByRole('alert')).toContainText('对话名称不能为空。')
    await expect(renameDialog).toBeVisible()
    await renameInput.fill('持久化测试对话')
    await renameDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(renameDialog).toHaveCount(0)
    await expect(m3History.getByRole('button', { name: /^持久化测试对话/ })).toBeVisible()
    await page.waitForTimeout(500)
    const serverConversations = await page.evaluate(async () => {
      const response = await fetch('/api/ai/sync?since=0')
      return (await response.json()) as {
        conversations: {
          title: string
          archivedAt: number | null
          deletedAt: number | null
          messages: { seq?: number }[]
        }[]
      }
    })
    const serverPersisted = serverConversations.conversations.find(
      (conversation) => conversation.title === '持久化测试对话' && conversation.deletedAt === null,
    )
    expect(serverPersisted).toBeTruthy()
    expect(serverPersisted!.messages.length).toBeGreaterThan(0)
    expect(serverPersisted!.messages.map((message) => message.seq)).toEqual(
      serverPersisted!.messages.map((_, index) => index),
    )

    await rowMore('持久化测试对话').click()
    await m3History
      .getByRole('menu', { name: '对话操作：持久化测试对话' })
      .getByRole('menuitem', { name: '归档', exact: true })
      .click()
    await expect(panelAfterReload.locator('.ai-conversation-notice')).toContainText(
      '已归档「持久化测试对话」',
    )
    await expect(m3History.getByText('暂无活跃对话。')).toBeVisible()
    await panelAfterReload.getByRole('button', { name: '返回对话', exact: true }).click()
    await expect(m3History).toHaveCount(0)
    await expect(panelAfterReload.getByText(/已归档 · 当前只能查看/)).toBeVisible()
    const archiveMessageCount = await panelAfterReload.locator('.ai-message').count()
    const archivedComposer = panelAfterReload.getByLabel('向AI 助手提问')
    await archivedComposer.fill('归档后不应该发送')
    await archivedComposer.press('Enter')
    await expect(panelAfterReload.getByRole('alert')).toContainText('该对话已归档')
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(archiveMessageCount)

    await persistedTitle.click()
    await expect(m3History).toBeVisible()
    await expect(m3History).toContainText('暂无活跃对话。')
    await m3History.getByRole('button', { name: /^已归档/ }).click()
    await expect(m3History.locator('li')).toHaveCount(1)
    await expect(m3History).toContainText('持久化测试对话')
    await expect(m3History.locator('.ai-conversation-archived-tag')).toHaveCount(1)
    await rowMore('持久化测试对话').click()
    await m3History
      .getByRole('menu', { name: '对话操作：持久化测试对话' })
      .getByRole('menuitem', { name: '恢复', exact: true })
      .click()
    await expect(panelAfterReload.getByText(/已归档 · 当前只能查看/)).toHaveCount(0)
    await expect(m3History.getByRole('button', { name: /^活跃/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(m3History.locator('li')).toHaveCount(1)

    await rowMore('持久化测试对话').click()
    await m3History
      .getByRole('menu', { name: '对话操作：持久化测试对话' })
      .getByRole('menuitem', { name: '删除', exact: true })
      .click()
    await expect(m3History.getByRole('alertdialog', { name: '确认删除对话' })).toBeVisible()
    await m3History.getByRole('button', { name: '确认删除', exact: true }).click()
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(0)
    await expect(panelAfterReload.getByText(/在下方输入问题/)).toBeVisible()
    await expect(panelAfterReload.getByRole('region', { name: '上下文选择' })).toBeVisible()
    await expect(persistedTitle).toContainText('新对话')

    // 剪贴板里的 Markdown / 图片文件可直接粘贴成附件，并随发送传给模型。
    await page.evaluate((png) => {
      const clipboard = new DataTransfer()
      clipboard.items.add(
        new File(['# 粘贴文档\n内容来自剪贴板'], '粘贴.md', { type: 'text/markdown' }),
      )
      const bytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0))
      clipboard.items.add(new File([bytes], '粘贴截图.png', { type: 'image/png' }))
      const textarea = document.querySelector(
        'textarea[aria-label="向AI 助手提问"]',
      ) as HTMLTextAreaElement
      textarea.focus()
      textarea.dispatchEvent(
        new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard }),
      )
    }, pngBase64)
    const pastedAttachments = panelAfterReload.getByRole('list', { name: '待发送附件' })
    await expect(pastedAttachments.locator('li')).toHaveCount(2)
    await expect(pastedAttachments).toContainText('粘贴.md')
    await expect(pastedAttachments).toContainText('粘贴截图.png')
    await panelAfterReload.getByLabel('向AI 助手提问').fill('请分析刚粘贴的附件')
    await panelAfterReload.getByRole('button', { name: '发送', exact: true }).click()
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(2)
    await expect(
      panelAfterReload.getByRole('button', { name: '停止生成', exact: true }),
    ).toHaveCount(0)

    const pasteRequest = mock.requests
      .filter((item) => item.url.endsWith('/chat/completions'))
      .at(-1)!.body as { messages: { role: string; content: unknown }[] }
    const pastedParts = pasteRequest.messages.at(-1)!.content as {
      type: string
      text?: string
      image_url?: { url: string }
    }[]
    const pastedText = pastedParts.find((part) => part.type === 'text')?.text ?? ''
    expect(pastedText).toContain('# 粘贴文档')
    expect(pastedText).toContain('粘贴.md')
    expect(pastedText).toContain('粘贴截图.png')
    expect(
      pastedParts.some(
        (part) =>
          part.type === 'image_url' && part.image_url?.url.startsWith('data:image/png;base64,'),
      ),
    ).toBe(true)

    // 多对话：新对话保留旧对话，历史列表可切换；相同脑图可有多条对话。
    const historyTrigger = panelAfterReload.getByRole('button', { name: /切换历史对话/ })
    await expect(historyTrigger).toContainText('请分析刚粘贴的附件')
    await panelAfterReload.getByRole('button', { name: '新对话', exact: true }).click()
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(0)
    await expect(historyTrigger).toContainText('新对话')
    await historyTrigger.click()
    const history = panelAfterReload.getByRole('region', { name: '对话管理' })
    await expect(history).toBeVisible()
    const closeHistory = () =>
      panelAfterReload.getByRole('button', { name: '返回对话', exact: true }).click()
    await expect(history).toContainText('当前脑图《我的第一个脑图》的对话')
    await expect(history.getByRole('listitem')).toHaveCount(2)
    await expect(history.getByRole('button', { name: /^请分析刚粘贴的附件/ })).toBeVisible()
    await closeHistory()
    await panelAfterReload.getByLabel('向AI 助手提问').fill('第二段对话')
    await panelAfterReload.getByLabel('向AI 助手提问').press('Enter')
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(2)
    await expect(
      panelAfterReload.getByRole('button', { name: '停止生成', exact: true }),
    ).toHaveCount(0)
    await expect(historyTrigger).toContainText('第二段对话')

    await historyTrigger.click()
    await expect(history.getByRole('listitem')).toHaveCount(2)
    await history.getByRole('button', { name: /^请分析刚粘贴的附件/ }).click()
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(2)
    await expect(panelAfterReload.locator('.ai-message.user').last()).toContainText(
      '请分析刚粘贴的附件',
    )
    await historyTrigger.click()
    await history.getByRole('button', { name: /^第二段对话/ }).click()
    await expect(panelAfterReload.locator('.ai-message.user').last()).toContainText('第二段对话')

    // 新建第二张脑图：自动切到该脑图的对话，原脑图对话不混入。
    await page.getByRole('button', { name: '新建脑图', exact: true }).first().click()
    const createMapDialog = page.getByRole('dialog')
    await createMapDialog.getByLabel('脑图名称', { exact: true }).fill('第二张脑图')
    await createMapDialog.getByRole('button', { name: '创建脑图', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('tab', { name: '第二张脑图', exact: true })).toBeVisible()
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(0)
    await expect(historyTrigger).toContainText('新对话')
    await historyTrigger.click()
    await expect(history).toContainText('当前脑图《第二张脑图》的对话')
    await expect(history.getByRole('listitem')).toHaveCount(1)
    await expect(history).not.toContainText('第二段对话')
    await closeHistory()
    await panelAfterReload.getByLabel('向AI 助手提问').fill('第二张脑图的对话')
    await panelAfterReload.getByLabel('向AI 助手提问').press('Enter')
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(2)
    await expect(
      panelAfterReload.getByRole('button', { name: '停止生成', exact: true }),
    ).toHaveCount(0)

    // 切回原脑图：恢复该脑图最近的历史对话，列表只有该脑图的两条对话。
    await page.getByRole('tab', { name: '我的第一个脑图', exact: true }).click()
    await expect(panelAfterReload.locator('.ai-message.user').last()).toContainText('第二段对话')
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(2)
    await historyTrigger.click()
    await expect(history).toContainText('当前脑图《我的第一个脑图》的对话')
    await expect(history.getByRole('listitem')).toHaveCount(2)
    await expect(history).not.toContainText('第二张脑图的对话')
    await closeHistory()
  })

  test('AI 助手 5/5：M2 写入提案、授权与整图', async () => {
    // M2：设置页默认五类「需确认」、限额 500 / 1000。
    await panelAfterReload.getByRole('button', { name: '模型设置', exact: true }).click()
    let m2Dialog = page.getByRole('dialog')
    await expect(m2Dialog.getByRole('region', { name: 'AI 助手写入授权与限额' })).toBeVisible()
    const usageRegion = m2Dialog.getByRole('region', { name: 'AI 助手调用限额与用量' })
    await expect(usageRegion).toBeVisible()
    await expect(m2Dialog.getByLabel('每日调用次数上限')).toHaveValue('100')
    await expect(m2Dialog.getByLabel('单次最大输出 token 上限')).toHaveValue('384000')
    await expect(usageRegion.getByText(/今日已调用 \d+ \/ 100 次/)).toBeVisible()
    for (const label of ['修改文字', '新增节点', '删除节点', '移动节点', '设置图标']) {
      await expect(
        m2Dialog
          .getByRole('group', { name: `写入策略：${label}` })
          .getByRole('button', { name: '需确认', exact: true }),
      ).toHaveAttribute('aria-pressed', 'true')
    }
    await expect(m2Dialog.getByLabel('单次自动写入节点上限')).toHaveValue('500')
    await expect(m2Dialog.getByLabel('每日自动写入节点上限')).toHaveValue('1000')
    await m2Dialog.getByRole('button', { name: '关闭对话框' }).click()

    const m2Composer = panelAfterReload.getByLabel('向AI 助手提问')
    const m2Cards = panelAfterReload.getByRole('article', { name: /写入提案：/ })

    // M2 confirm：模型 tool_call → 待确认卡片 → 编辑文字 → 确认应用。
    await m2Composer.fill('E2E_修改：确认前的新文字')
    await m2Composer.press('Enter')
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(4)
    await expect(m2Cards).toHaveCount(1)
    const confirmCard = m2Cards.first()
    await expect(confirmCard).toContainText('待确认')
    await expect(confirmCard).toContainText('确认前的新文字')
    await confirmCard.getByRole('button', { name: '编辑提案' }).click()
    const editText = confirmCard.getByLabel('提案操作 1 文字')
    await expect(editText).toHaveValue('确认前的新文字')
    await editText.fill('编辑后的文字')
    await confirmCard.getByRole('button', { name: '保存编辑' }).click()
    await expect(confirmCard).toContainText('编辑后的文字')
    await expect(confirmCard.getByRole('button', { name: '确认应用' })).toBeVisible()
    await confirmCard.getByRole('button', { name: '确认应用' }).click()
    await expect(confirmCard).toContainText('已应用')
    // 对话窗挤出了主布局，画布变窄后子节点可能暂时在视野外；适应画布后再验证节点文字。
    await page.getByRole('button', { name: '适应画布', exact: true }).click()
    await expect(page.getByRole('button', { name: '节点 编辑后的文字', exact: true })).toBeVisible({
      timeout: 10000,
    })

    // M2 auto：设置修改文字为自动应用 → 模型 tool_call → 直接应用并记账。
    await panelAfterReload.getByRole('button', { name: '模型设置', exact: true }).click()
    m2Dialog = page.getByRole('dialog')
    await m2Dialog
      .getByRole('group', { name: '写入策略：修改文字' })
      .getByRole('button', { name: '自动应用', exact: true })
      .click()
    await expect(m2Dialog.getByText(/自动应用风险提示/)).toBeVisible()
    await m2Dialog.getByRole('button', { name: '保存写入设置' }).click()
    await expect(m2Dialog.getByText('已保存写入授权与限额')).toBeVisible()
    await m2Dialog.getByRole('button', { name: '关闭对话框' }).click()
    await m2Composer.fill('E2E_修改：自动写入后的文字')
    await m2Composer.press('Enter')
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(6)
    await expect(m2Cards).toHaveCount(2)
    const autoCard = m2Cards.last()
    await expect(autoCard).toContainText('已应用')
    await expect(autoCard).toContainText('自动写入后的文字')
    await expect(
      page.getByRole('button', { name: '节点 自动写入后的文字', exact: true }),
    ).toBeVisible({ timeout: 10000 })

    // 自动写入会占用今日限额；将修改文字改回需确认。
    await panelAfterReload.getByRole('button', { name: '模型设置', exact: true }).click()
    m2Dialog = page.getByRole('dialog')
    await expect(m2Dialog.getByText(/今日已用 1 \/ 1000/)).toBeVisible()
    await m2Dialog
      .getByRole('group', { name: '写入策略：修改文字' })
      .getByRole('button', { name: '需确认', exact: true })
      .click()
    await m2Dialog.getByRole('button', { name: '保存写入设置' }).click()
    await expect(m2Dialog.getByText('已保存写入授权与限额')).toBeVisible()
    await m2Dialog.getByRole('button', { name: '关闭对话框' }).click()

    // M2 deny：拒绝不写。
    let lastMessage = panelAfterReload.locator('.ai-message').last()
    await m2Composer.fill('E2E_修改：拒绝测试的新文字')
    await m2Composer.press('Enter')
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(8)
    await expect(m2Cards).toHaveCount(3)
    const denyCard = m2Cards.last()
    await denyCard.getByRole('button', { name: '拒绝', exact: true }).click()
    await expect(denyCard).toContainText('已拒绝')
    await expect(
      page.getByRole('button', { name: '节点 拒绝测试的新文字', exact: true }),
    ).toHaveCount(0)
    await expect(
      page.getByRole('button', { name: '节点 自动写入后的文字', exact: true }),
    ).toBeVisible()

    // M2 off：写入策略「不允许」时服务端拒绝，模型不能越过，界面给出可读提示。
    await panelAfterReload.getByRole('button', { name: '模型设置', exact: true }).click()
    m2Dialog = page.getByRole('dialog')
    await m2Dialog
      .getByRole('group', { name: '写入策略：修改文字' })
      .getByRole('button', { name: '不允许', exact: true })
      .click()
    await m2Dialog.getByRole('button', { name: '保存写入设置' }).click()
    await expect(m2Dialog.getByText('已保存写入授权与限额')).toBeVisible()
    await m2Dialog.getByRole('button', { name: '关闭对话框' }).click()
    await m2Composer.fill('E2E_修改：不应写入的文字')
    await m2Composer.press('Enter')
    await expect(panelAfterReload.locator('.ai-message')).toHaveCount(10)
    lastMessage = panelAfterReload.locator('.ai-message').last()
    await expect(lastMessage.getByRole('status')).toContainText('当前写入授权不允许')
    await expect(m2Cards).toHaveCount(3)
    await expect(
      page.getByRole('button', { name: '节点 不应写入的文字', exact: true }),
    ).toHaveCount(0)

    // 整图选择时，对话依据徽标落在根节点上。
    const m2CompactContext = panelAfterReload.getByRole('region', {
      name: '当前对话上下文（已收起）',
    })
    await expect(m2CompactContext).toBeVisible()
    await m2CompactContext.getByRole('button', { name: '展开上下文信息与选区设置' }).click()
    await panelAfterReload.getByRole('button', { name: '整图', exact: true }).click()
    await panelAfterReload.getByRole('button', { name: '确认读取整图' }).click()
    await expect(anchorMarker('我的第一个脑图')).toBeVisible()
    await expect(anchorMarker('自动写入后的文字')).toHaveCount(0)
  })
})

test('阶段1 P0：真实双浏览器同步、冲突提示与本机覆盖', async ({ browser }) => {
  test.setTimeout(120000)
  const suffix = Date.now().toString().slice(-6)
  const firstTitle = `双端同步-${suffix}`
  const serverTitle1 = `服务器版本1-${suffix}`
  const localTitle1 = `本机版本1-${suffix}`
  const serverTitle2 = `服务器版本2-${suffix}`
  const localTitle2 = `本机版本2-${suffix}`

  const signIn = async () => {
    const context = await browser.newContext()
    const login = await context.request.post(`${base}/auth/dev-login`, {
      headers: { origin: base },
      data: {},
    })
    expect(login.status()).toBe(200)
    const page = await context.newPage()
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    return { context, page }
  }
  const sync = async (context: BrowserContext) => {
    const response = await context.request.get(`${base}/api/ai/sync?since=0`)
    expect(response.status()).toBe(200)
    return (await response.json()) as { conversations: any[] }
  }
  const getServerConversation = async (context: BrowserContext, id: string) =>
    (await sync(context)).conversations.find((conversation) => conversation.id === id)
  const openPanel = async (page: Page) => {
    await page.getByRole('button', { name: '对话', exact: true }).click()
    const panel = page.getByRole('complementary', { name: 'AI 助手面板' })
    await expect(panel).toBeVisible()
    await expect(panel.getByRole('button', { name: /切换历史对话/ })).toBeVisible()
    return panel
  }
  const openManager = async (panel: Locator) => {
    await panel.getByRole('button', { name: /切换历史对话/ }).click()
    const manager = panel.getByRole('region', { name: '对话管理' })
    await expect(manager).toBeVisible()
    return manager
  }
  const renameActive = async (page: Page, panel: Locator, title: string) => {
    const manager = await openManager(panel)
    await manager.locator('li.active .ai-conversation-history-more').click()
    await manager.getByRole('menuitem', { name: '重命名', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await dialog.getByLabel('对话名称', { exact: true }).fill(title)
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(manager.locator('li.active')).toContainText(title)
    return manager
  }
  const waitForServerTitle = async (context: BrowserContext, title: string) => {
    await expect
      .poll(async () =>
        (await sync(context)).conversations.some(
          (conversation) => conversation.title === title && conversation.deletedAt === null,
        ),
      )
      .toBe(true)
  }

  const A = await signIn()
  const B = await signIn()
  try {
    const panelA = await openPanel(A.page)
    const originalTitle = (
      await panelA.locator('.ai-conversation-title-text').first().innerText()
    ).trim()
    await renameActive(A.page, panelA, firstTitle)
    await A.page.getByRole('button', { name: '返回对话', exact: true }).click()
    await waitForServerTitle(A.context, firstTitle)
    const firstConv = (await sync(A.context)).conversations.find(
      (conversation) => conversation.title === firstTitle,
    )
    expect(firstConv).toBeTruthy()
    const conversationId = firstConv.id as string

    // 第二浏览器登录：打开对话管理，搜索并切换到 A 的同一对话。
    const panelB = await openPanel(B.page)
    const managerB = await openManager(panelB)
    await managerB.getByLabel('搜索对话', { exact: true }).fill(firstTitle)
    await expect(managerB.locator('li')).toHaveCount(1)
    await managerB.locator('li .ai-conversation-history-main').first().click()
    await expect(panelB.locator('.ai-conversation-title-text').first()).toHaveText(firstTitle)

    // 重载 A 重置 15s 拉取计时，等待可能的自动保存稳定。
    await A.page.reload()
    await expect(A.page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    const panelA2 = await openPanel(A.page)
    await expect(panelA2.locator('.ai-conversation-title-text').first()).toHaveText(firstTitle)
    await A.page.waitForTimeout(600)

    const sessionB = (await (await B.context.request.get(`${base}/auth/session`)).json()) as {
      csrf: string
    }
    const serverSave = async (title: string) => {
      const current = await getServerConversation(B.context, conversationId)
      expect(current).toBeTruthy()
      const response = await B.context.request.post(
        `${base}/api/ai/conversations/${conversationId}/save`,
        {
          headers: { origin: base, 'X-CSRF-Token': sessionB.csrf },
          data: {
            baseRev: current.rev,
            title,
            mapId: current.mapId,
            mode: current.mode,
            draft: current.draft,
            messages: current.messages,
            createdAt: current.createdAt,
            updatedAt: Date.now(),
            archivedAt: current.archivedAt,
          },
        },
      )
      expect(response.status()).toBe(200)
      await waitForServerTitle(B.context, title)
    }

    // 冲突 1：B 在服务器改名；A 仍用旧 rev 在界面里改名 -> 不能静默覆盖。
    await serverSave(serverTitle1)
    const managerConflict1 = await renameActive(A.page, panelA2, localTitle1)
    const conflictBanner = panelA2.locator('.ai-conversation-conflict')
    await expect(conflictBanner).toBeVisible({ timeout: 10000 })
    await expect(conflictBanner).toContainText('已在其他设备更新，本机这次修改没有保存')
    await expect(managerConflict1.locator('li.active')).toContainText(localTitle1)
    await A.page.waitForTimeout(500)
    expect((await getServerConversation(A.context, conversationId)).title).toBe(serverTitle1)
    await conflictBanner.getByRole('button', { name: '载入服务器版本', exact: true }).click()
    await expect(conflictBanner).toHaveCount(0)
    await expect(managerConflict1.locator('li.active')).toContainText(serverTitle1)

    // 重载后再次进入，再次制造冲突，这次选择用本机版本覆盖服务器。
    await A.page.reload()
    await expect(A.page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    const panelA3 = await openPanel(A.page)
    await expect(panelA3.locator('.ai-conversation-title-text').first()).toHaveText(serverTitle1)
    await A.page.waitForTimeout(600)
    await serverSave(serverTitle2)
    const managerConflict2 = await renameActive(A.page, panelA3, localTitle2)
    const conflictBanner2 = panelA3.locator('.ai-conversation-conflict')
    await expect(conflictBanner2).toBeVisible({ timeout: 10000 })
    await conflictBanner2.getByRole('button', { name: '用本机版本覆盖', exact: true }).click()
    await expect(conflictBanner2).toHaveCount(0)
    await waitForServerTitle(A.context, localTitle2)
    await expect(managerConflict2.locator('li.active')).toContainText(localTitle2)

    // 归档同步：A 归档 → B 重载后在「已归档」筛选里看到同一对话。
    await managerConflict2.locator('li.active .ai-conversation-history-more').click()
    await managerConflict2.getByRole('menuitem', { name: '归档', exact: true }).click()
    await expect(managerConflict2.locator('li.active')).toHaveCount(0)
    await expect
      .poll(async () => (await getServerConversation(A.context, conversationId)).archivedAt)
      .not.toBeNull()

    await B.page.reload()
    await expect(B.page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    const panelB2 = await openPanel(B.page)
    const managerB2 = await openManager(panelB2)
    await managerB2.getByRole('button', { name: /^已归档/ }).click()
    await managerB2.getByLabel('搜索对话', { exact: true }).fill(localTitle2)
    await expect(managerB2.locator('li')).toHaveCount(1)
    await expect(managerB2).toContainText(localTitle2)

    // 删除同步：A 删除 → B 重载后在已归档中搜索不到。
    await managerConflict2.getByRole('button', { name: /^已归档/ }).click()
    await managerConflict2.getByLabel('搜索对话', { exact: true }).fill(localTitle2)
    await expect(managerConflict2.locator('li')).toHaveCount(1)
    await managerConflict2.locator('li .ai-conversation-history-more').first().click()
    await managerConflict2.getByRole('menuitem', { name: '删除', exact: true }).click()
    const deleteDialog = managerConflict2.getByRole('alertdialog', { name: '确认删除对话' })
    await expect(deleteDialog).toBeVisible()
    await deleteDialog.getByRole('button', { name: '确认删除', exact: true }).click()
    await expect(conflictBanner2).toHaveCount(0)
    await expect
      .poll(async () => (await getServerConversation(A.context, conversationId)).deletedAt)
      .not.toBeNull()

    await B.page.reload()
    await expect(B.page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    const panelB3 = await openPanel(B.page)
    const managerB3 = await openManager(panelB3)
    await managerB3.getByRole('button', { name: /^已归档/ }).click()
    await managerB3.getByLabel('搜索对话', { exact: true }).fill(localTitle2)
    await expect(managerB3.locator('li')).toHaveCount(0)
    await expect(managerB3.getByText('没有匹配的对话。')).toBeVisible()
    void originalTitle
  } finally {
    await A.context.close()
    await B.context.close()
  }
})

test('阶段1 P0：AI 对话进入 JSON 备份与导入恢复副本', async ({ browser }, testInfo) => {
  test.setTimeout(120000)
  const context = await browser.newContext()
  try {
    const login = await context.request.post(`${base}/auth/dev-login`, {
      headers: { origin: base },
      data: {},
    })
    expect(login.status()).toBe(200)
    const page = await context.newPage()
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    const sync = async () => {
      const response = await context.request.get(`${base}/api/ai/sync?since=0`)
      expect(response.status()).toBe(200)
      return (await response.json()) as { conversations: any[] }
    }
    const before = await sync()
    expect(before.conversations.length).toBeGreaterThan(0)
    await page.getByRole('button', { name: '对话', exact: true }).click()
    const panel = page.getByRole('complementary', { name: 'AI 助手面板' })
    await expect(panel).toBeVisible()
    await expect(panel.getByRole('button', { name: /切换历史对话/ })).toBeVisible()
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            new Promise<number>((resolve) => {
              const request = indexedDB.open('mindme.v1.ai')
              request.onerror = () => resolve(0)
              request.onsuccess = () => {
                const database = request.result
                if (!database.objectStoreNames.contains('aiConversations')) {
                  resolve(0)
                  return
                }
                const countRequest = database
                  .transaction('aiConversations', 'readonly')
                  .objectStore('aiConversations')
                  .count()
                countRequest.onsuccess = () => resolve(countRequest.result)
                countRequest.onerror = () => resolve(0)
              }
            }),
        ),
      )
      .toBeGreaterThan(0)

    await page.getByRole('button', { name: '备份与恢复', exact: true }).click()
    let dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('heading', { name: '备份与恢复' })).toBeVisible()
    const downloadPromise = page.waitForEvent('download')
    await dialog.getByRole('button', { name: /^导出全空间/ }).click()
    const download = await downloadPromise
    const downloadPath = await download.path()
    expect(downloadPath).toBeTruthy()
    const backup = JSON.parse(await readFile(downloadPath!, 'utf8')) as {
      aiConversations?: { id: string; title: string; messages: unknown[] }[]
      maps: unknown[]
    }
    expect(backup.aiConversations?.length).toBe(
      before.conversations.filter((conversation) => conversation.deletedAt === null).length,
    )
    const beforeMessageCount = before.conversations
      .filter((conversation) => conversation.deletedAt === null)
      .reduce((total, conversation) => total + conversation.messages.length, 0)
    expect(
      backup.aiConversations?.reduce(
        (total, conversation) => total + conversation.messages.length,
        0,
      ),
    ).toBe(beforeMessageCount)
    const backupIds = new Set(before.conversations.map((conversation) => conversation.id))

    await dialog.getByRole('button', { name: '导入 JSON 备份', exact: true }).click()
    dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('heading', { name: '导入内容' })).toBeVisible()
    await dialog.getByRole('button', { name: 'JSON 备份', exact: true }).click()
    const importPath = testInfo.outputPath('ai-conversation-backup.json')
    await dialog.getByLabel('选择导入文件', { exact: true }).setInputFiles({
      name: 'ai-conversation-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(backup)),
    })
    void importPath
    const report = dialog.getByRole('status')
    await expect(report).toContainText('AI 对话', { timeout: 20000 })
    await expect(report).toContainText(new RegExp(`${backup.aiConversations!.length} 条 AI 对话`))
    await dialog.getByRole('button', { name: '关闭对话框' }).click()

    // 导入的对话副本在新 id 下进入服务器同步（首次加载能把本地新增识别为待同步）。
    await expect
      .poll(async () => (await sync()).conversations.length, { timeout: 20000 })
      .toBeGreaterThan(before.conversations.length)
    const after = await sync()
    const newConversations = after.conversations.filter(
      (conversation) => !backupIds.has(conversation.id),
    )
    expect(newConversations.length).toBeGreaterThanOrEqual(backup.aiConversations!.length)
    expect(newConversations.every((conversation) => conversation.deletedAt === null)).toBe(true)
    const copiedConversations = newConversations.filter((conversation) =>
      backup.aiConversations!.some(
        (original) =>
          original.title === conversation.title && original.createdAt === conversation.createdAt,
      ),
    )
    expect(copiedConversations.length).toBe(backup.aiConversations!.length)

    // UI 也能读到导入副本：导入后可能选中了另一张新图，先按副本 mapId 切到它的图。
    const copied = copiedConversations[0]
    const session = (await (await context.request.get(`${base}/auth/session`)).json()) as {
      csrf: string
    }
    const stateResponse = await context.request.post(`${base}/api/sync`, {
      headers: { origin: base, 'X-CSRF-Token': session.csrf },
      data: { schemaVersion: 1, since: 0, operations: [] },
    })
    expect(stateResponse.status()).toBe(200)
    const state = (await stateResponse.json()) as {
      space: { maps: Record<string, { title: string }> }
    }
    const copiedMapTitle = state.space.maps[copied.mapId].title
    await page.getByRole('tab', { name: copiedMapTitle, exact: true }).click()
    await panel.getByRole('button', { name: /切换历史对话/ }).click()
    const manager = panel.getByRole('region', { name: '对话管理' })
    await manager.getByLabel('搜索对话', { exact: true }).fill(copied.title)
    await expect(manager.locator('li').first()).toBeVisible()
  } finally {
    await context.close()
  }
})

test('阶段2 P1：完整用量历史可查看、导出 CSV 并清理今天以前记录', async ({ browser }) => {
  test.setTimeout(120000)
  const context = await browser.newContext()
  try {
    const login = await context.request.post(`${base}/auth/dev-login`, {
      headers: { origin: base },
      data: {},
    })
    expect(login.status()).toBe(200)
    const page = await context.newPage()
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    const beforeSettings = (await (
      await context.request.get(`${base}/api/ai/settings`)
    ).json()) as Record<string, any>
    const beforeUsage = (await (
      await context.request.get(`${base}/api/ai/usage?limit=200&offset=0`)
    ).json()) as Record<string, any>
    expect(beforeUsage.total).toBeGreaterThan(0)
    expect(beforeUsage.records).toHaveLength(Math.min(200, beforeUsage.total))
    const beforeCalls = beforeSettings.usage.calls as number

    await page.getByRole('button', { name: '对话', exact: true }).click()
    const panel = page.getByRole('complementary', { name: 'AI 助手面板' })
    await expect(panel).toBeVisible()
    await panel.getByRole('button', { name: '模型设置', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('heading', { name: 'AI 助手模型设置' })).toBeVisible()
    const retention = dialog.getByRole('combobox', { name: '用量历史保留天数' })
    await expect(retention).toContainText('180 天')
    await chooseOption(page, retention, '30 天')
    await dialog.getByRole('button', { name: '保存调用限额', exact: true }).click()
    await expect
      .poll(async () => {
        const response = await context.request.get(`${base}/api/ai/settings`)
        return ((await response.json()) as Record<string, any>).usageLimits.historyDays
      })
      .toBe(30)
    await dialog.getByRole('button', { name: '关闭对话框' }).click()
    await panel.getByRole('button', { name: '模型设置', exact: true }).click()
    await expect(
      page.getByRole('dialog').getByRole('combobox', { name: '用量历史保留天数' }),
    ).toContainText('30 天')
    await page
      .getByRole('dialog')
      .getByRole('button', { name: '查看完整用量历史', exact: true })
      .click()
    await expect(
      dialog.getByText(
        `共 ${beforeUsage.total} 条记录，已显示 ${Math.min(50, beforeUsage.total)} 条。`,
      ),
    ).toBeVisible()
    const history = dialog.getByRole('list', { name: '完整调用用量' })
    await expect(history.locator('li')).toHaveCount(Math.min(50, beforeUsage.total))

    const downloadPromise = page.waitForEvent('download')
    await dialog.getByRole('button', { name: '导出全部用量（CSV）', exact: true }).click()
    const download = await downloadPromise
    const downloadPath = await download.path()
    const csv = await readFile(downloadPath!, 'utf8')
    expect(csv).toContain('id,at_iso,at_ms,day,kind,provider_id,model')
    expect(csv).toContain(String(beforeUsage.records[0].requestId))
    expect(csv.trim().split(/\r?\n/)).toHaveLength(beforeUsage.total + 1)

    await dialog.getByRole('button', { name: '清理今天以前的用量记录', exact: true }).click()
    const confirm = dialog.getByRole('group', { name: '确认清理用量历史' })
    await expect(confirm).toContainText('今天的调用次数与限额计数不受影响')
    await confirm.getByRole('button', { name: '确认清理', exact: true }).click()
    await expect(
      dialog.getByText(/没有今天以前的用量记录|已清理 \d+ 条今天以前的用量记录/),
    ).toBeVisible()
    const afterSettings = (await (
      await context.request.get(`${base}/api/ai/settings`)
    ).json()) as Record<string, any>
    expect(afterSettings.usage.calls).toBe(beforeCalls)
    const afterUsage = (await (
      await context.request.get(`${base}/api/ai/usage?limit=1&offset=0`)
    ).json()) as Record<string, any>
    expect(afterUsage.total).toBeLessThanOrEqual(beforeUsage.total)
  } finally {
    await context.close()
  }
})

test('AI 上下文确认块在底部显示主选区、额外分支与合计', async ({ browser }) => {
  test.setTimeout(120000)
  const context = await browser.newContext()
  try {
    const login = await context.request.post(`${base}/auth/dev-login`, {
      headers: { origin: base },
      data: {},
    })
    expect(login.status()).toBe(200)
    const page = await context.newPage()
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    const title = `上下文确认-${Date.now()}`
    await page.getByRole('button', { name: '新建脑图', exact: true }).first().click()
    await page.getByLabel('脑图名称', { exact: true }).fill(title)
    await page.getByRole('button', { name: '创建脑图', exact: true }).click()
    await expect(page.getByRole('tab', { name: title, exact: true })).toBeVisible({
      timeout: 20000,
    })
    const root = page.getByRole('button', { name: `节点 ${title}`, exact: true })
    for (const label of ['想要探索的事', '参加登陆火星计划', '梳理收入与储蓄计划']) {
      await root.click()
      await page.keyboard.press('Tab')
      const fresh = page.getByRole('button', { name: '节点 新主题', exact: true })
      await expect(fresh).toHaveClass(/selected/)
      await fresh.dblclick()
      const editor = page.getByLabel('编辑节点文字', { exact: true })
      await editor.fill(label)
      await editor.press('Enter')
      await expect(page.getByRole('button', { name: `节点 ${label}`, exact: true })).toBeVisible()
    }

    await page.getByRole('button', { name: '节点 想要探索的事', exact: true }).click()
    await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
    const panel = page.getByRole('complementary', { name: 'AI 助手面板' })
    const confirm = panel.locator('.ai-context-confirm')
    await expect(confirm).toBeVisible()
    await expect(confirm).toContainText('本次提问基于所选：')
    await expect(confirm).toContainText('《想要探索的事》')
    await expect(confirm).toContainText('及其所有子节点')
    await expect(confirm).toContainText('将发送')
    await expect(confirm).toContainText(/个节点/)

    await panel.locator('.ai-branch-toggle').click()
    const search = panel.getByLabel('搜索其他分支节点', { exact: true })
    await search.fill('计划')
    await expect(panel.locator('.ai-branch-candidate')).toHaveCount(2)
    await panel.locator('.ai-branch-candidate').filter({ hasText: '参加登陆火星计划' }).click()
    await expect(panel.locator('.ai-branch-toggle')).toHaveAttribute('aria-expanded', 'true')
    await search.fill('计划')
    await panel.locator('.ai-branch-candidate').filter({ hasText: '梳理收入与储蓄计划' }).click()

    await expect(confirm).toContainText('另外加入的分支')
    await expect(confirm).toContainText('参加登陆火星计划')
    await expect(confirm).toContainText('梳理收入与储蓄计划')
    await expect(panel.locator('.ai-extra-list li')).toHaveCount(2)

    const order = await panel.evaluate((element) => {
      const summary = element.querySelector('.ai-context-confirm')
      const picker = element.querySelector('.ai-branch-picker')
      return !!(
        summary &&
        picker &&
        summary.getBoundingClientRect().top > picker.getBoundingClientRect().top
      )
    })
    expect(order).toBe(true)
  } finally {
    await context.close()
  }
})

test('阶段3 P2：提示音开关可关闭、刷新后保持，并可重新开启', async ({ browser }) => {
  test.setTimeout(120000)
  const mock = await startMockProvider()
  const context = await browser.newContext()
  try {
    const login = await context.request.post(`${base}/auth/dev-login`, {
      headers: { origin: base },
      data: {},
    })
    expect(login.status()).toBe(200)
    const session = (await (await context.request.get(`${base}/auth/session`)).json()) as {
      csrf: string
    }
    const provider = await context.request.post(`${base}/api/ai/providers`, {
      headers: { origin: base, 'X-CSRF-Token': session.csrf },
      data: {
        name: `提示音 E2E ${Date.now()}`,
        baseUrl: mock.baseUrl,
        apiKey: e2eApiKey,
        defaultModel: 'mock-chat',
        setDefault: true,
      },
    })
    expect(provider.status()).toBe(201)

    const page = await context.newPage()
    await page.addInitScript(() => {
      const anyWindow = window as any
      anyWindow.__agentToneStarts = 0
      const proto = anyWindow.OscillatorNode?.prototype
      if (!proto) return
      const originalStart = proto.start
      proto.start = function (...args: unknown[]) {
        anyWindow.__agentToneStarts += 1
        return originalStart.apply(this, args)
      }
    })
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: '节点 想要探索的事', exact: true }).click()
    await page.getByRole('button', { name: '对话', exact: true }).click()
    const panel = page.getByRole('complementary', { name: 'AI 助手面板' })
    await expect(panel).toBeVisible()

    await panel.getByRole('button', { name: '模型设置', exact: true }).click()
    let dialog = page.getByRole('dialog')
    let soundToggle = dialog.getByRole('checkbox', { name: '回答完成后播放提示音' })
    await expect(soundToggle).toBeChecked()
    await soundToggle.uncheck()
    expect(await page.evaluate(() => localStorage.getItem('mindme.ai.sound.v1'))).toBe('off')
    await dialog.getByRole('button', { name: '关闭对话框' }).click()

    const composer = panel.getByLabel('向AI 助手提问')
    const assistantCount = await panel.locator('.ai-message.assistant').count()
    await composer.fill('提示音关闭测试')
    await composer.press('Enter')
    await expect(panel.locator('.ai-message.assistant')).toHaveCount(assistantCount + 1, {
      timeout: 15000,
    })
    await expect(panel.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0, {
      timeout: 15000,
    })
    expect(await page.evaluate(() => (window as any).__agentToneStarts)).toBe(0)

    await page.reload()
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: '对话', exact: true }).click()
    const panelAfterReload = page.getByRole('complementary', { name: 'AI 助手面板' })
    await expect(panelAfterReload).toBeVisible()
    await panelAfterReload.getByRole('button', { name: '模型设置', exact: true }).click()
    dialog = page.getByRole('dialog')
    soundToggle = dialog.getByRole('checkbox', { name: '回答完成后播放提示音' })
    await expect(soundToggle).not.toBeChecked()
    await soundToggle.check()
    await dialog.getByRole('button', { name: '关闭对话框' }).click()

    const composerAfterReload = panelAfterReload.getByLabel('向AI 助手提问')
    const countAfterReload = await panelAfterReload.locator('.ai-message.assistant').count()
    await composerAfterReload.fill('提示音开启测试')
    await composerAfterReload.press('Enter')
    await expect(panelAfterReload.locator('.ai-message.assistant')).toHaveCount(
      countAfterReload + 1,
      {
        timeout: 15000,
      },
    )
    await expect(
      panelAfterReload.getByRole('button', { name: '停止生成', exact: true }),
    ).toHaveCount(0, {
      timeout: 15000,
    })
    await expect.poll(() => page.evaluate(() => (window as any).__agentToneStarts)).toBe(2)
  } finally {
    await context.close()
    await mock.close()
  }
})

test('阶段3 P2：大列表虚拟滚动', async ({ browser }) => {
  test.setTimeout(120000)
  const suffix = Date.now().toString().slice(-6)
  const oldestTitle = `大列表最末对话-${suffix}`
  const context = await browser.newContext()
  try {
    const login = await context.request.post(`${base}/auth/dev-login`, {
      headers: { origin: base },
      data: {},
    })
    expect(login.status()).toBe(200)
    const page = await context.newPage()
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    const mapId = await page.evaluate(() => {
      const raw = localStorage.getItem('mindme.workspace.v1')
      if (!raw) return null
      const workspace = JSON.parse(raw) as any
      return workspace.panes?.[workspace.activePaneId]?.mapId ?? null
    })
    expect(typeof mapId).toBe('string')
    const session = (await (await context.request.get(`${base}/auth/session`)).json()) as {
      csrf: string
    }
    const now = Date.now()
    const saveConversation = async (id: string, title: string, updatedAt: number) => {
      const response = await context.request.post(`${base}/api/ai/conversations/${id}/save`, {
        headers: { origin: base, 'X-CSRF-Token': session.csrf },
        data: {
          title,
          mapId,
          mode: 'map',
          draft: null,
          messages: [],
          createdAt: updatedAt,
          updatedAt,
          archivedAt: null,
          baseRev: 0,
        },
      })
      expect(response.status()).toBe(200)
    }
    for (let index = 0; index < 85; index++)
      await saveConversation(
        `virtual-many-${suffix}-${index}`,
        `大列表对话 ${index}`,
        now - index * 1000,
      )
    await saveConversation(`virtual-oldest-${suffix}`, oldestTitle, now - 400 * 86400000)

    await page.reload()
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: '对话', exact: true }).click()
    const panel = page.getByRole('complementary', { name: 'AI 助手面板' })
    await expect(panel).toBeVisible()
    await panel.getByRole('button', { name: /切换历史对话/ }).click()
    const manager = panel.getByRole('region', { name: '对话管理' })
    await expect(manager).toBeVisible()
    const list = manager.locator('.ai-conversation-manager-list')
    const virtualList = manager.locator('.ai-conversation-history-list-virtual')
    await expect(virtualList).toBeVisible()
    const rendered = await manager.locator('.ai-conversation-history-row').count()
    expect(rendered).toBeGreaterThan(0)
    expect(rendered).toBeLessThan(40)
    await expect(
      manager.locator('.ai-conversation-history-main').filter({ hasText: oldestTitle }),
    ).toHaveCount(0)
    const firstSetSize = await manager
      .locator('.ai-conversation-history-list-virtual > li[aria-setsize]')
      .first()
      .getAttribute('aria-setsize')
    expect(Number(firstSetSize)).toBeGreaterThan(80)

    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight
      element.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    const oldestMain = manager
      .locator('.ai-conversation-history-main')
      .filter({ hasText: oldestTitle })
    await expect(oldestMain).toBeVisible({ timeout: 10000 })
    expect(await manager.locator('.ai-conversation-history-row').count()).toBeLessThan(40)

    const oldestRow = oldestMain.locator('xpath=..')
    const more = oldestRow.getByRole('button', { name: `对话操作：${oldestTitle}`, exact: true })
    await more.click()
    const menu = manager.getByRole('menu')
    await expect(menu).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test('阶段3 P2：对话增量保存只上传新增消息，刷新后走增量同步', async ({ browser }) => {
  test.setTimeout(120000)
  const mock = await startMockProvider()
  const context = await browser.newContext()
  try {
    const login = await context.request.post(`${base}/auth/dev-login`, {
      headers: { origin: base },
      data: {},
    })
    expect(login.status()).toBe(200)
    const session = (await (await context.request.get(`${base}/auth/session`)).json()) as {
      csrf: string
    }
    const provider = await context.request.post(`${base}/api/ai/providers`, {
      headers: { origin: base, 'X-CSRF-Token': session.csrf },
      data: {
        name: `增量 E2E ${Date.now()}`,
        baseUrl: mock.baseUrl,
        apiKey: e2eApiKey,
        defaultModel: 'mock-chat',
        setDefault: true,
      },
    })
    expect(provider.status()).toBe(201)

    const page = await context.newPage()
    const deltaBodies: any[] = []
    const deltaPulls: string[] = []
    page.on('request', (request) => {
      const pathname = new URL(request.url()).pathname
      if (request.method() === 'POST' && /^\/api\/ai\/conversations\/[^/]+\/delta$/.test(pathname))
        deltaBodies.push(request.postDataJSON())
      if (request.method() === 'GET' && pathname === '/api/ai/sync/delta')
        deltaPulls.push(request.url())
    })
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: '节点 想要探索的事', exact: true }).click()
    await page.getByRole('button', { name: '对话', exact: true }).click()
    const panel = page.getByRole('complementary', { name: 'AI 助手面板' })
    await expect(panel).toBeVisible()
    const composer = panel.getByLabel('向AI 助手提问')
    const firstAssistant = await panel.locator('.ai-message.assistant').count()
    await composer.fill('增量第一条')
    await composer.press('Enter')
    await expect(panel.locator('.ai-message.assistant')).toHaveCount(firstAssistant + 1, {
      timeout: 15000,
    })
    await expect(panel.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0, {
      timeout: 15000,
    })
    await expect
      .poll(async () => {
        const response = await context.request.get(`${base}/api/ai/sync?since=0`)
        const body = (await response.json()) as Record<string, any>
        return body.conversations.some((conversation: any) =>
          conversation.messages?.some((message: any) => message.content === '增量第一条'),
        )
      })
      .toBe(true)
    await page.waitForTimeout(200)
    deltaBodies.length = 0

    const secondAssistant = await panel.locator('.ai-message.assistant').count()
    await composer.fill('增量第二条')
    await composer.press('Enter')
    await expect(panel.locator('.ai-message.assistant')).toHaveCount(secondAssistant + 1, {
      timeout: 15000,
    })
    await expect(panel.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0, {
      timeout: 15000,
    })
    await expect.poll(() => deltaBodies.length).toBeGreaterThan(0)
    const delta = deltaBodies[deltaBodies.length - 1]
    const upserted = delta.upsertMessages as { content: string }[]
    expect(upserted).toHaveLength(2)
    expect(upserted.some((message) => message.content === '增量第一条')).toBe(false)
    expect(upserted.some((message) => message.content === '增量第二条')).toBe(true)
    await expect
      .poll(async () => {
        const response = await context.request.get(`${base}/api/ai/sync?since=0`)
        const body = (await response.json()) as Record<string, any>
        return JSON.stringify(
          body.conversations.filter((conversation: any) =>
            conversation.messages?.some((message: any) => message.content === '增量第二条'),
          ),
        )
      })
      .toContain('增量第二条')
    deltaPulls.length = 0
    await page.reload()
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: '对话', exact: true }).click()
    await expect.poll(() => deltaPulls.length).toBeGreaterThan(0)
  } finally {
    await context.close()
    await mock.close()
  }
})

test('阶段3 P2 修复：带思考的短回答完成后上下文不会循环折叠', async ({ browser }) => {
  test.setTimeout(120000)
  const mock = await startMockProvider()
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
  try {
    const login = await context.request.post(`${base}/auth/dev-login`, {
      headers: { origin: base },
      data: {},
    })
    expect(login.status()).toBe(200)
    const session = (await (await context.request.get(`${base}/auth/session`)).json()) as {
      csrf: string
    }
    const provider = await context.request.post(`${base}/api/ai/providers`, {
      headers: { origin: base, 'X-CSRF-Token': session.csrf },
      data: {
        name: `折叠抖动回归 ${Date.now()}`,
        baseUrl: mock.baseUrl,
        apiKey: e2eApiKey,
        defaultModel: 'mock-flicker',
        setDefault: true,
      },
    })
    expect(provider.status()).toBe(201)
    const page = await context.newPage()
    await page.goto(base)
    await expect(page.getByRole('button', { name: '已同步', exact: true })).toBeVisible({
      timeout: 20000,
    })
    await page.getByRole('button', { name: '节点 想要探索的事', exact: true }).click()
    await page.getByRole('button', { name: '对话', exact: true }).click()
    const panel = page.getByRole('complementary', { name: 'AI 助手面板' })
    await expect(panel).toBeVisible()
    const newChat = panel.getByRole('button', { name: '新对话', exact: true })
    if (await newChat.count()) await newChat.click()
    await page.locator('.ai-panel-scroll').evaluate((element) => {
      ;(element as HTMLElement).scrollTop = 0
      element.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    await expect(panel.getByRole('region', { name: '上下文选择' })).toBeVisible()
    await page.evaluate(() => {
      const target = window as unknown as {
        __contextStates?: string[]
        __contextTimer?: number
      }
      target.__contextStates = []
      let last = ''
      target.__contextTimer = window.setInterval(() => {
        const state = document.querySelector('.ai-context-compact')
          ? 'compact'
          : document.querySelector('.ai-context')
            ? 'full'
            : 'none'
        if (state !== last) {
          target.__contextStates!.push(state)
          last = state
        }
      }, 16)
    })
    const before = await panel.locator('.ai-message').count()
    const composer = panel.getByLabel('向AI 助手提问')
    await composer.fill('简短回答测试')
    await composer.press('Enter')
    await expect(panel.locator('.ai-message')).toHaveCount(before + 2, { timeout: 15000 })
    await expect(panel.getByRole('button', { name: '停止生成', exact: true })).toHaveCount(0, {
      timeout: 15000,
    })
    await page.waitForTimeout(1000)
    const states = await page.evaluate(() => {
      const target = window as unknown as {
        __contextStates: string[]
        __contextTimer: number
      }
      window.clearInterval(target.__contextTimer)
      return target.__contextStates
    })
    const firstCompact = states.indexOf('compact')
    expect(firstCompact).toBeGreaterThanOrEqual(0)
    expect(states.slice(firstCompact)).toEqual(['compact'])
    await expect(panel.getByRole('region', { name: '当前对话上下文（已收起）' })).toBeVisible()
    await panel.getByRole('button', { name: '展开上下文信息与选区设置' }).click()
    await expect(panel.getByRole('region', { name: '上下文选择' })).toBeVisible()
  } finally {
    await context.close()
    await mock.close()
  }
})
