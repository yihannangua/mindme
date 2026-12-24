import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  AiAbortedError,
  AiUpstreamError,
  listProviderModels,
  streamChatCompletion,
  type ChatStreamEvent,
} from '../../server/ai/provider-client'

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

interface RequestRecord {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

async function mockServer(
  handler: (request: RequestRecord, response: ServerResponse) => void,
): Promise<{ baseUrl: string; requests: RequestRecord[]; server: Server; aborted: () => boolean }> {
  const requests: RequestRecord[] = []
  let aborted = false
  const server = createServer(async (incoming, outgoing) => {
    outgoing.on('close', () => {
      if (!outgoing.writableFinished) aborted = true
    })
    const parts: Buffer[] = []
    for await (const part of incoming) parts.push(Buffer.from(part))
    const record: RequestRecord = {
      method: incoming.method ?? 'GET',
      url: incoming.url ?? '/',
      headers: incoming.headers,
      body: Buffer.concat(parts).toString('utf8'),
    }
    requests.push(record)
    handler(record, outgoing)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return { baseUrl: `http://127.0.0.1:${port}`, requests, server, aborted: () => aborted }
}

async function collect(events: AsyncGenerator<ChatStreamEvent, void, void>) {
  const out: ChatStreamEvent[] = []
  for await (const event of events) out.push(event)
  return out
}

const testApiKey = ['sk', 'test', 'secret', '12345678'].join('-')

const connection = (baseUrl: string) => ({ baseUrl, apiKey: testApiKey })

function sse(response: ServerResponse, payloads: string[], tail = 'data: [DONE]\n\n') {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  for (const payload of payloads) response.write(payload)
  response.end(tail)
}

describe('Provider 客户端：Chat Completions 流式', () => {
  it('跨 chunk 的 UTF-8 多字节与拆行仍能还原文本，并解析最终 usage', async () => {
    const { baseUrl, requests } = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const first = Buffer.from('data: {"choices":[{"delta":{"content":"你"}}]}\n\n')
      const cut = first.indexOf(Buffer.from('你')) + 1 // 切开「你」的 UTF-8 三字节
      response.write(first.subarray(0, cut))
      setTimeout(() => {
        response.write(first.subarray(cut))
        response.write('data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n')
        response.write(
          'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\n',
        )
        response.end('data: [DONE]\n\n')
      }, 10)
    })
    const events = await collect(
      streamChatCompletion(connection(baseUrl), {
        model: 'mock-chat',
        messages: [{ role: 'user', content: '你好' }],
        maxOutputTokens: 128,
      }),
    )
    expect(
      events
        .filter((event) => event.type === 'delta')
        .map((event) => (event as { text: string }).text),
    ).toEqual(['你', '好'])
    const usage = events.find((event) => event.type === 'usage')
    expect(usage).toMatchObject({ inputTokens: 12, outputTokens: 3, known: true })
    const sent = JSON.parse(requests[0].body)
    expect(sent).toMatchObject({
      model: 'mock-chat',
      stream: true,
      max_tokens: 128,
      stream_options: { include_usage: true },
    })
    expect(sent).not.toHaveProperty('reasoning_effort')
    expect(requests[0].headers.authorization).toBe(`Bearer ${testApiKey}`)
  })

  it('只有显式传入的受支持思考深度才会作为 reasoning_effort 发送', async () => {
    const { baseUrl, requests } = await mockServer((_request, response) => {
      sse(response, ['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'])
    })
    await collect(
      streamChatCompletion(connection(baseUrl), {
        model: 'mock-chat',
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputTokens: 64,
        thinking: { parameter: 'reasoning_effort', value: 'high' },
      }),
    )
    const sent = JSON.parse(requests[0].body)
    expect(sent.reasoning_effort).toBe('high')
  })

  it('上游未返回 usage 时标为未知而不是 0', async () => {
    const { baseUrl } = await mockServer((_request, response) => {
      sse(response, [
        'data: {"choices":[{"delta":{"content":"只回文本"},"finish_reason":"stop"}]}\n\n',
      ])
    })
    const events = await collect(
      streamChatCompletion(connection(baseUrl), {
        model: 'mock-chat',
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputTokens: 64,
      }),
    )
    expect(events.find((event) => event.type === 'usage')).toEqual({
      type: 'usage',
      inputTokens: null,
      outputTokens: null,
      known: false,
    })
  })

  it('上游错误脱敏：不回显密钥，401/429 给出可操作提示', async () => {
    const { baseUrl } = await mockServer((_request, response) => {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: { message: `Incorrect API key provided: ${testApiKey}` },
        }),
      )
    })
    let caught: unknown
    try {
      await collect(
        streamChatCompletion(connection(baseUrl), {
          model: 'mock-chat',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 64,
        }),
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AiUpstreamError)
    const upstream = caught as AiUpstreamError
    expect(upstream.code).toBe('AI_UPSTREAM_REJECTED')
    expect(upstream.message).toContain('认证失败')
    expect(upstream.message).not.toContain(testApiKey)
  })

