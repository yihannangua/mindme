import { createHmac, randomBytes } from 'node:crypto'
import type { SqlValue, StorageSql } from '../../shared/storage'
import type { ProposalOp } from './proposals'

/** 连接访问范围：指定脑图或全部脑图（含以后新建的脑图）。 */
export type AgentScopeMode = 'specific' | 'all'
/** 读取确认方式：授权范围内直接读取，或每次读取前由用户在 Mindme 确认。 */
export type AgentConfirmMode = 'direct' | 'confirm'
export type AgentPermission = 'read' | 'write'
export type AgentWriteOperation = 'text' | 'add' | 'delete' | 'move' | 'marker'
export type AgentWriteMode = 'off' | 'confirm' | 'auto'
export type AgentWritePolicy = Record<AgentWriteOperation, AgentWriteMode>
export interface AgentWriteLimits {
  /** null 表示不限。 */
  singleNodes: number | null
  dailyNodes: number | null
}
export interface AgentWriteConfig {
  policy: AgentWritePolicy
  limits: AgentWriteLimits
}

/** 写入范围：整图（默认），或只允许所选分支根及其后代。读取范围不受影响。 */
export type AgentWriteScopeMode = 'all' | 'branch'
export interface AgentWriteScopeBranch {
  mapId: string
  nodeId: string
  /** 授权/上次确认时的祖先节点 ID 链（根到父）；位置变化后连接暂停写入，等待人工确认。 */
  ancestors: string[]
}
export interface AgentWriteScope {
  mode: AgentWriteScopeMode
  branches: AgentWriteScopeBranch[]
}

export const AGENT_WRITE_OPERATIONS: readonly AgentWriteOperation[] = [
  'text',
  'add',
  'delete',
  'move',
  'marker',
]
export const AGENT_WRITE_MODES: readonly AgentWriteMode[] = ['off', 'confirm', 'auto']
export const AGENT_WRITE_DEFAULT_LIMITS: AgentWriteLimits = {
  singleNodes: 500,
  dailyNodes: 1000,
}

export function offWritePolicy(): AgentWritePolicy {
  return { text: 'off', add: 'off', delete: 'off', move: 'off', marker: 'off' }
}

export function defaultWriteConfig(): AgentWriteConfig {
  return { policy: offWritePolicy(), limits: { ...AGENT_WRITE_DEFAULT_LIMITS } }
}

/** 旧版只有 read / write：write 只覆盖当时允许的修改文字与新增节点（需确认）。 */
export function legacyWriteConfig(permissions: readonly string[]): AgentWriteConfig {
  const policy = offWritePolicy()
  if (permissions.includes('write')) {
    policy.text = 'confirm'
    policy.add = 'confirm'
  }
  return { policy, limits: { ...AGENT_WRITE_DEFAULT_LIMITS } }
}

/** 从持久化列恢复写配置；损坏的值退回旧的 read/write 语义，不扩大权限。 */
export function readWriteConfig(
  raw: string | null | undefined,
  permissions: string[],
): AgentWriteConfig {
  if (!raw) return legacyWriteConfig(permissions)
  try {
    const parsed = JSON.parse(raw) as Partial<AgentWriteConfig> | null
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !parsed.policy ||
      typeof parsed.policy !== 'object'
    )
      return legacyWriteConfig(permissions)
    const policy = offWritePolicy()
    for (const operation of AGENT_WRITE_OPERATIONS) {
      const value = (parsed.policy as Record<string, unknown>)[operation]
      if (typeof value === 'string' && (AGENT_WRITE_MODES as readonly string[]).includes(value))
        policy[operation] = value as AgentWriteMode
    }
    const limits = parsed.limits
    if (!limits || typeof limits !== 'object') return legacyWriteConfig(permissions)
    const validLimit = (value: unknown): number | null | undefined =>
      value === null
        ? null
        : Number.isSafeInteger(value) && Number(value) >= 1
          ? Number(value)
          : undefined
    const singleNodes = validLimit(limits.singleNodes)
    const dailyNodes = validLimit(limits.dailyNodes)
    if (singleNodes === undefined || dailyNodes === undefined) return legacyWriteConfig(permissions)
    if (singleNodes !== null && dailyNodes !== null && singleNodes > dailyNodes)
      return legacyWriteConfig(permissions)
    return { policy, limits: { singleNodes, dailyNodes } }
  } catch {
    return legacyWriteConfig(permissions)
  }
}

/**
 * 读取新版的写入范围列。旧连接没有该列（null）时按「整图」处理。
 * 数据损坏时失败关闭（branch + 空分支 → 写入暂停），不静默扩大权限。
 */
function readStoredWriteScope(
  raw: string | null | undefined,
): { scope: AgentWriteScope; config?: AgentWriteConfig } | null {
  if (raw === null || raw === undefined || raw === '') return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.mode === 'all') return { scope: { mode: 'all', branches: [] } }
    if (parsed.mode !== 'branch' || !Array.isArray(parsed.branches)) return null
    const branches: AgentWriteScopeBranch[] = []
    for (const candidate of parsed.branches) {
      if (!candidate || typeof candidate !== 'object') return null
      const branch = candidate as Record<string, unknown>
      if (
        typeof branch.mapId !== 'string' ||
        typeof branch.nodeId !== 'string' ||
        !Array.isArray(branch.ancestors) ||
        !branch.ancestors.every((id) => typeof id === 'string')
      )
        return null
      branches.push({
        mapId: branch.mapId,
        nodeId: branch.nodeId,
        ancestors: branch.ancestors as string[],
      })
    }
    const config =
      parsed.config && typeof parsed.config === 'object'
        ? readWriteConfig(JSON.stringify(parsed.config), [])
        : undefined
    return { scope: { mode: 'branch', branches }, config }
  } catch {
    return null
  }
}

