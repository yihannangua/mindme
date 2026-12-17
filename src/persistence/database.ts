import { validateSpace } from '../domain/model'
import {
  assert,
  clone,
  equal,
  SCHEMA_VERSION,
  type Change,
  type LocalSnapshot,
  type MindMap,
  type Space,
} from '../domain/types'

export const DB_VERSION = 1
const STORES = [
  'maps',
  'nodes',
  'markers',
  'tabs',
  'snapshots',
  'trash',
  'outbox',
  'metadata',
  'quarantine',
] as const
export interface SaveOptions {
  // 应用层已完成校验并通过 diff 得到变更时，可跳过全量扫描与重复校验。
  changes?: Change[]
  validated?: boolean
}
export class LocalDatabase {
  private generation = 0
  private lastSaved: LocalSnapshot | null = null
  private lastServerSpace: Space | undefined
  private fullSync = true
  private constructor(private db: IDBDatabase) {}
  static open(name = 'mindme.v1'): Promise<LocalDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, DB_VERSION)
      request.onupgradeneeded = () => {
        for (const name of STORES)
          if (!request.result.objectStoreNames.contains(name))
            request.result.createObjectStore(name)
      }
      request.onsuccess = () => {
        const database = new LocalDatabase(request.result)
        request.result.onversionchange = () => database.close()
        resolve(database)
      }
      request.onerror = () => reject(request.error ?? new Error('无法打开本地数据库'))
      request.onblocked = () => reject(new Error('数据库升级被其他标签页阻塞，请关闭旧页面后重试'))
    })
  }
  close() {
    this.db.close()
  }
  async load(): Promise<LocalSnapshot | null> {
    const { generation, value } = await new Promise<{
      generation: number
      value: LocalSnapshot | undefined
    }>((resolve, reject) => {
      const tx = this.db.transaction('metadata', 'readonly')
      const store = tx.objectStore('metadata')
      const generation = store.get('generation'),
        value = store.get('snapshot')
      tx.oncomplete = () =>
        resolve({ generation: Number(generation.result ?? 0), value: value.result })
      tx.onabort = () => reject(tx.error ?? new Error('读取本地快照失败'))
    })
    this.generation = generation
    if (!value) return null
    try {
      validateSnapshot(value)
      this.lastSaved = clone({ ...value, serverSpace: undefined })
      this.lastServerSpace = value.serverSpace
      this.fullSync = false
      return value
    } catch (error) {
      await new Promise<void>((resolve, reject) => {
        const tx = this.db.transaction('quarantine', 'readwrite')
        tx.objectStore('quarantine').put(
          { value, reason: error instanceof Error ? error.message : '未知错误' },
          `snapshot-${Date.now()}`,
        )
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
      })
      throw new Error('本地快照损坏，已隔离保留原始数据。请先导出隔离数据或恢复备份，避免覆盖')
    }
  }
  get(store: (typeof STORES)[number], key: IDBValidKey): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(store)
      const request = tx.objectStore(store).get(key)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  }
  saveDraft(draft: LocalSnapshot['editorDraft'] | null): Promise<void> {
    assert(this.lastSaved, '尚无已保存的本地快照，无法单独保存草稿')
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('metadata', 'readwrite')
      const store = tx.objectStore('metadata')
      let conflict = false
      const generation = store.get('generation')
      generation.onsuccess = () => {
        if (Number(generation.result ?? 0) !== this.generation) {
          conflict = true
          tx.abort()
        }
      }
      const snapshot = { ...this.lastSaved!, serverSpace: this.lastServerSpace }
      if (draft) snapshot.editorDraft = draft
      else delete snapshot.editorDraft
      // 草稿写入旧版同样认识的完整快照；代次与快照在同一事务提交。
      store.put(this.generation + 1, 'generation')
      store.put(snapshot, 'snapshot')
      tx.oncomplete = () => {
        this.generation++
        if (draft) this.lastSaved!.editorDraft = clone(draft)
        else delete this.lastSaved!.editorDraft
        resolve()
      }
      tx.onabort = () =>
        reject(
          conflict
            ? new Error('其他页面已修改本地数据。请先导出当前草稿，再重新打开本页，避免覆盖')
            : (tx.error ?? new Error('本地保存失败，可能是磁盘空间不足或浏览器限制')),
        )
    })
  }
  save(snapshot: LocalSnapshot, options: SaveOptions = {}): Promise<void> {
    if (!options.validated) validateSnapshot(snapshot)
    const full = options.changes === undefined || !this.lastSaved || this.fullSync
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(
        STORES.filter((name) => name !== 'quarantine'),
        'readwrite',
      )
      // 快照与 outbox 共用一次原子提交；任何写入失败均回滚。
      let conflict = false
      const generation = tx.objectStore('metadata').get('generation')
      generation.onsuccess = () => {
        if (Number(generation.result ?? 0) !== this.generation) {
          conflict = true
          tx.abort()
        }
      }
      tx.objectStore('metadata').put(this.generation + 1, 'generation')
      tx.objectStore('metadata').put(snapshot, 'snapshot')
      const before = this.lastSaved
      const beforeMaps = before?.space.maps ?? {}
      const currentMaps = snapshot.space.maps
      const syncRecords = <T>(
        table: IDBObjectStore,
        previous: Record<string, T>,
        current: Record<string, T>,
        key: (id: string) => IDBValidKey = (id) => id,
      ) => {
        for (const id of Object.keys(previous))
          if (!Object.hasOwn(current, id)) table.delete(key(id))
        for (const [id, value] of Object.entries(current))
          if (!Object.hasOwn(previous, id) || !equal(previous[id], value)) table.put(value, key(id))
      }
      const mapMeta = (map: MindMap) => {
        const { nodes: _nodes, history: _history, ...meta } = map
        return meta
      }
      const currentMeta = Object.fromEntries(
        Object.values(currentMaps).map((map) => [map.id, mapMeta(map)]),
      )
      const previousMeta = Object.fromEntries(
        Object.values(beforeMaps).map((map) => [map.id, mapMeta(map)]),
      )
      const mapsTable = tx.objectStore('maps'),
        tabsTable = tx.objectStore('tabs'),
        nodesTable = tx.objectStore('nodes'),
        markersTable = tx.objectStore('markers'),
        snapshotsTable = tx.objectStore('snapshots'),
        trashTable = tx.objectStore('trash'),
        outboxTable = tx.objectStore('outbox')
      const trashEntry = (map: MindMap | undefined) =>
        map && map.deletedAt !== null ? { mapId: map.id, deletedAt: map.deletedAt } : null
      const syncHistory = (
        previous: MindMap['history'] = [],
        current: MindMap['history'] = [],
        mapId: string,
      ) => {
        const previousIds = new Set(previous.map((version) => version.id)),
          currentIds = new Set(current.map((version) => version.id))
        for (const id of previousIds) if (!currentIds.has(id)) snapshotsTable.delete([mapId, id])
        for (const version of current)
          if (!previousIds.has(version.id)) snapshotsTable.put(version, [mapId, version.id])
      }
      const syncMapFull = (mapId: string) => {
        const previous = beforeMaps[mapId],
          current = currentMaps[mapId],
          previousNodes = previous?.nodes ?? {},
          currentNodes = current?.nodes ?? {}
        for (const id of Object.keys(previousNodes))
          if (!Object.hasOwn(currentNodes, id)) {
            nodesTable.delete([mapId, id])
            markersTable.delete([mapId, id])
          }
        for (const [id, node] of Object.entries(currentNodes)) {
          if (!Object.hasOwn(previousNodes, id) || !equal(previousNodes[id], node))
            nodesTable.put(node, [mapId, id])
          const previousNode = previousNodes[id]
          if (!previousNode || !equal(previousNode.markers, node.markers))
            markersTable.put(node.markers, [mapId, id])
        }
        syncHistory(previous?.history, current?.history, mapId)
      }
      if (full) {
        syncRecords(mapsTable, previousMeta, currentMeta)
        syncRecords(tabsTable, before?.space.tabs ?? {}, snapshot.space.tabs)
        syncRecords(
          trashTable,
          Object.fromEntries(
            Object.values(beforeMaps).flatMap((map) => {
              const entry = trashEntry(map)
              return entry ? [[map.id, entry] as const] : []
            }),
          ),
          Object.fromEntries(
            Object.values(currentMaps).flatMap((map) => {
              const entry = trashEntry(map)
              return entry ? [[map.id, entry] as const] : []
            }),
          ),
        )
        for (const mapId of new Set([...Object.keys(beforeMaps), ...Object.keys(currentMaps)]))
          syncMapFull(mapId)
      } else {
        const touchedMaps = new Set<string>(),
          touchedTabs = new Set<string>(),
          touchedHistory = new Set<string>(),
          touchedNodes = new Map<string, Set<string>>(),
          fullMaps = new Set<string>()
        for (const change of options.changes!) {
          const { mapId, nodeId, field } = change
          touchedMaps.add(mapId)
          if (field === '$map') {
            fullMaps.add(mapId)
            continue
          }
          if (field === '$tab' || field.startsWith('tab:')) {
            touchedTabs.add(mapId)
            continue
          }
          if (field === 'history-add') {
            touchedHistory.add(mapId)
            continue
          }
          if (nodeId) {
            const ids = touchedNodes.get(mapId) ?? new Set<string>()
            ids.add(nodeId)
            touchedNodes.set(mapId, ids)
          }
        }
        for (const mapId of touchedMaps) {
          const previous = beforeMaps[mapId],
            current = currentMaps[mapId]
          if (!current) mapsTable.delete(mapId)
          else if (!previous || !equal(mapMeta(previous), currentMeta[mapId]))
            mapsTable.put(currentMeta[mapId], mapId)
          const entry = trashEntry(current)
          const previousEntry = trashEntry(previous)
          if (!entry) trashTable.delete(mapId)
          else if (!previousEntry || !equal(previousEntry, entry)) trashTable.put(entry, mapId)
        }
        for (const mapId of touchedTabs) {
          const tab = snapshot.space.tabs[mapId]
          if (!tab) tabsTable.delete(mapId)
          else {
            const previous = before?.space.tabs[mapId]
            if (!previous || !equal(previous, tab)) tabsTable.put(tab, mapId)
          }
        }
        for (const mapId of fullMaps) syncMapFull(mapId)
        for (const [mapId, ids] of touchedNodes) {
          if (fullMaps.has(mapId)) continue
          const previous = beforeMaps[mapId],
            current = currentMaps[mapId]
          for (const nodeId of ids) {
            const previousNode = previous?.nodes[nodeId],
              currentNode = current?.nodes[nodeId]
            if (!currentNode) {
              if (previousNode) {
                nodesTable.delete([mapId, nodeId])
                markersTable.delete([mapId, nodeId])
              }
              continue
            }
            if (!previousNode || !equal(previousNode, currentNode))
              nodesTable.put(currentNode, [mapId, nodeId])
            if (!previousNode || !equal(previousNode.markers, currentNode.markers))
              markersTable.put(currentNode.markers, [mapId, nodeId])
          }
        }
        for (const mapId of touchedHistory)
          if (!fullMaps.has(mapId))
            syncHistory(beforeMaps[mapId]?.history, currentMaps[mapId]?.history, mapId)
      }
      const previousOutbox = Object.fromEntries((before?.outbox ?? []).map((op) => [op.opId, op]))
      const currentOutbox = new Map(snapshot.outbox.map((op) => [op.opId, op]))
      for (const id of Object.keys(previousOutbox))
        if (!currentOutbox.has(id)) outboxTable.delete(id)
      for (const op of snapshot.outbox) {
        const previous = previousOutbox[op.opId]
        if (!previous || previous.state !== op.state || previous.attempts !== op.attempts)
          outboxTable.put(op, op.opId)
      }
      tx.oncomplete = () => {
        this.generation++
        this.fullSync = false
        // 应用层快照写入后不再原地修改；共享引用避免每次保存重复克隆整张空间。
        this.lastSaved = { ...snapshot, serverSpace: undefined }
        this.lastServerSpace = snapshot.serverSpace
        resolve()
      }
      tx.onerror = () => {
        /* 等待 abort，确保不会在回滚前报告成功。 */
      }
      tx.onabort = () => {
        this.fullSync = true
        reject(
          conflict
            ? new Error('其他页面已修改本地数据。请先导出当前草稿，再重新打开本页，避免覆盖')
            : (tx.error ?? new Error('本地保存失败，可能是磁盘空间不足或浏览器限制')),
        )
      }
    })
  }
}
export function validateSnapshot(value: LocalSnapshot) {
  assert(
    value &&
      value.schemaVersion === SCHEMA_VERSION &&
      typeof value.deviceId === 'string' &&
      Number.isInteger(value.deviceSeq) &&
      value.deviceSeq >= 0 &&
      Number.isInteger(value.serverSeq) &&
      value.serverSeq >= 0 &&
      (value.ownerSub === null || typeof value.ownerSub === 'string'),
    '本地快照版本或设备信息不支持',
  )
  validateSpace(value.space)
  if (value.serverSpace) validateSpace(value.serverSpace)
  assert(Array.isArray(value.outbox) && Array.isArray(value.drafts), '本地队列格式错误')
  for (const op of value.outbox)
    assert(
      op.schemaVersion === 1 &&
        typeof op.opId === 'string' &&
        Array.isArray(op.changes) &&
        op.stamp &&
        ['pending', 'sending', 'confirmed', 'retry', 'attention', 'discarded'].includes(op.state),
      '离线操作格式错误',
    )
}
