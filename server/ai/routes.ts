import { json, readJson } from '../../workers/api/http'
import { AI_LIMITS, type AiSseEvent } from '../../shared/ai'
import { AiApiError, type AiService } from './service'
import { AiBaseUrlError } from './url'

const MAX_BODY = 64 * 1024
const MAX_TURN_BODY = AI_LIMITS.turnBodyBytes
const idPattern = /^[A-Za-z0-9_-]{1,100}$/

function encodeEvent(event: AiSseEvent): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
}

function sseResponse(events: AsyncGenerator<AiSseEvent, void, void>): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const event of events) controller.enqueue(encodeEvent(event))
      } catch {
        // 流开始后无法再改状态码；把意外错误也转为 SSE error 事件。
        try {
          controller.enqueue(
            encodeEvent({
              type: 'error',
              code: 'AI_INTERNAL',
              message: 'AI 助手流处理意外中止，请重试。',
            }),
          )
          controller.enqueue(encodeEvent({ type: 'message', status: 'error' }))
          controller.enqueue(encodeEvent({ type: 'done', status: 'error' }))
        } catch {
          // 客户端可能已经断开。
        }
      } finally {
        try {
          controller.close()
        } catch {
          // 流已被取消。
        }
      }
    },
    async cancel() {
      try {
        await events.return(undefined)
      } catch {
        // 忽略取消时的清理错误。
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    },
  })
}

function mapError(error: unknown): Response {
  if (error instanceof AiApiError)
    return json({ error: error.message, code: error.code, ...error.extra }, error.status)
  if (error instanceof AiBaseUrlError) return json({ error: error.message, code: error.code }, 400)
  return json({ error: 'AI 助手请求失败，请稍后重试。', code: 'AI_INTERNAL' }, 500)
}

/**
 * AI 助手的用户接口：调用方必须已经通过登录会话与 CSRF 校验。
 * 不提供匿名或 bearer 入口；匿名请求由 app.ts 统一返回 401。
 */
export class AiHttp {
  constructor(private readonly service: AiService) {}

  private async body(request: Request, max = MAX_BODY): Promise<unknown> {
    try {
      return await readJson(request, max)
    } catch (error) {
      const tooLarge = error instanceof Error && error.message.includes('超过容量上限')
      throw new AiApiError(
        tooLarge ? 'AI_REQUEST_TOO_LARGE' : 'AI_INVALID_REQUEST',
        tooLarge ? '请求内容超过容量上限' : '请求 JSON 不合法',
        tooLarge ? 413 : 400,
      )
    }
  }

