import { randomUUID } from 'node:crypto'
import type { SqlValue, StorageSql } from '../../shared/storage'
import {
  AI_WRITE_DEFAULT_LIMITS,
  AI_WRITE_DEFAULT_POLICY,
  AI_WRITE_OPERATIONS,
  AI_USAGE_DEFAULT_LIMITS,
  type AiProviderView,
  type AiUsageLimits,
  type AiUsageSummaryView,
  type AiUsageRecordView,
  type AiUsageHistoryRecordView,
  type AiProposalStatus,
  type AiWriteLimits,
  type AiWriteOperation,
  type AiWritePolicy,
} from '../../shared/ai'
import type { ProposalOp } from '../agent/proposals'

export interface AiDatabase {
  sql: StorageSql
  transaction<T>(action: () => T): T
}

export interface AiProviderRecord {
  id: string
  name: string
  baseUrl: string
  apiKeyEnc: string | null
  keyHint: string
  defaultModel: string
  models: string[]
  modelsFetchedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface AiDefaultSettings {
  defaultProviderId: string | null
  defaultModel: string | null
  updatedAt: number | null
}

export interface AiProviderCreate {
  id: string
  name: string
  baseUrl: string
  apiKeyEnc: string | null
  keyHint: string
  defaultModel: string
}

export interface AiProviderPatch {
  name?: string
  baseUrl?: string
  /** undefined 表示保持原密钥；null 表示显式清除。 */
  apiKeyEnc?: string | null
  keyHint?: string
  defaultModel?: string
  models?: string[]
  modelsFetchedAt?: number | null
}

export interface AiWriteConfig {
  policy: AiWritePolicy
  limits: AiWriteLimits
}

export interface AiProposalRecord {
  id: string
  requestId: string
  conversationId: string | null
  mapId: string
  mapTitle: string
  summary: string
  ops: ProposalOp[]
  kinds: AiWriteOperation[]
  affectedNodes: number
  allowedNodeIds: string[]
  status: AiProposalStatus
  version: number
  createdAt: number
  expiresAt: number
  decidedAt: number | null
  appliedRevision: number | null
  conflictReason: string | null
}

export interface AiAutoWriteRecord {
  id: string
  requestId: string
  conversationId: string | null
  mapId: string
  day: string
  affectedNodes: number
  kinds: AiWriteOperation[]
  createdAt: number
}

const schema = `CREATE TABLE IF NOT EXISTS ai_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key_enc TEXT,
  key_hint TEXT NOT NULL DEFAULT '',
  default_model TEXT NOT NULL DEFAULT '',
  models_json TEXT NOT NULL DEFAULT '[]',
  models_fetched_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  default_provider_id TEXT,
  default_model TEXT,
  updated_at INTEGER NOT NULL,
  write_policy_json TEXT,
  write_limits_json TEXT
);
CREATE TABLE IF NOT EXISTS ai_proposals (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  conversation_id TEXT,
  map_id TEXT NOT NULL,
  map_title TEXT NOT NULL,
  summary TEXT NOT NULL,
  ops_json TEXT NOT NULL,
  kinds_json TEXT NOT NULL,
  affected_nodes INTEGER NOT NULL,
  scope_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  applied_revision INTEGER,
  conflict_reason TEXT
);
CREATE INDEX IF NOT EXISTS ai_proposals_status ON ai_proposals(status, expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS ai_proposals_request ON ai_proposals(request_id);
CREATE TABLE IF NOT EXISTS ai_auto_writes (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  conversation_id TEXT,
  map_id TEXT NOT NULL,
  day TEXT NOT NULL,
  affected_nodes INTEGER NOT NULL,
  kinds_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_auto_writes_day ON ai_auto_writes(day);
CREATE TABLE IF NOT EXISTS ai_usage (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  conversation_id TEXT,
  request_id TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  usage_known INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'turn'
);
CREATE INDEX IF NOT EXISTS ai_usage_day ON ai_usage(day);
CREATE INDEX IF NOT EXISTS ai_usage_at ON ai_usage(at);`

type ProviderRow = {
  id: string
  name: string
  base_url: string
  api_key_enc: string | null
  key_hint: string
  default_model: string
  models_json: string
  models_fetched_at: number | null
  created_at: number
  updated_at: number
}

function parseModels(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function safePolicy(raw: string | null | undefined): AiWritePolicy {
  const parsed = parseJson<Record<string, unknown> | null>(raw, null)
  const policy: AiWritePolicy = { ...AI_WRITE_DEFAULT_POLICY }
  if (!parsed) return policy
  for (const operation of AI_WRITE_OPERATIONS) {
    const value = parsed[operation]
    if (value === 'off' || value === 'confirm' || value === 'auto') policy[operation] = value
  }
  return policy
}

function safeLimits(raw: string | null | undefined): AiWriteLimits {
  const parsed = parseJson<Record<string, unknown> | null>(raw, null)
  if (!parsed) return { ...AI_WRITE_DEFAULT_LIMITS }
  const single = parsed.singleNodes
  const daily = parsed.dailyNodes
  if (
    !Number.isSafeInteger(single) ||
    !Number.isSafeInteger(daily) ||
    Number(single) < 1 ||
    Number(daily) < 1 ||
    Number(single) > Number(daily)
  )
    return { ...AI_WRITE_DEFAULT_LIMITS }
  return { singleNodes: Number(single), dailyNodes: Number(daily) }
}

function toProposalRecord(row: AiProposalRow): AiProposalRecord {
  return {
    id: row.id,
    requestId: row.request_id,
    conversationId: row.conversation_id,
    mapId: row.map_id,
    mapTitle: row.map_title,
    summary: row.summary,
    ops: parseJson<ProposalOp[]>(row.ops_json, []),
    kinds: parseJson<AiWriteOperation[]>(row.kinds_json, []).filter((item) =>
      (AI_WRITE_OPERATIONS as readonly string[]).includes(item),
    ),
    affectedNodes: row.affected_nodes,
    allowedNodeIds: parseJson<string[]>(row.scope_ids_json, []),
    status: row.status as AiProposalStatus,
    version: row.version,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    appliedRevision: row.applied_revision,
    conflictReason: row.conflict_reason,
  }
}

type AiProposalRow = {
  id: string
  request_id: string
  conversation_id: string | null
  map_id: string
  map_title: string
  summary: string
  ops_json: string
  kinds_json: string
  affected_nodes: number
  scope_ids_json: string
  status: string
  version: number
  created_at: number
  expires_at: number
  decided_at: number | null
  applied_revision: number | null
  conflict_reason: string | null
}

function toRecord(row: ProviderRow): AiProviderRecord {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    apiKeyEnc: row.api_key_enc,
    keyHint: row.key_hint,
    defaultModel: row.default_model,
    models: parseModels(row.models_json),
    modelsFetchedAt: row.models_fetched_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** AI 助手的模型连接与默认设置存储。只新增 ai_* 表，不改动同步或MCP 连接的表。 */
export class AiStore {
  constructor(private readonly database: AiDatabase) {
    database.transaction(() => {
      for (const statement of schema.split(';\n')) {
        const trimmed = statement.trim()
        if (trimmed) database.sql.exec(trimmed)
      }
      // M1 创建的旧库没有 M2 的写入策略列；按需增量 ALTER，保留已有连接与默认模型。
      const columns = database.sql
        .exec<{ name: string }>('PRAGMA table_info(ai_settings)')
        .toArray()
        .map((row) => row.name)
      if (!columns.includes('write_policy_json'))
        database.sql.exec('ALTER TABLE ai_settings ADD COLUMN write_policy_json TEXT')
      if (!columns.includes('write_limits_json'))
        database.sql.exec('ALTER TABLE ai_settings ADD COLUMN write_limits_json TEXT')
      if (!columns.includes('usage_limits_json'))
        database.sql.exec('ALTER TABLE ai_settings ADD COLUMN usage_limits_json TEXT')
    })
  }

  listProviders(): AiProviderRecord[] {
    return this.database.sql
      .exec<ProviderRow>('SELECT * FROM ai_providers ORDER BY created_at, id')
      .toArray()
      .map(toRecord)
  }

  getProvider(id: string): AiProviderRecord | null {
    const row = this.database.sql
      .exec<ProviderRow>('SELECT * FROM ai_providers WHERE id=?', id)
      .toArray()[0]
    return row ? toRecord(row) : null
  }

  createProvider(input: AiProviderCreate, now: number): AiProviderRecord {
    const id = input.id
    this.database.sql.exec(
      `INSERT INTO ai_providers
        (id, name, base_url, api_key_enc, key_hint, default_model, models_json, models_fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.baseUrl,
      input.apiKeyEnc,
      input.keyHint,
      input.defaultModel,
      '[]',
      null,
      now,
      now,
    )
    const created = this.getProvider(id)
    if (!created) throw new Error('保存模型连接失败')
    return created
  }

  updateProvider(id: string, patch: AiProviderPatch, now: number): AiProviderRecord | null {
    const sets: string[] = []
    const values: SqlValue[] = []
    if (patch.name !== undefined) {
      sets.push('name=?')
      values.push(patch.name)
    }
    if (patch.baseUrl !== undefined) {
      sets.push('base_url=?')
      values.push(patch.baseUrl)
    }
    if (patch.apiKeyEnc !== undefined) {
      sets.push('api_key_enc=?')
      values.push(patch.apiKeyEnc)
    }
    if (patch.keyHint !== undefined) {
      sets.push('key_hint=?')
      values.push(patch.keyHint)
    }
    if (patch.defaultModel !== undefined) {
      sets.push('default_model=?')
      values.push(patch.defaultModel)
    }
    if (patch.models !== undefined) {
      sets.push('models_json=?')
      values.push(JSON.stringify(patch.models))
    }
    if (patch.modelsFetchedAt !== undefined) {
      sets.push('models_fetched_at=?')
      values.push(patch.modelsFetchedAt)
    }
    if (!sets.length) return this.getProvider(id)
    sets.push('updated_at=?')
    values.push(now, id)
    this.database.sql.exec(`UPDATE ai_providers SET ${sets.join(', ')} WHERE id=?`, ...values)
    return this.getProvider(id)
  }

  updateProviderModels(id: string, models: string[], now: number): AiProviderRecord | null {
    return this.updateProvider(id, { models, modelsFetchedAt: now }, now)
  }

  deleteProvider(id: string): boolean {
    const existing = this.getProvider(id)
    if (!existing) return false
    this.database.transaction(() => {
      this.database.sql.exec('DELETE FROM ai_providers WHERE id=?', id)
      const defaults = this.readDefaults()
      if (defaults.defaultProviderId === id) this.writeDefaults(null, null, Date.now())
    })
    return true
  }

  readDefaults(): AiDefaultSettings {
    const row = this.database.sql
      .exec<{
        default_provider_id: string | null
        default_model: string | null
        updated_at: number
      }>('SELECT default_provider_id, default_model, updated_at FROM ai_settings WHERE id=1')
      .toArray()[0]
    return row
      ? {
          defaultProviderId: row.default_provider_id,
          defaultModel: row.default_model,
          updatedAt: row.updated_at,
        }
      : { defaultProviderId: null, defaultModel: null, updatedAt: null }
  }

  writeDefaults(defaultProviderId: string | null, defaultModel: string | null, now: number): void {
    this.database.sql.exec(
      `INSERT INTO ai_settings (id, default_provider_id, default_model, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         default_provider_id=excluded.default_provider_id,
         default_model=excluded.default_model,
         updated_at=excluded.updated_at`,
      defaultProviderId,
      defaultModel,
      now,
    )
  }

  readWriteConfig(): AiWriteConfig {
    const row = this.database.sql
      .exec<{ write_policy_json: string | null; write_limits_json: string | null }>(
        'SELECT write_policy_json, write_limits_json FROM ai_settings WHERE id=1',
      )
      .toArray()[0]
    return {
      policy: safePolicy(row?.write_policy_json),
      limits: safeLimits(row?.write_limits_json),
    }
  }

  writeWriteConfig(policy: AiWritePolicy, limits: AiWriteLimits, now: number): void {
    this.database.sql.exec(
      `INSERT INTO ai_settings (id, default_provider_id, default_model, updated_at, write_policy_json, write_limits_json)
       VALUES (1, NULL, NULL, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         write_policy_json=excluded.write_policy_json,
         write_limits_json=excluded.write_limits_json,
         updated_at=excluded.updated_at`,
      now,
      JSON.stringify(policy),
      JSON.stringify(limits),
    )
  }

  readUsageLimits(): AiUsageLimits {
    const row = this.database.sql
      .exec<{ usage_limits_json: string | null }>(
        'SELECT usage_limits_json FROM ai_settings WHERE id=1',
      )
      .toArray()[0]
    const parsed = parseJson<Record<string, unknown> | null>(row?.usage_limits_json ?? null, null)
    if (!parsed) return { ...AI_USAGE_DEFAULT_LIMITS }
    const dailyCalls = parsed.dailyCalls
    const maxOutputTokens = parsed.maxOutputTokens
    const historyDays = parsed.historyDays
    if (
      !Number.isSafeInteger(dailyCalls) ||
      !Number.isSafeInteger(maxOutputTokens) ||
      Number(dailyCalls) < 1 ||
      Number(dailyCalls) > 100000 ||
      Number(maxOutputTokens) < 1 ||
      Number(maxOutputTokens) > 1000000 ||
      (historyDays !== undefined &&
        (typeof historyDays !== 'number' ||
          !Number.isSafeInteger(historyDays) ||
          historyDays < 0 ||
          historyDays > 3650))
    )
      return { ...AI_USAGE_DEFAULT_LIMITS }
    return {
      dailyCalls: Number(dailyCalls),
      maxOutputTokens: Number(maxOutputTokens),
      historyDays:
        historyDays === undefined ? AI_USAGE_DEFAULT_LIMITS.historyDays : Number(historyDays),
    }
  }

  writeUsageLimits(limits: AiUsageLimits, now: number): void {
    this.database.sql.exec(
      `INSERT INTO ai_settings (id, default_provider_id, default_model, updated_at, usage_limits_json)
       VALUES (1, NULL, NULL, ?, ?)
       ON CONFLICT(id) DO UPDATE SET usage_limits_json=excluded.usage_limits_json, updated_at=excluded.updated_at`,
      now,
      JSON.stringify(limits),
    )
  }

  countUsageCalls(day: string): number {
    return Number(
      this.database.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM ai_usage WHERE day=? AND kind='turn'",
          day,
        )
        .toArray()[0]?.count ?? 0,
    )
  }

  hasUsageRequest(requestId: string): boolean {
    return (
      this.database.sql
        .exec<{ id: string }>('SELECT id FROM ai_usage WHERE request_id=? LIMIT 1', requestId)
        .toArray().length > 0
    )
  }

  /**
   * 原子占用 requestId 并写入 usage。同一 requestId 已存在时返回 false，
   * 用于 turn 幂等（重复 HTTP 请求不再调用上游/重复计调用）。
   */
  startUsage(input: {
    id: string
    at: number
    day: string
    providerId: string
    model: string
    conversationId: string | null
    requestId: string
    kind?: string
  }): boolean {
    return this.database.transaction(() => {
      const exists = this.database.sql
        .exec<{ id: string }>('SELECT id FROM ai_usage WHERE request_id=? LIMIT 1', input.requestId)
        .toArray()[0]
      if (exists) return false
      this.database.sql.exec(
        `INSERT INTO ai_usage
          (id, at, day, provider_id, model, conversation_id, request_id, input_tokens, output_tokens, usage_known, ok, duration_ms, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, 0, ?)`,
        input.id,
        input.at,
        input.day,
        input.providerId,
        input.model,
        input.conversationId,
        input.requestId,
        input.kind ?? 'turn',
      )
      return true
    })
  }

  finishUsage(
    id: string,
    result: {
      inputTokens: number | null
      outputTokens: number | null
      known: boolean
      ok: boolean
      durationMs: number
    },
  ): void {
    this.database.sql.exec(
      'UPDATE ai_usage SET input_tokens=?, output_tokens=?, usage_known=?, ok=?, duration_ms=? WHERE id=?',
      result.inputTokens,
      result.outputTokens,
      result.known ? 1 : 0,
      result.ok ? 1 : 0,
      Math.max(0, Math.round(result.durationMs)),
      id,
    )
  }

  usageHistory(
    limit: number,
    offset: number,
  ): { records: AiUsageHistoryRecordView[]; total: number } {
    const total = Number(
      this.database.sql
        .exec<{ count: number }>('SELECT COUNT(*) AS count FROM ai_usage')
        .toArray()[0]?.count ?? 0,
    )
    const rows = this.database.sql
      .exec<{
        id: string
        at: number
        day: string
        kind: string
        provider_id: string
        model: string
        conversation_id: string | null
        input_tokens: number | null
        output_tokens: number | null
        usage_known: number
        ok: number
        duration_ms: number
        request_id: string
      }>(
        `SELECT id, at, day, kind, provider_id, model, conversation_id, request_id,
                input_tokens, output_tokens, usage_known, ok, duration_ms
         FROM ai_usage ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`,
        limit,
        offset,
      )
      .toArray()
    return {
      total,
      records: rows.map((row) => ({
        id: row.id,
        at: row.at,
        day: row.day,
        kind: row.kind,
        requestId: row.request_id,
        providerId: row.provider_id,
        model: row.model,
        conversationId: row.conversation_id,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        known: row.usage_known === 1,
        ok: row.ok === 1,
        durationMs: row.duration_ms,
      })),
    }
  }

  allUsageHistory(): AiUsageHistoryRecordView[] {
    const total = Number(
      this.database.sql
        .exec<{ count: number }>('SELECT COUNT(*) AS count FROM ai_usage')
        .toArray()[0]?.count ?? 0,
    )
    const result: AiUsageHistoryRecordView[] = []
    const page = 200
    for (let offset = 0; offset < total; offset += page)
      result.push(...this.usageHistory(page, offset).records)
    return result
  }

  /** 只清理自然日早于 beforeDay 的记录；今天的用量与限额计数保持不动。 */
  clearUsageBefore(beforeDay: string): number {
    return this.database.transaction(() => {
      const count = Number(
        this.database.sql
          .exec<{ count: number }>(
            'SELECT COUNT(*) AS count FROM ai_usage WHERE day < ?',
            beforeDay,
          )
          .toArray()[0]?.count ?? 0,
      )
      if (count) this.database.sql.exec('DELETE FROM ai_usage WHERE day < ?', beforeDay)
      return count
    })
  }

  usageSummary(day: string, dailyCallLimit: number, recentLimit = 20): AiUsageSummaryView {
    const stats = this.database.sql
      .exec<{
        calls: number
        input_sum: number | null
        output_sum: number | null
        known_calls: number | null
        unknown_calls: number | null
      }>(
        `SELECT COUNT(*) AS calls,
                SUM(CASE WHEN usage_known=1 THEN input_tokens ELSE 0 END) AS input_sum,
                SUM(CASE WHEN usage_known=1 THEN output_tokens ELSE 0 END) AS output_sum,
                SUM(CASE WHEN usage_known=1 THEN 1 ELSE 0 END) AS known_calls,
                SUM(CASE WHEN usage_known=0 THEN 1 ELSE 0 END) AS unknown_calls
         FROM ai_usage WHERE day=? AND kind='turn'`,
        day,
      )
      .toArray()[0]
    const recent = this.database.sql
      .exec<{
        at: number
        provider_id: string
        model: string
        conversation_id: string | null
        input_tokens: number | null
        output_tokens: number | null
        usage_known: number
        ok: number
        duration_ms: number
      }>('SELECT * FROM ai_usage ORDER BY at DESC, id DESC LIMIT ?', recentLimit)
      .toArray()
      .map<AiUsageRecordView>((row) => ({
        at: row.at,
        providerId: row.provider_id,
        model: row.model,
        conversationId: row.conversation_id,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        known: row.usage_known === 1,
        ok: row.ok === 1,
        durationMs: row.duration_ms,
      }))
    return {
      day,
      calls: Number(stats?.calls ?? 0),
      dailyCallLimit,
      inputTokens: Number(stats?.known_calls ?? 0) > 0 ? Number(stats?.input_sum ?? 0) : null,
      outputTokens: Number(stats?.known_calls ?? 0) > 0 ? Number(stats?.output_sum ?? 0) : null,
      unknownCalls: Number(stats?.unknown_calls ?? 0),
      recent,
    }
  }

  expireProposals(now: number): void {
    this.database.sql.exec(
      "UPDATE ai_proposals SET status='expired' WHERE status='pending' AND expires_at<=?",
      now,
    )
  }

  getProposal(id: string): AiProposalRecord | null {
    const row = this.database.sql
      .exec<AiProposalRow>('SELECT * FROM ai_proposals WHERE id=?', id)
      .toArray()[0]
    return row ? toProposalRecord(row) : null
  }

  findProposalByRequest(requestId: string): AiProposalRecord | null {
    const row = this.database.sql
      .exec<AiProposalRow>('SELECT * FROM ai_proposals WHERE request_id=?', requestId)
      .toArray()[0]
    return row ? toProposalRecord(row) : null
  }

  createProposal(input: {
    requestId: string
    conversationId: string | null
    mapId: string
    mapTitle: string
    summary: string
    ops: ProposalOp[]
    kinds: AiWriteOperation[]
    affectedNodes: number
    allowedNodeIds: string[]
    now: number
    expiresAt: number
  }): AiProposalRecord {
    const id = randomUUID()
    this.database.sql.exec(
      `INSERT INTO ai_proposals
       (id, request_id, conversation_id, map_id, map_title, summary, ops_json, kinds_json,
        affected_nodes, scope_ids_json, status, version, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?)`,
      id,
      input.requestId,
      input.conversationId,
      input.mapId,
      input.mapTitle,
      input.summary,
      JSON.stringify(input.ops),
      JSON.stringify(input.kinds),
      input.affectedNodes,
      JSON.stringify(input.allowedNodeIds),
      input.now,
      input.expiresAt,
    )
    return this.getProposal(id)!
  }

  updateProposalOps(
    id: string,
    expectedVersion: number,
    ops: ProposalOp[],
    kinds: AiWriteOperation[],
    affectedNodes: number,
  ): boolean {
    const existing = this.getProposal(id)
    if (!existing || existing.status !== 'pending' || existing.version !== expectedVersion)
      return false
    this.database.sql.exec(
      "UPDATE ai_proposals SET ops_json=?, kinds_json=?, affected_nodes=?, version=version+1 WHERE id=? AND status='pending' AND version=?",
      JSON.stringify(ops),
      JSON.stringify(kinds),
      affectedNodes,
      id,
      expectedVersion,
    )
    // 并发保护：只有版本确实前进时才报告成功。
    return (this.getProposal(id)?.version ?? -1) === expectedVersion + 1
  }

  claimProposal(id: string, now: number): boolean {
    const row = this.database.sql
      .exec<{ id: string }>(
        "SELECT id FROM ai_proposals WHERE id=? AND status='pending' AND expires_at>?",
        id,
        now,
      )
      .toArray()[0]
    if (!row) return false
    this.database.sql.exec(
      "UPDATE ai_proposals SET status='applying', decided_at=? WHERE id=? AND status='pending'",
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
  ): void {
    this.database.sql.exec(
      'UPDATE ai_proposals SET status=?, applied_revision=?, decided_at=?, conflict_reason=? WHERE id=?',
      status,
      revision,
      now,
      conflictReason,
      id,
    )
  }

  dailyAutoWriteNodes(day: string): number {
    const row = this.database.sql
      .exec<{ total: number | null }>(
        'SELECT SUM(affected_nodes) AS total FROM ai_auto_writes WHERE day=?',
        day,
      )
      .toArray()[0]
    return Number(row?.total ?? 0)
  }

  findAutoWrite(requestId: string): AiAutoWriteRecord | null {
    const row = this.database.sql
      .exec<{
        id: string
        request_id: string
        conversation_id: string | null
        map_id: string
        day: string
        affected_nodes: number
        kinds_json: string
        created_at: number
      }>('SELECT * FROM ai_auto_writes WHERE request_id=?', requestId)
      .toArray()[0]
    return row
      ? {
          id: row.id,
          requestId: row.request_id,
          conversationId: row.conversation_id,
          mapId: row.map_id,
          day: row.day,
          affectedNodes: row.affected_nodes,
          kinds: parseJson<AiWriteOperation[]>(row.kinds_json, []),
          createdAt: row.created_at,
        }
      : null
  }

  recordAutoWrite(input: Omit<AiAutoWriteRecord, 'id'>): void {
    this.database.sql.exec(
      `INSERT INTO ai_auto_writes
       (id, request_id, conversation_id, map_id, day, affected_nodes, kinds_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(),
      input.requestId,
      input.conversationId,
      input.mapId,
      input.day,
      input.affectedNodes,
      JSON.stringify(input.kinds),
      input.createdAt,
    )
  }

  toView(record: AiProviderRecord, defaultProviderId: string | null): AiProviderView {
    return {
      id: record.id,
      name: record.name,
      baseUrl: record.baseUrl,
      keyHint: record.keyHint,
      defaultModel: record.defaultModel,
      models: record.models,
      modelsFetchedAt: record.modelsFetchedAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      isDefault: record.id === defaultProviderId,
      hasKey: !!record.apiKeyEnc,
    }
  }
}
