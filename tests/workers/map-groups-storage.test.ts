import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { initializeStorage, persistState, readMapGroups } from '../../workers/space-object/storage'
import { loadState } from '../../shared/state'
import { addMapGroup, moveMapToGroup } from '../../src/domain/map-groups'
import { emptySpace } from '../../src/domain/types'
import { mergeOperation, newServerState } from '../../src/sync/protocol'
import { first, operation, seed } from '../helpers'

function database() {
  const db = new DatabaseSync(':memory:')
  const sql = {
    exec(query: string, ...bindings: (string | number | null)[]) {
      if (query.trim().split(';').filter(Boolean).length > 1) {
        db.exec(query)
        return { toArray: () => [] }
      }
      const statement = db.prepare(query)
      if (statement.columns().length) {
        const rows = statement.all(...bindings)
        return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }
      }
      statement.run(...bindings)
      return { toArray: () => [] }
    },
  }
  return { db, sql: sql as unknown as SqlStorage }
}

describe('分组服务端持久化', () => {
  it('持久化 mapGroups 元数据并可随状态加载', () => {
    const { db, sql } = database()
    initializeStorage(sql)
    const base = seed()
    const grouped = moveMapToGroup(addMapGroup(base, '工作', 'group-a'), first(base).id, 'group-a')
    const before = mergeOperation(newServerState(), operation(emptySpace(), base), 1000).state
    const after = mergeOperation(
      before,
      operation(base, grouped, 'A', 2000, 1, before.seq),
      3000,
    ).state
    persistState(sql, newServerState(), before, 1000)
    persistState(sql, before, after, 3000)
    expect(readMapGroups(sql)?.groups).toEqual(grouped.mapGroups?.groups)
    expect(loadState(sql).space.mapGroups).toEqual(grouped.mapGroups)
    // 旧库没有 mapGroups key 时正常读取为空
    db.prepare("DELETE FROM metadata WHERE key='mapGroups'").run()
    expect(loadState(sql).space.mapGroups).toBeUndefined()
    db.close()
  })
})
