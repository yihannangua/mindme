import { loadState } from '../../shared/state'
import { agentMarkerCatalog } from '../../shared/marker-catalog'
import { LIMITS } from '../../src/domain/types'
import type { ServerState } from '../../src/sync/protocol'
import type { ServerDatabase } from '../database'
import type { PersonalSpace } from '../space'
import {
  PROPOSAL_LIMITS,
  ProposalError,
  affectedNodeCount,
  applyCreateMapProposal,
  applyProposal,
  conflicts,
  createMapConflicts,
  normalizeCreateMapProposal,
  normalizeCreateMapOps,
  normalizeOps,
  writeScopeAncestors,
  writeScopeFailure,
  writeScopePaused,
} from './proposals'
import type { AgentProposalRecord } from './store'
import {
  AGENT_ACTIONS,
  AGENT_LIMITS,
  AGENT_WRITE_DEFAULT_LIMITS,
  AGENT_WRITE_MODES,
  AGENT_WRITE_OPERATIONS,
  AgentLimitError,
  AgentStore,
  agentWriteDay,
  legacyWriteConfig,
  type AgentAction,
  type AgentConnection,
  type AgentPermit,
  type AgentWriteLimits,
  type AgentWriteMode,
  type AgentWriteOperation,
  type AgentWritePolicy,
  type AgentWriteScope,
  type AgentWriteScopeBranch,
  type AgentWriteScopeMode,
} from './store'
import {
  AgentQueryError,
  getMapBatch,
  getMapOutline,
  getSubtree,
  listMaps,
  searchNodes,
  visibleMaps,
  type AuthorizedScope,
  type PageInfo,
} from './queries'

export interface AgentHttpResult {
  status: number
  body: unknown
  headers?: Record<string, string>
}

const ACTIONS = new Set<string>(AGENT_ACTIONS)
const actionParams: Record<AgentAction, readonly string[]> = {
  mindme_list_maps: ['limit', 'cursor'],
  mindme_search_nodes: ['keyword', 'mapId', 'limit', 'cursor'],
  mindme_get_subtree: ['mapId', 'nodeId', 'depth', 'limit'],
  mindme_get_map_outline: ['mapId', 'depth', 'limit'],
  mindme_get_map_batch: ['mapId', 'limit', 'cursor', 'fields'],
  mindme_get_marker_catalog: [],
}
const REQUEST_KEYS = ['apiVersion', 'requestId', 'action', 'params', 'permitId', 'reason']
const CLIENT_TYPES = ['pi', 'codex', 'dsh', 'other']
const safeRequestId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(value)
const safeMapId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value)

class InvalidRequest extends Error {}

function invalid(message: string): never {
  throw new InvalidRequest(message)
}
function plainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function strictKeys(value: Record<string, unknown>, allowed: readonly string[], label: string) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) invalid(`${label} 包含未知字段`)
}
function optionalInt(value: unknown, min: number, max: number, label: string) {
  if (value === undefined || value === null) return undefined
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) invalid(`${label} 不合法`)
  return number
}
function optionalId(value: unknown, label: string) {
  if (value === undefined || value === null) return undefined
  if (!safeMapId(value)) invalid(`${label} 不合法`)
  return value
}

function parseWritePolicyInput(value: unknown, base: AgentWritePolicy): AgentWritePolicy {
  if (!plainObject(value)) invalid('写操作策略必须是对象')
  const policy = { ...base }
  for (const key of Object.keys(value)) {
    if (!(AGENT_WRITE_OPERATIONS as readonly string[]).includes(key))
      invalid('写操作策略包含未知操作')
    const mode = value[key]
    if (typeof mode !== 'string' || !(AGENT_WRITE_MODES as readonly string[]).includes(mode))
      invalid('写操作模式不合法')
    policy[key as AgentWriteOperation] = mode as AgentWriteMode
  }
  return policy
}

function parseWriteLimitsInput(value: unknown, base: AgentWriteLimits): AgentWriteLimits {
  if (!plainObject(value)) invalid('写入限额必须是对象')
  for (const key of Object.keys(value))
    if (!['singleNodes', 'dailyNodes'].includes(key)) invalid('写入限额包含未知字段')
  const readLimit = (key: 'singleNodes' | 'dailyNodes') => {
    if (!Object.hasOwn(value, key)) return base[key]
    const candidate = value[key]
    if (candidate === null) return null
    if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 1)
      invalid('写入限额必须为正整数或 null（不限）')
    return candidate
  }
  const singleNodes = readLimit('singleNodes'),
    dailyNodes = readLimit('dailyNodes')
  if (singleNodes !== null && dailyNodes !== null && singleNodes > dailyNodes)
    invalid('单次限额不能大于每日限额')
  return { singleNodes, dailyNodes }
}

const MAX_WRITE_SCOPE_BRANCHES = 100
interface WriteScopeSelection {
  mapId: string
  nodeId: string
}

function parseWriteScopeMode(value: unknown): AgentWriteScopeMode {
  if (value !== 'all' && value !== 'branch') invalid('写入范围只能是整图或指定分支')
  return value
}

function parseWriteScopeBranches(value: unknown): WriteScopeSelection[] {
  if (!Array.isArray(value) || value.length > MAX_WRITE_SCOPE_BRANCHES)
    invalid(`指定写入分支最多 ${MAX_WRITE_SCOPE_BRANCHES} 个`)
  const seen = new Set<string>()
  const branches: WriteScopeSelection[] = []
  for (const item of value) {
    if (!plainObject(item)) invalid('写入分支格式不合法')
    strictKeys(item, ['mapId', 'nodeId'], '写入分支')
    if (!safeMapId(item.mapId) || !safeMapId(item.nodeId)) invalid('写入分支标识不合法')
    const key = `${item.mapId}\u0000${item.nodeId}`
    if (seen.has(key)) invalid('不能重复选择同一个写入分支')
    seen.add(key)
    branches.push({ mapId: item.mapId, nodeId: item.nodeId })
  }
  return branches
}

function sameWriteScopeSelection(scope: AgentWriteScope, branches: WriteScopeSelection[]) {
  if (scope.mode !== 'branch' || scope.branches.length !== branches.length) return false
  const selected = new Set(branches.map((branch) => `${branch.mapId}\u0000${branch.nodeId}`))
  return scope.branches.every((branch) => selected.has(`${branch.mapId}\u0000${branch.nodeId}`))
}

/** 以当前树为准记录分支锚点的祖先链；授权分支必须位于连接读取范围内。 */
function buildWriteScope(
  state: ServerState,
  scopeMode: 'specific' | 'all',
  mapIds: string[],
  branches: WriteScopeSelection[],
): AgentWriteScope {
  if (!branches.length) invalid('指定分支写入范围至少选择一个分支')
  const resolved: AgentWriteScopeBranch[] = []
  for (const branch of branches) {
    if (scopeMode === 'specific' && !mapIds.includes(branch.mapId))
      invalid('写入分支必须位于授权脑图范围内')
    const map = state.space.maps[branch.mapId]
    if (!map || map.deletedAt !== null) invalid('写入分支的脑图不存在或已在回收站')
    if (!map.nodes[branch.nodeId]) invalid('写入分支的节点不存在')
    const ancestors = writeScopeAncestors(map, branch.nodeId)
    if (!ancestors) invalid('写入分支的节点结构不合法')
    resolved.push({ mapId: branch.mapId, nodeId: branch.nodeId, ancestors })
  }
  return { mode: 'branch', branches: resolved }
}

/**
 * 只读 Agent 的授权与读取服务。
 * 只通过独立 bearer 凭据识别连接，不使用浏览器 Cookie、Passkey 或恢复码。
 */
