import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ServerDatabase } from '../../server/database'
import { PersonalSpace } from '../../server/space'
import { addMapGroup, moveMapToGroup, renameMapGroup } from '../../src/domain/map-groups'
import { emptySpace } from '../../src/domain/types'
import { first, operation, seed } from '../helpers'

describe('Server 同步分组能力协商', () => {
  it('新客户端收到 mapGroups，旧客户端不会收到分组字段', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mindme-groups-'))
    const db = new ServerDatabase(join(dir, 'space.sqlite'))
    try {
      const space = new PersonalSpace(db)
      const before = seed()
      const grouped = moveMapToGroup(
        addMapGroup(before, '工作', 'group-a'),
        first(before).id,
        'group-a',
      )
      const boot = space.sync(0, [operation(emptySpace(), grouped, 'A', 1000)], 1000)
      expect(boot.results[0].status).toBe('accepted')
      const newClient = space.sync(boot.seq, [], 2000, { mapGroups: true })
      expect(newClient.mapGroups).toEqual(grouped.mapGroups)
      expect(newClient.changes).toEqual([])
      const oldClient = space.sync(boot.seq, [], 2000)
      expect(oldClient.mapGroups).toBeUndefined()
      expect(oldClient.changes).toEqual([])
      const fullOld = space.sync(0, [], 2000)
      expect(fullOld.space).toBeTruthy()
      expect(fullOld.space).not.toHaveProperty('mapGroups')
      const fullNew = space.sync(0, [], 2000, { mapGroups: true })
      expect(fullNew.space?.mapGroups).toEqual(grouped.mapGroups)
      expect(fullNew.mapGroups).toEqual(grouped.mapGroups)

      const renamed = renameMapGroup(grouped, 'group-a', '项目')
      const rename = space.sync(
        boot.seq,
        [operation(grouped, renamed, 'A', 3000, 2, boot.seq)],
        3000,
      )
      expect(rename.results[0].status).toBe('accepted')
      expect(rename.changes).toEqual([])
      expect(rename.mapGroups).toBeUndefined()
      const upgrade = space.sync(boot.seq, [], 4000, { mapGroups: true })
      expect(upgrade.mapGroups?.groups[0].name).toBe('项目')
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
