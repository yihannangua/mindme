import { useCallback, useEffect, useState } from 'react'
import { Copy, ShieldCheck, XCircle } from 'lucide-react'
import { Dialog } from '../components/Dialog'

interface ConnectionView {
  id: string
  name: string
  clientType: string
  scopeMode: 'specific' | 'all'
  mapIds: string[]
  confirmMode: 'direct' | 'confirm'
  permissions: string[]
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
  at: number
}

interface ProposalItem {
  kind: 'add' | 'text'
  nodeId?: string
  parentId?: string
  path: { id: string; text: string }[]
  before?: string
  after: string
}

interface ProposalView {
  id: string
  mapId: string
  mapTitle: string
  summary: string
  status: string
  createdAt: number
  expiresAt: number
  connectionName?: string
  clientType?: string
  items: ProposalItem[]
}

interface ProposalDraftItem {
  text: string
  include: boolean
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

async function request<T>(path: string, init: RequestInit = {}) {
  const response = await fetch(path, { credentials: 'same-origin', ...init })
  const body = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(body.error || `请求失败（${response.status}）`)
  return body
}

/** 外部 Agent 连接与提案管理：创建、撤销、逐次审批、写入提案与访问摘要。 */
export function AgentConnections({
  close,
  csrf,
  maps,
  notify,
  enabled,
}: {
  close: () => void
  csrf: string
  maps: { id: string; title: string }[]
  notify: (text: string) => void
  enabled: boolean
}) {
  const [connections, setConnections] = useState<ConnectionView[]>([])
  const [approvals, setApprovals] = useState<ApprovalView[]>([])
  const [entries, setEntries] = useState<AccessEntry[]>([])
  const [proposals, setProposals] = useState<ProposalView[]>([])
  const [drafts, setDrafts] = useState<Record<string, ProposalDraftItem[]>>({})
  const [error, setError] = useState('')
  const [credential, setCredential] = useState('')
  const [pendingRevoke, setPendingRevoke] = useState('')
  const [name, setName] = useState('')
  const [clientType, setClientType] = useState('pi')
  const [scopeMode, setScopeMode] = useState<'specific' | 'all'>('specific')
  const [selected, setSelected] = useState<string[]>([])
  const [confirmMode, setConfirmMode] = useState<'direct' | 'confirm'>('confirm')
  const [expiresInDays, setExpiresInDays] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const [allowWrite, setAllowWrite] = useState(false)

  const load = useCallback(async () => {
    const [connectionData, approvalData, logData, proposalData] = await Promise.all([
      request<{ connections: ConnectionView[] }>('/api/agent/connections'),
      request<{ approvals: ApprovalView[] }>('/api/agent/approvals'),
      request<{ entries: AccessEntry[] }>('/api/agent/access-log'),
      request<{ proposals: ProposalView[] }>('/api/agent/proposals'),
    ])
    setConnections(connectionData.connections)
    setApprovals(approvalData.approvals)
    setEntries(logData.entries)
    setProposals(proposalData.proposals)
    setDrafts((current) => {
      const next = { ...current }
      for (const proposal of proposalData.proposals)
        if (!next[proposal.id])
          next[proposal.id] = proposal.items.map((item) => ({ text: item.after, include: true }))
      return next
    })
  }, [])

  useEffect(() => {
    if (!enabled) return
    void load().catch((caught: unknown) =>
      setError(caught instanceof Error ? caught.message : '读取 Agent 连接失败'),
    )
    // 待确认请求可能在对话框打开后才出现，定时刷新让审批无需关闭重开。
    const timer = setInterval(() => {
      void load().catch(() => undefined)
    }, 4000)
    return () => clearInterval(timer)
  }, [enabled, load])

  if (!enabled)
    return (
      <Dialog title="Agent 连接（未启用）" close={close} wide>
        <p className="muted">
          外部 Agent 连接当前在服务端未启用。自托管部署默认开启；当前实例可能显式设置了{' '}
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
            <li>刷新本页并重新登录，再返回左侧栏「Agent 连接」创建授权连接。</li>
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
      if (!acknowledged) throw new Error('请先确认内容可能发送到外部 Agent 或模型服务')
      const created = await post('/api/agent/connections', {
        name: name.trim() || '外部 Agent 连接',
        clientType,
        scopeMode,
        mapIds: scopeMode === 'specific' ? selected : [],
        confirmMode,
        expiresInDays: expiresInDays ? Number(expiresInDays) : null,
        acknowledgeExternal: acknowledged,
        allowWrite,
      })
      const result = created as { credential: string }
      setCredential(result.credential)
      setName('')
      setSelected([])
      setAcknowledged(false)
      setAllowWrite(false)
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
          drafts[proposal.id] ?? proposal.items.map((item) => ({ text: item.after, include: true }))
        const ops = proposal.items.flatMap((item, index) => {
          const draft = items[index]
          if (!draft?.include) return []
          const text = draft.text.trim()
          if (!text) throw new Error('提案中存在空白文字，请填写或移除该项')
          return [
            item.kind === 'text'
              ? { type: 'text' as const, nodeId: item.nodeId, text }
              : {
                  type: 'add' as const,
                  ...(item.nodeId ? { nodeId: item.nodeId } : {}),
                  parentId: item.parentId,
                  text,
                },
          ]
        })
        if (!ops.length) throw new Error('请至少保留一项提案内容')
        await post(`/api/agent/proposals/${proposal.id}/decision`, { decision: 'apply', ops })
      },
      decision === 'deny' ? '已拒绝提案' : '提案已应用',
    )

