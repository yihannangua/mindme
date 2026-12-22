import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { createMindmeMcpServer, type McpAccessResult, type MindmeMcpAccess } from './mcp-server'
import type { AgentHttpResult, AgentService } from './service'
import type { AgentConnection } from './store'

const approvalTimeoutMs = Number(process.env.MINDME_AGENT_APPROVAL_TIMEOUT_MS ?? 180000)
const pollIntervalMs = 2000

const asBody = (body: unknown): Record<string, unknown> =>
  body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : { error: '响应格式不合法' }

const asResult = (result: AgentHttpResult): McpAccessResult => ({
  status: result.status,
  body: asBody(result.body),
})

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('已取消'), { name: 'AbortError' }))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    function abort() {
      clearTimeout(timer)
      reject(Object.assign(new Error('已取消'), { name: 'AbortError' }))
    }
    signal?.addEventListener('abort', abort, { once: true })
  })

/**
 * 服务端 MCP Streamable HTTP 入口：每个 POST 使用无会话的新服务器/传输。
 * 工具定义与 stdio 适配器共用；鉴权、确认轮询、写入与审计直接复用 AgentService。
 */
export async function handleAgentMcpRequest(
  service: AgentService,
  request: Request,
): Promise<Response> {
  const authorization = request.headers.get('authorization')
  const authenticate = (): { connection: AgentConnection } | { result: McpAccessResult } => {
    const auth = service.authenticate(authorization)
    return 'error' in auth ? { result: asResult(auth.error) } : { connection: auth.connection }
  }

  const access: MindmeMcpAccess = {
    read: async (action, input, signal) => {
      const first = authenticate()
      if ('result' in first) return first.result
      const requestId = crypto.randomUUID()
      let result = asResult(
        service.read(first.connection, { apiVersion: 1, requestId, action, params: input }),
      )
      if (result.status !== 202) return result

      const deadline = Date.now() + approvalTimeoutMs
      const approval = result.body.approval as { expiresAt?: number } | undefined
      while (Date.now() < deadline) {
        if (approval?.expiresAt && Date.now() > approval.expiresAt)
          return { status: 403, body: { error: '待确认请求已过期', code: 'APPROVAL_EXPIRED' } }
        await sleep(pollIntervalMs, signal)
        const current = authenticate()
        if ('result' in current) return current.result
        const state = asResult(service.requestStatus(current.connection, requestId))
        if (state.status !== 200)
          return { status: state.status, body: { error: '无法查询审批状态' } }
        const status = state.body.status
        if (status === 'denied' || status === 'expired')
          return {
            status: 403,
            body: {
              error: status === 'denied' ? '用户拒绝本次读取' : '审批已过期',
              code: 'APPROVAL_' + String(status).toUpperCase(),
            },
          }
        if (status === 'granted') {
          const latest = authenticate()
          if ('result' in latest) return latest.result
          result = asResult(
            service.read(latest.connection, { apiVersion: 1, requestId, action, params: input }),
          )
          return result
        }
      }
      return { status: 408, body: { error: '等待用户确认超时', code: 'APPROVAL_TIMEOUT' } }
    },
    propose: async (action, input, signal) => {
      if (signal?.aborted) return { status: 408, body: { error: '请求已取消', code: 'ABORTED' } }
      const current = authenticate()
      if ('result' in current) return current.result
      return asResult(
        service.propose(current.connection, {
          apiVersion: 1,
          requestId: crypto.randomUUID(),
          action,
          params: input,
        }),
      )
    },
  }

  const server = createMindmeMcpServer(access)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  await server.connect(transport)
  try {
    const response = await transport.handleRequest(request)
    response.headers.set('cache-control', 'no-store')
    return response
  } finally {
    await transport.close()
    await server.close()
  }
}