/** 分支范围下实际写配置保存在 write_scope；write_config 写安全关闭值，防旧版本回滚后忽略分支范围。 */
function serializedWriteSettings(config: AgentWriteConfig, scope: AgentWriteScope) {
  if (scope.mode === 'all')
    return {
      writeConfig: JSON.stringify(config),
      writeScope: JSON.stringify({ mode: 'all', branches: [] }),
    }
  return {
    writeConfig: JSON.stringify({ policy: offWritePolicy(), limits: config.limits }),
    writeScope: JSON.stringify({ mode: 'branch', branches: scope.branches, config }),
  }
}

/** 按服务器时区 CST（Asia/Shanghai，无夏令时）计算 UTC 日期串。 */
export const agentWriteDay = (now: number) =>
  new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
export type AgentRequestStatus = 'pending' | 'granted' | 'denied' | 'expired'
export type AgentPermitKind = 'once' | 'task'

export const AGENT_PERMISSIONS: readonly AgentPermission[] = ['read']
export const AGENT_ACTIONS = [
  'mindme_list_maps',
  'mindme_search_nodes',
  'mindme_get_subtree',
  'mindme_get_map_outline',
  'mindme_get_map_batch',
  'mindme_get_marker_catalog',
] as const
export type AgentAction = (typeof AGENT_ACTIONS)[number]

export interface AgentConnection {
  id: string
  subject: string
  name: string
  clientType: string
  scopeMode: AgentScopeMode
  confirmMode: AgentConfirmMode
  /** 独立授予的“提交创建脑图提案”权限；默认关闭，不等于允许直接创建或自动写入。 */
  allowCreateMap: boolean
  permissions: AgentPermission[]
  writePolicy: AgentWritePolicy
  writeLimits: AgentWriteLimits
  writeScope: AgentWriteScope
  mapIds: string[]
  createdAt: number
  expiresAt: number | null
  lastUsedAt: number | null
  revokedAt: number | null
  authGen: number
}

export interface AgentRequest {
  id: string
  requestId: string
  connectionId: string
  action: AgentAction
  paramsHash: string
  params: Record<string, unknown>
  status: AgentRequestStatus
  createdAt: number
  expiresAt: number
  decidedAt: number | null
}

export interface AgentPermit {
  id: string
  connectionId: string
  kind: AgentPermitKind
  actions: AgentAction[]
  scopeMode: 'all' | 'maps'
  mapIds: string[]
  paramsHash: string | null
  requestId: string | null
  createdAt: number
  expiresAt: number
  consumedAt: number | null
}

export interface AgentAccessEntry {
  id: number
  connectionId: string
  action: string
  target: string
  result: 'ok' | 'pending' | 'denied' | 'error'
  /** 写入类操作受影响的节点数；读取、设置变更等不适用时为 null。 */
  affectedNodes: number | null
  at: number
}

export interface AgentAutoWriteRecord {
  id: string
  connectionId: string
  requestId: string
  requestHash: string
  mapId: string
  day: string
  affectedNodes: number
  kinds: string
  resultJson: string
  createdAt: number
}

const schema = `CREATE TABLE IF NOT EXISTS agent_connections (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  name TEXT NOT NULL,
  client_type TEXT NOT NULL,
  scope_mode TEXT NOT NULL CHECK (scope_mode IN ('specific','all')),
  confirm_mode TEXT NOT NULL CHECK (confirm_mode IN ('direct','confirm')),
  allow_create_map INTEGER NOT NULL DEFAULT 0,
  permissions TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_used_at INTEGER,
  revoked_at INTEGER,
  auth_gen INTEGER NOT NULL DEFAULT 0,
  token_hash TEXT NOT NULL UNIQUE,
  write_config TEXT,
  write_scope TEXT
);
CREATE TABLE IF NOT EXISTS agent_scope_maps (
  connection_id TEXT NOT NULL,
  map_id TEXT NOT NULL,
  PRIMARY KEY (connection_id, map_id)
);
CREATE TABLE IF NOT EXISTS agent_requests (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  action TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  params TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  permit_id TEXT,
  UNIQUE (connection_id, request_id)
);
CREATE TABLE IF NOT EXISTS agent_permits (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('once','task')),
  actions TEXT NOT NULL,
  scope_mode TEXT NOT NULL,
  map_ids TEXT NOT NULL,
  params_hash TEXT,
  request_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE TABLE IF NOT EXISTS agent_access (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  result TEXT NOT NULL,
  affected_nodes INTEGER,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_access_at ON agent_access(at);
CREATE INDEX IF NOT EXISTS agent_requests_conn ON agent_requests(connection_id, status);
CREATE INDEX IF NOT EXISTS agent_permits_conn ON agent_permits(connection_id);
CREATE TABLE IF NOT EXISTS agent_proposals (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  map_id TEXT NOT NULL,
  map_title TEXT NOT NULL,
  summary TEXT NOT NULL,
  ops TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'edit',
  root_id TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  applied_revision INTEGER,
  conflict_reason TEXT
);
CREATE INDEX IF NOT EXISTS agent_proposals_conn ON agent_proposals(connection_id,status);
CREATE TABLE IF NOT EXISTS agent_auto_writes (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  map_id TEXT NOT NULL,
  day TEXT NOT NULL,
  affected_nodes INTEGER NOT NULL,
  kinds TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (connection_id, request_id)
);
CREATE INDEX IF NOT EXISTS agent_auto_writes_conn_day ON agent_auto_writes(connection_id, day);`

interface AgentDatabase {
  sql: StorageSql
  readMeta(key: string): string | undefined
  writeMeta(key: string, value: string): void
  transaction<T>(action: () => T): T
}

type RowBase = Record<string, SqlValue>
interface ConnectionRow extends RowBase {
  id: string
  subject: string
  name: string
  client_type: string
  scope_mode: AgentScopeMode
  confirm_mode: AgentConfirmMode
  allow_create_map: number
  permissions: string
  created_at: number
  expires_at: number | null
  last_used_at: number | null
  revoked_at: number | null
  auth_gen: number
  write_config: string | null
  write_scope: string | null
}

interface RequestRow extends RowBase {
  id: string
  request_id: string
  connection_id: string
  action: string
  params_hash: string
  params: string
  status: AgentRequestStatus
  created_at: number
  expires_at: number
  decided_at: number | null
  permit_id: string | null
}

