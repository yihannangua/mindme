import { json, readJson } from '../../workers/api/http'
import type { Session } from '../../workers/auth/session'
import type { AgentService, AgentHttpResult } from './service'
import { handleAgentMcpRequest } from './mcp-http'

/** 树形提案展开后最多 500 个新增节点，审批页回传 ops 也需要更大的请求体。 */
const MAX_BODY = 256 * 1024
const idPattern = /^[a-zA-Z0-9_-]{1,100}$/

const response = (result: AgentHttpResult) => json(result.body, result.status, result.headers)

/**
 * Agent 只读入口。
 * 机器入口只接受独立 bearer 凭据；管理入口只接受用户会话，两者身份不能相互替代。
 */
export class AgentHttp {
  constructor(private readonly service: AgentService) {}
  /** 在应用路由中先于用户会话校验处理。 */
  async machine(request: Request): Promise<Response> {
    const auth = this.service.authenticate(request.headers.get('authorization'))
    if ('error' in auth) return response(auth.error)
    const { pathname } = new URL(request.url)
    if (pathname === '/api/agent/read') {
      if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
      let body: unknown
      try {
        body = await readJson(request, MAX_BODY)
      } catch {
        return json({ error: '请求格式不合法或超过容量上限' }, 413)
      }
      return response(this.service.read(auth.connection, body))
    }
    if (pathname === '/api/agent/propose') {
      if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
      let body: unknown
      try {
        body = await readJson(request, MAX_BODY)
      } catch {
        return json({ error: '请求格式不合法或超过容量上限' }, 413)
      }
      return response(this.service.propose(auth.connection, body))
    }
    if (pathname === '/api/agent/mcp') {
      if (request.method !== 'POST')
        return json(
          {
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed.' },
            id: null,
          },
          405,
          { Allow: 'POST' },
        )
      try {
        return await handleAgentMcpRequest(this.service, request)
      } catch {
        return json(
          {
            jsonrpc: '2.0',
            error: { code: -32603, message: 'MCP 请求处理失败' },
            id: null,
          },
          500,
        )
      }
    }
    const status = pathname.match(/^\/api\/agent\/read-requests\/([^/]+)$/)
    if (status && request.method === 'GET')
      return response(this.service.requestStatus(auth.connection, status[1]))
    return json({ error: '接口不存在' }, 404)
  }
  /** 已通过用户会话与 CSRF 校验的管理入口。 */
  async user(request: Request, session: Session): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url)
    const read = async () => {
      try {
        return await readJson(request, MAX_BODY)
      } catch {
        return null
      }
    }
    if (pathname === '/api/agent/connections') {
      if (request.method === 'GET') return response(this.service.listConnections(session.sub))
      if (request.method === 'POST') {
        const body = await read()
        if (body === null) return json({ error: '请求格式不合法' }, 400)
        return response(this.service.createConnection(session.sub, body))
      }
      return json({ error: '请求方法不支持' }, 405)
    }
    const settings = pathname.match(/^\/api\/agent\/connections\/([^/]+)\/settings$/)
    if (settings) {
      if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
      if (!idPattern.test(settings[1])) return json({ error: '连接标识不合法' }, 400)
      const body = await read()
      if (body === null) return json({ error: '请求格式不合法' }, 400)
      return response(this.service.updateConnectionSettings(session.sub, settings[1], body))
    }
    const revoke = pathname.match(/^\/api\/agent\/connections\/([^/]+)\/revoke$/)
    if (revoke) {
      if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
      if (!idPattern.test(revoke[1])) return json({ error: '连接标识不合法' }, 400)
      return response(this.service.revokeConnection(session.sub, revoke[1]))
    }
    const confirmWriteScope = pathname.match(
      /^\/api\/agent\/connections\/([^/]+)\/write-scope\/confirm$/,
    )
    if (confirmWriteScope) {
      if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
      if (!idPattern.test(confirmWriteScope[1])) return json({ error: '连接标识不合法' }, 400)
      return response(this.service.confirmWriteScope(session.sub, confirmWriteScope[1]))
    }
    if (pathname === '/api/agent/approvals') {
      if (request.method !== 'GET') return json({ error: '请求方法不支持' }, 405)
      return response(this.service.approvals(session.sub))
    }
    const decision = pathname.match(/^\/api\/agent\/approvals\/([^/]+)\/decision$/)
    if (decision) {
      if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
      const body = await read()
      if (body === null) return json({ error: '请求格式不合法' }, 400)
      return response(this.service.decide(session.sub, decision[1], body))
    }
    if (pathname === '/api/agent/access-log') {
      if (request.method !== 'GET') return json({ error: '请求方法不支持' }, 405)
      const connectionId = searchParams.get('connectionId') ?? undefined
      if (connectionId !== undefined && !idPattern.test(connectionId))
        return json({ error: '连接标识不合法' }, 400)
      return response(this.service.accessLog(session.sub, connectionId))
    }
    if (pathname === '/api/agent/access-log/clear') {
      if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
      const body = await read()
      if (body === null) return json({ error: '请求格式不合法' }, 400)
      return response(this.service.clearAccessLog(session.sub, body))
    }
    if (pathname === '/api/agent/proposals') {
      if (request.method !== 'GET') return json({ error: '请求方法不支持' }, 405)
      return response(this.service.listProposals(session.sub))
    }
    const proposalDetail = pathname.match(/^\/api\/agent\/proposals\/([^/]+)$/)
    if (proposalDetail) {
      if (request.method !== 'GET') return json({ error: '请求方法不支持' }, 405)
      if (!idPattern.test(proposalDetail[1])) return json({ error: '提案标识不合法' }, 400)
      return response(this.service.proposalDetail(session.sub, proposalDetail[1]))
    }
    const proposalDecision = pathname.match(/^\/api\/agent\/proposals\/([^/]+)\/decision$/)
    if (proposalDecision) {
      if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405)
      const body = await read()
      if (body === null) return json({ error: '请求格式不合法' }, 400)
      return response(this.service.decideProposal(session.sub, proposalDecision[1], body))
    }
    return json({ error: '接口不存在' }, 404)
  }
}