  const revoke = (connection: ConnectionView) =>
    run(async () => {
      await post(`/api/agent/connections/${connection.id}/revoke`, {})
      setPendingRevoke('')
    }, '已撤销连接，相关许可立即失效')

  const clearLog = () =>
    run(async () => {
      await post('/api/agent/access-log/clear', {})
    }, '已清除访问摘要，连接授权不受影响')

  const mapTitle = (mapId: string) => maps.find((map) => map.id === mapId)?.title ?? mapId

  return (
    <Dialog title="Agent 连接" close={close} wide>
      <p className="muted">
        外部 Agent 使用独立凭据，只能访问你明确授权的服务端已同步内容，写入提案仍需你逐份确认；
        不共享浏览器会话、Passkey 或恢复码。撤销连接或过期后立即停止新的访问。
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

      <section className="agent-card">
        <h3>创建连接</h3>
        <label className="field-label" htmlFor="agent-name">
          连接名称
        </label>
        <input
          id="agent-name"
          value={name}
          placeholder="例如：本机 Pi"
          onChange={(event) => setName(event.target.value)}
        />
        <div className="agent-row">
          <label className="field-label" htmlFor="agent-client">
            客户端
          </label>
          <select
            id="agent-client"
            value={clientType}
            onChange={(event) => setClientType(event.target.value)}
          >
            <option value="pi">Pi Agent</option>
            <option value="codex">Codex</option>
            <option value="dsh">DeepSeek Harness</option>
            <option value="other">其他</option>
          </select>
          <label className="field-label" htmlFor="agent-expiry">
            有效期
          </label>
          <select
            id="agent-expiry"
            value={expiresInDays}
            onChange={(event) => setExpiresInDays(event.target.value)}
          >
            <option value="">长期有效（可随时撤销）</option>
            <option value="1">1 天</option>
            <option value="7">7 天</option>
            <option value="30">30 天</option>
            <option value="90">90 天</option>
          </select>
        </div>
        <label className="field-label" htmlFor="agent-scope">
          授权范围（必须主动选择）
        </label>
        <select
          id="agent-scope"
          value={scopeMode}
          onChange={(event) => setScopeMode(event.target.value === 'all' ? 'all' : 'specific')}
        >
          <option value="specific">指定脑图</option>
          <option value="all">全部脑图（包含以后新建的脑图）</option>
        </select>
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
          <p className="muted">选择全部脑图后，该连接会自动包含你以后新建的脑图；请确认再继续。</p>
        )}
        <label className="field-label" htmlFor="agent-confirm">
          读取确认方式
        </label>
        <select
          id="agent-confirm"
          value={confirmMode}
          onChange={(event) =>
            setConfirmMode(event.target.value === 'direct' ? 'direct' : 'confirm')
          }
        >
          <option value="confirm">每次读取前在 Mindme 确认</option>
          <option value="direct">授权范围内直接读取</option>
        </select>
        <label className="agent-check">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(event) => setAcknowledged(event.target.checked)}
          />
          我了解脑图内容可能进入外部 Agent、对话记录或模型服务，且发送后无法收回。
        </label>
        <label className="agent-check">
          <input
            type="checkbox"
            checked={allowWrite}
            onChange={(event) => setAllowWrite(event.target.checked)}
          />
          允许该连接提交修改提案（新增节点或改写文字，仍需你逐份确认后才会生效）
        </label>
        <div className="dialog-actions">
          <button className="primary" disabled={!csrf} onClick={() => void create()}>
            创建连接
          </button>
        </div>
      </section>

      <section className="agent-card">
        <h3>待确认读取（{approvals.length}）</h3>
        <p className="muted">页面每 4 秒自动刷新；外部 Agent 等待确认通常不超过 1 分钟。</p>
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
          提案不会直接修改脑图；确认后整份应用，应用前自动保存历史版本。整棵树按层级展示；取消节点会连带取消它的后代，重新勾选后代时也会勾选祖先。
        </p>
        {proposals.length === 0 && <p className="muted">暂无待确认提案。</p>}
        {proposals.map((proposal) => {
          const items =
            drafts[proposal.id] ??
            proposal.items.map((item) => ({ text: item.after, include: true }))
          const parents = proposalParentIndexes(proposal.items)
          const depths = proposalItemDepths(parents)
          return (
            <div className="agent-proposal" key={proposal.id}>
              <p>
                <b>{proposal.connectionName ?? '外部 Agent'}</b> · {proposal.mapTitle}
              </p>
              <p className="muted">
                {proposal.summary} · 到期 {date(proposal.expiresAt)}
              </p>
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
                      {item.kind === 'text' ? '改写' : '新增'}：
                      {item.path.map((entry) => entry.text).join(' / ')}
                    </label>
                    {item.kind === 'text' && <p className="muted">原文字：{item.before ?? ''}</p>}
                    <textarea
                      rows={2}
                      value={items[index]?.text ?? item.after}
                      onChange={(event) =>
                        setDrafts((current) => ({
                          ...current,
                          [proposal.id]: items.map((entry, position) =>
                            position === index ? { ...entry, text: event.target.value } : entry,
                          ),
                        }))
                      }
                    />
                  </li>
                ))}
              </ul>
              <div className="button-row">
                <button
                  className="primary"
                  disabled={!csrf}
                  onClick={() => void decideProposal(proposal, 'apply')}
                >
                  应用提案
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
      <section className="agent-card">
        <h3>已创建的连接（{connections.length}）</h3>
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
              {connection.lastUsedAt ? `最近访问 ${date(connection.lastUsedAt)}` : '尚未访问'}
              {' · '}
              状态：
              {connection.status === 'active'
                ? '有效'
                : connection.status === 'expired'
                  ? '已过期'
                  : '已撤销'}
            </p>
            {connection.status === 'active' &&
              (pendingRevoke === connection.id ? (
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
              ) : (
                <div className="button-row">
                  <button onClick={() => setPendingRevoke(connection.id)}>撤销连接</button>
                </div>
              ))}
          </div>
        ))}
      </section>

      <section className="agent-card">
        <h3>访问摘要（最近 {entries.length} 条，保留 30 天）</h3>
        <p className="muted">只记录时间、连接、操作类型、目标标识和结果，不保存正文或搜索词。</p>
        {entries.length === 0 && <p className="muted">暂无访问记录。</p>}
        {entries.length > 0 && (
          <ul className="agent-log">
            {entries.map((entry) => (
              <li key={entry.id}>
                <span>{date(entry.at)}</span>
                <span>{actionLabels[entry.action] ?? entry.action}</span>
                <span>{entry.target || '—'}</span>
                <span className={`agent-result ${entry.result}`}>{resultLabels[entry.result]}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="dialog-actions">
          <button
            className="danger"
            disabled={!csrf || entries.length === 0}
            onClick={() => void clearLog()}
          >
            清除全部访问摘要
          </button>
        </div>
      </section>
    </Dialog>
  )
}