interface ProposalRow extends RowBase {
  id: string
  connection_id: string
  request_id: string
  map_id: string
  map_title: string
  summary: string
  ops: string
  kind: 'edit' | 'create_map'
  root_id: string | null
  status: string
  created_at: number
  expires_at: number
  decided_at: number | null
  applied_revision: number | null
  conflict_reason: string | null
}

export interface AgentProposalRecord {
  id: string
  connectionId: string
  requestId: string
  mapId: string
  mapTitle: string
  summary: string
  ops: ProposalOp[]
  kind: 'edit' | 'create_map'
  rootId: string | null
  status: 'pending' | 'applying' | 'applied' | 'denied' | 'expired' | 'conflict'
  createdAt: number
  expiresAt: number
  decidedAt: number | null
  appliedRevision: number | null
  conflictReason: string | null
}

interface AutoWriteRow extends RowBase {
  id: string
  connection_id: string
  request_id: string
  request_hash: string
  map_id: string
  day: string
  affected_nodes: number
  kinds: string
  result_json: string
  created_at: number
}

interface PermitRow extends RowBase {
  id: string
  connection_id: string
  kind: AgentPermitKind
  actions: string
  scope_mode: 'all' | 'maps'
  map_ids: string
  params_hash: string | null
  request_id: string | null
  created_at: number
  expires_at: number
  consumed_at: number | null
}

/** 审批票据与游标需要可验证；默认等待时长小于待办有效期，避免未授权结果长时间挂起。 */
export const AGENT_LIMITS = {
  requestTtlMs: 10 * 60 * 1000,
  oncePermitTtlMs: 5 * 60 * 1000,
  taskPermitMaxMs: 15 * 60 * 1000,
  accessRetentionMs: 30 * 24 * 3600 * 1000,
  pendingPerConnection: 20,
  requestsPerMinute: 60,
} as const

const randomToken = () => `mmr_${randomBytes(32).toString('base64url')}`

/**
 * 按字典序稳定序列化，用于对不可变请求参数做摘要。
 * 只用于计算摘要，不保存原文。
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

/**
 * 只读连接的授权、待确认请求、临时许可与访问摘要存储。
 * 所有表与既有同步表分离，不改变脑图同步格式。
 */
