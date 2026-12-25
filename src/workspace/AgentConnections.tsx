import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, Copy, Plus, ShieldCheck, X, XCircle } from 'lucide-react'
import { Dialog } from '../components/Dialog'
import { SelectField } from '../components/SelectField'
import { MarkerCatalogDialog } from './MarkerCatalogDialog'
import { markerCategoryLabel, markerLabel } from '../persistence/marker-usage'
import type { MarkerCategory, MindMap, MindNode } from '../domain/types'
import { agentMarkerCatalog } from '../../shared/marker-catalog'

type WriteOperation = 'text' | 'add' | 'delete' | 'move' | 'marker'
type WriteMode = 'off' | 'confirm' | 'auto'
type WritePolicy = Record<WriteOperation, WriteMode>
type WriteScopeMode = 'all' | 'branch'
type AgentMapOption = Pick<MindMap, 'id' | 'title' | 'rootId' | 'nodes'>
interface WriteScopeBranch {
  mapId: string
  nodeId: string
}
interface WriteLimits {
  singleNodes: number | null
  dailyNodes: number | null
}

const writeOperations: { key: WriteOperation; label: string }[] = [
  { key: 'text', label: '修改文字' },
  { key: 'add', label: '新增节点' },
  { key: 'delete', label: '删除节点' },
  { key: 'move', label: '移动节点' },
  { key: 'marker', label: '添加图标' },
]
const writeModeLabels: Record<WriteMode, string> = {
  off: '不允许',
  confirm: '需确认',
  auto: '自动',
}
const emptyWritePolicy = (): WritePolicy => ({
  text: 'off',
  add: 'off',
  delete: 'off',
  move: 'off',
  marker: 'off',
})
const writePolicySummary = (policy: WritePolicy) => {
  const active = writeOperations.filter(({ key }) => policy[key] !== 'off')
  if (!active.length) return '未允许写入操作'
  return active.map(({ key, label }) => `${label}：${writeModeLabels[policy[key]]}`).join('，')
}
const parseLimitField = (value: string): number | null => {
  const text = value.trim()
  if (!text) return null
  const number = Number(text)
  if (!Number.isInteger(number) || number < 1) throw new Error('限额必须为正整数，留空表示不限')
  return number
}
const limitText = (value: number | null) => (value === null ? '' : String(value))
const markerCatalog = agentMarkerCatalog()

