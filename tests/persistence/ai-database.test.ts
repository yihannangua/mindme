import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { DB_VERSION, LocalDatabase } from '../../src/persistence/database'
import { emptySpace, type LocalSnapshot } from '../../src/domain/types'
import { operation, seed } from '../helpers'

const snapshot = (): LocalSnapshot => {
  const space = seed()
  return {
    schemaVersion: 1,
    space,
    outbox: [operation(emptySpace(), space)],
    drafts: [],
    deviceId: 'device-a',
    deviceSeq: 1,
    serverSeq: 0,
    ownerSub: null,
  }
}

describe('主数据库保持 v1 与独立 AI IndexedDB', () => {
  it('主数据库保持 v1 且不含 AI stores；独立 AI 库持久化对话，旧版快照仍可打开', async () => {
    const name = crypto.randomUUID()
    const original = snapshot()
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(name, 1)
      request.onupgradeneeded = () => {
        for (const store of [
          'maps',
          'nodes',
          'markers',
          'tabs',
          'snapshots',
          'trash',
          'outbox',
          'metadata',
          'quarantine',
        ])
          request.result.createObjectStore(store)
      }
      request.onsuccess = () => {
        const db = request.result
        const tx = db.transaction('metadata', 'readwrite')
        tx.objectStore('metadata').put(original, 'snapshot')
        tx.objectStore('metadata').put(1, 'generation')
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onabort = () => reject(tx.error ?? new Error('v1 种子事务中止'))
      }
      request.onerror = () => reject(request.error)
    })

    expect(DB_VERSION).toBe(1)
    const db = await LocalDatabase.open(name)
    const loaded = await db.load()
    expect(loaded?.space).toEqual(original.space)
    const conversation = {
      id: 'conv-persist-1',
      title: '刷新后还在',
      mapId: null,
      mode: 'independent' as const,
      draft: null,
      messages: [
        {
          id: 'u-persist-1',
          role: 'user' as const,
          content: '你好',
          status: 'complete' as const,
          createdAt: 1000,
        },
      ],
      createdAt: 1000,
      updatedAt: 1000,
      archivedAt: null,
      deletedAt: null,
      rev: 3,
    }
    await db.replaceAiConversations([conversation])
    await db.setAiMeta('lastSyncRev', 7)
    expect(await db.listAiConversations()).toEqual([conversation])
    expect(await db.getAiMeta('lastSyncRev')).toBe(7)
    const raw = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    expect(raw.version).toBe(1)
    expect(raw.objectStoreNames.contains('aiConversations')).toBe(false)
    raw.close()
    db.close()

    const reopened = await LocalDatabase.open(name)
    expect(await reopened.listAiConversations()).toEqual([conversation])
    expect(await reopened.getAiMeta('lastSyncRev')).toBe(7)
    expect((await reopened.load())?.space).toEqual(original.space)
    reopened.close()
  })

  it('AI 对话替换是原子写入：旧对话不残留，重开后可读回相同数组', async () => {
    const name = crypto.randomUUID()
    const db = await LocalDatabase.open(name)
    const base = {
      mapId: null,
      mode: 'independent' as const,
      draft: null,
      messages: [],
      createdAt: 1,
      updatedAt: 1,
      archivedAt: null,
      deletedAt: null,
      rev: 1,
    }
    await db.replaceAiConversations([
      { ...base, id: 'conv-a', title: 'A' },
      { ...base, id: 'conv-b', title: 'B' },
    ])
    await db.replaceAiConversations([{ ...base, id: 'conv-a', title: 'A2' }])
    expect(await db.listAiConversations()).toEqual([{ ...base, id: 'conv-a', title: 'A2' }])
    db.close()
    const reopened = await LocalDatabase.open(name)
    expect(await reopened.listAiConversations()).toEqual([{ ...base, id: 'conv-a', title: 'A2' }])
    reopened.close()
  })

  it('兼容本分支曾产生的 v2 主数据库：回退打开并将旧 AI 对话/同步状态迁移到独立 AI 库', async () => {
    const name = crypto.randomUUID()
    const original = snapshot()
    const conversation = {
      id: 'conv-legacy-v2',
      title: '旧 v2 AI 对话',
      mapId: null,
      mode: 'independent' as const,
      draft: null,
      messages: [],
      createdAt: 1,
      updatedAt: 1,
      archivedAt: null,
      deletedAt: null,
      rev: 1,
    }
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(name, 2)
      request.onupgradeneeded = () => {
        for (const store of [
          'maps',
          'nodes',
          'markers',
          'tabs',
          'snapshots',
          'trash',
          'outbox',
          'metadata',
          'quarantine',
          'aiConversations',
          'aiMeta',
        ])
          request.result.createObjectStore(store)
      }
      request.onsuccess = () => {
        const tx = request.result.transaction(
          ['metadata', 'aiConversations', 'aiMeta'],
          'readwrite',
        )
        tx.objectStore('metadata').put(original, 'snapshot')
        tx.objectStore('metadata').put(1, 'generation')
        tx.objectStore('aiConversations').put(conversation, conversation.id)
        tx.objectStore('aiMeta').put(9, 'lastSyncRev')
        tx.oncomplete = () => {
          request.result.close()
          resolve()
        }
        tx.onabort = () => reject(tx.error)
      }
      request.onerror = () => reject(request.error)
    })
    const db = await LocalDatabase.open(name)
    expect((await db.load())?.space).toEqual(original.space)
    expect(await db.listAiConversations()).toEqual([conversation])
    expect(await db.getAiMeta('lastSyncRev')).toBe(9)
    db.close()
  })
})
