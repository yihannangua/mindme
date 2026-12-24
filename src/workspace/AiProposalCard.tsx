import { useEffect, useState } from 'react'
import {
  AI_WRITE_OPERATION_LABELS,
  type AiProposalOpView,
  type AiProposalStatus,
  type AiProposalView,
} from '../../shared/ai'
import { AiClientError, decideAiProposal, editAiProposal } from '../ai/client'

interface Props {
  proposal: AiProposalView
  csrf: string
  onUpdated: (proposal: AiProposalView) => void
}

const STATUS_LABELS: Record<AiProposalStatus, string> = {
  pending: '待确认',
  applying: '应用中',
  applied: '已应用',
  denied: '已拒绝',
  expired: '已过期',
  conflict: '有冲突',
}

function errorText(error: unknown): string {
  if (error instanceof AiClientError) return error.message
  return error instanceof Error ? error.message : '提案处理失败，请稍后重试'
}

function pathLabel(path: string): string {
  return path || '（无可显示路径）'
}

function OpDescription({ op }: { op: AiProposalOpView }) {
  if (op.type === 'text') {
    return (
      <>
        <span className="ai-proposal-path">{pathLabel(op.path)}</span>
        <div className="ai-proposal-diff">
          <del>{op.before}</del>
          <span aria-hidden="true"> → </span>
          <ins>{op.text}</ins>
        </div>
      </>
    )
  }
  if (op.type === 'add') {
    return (
      <>
        <span>新增节点「{op.text}」</span>
        <span className="ai-proposal-path">到 {pathLabel(op.path)}</span>
      </>
    )
  }
  if (op.type === 'delete') {
    return (
      <>
        <span>删除节点「{op.text}」</span>
        <span className="ai-proposal-path">
          {pathLabel(op.path)} · 将删除整棵子树，共 {op.subtreeCount ?? 1} 个节点
        </span>
      </>
    )
  }
  if (op.type === 'move') {
    return (
      <>
        <span>移动节点「{op.text}」</span>
        <span className="ai-proposal-path">
          从 {pathLabel(op.path)} 到 {pathLabel(op.targetParentPath ?? '')}，放到第{' '}
          {(op.targetIndex ?? 0) + 1} 位 · 影响 {op.subtreeCount ?? 1} 个节点
        </span>
      </>
    )
  }
  return (
    <>
      <span>
        {op.value === null ? '清除' : '设置'}
        {op.categoryLabel ?? op.category ?? '图标'}
        图标：{op.beforeValueLabel ?? op.beforeValue ?? '无'} → {op.valueLabel ?? op.value ?? '无'}
      </span>
      <span className="ai-proposal-path">{pathLabel(op.path)}</span>
    </>
  )
}