  async user(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url)
    try {
      if (pathname === '/api/ai/settings') {
        if (request.method === 'GET') return json(this.service.settingsView())
        if (request.method === 'POST') {
          const body = await this.body(request)
          return json(this.service.saveSettings(body))
        }
        return json({ error: '请求方法不支持' }, 405)
      }
      if (pathname === '/api/ai/usage') {
        if (request.method !== 'GET') return json({ error: '请求方法不支持' }, 405)
        const query = new URL(request.url).searchParams
        const limit = Number(query.get('limit') ?? 50)
        const offset = Number(query.get('offset') ?? 0)
        return json(this.service.usageHistory(limit, offset))
      }
      if (pathname === '/api/ai/usage/export') {
        if (request.method !== 'GET') return json({ error: '请求方法不支持' }, 405)
        return new Response(this.service.usageExportCsv(), {
          status: 200,
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="mindme-ai-usage.csv"',
            'cache-control': 'no-store',
          },
        })
      }
      if (pathname === '/api/ai/usage/clear') {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        await this.body(request)
        return json(this.service.clearUsageHistory())
      }
      if (pathname === '/api/ai/providers') {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        const body = await this.body(request)
        return json(await this.service.createProvider(body), 201)
      }
      const models = pathname.match(/^\/api\/ai\/providers\/([^/]+)\/models$/)
      if (models) {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        if (!idPattern.test(models[1]))
          return json({ error: '模型连接标识不合法', code: 'AI_INVALID_REQUEST' }, 400)
        return json(await this.service.fetchProviderModels(models[1]))
      }
      const deletion = pathname.match(/^\/api\/ai\/providers\/([^/]+)\/delete$/)
      if (deletion) {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        if (!idPattern.test(deletion[1]))
          return json({ error: '模型连接标识不合法', code: 'AI_INVALID_REQUEST' }, 400)
        return json(this.service.deleteProvider(deletion[1]))
      }
      const provider = pathname.match(/^\/api\/ai\/providers\/([^/]+)$/)
      if (provider) {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        if (!idPattern.test(provider[1]))
          return json({ error: '模型连接标识不合法', code: 'AI_INVALID_REQUEST' }, 400)
        const body = await this.body(request)
        return json(await this.service.updateProvider(provider[1], body))
      }
      if (pathname === '/api/ai/sync') {
        if (request.method !== 'GET') return json({ error: '请求方法不支持' }, 405)
        const raw = new URL(request.url).searchParams.get('since') ?? '0'
        const since = Number(raw)
        if (!Number.isSafeInteger(since) || since < 0)
          return json({ error: 'since 必须是非负整数', code: 'AI_INVALID_REQUEST' }, 400)
        return json(this.service.syncConversations(since))
      }
      if (pathname === '/api/ai/sync/delta') {
        if (request.method !== 'GET') return json({ error: '请求方法不支持' }, 405)
        const raw = new URL(request.url).searchParams.get('since') ?? '0'
        const since = Number(raw)
        if (!Number.isSafeInteger(since) || since < 0)
          return json({ error: 'since 必须是非负整数', code: 'AI_INVALID_REQUEST' }, 400)
        return json(this.service.syncConversationDeltas(since))
      }
      const conversationSave = pathname.match(/^\/api\/ai\/conversations\/([^/]+)\/save$/)
      if (conversationSave) {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        if (!idPattern.test(conversationSave[1]))
          return json({ error: '对话标识不合法', code: 'AI_INVALID_REQUEST' }, 400)
        const body = await this.body(request, MAX_TURN_BODY)
        return json(this.service.saveConversation(conversationSave[1], body))
      }
      const conversationDelta = pathname.match(/^\/api\/ai\/conversations\/([^/]+)\/delta$/)
      if (conversationDelta) {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        if (!idPattern.test(conversationDelta[1]))
          return json({ error: '对话标识不合法', code: 'AI_INVALID_REQUEST' }, 400)
        const body = await this.body(request, MAX_TURN_BODY)
        return json(this.service.saveConversationDelta(conversationDelta[1], body))
      }
      const conversationDelete = pathname.match(/^\/api\/ai\/conversations\/([^/]+)\/delete$/)
      if (conversationDelete) {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        if (!idPattern.test(conversationDelete[1]))
          return json({ error: '对话标识不合法', code: 'AI_INVALID_REQUEST' }, 400)
        const body = await this.body(request)
        return json(this.service.deleteConversation(conversationDelete[1], body))
      }
      if (pathname === '/api/ai/context/preview') {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        const body = await this.body(request, MAX_TURN_BODY)
        return json(this.service.previewContext(body))
      }
      if (pathname === '/api/ai/turns') {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        const body = await this.body(request, MAX_TURN_BODY)
        const result = await this.service.turn(body, { signal: request.signal })
        if (!result.ok) return json(result.body, result.status)
        return sseResponse(result.events)
      }
      const proposalEdit = pathname.match(/^\/api\/ai\/proposals\/([^/]+)\/edit$/)
      if (proposalEdit) {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        if (!idPattern.test(proposalEdit[1]))
          return json({ error: '提案标识不合法', code: 'AI_INVALID_REQUEST' }, 400)
        const body = await this.body(request, MAX_TURN_BODY)
        return json(this.service.editProposal(proposalEdit[1], body))
      }
      const proposalDecision = pathname.match(/^\/api\/ai\/proposals\/([^/]+)\/decision$/)
      if (proposalDecision) {
        if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
        if (!idPattern.test(proposalDecision[1]))
          return json({ error: '提案标识不合法', code: 'AI_INVALID_REQUEST' }, 400)
        const body = await this.body(request)
        return json(this.service.decideProposal(proposalDecision[1], body))
      }
      const proposal = pathname.match(/^\/api\/ai\/proposals\/([^/]+)$/)
      if (proposal) {
        if (request.method !== 'GET') return json({ error: '请求方法不支持' }, 405)
        if (!idPattern.test(proposal[1]))
          return json({ error: '提案标识不合法', code: 'AI_INVALID_REQUEST' }, 400)
        return json(this.service.getProposal(proposal[1]))
      }
      return json({ error: '接口不存在' }, 404)
    } catch (error) {
      return mapError(error)
    }
  }
}

export const AI_HTTP_LIMITS = { MAX_BODY, MAX_TURN_BODY, MAX_TURN_BYTES: AI_LIMITS.historyChars }
