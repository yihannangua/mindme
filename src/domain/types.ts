export const SCHEMA_VERSION = 1 as const
export const SPACE_SCOPE = '_space'
export const LIMITS = {
  nodes: 50000,
  depth: 128,
  text: 20000,
  maps: 200,
  // 大图需要更大的导入、备份、同步批次与请求体空间；历史快照按节点预算裁剪。
  fileBytes: 64 * 1024 * 1024,
  xmlBytes: 64 * 1024 * 1024,
  requestBytes: 64 * 1024 * 1024,
  deltaChanges: 200000,
  deltaBytes: 32 * 1024 * 1024,
  historyNodes: 100000,
  historyVersions: 10,
} as const
export const MARKERS = {
  priority: ['①', '②', '③', '④', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
  expression: ['smile', 'grin', 'angry', 'cry', 'surprised', 'sleepy', 'neutral'],
  progress: ['start', '1/8', '2/8', '3/8', '4/8', '5/8', '6/8', '7/8', 'done'],
  flag: ['red', 'orange', 'blue', 'green', 'purple', 'teal', 'gray'],
  star: ['red', 'orange', 'blue', 'green', 'purple', 'teal', 'gray'],
  person: ['red', 'orange', 'blue', 'green', 'purple', 'teal', 'gray'],
  arrow: [
    'up',
    'up-right',
    'right',
    'down-right',
    'down',
    'down-left',
    'left',
    'up-left',
    'rotate',
  ],
  symbol: [
    'plus',
    'minus',
    'question',
    'info',
    'exclamation',
    'cross',
    'check',
    'pause',
    'chart',
    'people',
    'thumb-down',
    'quote',
    'tools',
    'plane',
    'heart',
    'thumb-up',
    'trend-up',
    'key',
    'dollar',
    'music',
    'pencil',
    'pie',
    'cart',
    'phone',
    'thermometer',
    'trophy',
  ],
  month: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'],
} as const
export type MarkerCategory = keyof typeof MARKERS
// 旧版优先级使用圈号，继续接受以便读取和迁移已有空间；新面板只展示 1–9。
export const LEGACY_MARKER_VALUES: Partial<Record<MarkerCategory, readonly string[]>> = {
  priority: ['①', '②', '③', '④'],
}
export const visibleMarkerValues = (category: MarkerCategory) =>
  (MARKERS[category] as readonly string[]).filter(
    (value) => !(LEGACY_MARKER_VALUES[category] as readonly string[] | undefined)?.includes(value),
  )
export type Markers = Partial<Record<MarkerCategory, string>>
export const NODE_FONTS = ['sans', 'serif', 'mono'] as const
export type NodeFont = (typeof NODE_FONTS)[number]
export interface MindNode {
  id: string
  parentId: string | null
  order: number
  text: string
  collapsed: boolean
  markers: Markers
  position: { x: number; y: number } | null
  side: -1 | 0 | 1
  fontFamily?: NodeFont | null
  fontSize?: number | null
  backgroundColor?: string | null
  // 概括节点的锚点；存在时该节点是独立的概括根节点，不属于中心主题。
  summaryOf?: string[]
}
export interface NodeLink {
  id: string
  fromId: string
  toId: string
  text: string
}
export interface NodeSummary {
  id: string
  nodeIds: string[]
  text: string
}
export interface MapContent {
  id: string
  title: string
  rootId: string
  nodes: Record<string, MindNode>
  deletedAt: number | null
  // 旧空间没有这两个字段；读取时按空数组处理，写入后进入 v1 字段差异。
  links?: NodeLink[]
  summaries?: NodeSummary[]
}
export interface HistorySnapshot {
  schemaVersion: 1
  id: string
  at: number
  reason: 'window' | 'leave' | 'restore' | 'agent'
  content: MapContent
}
export interface MindMap extends MapContent {
  schemaVersion: 1
  updatedAt: number
  revision: number
  history: HistorySnapshot[]
  historyDirtySince: number | null
}
export interface TabState {
  mapId: string
  order: number
  pinned: boolean
  open: boolean
}
export interface MapGroup {
  id: string
  name: string
  order: number
}
export interface MapGroups {
  groups: MapGroup[]
  assignments: Record<string, string>
}
export interface Space {
  schemaVersion: 1
  maps: Record<string, MindMap>
  tabs: Record<string, TabState>
  mapGroups?: MapGroups
}
export interface Stamp {
  deviceId: string
  deviceSeq: number
  at: number
  uncertainty: number
}
export interface Change {
  mapId: string
  nodeId?: string
  field: string
  before: unknown
  after: unknown
}
export interface HistoryChange {
  mapId: string
  field: 'history-add'
  before: null
  after: HistorySnapshot
}
export interface Operation {
  schemaVersion: 1
  opId: string
  stamp: Stamp
  baseRevision: number
  intent?: 'edit' | 'undo' | 'bootstrap' | 'restore'
  changes: Change[]
  state: 'pending' | 'sending' | 'confirmed' | 'retry' | 'attention' | 'discarded'
  attempts: number
}
export interface ConflictDraft {
  id: string
  opId: string
  at: number
  reason: string
  text: string
}
export interface LocalSnapshot {
  schemaVersion: 1
  space: Space
  outbox: Operation[]
  drafts: ConflictDraft[]
  deviceId: string
  deviceSeq: number
  serverSeq: number
  ownerSub: string | null
  serverSpace?: Space
  localTabs?: Record<string, boolean>
  editorDraft?: { mapId: string; nodeId: string; text: string; original: string; at: number }
}
export interface Context {
  now: number
  id: () => string
}
export const emptySpace = (): Space => ({ schemaVersion: 1, maps: {}, tabs: {} })
export const clone = <T>(value: T): T => structuredClone(value)
export const equal = (a: unknown, b: unknown) =>
  Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b)
export function trimHistorySnapshots(history: HistorySnapshot[], nodeCount: number) {
  const limited = history.slice(-LIMITS.historyVersions)
  const budget = Math.max(LIMITS.historyNodes, nodeCount * 2)
  let total = limited.reduce((sum, version) => sum + Object.keys(version.content.nodes).length, 0)
  while (limited.length > 1 && total > budget) {
    const removed = limited.shift()!
    total -= Object.keys(removed.content.nodes).length
  }
  return limited
}
export class DomainError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DomainError'
  }
}
export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new DomainError(message)
}
export const own = (value: object, key: string) => Object.hasOwn(value, key)
export const safeId = (id: unknown): id is string =>
  typeof id === 'string' &&
  /^[a-zA-Z0-9_-]{1,100}$/.test(id) &&
  !['__proto__', 'prototype', 'constructor'].includes(id) &&
  !Object.hasOwn(Object.prototype, id)