export function AiProposalCard({ proposal, csrf, onUpdated }: Props) {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)
  const [drafts, setDrafts] = useState<Record<number, string>>({})
  const [removes, setRemoves] = useState<number[]>([])

  useEffect(() => {
    if (proposal.status !== 'pending') setEditing(false)
  }, [proposal.status])

  const showExpired = proposal.status === 'pending' && proposal.expiresAt <= Date.now()
  const effectiveStatus = showExpired ? 'expired' : proposal.status
  const canAct = proposal.status === 'pending' && !showExpired

  const applyResult = (next: AiProposalView) => {
    onUpdated(next)
  }

  const handleFailure = (caught: unknown) => {
    if (caught instanceof AiClientError && caught.proposal) applyResult(caught.proposal)
    setError(errorText(caught))
  }

  const decide = async (decision: 'confirm' | 'deny') => {
    if (!canAct || busy) return
    setBusy(decision)
    setError('')
    try {
      const result = await decideAiProposal(csrf, proposal.id, {
        decision,
        expectedVersion: proposal.version,
      })
      applyResult(result.proposal)
      setEditing(false)
    } catch (caught) {
      handleFailure(caught)
    } finally {
      setBusy('')
    }
  }

  const startEdit = () => {
    const next: Record<number, string> = {}
    for (const op of proposal.ops) {
      if (op.type === 'text' || op.type === 'add') next[op.index] = op.text ?? ''
    }
    setDrafts(next)
    setRemoves([])
    setError('')
    setEditing(true)
  }

  const saveEdit = async () => {
    if (!canAct || busy) return
    setBusy('edit')
    setError('')
    try {
      const edits: { index: number; text: string }[] = []
      for (const op of proposal.ops) {
        if (op.type !== 'text' && op.type !== 'add') continue
        const nextText = drafts[op.index] ?? ''
        if (nextText !== (op.text ?? '')) edits.push({ index: op.index, text: nextText })
      }
      if (!edits.length && !removes.length) {
        setEditing(false)
        return
      }
      const result = await editAiProposal(csrf, proposal.id, {
        version: proposal.version,
        edits,
        remove: removes,
      })
      applyResult(result.proposal)
      setEditing(false)
    } catch (caught) {
      handleFailure(caught)
    } finally {
      setBusy('')
    }
  }

  const toggleRemove = (index: number) => {
    setRemoves((current) =>
      current.includes(index) ? current.filter((item) => item !== index) : [...current, index],
    )
  }

  return (
    <article
      className={`ai-proposal ai-proposal-${effectiveStatus}`}
      aria-label={`写入提案：${proposal.summary}`}
    >
      <header className="ai-proposal-head">
        <span className="ai-proposal-title">写入提案</span>
        <span className="ai-badge">{STATUS_LABELS[effectiveStatus]}</span>
        <span className="muted small">
          影响 {proposal.affectedNodes} 个节点 ·{' '}
          {proposal.kinds.map((kind) => AI_WRITE_OPERATION_LABELS[kind]).join('、')}
        </span>
      </header>
      <p className="ai-proposal-summary">{proposal.summary}</p>
      <ol className="ai-proposal-ops" aria-label="提案操作">
        {proposal.ops.map((op) => (
          <li
            key={op.index}
            className={`ai-proposal-op ai-proposal-op-${op.type}`}
            style={{ paddingLeft: `${Math.max(0, (op.depth ?? 1) - 1) * 10}px` }}
          >
            <span className="ai-badge">{AI_WRITE_OPERATION_LABELS[op.type]}</span>
            <div className="ai-proposal-op-body">
              <OpDescription op={op} />
              {editing && (op.type === 'text' || op.type === 'add') && (
                <div className="ai-proposal-edit-row">
                  <label className="field-label">
                    新文字
                    <textarea
                      aria-label={`提案操作 ${op.index + 1} 文字`}
                      rows={2}
                      value={drafts[op.index] ?? ''}
                      onChange={(event) =>
                        setDrafts((current) => ({ ...current, [op.index]: event.target.value }))
                      }
                    />
                  </label>
                  {op.type === 'add' && (
                    <label className="ai-check">
                      <input
                        type="checkbox"
                        checked={removes.includes(op.index)}
                        aria-label={`移除新增节点 ${op.index + 1}`}
                        onChange={() => toggleRemove(op.index)}
                      />
                      移除这个新增节点
                    </label>
                  )}
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>

      {editing && canAct && (
        <div className="button-row">
          <button
            type="button"
            className="primary"
            disabled={busy !== ''}
            onClick={() => void saveEdit()}
          >
            {busy === 'edit' ? '保存中…' : '保存编辑'}
          </button>
          <button type="button" disabled={busy !== ''} onClick={() => setEditing(false)}>
            取消编辑
          </button>
        </div>
      )}

      {!editing && canAct && (
        <>
          <div className="button-row">
            <button
              type="button"
              className="primary"
              disabled={busy !== ''}
              onClick={() => void decide('confirm')}
            >
              {busy === 'confirm' ? '正在应用…' : '确认应用'}
            </button>
            <button type="button" disabled={busy !== ''} onClick={() => void decide('deny')}>
              拒绝
            </button>
            <button type="button" disabled={busy !== ''} onClick={startEdit}>
              编辑提案
            </button>
          </div>
          <p className="muted small">
            确认前会再次检查目标、上下文范围与冲突；整份提案要么全部应用，要么全部停止。 有效至{' '}
            {new Date(proposal.expiresAt).toLocaleString()}。
          </p>
        </>
      )}

      {proposal.status === 'applied' && (
        <p className="ai-proposal-result" role="note">
          已应用，修订 {proposal.appliedRevision ?? '?'}。可在脑图历史中查看或恢复。
        </p>
      )}
      {proposal.status === 'denied' && (
        <p className="ai-proposal-result" role="note">
          已拒绝，未修改脑图。
        </p>
      )}
      {(proposal.status === 'expired' || showExpired) && (
        <p className="ai-proposal-result" role="note">
          已过期，未修改脑图。
        </p>
      )}
      {proposal.status === 'applying' && (
        <p className="ai-proposal-result" role="note">
          正在应用…
        </p>
      )}
      {proposal.status === 'conflict' && (
        <p className="ai-proposal-result danger" role="note">
          有冲突，未应用：{proposal.conflictReason ?? '相关脑图已变化'}
        </p>
      )}
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
    </article>
  )
}
