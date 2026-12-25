import type {
  AiConversationMessage,
  AiConversationMetaView,
  AiConversationSyncDeltaResponse,
  AiConversationView,
} from '../../shared/ai'
import type { AiDatabase } from './store'

export class AiConversationConflict extends Error {
  readonly code: 'deleted' | 'conflict'
  readonly current: AiConversationView | null
  constructor(code: 'deleted' | 'conflict', message: string, current: AiConversationView | null) {
    super(message)
    this.name = 'AiConversationConflict'
    this.code = code
    this.current = current
  }
}

interface ConversationRow {
  id: string
  title: string
  map_id: string | null
  mode: string
  draft_json: string | null
  created_at: number
  updated_at: number
  archived_at: number | null
  deleted_at: number | null
  rev: number
  reset_rev: number
  [key: string]: string | number | null
}

const schema = `
CREATE TABLE IF NOT EXISTS ai_conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  map_id TEXT,
  mode TEXT NOT NULL DEFAULT 'map',
  draft_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER,
  deleted_at INTEGER,
  rev INTEGER NOT NULL,
  reset_rev INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ai_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ai_messages_conversation ON ai_messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS ai_conversations_rev ON ai_conversations(rev);
CREATE TABLE IF NOT EXISTS ai_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  rev INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO ai_meta(id, rev) VALUES (1, 0);
`