export class AgentStore {
  readonly pepper: string
  constructor(
    private readonly database: AgentDatabase,
    options: { pepper?: string } = {},
  ) {
    this.database.transaction(() => {
      for (const statement of schema.split(';\n'))
        if (statement.trim()) this.database.sql.exec(statement)
      // 旧库升级：只增加可空列，不改变已有连接。缺少 write_config 的行按旧 read/write 语义读取。
      const ensureColumn = (table: string, name: string, type: string) => {
        const columns = this.database.sql
          .exec<{ name: string }>(`PRAGMA table_info(${table})`)
          .toArray()
        if (!columns.some((column) => column.name === name))
          this.database.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
      }
      ensureColumn('agent_connections', 'write_config', 'TEXT')
      ensureColumn('agent_connections', 'write_scope', 'TEXT')
      ensureColumn('agent_connections', 'allow_create_map', 'INTEGER NOT NULL DEFAULT 0')
      ensureColumn('agent_access', 'affected_nodes', 'INTEGER')
      ensureColumn('agent_proposals', 'conflict_reason', 'TEXT')
      ensureColumn('agent_proposals', 'kind', "TEXT NOT NULL DEFAULT 'edit'")
      ensureColumn('agent_proposals', 'root_id', 'TEXT')
    })
    this.pepper = options.pepper ?? this.loadPepper()
  }
  private loadPepper() {
    const existing = this.database.readMeta('agentTokenPepper')
    if (existing) return existing
    // 首次启用时生成；若数据库被替换且未迁移元数据，旧凭据一律失效并需重建连接。
    const generated = randomBytes(32).toString('base64url')
    this.database.writeMeta('agentTokenPepper', generated)
    return generated
  }
  private digest(value: string) {
    return createHmac('sha256', this.pepper).update(value).digest('base64url')
  }
  /** 对外不透明版本号：只与连接和已同步修订相关，不暴露全空间 serverSeq。 */
  versionToken(connectionId: string, seq: number) {
    return `v1.${this.digest(`version|${connectionId}|${seq}`).slice(0, 24)}`
  }
  paramsDigest(params: unknown) {
    return this.digest(`params|${stableStringify(params)}`)
  }
  signCursor(payload: {
    conn: string
    gen: number
    query: string
    seq: number
    pos: unknown
    exp: number
  }) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    return `${body}.${this.digest(`cursor|${body}`)}`
  }
  verifyCursor(token: string): {
    conn: string
    gen: number
    query: string
    seq: number
    pos: unknown
    exp: number
  } | null {
    if (typeof token !== 'string' || token.length > 4096) return null
    const [body, mac] = token.split('.')
    if (!body || !mac) return null
    const expected = this.digest(`cursor|${body}`)
    if (mac.length !== expected.length) return null
    let mismatch = 0
    for (let index = 0; index < expected.length; index++)
      mismatch |= expected.charCodeAt(index) ^ mac.charCodeAt(index)
    if (mismatch !== 0) return null
    try {
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
      if (
        !payload ||
        typeof payload.conn !== 'string' ||
        !Number.isSafeInteger(payload.gen) ||
        typeof payload.query !== 'string' ||
        !Number.isSafeInteger(payload.seq) ||
        !Number.isFinite(payload.exp)
      )
        return null
      return payload
    } catch {
      return null
    }
  }
  private connectionFrom(row: ConnectionRow, mapIds: string[]): AgentConnection {
    const permissions = JSON.parse(row.permissions) as AgentPermission[]
    const baseWriteConfig = readWriteConfig(row.write_config, permissions)
    const storedScope = readStoredWriteScope(row.write_scope)
    const writeScope: AgentWriteScope = storedScope
      ? storedScope.scope
      : row.write_scope
        ? { mode: 'branch', branches: [] }
        : { mode: 'all', branches: [] }
    const writeConfig =
      writeScope.mode === 'branch'
        ? (storedScope?.config ?? { policy: offWritePolicy(), limits: baseWriteConfig.limits })
        : baseWriteConfig
    return {
      id: row.id,
      subject: row.subject,
      name: row.name,
      clientType: row.client_type,
      scopeMode: row.scope_mode,
      confirmMode: row.confirm_mode,
      allowCreateMap: row.allow_create_map === 1,
      permissions,
      writePolicy: writeConfig.policy,
      writeLimits: writeConfig.limits,
      writeScope,
      mapIds,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at,
      revokedAt: row.revoked_at,
      authGen: row.auth_gen,
    }
  }
  private scopeMaps(connectionId: string) {
    return this.database.sql
      .exec<{ map_id: string }>(
        'SELECT map_id FROM agent_scope_maps WHERE connection_id=? ORDER BY map_id',
        connectionId,
      )
      .toArray()
      .map((row) => row.map_id)
  }
  createConnection(input: {
    subject: string
    name: string
    clientType: string
    scopeMode: AgentScopeMode
    mapIds: string[]
    confirmMode: AgentConfirmMode
    allowCreateMap: boolean
    expiresAt: number | null
    now: number
  }) {
    const token = randomToken()
    const connection = this.database.transaction(() => {
      const id = crypto.randomUUID()
      this.database.sql.exec(
        'INSERT INTO agent_connections(id,subject,name,client_type,scope_mode,confirm_mode,allow_create_map,permissions,created_at,expires_at,auth_gen,token_hash) VALUES(?,?,?,?,?,?,?,?,?,?,0,?)',
        id,
        input.subject,
        input.name,
        input.clientType,
        input.scopeMode,
        input.confirmMode,
        input.allowCreateMap ? 1 : 0,
        JSON.stringify(AGENT_PERMISSIONS),
        input.now,
        input.expiresAt,
        this.digest(token),
      )
      for (const mapId of input.mapIds)
        this.database.sql.exec(
          'INSERT INTO agent_scope_maps(connection_id,map_id) VALUES(?,?)',
          id,
          mapId,
        )
      const row = this.database.sql
        .exec<ConnectionRow>('SELECT * FROM agent_connections WHERE id=?', id)
        .toArray()[0]
      return this.connectionFrom(row, this.scopeMaps(id))
    })
    // 原始凭据只在创建时返回一次，服务端只保存带 pepper 的摘要。
    return { connection, token }
  }
  listConnections(subject: string) {
    return this.database.sql
      .exec<ConnectionRow>(
        'SELECT * FROM agent_connections WHERE subject=? ORDER BY created_at DESC, id DESC',
        subject,
      )
      .toArray()
      .map((row) => this.connectionFrom(row, this.scopeMaps(row.id)))
  }
  getConnection(id: string) {
    const row = this.database.sql
      .exec<ConnectionRow>('SELECT * FROM agent_connections WHERE id=?', id)
      .toArray()[0]
    return row ? this.connectionFrom(row, this.scopeMaps(id)) : null
  }
  connectionByToken(token: string) {
    if (typeof token !== 'string' || !token.startsWith('mmr_') || token.length > 200) return null
    const hash = this.digest(token)
    const row = this.database.sql
      .exec<ConnectionRow>('SELECT * FROM agent_connections WHERE token_hash=?', hash)
      .toArray()[0]
    return row ? this.connectionFrom(row, this.scopeMaps(row.id)) : null
  }
  touched(connectionId: string, now: number) {
    this.database.sql.exec(
      'UPDATE agent_connections SET last_used_at=? WHERE id=?',
      now,
      connectionId,
    )
  }
  revokeConnection(id: string, subject: string, now: number) {
    return this.database.transaction(() => {
      const row = this.database.sql
        .exec<ConnectionRow>(
          'SELECT * FROM agent_connections WHERE id=? AND subject=?',
          id,
          subject,
        )
        .toArray()[0]
      if (!row) return false
      if (row.revoked_at === null)
        this.database.sql.exec(
          'UPDATE agent_connections SET revoked_at=?, auth_gen=auth_gen+1 WHERE id=?',
          now,
          id,
        )
      this.database.sql.exec(
        "UPDATE agent_requests SET status='expired', decided_at=? WHERE connection_id=? AND status='pending'",
        now,
        id,
      )
      this.database.sql.exec('DELETE FROM agent_permits WHERE connection_id=?', id)
      return true
    })
  }
  requestById(connectionId: string, requestId: string) {
    const row = this.database.sql
      .exec<RequestRow>(
        'SELECT * FROM agent_requests WHERE connection_id=? AND request_id=?',
        connectionId,
        requestId,
      )
      .toArray()[0]
    return row ? this.requestFrom(row) : null
  }
  request(id: string) {
    const row = this.database.sql
      .exec<RequestRow>('SELECT * FROM agent_requests WHERE id=?', id)
      .toArray()[0]
    return row ? this.requestFrom(row) : null
  }
  private requestFrom(row: RequestRow): AgentRequest {
    return {
      id: row.id,
      requestId: row.request_id,
      connectionId: row.connection_id,
      action: row.action as AgentAction,
      paramsHash: row.params_hash,
      params: JSON.parse(row.params) as Record<string, unknown>,
      status: row.status,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      decidedAt: row.decided_at,
    }
  }
  pendingRequests(subject: string, now: number) {
    this.expireRequests(now)
    return this.database.sql
      .exec<RequestRow & { conn_name: string; conn_client: string }>(
        `SELECT r.*, c.name AS conn_name, c.client_type AS conn_client
         FROM agent_requests r JOIN agent_connections c ON c.id=r.connection_id
         WHERE c.subject=? AND r.status='pending' ORDER BY r.created_at, r.id`,
        subject,
      )
      .toArray()
      .map((row) => ({
        ...this.requestFrom(row),
        connectionName: row.conn_name,
        clientType: row.conn_client,
      }))
  }
  expireRequests(now: number) {
    this.database.sql.exec(
      "UPDATE agent_requests SET status='expired' WHERE status='pending' AND expires_at<=?",
      now,
    )
  }
  /** 同一连接、同一 requestId 的重复请求不重复创建待办，避免 Agent 自增重试刷出多条审批。 */
  createRequest(input: {
    connectionId: string
    requestId: string
    action: AgentAction
    params: Record<string, unknown>
    paramsHash: string
    now: number
    ttlMs?: number
  }) {
    const existing = this.requestById(input.connectionId, input.requestId)
    if (existing) return existing
    const pending = this.database.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM agent_requests WHERE connection_id=? AND status='pending'",
        input.connectionId,
      )
      .toArray()[0]
    if (pending && pending.count >= AGENT_LIMITS.pendingPerConnection)
      throw new AgentLimitError('待确认请求过多，请先在 Mindme 处理或撤销连接')
    const id = crypto.randomUUID()
    this.database.sql.exec(
      'INSERT INTO agent_requests(id,request_id,connection_id,action,params_hash,params,status,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)',
      id,
      input.requestId,
      input.connectionId,
      input.action,
      input.paramsHash,
      JSON.stringify(input.params),
      'pending',
      input.now,
      input.now + (input.ttlMs ?? AGENT_LIMITS.requestTtlMs),
    )
    return this.request(id)!
  }
  /**
   * 记录用户决定。单次许可绑定 requestId 与不可变参数摘要；
   * 任务许可绑定明确范围与操作类型，最长 15 分钟且不超过连接有效期。
   */
  decideRequest(
    input: {
      requestId: string
      subject: string
      decision: 'once' | 'task' | 'deny'
      mapIds?: string[]
      actions?: AgentAction[]
      minutes?: number
    },
    now: number,
  ) {
    return this.database.transaction(() => {
      const row = this.database.sql
        .exec<
          RequestRow & {
            conn_name: string
            expires_at_conn: number | null
            revoked_at: number | null
          }
        >(
          `SELECT r.*, c.name AS conn_name, c.expires_at AS expires_at_conn, c.revoked_at AS revoked_at
           FROM agent_requests r JOIN agent_connections c ON c.id=r.connection_id
           WHERE r.id=? AND c.subject=?`,
          input.requestId,
          input.subject,
        )
        .toArray()[0]
      if (!row) return null
      const request = this.requestFrom(row)
      if (row.revoked_at !== null || (row.expires_at_conn !== null && row.expires_at_conn <= now))
        return { request, permit: null as AgentPermit | null }
      if (request.status !== 'pending' || request.expiresAt <= now) {
        if (request.status === 'pending')
          this.database.sql.exec(
            "UPDATE agent_requests SET status='expired' WHERE id=?",
            request.id,
          )
        return { request, permit: null as AgentPermit | null }
      }
      if (input.decision === 'deny') {
        this.database.sql.exec(
          "UPDATE agent_requests SET status='denied', decided_at=? WHERE id=?",
          now,
          request.id,
        )
        return { request, permit: null as AgentPermit | null }
      }
      const connectionExpiry = row.expires_at_conn
      let expiresAt: number
      let scopeMode: 'all' | 'maps'
      let mapIds: string[]
      let actions: AgentAction[]
      if (input.decision === 'once') {
        expiresAt = now + AGENT_LIMITS.oncePermitTtlMs
        // 单次许可由 requestId 与参数摘要绑定；列表、搜索等连接级请求没有具体脑图，
        // 范围应取连接授权范围，不能因缺少 mapId 收窄成空集合。
        const target = request.params.mapId
        scopeMode = typeof target === 'string' ? 'maps' : 'all'
        mapIds = typeof target === 'string' ? [target] : []
        actions = [request.action]
      } else {
        const minutes = Math.min(
          Math.max(Number(input.minutes ?? 15), 1),
          AGENT_LIMITS.taskPermitMaxMs / 60000,
        )
        expiresAt = now + minutes * 60000
        actions = input.actions?.length ? input.actions : [request.action]
        const requested = input.mapIds?.length
          ? input.mapIds
          : typeof request.params.mapId === 'string'
            ? [request.params.mapId]
            : []
        scopeMode = requested.length ? 'maps' : 'all'
        mapIds = scopeMode === 'maps' ? requested : []
      }
      if (connectionExpiry !== null) expiresAt = Math.min(expiresAt, connectionExpiry)
      const permitId = crypto.randomUUID()
      this.database.sql.exec(
        'INSERT INTO agent_permits(id,connection_id,kind,actions,scope_mode,map_ids,params_hash,request_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        permitId,
        request.connectionId,
        input.decision === 'once' ? 'once' : 'task',
        JSON.stringify(actions),
        scopeMode,
        JSON.stringify(mapIds),
        input.decision === 'once' ? request.paramsHash : null,
        request.requestId,
        now,
        expiresAt,
      )
      this.database.sql.exec(
        "UPDATE agent_requests SET status='granted', decided_at=?, permit_id=? WHERE id=?",
        now,
        permitId,
        request.id,
      )
      const permit = this.permit(permitId)!
      return { request: this.request(request.id)!, permit }
    })
  }
  permit(id: string) {
    const row = this.database.sql
      .exec<PermitRow>('SELECT * FROM agent_permits WHERE id=?', id)
      .toArray()[0]
    if (!row) return null
    return {
      id: row.id,
      connectionId: row.connection_id,
      kind: row.kind,
      actions: JSON.parse(row.actions) as AgentAction[],
      scopeMode: row.scope_mode,
      mapIds: JSON.parse(row.map_ids) as string[],
      paramsHash: row.params_hash,
      requestId: row.request_id,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      consumedAt: row.consumed_at,
    } satisfies AgentPermit
  }
  /** 查找可用于本次读取的许可；未消费的单次许可按 requestId 绑定。 */
  validPermits(connectionId: string, now: number) {
    return this.database.sql
      .exec<PermitRow>(
        'SELECT * FROM agent_permits WHERE connection_id=? AND expires_at>? AND consumed_at IS NULL ORDER BY created_at DESC',
        connectionId,
        now,
      )
      .toArray()
      .map((row) => this.permit(row.id)!)
  }
  consumePermit(id: string, now: number) {
    const result = this.database.sql.exec(
      'UPDATE agent_permits SET consumed_at=? WHERE id=? AND consumed_at IS NULL',
      now,
      id,
    )
    return result.toArray().length >= 0
  }
  consumePermitChecked(id: string, now: number) {
    const row = this.database.sql
      .exec<{ id: string }>(
        'SELECT id FROM agent_permits WHERE id=? AND consumed_at IS NULL AND expires_at>?',
        id,
        now,
      )
      .toArray()[0]
    if (!row) return false
    this.database.sql.exec('UPDATE agent_permits SET consumed_at=? WHERE id=?', now, id)
    return true
  }
  recordAccess(entry: {
    subject: string
    connectionId: string
    action: string
    target: string
    result: AgentAccessEntry['result']
    affectedNodes?: number | null
    at: number
  }) {
    this.database.sql.exec(
      'INSERT INTO agent_access(subject,connection_id,action,target,result,affected_nodes,at) VALUES(?,?,?,?,?,?,?)',
      entry.subject,
      entry.connectionId,
      entry.action,
      entry.target,
      entry.result,
      entry.affectedNodes ?? null,
      entry.at,
    )
  }
  accessEntries(subject: string, options: { connectionId?: string; limit?: number } = {}) {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 200)
    const rows = options.connectionId
      ? this.database.sql
          .exec<{
            id: number
            connection_id: string
            action: string
            target: string
            result: string
            affected_nodes: number | null
            at: number
          }>(
            'SELECT id,connection_id,action,target,result,affected_nodes,at FROM agent_access WHERE subject=? AND connection_id=? ORDER BY at DESC, id DESC LIMIT ?',
            subject,
            options.connectionId,
            limit,
          )
          .toArray()
      : this.database.sql
          .exec<{
            id: number
            connection_id: string
            action: string
            target: string
            result: string
            affected_nodes: number | null
            at: number
          }>(
            'SELECT id,connection_id,action,target,result,affected_nodes,at FROM agent_access WHERE subject=? ORDER BY at DESC, id DESC LIMIT ?',
            subject,
            limit,
          )
          .toArray()
    return rows.map((row): AgentAccessEntry => ({
      id: row.id,
      connectionId: row.connection_id,
      action: row.action,
      target: row.target,
      result: row.result as AgentAccessEntry['result'],
      affectedNodes: row.affected_nodes ?? null,
      at: row.at,
    }))
  }
  clearAccess(subject: string, connectionId?: string) {
    if (connectionId)
      this.database.sql.exec(
        'DELETE FROM agent_access WHERE subject=? AND connection_id=?',
        subject,
        connectionId,
      )
    else this.database.sql.exec('DELETE FROM agent_access WHERE subject=?', subject)
  }
  /** 后台清理：过期待办、过期许可和超过 30 天的访问摘要。 */
  /** 写入提案权限独立授予，不由只读继承。 */
  grantPermission(id: string, permission: AgentPermission, now: number) {
    const row = this.database.sql
      .exec<{ permissions: string }>('SELECT permissions FROM agent_connections WHERE id=?', id)
      .toArray()[0]
    if (!row) return false
    const permissions = JSON.parse(row.permissions) as AgentPermission[]
    if (permissions.includes(permission)) return true
    this.database.sql.exec(
      'UPDATE agent_connections SET permissions=?, auth_gen=auth_gen+1 WHERE id=?',
      JSON.stringify([...permissions, permission]),
      id,
    )
    return true
  }
  /** 新连接初始化、或编辑连接：写配置与写入范围一起保存；不更换 token。 */
  setWriteSettings(id: string, config: AgentWriteConfig, writeScope: AgentWriteScope) {
    const row = this.database.sql
      .exec<{ permissions: string }>('SELECT permissions FROM agent_connections WHERE id=?', id)
      .toArray()[0]
    if (!row) return false
    const current = JSON.parse(row.permissions) as AgentPermission[]
    const next: AgentPermission[] = current.includes('read') ? ['read'] : []
    // 兼容回滚到只认识 write 的旧版本：仅在 text/add 仍被允许时保留旧 write 标记。
    if (config.policy.text !== 'off' || config.policy.add !== 'off') next.push('write')
    const stored = serializedWriteSettings(config, writeScope)
    this.database.sql.exec(
      'UPDATE agent_connections SET write_config=?, write_scope=?, permissions=?, auth_gen=auth_gen+1 WHERE id=?',
      stored.writeConfig,
      stored.writeScope,
      JSON.stringify(next),
      id,
    )
    return true
  }
  /**
   * 更新已建连接的授权范围、读取确认方式、有效期与写配置（输入已由服务层校验）。
   * 任意变化都会提升 auth_gen，使旧游标与在途读取失效；范围或确认方式变化还会
   * 作废临时读取许可与待确认读取，并把越出新范围的待确认提案标为冲突。
   * 凭据摘要不变，不需要重建连接。
   */
  updateConnectionSettings(
    id: string,
    next: {
      scopeMode: AgentScopeMode
      mapIds: string[]
      confirmMode: AgentConfirmMode
      allowCreateMap: boolean
      expiresAt: number | null
      writeConfig: AgentWriteConfig
      writeScope: AgentWriteScope
    },
    now: number,
  ): {
    connection: AgentConnection
    changed: boolean
    scopeChanged: boolean
    confirmChanged: boolean
    expiryChanged: boolean
    writeChanged: boolean
    createMapChanged: boolean
    writeScopeChanged: boolean
  } | null {
    return this.database.transaction(() => {
      const before = this.getConnection(id)
      if (!before) return null
      const sameMaps =
        before.mapIds.length === next.mapIds.length &&
        before.mapIds.every((mapId) => next.mapIds.includes(mapId))
      const scopeChanged =
        before.scopeMode !== next.scopeMode || (next.scopeMode === 'specific' && !sameMaps)
      const confirmChanged = before.confirmMode !== next.confirmMode
      const createMapChanged = before.allowCreateMap !== next.allowCreateMap
      const scopeKey = (scope: AgentWriteScope) =>
        scope.mode === 'all'
          ? 'all'
          : `branch:${scope.branches
              .map((branch) => `${branch.mapId}:${branch.nodeId}`)
              .sort()
              .join(',')}`
      const writeScopeChanged = scopeKey(before.writeScope) !== scopeKey(next.writeScope)
      const expiryChanged = before.expiresAt !== next.expiresAt
      const writeChanged =
        JSON.stringify(before.writePolicy) !== JSON.stringify(next.writeConfig.policy) ||
        before.writeLimits.singleNodes !== next.writeConfig.limits.singleNodes ||
        before.writeLimits.dailyNodes !== next.writeConfig.limits.dailyNodes
      const changed =
        scopeChanged ||
        confirmChanged ||
        createMapChanged ||
        expiryChanged ||
        writeChanged ||
        writeScopeChanged
      if (!changed)
        return {
          connection: before,
          changed: false,
          scopeChanged: false,
          confirmChanged: false,
          expiryChanged: false,
          writeChanged: false,
          createMapChanged: false,
          writeScopeChanged: false,
        }
      const permissions: AgentPermission[] = before.permissions.includes('read') ? ['read'] : []
      // 兼容回滚到只认识 write 的旧版本：仅在 text/add 仍被允许时保留旧 write 标记。
      if (next.writeConfig.policy.text !== 'off' || next.writeConfig.policy.add !== 'off')
        permissions.push('write')
      const stored = serializedWriteSettings(next.writeConfig, next.writeScope)
      this.database.sql.exec(
        'UPDATE agent_connections SET scope_mode=?, confirm_mode=?, allow_create_map=?, expires_at=?, write_config=?, write_scope=?, permissions=?, auth_gen=auth_gen+1 WHERE id=?',
        next.scopeMode,
        next.confirmMode,
        next.allowCreateMap ? 1 : 0,
        next.expiresAt,
        stored.writeConfig,
        stored.writeScope,
        JSON.stringify(permissions),
        id,
      )
      if (scopeChanged) {
        this.database.sql.exec('DELETE FROM agent_scope_maps WHERE connection_id=?', id)
        for (const mapId of next.mapIds)
          this.database.sql.exec(
            'INSERT INTO agent_scope_maps(connection_id,map_id) VALUES(?,?)',
            id,
            mapId,
          )
      }
      if (scopeChanged || confirmChanged) {
        this.database.sql.exec('DELETE FROM agent_permits WHERE connection_id=?', id)
        this.database.sql.exec(
          "UPDATE agent_requests SET status='expired', decided_at=? WHERE connection_id=? AND status='pending'",
          now,
          id,
        )
      }
      if (scopeChanged && next.scopeMode === 'specific') {
        const allowed = new Set(next.mapIds)
        const pending = this.database.sql
          .exec<{ id: string; map_id: string }>(
            "SELECT id,map_id FROM agent_proposals WHERE connection_id=? AND status='pending' AND kind='edit'",
            id,
          )
          .toArray()
        for (const proposal of pending) {
          if (allowed.has(proposal.map_id)) continue
          this.database.sql.exec(
            "UPDATE agent_proposals SET status='conflict', decided_at=?, conflict_reason=? WHERE id=? AND status='pending'",
            now,
            '授权范围已变更，目标脑图不在新的授权范围内',
            proposal.id,
          )
        }
      }
      return {
        connection: this.getConnection(id)!,
        changed: true,
        scopeChanged,
        confirmChanged,
        expiryChanged,
        writeChanged,
        createMapChanged,
        writeScopeChanged,
      }
    })
  }
  /**
   * 更新分支根节点的位置基线：用户确认新位置、或该连接自己的合法移动成功后调用。
   * 不改变写入范围选择、写策略，也不提升 auth_gen（不影响读取游标）。
   */
  refreshWriteScopeAnchors(id: string, branches: AgentWriteScopeBranch[]) {
    const connection = this.getConnection(id)
    if (!connection || connection.writeScope.mode !== 'branch') return false
    const stored = serializedWriteSettings(
      { policy: connection.writePolicy, limits: connection.writeLimits },
      { mode: 'branch', branches },
    )
    this.database.sql.exec(
      'UPDATE agent_connections SET write_config=?, write_scope=? WHERE id=?',
      stored.writeConfig,
      stored.writeScope,
      id,
    )
    return true
  }
  /** 创建脑图提案成功后，把新脑图加入指定范围连接的授权范围。 */
  addMapToScope(connectionId: string, mapId: string) {
    this.database.sql.exec(
      'INSERT OR IGNORE INTO agent_scope_maps(connection_id,map_id) VALUES(?,?)',
      connectionId,
      mapId,
    )
  }
  autoWriteByRequest(connectionId: string, requestId: string) {
    const row = this.database.sql
      .exec<AutoWriteRow>(
        'SELECT * FROM agent_auto_writes WHERE connection_id=? AND request_id=?',
        connectionId,
        requestId,
      )
      .toArray()[0]
    return row ? this.autoWriteFrom(row) : null
  }
  dailyAutoWriteNodes(connectionId: string, day: string) {
    const row = this.database.sql
      .exec<{ total: number | null }>(
        'SELECT SUM(affected_nodes) AS total FROM agent_auto_writes WHERE connection_id=? AND day=?',
        connectionId,
        day,
      )
      .toArray()[0]
    return Number(row?.total ?? 0)
  }
  recordAutoWrite(input: Omit<AgentAutoWriteRecord, 'id'>) {
    const id = crypto.randomUUID()
    this.database.sql.exec(
      'INSERT INTO agent_auto_writes(id,connection_id,request_id,request_hash,map_id,day,affected_nodes,kinds,result_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      id,
      input.connectionId,
      input.requestId,
      input.requestHash,
      input.mapId,
      input.day,
      input.affectedNodes,
      input.kinds,
      input.resultJson,
      input.createdAt,
    )
    return id
  }
  private autoWriteFrom(row: AutoWriteRow): AgentAutoWriteRecord {
    return {
      id: row.id,
      connectionId: row.connection_id,
      requestId: row.request_id,
      requestHash: row.request_hash,
      mapId: row.map_id,
      day: row.day,
      affectedNodes: row.affected_nodes,
      kinds: row.kinds,
      resultJson: row.result_json,
      createdAt: row.created_at,
    }
  }
  createProposal(input: {
    connectionId: string
    requestId: string
    mapId: string
    mapTitle: string
    summary: string
    ops: ProposalOp[]
    kind?: 'edit' | 'create_map'
    rootId?: string | null
    now: number
    ttlMs: number
  }) {
    const id = crypto.randomUUID()
    this.database.sql.exec(
      'INSERT INTO agent_proposals(id,connection_id,request_id,map_id,map_title,summary,ops,kind,root_id,status,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      id,
      input.connectionId,
      input.requestId,
      input.mapId,
      input.mapTitle,
      input.summary,
      JSON.stringify(input.ops),
      input.kind ?? 'edit',
      input.rootId ?? null,
      'pending',
      input.now,
      input.now + input.ttlMs,
    )
    return this.proposal(id)!
  }
  private proposalFrom(row: ProposalRow): AgentProposalRecord {
    return {
      id: row.id,
      connectionId: row.connection_id,
      requestId: row.request_id,
      mapId: row.map_id,
      mapTitle: row.map_title,
      summary: row.summary,
      ops: JSON.parse(row.ops) as ProposalOp[],
      kind: row.kind,
      rootId: row.root_id,
      status: row.status as AgentProposalRecord['status'],
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      decidedAt: row.decided_at,
      appliedRevision: row.applied_revision,
      conflictReason: row.conflict_reason ?? null,
    }
  }
  proposal(id: string) {
    const row = this.database.sql
      .exec<ProposalRow>('SELECT * FROM agent_proposals WHERE id=?', id)
      .toArray()[0]
    return row ? this.proposalFrom(row) : null
  }
  proposalForSubject(id: string, subject: string) {
    const row = this.database.sql
      .exec<ProposalRow & { subject: string }>(
        'SELECT p.*, c.subject AS subject FROM agent_proposals p JOIN agent_connections c ON c.id=p.connection_id WHERE p.id=?',
        id,
      )
      .toArray()[0]
    return row && row.subject === subject ? this.proposalFrom(row) : null
  }
  listProposals(subject: string, now: number) {
    this.expireProposals(now)
    return this.database.sql
      .exec<ProposalRow & { conn_name: string; client_type: string }>(
        `SELECT p.*, c.name AS conn_name, c.client_type AS client_type
         FROM agent_proposals p JOIN agent_connections c ON c.id=p.connection_id
         WHERE c.subject=? AND p.status IN ('pending','applying') ORDER BY p.created_at, p.id`,
        subject,
      )
      .toArray()
      .map((row) => ({
        ...this.proposalFrom(row),
        connectionName: row.conn_name,
        clientType: row.client_type,
      }))
  }
  pendingProposalCount(connectionId: string) {
    const row = this.database.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM agent_proposals WHERE connection_id=? AND status IN ('pending','applying')",
        connectionId,
      )
      .toArray()[0]
    return row?.count ?? 0
  }
  expireProposals(now: number) {
    this.database.sql.exec(
      "UPDATE agent_proposals SET status='expired' WHERE status='pending' AND expires_at<=?",
      now,
    )
  }
  /** 最近 7 天内因冲突作废的提案；用于让用户看到没有自动应用的变更。 */
  listRecentConflicts(subject: string, now: number) {
    return this.database.sql
      .exec<ProposalRow & { conn_name: string; client_type: string }>(
        `SELECT p.*, c.name AS conn_name, c.client_type AS client_type
         FROM agent_proposals p JOIN agent_connections c ON c.id=p.connection_id
         WHERE c.subject=? AND p.status='conflict' AND p.decided_at IS NOT NULL AND p.decided_at>=?
         ORDER BY p.decided_at DESC, p.id DESC LIMIT 20`,
        subject,
        now - 7 * 24 * 3600 * 1000,
      )
      .toArray()
      .map((row) => ({
        ...this.proposalFrom(row),
        connectionName: row.conn_name,
        clientType: row.client_type,
      }))
  }
  /** 条件更新保证并发审批只有一次能进入 applying。 */
  claimProposal(id: string, now: number) {
    const row = this.database.sql
      .exec<{ id: string }>(
        "SELECT id FROM agent_proposals WHERE id=? AND status='pending' AND expires_at>?",
        id,
        now,
      )
      .toArray()[0]
    if (!row) return false
    this.database.sql.exec(
      "UPDATE agent_proposals SET status='applying', decided_at=? WHERE id=? AND status='pending'",
      now,
      id,
    )
    return true
  }
  finishProposal(
    id: string,
    status: 'applied' | 'denied' | 'conflict',
    revision: number | null,
    now: number,
    conflictReason: string | null = null,
  ) {
    this.database.sql.exec(
      'UPDATE agent_proposals SET status=?, applied_revision=?, decided_at=?, conflict_reason=? WHERE id=?',
      status,
      revision,
      now,
      conflictReason,
      id,
    )
  }
  purge(now: number) {
    this.database.transaction(() => {
      this.expireRequests(now)
      this.expireProposals(now)
      this.database.sql.exec(
        "DELETE FROM agent_requests WHERE status<>'pending' AND expires_at<=?",
        now - 3600 * 1000,
      )
      this.database.sql.exec('DELETE FROM agent_permits WHERE expires_at<=?', now - 3600 * 1000)
      this.database.sql.exec(
        "DELETE FROM agent_proposals WHERE status NOT IN ('pending','applying') AND expires_at<=?",
        now - 3600 * 1000,
      )
      this.database.sql.exec(
        'DELETE FROM agent_auto_writes WHERE created_at<=?',
        now - AGENT_LIMITS.accessRetentionMs,
      )
      this.database.sql.exec(
        'DELETE FROM agent_access WHERE at<=?',
        now - AGENT_LIMITS.accessRetentionMs,
      )
    })
  }
}

/** 资源或待办配额超限；由路由转换为 429/413。 */
export class AgentLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AgentLimitError'
  }
}
