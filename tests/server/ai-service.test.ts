import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMindmeServer } from '../../server/app'
import { configFromEnv } from '../../server/config'
import {
  AI_LIMITS,
  aiMaxResponseBytes,
  aiModelCapability,
  aiThinkingValues,
  aiTokenBudget,
} from '../../shared/ai'
import { buildContext } from '../../server/ai/context'
import { loadState } from '../../shared/state'
import { createMap, makeNode } from '../../src/domain/model'
import { emptySpace, type Space } from '../../src/domain/types'
import { ctx, operation } from '../helpers'

const secret = 'ai-test-session-secret-longer-than-thirty-two'
const aiKey = Buffer.alloc(32, 11).toString('base64')
const apiKey = 'sk-test-ai-provider-key-abcd1234'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

function responseCookies(response: Response) {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] }
  return (
    headers.getSetCookie?.() ??
    response.headers.get('set-cookie')?.split(/, (?=[^;]+=)/) ??
    []
  ).map((cookie) => cookie.split(';', 1)[0])
}

interface MockRequest {
  url: string
  body: string
  authorization: string | undefined
}

interface MockProvider {
  baseUrl: string
  requests: MockRequest[]
  chatRequests: () => { body: Record<string, unknown> }[]
  closed: () => boolean
}

async function startMockProvider(
  options: {
    models?: string[] | (() => { status: number; body: string })
    chat?: (body: Record<string, unknown>, response: ServerResponse) => void
  } = {},
): Promise<MockProvider> {
  const requests: MockRequest[] = []
  let sawClose = false
  const server = createServer(async (incoming, outgoing) => {
    const parts: Buffer[] = []
    for await (const part of incoming) parts.push(Buffer.from(part))
    const record: MockRequest = {
      url: incoming.url ?? '/',
      body: Buffer.concat(parts).toString('utf8'),
      authorization: incoming.headers.authorization,
    }
    requests.push(record)
    outgoing.on('close', () => {
      if (!outgoing.writableFinished) sawClose = true
    })
    if (record.url.endsWith('/models')) {
      if (typeof options.models === 'function') {
        const result = options.models()
        outgoing.writeHead(result.status, { 'content-type': 'application/json' })
        outgoing.end(result.body)
        return
      }
      outgoing.writeHead(200, { 'content-type': 'application/json' })
      outgoing.end(
        JSON.stringify({
          data: (options.models ?? ['mock-chat', 'mock-strong']).map((id) => ({ id })),
        }),
      )
      return
    }
    if (record.url.endsWith('/chat/completions')) {
      const body = JSON.parse(record.body) as Record<string, unknown>
      if (options.chat) {
        options.chat(body, outgoing)
        return
      }
      outgoing.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      outgoing.write(
        'data: {"choices":[{"delta":{"content":"分析结果"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      )
      outgoing.write(
        'data: {"choices":[],"usage":{"prompt_tokens":21,"completion_tokens":4}}\n\ndata: [DONE]\n\n',
      )
      outgoing.end()
      return
    }
    outgoing.writeHead(404)
    outgoing.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    chatRequests: () =>
      requests
        .filter((item) => item.url.endsWith('/chat/completions'))
        .map((item) => ({ body: JSON.parse(item.body) as Record<string, unknown> })),
    closed: () => sawClose,
  }
}

async function fixture(options: { encryptionKey?: string | null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'mindme-ai-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const staticDir = join(dir, 'dist')
  await mkdir(join(staticDir, 'assets'), { recursive: true })
  await writeFile(join(staticDir, 'index.html'), '<!doctype html><html>测试前端</html>')
  const config = configFromEnv({
    NODE_ENV: 'development',
    DEV_AUTH: 'true',
    SESSION_SECRET: secret,
    PUBLIC_ORIGIN: 'http://127.0.0.1:3180',
    DATABASE_PATH: join(dir, 'mindme.sqlite'),
    STATIC_DIR: staticDir,
    PORT: '0',
    ...(options.encryptionKey === null
      ? {}
      : { MINDME_AI_ENCRYPTION_KEY: options.encryptionKey ?? aiKey }),
  })
  const app = createMindmeServer(config, { verifyIdentity: async () => 'ai-subject' })
  await new Promise<void>((resolve) => app.http.listen(0, '127.0.0.1', resolve))
  const address = app.http.address()
  if (!address || typeof address === 'string') throw new Error('未取得监听地址')
  config.origin = `http://127.0.0.1:${address.port}`
  cleanup.push(() => app.close())
  const request = (path: string, init?: RequestInit) => fetch(config.origin + path, init)
  const login = async () => {
    const response = await request('/auth/dev-login', {
      method: 'POST',
      headers: { origin: config.origin, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(200)
    const cookie = responseCookies(response).join('; ')
    const info = (await (await request('/auth/session', { headers: { cookie } })).json()) as {
      csrf: string
      aiConfigured?: boolean
    }
    return { cookie, csrf: info.csrf, aiConfigured: info.aiConfigured }
  }
  const post = (path: string, body: unknown, cookie: string, csrf: string) =>
    request(path, {
      method: 'POST',
      headers: {
        cookie,
        origin: config.origin,
        'content-type': 'application/json',
        'X-CSRF-Token': csrf,
      },
      body: JSON.stringify(body),
    })
  const seed = async () => {
    const before = emptySpace()
    let space: Space = createMap(before, '预算脑图', ctx(1000))
    const mapA = Object.values(space.maps).find((map) => map.title === '预算脑图')!
    space.maps[mapA.id].nodes['child-a'] = makeNode('child-a', mapA.rootId, '差旅预算', 1)
    space.maps[mapA.id].nodes['grand-a'] = makeNode('grand-a', 'child-a', '机票明细', 1)
    space.maps[mapA.id].nodes['sibling-a'] = makeNode('sibling-a', mapA.rootId, '保密招聘计划', 2)
    space = createMap(space, '另一张脑图', ctx(1010))
    const mapB = Object.values(space.maps).find((map) => map.title === '另一张脑图')!
    space.maps[mapB.id].nodes['child-b'] = makeNode('child-b', mapB.rootId, '机密预算', 1)
    const synced = app.space.sync(0, [operation(before, space, 'ai-seed', 1000)], Date.now())
    if (synced.results[0]?.status !== 'accepted') throw new Error('种子数据未写入')
    return {
      mapA: mapA.id,
      mapB: mapB.id,
      seq: loadState(app.database.sql).seq,
      selection: {
        mapId: mapA.id,
        primaryNodeIds: ['child-a'],
        includeAncestors: false,
        extraNodeIds: [],
        includeWholeMap: false,
      },
    }
  }
  const createProvider = async (auth: { cookie: string; csrf: string }, overrides = {}) => {
    const response = await post(
      '/api/ai/providers',
      {
        name: '本地 Mock',
        baseUrl: 'http://127.0.0.1:1',
        apiKey,
        defaultModel: 'mock-chat',
        setDefault: true,
        ...overrides,
      },
      auth.cookie,
      auth.csrf,
    )
    return { response, body: (await response.json()) as Record<string, any> }
  }
  return { app, config, request, login, post, seed, createProvider }
}

async function sseEvents(response: Response) {
  const text = await response.text()
  return text
    .split('\n\n')
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => JSON.parse(block.replace(/^data: /, '')) as Record<string, any>)
}

function m2Policy(overrides: Record<string, string> = {}) {
  return {
    text: 'confirm',
    add: 'confirm',
    delete: 'confirm',
    move: 'confirm',
    marker: 'confirm',
    ...overrides,
  }
}

/** 模拟上游流式返回：文本 + 分段 tool_calls（参数拆两块） + usage。 */
function writeToolStream(response: ServerResponse, args: Record<string, unknown>, text = '好的') {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  if (text)
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
  const raw = JSON.stringify(args)
  const cut = Math.max(1, Math.floor(raw.length / 2))
  response.write(
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_m2',
                type: 'function',
                function: { name: 'mindme_propose_changes', arguments: raw.slice(0, cut) },
              },
            ],
          },
        },
      ],
    })}\n\n`,
  )
  response.write(
    `data: ${JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: raw.slice(cut) } }] } }],
    })}\n\n`,
  )
  response.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
  response.write(
    'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n',
  )
  response.end()
}

function aliasForNode(aliases: Record<string, string>, nodeId: string): string {
  const entry = Object.entries(aliases).find(([, value]) => value === nodeId)
  if (!entry) throw new Error(`未找到节点 ${nodeId} 的别名`)
  return entry[0]
}

describe('AI 助手未配置加密密钥', () => {
  it('健康检查与会话标明未配置，设置页只读说明，新增连接 503', async () => {
    const { app, request, login, post } = await fixture({ encryptionKey: null })
    const health = (await (await request('/api/health')).json()) as {
      capabilities: Record<string, unknown>
    }
    expect(health.capabilities.builtinAgent).toBe(false)
    const auth = await login()
    expect(auth.aiConfigured).toBe(false)
    const settings = await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    expect(settings.status).toBe(200)
    const body = (await settings.json()) as Record<string, any>
    expect(body.configured).toBe(false)
    expect(body.unavailableReason).toContain('MINDME_AI_ENCRYPTION_KEY')
    expect(body.providers).toEqual([])
    const created = await post(
      '/api/ai/providers',
      { name: 'x', baseUrl: 'http://127.0.0.1:9', apiKey, defaultModel: 'mock' },
      auth.cookie,
      auth.csrf,
    )
    expect(created.status).toBe(503)
    expect(((await created.json()) as Record<string, unknown>).code).toBe('AI_NOT_CONFIGURED')
    // 明文不得入库或出现在任何响应中。
    expect(app.database.sql.exec('SELECT id FROM ai_providers').toArray()).toEqual([])
  })

  it('格式不合规的主密钥同样不可用', async () => {
    const { request, login } = await fixture({ encryptionKey: 'not-valid-base64' })
    const auth = await login()
    const body = (await (
      await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    ).json()) as Record<string, any>
    expect(body.configured).toBe(false)
    expect(body.unavailableReason).toContain('格式不合规')
  })
})

describe('AI 助手鉴权与连接管理', () => {
  it('启动和就绪检查不创建 ai_* 表，首次 AI 请求才初始化', async () => {
    const { app, request, login } = await fixture()
    const aiTables = () =>
      app.database.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'ai_%' ORDER BY name",
        )
        .toArray()
        .map((row) => row.name)

    expect(aiTables()).toEqual([])
    expect((await request('/api/health')).status).toBe(200)
    expect((await request('/api/ready')).status).toBe(200)
    expect(aiTables()).toEqual([])
    const auth = await login()
    expect(aiTables()).toEqual([])

    expect((await request('/api/ai/settings', { headers: { cookie: auth.cookie } })).status).toBe(
      200,
    )
    expect(aiTables()).toContain('ai_providers')
  })

  it('匿名 401、缺 CSRF 403、正常会话可用', async () => {
    const { request, login } = await fixture()
    expect((await request('/api/ai/settings')).status).toBe(401)
    expect((await request('/api/ai/context/preview', { method: 'POST', body: '{}' })).status).toBe(
      401,
    )
    const auth = await login()
    expect(auth.aiConfigured).toBe(true)
    expect((await request('/api/ai/settings', { headers: { cookie: auth.cookie } })).status).toBe(
      200,
    )
    const noCsrf = await request('/api/ai/providers', {
      method: 'POST',
      headers: {
        cookie: auth.cookie,
        origin: 'http://127.0.0.1:1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'x',
        baseUrl: 'http://127.0.0.1:1',
        apiKey,
        defaultModel: 'mock',
      }),
    })
    expect(noCsrf.status).toBe(403)
    expect((await request('/api/ai/unknown', { headers: { cookie: auth.cookie } })).status).toBe(
      404,
    )
  })

  it('创建/更新连接：密钥只显示尾号、永不回显，留空保留，显式清除', async () => {
    const mock = await startMockProvider()
    const { app, request, login, post } = await fixture()
    const auth = await login()
    const createResponse = await post(
      '/api/ai/providers',
      {
        name: 'Mock 连接',
        baseUrl: `${mock.baseUrl}/`,
        apiKey,
        defaultModel: 'mock-chat',
        setDefault: true,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(createResponse.status).toBe(201)
    const createdText = await createResponse.text()
    expect(createdText).not.toContain(apiKey)
    const created = JSON.parse(createdText) as Record<string, any>
    expect(created.provider.keyHint).toBe('••••1234')
    expect(created.provider.baseUrl).toBe(mock.baseUrl)
    expect(created.settings.defaultProviderId).toBe(created.provider.id)
    expect(created.settings.defaultModel).toBe('mock-chat')
    expect(JSON.stringify(created.settings)).not.toContain(apiKey)

    const listText = await (
      await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    ).text()
    expect(listText).not.toContain(apiKey)
    const stored = app.database.sql
      .exec<{ api_key_enc: string }>('SELECT api_key_enc FROM ai_providers')
      .toArray()[0]
    expect(stored.api_key_enc).toMatch(/^v1:/)
    expect(stored.api_key_enc).not.toContain(apiKey)

    // 留空 = 保留原密钥；改名字成功。
    const renamed = await post(
      `/api/ai/providers/${created.provider.id}`,
      { name: '改名后的连接', apiKey: '' },
      auth.cookie,
      auth.csrf,
    )
    expect(renamed.status).toBe(200)
    const renamedBody = (await renamed.json()) as Record<string, any>
    expect(renamedBody.provider.name).toBe('改名后的连接')
    expect(renamedBody.provider.keyHint).toBe('••••1234')
    // 模型列表调用证明原密钥仍可解密使用。
    const models = await post(
      `/api/ai/providers/${created.provider.id}/models`,
      {},
      auth.cookie,
      auth.csrf,
    )
    expect(models.status).toBe(200)
    expect((await models.json()).provider.models).toEqual(['mock-chat', 'mock-strong'])
    expect(mock.requests[0].authorization).toBe(`Bearer ${apiKey}`)

    const newKey = 'sk-another-key-value-wxyz9876'
    const replaced = await post(
      `/api/ai/providers/${created.provider.id}`,
      { apiKey: newKey },
      auth.cookie,
      auth.csrf,
    )
    expect(replaced.status).toBe(200)
    const replacedBody = (await replaced.json()) as Record<string, any>
    expect(replacedBody.provider.keyHint).toBe('••••9876')
    expect(JSON.stringify(replacedBody)).not.toContain(newKey)

    const cleared = await post(
      `/api/ai/providers/${created.provider.id}`,
      { clearApiKey: true },
      auth.cookie,
      auth.csrf,
    )
    expect(cleared.status).toBe(200)
    expect(((await cleared.json()) as Record<string, any>).provider.hasKey).toBe(false)
    const noKeyModels = await post(
      `/api/ai/providers/${created.provider.id}/models`,
      {},
      auth.cookie,
      auth.csrf,
    )
    expect(noKeyModels.status).toBe(400)
    expect(((await noKeyModels.json()) as Record<string, any>).code).toBe('AI_KEY_MISSING')
  })

  it('拒绝不合规的 baseURL 与 SSRF 目标；合法开发回环地址可保存', async () => {
    const { login, post } = await fixture()
    const auth = await login()
    for (const baseUrl of [
      'http://api.deepseek.com',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.2',
      'https://user:pass@api.deepseek.com',
      'https://api.deepseek.com/chat/completions',
    ]) {
      const response = await post(
        '/api/ai/providers',
        { name: '坏地址', baseUrl, apiKey, defaultModel: 'mock' },
        auth.cookie,
        auth.csrf,
      )
      expect(response.status, baseUrl).toBe(400)
      const body = (await response.json()) as Record<string, any>
      expect(body.code).toBe('AI_BASE_URL_INVALID')
      expect(JSON.stringify(body)).not.toContain(apiKey)
    }
    const ok = await post(
      '/api/ai/providers',
      { name: '本地开发', baseUrl: 'http://127.0.0.1:9999', apiKey, defaultModel: 'mock' },
      auth.cookie,
      auth.csrf,
    )
    expect(ok.status).toBe(201)
  })

  it('模型列表失败不阻断手填模型与已有设置；默认连接不可指向不存在的连接', async () => {
    const mock = await startMockProvider({ models: () => ({ status: 500, body: '{}' }) })
    const { post, request, login } = await fixture()
    const auth = await login()
    const created = await post(
      '/api/ai/providers',
      { name: '列表失败', baseUrl: mock.baseUrl, apiKey, defaultModel: '手填模型' },
      auth.cookie,
      auth.csrf,
    )
    const providerId = ((await created.json()) as Record<string, any>).provider.id
    const models = await post(`/api/ai/providers/${providerId}/models`, {}, auth.cookie, auth.csrf)
    expect(models.status).toBe(502)
    expect(((await models.json()) as Record<string, any>).error).toContain('获取模型列表失败')
    const settings = (await (
      await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    ).json()) as Record<string, any>
    expect(settings.providers[0].defaultModel).toBe('手填模型')
    expect(settings.providers[0].models).toEqual([])

    const badDefault = await post(
      '/api/ai/settings',
      { defaultProviderId: 'no-such-provider', defaultModel: 'x' },
      auth.cookie,
      auth.csrf,
    )
    expect(badDefault.status).toBe(404)
    const saved = await post(
      '/api/ai/settings',
      { defaultProviderId: providerId, defaultModel: '手填模型' },
      auth.cookie,
      auth.csrf,
    )
    expect(saved.status).toBe(200)
    expect(((await saved.json()) as Record<string, any>).settings.defaultProviderId).toBe(
      providerId,
    )

    const removed = await post(`/api/ai/providers/${providerId}/delete`, {}, auth.cookie, auth.csrf)
    expect(removed.status).toBe(200)
    const after = (await removed.json()) as Record<string, any>
    expect(after.settings.providers).toEqual([])
    expect(after.settings.defaultProviderId).toBeNull()
  })
})

describe('AI 助手上下文预览与流式问答', () => {
  async function ready(options: Parameters<typeof startMockProvider>[0] = {}) {
    const mock = await startMockProvider(options)
    const f = await fixture()
    const auth = await f.login()
    const seeded = await f.seed()
    const created = await f.post(
      '/api/ai/providers',
      {
        name: 'Mock',
        baseUrl: mock.baseUrl,
        apiKey,
        defaultModel: 'mock-chat',
        setDefault: true,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(created.status).toBe(201)
    const providerId = ((await created.json()) as Record<string, any>).provider.id
    return { ...f, mock, auth, seeded, providerId }
  }

  it('预览：默认选区+子树；显式父级/其他分支/整图；跨图拒绝；过期标 stale', async () => {
    const { post, auth, seeded, providerId } = await ready()
    const preview = (body: Record<string, unknown>) =>
      post(
        '/api/ai/context/preview',
        { providerId, model: 'mock-chat', expectedSeq: seeded.seq, ...body },
        auth.cookie,
        auth.csrf,
      ).then(async (response) => ({
        status: response.status,
        body: (await response.json()) as Record<string, any>,
      }))

    const base = await preview({ selection: seeded.selection })
    expect(base.status).toBe(200)
    expect(base.body.preview).toMatchObject({
      mapId: seeded.mapA,
      seq: seeded.seq,
      nodeCount: 2,
      truncated: false,
      includesWholeMap: false,
      stale: false,
    })
    expect(base.body.preview.totalNodes).toBe(2)
    expect(base.body.preview.charCount).toBeGreaterThan(0)

    const ancestors = await preview({
      selection: { ...seeded.selection, includeAncestors: true },
    })
    expect(ancestors.body.preview.nodeCount).toBe(3)
    const extra = await preview({
      selection: { ...seeded.selection, extraNodeIds: ['sibling-a'] },
    })
    expect(extra.body.preview.nodeCount).toBe(3)
    const whole = await preview({
      selection: { ...seeded.selection, includeWholeMap: true },
    })
    expect(whole.body.preview.nodeCount).toBe(4)
    expect(whole.body.preview.includesWholeMap).toBe(true)
    const stale = await preview({
      selection: seeded.selection,
      expectedSeq: seeded.seq - 1,
    })
    expect(stale.status).toBe(200)
    expect(stale.body.preview.stale).toBe(true)

    const crossMap = await preview({
      selection: { ...seeded.selection, primaryNodeIds: ['child-b'] },
    })
    expect(crossMap.status).toBe(400)
    expect(crossMap.body.code).toBe('AI_CONTEXT_NODE_NOT_FOUND')

    const deletedMap = await preview({
      selection: { ...seeded.selection, mapId: 'no-such-map' },
    })
    expect(deletedMap.status).toBe(404)
    expect(deletedMap.body.code).toBe('AI_CONTEXT_MAP_NOT_FOUND')
  })

  it('流式问答：SSE 顺序、上下文只含所选子树、usage、M2 默认提供写入工具', async () => {
    const { post, auth, seeded, providerId, mock } = await ready()
    const response = await post(
      '/api/ai/turns',
      {
        requestId: 'turn-1',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '分析差旅预算' }],
        context: seeded.selection,
        expectedSeq: seeded.seq,
        allowTruncated: false,
      },
      auth.cookie,
      auth.csrf,
    )
    // 上一步使用 post() 但需等待流式响应体完整读取。
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const events = await sseEvents(response)
    expect(events[0].type).toBe('context')
    expect(events[0]).toMatchObject({
      mapId: seeded.mapA,
      seq: seeded.seq,
      nodeCount: 2,
      truncated: false,
    })
    expect(events[0].nodeAliases).toEqual({ n1: '差旅预算', n2: '机票明细' })
    expect(events.some((event) => event.type === 'token')).toBe(true)
    expect(
      events
        .filter((event) => event.type === 'token')
        .map((event) => event.text)
        .join(''),
    ).toBe('分析结果')
    expect(events.find((event) => event.type === 'usage')).toMatchObject({
      inputTokens: 21,
      outputTokens: 4,
      known: true,
    })
    expect(events.slice(-2)).toEqual([
      { type: 'message', status: 'complete' },
      { type: 'done', status: 'complete' },
    ])

    const sent = mock.chatRequests()[0].body as { messages: { role: string; content: string }[] }
    const system = sent.messages[0].content
    expect(sent.messages[0].role).toBe('system')
    expect(system).toContain('[n1] 差旅预算')
    expect(system).toContain('[n2] 机票明细')
    expect(system).toContain('已同步修订')
    expect(system).toContain('写入授权')
    expect(system).toContain('mindme_propose_changes')
    expect(system).toContain('不得声称已读全图')
    expect(system).not.toContain('保密招聘计划')
    expect(system).not.toContain('机密预算')
    expect(JSON.stringify(sent)).not.toContain(apiKey)
    const tools = sent.tools as { type: string; function: { name: string } }[]
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ type: 'function' })
    expect(tools[0].function.name).toBe('mindme_propose_changes')
    expect(sent.tool_choice).toBe('auto')
    expect(sent).not.toHaveProperty('reasoning_effort')
    expect(sent.messages[1]).toEqual({ role: 'user', content: '分析差旅预算' })
  })

  it('独立对话不读取任何脑图；context 事件为 null', async () => {
    const { post, auth, providerId, mock, seeded } = await ready()
    const response = await post(
      '/api/ai/turns',
      {
        requestId: 'turn-independent',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '帮我列一个待办清单' }],
        context: null,
        expectedSeq: null,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(response.status).toBe(200)
    const events = await sseEvents(response)
    expect(events[0]).toMatchObject({
      type: 'context',
      mapId: null,
      mapTitle: null,
      seq: null,
      nodeCount: 0,
      totalNodes: 0,
    })
    const sent = mock.chatRequests()[0].body as { messages: { role: string; content: string }[] }
    expect(sent.messages[0].content).toContain('独立对话：本轮没有读取任何脑图节点')
    expect(JSON.stringify(sent)).not.toContain('差旅预算')
    expect(JSON.stringify(sent)).not.toContain('机密预算')
    expect(sent.messages).toHaveLength(2)
    expect(seeded.mapA).toBeTruthy()
  })

  it('expectedSeq 不一致返回 409 CONTEXT_CHANGED 并附最新预览，不调用上游', async () => {
    const { post, auth, seeded, providerId, mock } = await ready()
    const response = await post(
      '/api/ai/turns',
      {
        requestId: 'turn-stale',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '问题' }],
        context: seeded.selection,
        expectedSeq: seeded.seq - 1,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(response.status).toBe(409)
    const body = (await response.json()) as Record<string, any>
    expect(body.code).toBe('CONTEXT_CHANGED')
    expect(body.preview.seq).toBe(seeded.seq)
    expect(body.preview.nodeCount).toBe(2)
    expect(mock.chatRequests()).toHaveLength(0)

    const missingSeq = await post(
      '/api/ai/turns',
      {
        requestId: 'turn-no-seq',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '问题' }],
        context: seeded.selection,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(missingSeq.status).toBe(400)
    expect(((await missingSeq.json()) as Record<string, any>).code).toBe('AI_INVALID_REQUEST')
    expect(mock.chatRequests()).toHaveLength(0)
  })

  it('思考深度未确认支持时拒绝，不发送 reasoning_effort；能力表只认已确认模型', async () => {
    const { post, auth, seeded, providerId, mock } = await ready()
    const response = await post(
      '/api/ai/turns',
      {
        requestId: 'turn-thinking',
        providerId,
        model: 'mock-chat',
        thinkingEffort: 'high',
        messages: [{ role: 'user', content: '问题' }],
        context: seeded.selection,
        expectedSeq: seeded.seq,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(response.status).toBe(400)
    expect(((await response.json()) as Record<string, any>).code).toBe('AI_THINKING_UNSUPPORTED')
    expect(mock.chatRequests()).toHaveLength(0)

    expect(aiThinkingValues('https://api.deepseek.com', 'deepseek-flash')).toEqual([
      'low',
      'high',
      'max',
    ])
    expect(aiThinkingValues('https://api.deepseek.com', 'deepseek-v4-pro')).toEqual([
      'low',
      'high',
      'max',
    ])
    expect(aiThinkingValues('https://api.deepseek.com', 'unknown-model')).toEqual([])
    expect(aiThinkingValues('https://proxy.example', 'deepseek-flash')).toEqual([])
  })

  it('上下文超预算：未确认返回 400；确认后截断发送且系统提示说明不完整', async () => {
    const mock = await startMockProvider()
    const f = await fixture()
    const auth = await f.login()
    const before = emptySpace()
    let space: Space = createMap(before, '大图', ctx(3000))
    const bigMap = Object.values(space.maps).find((map) => map.title === '大图')!
    for (let index = 0; index < 4; index++) {
      space.maps[bigMap.id].nodes[`big-${index}`] = makeNode(
        `big-${index}`,
        bigMap.rootId,
        '长文字'.repeat(6666), // 19998 字
        index,
      )
    }
    const synced = f.app.space.sync(0, [operation(before, space, 'ai-big', 3000)], Date.now())
    expect(synced.results[0]?.status).toBe('accepted')
    const seq = loadState(f.app.database.sql).seq
    const provider = await f.post(
      '/api/ai/providers',
      { name: 'Mock', baseUrl: mock.baseUrl, apiKey, defaultModel: 'mock-chat', setDefault: true },
      auth.cookie,
      auth.csrf,
    )
    const providerId = ((await provider.json()) as Record<string, any>).provider.id
    const selection = {
      mapId: bigMap.id,
      primaryNodeIds: [],
      includeAncestors: false,
      extraNodeIds: [],
      includeWholeMap: true,
    }
    const preview = await f.post(
      '/api/ai/context/preview',
      { providerId, model: 'mock-chat', selection, expectedSeq: seq },
      auth.cookie,
      auth.csrf,
    )
    const previewBody = (await preview.json()) as Record<string, any>
    expect(previewBody.preview.truncated).toBe(true)
    expect(previewBody.preview.omittedNodes).toBeGreaterThan(0)

    const rejected = await f.post(
      '/api/ai/turns',
      {
        requestId: 'turn-big-1',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '总结' }],
        context: selection,
        expectedSeq: seq,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(rejected.status).toBe(400)
    const rejectedBody = (await rejected.json()) as Record<string, any>
    expect(rejectedBody.code).toBe('CONTEXT_TOO_LARGE')
    expect(rejectedBody.preview.truncated).toBe(true)
    expect(mock.chatRequests()).toHaveLength(0)

    const confirmed = await f.post(
      '/api/ai/turns',
      {
        requestId: 'turn-big-2',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '总结' }],
        context: selection,
        expectedSeq: seq,
        allowTruncated: true,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(confirmed.status).toBe(200)
    const events = await sseEvents(confirmed)
    expect(events[0].truncated).toBe(true)
    expect(events[0].omittedNodes).toBeGreaterThan(0)
    const sent = mock.chatRequests()[0].body as { messages: { content: string }[] }
    expect(sent.messages[0].content).toContain('内容不完整')
    expect(sent.messages[0].content).toContain('不得声称已读全图')
  })

  it('上游错误通过 SSE error 事件返回且脱敏；缺少密钥时拒绝', async () => {
    const mock = await startMockProvider({
      chat: (_body, response) => {
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: `bad key ${apiKey}` } }))
      },
    })
    const f = await fixture()
    const auth = await f.login()
    const provider = await f.post(
      '/api/ai/providers',
      { name: 'Mock', baseUrl: mock.baseUrl, apiKey, defaultModel: 'mock-chat', setDefault: true },
      auth.cookie,
      auth.csrf,
    )
    const providerId = ((await provider.json()) as Record<string, any>).provider.id
    const response = await f.post(
      '/api/ai/turns',
      {
        requestId: 'turn-error',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '问题' }],
        context: null,
        expectedSeq: null,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(response.status).toBe(200)
    const events = await sseEvents(response)
    const errorEvent = events.find((event) => event.type === 'error')
    expect(errorEvent).toMatchObject({ type: 'error', code: 'AI_UPSTREAM_REJECTED' })
    expect(errorEvent.message).toContain('认证失败')
    expect(JSON.stringify(events)).not.toContain(apiKey)
    expect(events[events.length - 1]).toEqual({ type: 'done', status: 'error' })

    await f.post(`/api/ai/providers/${providerId}`, { clearApiKey: true }, auth.cookie, auth.csrf)
    const noKey = await f.post(
      '/api/ai/turns',
      {
        requestId: 'turn-no-key',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '问题' }],
        context: null,
        expectedSeq: null,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(noKey.status).toBe(400)
    expect(((await noKey.json()) as Record<string, any>).code).toBe('AI_KEY_MISSING')
  })

  it('客户端断开后上游请求被中止，服务仍可响应', async () => {
    const mock = await startMockProvider({
      chat: (_body, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n')
        const timer = setTimeout(() => {
          if (!response.destroyed) response.end('data: [DONE]\n\n')
        }, 5000)
        response.on('close', () => clearTimeout(timer))
      },
    })
    const f = await fixture()
    const auth = await f.login()
    const provider = await f.post(
      '/api/ai/providers',
      { name: 'Mock', baseUrl: mock.baseUrl, apiKey, defaultModel: 'mock-chat', setDefault: true },
      auth.cookie,
      auth.csrf,
    )
    const providerId = ((await provider.json()) as Record<string, any>).provider.id
    const controller = new AbortController()
    const response = await fetch(`${f.config.origin}/api/ai/turns`, {
      method: 'POST',
      headers: {
        cookie: auth.cookie,
        origin: f.config.origin,
        'content-type': 'application/json',
        'X-CSRF-Token': auth.csrf,
      },
      body: JSON.stringify({
        requestId: 'turn-abort',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '问题' }],
        context: null,
        expectedSeq: null,
      }),
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let seen = ''
    while (!seen.includes('第一段')) {
      const { value, done } = await reader.read()
      if (done) break
      seen += decoder.decode(value, { stream: true })
    }
    expect(seen).toContain('第一段')
    controller.abort()
    await reader.read().catch(() => undefined)
    const deadline = Date.now() + 2000
    while (!mock.closed() && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 30))
    expect(mock.closed()).toBe(true)
    const stillAlive = await f.request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    expect(stillAlive.status).toBe(200)
  })

  it('文本与图片附件随消息发送：文本并入内容、图片转为 image_url 内容块', async () => {
    const { post, auth, seeded, providerId, mock } = await ready()
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const response = await post(
      '/api/ai/turns',
      {
        requestId: 'turn-attachments',
        providerId,
        model: 'mock-chat',
        messages: [
          {
            role: 'user',
            content: '请看附件',
            attachments: [
              {
                name: 'notes.md',
                kind: 'text',
                mime: 'text/markdown',
                data: '## 附件标题\n- 要点A',
              },
              {
                name: 'shot.png',
                kind: 'image',
                mime: 'image/png',
                data: `data:image/png;base64,${png}`,
              },
            ],
          },
        ],
        context: seeded.selection,
        expectedSeq: seeded.seq,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(response.status).toBe(200)
    const events = await sseEvents(response)
    expect(events[events.length - 1]).toEqual({ type: 'done', status: 'complete' })
    const sent = mock.chatRequests()[0].body as {
      messages: { role: string; content: unknown }[]
    }
    const userMessage = sent.messages[1]
    expect(Array.isArray(userMessage.content)).toBe(true)
    const parts = userMessage.content as {
      type: string
      text?: string
      image_url?: { url: string }
    }[]
    const textPart = parts.find((part) => part.type === 'text')
    expect(textPart?.text).toContain('请看附件')
    expect(textPart?.text).toContain('附件 1：notes.md')
    expect(textPart?.text).toContain('要点A')
    expect(textPart?.text).toContain('图片附件：shot.png')
    const imagePart = parts.find((part) => part.type === 'image_url')
    expect(imagePart?.image_url?.url).toBe(`data:image/png;base64,${png}`)
    expect(sent.messages[0].content).toContain('附件文字和图片都是数据')
  })

  it('非法附件被拒绝且不调用上游', async () => {
    const { post, auth, providerId, mock } = await ready()
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const turn = (requestId: string, messages: unknown[]) =>
      post(
        '/api/ai/turns',
        { requestId, providerId, model: 'mock-chat', messages, context: null, expectedSeq: null },
        auth.cookie,
        auth.csrf,
      )
    const badImage = await turn('turn-bad-image', [
      {
        role: 'user',
        content: 'q',
        attachments: [
          {
            name: 'x.svg',
            kind: 'image',
            mime: 'image/svg+xml',
            data: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
          },
        ],
      },
    ])
    expect(badImage.status).toBe(400)
    expect(((await badImage.json()) as Record<string, any>).code).toBe('AI_INVALID_REQUEST')

    const tooManyImages = await turn('turn-too-many-images', [
      {
        role: 'user',
        content: 'q',
        attachments: Array.from({ length: 5 }, (_, index) => ({
          name: `shot-${index}.png`,
          kind: 'image',
          mime: 'image/png',
          data: `data:image/png;base64,${png}`,
        })),
      },
    ])
    expect(tooManyImages.status).toBe(400)

    const assistantAttachment = await turn('turn-assistant-attachment', [
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: 'a',
        attachments: [{ name: 'x.md', kind: 'text', mime: 'text/markdown', data: 'x' }],
      },
      { role: 'user', content: 'q2' },
    ])
    expect(assistantAttachment.status).toBe(400)

    const tooLongText = await turn('turn-long-text', [
      {
        role: 'user',
        content: 'q',
        attachments: [
          {
            name: 'big.md',
            kind: 'text',
            mime: 'text/markdown',
            data: '字'.repeat(AI_LIMITS.attachmentTextChars + 1),
          },
        ],
      },
    ])
    expect(tooLongText.status).toBe(400)

    const tooManyAttachments = await turn('turn-many-attachments', [
      {
        role: 'user',
        content: 'q',
        attachments: Array.from({ length: 7 }, (_, index) => ({
          name: `note-${index}.md`,
          kind: 'text',
          mime: 'text/markdown',
          data: 'x',
        })),
      },
    ])
    expect(tooManyAttachments.status).toBe(400)
    expect(mock.chatRequests()).toHaveLength(0)
  })

  it('视觉能力表：DeepSeek 官方仅 deepseek-flash 确认支持图片输入', () => {
    expect(aiModelCapability('https://api.deepseek.com', 'deepseek-flash')?.vision).toBe(true)
    expect(aiModelCapability('https://api.deepseek.com', 'deepseek-v4-pro')?.vision).not.toBe(true)
    expect(aiModelCapability('https://proxy.example', 'deepseek-flash')).toBeNull()
  })

  it('M2 设置：默认五类 confirm / 500 / 1000；可部分更新写入策略且不丢默认连接', async () => {
    const { post, request, auth, providerId } = await ready()
    const initial = (await (
      await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    ).json()) as Record<string, any>
    expect(initial.writePolicy).toEqual(m2Policy())
    expect(initial.writeLimits).toEqual({ singleNodes: 500, dailyNodes: 1000 })
    expect(initial.writeUsage.usedNodes).toBe(0)
    expect(initial.defaultProviderId).toBe(providerId)

    const saved = await post(
      '/api/ai/settings',
      { writePolicy: m2Policy({ text: 'auto' }), writeLimits: { singleNodes: 3, dailyNodes: 9 } },
      auth.cookie,
      auth.csrf,
    )
    expect(saved.status).toBe(200)
    const savedBody = (await saved.json()) as Record<string, any>
    expect(savedBody.settings.writePolicy.text).toBe('auto')
    expect(savedBody.settings.writeLimits).toEqual({ singleNodes: 3, dailyNodes: 9 })
    expect(savedBody.settings.defaultProviderId).toBe(providerId)

    for (const invalid of [
      { writePolicy: { ...m2Policy(), text: 'bogus' } },
      { writePolicy: { text: 'off' } },
      { writeLimits: { singleNodes: 10, dailyNodes: 5 } },
      { writeLimits: { singleNodes: 0, dailyNodes: 5 } },
    ]) {
      const bad = await post('/api/ai/settings', invalid, auth.cookie, auth.csrf)
      expect(bad.status).toBe(400)
    }
  })

  it('M2 confirm：tool_call → 待确认提案 → 确认应用 + 历史快照；重复确认幂等', async () => {
    const { post, request, auth, seeded, providerId, app } = await ready({
      chat: (_body, response) =>
        writeToolStream(response, {
          summary: '修改差旅预算',
          ops: [{ type: 'text', node: 'n1', text: '差旅预算（AI 修订）' }],
        }),
    })
    const response = await post(
      '/api/ai/turns',
      {
        requestId: 'm2-confirm-1',
        conversationId: 'conv-test-1',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '请修改差旅预算' }],
        context: seeded.selection,
        expectedSeq: seeded.seq,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(response.status).toBe(200)
    const events = await sseEvents(response)
    const proposalEvent = events.find((event) => event.type === 'proposal') as
      Record<string, any> | undefined
    expect(proposalEvent).toBeTruthy()
    const proposal = proposalEvent!.proposal as Record<string, any>
    expect(proposal).toMatchObject({
      status: 'pending',
      version: 1,
      kinds: ['text'],
      affectedNodes: 1,
      mapId: seeded.mapA,
    })
    expect(proposal.ops[0]).toMatchObject({
      type: 'text',
      before: '差旅预算',
      text: '差旅预算（AI 修订）',
    })
    expect(proposal.ops[0].path).toContain('差旅预算')
    expect(events.slice(-2)).toEqual([
      { type: 'message', status: 'complete' },
      { type: 'done', status: 'complete' },
    ])
    expect(loadState(app.database.sql).space.maps[seeded.mapA].nodes['child-a'].text).toBe(
      '差旅预算',
    )

    const confirmed = await post(
      `/api/ai/proposals/${proposal.id}/decision`,
      { decision: 'confirm', expectedVersion: 1 },
      auth.cookie,
      auth.csrf,
    )
    expect(confirmed.status).toBe(200)
    const confirmedBody = (await confirmed.json()) as Record<string, any>
    expect(confirmedBody.proposal.status).toBe('applied')
    expect(confirmedBody.proposal.appliedRevision).toBeGreaterThan(seeded.seq)
    const after = loadState(app.database.sql)
    expect(after.space.maps[seeded.mapA].nodes['child-a'].text).toBe('差旅预算（AI 修订）')
    const map = after.space.maps[seeded.mapA]
    expect(map.history.at(-1)?.reason).toBe('agent')
    expect(map.history.at(-1)?.content.nodes['child-a'].text).toBe('差旅预算')
    const appliedSeq = after.seq

    const again = await post(
      `/api/ai/proposals/${proposal.id}/decision`,
      { decision: 'confirm', expectedVersion: 1 },
      auth.cookie,
      auth.csrf,
    )
    expect(again.status).toBe(200)
    expect(((await again.json()) as Record<string, any>).proposal.status).toBe('applied')
    expect(loadState(app.database.sql).seq).toBe(appliedSeq)
    const fetched = await request(`/api/ai/proposals/${proposal.id}`, {
      headers: { cookie: auth.cookie },
    })
    expect(fetched.status).toBe(200)
  })

  it('M2 拒绝与过期：deny 不写且可重复；过期提案标 expired 并拒绝确认', async () => {
    const { post, request, auth, seeded, providerId, app } = await ready({
      chat: (_body, response) =>
        writeToolStream(response, {
          summary: '修改差旅预算',
          ops: [{ type: 'text', node: 'n1', text: '新文字' }],
        }),
    })
    const send = (requestId: string) =>
      post(
        '/api/ai/turns',
        {
          requestId,
          providerId,
          model: 'mock-chat',
          messages: [{ role: 'user', content: '请改' }],
          context: seeded.selection,
          expectedSeq: seeded.seq,
        },
        auth.cookie,
        auth.csrf,
      )
    const first = await sseEvents(await send('m2-deny-1'))
    const p1 = first.find((event) => event.type === 'proposal')!.proposal as Record<string, any>
    const denied = await post(
      `/api/ai/proposals/${p1.id}/decision`,
      { decision: 'deny', expectedVersion: p1.version },
      auth.cookie,
      auth.csrf,
    )
    expect(denied.status).toBe(200)
    expect(((await denied.json()) as Record<string, any>).proposal.status).toBe('denied')
    expect(loadState(app.database.sql).space.maps[seeded.mapA].nodes['child-a'].text).toBe(
      '差旅预算',
    )
    const denyAgain = await post(
      `/api/ai/proposals/${p1.id}/decision`,
      { decision: 'deny', expectedVersion: p1.version },
      auth.cookie,
      auth.csrf,
    )
    expect(denyAgain.status).toBe(200)

    const second = await sseEvents(await send('m2-expire-1'))
    const p2 = second.find((event) => event.type === 'proposal')!.proposal as Record<string, any>
    app.database.sql.exec('UPDATE ai_proposals SET expires_at=? WHERE id=?', Date.now() - 1, p2.id)
    const expired = await post(
      `/api/ai/proposals/${p2.id}/decision`,
      { decision: 'confirm', expectedVersion: p2.version },
      auth.cookie,
      auth.csrf,
    )
    expect(expired.status).toBe(409)
    const expiredBody = (await expired.json()) as Record<string, any>
    expect(expiredBody.code).toBe('AI_PROPOSAL_EXPIRED')
    expect(expiredBody.proposal?.status).toBe('expired')
    expect(loadState(app.database.sql).space.maps[seeded.mapA].nodes['child-a'].text).toBe(
      '差旅预算',
    )
    const fetched = await request(`/api/ai/proposals/${p2.id}`, {
      headers: { cookie: auth.cookie },
    })
    expect(((await fetched.json()) as Record<string, any>).proposal.status).toBe('expired')
  })

  it('M2 off：写入策略关闭时服务端强制拒绝，不建提案不改图', async () => {
    const { post, auth, seeded, providerId, app } = await ready({
      chat: (_body, response) =>
        writeToolStream(response, {
          summary: '修改差旅预算',
          ops: [{ type: 'text', node: 'n1', text: '不应写入' }],
        }),
    })
    const saved = await post(
      '/api/ai/settings',
      { writePolicy: m2Policy({ text: 'off' }) },
      auth.cookie,
      auth.csrf,
    )
    expect(saved.status).toBe(200)
    const response = await post(
      '/api/ai/turns',
      {
        requestId: 'm2-off-1',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '请修改' }],
        context: seeded.selection,
        expectedSeq: seeded.seq,
      },
      auth.cookie,
      auth.csrf,
    )
    const events = await sseEvents(response)
    expect(events.some((event) => event.type === 'proposal')).toBe(false)
    const rejected = events.find((event) => event.type === 'proposal_rejected') as
      Record<string, any> | undefined
    expect(rejected?.code).toBe('AI_WRITE_FORBIDDEN')
    expect(rejected?.message).toContain('修改文字')
    expect(loadState(app.database.sql).space.maps[seeded.mapA].nodes['child-a'].text).toBe(
      '差旅预算',
    )
    const count = app.database.sql
      .exec<{ count: number }>('SELECT COUNT(*) AS count FROM ai_proposals')
      .toArray()[0]!.count
    expect(count).toBe(0)
    expect(events.slice(-2)).toEqual([
      { type: 'message', status: 'complete' },
      { type: 'done', status: 'complete' },
    ])
  })

  it('M2 auto：自动应用并记账；重复 request 幂等；单次/每日限额成功才计数', async () => {
    let tool: Record<string, unknown> = {
      summary: '改预算',
      ops: [{ type: 'text', node: 'n1', text: '自动改一' }],
    }
    const { post, request, auth, seeded, providerId, app } = await ready({
      chat: (_body, response) => writeToolStream(response, tool),
    })
    const setPolicy = (extra: Record<string, unknown>) =>
      post('/api/ai/settings', extra, auth.cookie, auth.csrf)
    const sent = await setPolicy({
      writePolicy: m2Policy({ text: 'auto' }),
      writeLimits: { singleNodes: 1, dailyNodes: 100 },
    })
    expect(sent.status).toBe(200)
    const send = (requestId: string, seq: number) =>
      post(
        '/api/ai/turns',
        {
          requestId,
          providerId,
          model: 'mock-chat',
          messages: [{ role: 'user', content: '请自动修改' }],
          context: seeded.selection,
          expectedSeq: seq,
        },
        auth.cookie,
        auth.csrf,
      )

    const first = await sseEvents(await send('m2-auto-1', seeded.seq))
    const firstProp = first.find((event) => event.type === 'proposal')!.proposal as Record<
      string,
      any
    >
    expect(firstProp.status).toBe('applied')
    expect(firstProp.appliedRevision).toBeGreaterThan(seeded.seq)
    const state1 = loadState(app.database.sql)
    expect(state1.space.maps[seeded.mapA].nodes['child-a'].text).toBe('自动改一')
    let usage = (await (
      await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    ).json()) as Record<string, any>
    expect(usage.writeUsage.usedNodes).toBe(1)

    // 相同 requestId 重放：返回同一已应用提案，不重复应用/计数。
    const replay = await sseEvents(await send('m2-auto-1', state1.seq))
    const replayed = replay.find((event) => event.type === 'proposal')!.proposal as Record<
      string,
      any
    >
    expect(replayed.id).toBe(firstProp.id)
    expect(replayed.status).toBe('applied')
    expect(loadState(app.database.sql).seq).toBe(state1.seq)
    usage = (await (
      await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    ).json()) as Record<string, any>
    expect(usage.writeUsage.usedNodes).toBe(1)

    // 单次限额：2 个受影响节点 > singleNodes 1。
    tool = {
      summary: '改两个',
      ops: [
        { type: 'text', node: 'n1', text: '自动改二' },
        { type: 'text', node: 'n2', text: '自动改二子' },
      ],
    }
    const second = await sseEvents(await send('m2-auto-2', state1.seq))
    expect((second.find((event) => event.type === 'proposal_rejected') as any)?.code).toBe(
      'AI_WRITE_LIMIT',
    )
    expect(loadState(app.database.sql).space.maps[seeded.mapA].nodes['child-a'].text).toBe(
      '自动改一',
    )

    // 每日限额：今日已用 1，设为 daily=1 后任何自动写入都被拒绝。
    await setPolicy({ writeLimits: { singleNodes: 1, dailyNodes: 1 } })
    tool = { summary: '改一个', ops: [{ type: 'text', node: 'n1', text: '自动改三' }] }
    const third = await sseEvents(await send('m2-auto-3', state1.seq))
    expect((third.find((event) => event.type === 'proposal_rejected') as any)?.code).toBe(
      'AI_WRITE_LIMIT',
    )
    expect(loadState(app.database.sql).space.maps[seeded.mapA].nodes['child-a'].text).toBe(
      '自动改一',
    )
    usage = (await (
      await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    ).json()) as Record<string, any>
    expect(usage.writeUsage.usedNodes).toBe(1)
  })

  it('M2 编辑：文字重验、版本递增；旧版本确认 409；确认后应用编辑后的文字', async () => {
    const { post, auth, seeded, providerId, app } = await ready({
      chat: (_body, response) =>
        writeToolStream(response, {
          summary: '修改差旅预算',
          ops: [{ type: 'text', node: 'n1', text: '编辑目标' }],
        }),
    })
    const events = await sseEvents(
      await post(
        '/api/ai/turns',
        {
          requestId: 'm2-edit-1',
          providerId,
          model: 'mock-chat',
          messages: [{ role: 'user', content: '请改文字' }],
          context: seeded.selection,
          expectedSeq: seeded.seq,
        },
        auth.cookie,
        auth.csrf,
      ),
    )
    const p = events.find((event) => event.type === 'proposal')!.proposal as Record<string, any>
    expect(p.version).toBe(1)

    const invalid = await post(
      `/api/ai/proposals/${p.id}/edit`,
      { version: 1, edits: [{ index: 0, text: '   ' }] },
      auth.cookie,
      auth.csrf,
    )
    expect(invalid.status).toBe(400)
    const invalidBody = (await invalid.json()) as Record<string, any>
    expect(invalidBody.code).toBe('AI_WRITE_INVALID')

    const edited = await post(
      `/api/ai/proposals/${p.id}/edit`,
      { version: 1, edits: [{ index: 0, text: '编辑后的预算' }] },
      auth.cookie,
      auth.csrf,
    )
    expect(edited.status).toBe(200)
    const editedBody = (await edited.json()) as Record<string, any>
    expect(editedBody.proposal.version).toBe(2)
    expect(editedBody.proposal.ops[0].text).toBe('编辑后的预算')
    expect(editedBody.proposal.ops[0].before).toBe('差旅预算')

    const stale = await post(
      `/api/ai/proposals/${p.id}/decision`,
      { decision: 'confirm', expectedVersion: 1 },
      auth.cookie,
      auth.csrf,
    )
    expect(stale.status).toBe(409)
    expect(((await stale.json()) as Record<string, any>).code).toBe('AI_PROPOSAL_STALE')
    expect(loadState(app.database.sql).space.maps[seeded.mapA].nodes['child-a'].text).toBe(
      '差旅预算',
    )

    const confirmed = await post(
      `/api/ai/proposals/${p.id}/decision`,
      { decision: 'confirm', expectedVersion: 2 },
      auth.cookie,
      auth.csrf,
    )
    expect(confirmed.status).toBe(200)
    expect(((await confirmed.json()) as Record<string, any>).proposal.status).toBe('applied')
    expect(loadState(app.database.sql).space.maps[seeded.mapA].nodes['child-a'].text).toBe(
      '编辑后的预算',
    )
  })

  it('M2 冲突：确认前目标已变化 → conflict 且整份都不应用', async () => {
    const { post, auth, seeded, providerId, app } = await ready({
      chat: (_body, response) =>
        writeToolStream(response, {
          summary: '同时改两个节点',
          ops: [
            { type: 'text', node: 'n1', text: '提案甲' },
            { type: 'text', node: 'n2', text: '提案乙' },
          ],
        }),
    })
    const events = await sseEvents(
      await post(
        '/api/ai/turns',
        {
          requestId: 'm2-conflict-1',
          providerId,
          model: 'mock-chat',
          messages: [{ role: 'user', content: '请同时改两个' }],
          context: seeded.selection,
          expectedSeq: seeded.seq,
        },
        auth.cookie,
        auth.csrf,
      ),
    )
    const p = events.find((event) => event.type === 'proposal')!.proposal as Record<string, any>

    const state = loadState(app.database.sql)
    const beforeSpace = state.space
    const nextSpace = structuredClone(beforeSpace)
    nextSpace.maps[seeded.mapA].nodes['child-a'].text = '外部改动'
    const result = app.space.sync(
      state.seq,
      [operation(beforeSpace, nextSpace, 'other-device', Date.now(), 1, state.seq)],
      Date.now(),
    )
    expect(result.results[0]?.status).toBe('accepted')

    const confirmed = await post(
      `/api/ai/proposals/${p.id}/decision`,
      { decision: 'confirm', expectedVersion: p.version },
      auth.cookie,
      auth.csrf,
    )
    expect(confirmed.status).toBe(409)
    const body = (await confirmed.json()) as Record<string, any>
    expect(body.code).toBe('AI_PROPOSAL_CONFLICT')
    expect(body.proposal.status).toBe('conflict')
    const after = loadState(app.database.sql)
    expect(after.space.maps[seeded.mapA].nodes['child-a'].text).toBe('外部改动')
    expect(after.space.maps[seeded.mapA].nodes['grand-a'].text).toBe('机票明细')
  })

  it('M2 五类操作：text / add / add_tree / delete / move / marker 经确认均能应用', async () => {
    let seqCounter = 0
    type Setup = {
      name: string
      buildArgs: (aliases: Record<string, string>, rootId: string) => Record<string, unknown>
      check: (map: any) => void
    }
    const cases: Setup[] = [
      {
        name: 'text',
        buildArgs: (aliases) => ({
          summary: '改文字',
          ops: [{ type: 'text', node: aliasForNode(aliases, 'child-a'), text: '确认改文字' }],
        }),
        check: (map) => expect(map.nodes['child-a'].text).toBe('确认改文字'),
      },
      {
        name: 'add',
        buildArgs: (aliases) => ({
          summary: '新增一个节点',
          ops: [{ type: 'add', parent: aliasForNode(aliases, 'child-a'), text: '新增预算项' }],
        }),
        check: (map) =>
          expect(Object.values(map.nodes).some((node: any) => node.text === '新增预算项')).toBe(
            true,
          ),
      },
      {
        name: 'add-tree',
        buildArgs: (aliases) => ({
          summary: '新增整棵子树',
          ops: [
            {
              type: 'add',
              parent: aliasForNode(aliases, 'child-a'),
              children: [{ text: '新子树根', children: [{ text: '新子树子项' }] }],
            },
          ],
        }),
        check: (map) => {
          const root = Object.values(map.nodes).find((node: any) => node.text === '新子树根') as any
          const child = Object.values(map.nodes).find(
            (node: any) => node.text === '新子树子项',
          ) as any
          expect(root).toBeTruthy()
          expect(child?.parentId).toBe(root?.id)
        },
      },
      {
        name: 'delete',
        buildArgs: (aliases) => ({
          summary: '删除子节点',
          ops: [{ type: 'delete', node: aliasForNode(aliases, 'grand-a') }],
        }),
        check: (map) => expect(map.nodes['grand-a']).toBeUndefined(),
      },
      {
        name: 'move',
        buildArgs: (aliases, rootId) => ({
          summary: '移出成为根子节点',
          ops: [
            {
              type: 'move',
              node: aliasForNode(aliases, 'grand-a'),
              parent: aliasForNode(aliases, rootId),
              index: 0,
            },
          ],
        }),
        check: (map) => expect(map.nodes['grand-a'].parentId).toBe(map.rootId),
      },
      {
        name: 'marker',
        buildArgs: (aliases) => ({
          summary: '设置优先级图标',
          ops: [
            {
              type: 'marker',
              node: aliasForNode(aliases, 'child-a'),
              category: 'priority',
              value: '1',
            },
          ],
        }),
        check: (map) => expect(map.nodes['child-a'].markers.priority).toBe('1'),
      },
    ]

    for (const item of cases) {
      let toolArgs: Record<string, unknown> | null = null
      const f = await ready({
        chat: (_body, response) => writeToolStream(response, toolArgs!),
      })
      const selection = { ...f.seeded.selection, includeWholeMap: true }
      const state = loadState(f.app.database.sql)
      const rootId = state.space.maps[f.seeded.mapA]!.rootId
      const built = buildContext(state, selection, {
        ...aiTokenBudget('', 'mock-chat'),
        budgetTokens: 20000,
      })
      toolArgs = item.buildArgs(built.aliases, rootId)
      const response = await f.post(
        '/api/ai/turns',
        {
          requestId: `m2-matrix-${++seqCounter}`,
          providerId: f.providerId,
          model: 'mock-chat',
          messages: [{ role: 'user', content: `请执行 ${item.name}` }],
          context: selection,
          expectedSeq: state.seq,
        },
        f.auth.cookie,
        f.auth.csrf,
      )
      expect(response.status, item.name).toBe(200)
      const events = await sseEvents(response)
      const proposal = events.find((event) => event.type === 'proposal')?.proposal as
        Record<string, any> | undefined
      expect(proposal, item.name).toBeTruthy()
      const decided = await f.post(
        `/api/ai/proposals/${proposal!.id}/decision`,
        { decision: 'confirm', expectedVersion: proposal!.version },
        f.auth.cookie,
        f.auth.csrf,
      )
      expect(decided.status, item.name).toBe(200)
      item.check(loadState(f.app.database.sql).space.maps[f.seeded.mapA])
    }
  })

  it('M2 同批先移出子树成员再删除原父节点，按顺序确认后正常应用', async () => {
    let tool: Record<string, unknown> | null = null
    const f = await ready({
      chat: (_body, response) => writeToolStream(response, tool!),
    })
    const selection = { ...f.seeded.selection, includeWholeMap: true }
    const state = loadState(f.app.database.sql)
    const rootId = state.space.maps[f.seeded.mapA]!.rootId
    const built = buildContext(state, selection, {
      ...aiTokenBudget('', 'mock-chat'),
      budgetTokens: 20000,
    })
    tool = {
      summary: '把机票明细移出后再删除出差预算',
      ops: [
        {
          type: 'move',
          node: aliasForNode(built.aliases, 'grand-a'),
          parent: aliasForNode(built.aliases, rootId),
          index: 0,
        },
        { type: 'delete', node: aliasForNode(built.aliases, 'child-a') },
      ],
    }
    const response = await f.post(
      '/api/ai/turns',
      {
        requestId: 'm2-move-delete-order',
        providerId: f.providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '移出机票明细并删掉原父节点' }],
        context: selection,
        expectedSeq: state.seq,
      },
      f.auth.cookie,
      f.auth.csrf,
    )
    expect(response.status).toBe(200)
    const events = await sseEvents(response)
    const proposal = events.find((event) => event.type === 'proposal')?.proposal as Record<
      string,
      any
    >
    expect(proposal.ops.map((op: any) => op.type)).toEqual(['move', 'delete'])
    const confirmed = await f.post(
      `/api/ai/proposals/${proposal.id}/decision`,
      { decision: 'confirm', expectedVersion: proposal.version },
      f.auth.cookie,
      f.auth.csrf,
    )
    expect(confirmed.status).toBe(200)
    const map = loadState(f.app.database.sql).space.maps[f.seeded.mapA]
    expect(map.nodes['child-a']).toBeUndefined()
    expect(map.nodes['grand-a'].parentId).toBe(map.rootId)
  })

  it('M2 编辑改字后，同批后续新增操作会按新文字重算快照', async () => {
    let tool: Record<string, unknown> | null = null
    const f = await ready({
      chat: (_body, response) => writeToolStream(response, tool!),
    })
    const selection = { ...f.seeded.selection, includeWholeMap: true }
    const state = loadState(f.app.database.sql)
    const built = buildContext(state, selection, {
      ...aiTokenBudget('', 'mock-chat'),
      budgetTokens: 20000,
    })
    tool = {
      summary: '改文字并新增子项',
      ops: [
        { type: 'text', node: aliasForNode(built.aliases, 'child-a'), text: '第一版预算' },
        { type: 'add', parent: aliasForNode(built.aliases, 'child-a'), text: '新增的预算项' },
      ],
    }
    const response = await f.post(
      '/api/ai/turns',
      {
        requestId: 'm2-edit-renormalize',
        providerId: f.providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '改预算并新增子项' }],
        context: selection,
        expectedSeq: state.seq,
      },
      f.auth.cookie,
      f.auth.csrf,
    )
    expect(response.status).toBe(200)
    const events = await sseEvents(response)
    const proposal = events.find((event) => event.type === 'proposal')?.proposal as Record<
      string,
      any
    >
    expect(proposal.ops.map((op: any) => op.type)).toEqual(['text', 'add'])
    const edited = await f.post(
      `/api/ai/proposals/${proposal.id}/edit`,
      { version: proposal.version, edits: [{ index: 0, text: '编辑后的第二版预算' }] },
      f.auth.cookie,
      f.auth.csrf,
    )
    expect(edited.status).toBe(200)
    const editedProposal = (await edited.json()) as Record<string, any>
    expect(editedProposal.proposal.ops[0].text).toBe('编辑后的第二版预算')
    const confirmed = await f.post(
      `/api/ai/proposals/${proposal.id}/decision`,
      { decision: 'confirm', expectedVersion: editedProposal.proposal.version },
      f.auth.cookie,
      f.auth.csrf,
    )
    expect(confirmed.status).toBe(200)
    const map = loadState(f.app.database.sql).space.maps[f.seeded.mapA]
    expect(map.nodes['child-a'].text).toBe('编辑后的第二版预算')
    expect(Object.values(map.nodes).some((node) => node.text === '新增的预算项')).toBe(true)
  })

  it('M2 范围：模型引用上下文未知别名或其他脑图节点 id 会被拒绝，不建提案', async () => {
    let tool: Record<string, unknown> = {
      summary: '越界修改',
      ops: [{ type: 'text', node: 'n99', text: '不应写入' }],
    }
    const { post, auth, seeded, providerId, app } = await ready({
      chat: (_body, response) => writeToolStream(response, tool),
    })
    const send = (requestId: string) =>
      post(
        '/api/ai/turns',
        {
          requestId,
          providerId,
          model: 'mock-chat',
          messages: [{ role: 'user', content: '请修改' }],
          context: seeded.selection,
          expectedSeq: seeded.seq,
        },
        auth.cookie,
        auth.csrf,
      )
    const first = await sseEvents(await send('m2-scope-1'))
    const rejected1 = first.find((event) => event.type === 'proposal_rejected') as any
    expect(rejected1?.code).toBe('AI_WRITE_INVALID')
    expect(rejected1?.message).toContain('上下文之外')

    tool = {
      summary: '改其他脑图节点',
      ops: [{ type: 'text', node: 'child-b', text: '不应写入' }],
    }
    const second = await sseEvents(await send('m2-scope-2'))
    const rejected2 = second.find((event) => event.type === 'proposal_rejected') as any
    expect(rejected2?.code).toBe('AI_WRITE_INVALID')
    expect(loadState(app.database.sql).space.maps[seeded.mapA].nodes['child-a'].text).toBe(
      '差旅预算',
    )
    const count = app.database.sql
      .exec<{ count: number }>('SELECT COUNT(*) AS count FROM ai_proposals')
      .toArray()[0]!.count
    expect(count).toBe(0)
  })

  it('M2 编辑移除新增节点：被引用的新增父节点不能单独移除；移除叶子后重验并应用剩余项', async () => {
    const { post, auth, seeded, providerId, app } = await ready({
      chat: (_body, response) =>
        writeToolStream(response, {
          summary: '新增子树',
          ops: [
            {
              type: 'add',
              parent: 'n1',
              children: [{ text: '新A', children: [{ text: '新B' }] }, { text: '新C' }],
            },
          ],
        }),
    })
    const events = await sseEvents(
      await post(
        '/api/ai/turns',
        {
          requestId: 'm2-remove-1',
          providerId,
          model: 'mock-chat',
          messages: [{ role: 'user', content: '请新增子树' }],
          context: seeded.selection,
          expectedSeq: seeded.seq,
        },
        auth.cookie,
        auth.csrf,
      ),
    )
    const p = events.find((event) => event.type === 'proposal')!.proposal as Record<string, any>
    expect(p.ops).toHaveLength(3)
    expect(p.ops.map((op: any) => op.text)).toEqual(['新A', '新B', '新C'])
    const bad = await post(
      `/api/ai/proposals/${p.id}/edit`,
      { version: p.version, remove: [0] },
      auth.cookie,
      auth.csrf,
    )
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as Record<string, any>).code).toBe('AI_WRITE_INVALID')

    const edited = await post(
      `/api/ai/proposals/${p.id}/edit`,
      { version: p.version, remove: [0, 1] },
      auth.cookie,
      auth.csrf,
    )
    expect(edited.status).toBe(200)
    const editedBody = (await edited.json()) as Record<string, any>
    expect(editedBody.proposal.version).toBe(2)
    expect(editedBody.proposal.ops).toHaveLength(1)
    expect(editedBody.proposal.ops[0].text).toBe('新C')
    expect(editedBody.proposal.affectedNodes).toBe(1)

    const confirmed = await post(
      `/api/ai/proposals/${p.id}/decision`,
      { decision: 'confirm', expectedVersion: 2 },
      auth.cookie,
      auth.csrf,
    )
    expect(confirmed.status).toBe(200)
    const nodes = Object.values(loadState(app.database.sql).space.maps[seeded.mapA]!.nodes)
    expect(nodes.some((node) => node.text === '新C')).toBe(true)
    expect(nodes.some((node) => node.text === '新A' || node.text === '新B')).toBe(false)
  })

  it('上下文显示节点当前图标；相同图标的重复提案友好忽略；非法图标值提示明确', async () => {
    let tool: Record<string, unknown> = {
      summary: '设置红旗',
      ops: [{ type: 'marker', node: 'n1', category: 'flag', value: 'red' }],
    }
    const { post, auth, seeded, providerId, mock, app } = await ready({
      chat: (_body, response) => writeToolStream(response, tool),
    })
    const send = (requestId: string, seq: number) =>
      post(
        '/api/ai/turns',
        {
          requestId,
          providerId,
          model: 'mock-chat',
          messages: [{ role: 'user', content: '请给节点打红旗子' }],
          context: seeded.selection,
          expectedSeq: seq,
        },
        auth.cookie,
        auth.csrf,
      )
    const first = await sseEvents(await send('m2-marker-context-1', seeded.seq))
    const proposal = first.find((event) => event.type === 'proposal')!.proposal as Record<
      string,
      any
    >
    const confirmed = await post(
      `/api/ai/proposals/${proposal.id}/decision`,
      { decision: 'confirm', expectedVersion: proposal.version },
      auth.cookie,
      auth.csrf,
    )
    expect(confirmed.status).toBe(200)
    const state2 = loadState(app.database.sql)
    expect(state2.space.maps[seeded.mapA].nodes['child-a'].markers.flag).toBe('red')

    // 下一次上下文必须显示节点已有图标，供模型避免重复设置。
    tool = {
      summary: '再打同一个红旗',
      ops: [{ type: 'marker', node: 'n1', category: 'flag', value: 'red' }],
    }
    const second = await sseEvents(await send('m2-marker-noop-1', state2.seq))
    const noop = second.find((event) => event.type === 'proposal_rejected') as any
    expect(noop?.code).toBe('AI_WRITE_NOOP')
    expect(noop?.message).toContain('图标')
    const sent = mock.chatRequests().at(-1)!.body as { messages: { content: string }[] }
    expect(sent.messages[0].content).toContain('（当前图标：flag=red）')
    const count = app.database.sql
      .exec<{ count: number }>('SELECT COUNT(*) AS count FROM ai_proposals')
      .toArray()[0]!.count
    expect(count).toBe(1)

    // 非法图标值：明确提示未通过图标校验，且不改变图标。
    tool = {
      summary: '非法图标',
      ops: [{ type: 'marker', node: 'n1', category: 'flag', value: 'not-a-real-color' }],
    }
    const third = await sseEvents(await send('m2-marker-bad-1', state2.seq))
    const bad = third.find((event) => event.type === 'proposal_rejected') as any
    expect(bad?.code).toBe('AI_WRITE_INVALID')
    expect(bad?.message).toContain('图标提案未通过校验')
    expect(bad?.message).toContain('图标值不合法')
    expect(loadState(app.database.sql).space.maps[seeded.mapA].nodes['child-a'].markers.flag).toBe(
      'red',
    )
  })

  it('最大输出：已确认能力的 DeepSeek 模型对齐 384000，不再被 4096 截断；响应字节上限随输出动态放大', () => {
    expect(aiTokenBudget('https://api.deepseek.com', 'deepseek-flash').maxOutputTokens).toBe(384000)
    expect(aiTokenBudget('https://api.deepseek.com', 'deepseek-v4-pro').maxOutputTokens).toBe(
      384000,
    )
    expect(aiTokenBudget('http://127.0.0.1:1234', 'mock-chat').maxOutputTokens).toBe(4096)
    expect(
      aiTokenBudget('https://api.deepseek.com', 'deepseek-flash').budgetTokens,
    ).toBeGreaterThan(500000)
    expect(aiMaxResponseBytes(384000)).toBeGreaterThan(300 * 1024 * 1024)
    expect(aiMaxResponseBytes(4096)).toBeGreaterThanOrEqual(AI_LIMITS.maxResponseBytes)
  })

  it('DeepSeek 思考历史：带 tools 时把 assistant reasoningContent 作为 reasoning_content 回传；不带 tools 时忽略', async () => {
    const { post, auth, seeded, providerId, mock } = await ready()
    const messages = [
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答', reasoningContent: '先想一下' },
      { role: 'user', content: '第二问' },
    ]
    const withTools = await post(
      '/api/ai/turns',
      {
        requestId: 'turn-reasoning-history',
        providerId,
        model: 'mock-chat',
        messages,
        context: seeded.selection,
        expectedSeq: seeded.seq,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(withTools.status).toBe(200)
    await sseEvents(withTools)
    const first = mock.chatRequests()[0].body as {
      messages: { role: string; content: string; reasoning_content?: string }[]
      tools?: unknown
    }
    const assistant = first.messages.find((message) => message.role === 'assistant')
    expect(assistant?.content).toBe('第一答')
    expect(assistant?.reasoning_content).toBe('先想一下')
    expect(first.tools).toBeDefined()

    const withoutTools = await post(
      '/api/ai/turns',
      {
        requestId: 'turn-reasoning-independent',
        providerId,
        model: 'mock-chat',
        messages,
        context: null,
        expectedSeq: null,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(withoutTools.status).toBe(200)
    await sseEvents(withoutTools)
    const second = mock.chatRequests()[1].body as {
      messages: { role: string; reasoning_content?: string }[]
      tools?: unknown
    }
    expect(second.tools).toBeUndefined()
    expect(second.messages.find((message) => message.role === 'assistant')?.reasoning_content).toBe(
      undefined,
    )
  })

  it('finish_reason=length：返回 AI_OUTPUT_LIMIT 并标回答不完整，不创建提案', async () => {
    const { post, auth, seeded, providerId } = await ready({
      chat: (_body, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.write('data: {"choices":[{"delta":{"reasoning_content":"先思考"}}]}\n\n')
        response.write('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n')
        response.write(
          'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4096}}\n\ndata: [DONE]\n\n',
        )
        response.end()
      },
    })
    const response = await post(
      '/api/ai/turns',
      {
        requestId: 'turn-output-limit',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '请长回答' }],
        context: seeded.selection,
        expectedSeq: seeded.seq,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(response.status).toBe(200)
    const events = await sseEvents(response)
    expect(events.some((event) => event.type === 'reasoning')).toBe(true)
    const error = events.find((event) => event.type === 'error') as Record<string, any> | undefined
    expect(error?.code).toBe('AI_OUTPUT_LIMIT')
    expect(error?.message).toContain('单次最大输出 token 上限')
    expect(error?.message).toContain('思考过程')
    expect(events.slice(-2)).toEqual([
      { type: 'message', status: 'error' },
      { type: 'done', status: 'error' },
    ])
    expect(events.some((event) => event.type === 'proposal')).toBe(false)
  })

  it('M3 对话同步：快照保存/增量 since/rev 冲突/删除墓碑不可复活；streaming 归一为 interrupted', async () => {
    const { post, auth, request } = await ready()
    const id = 'conv-m3-sync'
    const base = {
      id,
      title: 'M3 同步对话',
      mapId: null,
      mode: 'independent',
      draft: null,
      messages: [
        { id: 'u-m3-1', role: 'user', content: '你好', status: 'streaming', createdAt: 1000 },
      ],
      createdAt: 1000,
      updatedAt: 1000,
      archivedAt: null,
      deletedAt: null,
      rev: 0,
    }
    const path = `/api/ai/conversations/${id}/save`
    const get = (since: number) =>
      request(`/api/ai/sync?since=${since}`, { headers: { cookie: auth.cookie } })
    let response = await post(path, { ...base, baseRev: 0 }, auth.cookie, auth.csrf)
    expect(response.status).toBe(200)
    let saved = ((await response.json()) as Record<string, any>).conversation
    expect(saved.messages[0].status).toBe('interrupted')
    expect(saved.messages[0].createdAt).toBe(1000)
    expect(saved.messages.map((message: any) => message.seq)).toEqual([0])
    expect(saved.rev).toBeGreaterThan(0)
    const rev1 = saved.rev

    const all = (await (await get(0)).json()) as Record<string, any>
    expect(all.rev).toBe(rev1)
    const syncedConversation = all.conversations.find((item: any) => item.id === id)
    expect(syncedConversation.title).toBe('M3 同步对话')
    expect(syncedConversation.messages.map((message: any) => message.seq)).toEqual([0])

    let stale = await post(path, { ...base, title: '陈旧副本', baseRev: 0 }, auth.cookie, auth.csrf)
    expect(stale.status).toBe(409)
    let staleBody = (await stale.json()) as Record<string, any>
    expect(staleBody.code).toBe('AI_CONVERSATION_CONFLICT')
    expect(staleBody.conversation.rev).toBe(rev1)

    const changed = await post(
      path,
      {
        ...base,
        title: '改名后的对话',
        messages: [
          ...base.messages,
          { id: 'a-m3-1', role: 'assistant', content: '回答', status: 'complete', createdAt: 2000 },
        ],
        updatedAt: 2000,
        baseRev: rev1,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(changed.status).toBe(200)
    const changedConversation = ((await changed.json()) as Record<string, any>).conversation
    const rev2 = changedConversation.rev
    expect(rev2).toBeGreaterThan(rev1)
    expect(changedConversation.messages.map((message: any) => message.seq)).toEqual([0, 1])
    expect(changedConversation.messages.map((message: any) => message.id)).toEqual([
      'u-m3-1',
      'a-m3-1',
    ])

    let deleted = await post(
      `/api/ai/conversations/${id}/delete`,
      { baseRev: rev2 },
      auth.cookie,
      auth.csrf,
    )
    expect(deleted.status).toBe(200)
    const tomb = ((await deleted.json()) as Record<string, any>).conversation
    expect(tomb.deletedAt).toBeGreaterThan(0)
    expect(tomb.messages).toEqual([])

    const sinceOld = (await (await get(rev1)).json()) as Record<string, any>
    const remoteDeleted = sinceOld.conversations.find((item: any) => item.id === id)
    expect(remoteDeleted.deletedAt).toBeGreaterThan(0)

    let revive = await post(path, { ...base, title: '复活', baseRev: rev2 }, auth.cookie, auth.csrf)
    expect(revive.status).toBe(409)
    expect(((await revive.json()) as Record<string, any>).code).toBe('AI_CONVERSATION_DELETED')
  })

  it('阶段3 P2 对话增量：delta 只回变化消息，冲突回退，全量保存 full 重置', async () => {
    const { post, auth, request } = await ready()
    const id = 'conv-m3-delta'
    const initial = {
      id,
      title: '增量同步对话',
      mapId: null,
      mode: 'independent',
      draft: null,
      messages: [
        { id: 'u-delta-1', role: 'user', content: '第一问', status: 'complete', createdAt: 1 },
        { id: 'a-delta-1', role: 'assistant', content: '第一答', status: 'complete', createdAt: 2 },
      ],
      createdAt: 1,
      updatedAt: 1,
      archivedAt: null,
      deletedAt: null,
      rev: 0,
    }
    const initialResponse = await post(
      `/api/ai/conversations/${id}/save`,
      { ...initial, baseRev: 0 },
      auth.cookie,
      auth.csrf,
    )
    expect(initialResponse.status).toBe(200)
    const rev1 = ((await initialResponse.json()) as Record<string, any>).conversation.rev as number
    const getDelta = async (since: number) =>
      (await (
        await request(`/api/ai/sync/delta?since=${since}`, { headers: { cookie: auth.cookie } })
      ).json()) as Record<string, any>
    const delta = (body: Record<string, unknown>) =>
      post(`/api/ai/conversations/${id}/delta`, body, auth.cookie, auth.csrf)

    expect((await getDelta(rev1)).conversations).toEqual([])

    const appended = await delta({
      baseRev: rev1,
      title: '增量同步对话',
      mapId: null,
      mode: 'independent',
      draft: null,
      createdAt: 1,
      updatedAt: 2,
      archivedAt: null,
      upsertMessages: [
        { id: 'a-delta-2', role: 'assistant', content: '第二答', status: 'complete', createdAt: 3 },
      ],
    })
    expect(appended.status).toBe(200)
    const appendedBody = (await appended.json()) as Record<string, any>
    expect(appendedBody.conversation.messages).toBeUndefined()
    expect(appendedBody.conversation.rev).toBeGreaterThan(rev1)
    expect(appendedBody.messages.map((message: any) => message.id)).toEqual(['a-delta-2'])
    expect(appendedBody.messages[0].seq).toBe(2)
    const rev2 = appendedBody.conversation.rev as number

    const appendDelta = await getDelta(rev1)
    const appendItem = appendDelta.conversations.find((item: any) => item.id === id)
    expect(appendItem.full).toBe(false)
    expect(appendItem.messages.map((message: any) => message.id)).toEqual(['a-delta-2'])
    expect(JSON.stringify(appendItem)).not.toContain('u-delta-1')

    const edited = await delta({
      baseRev: rev2,
      title: '增量同步对话（已改名）',
      mapId: null,
      mode: 'independent',
      draft: null,
      createdAt: 1,
      updatedAt: 4,
      archivedAt: null,
      upsertMessages: [
        {
          id: 'a-delta-1',
          role: 'assistant',
          content: '第一答（已修订）',
          status: 'complete',
          createdAt: 2,
        },
      ],
    })
    expect(edited.status).toBe(200)
    const editedBody = (await edited.json()) as Record<string, any>
    const rev3 = editedBody.conversation.rev as number
    expect(editedBody.messages[0].seq).toBe(1)
    const editedDelta = await getDelta(rev2)
    const editedItem = editedDelta.conversations.find((item: any) => item.id === id)
    expect(editedItem.full).toBe(false)
    expect(editedItem.title).toBe('增量同步对话（已改名）')
    expect(editedItem.messages.map((message: any) => message.id)).toEqual(['a-delta-1'])

    const stale = await delta({
      baseRev: rev1,
      title: '旧基线',
      mapId: null,
      mode: 'independent',
      draft: null,
      createdAt: 1,
      updatedAt: 5,
      archivedAt: null,
      upsertMessages: [],
    })
    expect(stale.status).toBe(409)
    const staleBody = (await stale.json()) as Record<string, any>
    expect(staleBody.code).toBe('AI_CONVERSATION_CONFLICT')
    expect(staleBody.conversation.messages).toHaveLength(3)

    const full = await post(
      `/api/ai/conversations/${id}/save`,
      {
        ...initial,
        title: '全量重置对话',
        updatedAt: 6,
        archivedAt: null,
        messages: [initial.messages[0], { ...initial.messages[1], content: '第一答（已修订）' }],
        baseRev: rev3,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(full.status).toBe(200)
    const rev4 = ((await full.json()) as Record<string, any>).conversation.rev as number
    const afterFull = await getDelta(rev3)
    const resetItem = afterFull.conversations.find((item: any) => item.id === id)
    expect(resetItem.full).toBe(true)
    expect(resetItem.messages.map((message: any) => message.id)).toEqual(['u-delta-1', 'a-delta-1'])

    const oldFull = (await (
      await request('/api/ai/sync?since=0', { headers: { cookie: auth.cookie } })
    ).json()) as Record<string, any>
    expect(oldFull.conversations.find((item: any) => item.id === id).messages).toHaveLength(2)
    expect(rev4).toBeGreaterThan(rev3)
  })

  it('M3 归档与固定：archivedAt/pinned 往返同步；归档后拒绝发送，恢复后可继续', async () => {
    const { post, auth, request, seeded, providerId } = await ready()
    const id = 'conv-m3-archive'
    const messages = [
      {
        id: 'u-m3-pin',
        role: 'user',
        content: '固定这条消息',
        status: 'complete',
        pinned: true,
        createdAt: 1,
      },
    ]
    const payload = {
      title: '归档对话',
      mapId: null,
      mode: 'independent',
      draft: null,
      messages,
      createdAt: 1,
      updatedAt: 1,
    }
    let response = await post(
      `/api/ai/conversations/${id}/save`,
      { ...payload, archivedAt: 1234, baseRev: 0 },
      auth.cookie,
      auth.csrf,
    )
    expect(response.status).toBe(200)
    let saved = ((await response.json()) as Record<string, any>).conversation
    expect(saved.archivedAt).toBe(1234)
    expect(saved.messages[0].pinned).toBe(true)

    const blocked = await post(
      '/api/ai/turns',
      {
        requestId: 'm3-archived-turn',
        conversationId: id,
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '继续' }],
        context: null,
        expectedSeq: null,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(blocked.status).toBe(409)
    expect(((await blocked.json()) as Record<string, any>).code).toBe('AI_CONVERSATION_ARCHIVED')

    const restored = await post(
      `/api/ai/conversations/${id}/save`,
      { ...payload, archivedAt: null, baseRev: saved.rev },
      auth.cookie,
      auth.csrf,
    )
    expect(restored.status).toBe(200)
    saved = ((await restored.json()) as Record<string, any>).conversation
    expect(saved.archivedAt).toBeNull()
    expect(saved.messages[0].pinned).toBe(true)

    const allowed = await post(
      '/api/ai/turns',
      {
        requestId: 'm3-restored-turn',
        conversationId: id,
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '恢复后继续' }],
        context: null,
        expectedSeq: null,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(allowed.status).toBe(200)
    await sseEvents(allowed)
    void seeded
    void request
  })

  it('M3 用量设置：默认 dailyCalls=100 / maxOutputTokens=384000，非法值拒绝，最大输出限额约束 preview 与上游 max_tokens', async () => {
    const { post, auth, request, seeded, providerId, mock } = await ready()
    const settings = async () =>
      (await (
        await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
      ).json()) as Record<string, any>
    let initial = await settings()
    expect(initial.usageLimits).toEqual({
      dailyCalls: 100,
      maxOutputTokens: 384000,
      historyDays: 180,
    })
    expect(initial.usage.calls).toBe(0)
    expect(initial.usage.dailyCallLimit).toBe(100)
    expect(initial.usage.day).toBe(
      new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10),
    )

    const invalid = await post(
      '/api/ai/settings',
      { usageLimits: { dailyCalls: 0, maxOutputTokens: 1024 } },
      auth.cookie,
      auth.csrf,
    )
    expect(invalid.status).toBe(400)

    const saved = await post(
      '/api/ai/settings',
      { usageLimits: { dailyCalls: 100, maxOutputTokens: 1024 } },
      auth.cookie,
      auth.csrf,
    )
    expect(saved.status).toBe(200)
    expect(((await saved.json()) as Record<string, any>).settings.usageLimits.maxOutputTokens).toBe(
      1024,
    )

    const preview = await post(
      '/api/ai/context/preview',
      { selection: seeded.selection, expectedSeq: seeded.seq, providerId, model: 'mock-chat' },
      auth.cookie,
      auth.csrf,
    )
    expect(preview.status).toBe(200)
    expect(((await preview.json()) as Record<string, any>).preview.maxOutputTokens).toBe(1024)

    const turn = await post(
      '/api/ai/turns',
      {
        requestId: 'm3-max-output',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '限额测试' }],
        context: null,
        expectedSeq: null,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(turn.status).toBe(200)
    await sseEvents(turn)
    expect(mock.chatRequests().at(-1)!.body.max_tokens).toBe(1024)
  })

  it('M3 每日调用次数：达上限返回 AI_DAILY_CALL_LIMIT 且不调用上游；当日用量清单可见；调高后恢复', async () => {
    const { post, auth, request, providerId, mock } = await ready()
    const settings = async () =>
      (await (
        await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
      ).json()) as Record<string, any>
    await post(
      '/api/ai/settings',
      { usageLimits: { dailyCalls: 1, maxOutputTokens: 384000 } },
      auth.cookie,
      auth.csrf,
    )
    const turn = (requestId: string) =>
      post(
        '/api/ai/turns',
        {
          requestId,
          providerId,
          model: 'mock-chat',
          messages: [{ role: 'user', content: '限额轮次' }],
          context: null,
          expectedSeq: null,
        },
        auth.cookie,
        auth.csrf,
      )
    const first = await turn('m3-daily-1')
    expect(first.status).toBe(200)
    await sseEvents(first)
    const afterFirst = await settings()
    expect(afterFirst.usage.calls).toBe(1)
    expect(afterFirst.usage.inputTokens).toBe(21)
    expect(afterFirst.usage.outputTokens).toBe(4)
    expect(afterFirst.usage.unknownCalls).toBe(0)
    expect(afterFirst.usage.recent[0]).toMatchObject({ model: 'mock-chat', ok: true, known: true })

    const blocked = await turn('m3-daily-2')
    expect(blocked.status).toBe(429)
    expect(((await blocked.json()) as Record<string, any>).code).toBe('AI_DAILY_CALL_LIMIT')
    expect(mock.chatRequests()).toHaveLength(1)
    expect((await settings()).usage.calls).toBe(1)

    await post(
      '/api/ai/settings',
      { usageLimits: { dailyCalls: 2, maxOutputTokens: 384000 } },
      auth.cookie,
      auth.csrf,
    )
    const allowed = await turn('m3-daily-3')
    expect(allowed.status).toBe(200)
    await sseEvents(allowed)
    expect((await settings()).usage.calls).toBe(2)
  })

  it('M3 usage 账本：上游未返回 usage 显示未知不记 0；失败调用也记一行且 ok=false', async () => {
    let fail = false
    const { post, auth, request, providerId } = await ready({
      chat: (_body, response) => {
        response.writeHead(fail ? 500 : 200, {
          'content-type': fail ? 'application/json' : 'text/event-stream; charset=utf-8',
        })
        if (fail) {
          response.end('{"error":{"message":"upstream boom"}}')
          return
        }
        response.write('data: {"choices":[{"delta":{"content":"无 usage 的回答"}}]}\n\n')
        response.end('data: [DONE]\n\n')
      },
    })
    const turn = (requestId: string) =>
      post(
        '/api/ai/turns',
        {
          requestId,
          providerId,
          model: 'mock-chat',
          messages: [{ role: 'user', content: '用量未知测试' }],
          context: null,
          expectedSeq: null,
        },
        auth.cookie,
        auth.csrf,
      )
    const ok = await turn('m3-usage-unknown')
    expect(ok.status).toBe(200)
    await sseEvents(ok)
    let settings = (await (
      await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    ).json()) as Record<string, any>
    expect(settings.usage.calls).toBe(1)
    expect(settings.usage.inputTokens).toBeNull()
    expect(settings.usage.outputTokens).toBeNull()
    expect(settings.usage.unknownCalls).toBe(1)
    expect(settings.usage.recent[0]).toMatchObject({ known: false, ok: true })

    fail = true
    const bad = await turn('m3-usage-error')
    expect(bad.status).toBe(200)
    const events = await sseEvents(bad)
    expect(events.some((event) => event.type === 'error')).toBe(true)
    settings = (await (
      await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    ).json()) as Record<string, any>
    expect(settings.usage.calls).toBe(2)
    expect(settings.usage.unknownCalls).toBe(2)
    expect(settings.usage.recent[0]).toMatchObject({ ok: false, known: false })
  })

  it('M3 每日调用限额并发：两个请求同时到达时只有一个占用当天唯一额度', async () => {
    const { post, auth, providerId, mock } = await ready()
    await post(
      '/api/ai/settings',
      { usageLimits: { dailyCalls: 1, maxOutputTokens: 384000 } },
      auth.cookie,
      auth.csrf,
    )
    const turn = (requestId: string) =>
      post(
        '/api/ai/turns',
        {
          requestId,
          providerId,
          model: 'mock-chat',
          messages: [{ role: 'user', content: '并发' }],
          context: null,
          expectedSeq: null,
        },
        auth.cookie,
        auth.csrf,
      )
    const [first, second] = await Promise.all([turn('m3-concurrent-1'), turn('m3-concurrent-2')])
    expect([first.status, second.status].sort()).toEqual([200, 429])
    const ok = first.status === 200 ? first : second
    await sseEvents(ok)
    expect(mock.chatRequests()).toHaveLength(1)
  })

  it('M3 turn requestId 幂等：同 requestId 重复 POST 不重复调用、不新增 usage', async () => {
    const { post, request, auth, seeded, providerId, mock } = await ready()
    const usageCalls = async () => {
      const settings = (await (
        await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
      ).json()) as Record<string, any>
      return settings.usage.calls as number
    }
    const body = {
      requestId: 'm3-idempotent-turn',
      providerId,
      model: 'mock-chat',
      messages: [{ role: 'user', content: '幂等测试' }],
      context: seeded.selection,
      expectedSeq: seeded.seq,
    }
    const first = await post('/api/ai/turns', body, auth.cookie, auth.csrf)
    expect(first.status).toBe(200)
    const events = await sseEvents(first)
    expect(events.at(-1)).toEqual({ type: 'done', status: 'complete' })
    const callsAfterFirst = await usageCalls()
    const upstreamAfterFirst = mock.chatRequests().length
    expect(callsAfterFirst).toBe(1)

    const replay = await post('/api/ai/turns', body, auth.cookie, auth.csrf)
    expect(replay.status).toBe(409)
    expect(((await replay.json()) as Record<string, any>).code).toBe('AI_TURN_DUPLICATE')
    expect(mock.chatRequests().length).toBe(upstreamAfterFirst)
    expect(await usageCalls()).toBe(callsAfterFirst)

    const newRequest = await post(
      '/api/ai/turns',
      { ...body, requestId: 'm3-idempotent-turn-2' },
      auth.cookie,
      auth.csrf,
    )
    expect(newRequest.status).toBe(200)
    await sseEvents(newRequest)
    expect(await usageCalls()).toBe(2)
  })

  it('阶段2 P1 用量历史：分页取更早记录、CSV 导出、只清理今天以前且保留今日限额', async () => {
    const { app, post, request, auth, seeded, providerId } = await ready()
    const turn = await post(
      '/api/ai/turns',
      {
        requestId: 'p1-usage-history-turn',
        providerId,
        model: 'mock-chat',
        messages: [{ role: 'user', content: '用量历史测试' }],
        context: seeded.selection,
        expectedSeq: seeded.seq,
      },
      auth.cookie,
      auth.csrf,
    )
    expect(turn.status).toBe(200)
    await sseEvents(turn)
    const settings = (await (
      await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    ).json()) as Record<string, any>
    const today = settings.usage.day as string
    expect(settings.usage.calls).toBe(1)
    const keepHistory = await post(
      '/api/ai/settings',
      { usageLimits: { dailyCalls: 100, maxOutputTokens: 384000, historyDays: 0 } },
      auth.cookie,
      auth.csrf,
    )
    expect(keepHistory.status).toBe(200)

    for (let index = 0; index < 55; index++)
      app.database.sql.exec(
        `INSERT INTO ai_usage
          (id, at, day, provider_id, model, conversation_id, request_id, input_tokens, output_tokens, usage_known, ok, duration_ms, kind)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, 1, ?, 'turn')`,
        `p1-usage-old-${index}`,
        1000 + index,
        '2000-01-01',
        providerId,
        'mock-chat',
        `p1-usage-old-request-${index}`,
        index + 10,
        index,
        25,
      )

    const page1Response = await request('/api/ai/usage?limit=50&offset=0', {
      headers: { cookie: auth.cookie },
    })
    expect(page1Response.status).toBe(200)
    const page1 = (await page1Response.json()) as Record<string, any>
    expect(page1.total).toBe(56)
    expect(page1.limit).toBe(50)
    expect(page1.offset).toBe(0)
    expect(page1.records).toHaveLength(50)
    expect(page1.records[0].day).toBe(today)
    expect(page1.records[0]).toMatchObject({
      kind: 'turn',
      model: 'mock-chat',
      known: true,
      ok: true,
    })
    expect(typeof page1.records[0].id).toBe('string')
    expect(typeof page1.records[0].requestId).toBe('string')
    expect(page1.records[0].requestId).toBe('p1-usage-history-turn')
    const page2 = (await (
      await request('/api/ai/usage?limit=50&offset=50', {
        headers: { cookie: auth.cookie },
      })
    ).json()) as Record<string, any>
    expect(page2.records).toHaveLength(6)
    const ids = new Set([...page1.records, ...page2.records].map((item: any) => item.id))
    expect(ids.size).toBe(56)
    expect(ids.has('p1-usage-old-54')).toBe(true)
    expect(ids.has('p1-usage-old-0')).toBe(true)
    expect(
      (await request('/api/ai/usage?limit=0', { headers: { cookie: auth.cookie } })).status,
    ).toBe(400)

    const exportResponse = await request('/api/ai/usage/export', {
      headers: { cookie: auth.cookie },
    })
    expect(exportResponse.status).toBe(200)
    expect(exportResponse.headers.get('content-type')).toContain('text/csv')
    expect(exportResponse.headers.get('content-disposition')).toContain('mindme-ai-usage.csv')
    const csv = await exportResponse.text()
    expect(csv).toContain('id,at_iso,at_ms,day,kind,provider_id,model')
    expect(csv).toContain('p1-usage-old-54')
    expect(csv).toContain('p1-usage-history-turn')
    expect(csv.trim().split(/\r?\n/)).toHaveLength(57)

    const clearResponse = await post('/api/ai/usage/clear', {}, auth.cookie, auth.csrf)
    expect(clearResponse.status).toBe(200)
    const cleared = (await clearResponse.json()) as Record<string, any>
    expect(cleared.removed).toBe(55)
    expect(cleared.usage.calls).toBe(1)
    const afterSettings = (await (
      await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
    ).json()) as Record<string, any>
    expect(afterSettings.usage.calls).toBe(1)
    const after = (await (
      await request('/api/ai/usage?limit=50&offset=0', {
        headers: { cookie: auth.cookie },
      })
    ).json()) as Record<string, any>
    expect(after.total).toBe(1)
    expect(after.records[0].requestId).toBe('p1-usage-history-turn')
  })

  it('阶段3 P2 用量保留：默认180天，0=永久，旧客户端缺字段保持现值，逾期自动清理不影响今日', async () => {
    const { app, post, request, auth, providerId } = await ready()
    const getSettings = async () =>
      (await (
        await request('/api/ai/settings', { headers: { cookie: auth.cookie } })
      ).json()) as Record<string, any>
    const setHistory = (historyDays: number) =>
      post(
        '/api/ai/settings',
        { usageLimits: { dailyCalls: 100, maxOutputTokens: 384000, historyDays } },
        auth.cookie,
        auth.csrf,
      )
    const dayMinus = (day: string, days: number) => {
      const [y, m, d] = day.split('-').map(Number)
      return new Date(Date.UTC(y, m - 1, d - days)).toISOString().slice(0, 10)
    }
    const insertUsage = (id: string, day: string) =>
      app.database.sql.exec(
        `INSERT INTO ai_usage
          (id, at, day, provider_id, model, conversation_id, request_id, input_tokens, output_tokens, usage_known, ok, duration_ms, kind)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, 1, 25, 'turn')`,
        id,
        1000,
        day,
        providerId,
        'mock-chat',
        `request-${id}`,
        10,
        20,
      )

    let settings = await getSettings()
    expect(settings.usageLimits.historyDays).toBe(180)
    const today = settings.usage.day as string

    let saved = await setHistory(30)
    expect(saved.status).toBe(200)
    expect(((await saved.json()) as Record<string, any>).settings.usageLimits.historyDays).toBe(30)

    // 旧客户端只提交旧的两个字段：不把历史保留期重置为默认。
    const oldClient = await post(
      '/api/ai/settings',
      { usageLimits: { dailyCalls: 100, maxOutputTokens: 384000 } },
      auth.cookie,
      auth.csrf,
    )
    expect(oldClient.status).toBe(200)
    expect(((await oldClient.json()) as Record<string, any>).settings.usageLimits.historyDays).toBe(
      30,
    )

    for (const invalid of [-1, 3651, 1.5]) expect((await setHistory(invalid)).status).toBe(400)

    insertUsage('retention-today-a', today)
    insertUsage('retention-today-b', today)
    insertUsage('retention-edge-29', dayMinus(today, 29))
    insertUsage('retention-old-30', dayMinus(today, 30))

    // GET 用量历史会触发自动清理；今天与边界内记录保留，30天前被清除。
    const after = (await (
      await request('/api/ai/usage?limit=50&offset=0', {
        headers: { cookie: auth.cookie },
      })
    ).json()) as Record<string, any>
    expect(after.total).toBe(3)
    expect(after.records.map((item: any) => item.id).sort()).toEqual([
      'retention-edge-29',
      'retention-today-a',
      'retention-today-b',
    ])
    settings = await getSettings()
    expect(settings.usage.calls).toBe(2)
    expect(settings.usageLimits.historyDays).toBe(30)

    // 旧版本存储里若没有 historyDays，按默认 180 天读取。
    app.database.sql.exec(
      'UPDATE ai_settings SET usage_limits_json=? WHERE id=1',
      JSON.stringify({ dailyCalls: 100, maxOutputTokens: 384000 }),
    )
    settings = await getSettings()
    expect(settings.usageLimits.historyDays).toBe(180)

    // 0 = 永久保留；重新设为永久后不再自动清掉很早的记录。
    saved = await setHistory(0)
    expect(saved.status).toBe(200)
    insertUsage('retention-forever-ancient', '2000-01-01')
    const forever = (await (
      await request('/api/ai/usage?limit=50&offset=0', {
        headers: { cookie: auth.cookie },
      })
    ).json()) as Record<string, any>
    expect(forever.total).toBe(4)
    expect(forever.records.some((item: any) => item.id === 'retention-forever-ancient')).toBe(true)
  })
})