  it('400 错误的详细消息也去掉密钥', async () => {
    const { baseUrl } = await mockServer((_request, response) => {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: { message: `bad parameter token=${testApiKey} model missing` },
        }),
      )
    })
    await expect(
      collect(
        streamChatCompletion(connection(baseUrl), {
          model: 'mock-chat',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 64,
        }),
      ),
    ).rejects.toThrow(/bad parameter token=\*\*\* model missing/)
  })

  it('拒绝跟随重定向', async () => {
    const { baseUrl } = await mockServer((_request, response) => {
      response.writeHead(302, { location: 'http://127.0.0.1:1/steal' })
      response.end()
    })
    await expect(
      collect(
        streamChatCompletion(connection(baseUrl), {
          model: 'mock-chat',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 64,
        }),
      ),
    ).rejects.toMatchObject({ code: 'AI_UPSTREAM_REDIRECT' })
  })

  it('上游断流（无 finish_reason 与 [DONE]）按不完整错误处理', async () => {
    const { baseUrl } = await mockServer((_request, response) => {
      sse(response, ['data: {"choices":[{"delta":{"content":"半句"}}]}\n\n'], '')
    })
    await expect(
      collect(
        streamChatCompletion(connection(baseUrl), {
          model: 'mock-chat',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 64,
        }),
      ),
    ).rejects.toMatchObject({ code: 'AI_UPSTREAM_INTERRUPTED' })
  })

  it('首字节超时与空闲超时都会中止请求', async () => {
    const slow = await mockServer((_request, response) => {
      setTimeout(() => {
        if (!response.destroyed)
          sse(response, [
            'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
          ])
      }, 300)
    })
    await expect(
      collect(
        streamChatCompletion(connection(slow.baseUrl), {
          model: 'mock-chat',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 64,
          timeouts: { firstByteMs: 60 },
        }),
      ),
    ).rejects.toMatchObject({ code: 'AI_UPSTREAM_TIMEOUT' })

    const idle = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n')
      setTimeout(() => response.end('data: [DONE]\n\n'), 400)
    })
    await expect(
      collect(
        streamChatCompletion(connection(idle.baseUrl), {
          model: 'mock-chat',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 64,
          timeouts: { firstByteMs: 1000, idleMs: 80 },
        }),
      ),
    ).rejects.toMatchObject({ code: 'AI_UPSTREAM_TIMEOUT' })
  })

  it('调用方 abort 会尽快中断上游并抛出 AiAbortedError', async () => {
    const { baseUrl, aborted } = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n')
      setTimeout(() => {
        if (!response.destroyed) response.end('data: [DONE]\n\n')
      }, 2000)
    })
    const controller = new AbortController()
    const iterator = streamChatCompletion(connection(baseUrl), {
      model: 'mock-chat',
      messages: [{ role: 'user', content: 'hi' }],
      maxOutputTokens: 64,
      signal: controller.signal,
    })
    const first = await iterator.next()
    expect(first.value).toMatchObject({ type: 'delta', text: '第一段' })
    controller.abort()
    await expect(iterator.next()).rejects.toBeInstanceOf(AiAbortedError)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(aborted()).toBe(true)
  })

  it('响应体超过大小上限立即停止', async () => {
    const { baseUrl } = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: {"choices":[{"delta":{"content":"${'很'.repeat(2000)}"}}]}\n\n`)
      response.end('data: [DONE]\n\n')
    })
    await expect(
      collect(
        streamChatCompletion(connection(baseUrl), {
          model: 'mock-chat',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 64,
          timeouts: { maxResponseBytes: 300 },
        }),
      ),
    ).rejects.toMatchObject({ code: 'AI_UPSTREAM_TOO_LARGE' })
  })
})

describe('Provider 客户端：模型列表', () => {
  it('解析 /models，去重并忽略非法条目', async () => {
    const { baseUrl, requests } = await mockServer((request, response) => {
      if (request.url === '/models') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            data: [{ id: 'model-a' }, { id: 'model-b' }, { id: 'model-a' }, null, { id: '' }],
          }),
        )
      } else {
        response.writeHead(404)
        response.end()
      }
    })
    const models = await listProviderModels(connection(baseUrl))
    expect(models).toEqual(['model-a', 'model-b'])
    expect(requests[0].headers.authorization).toBe(`Bearer ${testApiKey}`)
  })

  it('401 与非法 JSON 给出可读错误，不阻断手填', async () => {
    const unauthorized = await mockServer((_request, response) => {
      response.writeHead(401)
      response.end('{}')
    })
    await expect(listProviderModels(connection(unauthorized.baseUrl))).rejects.toMatchObject({
      code: 'AI_UPSTREAM_REJECTED',
    })
    const broken = await mockServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('not-json')
    })
    await expect(listProviderModels(connection(broken.baseUrl))).rejects.toMatchObject({
      code: 'AI_UPSTREAM_FORMAT',
    })
  })

  it('模型列表请求也拒绝跟随重定向', async () => {
    const redirect = await mockServer((_request, response) => {
      response.writeHead(301, { location: 'https://example.com/models' })
      response.end()
    })
    await expect(listProviderModels(connection(redirect.baseUrl))).rejects.toMatchObject({
      code: 'AI_UPSTREAM_REDIRECT',
    })
  })

  it('reasoning_content 与正文分开转发；finish_reason=length 发出 finish 事件', async () => {
    const { baseUrl } = await mockServer((_request, response) => {
      sse(response, [
        'data: {"choices":[{"delta":{"reasoning_content":"思"}}]}\n\n',
        'data: {"choices":[{"delta":{"reasoning_content":"考"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"答案"},"finish_reason":"length"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":99}}\n\n',
      ])
    })
    const events = await collect(
      streamChatCompletion(connection(baseUrl), {
        model: 'mock-chat',
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputTokens: 64,
      }),
    )
    expect(events.filter((event) => event.type === 'reasoning').map((event) => event.text)).toEqual(
      ['思', '考'],
    )
    expect(events.filter((event) => event.type === 'delta').map((event) => event.text)).toEqual([
      '答案',
    ])
    expect(events.find((event) => event.type === 'finish')).toEqual({
      type: 'finish',
      reason: 'length',
    })
    expect(events.find((event) => event.type === 'usage')).toMatchObject({
      outputTokens: 99,
      known: true,
    })
  })
})