const parseJson = <T>(raw: string | null): T | null => {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function normalizeMessage(raw: AiConversationMessage, seq: number): AiConversationMessage {
  const now = Date.now()
  return {
    ...raw,
    seq,
    ...(raw.createdAt === undefined ? { createdAt: now + seq } : {}),
    ...(raw.status === 'streaming' ? { status: 'interrupted' as const } : {}),
  }
}

export class AiConversationStore {
  constructor(private readonly database: AiDatabase) {
    database.transaction(() => {
      for (const statement of schema.split(';\n')) {
        const trimmed = statement.trim()
        if (trimmed) database.sql.exec(trimmed)
      }
      const conversationColumns = database.sql
        .exec<{ name: string }>('PRAGMA table_info(ai_conversations)')
        .toArray()
        .map((row) => row.name)
      if (!conversationColumns.includes('reset_rev'))
        database.sql.exec(
          'ALTER TABLE ai_conversations ADD COLUMN reset_rev INTEGER NOT NULL DEFAULT 0',
        )
      const messageColumns = database.sql
        .exec<{ name: string }>('PRAGMA table_info(ai_messages)')
        .toArray()
        .map((row) => row.name)
      if (!messageColumns.includes('rev'))
        database.sql.exec('ALTER TABLE ai_messages ADD COLUMN rev INTEGER NOT NULL DEFAULT 0')
    })
  }

  private readRev(): number {
    return (
      this.database.sql.exec<{ rev: number }>('SELECT rev FROM ai_meta WHERE id=1').toArray()[0]
        ?.rev ?? 0
    )
  }

  private nextRev(): number {
    const next = this.readRev() + 1
    this.database.sql.exec('UPDATE ai_meta SET rev=? WHERE id=1', next)
    return next
  }

  private messageRows(conversationId: string, since?: number): AiConversationMessage[] {
    const rows =
      since === undefined
        ? this.database.sql
            .exec<{ data_json: string; seq: number }>(
              'SELECT seq, data_json FROM ai_messages WHERE conversation_id=? ORDER BY seq',
              conversationId,
            )
            .toArray()
        : this.database.sql
            .exec<{ data_json: string; seq: number }>(
              'SELECT seq, data_json FROM ai_messages WHERE conversation_id=? AND rev>? ORDER BY seq',
              conversationId,
              since,
            )
            .toArray()
    return rows.flatMap((row) => {
      const parsed = parseJson<AiConversationMessage>(row.data_json)
      return parsed ? [{ ...parsed, seq: row.seq }] : []
    })
  }

  private hydrateMeta(row: ConversationRow): AiConversationMetaView {
    return {
      id: row.id,
      title: row.title,
      mapId: row.map_id,
      mode: row.mode === 'independent' ? 'independent' : 'map',
      draft: parseJson(row.draft_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at,
      deletedAt: row.deleted_at,
      rev: row.rev,
    }
  }

  private hydrate(row: ConversationRow): AiConversationView {
    return {
      ...this.hydrateMeta(row),
      messages: row.deleted_at === null ? this.messageRows(row.id) : [],
    }
  }

  /**
   * 只取 rev 之后变化的对话元数据和消息。
   * reset_rev 之后的变化（全量保存/新建）必须返回整份消息，客户端据此重置本地副本。
   */
  syncDeltas(since: number): AiConversationSyncDeltaResponse {
    const rows = this.database.sql
      .exec<ConversationRow>('SELECT * FROM ai_conversations WHERE rev>? ORDER BY rev', since)
      .toArray()
    return {
      rev: this.readRev(),
      conversations: rows.map((row) => {
        const full = row.deleted_at !== null || row.reset_rev > since
        return {
          ...this.hydrateMeta(row),
          full,
          messages: full
            ? row.deleted_at === null
              ? this.messageRows(row.id)
              : []
            : this.messageRows(row.id, since),
        }
      }),
    }
  }

  get(id: string): AiConversationView | null {
    const row = this.database.sql
      .exec<ConversationRow>('SELECT * FROM ai_conversations WHERE id=?', id)
      .toArray()[0]
    return row ? this.hydrate(row) : null
  }

  list(): AiConversationView[] {
    return this.database.sql
      .exec<ConversationRow>('SELECT * FROM ai_conversations ORDER BY updated_at DESC, id')
      .toArray()
      .map((row) => this.hydrate(row))
  }

  syncSince(since: number): { rev: number; conversations: AiConversationView[] } {
    const rows = this.database.sql
      .exec<ConversationRow>('SELECT * FROM ai_conversations WHERE rev>? ORDER BY rev', since)
      .toArray()
    return { rev: this.readRev(), conversations: rows.map((row) => this.hydrate(row)) }
  }

  /**
   * 全量保存一个对话快照。baseRev 必须等于服务器当前 rev；
   * 已删除的 id 不允许通过旧客户端副本复活。
   */
  save(input: AiConversationView, baseRev: number): AiConversationView {
    return this.database.transaction(() => {
      const existing = this.get(input.id)
      if (existing && existing.deletedAt !== null)
        throw new AiConversationConflict('deleted', '该对话已在其他设备删除，不能复活。', existing)
      if (existing && existing.rev !== baseRev)
        throw new AiConversationConflict('conflict', '该对话已在其他设备更新，请先同步。', existing)
      if (!existing && baseRev !== 0)
        throw new AiConversationConflict('conflict', '对话不存在或已被删除。', null)
      if (existing) {
        // 无法把未变更的快照写入新 rev，否则客户端重复保存会无限刷新。
        const unchanged =
          JSON.stringify({ ...existing, rev: 0 }) === JSON.stringify({ ...input, rev: 0 })
        if (unchanged) return existing
      }
      const now = Date.now()
      const rev = this.nextRev()
      const messages = input.messages.map((message, seq) => normalizeMessage(message, seq))
      if (existing) {
        this.database.sql.exec(
          `UPDATE ai_conversations SET title=?, map_id=?, mode=?, draft_json=?, updated_at=?, archived_at=?, rev=?, reset_rev=? WHERE id=?`,
          input.title,
          input.mapId,
          input.mode,
          input.draft ? JSON.stringify(input.draft) : null,
          input.updatedAt,
          input.archivedAt,
          rev,
          rev,
          input.id,
        )
        this.database.sql.exec('DELETE FROM ai_messages WHERE conversation_id=?', input.id)
      } else
        this.database.sql.exec(
          `INSERT INTO ai_conversations
            (id, title, map_id, mode, draft_json, created_at, updated_at, archived_at, deleted_at, rev, reset_rev)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          input.id,
          input.title,
          input.mapId,
          input.mode,
          input.draft ? JSON.stringify(input.draft) : null,
          input.createdAt || now,
          input.updatedAt || now,
          input.archivedAt,
          rev,
          rev,
        )
      for (const [seq, message] of messages.entries())
        this.database.sql.exec(
          'INSERT INTO ai_messages(id, conversation_id, seq, data_json, created_at, rev) VALUES(?,?,?,?,?,?)',
          message.id,
          input.id,
          seq,
          JSON.stringify(message),
          message.createdAt ?? now,
          rev,
        )
      return this.get(input.id)!
    })
  }

  /**
   * 增量保存：meta 写入完整小对象，消息只 upsert 变化项并在末尾追加新消息。
   * 删除/重排/新建由客户端回退 save（整份快照并重置 reset_rev）。
   */
  saveDelta(
    input: AiConversationView,
    baseRev: number,
    upsertMessages: AiConversationMessage[],
  ): { conversation: AiConversationMetaView; messages: AiConversationMessage[] } {
    return this.database.transaction(() => {
      const existing = this.get(input.id)
      if (existing && existing.deletedAt !== null)
        throw new AiConversationConflict('deleted', '该对话已在其他设备删除，不能复活。', existing)
      if (!existing) throw new AiConversationConflict('conflict', '对话不存在或已被删除。', null)
      if (existing.rev !== baseRev)
        throw new AiConversationConflict('conflict', '该对话已在其他设备更新，请先同步。', existing)
      const now = Date.now()
      const rev = this.nextRev()
      this.database.sql.exec(
        `UPDATE ai_conversations SET title=?, map_id=?, mode=?, draft_json=?, updated_at=?, archived_at=?, rev=? WHERE id=?`,
        input.title,
        input.mapId,
        input.mode,
        input.draft ? JSON.stringify(input.draft) : null,
        input.updatedAt,
        input.archivedAt,
        rev,
        input.id,
      )
      const rows = this.database.sql
        .exec<{ id: string; seq: number }>(
          'SELECT id, seq FROM ai_messages WHERE conversation_id=? ORDER BY seq',
          input.id,
        )
        .toArray()
      const existingSeqs = new Map(rows.map((row) => [row.id, row.seq]))
      let nextSeq = rows.reduce((max, row) => Math.max(max, row.seq), -1) + 1
      for (const raw of upsertMessages) {
        const previousSeq = existingSeqs.get(raw.id)
        const message = normalizeMessage(raw, previousSeq === undefined ? nextSeq : previousSeq)
        if (previousSeq !== undefined) {
          this.database.sql.exec(
            'UPDATE ai_messages SET data_json=?, rev=? WHERE id=? AND conversation_id=?',
            JSON.stringify(message),
            rev,
            raw.id,
            input.id,
          )
        } else {
          this.database.sql.exec(
            'INSERT INTO ai_messages(id, conversation_id, seq, data_json, created_at, rev) VALUES(?,?,?,?,?,?)',
            message.id,
            input.id,
            nextSeq,
            JSON.stringify(message),
            message.createdAt ?? now,
            rev,
          )
          nextSeq += 1
        }
      }
      const saved = this.get(input.id)!
      const upsertIds = new Set(upsertMessages.map((message) => message.id))
      return {
        conversation: this.hydrateMeta(
          this.database.sql
            .exec<ConversationRow>('SELECT * FROM ai_conversations WHERE id=?', input.id)
            .toArray()[0],
        ),
        messages: saved.messages.filter((message) => upsertIds.has(message.id)),
      }
    })
  }

  delete(id: string, baseRev: number): AiConversationView {
    return this.database.transaction(() => {
      const existing = this.get(id)
      if (!existing) {
        throw new AiConversationConflict('conflict', '对话不存在。', null)
      }
      if (existing.deletedAt !== null) return existing
      if (existing.rev !== baseRev)
        throw new AiConversationConflict('conflict', '该对话已在其他设备更新，请先同步。', existing)
      const rev = this.nextRev()
      const now = Date.now()
      this.database.sql.exec(
        'UPDATE ai_conversations SET deleted_at=?, updated_at=?, archived_at=NULL, rev=?, reset_rev=? WHERE id=?',
        now,
        now,
        rev,
        rev,
        id,
      )
      this.database.sql.exec('DELETE FROM ai_messages WHERE conversation_id=?', id)
      return this.get(id)!
    })
  }
}
