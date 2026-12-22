#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createMindmeMcpServer, type MindmeMcpAccess, type MindmeMcpToolName } from './mcp-server'

/**
 * Mindme 只读 MCP stdio 适配器。
 *
 * 该进程只做协议转换：使用单连接 bearer 凭据调用 Mindme 应用层只读接口，
 * 不直接读取 SQLite，不复用浏览器会话，也不保存凭据到磁盘。
 * 需要逐次确认时，本进程只轮询请求状态；人类确认必须在 Mindme 界面完成。
 */

const baseUrl = (process.env.MINDME_AGENT_URL ?? 'http://127.0.0.1:3180').replace(/\/+$/, '')
const token = process.env.MINDME_AGENT_TOKEN ?? ''
const approvalTimeoutMs = Number(process.env.MINDME_AGENT_APPROVAL_TIMEOUT_MS ?? 180000)
const pollIntervalMs = 2000

if (!token.startsWith('mmr_')) {
  console.error('MINDME_AGENT_TOKEN 缺失或格式不正确，适配器退出。')
  process.exit(2)
}

const headers = () => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
})

interface ReadResult {
  status: number
  body: Record<string, unknown>
}

async function post(path: string, payload: unknown, signal?: AbortSignal) {
  const response = await fetch(baseUrl + path, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(payload),
    signal,
  })
  const text = await response.text()
  let body: Record<string, unknown>
  try {
    body = JSON.parse(text) as Record<string, unknown>
  } catch {
    body = { error: '响应格式不合法' }
  }
  return { status: response.status, body }
}

async function requestStatus(requestId: string, signal?: AbortSignal) {
  const response = await fetch(`${baseUrl}/api/agent/read-requests/${requestId}`, {
    headers: headers(),
    signal,
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    function abort() {
      clearTimeout(timer)
      reject(new Error('已取消'))
    }
    signal?.addEventListener('abort', abort, { once: true })
  })

function toCursor(value: unknown) {
  return typeof value === 'string' && value ? value : undefined
}

/**
 * 调用只读接口。返回 202 时等待用户在 Mindme 确认：
 * 请求参数与 requestId 保持不变，确认后原样重试一次。
 */
async function read(
  action: Exclude<MindmeMcpToolName, 'mindme_propose_changes' | 'mindme_propose_new_map'>,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ReadResult> {
  const requestId = crypto.randomUUID()
  const params: Record<string, unknown> = { ...input }
  const cursor = toCursor(params.cursor)
  delete params.cursor
  if (cursor) params.cursor = cursor
  let result = await post('/api/agent/read', { apiVersion: 1, requestId, action, params }, signal)
  if (result.status !== 202) return result
  const deadline = Date.now() + approvalTimeoutMs
  const approval = result.body.approval as { expiresAt?: number } | undefined
  while (Date.now() < deadline) {
    if (approval?.expiresAt && Date.now() > approval.expiresAt)
      return { status: 403, body: { error: '待确认请求已过期', code: 'APPROVAL_EXPIRED' } }
    await sleep(pollIntervalMs, signal)
    const state = await requestStatus(requestId, signal)
    if (state.status !== 200) return { status: state.status, body: { error: '无法查询审批状态' } }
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
      result = await post('/api/agent/read', { apiVersion: 1, requestId, action, params }, signal)
      return result
    }
  }
  return { status: 408, body: { error: '等待用户确认超时', code: 'APPROVAL_TIMEOUT' } }
}

async function propose(
  input: Record<string, unknown>,
  signal?: AbortSignal,
  action = 'mindme_propose_changes',
) {
  const response = await fetch(`${baseUrl}/api/agent/propose`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      apiVersion: 1,
      requestId: crypto.randomUUID(),
      action,
      params: input,
    }),
    signal,
  })
  const text = await response.text()
  let body: Record<string, unknown>
  try {
    body = JSON.parse(text) as Record<string, unknown>
  } catch {
    body = { error: '响应格式不合法' }
  }
  return { status: response.status, body }
}

const access: MindmeMcpAccess = {
  read: (action, input, signal) => read(action, input, signal),
  propose: (action, input, signal) =>
    action === 'mindme_propose_new_map'
      ? propose(input, signal, 'mindme_propose_new_map')
      : propose(input, signal),
}

const server = createMindmeMcpServer(access)

const transport = new StdioServerTransport()
await server.connect(transport)

const stop = () => {
  void server.close().finally(() => process.exit(0))
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
