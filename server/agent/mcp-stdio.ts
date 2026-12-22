#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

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

const mapId = { type: 'string', description: '脑图 ID（来自 mindme_list_maps）' }
const nodeId = { type: 'string', description: '节点 ID' }
const limit = { type: 'integer', minimum: 1, maximum: 200, description: '本次返回条目上限' }
const cursor = { type: 'string', description: '上一页返回的不透明游标' }
const proposalTreeNodeSchema = {
  type: 'object',
  properties: {
    text: { type: 'string', minLength: 1, maxLength: 2000, description: '节点文字' },
    children: {
      type: 'array',
      minItems: 1,
      description: '子节点；数组顺序即同级顺序',
      items: { $ref: '#/$defs/proposalTreeNode' },
    },
  },
  required: ['text'],
  additionalProperties: false,
}

const tools = [
  {
    name: 'mindme_list_maps',
    description: '列出该连接授权且已同步到服务端的脑图（仅 ID、标题、更新时间，不含节点正文）。',
    inputSchema: {
      type: 'object',
      properties: { limit, cursor },
      additionalProperties: false,
    },
  },
  {
    name: 'mindme_search_nodes',
    description: '在授权脑图中按关键词搜索节点标题，返回匹配片段与路径；不含未授权脑图。',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', minLength: 1, maxLength: 100, description: '搜索词' },
        mapId: { ...mapId, description: '可选：限定到单个授权脑图' },
        limit,
        cursor,
      },
      required: ['keyword'],
      additionalProperties: false,
    },
  },
  {
    name: 'mindme_get_subtree',
    description: '读取指定节点及其子树，受深度与节点数限制；截断时返回 truncated 与原因。',
    inputSchema: {
      type: 'object',
      properties: {
        mapId,
        nodeId,
        depth: { type: 'integer', minimum: 0, maximum: 8, description: '向下展开层数' },
        limit,
      },
      required: ['mapId', 'nodeId'],
      additionalProperties: false,
    },
  },
  {
    name: 'mindme_get_map_outline',
    description: '读取脑图标题与主要层级，用于先看概要再读取分支；不等同整图读取。',
    inputSchema: {
      type: 'object',
      properties: {
        mapId,
        depth: { type: 'integer', minimum: 1, maximum: 4, description: '大纲层数' },
        limit,
      },
      required: ['mapId'],
      additionalProperties: false,
    },
  },
  {
    name: 'mindme_propose_changes',
    description:
      '提交写入操作：新增节点/整棵树、修改文字、删除节点（整棵子树）、移动节点（改父节点/同级排序）或设置/替换/清除图标。连接在 Mindme 中被授权为“自动”的操作会直接应用并返回 applied；否则生成待确认提案（仍由 Mindme 确认）。add_tree 的 nodes 数组顺序即同级顺序；常规提案单次最多新增 500 个节点、树最多 32 层，自动模式以连接的自定义限额为准。图标可先调用 mindme_get_marker_catalog 获取 category/value 与用法。若连接设置了“指定分支”写入范围，五类操作只能落在所选分支根及其后代内（新增看父节点，移动还需目标父节点在范围内），越界返回 WRITE_SCOPE_VIOLATION；分支根被移动后连接暂停写入，需用户在 Mindme 确认新位置后才恢复（WRITE_SCOPE_PAUSED）。',
    inputSchema: {
      type: 'object',
      $defs: { proposalTreeNode: proposalTreeNodeSchema },
      properties: {
        mapId,
        summary: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: '一句话说明修改目的',
        },
        ops: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          description:
            '写入操作。add：新增一个子节点；text：修改已有节点文字；add_tree：一次新增一整棵树；delete：删除非根节点及整棵子树；move：改父节点并设置最终同级位置；marker：设置/替换/清除图标。',
          items: {
            oneOf: [
              {
                type: 'object',
                properties: {
                  type: { type: 'string', const: 'add' },
                  parentId: { type: 'string', description: '已有父节点 ID' },
                  text: { type: 'string', minLength: 1, maxLength: 2000 },
                },
                required: ['type', 'parentId', 'text'],
                additionalProperties: false,
              },
              {
                type: 'object',
                properties: {
                  type: { type: 'string', const: 'text' },
                  nodeId: { type: 'string', description: '要修改的已有节点 ID' },
                  text: { type: 'string', minLength: 1, maxLength: 2000 },
                },
                required: ['type', 'nodeId', 'text'],
                additionalProperties: false,
              },
              {
                type: 'object',
                properties: {
                  type: { type: 'string', const: 'add_tree' },
                  parentId: { type: 'string', description: '已有父节点 ID' },
                  nodes: {
                    type: 'array',
                    minItems: 1,
                    description: '有序森林；每个节点可带 children 子节点数组',
                    items: { $ref: '#/$defs/proposalTreeNode' },
                  },
                },
                required: ['type', 'parentId', 'nodes'],
                additionalProperties: false,
              },
              {
                type: 'object',
                properties: {
                  type: { type: 'string', const: 'delete' },
                  nodeId: {
                    type: 'string',
                    description: '要删除的已有非根节点 ID；会连同整棵子树删除，确认前请预览',
                  },
                },
                required: ['type', 'nodeId'],
                additionalProperties: false,
              },
              {
                type: 'object',
                properties: {
                  type: { type: 'string', const: 'move' },
                  nodeId: { type: 'string', description: '要移动的已有非根节点 ID' },
                  parentId: {
                    type: 'string',
                    description: '目标父节点 ID；同一父节点下表示同级排序',
                  },
                  index: {
                    type: 'integer',
                    minimum: 0,
                    description: '移动完成后，该节点在新父节点同级列表中的最终位置（0 起）',
                  },
                },
                required: ['type', 'nodeId', 'parentId', 'index'],
                additionalProperties: false,
              },
              {
                type: 'object',
                properties: {
                  type: { type: 'string', const: 'marker' },
                  nodeId: { type: 'string', description: '要设置图标的已有节点 ID' },
                  category: {
                    type: 'string',
                    description: '图标类别，来自 mindme_get_marker_catalog 的 category',
                  },
                  value: {
                    anyOf: [{ type: 'string' }, { type: 'null' }],
                    description: '图标值来自目录；null 表示清除该类别图标',
                  },
                },
                required: ['type', 'nodeId', 'category', 'value'],
                additionalProperties: false,
              },
            ],
          },
        },
      },
      required: ['mapId', 'summary', 'ops'],
      additionalProperties: false,
    },
  },
  {
    name: 'mindme_propose_new_map',
    description:
      '提交“创建新脑图”提案。连接需被单独授予“允许创建脑图提案”，且始终需要用户在 Mindme 确认后才会创建，不会自动创建或自动写入。title 是新脑图的中心主题，summary 可选，nodes 是挂在中心主题下的有序森林（每项 { text, children? }）。单个提案最多 500 个新增子节点、树最多 32 层；节点文字最多 2000 字。标题不能与已有脑图重名（含回收站）。确认创建后新图自动加入当前连接的授权范围，后续读写仍按连接原有权限与确认规则。',
    inputSchema: {
      type: 'object',
      $defs: { proposalTreeNode: proposalTreeNodeSchema },
      properties: {
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 20000,
          description: '新脑图的标题（中心主题）',
        },
        summary: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: '可选的一句话创建目的；省略时显示“创建新脑图”',
        },
        nodes: {
          type: 'array',
          description: '挂在标题根节点下的有序森林；可为空数组（只创建中心主题）',
          items: { $ref: '#/$defs/proposalTreeNode' },
        },
      },
      required: ['title', 'nodes'],
      additionalProperties: false,
    },
  },
  {
    name: 'mindme_get_marker_catalog',
    description:
      '读取当前版本可用的图标（markers）目录：9 类的 category、value、中文标签、用法与版本号。设置图标前先调用；不读取脑图内容，任何已认证连接都可调用。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'mindme_get_map_batch',
    description: '分批读取整张授权脑图。仅在用户明确要求读取整图时使用；每页返回游标与是否完整。',
    inputSchema: {
      type: 'object',
      properties: { mapId, limit, cursor, fields: { type: 'array', items: { type: 'string' } } },
      required: ['mapId'],
      additionalProperties: false,
    },
  },
] as const

type ToolName = (typeof tools)[number]['name']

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
  action: ToolName,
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

const server = new Server(
  { name: 'mindme-readonly', version: '0.1.0' },
  { capabilities: { tools: {} } },
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...tools] }))

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const name = request.params.name as ToolName
  const tool = tools.find((candidate) => candidate.name === name)
  if (!tool)
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: '未知工具' }) }],
    }
  const input = (request.params.arguments ?? {}) as Record<string, unknown>
  try {
    const result =
      name === 'mindme_propose_changes'
        ? await propose(input, extra.signal)
        : name === 'mindme_propose_new_map'
          ? await propose(input, extra.signal, 'mindme_propose_new_map')
          : await read(name, input, extra.signal)
    const text = JSON.stringify(result.body)
    return result.status >= 200 && result.status < 300
      ? { content: [{ type: 'text', text }] }
      : { isError: true, content: [{ type: 'text', text }] }
  } catch (error) {
    const message =
      error instanceof Error && error.name === 'AbortError' ? '请求已取消' : '读取失败'
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: message }) }] }
  }
})

const transport = new StdioServerTransport()
await server.connect(transport)

const stop = () => {
  void server.close().finally(() => process.exit(0))
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