export class AgentService {
  private _store?: AgentStore
  private readonly rate = new Map<string, number[]>()
  constructor(
    private readonly database: ServerDatabase,
    private readonly options: {
      enabled: boolean
      space?: PersonalSpace
      pepper?: string
      now?: () => number
    } = { enabled: false },
  ) {}
  get store(): AgentStore {
    this._store ??= new AgentStore(this.database, { pepper: this.options.pepper })
    return this._store
  }
  get enabled() {
    return this.options.enabled
  }
  private now() {
    return this.options.now?.() ?? Date.now()
  }
  purge() {
    if (this.enabled) this._store?.purge(this.now())
  }
  /** 每次请求都重新检查连接状态、有效期与空间身份；撤销后旧凭据立即失效。 */
  authenticate(
    header: string | null,
  ): { connection: AgentConnection } | { error: AgentHttpResult } {
    if (!this.enabled)
      return { error: { status: 404, body: { error: '接口不存在', code: 'AGENT_DISABLED' } } }
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : null
    if (!token) return { error: { status: 401, body: { error: '凭据无效', code: 'UNAUTHORIZED' } } }
    const connection = this.store.connectionByToken(token)
    if (!connection)
      return { error: { status: 401, body: { error: '凭据无效', code: 'UNAUTHORIZED' } } }
    const now = this.now(),
      subject = this.database.readMeta('subject')
    if (connection.subject !== subject || connection.revokedAt !== null)
      return { error: { status: 401, body: { error: '凭据无效', code: 'UNAUTHORIZED' } } }
    if (connection.expiresAt !== null && connection.expiresAt <= now)
      return { error: { status: 401, body: { error: '凭据已过期', code: 'EXPIRED' } } }
    if (!connection.permissions.includes('read'))
      return { error: { status: 403, body: { error: '权限不足', code: 'FORBIDDEN' } } }
    return { connection }
  }
  private rateLimited(connectionId: string, now: number) {
    const windowStart = now - 60_000
    const hits = (this.rate.get(connectionId) ?? []).filter((at) => at > windowStart)
    if (hits.length >= AGENT_LIMITS.requestsPerMinute) {
      this.rate.set(connectionId, hits)
      return true
    }
    hits.push(now)
    this.rate.set(connectionId, hits)
    return false
  }
  private connectionScope(connection: AgentConnection, state: ServerState): AuthorizedScope {
    return {
      mode: connection.scopeMode === 'all' ? 'all' : 'maps',
      mapIds: connection.mapIds,
    }
  }
  private permitScope(
    connection: AgentConnection,
    permit: AgentPermit | null,
    state: ServerState,
  ): AuthorizedScope {
    const base = this.connectionScope(connection, state)
    if (!permit || permit.scopeMode === 'all') return base
    const allowed = new Set(
      permit.mapIds.filter((mapId) => base.mode === 'all' || base.mapIds.includes(mapId)),
    )
    return { mode: 'maps', mapIds: [...allowed] }
  }
  private pickPermit(
    connection: AgentConnection,
    request: { requestId: string; action: AgentAction; paramsHash: string; mapId?: string },
    state: ServerState,
    now: number,
  ) {
    const permits = this.store.validPermits(connection.id, now)
    const candidates = permits.filter((permit) => {
      if (!permit.actions.includes(request.action)) return false
      if (permit.kind === 'once')
        return permit.requestId === request.requestId && permit.paramsHash === request.paramsHash
      if (permit.scopeMode === 'maps') {
        const scoped = this.permitScope(connection, permit, state)
        if (!request.mapId) return false
        return scoped.mapIds.includes(request.mapId)
      }
      return true
    })
    // 单次许可优先于任务许可，避免用户明确批准的单次请求被旧任务许可掩盖。
    return (
      candidates.sort((a, b) =>
        a.kind === b.kind ? b.createdAt - a.createdAt : a.kind === 'once' ? -1 : 1,
      )[0] ?? null
    )
  }
  private runQuery(
    state: ServerState,
    scope: AuthorizedScope,
    action: AgentAction,
    params: Record<string, unknown>,
    position: unknown,
  ): { data: unknown; page: PageInfo } {
    switch (action) {
      case 'mindme_list_maps':
        return listMaps(state, scope, {
          limit: optionalInt(params.limit, 1, 100, 'limit'),
          position,
        })
      case 'mindme_search_nodes':
        return searchNodes(state, scope, {
          keyword: params.keyword,
          mapId: params.mapId,
          limit: optionalInt(params.limit, 1, 50, 'limit'),
          offset: Number(position ?? 0),
        })
      case 'mindme_get_subtree':
        return getSubtree(state, scope, {
          mapId: params.mapId,
          nodeId: params.nodeId,
          depth: optionalInt(params.depth, 0, 8, 'depth'),
          limit: optionalInt(params.limit, 1, 500, 'limit'),
        })
      case 'mindme_get_map_outline':
        return getMapOutline(state, scope, {
          mapId: params.mapId,
          depth: optionalInt(params.depth, 1, 4, 'depth'),
          limit: optionalInt(params.limit, 1, 500, 'limit'),
        })
      case 'mindme_get_map_batch':
        return getMapBatch(state, scope, {
          mapId: params.mapId,
          limit: optionalInt(params.limit, 1, 200, 'limit'),
          offset: Number(position ?? 0),
          fields: params.fields,
        })
      case 'mindme_get_marker_catalog':
        throw new AgentQueryError('invalid', '图标目录不是脑图查询操作')
    }
  }
  /** Agent 读取入口：严格校验字段，无有效许可时只创建待确认句柄，不返回任何脑图内容。 */
  read(connection: AgentConnection, body: unknown): AgentHttpResult {
    const now = this.now()
    if (this.rateLimited(connection.id, now))
      return {
        status: 429,
        body: { error: '请求过于频繁', code: 'RATE_LIMITED' },
        headers: { 'retry-after': '60' },
      }
    let requestId = ''
    try {
      if (!plainObject(body)) invalid('请求体必须是对象')
      strictKeys(body, REQUEST_KEYS, '请求')
      if (body.apiVersion !== 1) invalid('apiVersion 必须是 1')
      if (!safeRequestId(body.requestId)) invalid('requestId 不合法')
      requestId = body.requestId
      if (typeof body.action !== 'string' || !ACTIONS.has(body.action)) invalid('action 不被允许')
      const action = body.action as AgentAction
      if (!plainObject(body.params)) invalid('params 必须是对象')
      const params = body.params
      strictKeys(params, actionParams[action], 'params')
      if (typeof body.reason === 'string' && body.reason.length > 200) invalid('reason 过长')
      if (body.permitId !== undefined && !safeRequestId(body.permitId)) invalid('permitId 不合法')
      if (params.cursor !== undefined && typeof params.cursor !== 'string') invalid('cursor 不合法')
      if (action === 'mindme_search_nodes' && typeof params.keyword !== 'string')
        invalid('缺少搜索词')
      if (action === 'mindme_search_nodes' && (params.keyword as string).length > 100)
        invalid('搜索词过长')
      if (
        ['mindme_get_subtree', 'mindme_get_map_outline', 'mindme_get_map_batch'].includes(action) &&
        !safeMapId(params.mapId)
      )
        invalid('缺少 mapId')
      if (action === 'mindme_get_subtree' && !safeMapId(params.nodeId)) invalid('缺少 nodeId')
      if (params.mapId !== undefined && !safeMapId(params.mapId)) invalid('mapId 不合法')
      if (params.nodeId !== undefined && !safeMapId(params.nodeId)) invalid('nodeId 不合法')
      if (
        params.fields !== undefined &&
        (!Array.isArray(params.fields) ||
          params.fields.length > 8 ||
          params.fields.some((field) => typeof field !== 'string'))
      )
        invalid('fields 不合法')
      if (action === 'mindme_get_marker_catalog') {
        // 静态目录不包含脑图数据，也不受读取确认方式限制。
        this.store.touched(connection.id, now)
        this.store.recordAccess({
          subject: connection.subject,
          connectionId: connection.id,
          action,
          target: '',
          result: 'ok',
          at: now,
        })
        return {
          status: 200,
          body: {
            apiVersion: 1,
            requestId,
            action,
            source: 'server-catalog',
            data: agentMarkerCatalog(),
            generatedAt: now,
          },
        }
      }
      const { cursor, ...queryParams } = params
      const paramsHash = this.store.paramsDigest({ action, params: queryParams })
      const state = loadState(this.database.sql)
      const mapId = typeof queryParams.mapId === 'string' ? queryParams.mapId : undefined
      const baseScope = this.connectionScope(connection, state)
      if (mapId && baseScope.mode === 'maps' && !baseScope.mapIds.includes(mapId)) {
        this.store.recordAccess({
          subject: connection.subject,
          connectionId: connection.id,
          action,
          target: mapId,
          result: 'denied',
          at: now,
        })
        return { status: 404, body: { error: '目标不存在或不可见', code: 'NOT_FOUND' } }
      }
      let permit: AgentPermit | null = null
      if (connection.confirmMode === 'confirm') {
        permit = this.pickPermit(connection, { requestId, action, paramsHash, mapId }, state, now)
        if (!permit) {
          // 已消费的单次许可不能凭同一 requestId 重复领取结果。
          const existing = this.store.requestById(connection.id, requestId)
          if (existing && existing.status === 'granted') {
            this.store.recordAccess({
              subject: connection.subject,
              connectionId: connection.id,
              action,
              target: mapId ?? '',
              result: 'denied',
              at: now,
            })
            return {
              status: 409,
              body: { error: '该请求的许可已使用，请使用新的 requestId', code: 'PERMIT_CONSUMED' },
            }
          }
          const request = this.store.createRequest({
            connectionId: connection.id,
            requestId,
            action,
            params: queryParams,
            paramsHash,
            now,
          })
          this.store.recordAccess({
            subject: connection.subject,
            connectionId: connection.id,
            action,
            target: mapId ?? '',
            result: 'pending',
            at: now,
          })
          return {
            status: 202,
            body: {
              apiVersion: 1,
              requestId,
              status: request.status,
              approval: {
                id: request.id,
                expiresAt: request.expiresAt,
                connectionName: connection.name,
              },
              message: '等待用户在 Mindme 确认本次读取，确认前不会返回脑图内容',
              retryAfterSeconds: 3,
            },
            headers: { 'retry-after': '3' },
          }
        }
      }
      const result = this.database.transaction(() => {
        const fresh = this.store.getConnection(connection.id)
        const current = this.now()
        if (
          !fresh ||
          fresh.revokedAt !== null ||
          (fresh.expiresAt !== null && fresh.expiresAt <= current) ||
          fresh.subject !== connection.subject ||
          fresh.authGen !== connection.authGen
        )
          return { denied: true as const }
        if (
          permit &&
          permit.kind === 'once' &&
          !this.store.consumePermitChecked(permit.id, current)
        )
          return { consumed: true as const }
        const snapshot = loadState(this.database.sql)
        const scope = this.permitScope(fresh, permit, snapshot)
        const queryHash = this.store.paramsDigest({
          action,
          params: queryParams,
          scope: scope.mode === 'all' ? ['*'] : [...scope.mapIds].sort(),
        })
        let position: unknown = null
        if (typeof cursor === 'string') {
          const payload = this.store.verifyCursor(cursor)
          if (
            !payload ||
            payload.conn !== fresh.id ||
            payload.gen !== fresh.authGen ||
            payload.query !== queryHash ||
            payload.seq !== snapshot.seq ||
            payload.exp <= current
          )
            return { stale: true as const }
          position = payload.pos
        }
        const outcome = this.runQuery(snapshot, scope, action, queryParams, position)
        if (outcome.page.nextCursor && !outcome.page.truncated) {
          const nextCursor = this.store.signCursor({
            conn: fresh.id,
            gen: fresh.authGen,
            query: queryHash,
            seq: snapshot.seq,
            pos: outcome.page.nextPosition,
            exp: current + 5 * 60 * 1000,
          })
          return {
            ...outcome,
            nextCursor,
            version: this.store.versionToken(fresh.id, snapshot.seq),
            target: mapId ?? '',
          }
        }
        return {
          ...outcome,
          nextCursor: null,
          version: this.store.versionToken(fresh.id, snapshot.seq),
          target: mapId ?? '',
        }
      })
      if ('denied' in result) {
        this.store.recordAccess({
          subject: connection.subject,
          connectionId: connection.id,
          action,
          target: mapId ?? '',
          result: 'denied',
          at: now,
        })
        return { status: 401, body: { error: '凭据已失效', code: 'UNAUTHORIZED' } }
      }
      if ('consumed' in result) {
        this.store.recordAccess({
          subject: connection.subject,
          connectionId: connection.id,
          action,
          target: mapId ?? '',
          result: 'denied',
          at: now,
        })
        return {
          status: 409,
          body: { error: '该请求的许可已使用，请使用新的 requestId', code: 'PERMIT_CONSUMED' },
        }
      }
      if ('stale' in result) {
        this.store.recordAccess({
          subject: connection.subject,
          connectionId: connection.id,
          action,
          target: mapId ?? '',
          result: 'denied',
          at: now,
        })
        return {
          status: 409,
          body: { error: '读取版本或游标已失效，请重新读取', code: 'CURSOR_STALE' },
        }
      }
      this.store.touched(connection.id, now)
      this.store.recordAccess({
        subject: connection.subject,
        connectionId: connection.id,
        action,
        target: result.target,
        result: 'ok',
        at: now,
      })
      return {
        status: 200,
        body: {
          apiVersion: 1,
          requestId,
          action,
          source: 'server-synced',
          data: result.data,
          version: result.version,
          generatedAt: now,
          page: {
            nextCursor: result.nextCursor,
            complete: result.page.complete,
            truncated: result.page.truncated,
            ...(result.page.truncation ? { truncation: result.page.truncation } : {}),
          },
        },
      }
    } catch (error) {
      if (error instanceof InvalidRequest)
        return { status: 400, body: { error: error.message, code: 'INVALID_REQUEST' } }
      if (error instanceof AgentQueryError)
        return {
          status: error.code === 'not_found' ? 404 : error.code === 'too_large' ? 413 : 409,
          body: {
            error: error.code === 'not_found' ? '目标不存在或不可见' : error.message,
            code: error.code === 'not_found' ? 'NOT_FOUND' : 'INVALID_REQUEST',
          },
        }
      if (error instanceof AgentLimitError)
        return {
          status: 429,
          body: { error: error.message, code: 'TOO_MANY_REQUESTS' },
          headers: { 'retry-after': '60' },
        }
      this.store.recordAccess({
        subject: connection.subject,
        connectionId: connection.id,
        action: 'unknown',
        target: '',
        result: 'error',
        at: now,
      })
      return { status: 400, body: { error: '请求处理失败', code: 'INVALID_REQUEST' } }
    } finally {
      void requestId
    }
  }
  /** 轮询只返回状态，不返回内容；也不能代替用户做决定。 */
  requestStatus(connection: AgentConnection, requestId: string): AgentHttpResult {
    if (!safeRequestId(requestId))
      return { status: 400, body: { error: '请求标识不合法', code: 'INVALID_REQUEST' } }
    this.store.expireRequests(this.now())
    const request = this.store.requestById(connection.id, requestId)
    if (!request) return { status: 404, body: { error: '请求不存在', code: 'NOT_FOUND' } }
    return {
      status: 200,
      body: {
        apiVersion: 1,
        requestId: request.requestId,
        status: request.status,
        expiresAt: request.expiresAt,
        decidedAt: request.decidedAt,
        retryAfterSeconds: request.status === 'pending' ? 3 : 0,
      },
    }
  }
  createConnection(subject: string, body: unknown): AgentHttpResult {
    try {
      if (!plainObject(body)) invalid('请求体必须是对象')
      strictKeys(
        body,
        [
          'name',
          'clientType',
          'scopeMode',
          'mapIds',
          'confirmMode',
          'expiresInDays',
          'acknowledgeExternal',
          'allowWrite',
          'writePolicy',
          'writeLimits',
          'allowCreateMap',
          'writeScopeMode',
          'writeScopeBranches',
        ],
        '请求',
      )
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name || name.length > 60) invalid('连接名称必须为 1–60 个字符')
      if (typeof body.clientType !== 'string' || !CLIENT_TYPES.includes(body.clientType))
        invalid('客户端类型不合法')
      if (body.scopeMode !== 'specific' && body.scopeMode !== 'all')
        invalid('必须主动选择指定脑图或全部脑图')
      if (body.confirmMode !== 'direct' && body.confirmMode !== 'confirm')
        invalid('读取确认方式不合法')
      if (body.acknowledgeExternal !== true)
        invalid('必须确认脑图内容可能发送到外部 Agent 或模型服务')
      let expiresInDays: number | null = null
      if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
        const days = optionalInt(body.expiresInDays, 1, 365, 'expiresInDays')
        if (days === undefined) invalid('有效期不合法')
        expiresInDays = days
      }
      const state = loadState(this.database.sql)
      let mapIds: string[] = []
      if (body.scopeMode === 'specific') {
        if (!Array.isArray(body.mapIds) || body.mapIds.length < 1 || body.mapIds.length > 50)
          invalid('指定范围必须选择 1–50 个脑图')
        if (!body.mapIds.every((mapId) => safeMapId(mapId))) invalid('脑图标识不合法')
        mapIds = [...new Set(body.mapIds as string[])]
        const existing = new Set(
          visibleMaps(state, { mode: 'all', mapIds: [] }).map((map) => map.id),
        )
        if (mapIds.some((mapId) => !existing.has(mapId))) invalid('选择的脑图不存在或已在回收站')
      } else if (body.mapIds !== undefined && (!Array.isArray(body.mapIds) || body.mapIds.length))
        invalid('全部脑图范围不能预选具体脑图')
      const now = this.now()
      if (body.allowCreateMap !== undefined && typeof body.allowCreateMap !== 'boolean')
        invalid('allowCreateMap 不合法')
      if (body.allowWrite !== undefined && typeof body.allowWrite !== 'boolean')
        invalid('allowWrite 不合法')
      let writePolicy: AgentWritePolicy = legacyWriteConfig(
        body.allowWrite === true ? ['write'] : [],
      ).policy
      if (body.writePolicy !== undefined)
        writePolicy = parseWritePolicyInput(body.writePolicy, writePolicy)
      let writeLimits: AgentWriteLimits = { ...AGENT_WRITE_DEFAULT_LIMITS }
      if (body.writeLimits !== undefined)
        writeLimits = parseWriteLimitsInput(body.writeLimits, writeLimits)
      const writeScopeMode =
        body.writeScopeMode === undefined ? 'all' : parseWriteScopeMode(body.writeScopeMode)
      const writeScopeBranches =
        body.writeScopeBranches === undefined
          ? []
          : parseWriteScopeBranches(body.writeScopeBranches)
      let writeScope: AgentWriteScope = { mode: 'all', branches: [] }
      if (writeScopeMode === 'branch')
        writeScope = buildWriteScope(
          state,
          body.scopeMode === 'all' ? 'all' : 'specific',
          mapIds,
          writeScopeBranches,
        )
      else if (writeScopeBranches.length) invalid('整图写入范围不能同时选择分支')
      const created = this.store.createConnection({
        subject,
        name,
        clientType: body.clientType,
        scopeMode: body.scopeMode,
        mapIds,
        confirmMode: body.confirmMode,
        allowCreateMap: body.allowCreateMap === true,
        expiresAt: expiresInDays === null ? null : now + expiresInDays * 86400000,
        now,
      })
      const token = created.token
      this.store.setWriteSettings(
        created.connection.id,
        { policy: writePolicy, limits: writeLimits },
        writeScope,
      )
      const connection = this.store.getConnection(created.connection.id) ?? created.connection
      return {
        status: 201,
        body: {
          connection: this.publicConnection(connection),
          credential: token,
          notice: '凭据只显示一次，请保存到客户端的安全存储；Mindme 不保存原文。',
        },
      }
    } catch (error) {
      if (error instanceof InvalidRequest)
        return { status: 400, body: { error: error.message, code: 'INVALID_REQUEST' } }
      return { status: 400, body: { error: '创建连接失败', code: 'INVALID_REQUEST' } }
    }
  }
  /**
   * 外部 Agent 提交写入。按连接对每类操作的策略决定：
   * 全部为 auto → 直接应用；含 confirm → 生成待确认提案；任一 off → 拒绝。
   */
  propose(connection: AgentConnection, body: unknown): AgentHttpResult {
    try {
      if (!plainObject(body)) invalid('请求体必须是对象')
      strictKeys(body, ['apiVersion', 'requestId', 'action', 'params'], '请求')
      if (body.apiVersion !== 1) invalid('apiVersion 必须是 1')
      if (!safeRequestId(body.requestId)) invalid('requestId 不合法')
      if (body.action === 'mindme_propose_new_map')
        return this.proposeNewMap(connection, body.requestId, body.params)
      if (body.action !== 'mindme_propose_changes') invalid('action 不被允许')
      if (!plainObject(body.params)) invalid('params 必须是对象')
      const params = body.params
      strictKeys(params, ['mapId', 'summary', 'ops'], 'params')
      if (!safeMapId(params.mapId)) invalid('mapId 不合法')
      if (typeof params.summary !== 'string') invalid('summary 必须是文字')
      const summary = params.summary.trim()
      if (!summary || summary.length > PROPOSAL_LIMITS.summary)
        invalid(`summary 必须为 1–${PROPOSAL_LIMITS.summary} 字`)
      const now = this.now()
      const state = loadState(this.database.sql)
      const baseScope = this.connectionScope(connection, state)
      if (baseScope.mode === 'maps' && !baseScope.mapIds.includes(params.mapId as string))
        return { status: 404, body: { error: '目标不存在或不可见', code: 'NOT_FOUND' } }
      // 先做自动写入的幂等检查：删除/移动成功后的重试可能已无法按当前状态规范化。
      const requestHash = this.store.paramsDigest(body)
      const previous = this.store.autoWriteByRequest(connection.id, body.requestId)
      if (previous) {
        if (previous.requestHash !== requestHash)
          return {
            status: 409,
            body: { error: 'requestId 已用于不同的写入请求', code: 'REQUEST_ID_REUSED' },
          }
        return { status: 200, body: JSON.parse(previous.resultJson) as unknown }
      }
      if (writeScopePaused(state, connection.writeScope))
        return {
          status: 403,
          body: {
            error: '授权分支的位置已变化，写入已暂停；请在 Mindme 的 Agent 连接设置中确认后恢复',
            code: 'WRITE_SCOPE_PAUSED',
          },
        }

      // 自动模式的自定义单次限额允许超过常规的 500 节点；仍受单图节点总数约束。
      const configuredSingle = connection.writeLimits.singleNodes
      const { map, ops } = normalizeOps(state, params.mapId as string, params.ops, {
        maxNewNodes:
          configuredSingle === null
            ? LIMITS.nodes
            : Math.max(PROPOSAL_LIMITS.newNodes, configuredSingle),
      })
      const scopeFailure = writeScopeFailure(state, connection.writeScope, map.id, ops)
      if (scopeFailure)
        return {
          status: 403,
          body: { error: scopeFailure.message, code: scopeFailure.code },
        }
      const kinds = [...new Set(ops.map((op) => op.type))] as AgentWriteOperation[]
      const affectedNodes = affectedNodeCount(ops)
      if (kinds.some((kind) => connection.writePolicy[kind] === 'off'))
        return {
          status: 403,
          body: { error: '该连接未获授权执行这类写入操作', code: 'FORBIDDEN' },
        }
      const allAuto = kinds.every((kind) => connection.writePolicy[kind] === 'auto')

      if (!allAuto) {
        const added = ops.filter((op) => op.type === 'add').length
        if (added > PROPOSAL_LIMITS.newNodes)
          return {
            status: 413,
            body: {
              error: `单份提案最多新增 ${PROPOSAL_LIMITS.newNodes} 个节点`,
              code: 'INVALID_PROPOSAL',
            },
          }
        if (this.store.pendingProposalCount(connection.id) >= PROPOSAL_LIMITS.pendingPerConnection)
          return {
            status: 429,
            body: { error: '待确认提案过多，请先在 Mindme 处理', code: 'TOO_MANY_REQUESTS' },
          }
        const proposal = this.store.createProposal({
          connectionId: connection.id,
          requestId: body.requestId,
          mapId: map.id,
          mapTitle: map.title,
          summary,
          ops,
          now,
          ttlMs: PROPOSAL_LIMITS.ttlMs,
        })
        this.store.recordAccess({
          subject: connection.subject,
          connectionId: connection.id,
          action: 'mindme_propose_changes',
          target: map.id,
          result: 'ok',
          affectedNodes,
          at: now,
        })
        return {
          status: 201,
          body: {
            apiVersion: 1,
            proposalId: proposal.id,
            status: proposal.status,
            expiresAt: proposal.expiresAt,
          },
        }
      }

      if (configuredSingle !== null && affectedNodes > configuredSingle)
        return {
          status: 429,
          body: {
            error: `超过单次自动写入限额（${configuredSingle} 节点）`,
            code: 'WRITE_LIMIT',
          },
        }
      const day = agentWriteDay(now)
      const used = this.store.dailyAutoWriteNodes(connection.id, day)
      const dailyLimit = connection.writeLimits.dailyNodes
      if (dailyLimit !== null && used + affectedNodes > dailyLimit)
        return {
          status: 429,
          body: {
            error: `超过每日自动写入限额（${dailyLimit} 节点）`,
            code: 'WRITE_LIMIT',
          },
        }
      const conflict = conflicts(state, { mapId: map.id, ops })
      if (conflict) return { status: 409, body: { error: conflict, code: 'PROPOSAL_CONFLICT' } }
      if (!this.options.space)
        return { status: 409, body: { error: '服务端未启用写入', code: 'PROPOSAL_UNAVAILABLE' } }
      const space = this.options.space
      const addedNodeIds = ops.flatMap((op) => (op.type === 'add' && op.nodeId ? [op.nodeId] : []))
      const kindCounts: Record<string, number> = {}
      for (const op of ops) kindCounts[op.type] = (kindCounts[op.type] ?? 0) + 1
      let appliedBody: Record<string, unknown> | undefined

      this.database.transaction(() => {
        const applied = applyProposal({
          space,
          seq: state.seq,
          proposal: { mapId: map.id },
          ops,
          now,
          inTransaction: true,
          afterPersist: (seq) => {
            appliedBody = {
              apiVersion: 1,
              requestId: body.requestId,
              action: 'mindme_propose_changes',
              status: 'applied',
              applied: true,
              revision: seq,
              affectedNodes,
              addedNodeIds,
              kinds: kindCounts,
            }
            this.store.recordAutoWrite({
              connectionId: connection.id,
              requestId: body.requestId as string,
              requestHash,
              mapId: map.id,
              day,
              affectedNodes,
              kinds: JSON.stringify(kindCounts),
              resultJson: JSON.stringify(appliedBody),
              createdAt: now,
            })
            this.store.recordAccess({
              subject: connection.subject,
              connectionId: connection.id,
              action: 'mindme_auto_write',
              target: map.id,
              result: 'ok',
              affectedNodes,
              at: now,
            })
          },
        })
        if (!applied.ok) throw new ProposalError('conflict', applied.reason)
      })
      if (!appliedBody)
        return { status: 409, body: { error: '自动写入未产生结果', code: 'PROPOSAL_CONFLICT' } }
      this.refreshWriteScopeAfterApply(connection)
      return { status: 200, body: appliedBody }
    } catch (error) {
      if (error instanceof InvalidRequest)
        return { status: 400, body: { error: error.message, code: 'INVALID_REQUEST' } }
      if (error instanceof ProposalError)
        return {
          status:
            error.code === 'conflict'
              ? 409
              : error.code === 'not_found'
                ? 404
                : error.code === 'too_large'
                  ? 413
                  : 400,
          body: {
            error: error.code === 'not_found' ? '目标不存在或不可见' : error.message,
            code:
              error.code === 'conflict'
                ? 'PROPOSAL_CONFLICT'
                : error.code === 'not_found'
                  ? 'NOT_FOUND'
                  : 'INVALID_PROPOSAL',
          },
        }
      return { status: 400, body: { error: '提案创建失败', code: 'INVALID_PROPOSAL' } }
    }
  }
  /**
   * 外部 Agent 提交“创建新脑图”提案。需要连接独立授予 allowCreateMap，
   * 不依赖五类写操作权限；始终生成待确认提案，不进入自动写入。
   */
  private proposeNewMap(
    connection: AgentConnection,
    requestId: string,
    params: unknown,
  ): AgentHttpResult {
    try {
      if (!connection.allowCreateMap)
        return {
          status: 403,
          body: { error: '该连接未获授权提交创建脑图提案', code: 'FORBIDDEN' },
        }
      const now = this.now()
      const state = loadState(this.database.sql)
      const draft = normalizeCreateMapProposal(state, params, now)
      if (this.store.pendingProposalCount(connection.id) >= PROPOSAL_LIMITS.pendingPerConnection)
        return {
          status: 429,
          body: { error: '待确认提案过多，请先在 Mindme 处理', code: 'TOO_MANY_REQUESTS' },
        }
      const proposal = this.store.createProposal({
        connectionId: connection.id,
        requestId,
        mapId: draft.mapId,
        mapTitle: draft.title,
        summary: draft.summary,
        ops: draft.ops,
        kind: 'create_map',
        rootId: draft.rootId,
        now,
        ttlMs: PROPOSAL_LIMITS.ttlMs,
      })
      this.store.recordAccess({
        subject: connection.subject,
        connectionId: connection.id,
        action: 'mindme_propose_new_map',
        target: draft.mapId,
        result: 'ok',
        affectedNodes: draft.ops.length + 1,
        at: now,
      })
      return {
        status: 201,
        body: {
          apiVersion: 1,
          proposalId: proposal.id,
          status: proposal.status,
          expiresAt: proposal.expiresAt,
          kind: 'create_map',
        },
      }
    } catch (error) {
      if (error instanceof InvalidRequest)
        return { status: 400, body: { error: error.message, code: 'INVALID_REQUEST' } }
      if (error instanceof ProposalError)
        return {
          status:
            error.code === 'conflict'
              ? 409
              : error.code === 'not_found'
                ? 404
                : error.code === 'too_large'
                  ? 413
                  : 400,
          body: {
            error: error.message,
            code:
              error.code === 'conflict'
                ? 'PROPOSAL_CONFLICT'
                : error.code === 'not_found'
                  ? 'NOT_FOUND'
                  : 'INVALID_PROPOSAL',
          },
        }
      return { status: 400, body: { error: '创建脑图提案失败', code: 'INVALID_PROPOSAL' } }
    }
  }
  /** 本连接自己的合法移动可能改变分支根位置：成功后接受新位置，不能把它误判成待确认的移动。 */
  private refreshWriteScopeAfterApply(connection: AgentConnection) {
    if (connection.writeScope.mode !== 'branch') return
    const state = loadState(this.database.sql)
    const branches = connection.writeScope.branches.map((branch) => {
      const map = state.space.maps[branch.mapId]
      if (!map || map.deletedAt !== null) return branch
      const ancestors = writeScopeAncestors(map, branch.nodeId)
      return ancestors ? { ...branch, ancestors } : branch
    })
    this.store.refreshWriteScopeAnchors(connection.id, branches)
  }
  private publicProposal(
    proposal: AgentProposalRecord & {
      connectionName?: string
      clientType?: string
    },
  ) {
    return {
      id: proposal.id,
      mapId: proposal.mapId,
      mapTitle: proposal.mapTitle,
      kind: proposal.kind,
      rootId: proposal.rootId,
      summary: proposal.summary,
      status: proposal.status,
      createdAt: proposal.createdAt,
      expiresAt: proposal.expiresAt,
      decidedAt: proposal.decidedAt,
      conflictReason: proposal.conflictReason,
      connectionName: proposal.connectionName,
      clientType: proposal.clientType,
      items: proposal.ops.map((op) => {
        if (op.type === 'text')
          return {
            kind: 'text' as const,
            nodeId: op.nodeId,
            path: op.path,
            before: op.before,
            after: op.text,
          }
        if (op.type === 'add')
          return {
            kind: 'add' as const,
            nodeId: op.nodeId,
            parentId: op.parentId,
            path: op.path,
            after: op.text,
          }
        if (op.type === 'delete')
          return {
            kind: 'delete' as const,
            nodeId: op.nodeId,
            path: op.path,
            text: op.text,
            subtreeCount: op.subtreeCount,
            subtreeSample: op.subtreeSample,
          }
        if (op.type === 'move')
          return {
            kind: 'move' as const,
            nodeId: op.nodeId,
            path: op.path,
            text: op.text,
            parentId: op.parentId,
            index: op.index,
            fromParentId: op.fromParentId,
            targetPath: op.targetPath,
            subtreeCount: op.subtreeCount,
          }
        return {
          kind: 'marker' as const,
          nodeId: op.nodeId,
          path: op.path,
          text: op.text,
          category: op.category,
          value: op.value,
          before: op.before,
        }
      }),
    }
  }
  listProposals(subject: string): AgentHttpResult {
    const now = this.now()
    return {
      status: 200,
      body: {
        proposals: this.store
          .listProposals(subject, now)
          .map((proposal) => this.publicProposal(proposal)),
        conflicts: this.store.listRecentConflicts(subject, now).map((proposal) => ({
          id: proposal.id,
          mapId: proposal.mapId,
          mapTitle: proposal.mapTitle,
          kind: proposal.kind,
          summary: proposal.summary,
          status: proposal.status,
          conflictReason: proposal.conflictReason,
          decidedAt: proposal.decidedAt,
          connectionName: proposal.connectionName,
          clientType: proposal.clientType,
        })),
      },
    }
  }
  proposalDetail(subject: string, id: string): AgentHttpResult {
    const proposal = this.store.proposalForSubject(id, subject)
    if (!proposal) return { status: 404, body: { error: '提案不存在', code: 'NOT_FOUND' } }
    return { status: 200, body: { proposal: this.publicProposal(proposal) } }
  }
  /** 用户确认或拒绝提案；应用前重检目标与上下文，整份应用或全部停止。 */
  decideProposal(subject: string, id: string, body: unknown): AgentHttpResult {
    try {
      if (!plainObject(body)) invalid('请求体必须是对象')
      strictKeys(body, ['decision', 'ops'], '请求')
      if (body.decision !== 'apply' && body.decision !== 'deny') invalid('审批决定不合法')
      if (body.ops !== undefined && !Array.isArray(body.ops)) invalid('ops 不合法')
      const now = this.now()
      const existing = this.store.proposalForSubject(id, subject)
      if (!existing) return { status: 404, body: { error: '提案不存在', code: 'NOT_FOUND' } }
      if (existing.status !== 'pending' || existing.expiresAt <= now)
        return { status: 409, body: { error: '提案已处理或已过期', code: 'PROPOSAL_UNAVAILABLE' } }
      const state = loadState(this.database.sql)
      const isCreate = existing.kind === 'create_map'
      if (isCreate && body.decision === 'apply') {
        const earlyConflict = createMapConflicts(state, existing)
        if (earlyConflict) {
          if (!this.store.claimProposal(id, now))
            return {
              status: 409,
              body: { error: '提案已处理或已过期', code: 'PROPOSAL_UNAVAILABLE' },
            }
          this.store.finishProposal(id, 'conflict', null, now, earlyConflict)
          return {
            status: 409,
            body: { error: earlyConflict, code: 'PROPOSAL_CONFLICT' },
          }
        }
      }
      // 未编辑时直接使用提案创建时的快照（含 before/parentText），
      // 只有用户改写内容时才重新校验并生成新快照。
      let ops = existing.ops
      if (body.decision === 'apply' && body.ops !== undefined) {
        if (isCreate) {
          ops = normalizeCreateMapOps(state, existing, body.ops)
        } else {
          // 审批页回传的是展开后的逐节点操作，数量按新增节点预算单独放宽。
          const edited = normalizeOps(state, existing.mapId, body.ops, {
            maxOps: PROPOSAL_LIMITS.newNodes + PROPOSAL_LIMITS.ops,
          }).ops
          ops = edited.map((op) => {
            if (op.type === 'text') {
              const stored = existing.ops.find(
                (candidate) => candidate.type === 'text' && candidate.nodeId === op.nodeId,
              )
              return stored && stored.type === 'text' ? { ...op, before: stored.before } : op
            }
            if (op.type === 'add') {
              const stored =
                existing.ops.find(
                  (candidate) =>
                    candidate.type === 'add' &&
                    candidate.nodeId !== undefined &&
                    candidate.nodeId === op.nodeId,
                ) ??
                existing.ops.find(
                  (candidate) => candidate.type === 'add' && candidate.parentId === op.parentId,
                )
              return stored && stored.type === 'add' ? { ...op, parentText: stored.parentText } : op
            }
            if (op.type === 'delete' || op.type === 'move') {
              // 删除与移动由用户只选择是否包含，内容仍用服务端创建时的快照做冲突判断。
              return (
                existing.ops.find(
                  (candidate) => candidate.type === op.type && candidate.nodeId === op.nodeId,
                ) ?? op
              )
            }
            return (
              existing.ops.find(
                (candidate) =>
                  candidate.type === 'marker' &&
                  candidate.nodeId === op.nodeId &&
                  candidate.category === op.category,
              ) ?? op
            )
          })
        }
      }
      let connection: AgentConnection | null = null
      if (body.decision === 'apply') {
        connection = this.store.getConnection(existing.connectionId)
        if (
          !connection ||
          connection.revokedAt !== null ||
          (connection.expiresAt !== null && connection.expiresAt <= now)
        )
          return {
            status: 409,
            body: { error: '连接已失效，提案不能应用', code: 'CONNECTION_UNAVAILABLE' },
          }
        const activeConnection = connection
        if (isCreate) {
          if (!activeConnection.allowCreateMap)
            return {
              status: 403,
              body: { error: '该连接未获授权创建脑图提案', code: 'FORBIDDEN' },
            }
        } else {
          if (ops.some((op) => activeConnection.writePolicy[op.type] === 'off'))
            return {
              status: 403,
              body: { error: '该连接当前不允许这类写入操作', code: 'FORBIDDEN' },
            }
          const scopeFailure = writeScopeFailure(
            state,
            activeConnection.writeScope,
            existing.mapId,
            ops,
          )
          if (scopeFailure) {
            if (scopeFailure.code === 'WRITE_SCOPE_PAUSED')
              return {
                status: 403,
                body: { error: scopeFailure.message, code: scopeFailure.code },
              }
            if (!this.store.claimProposal(id, now))
              return {
                status: 409,
                body: { error: '提案已处理或已过期', code: 'PROPOSAL_UNAVAILABLE' },
              }
            this.store.finishProposal(id, 'conflict', null, now, scopeFailure.message)
            return {
              status: 409,
              body: { error: scopeFailure.message, code: 'PROPOSAL_CONFLICT' },
            }
          }
        }
      }
      if (!this.store.claimProposal(id, now))
        return { status: 409, body: { error: '提案已处理或已过期', code: 'PROPOSAL_UNAVAILABLE' } }
      if (body.decision === 'deny') {
        this.store.finishProposal(id, 'denied', null, now)
        return { status: 200, body: { ok: true, status: 'denied' } }
      }
      if (!this.options.space) {
        this.store.finishProposal(id, 'conflict', null, now, '服务端未启用写入')
        return { status: 409, body: { error: '服务端未启用写入', code: 'PROPOSAL_UNAVAILABLE' } }
      }
      if (
        !isCreate &&
        connection &&
        connection.scopeMode === 'specific' &&
        !connection.mapIds.includes(existing.mapId)
      ) {
        this.store.finishProposal(
          id,
          'conflict',
          null,
          now,
          '授权范围已变更，目标脑图不在新的授权范围内',
        )
        return {
          status: 409,
          body: { error: '目标脑图已不在当前授权范围内', code: 'PROPOSAL_CONFLICT' },
        }
      }
      if (isCreate) {
        let applied: ReturnType<typeof applyCreateMapProposal>
        try {
          applied = applyCreateMapProposal({
            space: this.options.space,
            seq: state.seq,
            proposal: existing,
            ops,
            now,
          })
        } catch {
          this.store.finishProposal(id, 'conflict', null, now, '创建脑图失败，未创建任何脑图')
          return {
            status: 409,
            body: { error: '创建脑图失败，未创建任何脑图', code: 'PROPOSAL_CONFLICT' },
          }
        }
        if (!applied.ok) {
          this.store.finishProposal(id, 'conflict', null, now, applied.reason)
          return { status: 409, body: { error: applied.reason, code: 'PROPOSAL_CONFLICT' } }
        }
        if (connection?.scopeMode === 'specific')
          this.store.addMapToScope(existing.connectionId, existing.mapId)
        this.store.finishProposal(id, 'applied', applied.seq, now)
        return {
          status: 200,
          body: {
            ok: true,
            status: 'applied',
            revision: applied.seq,
            createdMapId: existing.mapId,
          },
        }
      }
      const proposal: AgentProposalRecord = { ...existing, ops }
      const conflict = conflicts(state, proposal)
      if (conflict) {
        this.store.finishProposal(id, 'conflict', null, now, conflict)
        return { status: 409, body: { error: conflict, code: 'PROPOSAL_CONFLICT' } }
      }
      let applied: ReturnType<typeof applyProposal>
      try {
        applied = applyProposal({ space: this.options.space, seq: state.seq, proposal, ops, now })
      } catch {
        this.store.finishProposal(id, 'conflict', null, now, '写入失败，未应用任何修改')
        return {
          status: 409,
          body: { error: '写入失败，未应用任何修改', code: 'PROPOSAL_CONFLICT' },
        }
      }
      if (!applied.ok) {
        this.store.finishProposal(id, 'conflict', null, now, applied.reason)
        return { status: 409, body: { error: applied.reason, code: 'PROPOSAL_CONFLICT' } }
      }
      this.store.finishProposal(id, 'applied', applied.seq, now)
      if (connection) this.refreshWriteScopeAfterApply(connection)
      return { status: 200, body: { ok: true, status: 'applied', revision: applied.seq } }
    } catch (error) {
      if (error instanceof InvalidRequest)
        return { status: 400, body: { error: error.message, code: 'INVALID_REQUEST' } }
      if (error instanceof ProposalError)
        return { status: 400, body: { error: error.message, code: 'INVALID_PROPOSAL' } }
      return { status: 400, body: { error: '提案处理失败', code: 'INVALID_PROPOSAL' } }
    }
  }
  publicConnection(connection: AgentConnection, state?: ServerState) {
    const day = agentWriteDay(this.now())
    const currentState = state ?? loadState(this.database.sql)
    return {
      id: connection.id,
      name: connection.name,
      clientType: connection.clientType,
      scopeMode: connection.scopeMode,
      mapIds: connection.mapIds,
      confirmMode: connection.confirmMode,
      allowCreateMap: connection.allowCreateMap,
      permissions: connection.permissions,
      writePolicy: connection.writePolicy,
      writeLimits: connection.writeLimits,
      writeScopeMode: connection.writeScope.mode,
      writeScopeBranches: connection.writeScope.branches.map((branch) => ({
        mapId: branch.mapId,
        nodeId: branch.nodeId,
      })),
      writeScopePaused: writeScopePaused(currentState, connection.writeScope),
      writeUsage: {
        day,
        usedNodes: this.store.dailyAutoWriteNodes(connection.id, day),
      },
      createdAt: connection.createdAt,
      expiresAt: connection.expiresAt,
      lastUsedAt: connection.lastUsedAt,
      status:
        connection.revokedAt !== null
          ? 'revoked'
          : connection.expiresAt !== null && connection.expiresAt <= this.now()
            ? 'expired'
            : 'active',
      revokedAt: connection.revokedAt,
    }
  }
  listConnections(subject: string): AgentHttpResult {
    const state = loadState(this.database.sql)
    return {
      status: 200,
      body: {
        connections: this.store
          .listConnections(subject)
          .map((connection) => this.publicConnection(connection, state)),
      },
    }
  }
  revokeConnection(subject: string, connectionId: string): AgentHttpResult {
    const revoked = this.store.revokeConnection(connectionId, subject, this.now())
    if (!revoked) return { status: 404, body: { error: '连接不存在', code: 'NOT_FOUND' } }
    return { status: 200, body: { ok: true } }
  }
  /**
   * 用户在 Mindme 确认授权分支的新位置：按稳定节点 ID 找回每个分支根，
   * 重新记录祖先链并恢复该连接的五类写入。
   */
  confirmWriteScope(subject: string, connectionId: string): AgentHttpResult {
    try {
      const connection = this.store.getConnection(connectionId)
      if (!connection || connection.subject !== subject)
        return { status: 404, body: { error: '连接不存在', code: 'NOT_FOUND' } }
      const now = this.now()
      if (connection.revokedAt !== null)
        return { status: 409, body: { error: '连接已撤销', code: 'CONNECTION_UNAVAILABLE' } }
      if (connection.expiresAt !== null && connection.expiresAt <= now)
        return { status: 409, body: { error: '连接已过期', code: 'CONNECTION_UNAVAILABLE' } }
      if (connection.writeScope.mode !== 'branch')
        return {
          status: 400,
          body: { error: '该连接没有指定分支写入范围', code: 'INVALID_REQUEST' },
        }
      const state = loadState(this.database.sql)
      const branches: AgentWriteScopeBranch[] = []
      for (const branch of connection.writeScope.branches) {
        const map = state.space.maps[branch.mapId]
        if (
          !map ||
          map.deletedAt !== null ||
          (connection.scopeMode === 'specific' && !connection.mapIds.includes(branch.mapId))
        )
          return {
            status: 409,
            body: {
              error: '授权分支已不存在或已移出授权范围，请编辑写入范围重新选择',
              code: 'WRITE_SCOPE_UNAVAILABLE',
            },
          }
        const ancestors = writeScopeAncestors(map, branch.nodeId)
        if (!ancestors)
          return {
            status: 409,
            body: {
              error: '授权分支节点已不存在，请编辑写入范围重新选择',
              code: 'WRITE_SCOPE_UNAVAILABLE',
            },
          }
        branches.push({ mapId: branch.mapId, nodeId: branch.nodeId, ancestors })
      }
      this.store.refreshWriteScopeAnchors(connectionId, branches)
      this.store.recordAccess({
        subject,
        connectionId,
        action: 'write_scope_confirm',
        target: '确认授权分支位置并恢复写入',
        result: 'ok',
        at: now,
      })
      return {
        status: 200,
        body: {
          ok: true,
          connection: this.publicConnection(this.store.getConnection(connectionId)!, state),
        },
      }
    } catch {
      return { status: 400, body: { error: '确认写入范围失败', code: 'INVALID_REQUEST' } }
    }
  }
  /**
   * 编辑已建连接的授权范围、读取确认方式、有效期、写操作策略和限额。
   * 不换凭据；授权范围或读取确认方式变化立即作废相关临时许可和待确认读取，
   * 越界待确认提案转为冲突，旧游标因 auth_gen 增加而失效。
   */
  updateConnectionSettings(subject: string, connectionId: string, body: unknown): AgentHttpResult {
    try {
      if (!plainObject(body)) invalid('请求体必须是对象')
      strictKeys(
        body,
        [
          'writePolicy',
          'writeLimits',
          'scopeMode',
          'mapIds',
          'confirmMode',
          'expiresInDays',
          'allowCreateMap',
          'writeScopeMode',
          'writeScopeBranches',
        ],
        '请求',
      )
      if (
        body.writePolicy === undefined &&
        body.writeLimits === undefined &&
        body.scopeMode === undefined &&
        body.mapIds === undefined &&
        body.confirmMode === undefined &&
        body.expiresInDays === undefined &&
        body.allowCreateMap === undefined &&
        body.writeScopeMode === undefined &&
        body.writeScopeBranches === undefined
      )
        invalid('没有可更新的设置')
      const connection = this.store.getConnection(connectionId)
      if (!connection || connection.subject !== subject)
        return { status: 404, body: { error: '连接不存在', code: 'NOT_FOUND' } }
      if (connection.revokedAt !== null)
        return { status: 409, body: { error: '连接已撤销', code: 'CONNECTION_UNAVAILABLE' } }
      const now = this.now()
      if (connection.expiresAt !== null && connection.expiresAt <= now)
        return { status: 409, body: { error: '连接已过期', code: 'CONNECTION_UNAVAILABLE' } }
      const state = loadState(this.database.sql)
      let nextScopeMode = connection.scopeMode
      let nextMapIds = connection.mapIds
      if (body.scopeMode !== undefined) {
        if (body.scopeMode !== 'specific' && body.scopeMode !== 'all')
          invalid('必须主动选择指定脑图或全部脑图')
        nextScopeMode = body.scopeMode
      }
      if (body.scopeMode !== undefined || body.mapIds !== undefined) {
        if (nextScopeMode === 'specific') {
          const raw =
            body.mapIds !== undefined
              ? body.mapIds
              : connection.scopeMode === 'specific'
                ? connection.mapIds
                : []
          if (!Array.isArray(raw) || raw.length < 1 || raw.length > 50)
            invalid('指定范围必须选择 1–50 个脑图')
          if (!raw.every((mapId) => safeMapId(mapId))) invalid('脑图标识不合法')
          nextMapIds = [...new Set(raw as string[])]
          const existing = new Set(
            visibleMaps(state, { mode: 'all', mapIds: [] }).map((map) => map.id),
          )
          if (nextMapIds.some((mapId) => !existing.has(mapId)))
            invalid('选择的脑图不存在或已在回收站')
        } else {
          if (body.mapIds !== undefined && (!Array.isArray(body.mapIds) || body.mapIds.length))
            invalid('全部脑图范围不能预选具体脑图')
          nextMapIds = []
        }
      }
      let nextConfirmMode = connection.confirmMode
      if (body.confirmMode !== undefined) {
        if (body.confirmMode !== 'direct' && body.confirmMode !== 'confirm')
          invalid('读取确认方式不合法')
        nextConfirmMode = body.confirmMode
      }
      let nextAllowCreateMap = connection.allowCreateMap
      if (body.allowCreateMap !== undefined) {
        if (typeof body.allowCreateMap !== 'boolean') invalid('allowCreateMap 不合法')
        nextAllowCreateMap = body.allowCreateMap
      }
      let nextWriteScope = connection.writeScope
      if (body.writeScopeMode !== undefined || body.writeScopeBranches !== undefined) {
        const nextWriteScopeMode =
          body.writeScopeMode === undefined
            ? connection.writeScope.mode
            : parseWriteScopeMode(body.writeScopeMode)
        const submittedBranches =
          body.writeScopeBranches === undefined
            ? undefined
            : parseWriteScopeBranches(body.writeScopeBranches)
        if (nextWriteScopeMode === 'all') {
          if (submittedBranches !== undefined && submittedBranches.length)
            invalid('整图写入范围不能同时选择分支')
          nextWriteScope = { mode: 'all', branches: [] }
        } else if (submittedBranches === undefined) {
          if (connection.writeScope.mode !== 'branch') invalid('指定分支写入范围至少选择一个分支')
          nextWriteScope = connection.writeScope
        } else if (sameWriteScopeSelection(connection.writeScope, submittedBranches)) {
          nextWriteScope = connection.writeScope
        } else {
          nextWriteScope = buildWriteScope(state, nextScopeMode, nextMapIds, submittedBranches)
        }
      }
      if (nextWriteScope.mode === 'branch') {
        for (const branch of nextWriteScope.branches)
          if (nextScopeMode === 'specific' && !nextMapIds.includes(branch.mapId))
            invalid('写入分支必须位于授权脑图范围内，请先调整写入范围或授权脑图')
      }
      let nextExpiresAt = connection.expiresAt
      if (body.expiresInDays !== undefined) {
        if (body.expiresInDays === null) nextExpiresAt = null
        else {
          const days = optionalInt(body.expiresInDays, 1, 365, 'expiresInDays')
          if (days === undefined) invalid('有效期不合法')
          nextExpiresAt = now + days * 86400000
        }
      }
      const policy =
        body.writePolicy === undefined
          ? connection.writePolicy
          : parseWritePolicyInput(body.writePolicy, connection.writePolicy)
      const limits =
        body.writeLimits === undefined
          ? connection.writeLimits
          : parseWriteLimitsInput(body.writeLimits, connection.writeLimits)
      const result = this.store.updateConnectionSettings(
        connectionId,
        {
          scopeMode: nextScopeMode,
          mapIds: nextMapIds,
          confirmMode: nextConfirmMode,
          allowCreateMap: nextAllowCreateMap,
          expiresAt: nextExpiresAt,
          writeConfig: { policy, limits },
          writeScope: nextWriteScope,
        },
        now,
      )
      if (!result) return { status: 404, body: { error: '连接不存在', code: 'NOT_FOUND' } }
      if (result.changed) {
        const changed: string[] = []
        if (result.scopeChanged) changed.push('授权范围')
        if (result.confirmChanged) changed.push('读取确认方式')
        if (result.createMapChanged) changed.push('创建脑图授权')
        if (result.expiryChanged) changed.push('有效期')
        if (result.writeScopeChanged) changed.push('写入范围')
        if (JSON.stringify(connection.writePolicy) !== JSON.stringify(policy))
          changed.push('写操作授权')
        if (
          connection.writeLimits.singleNodes !== limits.singleNodes ||
          connection.writeLimits.dailyNodes !== limits.dailyNodes
        )
          changed.push('写入限额')
        this.store.recordAccess({
          subject,
          connectionId,
          action: 'connection_settings',
          target: changed.join('、'),
          result: 'ok',
          at: now,
        })
        if (result.writeScopeChanged) {
          for (const proposal of this.store.listProposals(subject, now)) {
            if (proposal.connectionId !== connectionId || proposal.kind !== 'edit') continue
            const scopeFailure = writeScopeFailure(
              state,
              result.connection.writeScope,
              proposal.mapId,
              proposal.ops,
            )
            if (!scopeFailure || scopeFailure.code === 'WRITE_SCOPE_PAUSED') continue
            this.store.finishProposal(proposal.id, 'conflict', null, now, scopeFailure.message)
          }
        }
      }
      return {
        status: 200,
        body: { connection: this.publicConnection(result.connection, state) },
      }
    } catch (error) {
      if (error instanceof InvalidRequest)
        return { status: 400, body: { error: error.message, code: 'INVALID_REQUEST' } }
      return { status: 400, body: { error: '更新连接设置失败', code: 'INVALID_REQUEST' } }
    }
  }
  approvals(subject: string): AgentHttpResult {
    const requests = this.store.pendingRequests(subject, this.now()).map((request) => ({
      id: request.id,
      requestId: request.requestId,
      connectionId: request.connectionId,
      connectionName: request.connectionName,
      clientType: request.clientType,
      action: request.action,
      params: request.params,
      target:
        typeof request.params.mapId === 'string'
          ? { mapId: request.params.mapId, nodeId: request.params.nodeId ?? null }
          : null,
      createdAt: request.createdAt,
      expiresAt: request.expiresAt,
    }))
    return { status: 200, body: { approvals: requests } }
  }
  decide(subject: string, requestId: string, body: unknown): AgentHttpResult {
    try {
      if (!plainObject(body)) invalid('请求体必须是对象')
      strictKeys(body, ['decision', 'mapIds', 'actions', 'minutes'], '请求')
      if (!['once', 'task', 'deny'].includes(body.decision as string)) invalid('审批决定不合法')
      let mapIds: string[] | undefined
      if (body.mapIds !== undefined) {
        if (
          !Array.isArray(body.mapIds) ||
          body.mapIds.length > 50 ||
          !body.mapIds.every((id) => safeMapId(id))
        )
          invalid('授权范围不合法')
        mapIds = [...new Set(body.mapIds as string[])]
      }
      let actions: AgentAction[] | undefined
      if (body.actions !== undefined) {
        if (
          !Array.isArray(body.actions) ||
          body.actions.length > AGENT_ACTIONS.length ||
          !body.actions.every((action) => typeof action === 'string' && ACTIONS.has(action))
        )
          invalid('授权操作不合法')
        actions = body.actions as AgentAction[]
      }
      const minutes = optionalInt(body.minutes, 1, 15, 'minutes')
      const result = this.store.decideRequest(
        {
          requestId,
          subject,
          decision: body.decision as 'once' | 'task' | 'deny',
          mapIds,
          actions,
          minutes,
        },
        this.now(),
      )
      if (!result) return { status: 404, body: { error: '待确认请求不存在', code: 'NOT_FOUND' } }
      if (result.request.status === 'pending')
        return {
          status: 409,
          body: { error: '请求已过期或连接已失效', code: 'REQUEST_UNAVAILABLE' },
        }
      return {
        status: 200,
        body: {
          ok: true,
          request: {
            requestId: result.request.requestId,
            status: result.request.status,
            decidedAt: result.request.decidedAt,
          },
          permit: result.permit
            ? {
                kind: result.permit.kind,
                scopeMode: result.permit.scopeMode,
                mapIds: result.permit.mapIds,
                actions: result.permit.actions,
                expiresAt: result.permit.expiresAt,
              }
            : null,
        },
      }
    } catch (error) {
      if (error instanceof InvalidRequest)
        return { status: 400, body: { error: error.message, code: 'INVALID_REQUEST' } }
      return { status: 400, body: { error: '审批失败', code: 'INVALID_REQUEST' } }
    }
  }
  accessLog(subject: string, connectionId?: string): AgentHttpResult {
    return {
      status: 200,
      body: {
        entries: this.store.accessEntries(subject, { connectionId }),
        retentionDays: 30,
      },
    }
  }
  clearAccessLog(subject: string, body: unknown): AgentHttpResult {
    try {
      if (!plainObject(body)) invalid('请求体必须是对象')
      strictKeys(body, ['connectionId'], '请求')
      if (body.connectionId !== undefined && !safeMapId(body.connectionId))
        invalid('连接标识不合法')
      this.store.clearAccess(subject, body.connectionId as string | undefined)
      return { status: 200, body: { ok: true } }
    } catch {
      return { status: 400, body: { error: '清除访问摘要失败', code: 'INVALID_REQUEST' } }
    }
  }
  userSession(subject: string) {
    return {
      agentReadonly: this.enabled,
      connections: this.enabled ? this.store.listConnections(subject).length : 0,
    }
  }
}