function WritePolicyEditor({
  value,
  onChange,
  prefix,
}: {
  value: WritePolicy
  onChange: (value: WritePolicy) => void
  prefix: string
}) {
  return (
    <div className="agent-policy-grid">
      {writeOperations.map(({ key, label }) => (
        <div key={key} className="agent-policy-item">
          <span className="agent-policy-label">{label}</span>
          <div className="agent-policy-seg" role="group" aria-label={`${prefix}${label}执行方式`}>
            {(Object.keys(writeModeLabels) as WriteMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={value[key] === mode}
                className={value[key] === mode ? 'active' : ''}
                onClick={() => onChange({ ...value, [key]: mode })}
              >
                {writeModeLabels[mode]}
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

function nodePathParts(map: AgentMapOption, nodeId: string): string[] | null {
  if (!map.nodes[nodeId]) return null
  const parts: string[] = []
  const seen = new Set<string>()
  let node: MindNode | undefined = map.nodes[nodeId]
  while (node && !seen.has(node.id)) {
    seen.add(node.id)
    parts.push(node.text)
    node = node.parentId ? map.nodes[node.parentId] : undefined
  }
  return node ? null : parts.reverse()
}

function nodeTextPath(map: AgentMapOption, nodeId: string): string | null {
  const parts = nodePathParts(map, nodeId)
  return parts ? parts.join(' / ') : null
}

function nodeAncestorPath(map: AgentMapOption, nodeId: string): string[] | null {
  const parts = nodePathParts(map, nodeId)
  if (!parts) return null
  const ancestors = parts.slice(0, -1)
  if (ancestors[0] === map.title) ancestors.shift()
  return ancestors
}

interface BranchSearchEntry {
  key: string
  mapId: string
  nodeId: string
  text: string
  searchText: string
  index: number
}

const BRANCH_SEARCH_LIMIT = 30

function branchSearchEntries(maps: AgentMapOption[]): BranchSearchEntry[] {
  const entries: BranchSearchEntry[] = []
  for (const map of maps) {
    for (const node of Object.values(map.nodes)) {
      entries.push({
        key: `${map.id}:${node.id}`,
        mapId: map.id,
        nodeId: node.id,
        text: node.text,
        searchText: node.text.toLowerCase(),
        index: entries.length,
      })
    }
  }
  return entries
}

function matchBranchSearch(entries: BranchSearchEntry[], query: string) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return { total: 0, results: [] as BranchSearchEntry[] }
  const phrase = terms.join(' ')
  const scored: { entry: BranchSearchEntry; rank: number }[] = []
  for (const entry of entries) {
    if (!terms.every((term) => entry.searchText.includes(term))) continue
    const rank =
      entry.searchText === phrase
        ? 0
        : entry.searchText.startsWith(phrase)
          ? 1
          : entry.searchText.includes(phrase)
            ? 2
            : 3
    scored.push({ entry, rank })
  }
  scored.sort((a, b) => a.rank - b.rank || a.entry.index - b.entry.index)
  return {
    total: scored.length,
    results: scored.slice(0, BRANCH_SEARCH_LIMIT).map(({ entry }) => entry),
  }
}

function writeScopeBranchLabel(maps: AgentMapOption[], branch: WriteScopeBranch) {
  const map = maps.find((candidate) => candidate.id === branch.mapId)
  if (!map) return `${branch.mapId} / ${branch.nodeId}（脑图不可见）`
  const path = nodeTextPath(map, branch.nodeId)
  if (path === null) return `${map.title} / ${branch.nodeId}（节点不可见）`
  const relative = path.startsWith(`${map.title} / `) ? path.slice(map.title.length + 3) : path
  return `${map.title} / ${relative}`
}

function WriteScopeFields({
  maps,
  scopeMapIds,
  mode,
  onModeChange,
  branches,
  onChange,
  prefix,
}: {
  maps: AgentMapOption[]
  /** null 表示全部脑图。 */
  scopeMapIds: string[] | null
  mode: WriteScopeMode
  onModeChange: (mode: WriteScopeMode) => void
  branches: WriteScopeBranch[]
  onChange: (branches: WriteScopeBranch[]) => void
  prefix: string
}) {
  const [query, setQuery] = useState('')
  const allowedMaps = useMemo(
    () => (scopeMapIds === null ? maps : maps.filter((map) => scopeMapIds.includes(map.id))),
    [maps, scopeMapIds],
  )
  // 只有真的选择“指定分支”时才读节点；整图模式不做任何节点遍历。
  const searchEntries = useMemo(
    () => (mode === 'branch' ? branchSearchEntries(allowedMaps) : []),
    [allowedMaps, mode],
  )
  const matches = useMemo(
    () => (mode === 'branch' ? matchBranchSearch(searchEntries, query) : { total: 0, results: [] }),
    [mode, query, searchEntries],
  )
  const allowedIds = new Set(allowedMaps.map((map) => map.id))
  const outsideCount = branches.filter((branch) => !allowedIds.has(branch.mapId)).length
  const id = `write-scope-${prefix.replace(/[^a-zA-Z0-9_-]/g, '-')}`
  const searchId = `${id}-search`
  const resultPath = (entry: BranchSearchEntry) => {
    const map = allowedMaps.find((candidate) => candidate.id === entry.mapId)
    if (!map) return null
    return { mapTitle: map.title, rest: nodeAncestorPath(map, entry.nodeId)?.join(' › ') ?? '' }
  }
  return (
    <>
      <label className="field-label agent-write-scope-title" htmlFor={id}>
        写入范围
      </label>
      <SelectField
        id={id}
        ariaLabel={`${prefix}写入范围`}
        value={mode}
        onChange={(next) => onModeChange(next === 'branch' ? 'branch' : 'all')}
        options={[
          { value: 'all', label: '整图', description: '授权脑图内任意节点' },
          { value: 'branch', label: '指定分支', description: '仅所选节点及其后代' },
        ]}
      />
      <p className="muted small">
        读取范围仍是授权的整张脑图；指定分支只限制五类写入。分支按稳定节点 ID 记录；若分支根节点在
        Mindme 中被移动，写入会暂停，确认新位置后才恢复。
      </p>
      {mode === 'branch' && (
        <>
          <label className="field-label" htmlFor={searchId}>
            搜索可写入分支
          </label>
          <input
            id={searchId}
            className="agent-branch-search"
            type="search"
            value={query}
            placeholder="输入节点文字，如：差旅"
            autoComplete="off"
            aria-label={`${prefix}搜索写入分支`}
            onChange={(event) => setQuery(event.target.value)}
          />
          <p className="muted small">
            只搜索当前授权脑图；每输入一个字就筛选，点击节点卡即可选择。
          </p>
          {query.trim() !== '' && (
            <div
              className="agent-branch-results"
              role="region"
              aria-label={`${prefix}写入分支搜索结果区`}
            >
              <div className="agent-branch-results-head">
                <span className="muted small">匹配到的节点</span>
                <span className="muted small" role="status">
                  {matches.total === 0
                    ? '没有找到包含该文字的节点，换个词试试'
                    : matches.total > matches.results.length
                      ? `找到 ${matches.total} 个节点，显示前 ${matches.results.length} 个，继续输入缩小范围`
                      : `找到 ${matches.total} 个节点`}
                </span>
              </div>
              {matches.results.length > 0 && (
                <ul className="agent-branch-results-list" aria-label={`${prefix}写入分支搜索结果`}>
                  {matches.results.map((entry) => {
                    const selected = branches.some(
                      (branch) => branch.mapId === entry.mapId && branch.nodeId === entry.nodeId,
                    )
                    const path = resultPath(entry)
                    const fullLabel = writeScopeBranchLabel(maps, entry)
                    return (
                      <li key={entry.key}>
                        <button
                          type="button"
                          className={`agent-branch-result${selected ? ' is-selected' : ''}`}
                          disabled={selected}
                          aria-label={`选择写入分支：${entry.text}（${fullLabel}）${selected ? '，已选' : ''}`}
                          onClick={() => {
                            if (selected) return
                            onChange([...branches, { mapId: entry.mapId, nodeId: entry.nodeId }])
                          }}
                        >
                          <span className="agent-branch-result-glyph" aria-hidden="true">
                            <svg
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.8"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M6 4v8.6A4.4 4.4 0 0 0 10.4 17H18" />
                              <circle cx="18" cy="17" r="2.2" fill="currentColor" stroke="none" />
                            </svg>
                          </span>
                          <span className="agent-branch-result-copy">
                            <span className="agent-branch-result-title">{entry.text}</span>
                            <span className="agent-branch-result-path">
                              {path ? (
                                <>
                                  <span className="agent-branch-result-map">{path.mapTitle}</span>
                                  {path.rest && (
                                    <>
                                      <span className="agent-branch-result-sep" aria-hidden="true">
                                        ›
                                      </span>
                                      <span className="agent-branch-result-rest">{path.rest}</span>
                                    </>
                                  )}
                                </>
                              ) : (
                                <span className="agent-branch-result-rest">{fullLabel}</span>
                              )}
                            </span>
                          </span>
                          <span className="agent-branch-result-plus" aria-hidden="true">
                            {selected ? (
                              <Check size={16} strokeWidth={2.5} />
                            ) : (
                              <Plus size={19} strokeWidth={2} />
                            )}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          )}
          {branches.length === 0 && (
            <p className="muted small">尚未选择写入分支；指定分支时必须至少选择一个。</p>
          )}
          {branches.length > 0 && (
            <>
              <div className="agent-branch-selected-head">
                <span className="field-label">已选写入分支</span>
                <span className="muted small">{branches.length} / 100</span>
              </div>
              <ul className="agent-branch-list" aria-label={`${prefix}已选写入分支`}>
                {branches.map((branch) => {
                  const map = maps.find((candidate) => candidate.id === branch.mapId)
                  const ancestors = map ? nodeAncestorPath(map, branch.nodeId) : null
                  const pathText = map
                    ? [map.title, ...(ancestors ?? [])].join(' › ')
                    : `${branch.mapId} / ${branch.nodeId}（脑图不可见）`
                  return (
                    <li key={`${branch.mapId}:${branch.nodeId}`}>
                      <span className="agent-branch-chosen-mark" aria-hidden="true">
                        ↳
                      </span>
                      <span className="agent-branch-chosen-copy">
                        <span className="agent-branch-chosen-title">
                          {map?.nodes[branch.nodeId]?.text ?? `${branch.nodeId}（节点不可见）`}
                        </span>
                        <span className="agent-branch-chosen-path">{pathText}</span>
                      </span>
                      <button
                        type="button"
                        className="agent-branch-remove"
                        aria-label={`移除写入分支 ${writeScopeBranchLabel(maps, branch)}`}
                        title="移除该分支"
                        onClick={() =>
                          onChange(
                            branches.filter(
                              (candidate) =>
                                candidate.mapId !== branch.mapId ||
                                candidate.nodeId !== branch.nodeId,
                            ),
                          )
                        }
                      >
                        <X size={15} aria-hidden="true" />
                      </button>
                    </li>
                  )
                })}
              </ul>
              <p className="muted small agent-branch-selected-foot">
                每个块就是一个可写分支；点右侧 × 移除这一块。
              </p>
            </>
          )}
          {outsideCount > 0 && (
            <p className="agent-warning">
              有 {outsideCount} 个已选分支不在当前授权脑图范围内；请移除它们，或调整授权范围。
            </p>
          )}
        </>
      )}
    </>
  )
}

interface ConnectionView {
  id: string
  name: string
  clientType: string
  scopeMode: 'specific' | 'all'
  mapIds: string[]
  confirmMode: 'direct' | 'confirm'
  allowCreateMap: boolean
  permissions: string[]
  writePolicy: WritePolicy
  writeLimits: WriteLimits
  writeScopeMode: WriteScopeMode
  writeScopeBranches: WriteScopeBranch[]
  writeScopePaused: boolean
  writeUsage: { day: string; usedNodes: number }
  createdAt: number
  expiresAt: number | null
  lastUsedAt: number | null
  status: 'active' | 'expired' | 'revoked'
}

interface ApprovalView {
  id: string
  requestId: string
  connectionId: string
  connectionName: string
  clientType: string
  action: string
  params: Record<string, unknown>
  target: { mapId: string; nodeId: string | null } | null
  createdAt: number
  expiresAt: number
}

interface AccessEntry {
  id: number
  connectionId: string
  action: string
  target: string
  result: 'ok' | 'pending' | 'denied' | 'error'
  affectedNodes: number | null
  at: number
}

interface ProposalItem {
  kind: 'add' | 'text' | 'delete' | 'move' | 'marker'
  nodeId?: string
  parentId?: string
  path: { id: string; text: string }[]
  text?: string
  before?: string | null
  after?: string
  subtreeCount?: number
  subtreeSample?: { id: string; text: string }[]
  index?: number
  fromParentId?: string
  targetPath?: { id: string; text: string }[]
  category?: string
  value?: string | null
}

interface ProposalView {
  id: string
  mapId: string
  mapTitle: string
  kind: 'edit' | 'create_map'
  rootId?: string | null
  summary: string
  status: string
  createdAt: number
  expiresAt: number
  connectionName?: string
  clientType?: string
  items: ProposalItem[]
}

interface ConflictView {
  id: string
  mapId: string
  mapTitle: string
  kind?: 'edit' | 'create_map'
  summary: string
  status: string
  conflictReason: string | null
  decidedAt: number | null
  connectionName?: string
  clientType?: string
}

interface ProposalDraftItem {
  text: string
  include: boolean
}
type ProposalOpPayload =
  | { type: 'text'; nodeId: string; text: string }
  | { type: 'add'; nodeId?: string; parentId: string; text: string }
  | { type: 'delete'; nodeId: string }
  | { type: 'move'; nodeId: string; parentId: string; index: number }
  | { type: 'marker'; nodeId: string; category: string; value: string | null }

function proposalItemLabel(item: ProposalItem): string {
  const path = item.path.map((entry) => entry.text).join(' / ')
  if (item.kind === 'text') return `改写：${path}`
  if (item.kind === 'add') return `新增：${path}`
  if (item.kind === 'delete') return `删除（含 ${item.subtreeCount ?? '?'} 个节点）：${path}`
  if (item.kind === 'move') {
    const target = item.targetPath?.[item.targetPath.length - 1]?.text ?? item.parentId ?? '?'
    return `移动：${path} → 「${target}」的第 ${(item.index ?? 0) + 1} 位`
  }
  const category = item.category as MarkerCategory
  if (item.value === null) return `清除图标「${markerCategoryLabel(category)}」：${path}`
  return `设置图标「${markerLabel(category, item.value ?? '')}」：${path}`
}

/** 找出新增项之间的父子关系；父节点仍是已有节点时返回 -1。 */
export function proposalParentIndexes(items: ProposalItem[]): number[] {
  const addIndexes = new Map<string, number>()
  items.forEach((item, index) => {
    if (item.kind === 'add' && item.nodeId) addIndexes.set(item.nodeId, index)
  })
  return items.map((item) =>
    item.kind === 'add' && item.parentId ? (addIndexes.get(item.parentId) ?? -1) : -1,
  )
}

/** 按新增项之间的父子关系计算缩进层级。 */
export function proposalItemDepths(parents: number[]): number[] {
  return parents.map((_, index) => {
    let depth = 0
    let parent = parents[index]
    const seen = new Set<number>()
    while (parent >= 0 && !seen.has(parent)) {
      seen.add(parent)
      depth++
      parent = parents[parent]
    }
    return depth
  })
}

/** 取消节点时级联取消后代；重新勾选时保证祖先也处于勾选状态。 */
export function withProposalInclude(
  items: ProposalDraftItem[],
  parents: number[],
  index: number,
  include: boolean,
): ProposalDraftItem[] {
  const next = items.map((entry) => ({ ...entry }))
  if (!next[index]) return next
  if (include) {
    let current = index
    const seen = new Set<number>()
    while (current >= 0 && !seen.has(current)) {
      seen.add(current)
      next[current] = { ...next[current], include: true }
      current = parents[current]
    }
    return next
  }
  const affected = new Set<number>([index])
  let grew = true
  while (grew) {
    grew = false
    parents.forEach((parent, position) => {
      if (parent >= 0 && affected.has(parent) && !affected.has(position)) {
        affected.add(position)
        grew = true
      }
    })
  }
  for (const position of affected) next[position] = { ...next[position], include: false }
  return next
}

const actionLabels: Record<string, string> = {
  mindme_list_maps: '列出授权脑图',
  mindme_search_nodes: '搜索节点',
  mindme_get_subtree: '读取分支',
  mindme_get_map_outline: '读取大纲',
  mindme_get_map_batch: '分批读取整图',
  mindme_get_marker_catalog: '读取图标目录',
  mindme_auto_write: '自动写入',
  connection_settings: '修改连接设置',
  mindme_propose_new_map: '提交创建脑图提案',
  write_scope_confirm: '确认写入分支新位置',
}

const resultLabels: Record<AccessEntry['result'], string> = {
  ok: '成功',
  pending: '待确认',
  denied: '被拒绝',
  error: '失败',
}

const clientLabels: Record<string, string> = {
  pi: 'Pi Agent',
  codex: 'Codex',
  dsh: 'DeepSeek Harness',
  other: '其他客户端',
}

const date = (at: number) =>
  new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(at)
const sameMapIds = (left: string[], right: string[]) =>
  left.length === right.length && left.every((id) => right.includes(id))
const sameWriteScopeBranches = (left: WriteScopeBranch[], right: WriteScopeBranch[]) => {
  if (left.length !== right.length) return false
  const selected = new Set(right.map((branch) => `${branch.mapId}:${branch.nodeId}`))
  return left.every((branch) => selected.has(`${branch.mapId}:${branch.nodeId}`))
}

async function request<T>(path: string, init: RequestInit = {}) {
  const response = await fetch(path, { credentials: 'same-origin', ...init })
  const body = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(body.error || `请求失败（${response.status}）`)
  return body
}

/** MCP 连接与提案管理：创建、撤销、逐次审批、写入提案与访问摘要。 */
export function AgentConnections({
  close,
  csrf,
  maps,
  notify,
  enabled,
}: {
  close: () => void
  csrf: string
  maps: AgentMapOption[]
  notify: (text: string) => void
  enabled: boolean
}) {
  const [connections, setConnections] = useState<ConnectionView[]>([])
  const [approvals, setApprovals] = useState<ApprovalView[]>([])
  const [entries, setEntries] = useState<AccessEntry[]>([])
  const [proposals, setProposals] = useState<ProposalView[]>([])
  const [conflicts, setConflicts] = useState<ConflictView[]>([])
  const [drafts, setDrafts] = useState<Record<string, ProposalDraftItem[]>>({})
  const [markerCatalogOpen, setMarkerCatalogOpen] = useState(false)
  const [error, setError] = useState('')
  const [credential, setCredential] = useState('')
  const [pendingRevoke, setPendingRevoke] = useState('')
  const [pendingClear, setPendingClear] = useState('')
  const [name, setName] = useState('')
  const [clientType, setClientType] = useState('pi')
  const [scopeMode, setScopeMode] = useState<'specific' | 'all'>('specific')
  const [selected, setSelected] = useState<string[]>([])
  const [confirmMode, setConfirmMode] = useState<'direct' | 'confirm'>('confirm')
  const [expiresInDays, setExpiresInDays] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const [writePolicy, setWritePolicy] = useState<WritePolicy>(emptyWritePolicy)
  const [allowCreateMap, setAllowCreateMap] = useState(false)
  const [writeScopeMode, setWriteScopeMode] = useState<WriteScopeMode>('all')
  const [writeScopeBranches, setWriteScopeBranches] = useState<WriteScopeBranch[]>([])
  const [singleLimit, setSingleLimit] = useState('500')
  const [dailyLimit, setDailyLimit] = useState('1000')
  const [editingId, setEditingId] = useState('')
  const [editPolicy, setEditPolicy] = useState<WritePolicy>(emptyWritePolicy)
  const [editAllowCreateMap, setEditAllowCreateMap] = useState(false)
  const [editWriteScopeMode, setEditWriteScopeMode] = useState<WriteScopeMode>('all')
  const [editWriteScopeBranches, setEditWriteScopeBranches] = useState<WriteScopeBranch[]>([])
  const [editSingleLimit, setEditSingleLimit] = useState('500')
  const [editDailyLimit, setEditDailyLimit] = useState('1000')
  const [editScopeMode, setEditScopeMode] = useState<'specific' | 'all'>('specific')
  const [editMapIds, setEditMapIds] = useState<string[]>([])
  const [editConfirmMode, setEditConfirmMode] = useState<'direct' | 'confirm'>('direct')
  const [editExpiry, setEditExpiry] = useState<'keep' | 'never' | '1' | '7' | '30' | '90'>('keep')

  const load = useCallback(async () => {
    const [connectionData, approvalData, logData, proposalData] = await Promise.all([
      request<{ connections: ConnectionView[] }>('/api/agent/connections'),
      request<{ approvals: ApprovalView[] }>('/api/agent/approvals'),
      request<{ entries: AccessEntry[] }>('/api/agent/access-log'),
      request<{ proposals: ProposalView[]; conflicts?: ConflictView[] }>('/api/agent/proposals'),
    ])
    setConnections(connectionData.connections)
    setApprovals(approvalData.approvals)
    setEntries(logData.entries)
    setProposals(proposalData.proposals)
    setConflicts(proposalData.conflicts ?? [])
    setDrafts((current) => {
      const next = { ...current }
      for (const proposal of proposalData.proposals)
        if (!next[proposal.id])
          next[proposal.id] = proposal.items.map((item) => ({
            text: item.after ?? '',
            include: true,
          }))
      return next
    })
  }, [])

  useEffect(() => {
    if (!enabled) return
    void load().catch((caught: unknown) =>
      setError(caught instanceof Error ? caught.message : '读取MCP 连接失败'),
    )
    // 待确认请求可能在对话框打开后才出现，定时刷新让审批无需关闭重开。
    const timer = setInterval(() => {
      void load().catch(() => undefined)
    }, 4000)
    return () => clearInterval(timer)
  }, [enabled, load])

  if (!enabled)
    return (
      <Dialog
        title="MCP 连接（未启用）"
        description="按服务器部署说明启用 MCP 连接"
        close={close}
        size="lg"
      >
        <p className="muted">
          MCP 连接当前在服务端未启用。自托管部署默认开启；当前实例可能显式设置了{' '}
          <code>AGENT_READONLY=false</code>，或仍在使用旧版服务端。
        </p>
        <section className="agent-card">
          <h3>如何在服务器上开启</h3>
          <ol className="agent-enable-steps">
            <li>
              在服务器私有环境文件中删除 <code>AGENT_READONLY=false</code>，或改为{' '}
              <code>AGENT_READONLY=true</code>。从旧版本升级的用户无需新增变量，默认即开启。
            </li>
            <li>重新创建应用容器（仅重启不会重新读取 env_file）。</li>
            <li>刷新本页并重新登录，再返回左侧栏「MCP 连接」创建授权连接。</li>
          </ol>
          <p className="muted">
            可通过 <code>/api/health</code> 与 <code>/auth/session</code> 的{' '}
            <code>agentReadonly</code> 字段确认是否开启。部署步骤见项目文档《自托管部署》。
          </p>
        </section>
      </Dialog>
    )

  const post = (path: string, body: unknown) =>
    request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
      body: JSON.stringify(body),
    })

  const run = async (action: () => Promise<void>, success?: string) => {
    setError('')
    try {
      await action()
      await load()
      if (success) notify(success)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '操作失败')
    }
  }

  const create = () =>
    run(async () => {
      if (scopeMode === 'specific' && selected.length === 0)
        throw new Error('请选择至少一张授权脑图')
      if (!acknowledged) throw new Error('请先确认内容可能发送到MCP 连接或模型服务')
      if (writeScopeMode === 'branch' && writeScopeBranches.length === 0)
        throw new Error('指定分支写入范围至少选择一个分支')
      const created = await post('/api/agent/connections', {
        name: name.trim() || 'MCP 连接',
        clientType,
        scopeMode,
        mapIds: scopeMode === 'specific' ? selected : [],
        confirmMode,
        expiresInDays: expiresInDays ? Number(expiresInDays) : null,
        acknowledgeExternal: acknowledged,
        allowCreateMap,
        writeScopeMode,
        writeScopeBranches: writeScopeMode === 'branch' ? writeScopeBranches : [],
        writePolicy,
        writeLimits: {
          singleNodes: parseLimitField(singleLimit),
          dailyNodes: parseLimitField(dailyLimit),
        },
      })
      const result = created as { credential: string }
      setCredential(result.credential)
      setName('')
      setSelected([])
      setAcknowledged(false)
      setAllowCreateMap(false)
      setWriteScopeMode('all')
      setWriteScopeBranches([])
      setWritePolicy(emptyWritePolicy())
      setSingleLimit('500')
      setDailyLimit('1000')
      setExpiresInDays('')
    })

  const decide = (approval: ApprovalView, decision: 'once' | 'task' | 'deny') =>
    run(
      async () => {
        await post(`/api/agent/approvals/${approval.id}/decision`, {
          decision,
          ...(decision === 'task'
            ? {
                // 指定节点/脑图的请求只授权该目标与该操作；连接级请求（列表、搜索）
                // 则授权连接范围内全部只读操作，避免一次任务被拆成多次确认。
                mapIds: approval.target ? [approval.target.mapId] : undefined,
                actions: approval.target ? [approval.action] : Object.keys(actionLabels),
                minutes: 15,
              }
            : {}),
        })
      },
      decision === 'deny' ? '已拒绝本次读取' : '已批准读取',
    )

  const decideProposal = (proposal: ProposalView, decision: 'apply' | 'deny') =>
    run(
      async () => {
        if (decision === 'deny') {
          await post(`/api/agent/proposals/${proposal.id}/decision`, { decision: 'deny' })
          return
        }
        const items =
          drafts[proposal.id] ??
          proposal.items.map((item) => ({ text: item.after ?? '', include: true }))
        const ops = proposal.items.flatMap((item, index): ProposalOpPayload[] => {
          const draft = items[index]
          if (!draft?.include) return []
          if (item.kind === 'delete') return [{ type: 'delete' as const, nodeId: item.nodeId! }]
          if (item.kind === 'move')
            return [
              {
                type: 'move' as const,
                nodeId: item.nodeId!,
                parentId: item.parentId!,
                index: item.index!,
              },
            ]
          if (item.kind === 'marker')
            return [
              {
                type: 'marker' as const,
                nodeId: item.nodeId!,
                category: item.category!,
                value: item.value ?? null,
              },
            ]
          const text = draft.text.trim()
          if (!text) throw new Error('提案中存在空白文字，请填写或移除该项')
          return [
            item.kind === 'text'
              ? { type: 'text' as const, nodeId: item.nodeId!, text }
              : {
                  type: 'add' as const,
                  ...(item.nodeId ? { nodeId: item.nodeId } : {}),
                  parentId: item.parentId!,
                  text,
                },
          ]
        })
        if (!ops.length && proposal.kind !== 'create_map') throw new Error('请至少保留一项提案内容')
        await post(`/api/agent/proposals/${proposal.id}/decision`, { decision: 'apply', ops })
      },
      decision === 'deny'
        ? '已拒绝提案'
        : proposal.kind === 'create_map'
          ? '已创建新脑图'
          : '提案已应用',
    )

  const revoke = (connection: ConnectionView) =>
    run(async () => {
      await post(`/api/agent/connections/${connection.id}/revoke`, {})
      setPendingRevoke('')
    }, '已撤销连接，相关许可立即失效')

  const startEditConnection = (connection: ConnectionView) => {
    setEditingId(connection.id)
    setEditPolicy({ ...connection.writePolicy })
    setEditAllowCreateMap(connection.allowCreateMap)
    setEditWriteScopeMode(connection.writeScopeMode)
    setEditWriteScopeBranches(connection.writeScopeBranches.map((branch) => ({ ...branch })))
    setEditSingleLimit(limitText(connection.writeLimits.singleNodes))
    setEditDailyLimit(limitText(connection.writeLimits.dailyNodes))
    setEditScopeMode(connection.scopeMode)
    setEditMapIds([...connection.mapIds])
    setEditConfirmMode(connection.confirmMode)
    setEditExpiry('keep')
    setError('')
  }

  const saveConnectionSettings = (connection: ConnectionView) =>
    run(async () => {
      const payload: Record<string, unknown> = {
        writePolicy: editPolicy,
        writeLimits: {
          singleNodes: parseLimitField(editSingleLimit),
          dailyNodes: parseLimitField(editDailyLimit),
        },
      }
      if (
        editScopeMode !== connection.scopeMode ||
        (editScopeMode === 'specific' && !sameMapIds(editMapIds, connection.mapIds))
      ) {
        payload.scopeMode = editScopeMode
        payload.mapIds = editScopeMode === 'specific' ? editMapIds : []
      }
      if (editConfirmMode !== connection.confirmMode) payload.confirmMode = editConfirmMode
      if (editAllowCreateMap !== connection.allowCreateMap)
        payload.allowCreateMap = editAllowCreateMap
      if (
        editWriteScopeMode !== connection.writeScopeMode ||
        !sameWriteScopeBranches(editWriteScopeBranches, connection.writeScopeBranches)
      ) {
        if (editWriteScopeMode === 'branch' && editWriteScopeBranches.length === 0)
          throw new Error('指定分支写入范围至少选择一个分支')
        payload.writeScopeMode = editWriteScopeMode
        payload.writeScopeBranches = editWriteScopeMode === 'branch' ? editWriteScopeBranches : []
      }
      if (editExpiry !== 'keep')
        payload.expiresInDays = editExpiry === 'never' ? null : Number(editExpiry)
      await post(`/api/agent/connections/${connection.id}/settings`, {
        ...payload,
      })
      setEditingId('')
      setPendingClear('')
    }, '已更新连接设置，立即生效；原凭据继续有效')

  const confirmBranchPosition = (connection: ConnectionView) =>
    run(async () => {
      await post(`/api/agent/connections/${connection.id}/write-scope/confirm`, {})
    }, '已确认授权分支的新位置，写入已恢复')

  const clearLog = (connectionId?: string) =>
    run(
      async () => {
        await post('/api/agent/access-log/clear', connectionId ? { connectionId } : {})
        setPendingClear('')
      },
      connectionId
        ? '已清除该连接的访问摘要，连接授权不受影响'
        : '已清除全部访问摘要，连接授权不受影响',
    )

  const mapTitle = (mapId: string) => maps.find((map) => map.id === mapId)?.title ?? mapId

  return (
    <Dialog
      title="MCP 连接"
      description="为外部 Agent 配置可访问的内容和可写入的范围"
      close={close}
      size="lg"
    >
      <p className="muted">
        MCP 连接使用独立凭据，只能访问你明确授权的服务端已同步内容。每类写操作可设为
        不允许、需确认或自动；自动操作不逐次确认。连接设置可随时编辑，不共享浏览器会话、 Passkey
        或恢复码。撤销连接或过期后立即停止新的访问。
      </p>
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
      {!csrf && <p className="error-message">缺少 CSRF 凭据，请重新登录后再操作。</p>}

      {credential && (
        <section className="agent-card agent-credential">
          <h3>连接凭据只显示这一次</h3>
          <p className="muted">
            请立即复制并保存到客户端的安全存储。Mindme 只保存摘要，之后无法再次查看原文。
          </p>
          <code className="agent-token">{credential}</code>
          <div className="button-row">
            <button
              className="primary"
              onClick={() => {
                void navigator.clipboard
                  .writeText(credential)
                  .then(() => notify('已复制凭据，请妥善保存'))
                  .catch(() => setError('复制失败，请手动选择凭据文本'))
              }}
            >
              <Copy size={14} />
              复制凭据
            </button>
            <button onClick={() => setCredential('')}>我已保存</button>
          </div>
        </section>
      )}

      <div className="agent-layout">
        <div className="agent-main">
          <section className="agent-card agent-create-card">
            <div className="agent-section-head">
              <h3>创建连接</h3>
              <p>给这个 MCP 客户端一条独立、可撤销的访问路径。</p>
            </div>
            <section className="agent-subsection">
              <h4 className="agent-subhead">基本信息</h4>
              <div className="agent-field-grid agent-field-grid-three">
                <label className="agent-field" htmlFor="agent-name">
                  <span className="field-label">连接名称</span>
                  <input
                    id="agent-name"
                    value={name}
                    placeholder="例如：本机 Pi"
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                <div className="agent-field">
                  <span className="field-label">客户端</span>
                  <SelectField
                    id="agent-client"
                    ariaLabel="客户端"
                    value={clientType}
                    onChange={setClientType}
                    options={[
                      { value: 'pi', label: 'Pi Agent' },
                      { value: 'codex', label: 'Codex' },
                      { value: 'dsh', label: 'DeepSeek Harness' },
                      { value: 'other', label: '其他' },
                    ]}
                  />
                </div>
                <div className="agent-field">
                  <span className="field-label">有效期</span>
                  <SelectField
                    id="agent-expiry"
                    ariaLabel="有效期"
                    value={expiresInDays}
                    onChange={setExpiresInDays}
                    options={[
                      { value: '', label: '长期有效', description: '可随时撤销' },
                      { value: '1', label: '1 天' },
                      { value: '7', label: '7 天' },
                      { value: '30', label: '30 天' },
                      { value: '90', label: '90 天' },
                    ]}
                  />
                </div>
              </div>
            </section>

            <section className="agent-subsection">
              <div className="agent-subhead-row">
                <h4 className="agent-subhead">授权范围</h4>
                <span className="agent-required">必选</span>
                <span className="agent-field-meta">
                  {scopeMode === 'all' ? '全部脑图' : `${selected.length} / ${maps.length}`}
                </span>
              </div>
              <p className="agent-field-help">选择此连接可以读取的已同步脑图。之后仍可修改范围。</p>
              <div className="agent-field">
                <span className="field-label">选择范围</span>
                <SelectField
                  id="agent-scope"
                  ariaLabel="授权范围"
                  value={scopeMode}
                  onChange={(next) => setScopeMode(next === 'all' ? 'all' : 'specific')}
                  options={[
                    { value: 'specific', label: '指定脑图', description: '只授权手动选择的脑图' },
                    {
                      value: 'all',
                      label: '全部脑图',
                      description: '包含以后新建的脑图',
                    },
                  ]}
                />
              </div>
              {scopeMode === 'specific' ? (
                <div className="agent-map-list" role="group" aria-label="选择授权脑图">
                  {maps.length === 0 && <p className="muted">当前没有可授权的脑图。</p>}
                  {maps.map((map) => (
                    <label key={map.id} className="agent-map-item">
                      <input
                        type="checkbox"
                        checked={selected.includes(map.id)}
                        onChange={(event) =>
                          setSelected((current) =>
                            event.target.checked
                              ? [...current, map.id]
                              : current.filter((id) => id !== map.id),
                          )
                        }
                      />
                      {map.title}
                    </label>
                  ))}
                </div>
              ) : (
                <p className="agent-field-help">
                  选择全部脑图后，该连接会自动包含你以后新建的脑图；请确认再继续。
                </p>
              )}
            </section>

            <section className="agent-subsection">
              <h4 className="agent-subhead">读取确认方式</h4>
              <div className="agent-option-seg" role="group" aria-label="读取确认方式">
                <button
                  type="button"
                  className={confirmMode === 'confirm' ? 'active' : ''}
                  aria-pressed={confirmMode === 'confirm'}
                  onClick={() => setConfirmMode('confirm')}
                >
                  每次读取前在 Mindme 确认
                </button>
                <button
                  type="button"
                  className={confirmMode === 'direct' ? 'active' : ''}
                  aria-pressed={confirmMode === 'direct'}
                  onClick={() => setConfirmMode('direct')}
                >
                  授权范围内直接读取
                </button>
              </div>
            </section>

            <section className="agent-subsection">
              <WriteScopeFields
                maps={maps}
                scopeMapIds={scopeMode === 'all' ? null : selected}
                mode={writeScopeMode}
                onModeChange={setWriteScopeMode}
                branches={writeScopeBranches}
                onChange={setWriteScopeBranches}
                prefix="创建连接："
              />
            </section>

            <section className="agent-subsection agent-policy-section">
              <h4 className="agent-subhead">写入操作授权</h4>
              <p className="agent-field-meta">每类可随时修改</p>
              <WritePolicyEditor
                value={writePolicy}
                onChange={setWritePolicy}
                prefix="创建连接："
              />
              {writePolicy.delete !== 'off' && (
                <p className="agent-warning">
                  删除会移除任意非根节点及其整棵子树，不进入回收站，只能靠历史版本恢复。
                </p>
              )}
              <div className="agent-limit-grid">
                <label className="agent-field" htmlFor="agent-single-limit">
                  <span className="field-label">单次最多节点数</span>
                  <input
                    id="agent-single-limit"
                    inputMode="numeric"
                    placeholder="留空 = 不限"
                    value={singleLimit}
                    onChange={(event) => setSingleLimit(event.target.value)}
                  />
                </label>
                <label className="agent-field" htmlFor="agent-daily-limit">
                  <span className="field-label">每日最多节点数</span>
                  <input
                    id="agent-daily-limit"
                    inputMode="numeric"
                    placeholder="留空 = 不限"
                    value={dailyLimit}
                    onChange={(event) => setDailyLimit(event.target.value)}
                  />
                </label>
              </div>
              <p className="agent-field-help">
                五类自动操作共享「受影响节点数」限额（新增按节点数、删除/移动按整棵子树、文字/图标按涉及节点）；留空表示不限。默认
                500 / 1000。
              </p>
            </section>

            <section className="agent-subsection">
              <button
                type="button"
                className="agent-marker-entry"
                aria-haspopup="dialog"
                onClick={() => setMarkerCatalogOpen(true)}
              >
                <span>
                  可设置的图标清单（{markerCatalog.categories.length} 类 /{' '}
                  {markerCatalog.totalValues} 个）
                </span>
                <span aria-hidden="true">查看图标 →</span>
              </button>
              <p className="agent-field-help">
                MCP 连接可通过工具 mindme_get_marker_catalog 获取同一目录。
              </p>
              <label className="agent-check">
                <input
                  type="checkbox"
                  checked={acknowledged}
                  onChange={(event) => setAcknowledged(event.target.checked)}
                />
                我了解脑图内容可能进入MCP 连接、对话记录或模型服务，且发送后无法收回。
              </label>
              <label className="agent-check">
                <input
                  type="checkbox"
                  checked={allowCreateMap}
                  onChange={(event) => setAllowCreateMap(event.target.checked)}
                />
                允许该连接提交创建新脑图提案（需在 Mindme 确认）
              </label>
              <p className="agent-field-help">
                独立于读取与五类写操作授权，默认不允许。经确认创建的新图会自动加入该连接的授权范围，但不会自动获得写入权限。
              </p>
            </section>

            <div className="dialog-actions agent-create-actions">
              <button type="button" onClick={close}>
                取消
              </button>
              <button className="primary" disabled={!csrf} onClick={() => void create()}>
                创建连接
              </button>
            </div>
          </section>
        </div>

        <aside className="agent-rail" aria-label="已创建的连接概览">
          <div className="agent-rail-head">
            <h3>已创建的连接</h3>
            <span>{connections.length}</span>
          </div>
          {connections.length === 0 && <p className="muted small">还没有创建连接。</p>}
          <div className="agent-rail-list">
            {connections.slice(0, 4).map((connection) => (
              <div className="agent-rail-card" key={connection.id}>
                <div className="agent-rail-name">
                  <b>{connection.name}</b>
                  <span className={`agent-rail-status ${connection.status}`}>
                    {connection.status === 'active'
                      ? '有效'
                      : connection.status === 'expired'
                        ? '已过期'
                        : '已撤销'}
                  </span>
                </div>
                <p>{clientLabels[connection.clientType] ?? connection.clientType}</p>
                <small>{writePolicySummary(connection.writePolicy)}</small>
              </div>
            ))}
          </div>
          {connections.length > 4 && (
            <p className="agent-rail-more">
              还有 {connections.length - 4} 个连接，在下方「连接管理」中查看。
            </p>
          )}
          <p className="agent-rail-note">在下方「连接管理」中编辑、撤销或清除访问摘要。</p>
        </aside>
      </div>

      <section className="agent-card">
        <h3>待确认读取（{approvals.length}）</h3>
        <p className="muted">页面每 4 秒自动刷新；MCP 连接等待确认通常不超过 1 分钟。</p>
        {approvals.length === 0 && <p className="muted">暂无待确认请求。</p>}
        {approvals.map((approval) => (
          <div className="agent-approval" key={approval.id}>
            <p>
              <b>{approval.connectionName}</b>（
              {clientLabels[approval.clientType] ?? approval.clientType}） 请求
              {actionLabels[approval.action] ?? approval.action}
            </p>
            <p className="muted">
              {approval.target
                ? `目标：${mapTitle(approval.target.mapId)}${
                    approval.target.nodeId ? ` / 节点 ${approval.target.nodeId}` : ''
                  }`
                : '目标：该连接全部授权脑图'}
              {' · '}到期 {date(approval.expiresAt)}
            </p>
            {Object.keys(approval.params).length > 0 && (
              <p className="muted">
                参数：{JSON.stringify(approval.params).slice(0, 300)}
                （不可信输入，仅作为纯文本展示）
              </p>
            )}
            <div className="button-row">
              <button
                className="primary"
                disabled={!csrf}
                onClick={() => void decide(approval, 'once')}
              >
                <ShieldCheck size={14} />
                仅本次
              </button>
              <button disabled={!csrf} onClick={() => void decide(approval, 'task')}>
                本次任务 15 分钟
              </button>
              <button
                className="danger"
                disabled={!csrf}
                onClick={() => void decide(approval, 'deny')}
              >
                <XCircle size={14} />
                拒绝
              </button>
            </div>
          </div>
        ))}
      </section>

      <section className="agent-card">
        <h3>待确认提案（{proposals.length}）</h3>
        <p className="muted">
          提案不会直接修改脑图；确认后整份应用，应用前自动保存历史版本。「创建新脑图」提案确认后会新建一张脑图并自动加入该连接的授权范围，不会改动已有脑图。整棵树按层级展示；取消节点会连带取消它的后代，重新勾选后代时也会勾选祖先。
        </p>
        {proposals.length === 0 && <p className="muted">暂无待确认提案。</p>}
        {proposals.map((proposal) => {
          const items =
            drafts[proposal.id] ??
            proposal.items.map((item) => ({ text: item.after ?? '', include: true }))
          const parents = proposalParentIndexes(proposal.items)
          const depths = proposalItemDepths(parents)
          return (
            <div className="agent-proposal" key={proposal.id}>
              <p>
                <b>{proposal.connectionName ?? 'MCP 连接'}</b> ·{' '}
                {proposal.kind === 'create_map' ? '创建新脑图：' : ''}
                {proposal.mapTitle}
              </p>
              <p className="muted">
                {proposal.summary} · 到期 {date(proposal.expiresAt)}
              </p>
              {proposal.kind === 'create_map' && proposal.items.length === 0 && (
                <p className="muted">仅创建标题根节点，不添加子节点。</p>
              )}
              <ul className="agent-proposal-items">
                {proposal.items.map((item, index) => (
                  <li
                    key={`${proposal.id}-${index}`}
                    style={depths[index] ? { marginLeft: `${depths[index] * 16}px` } : undefined}
                  >
                    <label className="agent-check">
                      <input
                        type="checkbox"
                        checked={items[index]?.include ?? true}
                        onChange={(event) =>
                          setDrafts((current) => ({
                            ...current,
                            [proposal.id]: withProposalInclude(
                              items,
                              parents,
                              index,
                              event.target.checked,
                            ),
                          }))
                        }
                      />
                      {proposalItemLabel(item)}
                    </label>
                    {item.kind === 'text' && <p className="muted">原文字：{item.before ?? ''}</p>}
                    {item.kind === 'delete' && item.subtreeSample && (
                      <p className="muted">
                        将删除：{item.subtreeSample.map((entry) => entry.text).join('、')}
                        {(item.subtreeCount ?? 0) > item.subtreeSample.length ? ' …' : ''}
                      </p>
                    )}
                    {item.kind === 'marker' && (
                      <p className="muted">
                        原图标：
                        {item.before === null || item.before === undefined
                          ? '无'
                          : markerLabel(item.category as MarkerCategory, item.before)}
                      </p>
                    )}
                    {(item.kind === 'text' || item.kind === 'add') && (
                      <textarea
                        rows={2}
                        value={items[index]?.text ?? item.after ?? ''}
                        onChange={(event) =>
                          setDrafts((current) => ({
                            ...current,
                            [proposal.id]: items.map((entry, position) =>
                              position === index ? { ...entry, text: event.target.value } : entry,
                            ),
                          }))
                        }
                      />
                    )}
                  </li>
                ))}
              </ul>
              <div className="button-row">
                <button
                  className="primary"
                  disabled={!csrf}
                  onClick={() => void decideProposal(proposal, 'apply')}
                >
                  {proposal.kind === 'create_map' ? '确认创建' : '应用提案'}
                </button>
                <button
                  className="danger"
                  disabled={!csrf}
                  onClick={() => void decideProposal(proposal, 'deny')}
                >
                  拒绝
                </button>
              </div>
            </div>
          )
        })}
      </section>
      {conflicts.length > 0 && (
        <section className="agent-card" role="status">
          <h3>最近冲突的提案（{conflicts.length}）</h3>
          <p className="muted">
            以下提案没有应用：目标内容可能已被修改，或连接授权范围已经变更。请让 Agent
            重新读取最新内容后再提交；这些记录保留 7 天。
          </p>
          {conflicts.map((conflict) => (
            <div className="agent-conflict" key={conflict.id}>
              <p>
                <b>{conflict.connectionName ?? 'MCP 连接'}</b> ·{' '}
                {conflict.kind === 'create_map' ? '创建新脑图：' : ''}
                {conflict.mapTitle}
              </p>
              <p className="muted">
                {conflict.summary} · {conflict.conflictReason ?? '目标或上下文已发生变化'}
                {conflict.decidedAt ? ` · ${date(conflict.decidedAt)}` : ''}
              </p>
            </div>
          ))}
        </section>
      )}
      <section className="agent-card">
        <h3>连接管理（{connections.length}）</h3>
        {connections.length === 0 && <p className="muted">还没有创建连接。</p>}
        {connections.map((connection) => (
          <div className="agent-connection" key={connection.id}>
            <p>
              <b>{connection.name}</b> ·{' '}
              {clientLabels[connection.clientType] ?? connection.clientType}
              {' · '}
              {connection.scopeMode === 'all'
                ? '全部脑图'
                : connection.mapIds.map(mapTitle).join('、') || '未选择脑图'}
            </p>
            <p className="muted">
              {connection.confirmMode === 'confirm' ? '每次读取前确认' : '授权范围内直接读取'}
              {' · '}
              {connection.expiresAt ? `有效期至 ${date(connection.expiresAt)}` : '长期有效'}
              {' · '}
              创建于 {date(connection.createdAt)}
              {' · '}
              {connection.lastUsedAt ? `最近访问 ${date(connection.lastUsedAt)}` : '尚未访问'}
              {' · '}
              状态：
              {connection.status === 'active'
                ? '有效'
                : connection.status === 'expired'
                  ? '已过期'
                  : '已撤销'}
            </p>
            <p className="muted">
              写入：{writePolicySummary(connection.writePolicy)} · 今日自动写入{' '}
              {connection.writeUsage.usedNodes} /{' '}
              {connection.writeLimits.dailyNodes === null
                ? '不限'
                : connection.writeLimits.dailyNodes}{' '}
              节点
              {' · '}创建脑图：{connection.allowCreateMap ? '可提交提案（需确认）' : '不允许'}
            </p>
            <p className="muted">
              写入范围：
              {connection.writeScopeMode === 'all'
                ? '整图'
                : connection.writeScopeBranches
                    .map((branch) => writeScopeBranchLabel(maps, branch))
                    .join('、') || '指定分支（未选择）'}
            </p>
            {connection.status === 'active' && connection.writeScopePaused && (
              <div className="agent-warning">
                <p>
                  写入已暂停：授权分支根节点的位置已变化或节点已不存在。请确认新位置后恢复，或编辑写入范围重新选择。
                </p>
                <button disabled={!csrf} onClick={() => void confirmBranchPosition(connection)}>
                  确认分支新位置并恢复写入
                </button>
              </div>
            )}
            {connection.status === 'active' &&
              (editingId === connection.id ? (
                <div className="agent-connection-settings">
                  <label className="field-label" htmlFor={`agent-edit-scope-${connection.id}`}>
                    编辑授权范围
                  </label>
                  <SelectField
                    id={`agent-edit-scope-${connection.id}`}
                    ariaLabel="编辑连接：授权范围"
                    value={editScopeMode}
                    onChange={(next) => setEditScopeMode(next === 'all' ? 'all' : 'specific')}
                    options={[
                      { value: 'specific', label: '指定脑图', description: '只授权手动选择的脑图' },
                      {
                        value: 'all',
                        label: '全部脑图',
                        description: '包含以后新建的脑图',
                      },
                    ]}
                  />
                  {editScopeMode === 'specific' ? (
                    <div
                      className="agent-map-list"
                      role="group"
                      aria-label="编辑连接：选择授权脑图"
                    >
                      {maps.map((map) => (
                        <label key={map.id} className="agent-map-item">
                          <input
                            type="checkbox"
                            checked={editMapIds.includes(map.id)}
                            onChange={(event) =>
                              setEditMapIds((current) =>
                                event.target.checked
                                  ? [...current, map.id]
                                  : current.filter((id) => id !== map.id),
                              )
                            }
                          />
                          {map.title}
                        </label>
                      ))}
                      {editMapIds
                        .filter((id) => !maps.some((map) => map.id === id))
                        .map((id) => (
                          <label key={id} className="agent-map-item">
                            <input
                              type="checkbox"
                              checked
                              onChange={() =>
                                setEditMapIds((current) =>
                                  current.filter((candidate) => candidate !== id),
                                )
                              }
                            />
                            {mapTitle(id)}（已不在可选列表）
                          </label>
                        ))}
                    </div>
                  ) : (
                    <p className="muted small">
                      保存为全部脑图后，该连接会自动包含你以后新建的脑图。
                    </p>
                  )}
                  <label className="field-label" htmlFor={`agent-edit-confirm-${connection.id}`}>
                    读取确认方式
                  </label>
                  <SelectField
                    id={`agent-edit-confirm-${connection.id}`}
                    ariaLabel="编辑连接：读取确认方式"
                    value={editConfirmMode}
                    onChange={(next) =>
                      setEditConfirmMode(next === 'direct' ? 'direct' : 'confirm')
                    }
                    options={[
                      { value: 'direct', label: '授权范围内直接读取' },
                      { value: 'confirm', label: '每次读取前在 Mindme 确认' },
                    ]}
                  />
                  <label className="field-label" htmlFor={`agent-edit-expiry-${connection.id}`}>
                    有效期
                  </label>
                  <SelectField
                    id={`agent-edit-expiry-${connection.id}`}
                    ariaLabel="编辑连接：有效期"
                    value={editExpiry}
                    onChange={(next) =>
                      setEditExpiry(next as 'keep' | 'never' | '1' | '7' | '30' | '90')
                    }
                    options={[
                      {
                        value: 'keep',
                        label: connection.expiresAt
                          ? `保持当前（至 ${date(connection.expiresAt)}）`
                          : '保持当前（长期有效）',
                      },
                      { value: 'never', label: '改为长期有效' },
                      { value: '1', label: '改为 1 天内有效' },
                      { value: '7', label: '改为 7 天内有效' },
                      { value: '30', label: '改为 30 天内有效' },
                      { value: '90', label: '改为 90 天内有效' },
                    ]}
                  />
                  <p className="muted small">
                    修改授权范围或读取确认方式会立即生效，并作废该连接待确认的读取和临时读取许可；超出新范围的待确认提案会转为冲突。原凭据继续有效。
                  </p>
                  <WriteScopeFields
                    maps={maps}
                    scopeMapIds={editScopeMode === 'all' ? null : editMapIds}
                    mode={editWriteScopeMode}
                    onModeChange={setEditWriteScopeMode}
                    branches={editWriteScopeBranches}
                    onChange={setEditWriteScopeBranches}
                    prefix="编辑连接："
                  />
                  <label className="agent-check">
                    <input
                      type="checkbox"
                      checked={editAllowCreateMap}
                      onChange={(event) => setEditAllowCreateMap(event.target.checked)}
                    />
                    允许该连接提交创建新脑图提案（需在 Mindme 确认）
                  </label>
                  <p className="field-label">编辑写操作授权</p>
                  <WritePolicyEditor
                    value={editPolicy}
                    onChange={setEditPolicy}
                    prefix="编辑连接："
                  />
                  {editPolicy.delete !== 'off' && (
                    <p className="agent-warning">
                      删除会移除任意非根节点及其整棵子树，不进入回收站，只能靠历史版本恢复。
                    </p>
                  )}
                  <div className="agent-row">
                    <label className="field-label" htmlFor={`agent-edit-single-${connection.id}`}>
                      单次最多节点数
                    </label>
                    <input
                      id={`agent-edit-single-${connection.id}`}
                      inputMode="numeric"
                      placeholder="留空 = 不限"
                      value={editSingleLimit}
                      onChange={(event) => setEditSingleLimit(event.target.value)}
                    />
                    <label className="field-label" htmlFor={`agent-edit-daily-${connection.id}`}>
                      每日最多节点数
                    </label>
                    <input
                      id={`agent-edit-daily-${connection.id}`}
                      inputMode="numeric"
                      placeholder="留空 = 不限"
                      value={editDailyLimit}
                      onChange={(event) => setEditDailyLimit(event.target.value)}
                    />
                  </div>
                  <div className="button-row">
                    <button
                      className="primary"
                      disabled={!csrf}
                      onClick={() => void saveConnectionSettings(connection)}
                    >
                      保存设置
                    </button>
                    <button onClick={() => setEditingId('')}>取消</button>
                  </div>
                </div>
              ) : pendingRevoke === connection.id ? (
                <div className="button-row">
                  <button
                    className="danger"
                    disabled={!csrf}
                    onClick={() => void revoke(connection)}
                  >
                    确认撤销
                  </button>
                  <button onClick={() => setPendingRevoke('')}>取消</button>
                </div>
              ) : pendingClear === connection.id ? (
                <div>
                  <p className="agent-warning">
                    将清除连接「{connection.name}」的全部访问摘要（当前显示{' '}
                    {entries.filter((entry) => entry.connectionId === connection.id).length} 条）。
                    只清除记录，不撤销连接，也不影响授权。
                  </p>
                  <div className="button-row">
                    <button
                      className="danger"
                      disabled={!csrf}
                      onClick={() => void clearLog(connection.id)}
                    >
                      确认清除
                    </button>
                    <button onClick={() => setPendingClear('')}>取消</button>
                  </div>
                </div>
              ) : (
                <div className="button-row">
                  <button disabled={!csrf} onClick={() => startEditConnection(connection)}>
                    编辑设置
                  </button>
                  <button onClick={() => setPendingRevoke(connection.id)}>撤销连接</button>
                  <button
                    disabled={
                      !csrf || !entries.some((entry) => entry.connectionId === connection.id)
                    }
                    onClick={() => setPendingClear(connection.id)}
                  >
                    清除此连接的访问摘要
                  </button>
                </div>
              ))}
          </div>
        ))}
      </section>

      <section className="agent-card">
        <h3>访问摘要（最近 {entries.length} 条，保留 30 天）</h3>
        <p className="muted">
          只记录时间、连接、操作类型、目标标识、受影响节点数（写入类）和结果，不保存正文或搜索词。清除前会展示范围并确认，清除不影响连接授权。
        </p>
        {entries.length === 0 && <p className="muted">暂无访问记录。</p>}
        {entries.length > 0 && (
          <ul className="agent-log">
            {entries.map((entry) => (
              <li key={entry.id}>
                <span>{date(entry.at)}</span>
                <span>
                  {actionLabels[entry.action] ?? entry.action}
                  {entry.affectedNodes === null ? '' : `（${entry.affectedNodes} 节点）`}
                </span>
                <span>{entry.target || '—'}</span>
                <span className={`agent-result ${entry.result}`}>{resultLabels[entry.result]}</span>
              </li>
            ))}
          </ul>
        )}
        {pendingClear === 'all' ? (
          <div className="agent-warning">
            将清除全部访问摘要（当前显示 {entries.length} 条，涉及{' '}
            {new Set(entries.map((entry) => entry.connectionId)).size}{' '}
            个连接）。只清除记录，不撤销连接，也不影响授权。
            <div className="button-row">
              <button className="danger" disabled={!csrf} onClick={() => void clearLog()}>
                确认清除全部
              </button>
              <button onClick={() => setPendingClear('')}>取消</button>
            </div>
          </div>
        ) : (
          <div className="dialog-actions">
            <button
              className="danger"
              disabled={!csrf || entries.length === 0}
              onClick={() => setPendingClear('all')}
            >
              清除全部访问摘要
            </button>
          </div>
        )}
      </section>
      {markerCatalogOpen && <MarkerCatalogDialog close={() => setMarkerCatalogOpen(false)} />}
    </Dialog>
  )
}
