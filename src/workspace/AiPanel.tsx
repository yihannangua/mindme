import { type ChangeEvent, type ClipboardEvent, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Paperclip,
  Pin,
  Settings,
} from 'lucide-react'
import {
  AI_LIMITS,
  aiThinkingLabel,
  aiThinkingValues,
  aiTokenBudget,
  type AiAttachment,
  type AiChatMessage,
  type AiContextPreview,
  type AiConversationMessage,
  type AiConversationView,
  type AiContextSelection,
  type AiConversationDeltaRequest,
  type AiConversationSyncDeltaItem,
  type AiProposalView,
  type AiProviderView,
  type AiSettingsView,
  type AiUsageView,
  estimateTextTokens,
} from '../../shared/ai'
import type { MindMap } from '../domain/types'
import {
  AiClientError,
  getAiSettings,
  previewAiContext,
  deleteAiConversation,
  saveAiConversationDelta,
  saveAiConversation,
  streamAiTurn,
  syncAiConversationDeltas,
  syncAiConversations,
} from '../ai/client'
import { appStore } from '../app/store'
import {
  defaultSelectionForMap,
  findBranchCandidates,
  nodePath,
  selectionNodeIds,
  truncateLabel,
} from '../ai/context'
import { AiMarkdown } from '../ai/markdown'
import { playAgentCompleteSound, primeAgentSound } from '../ai/sound'
import { Dialog } from '../components/Dialog'
import { AiProposalCard } from './AiProposalCard'
import {
  ATTACHMENT_ACCEPT,
  attachmentKindLabel,
  attachmentLimitError,
  parseAttachmentFile,
} from '../ai/attachments'

export interface AiFlushResult {
  ok: boolean
  seq: number
  reason?: string
}

interface Props {
  open: boolean
  onClose: () => void
  map: MindMap | null
  selectionIds: string[]
  /** 「父级」把主选区移到父节点时同步画布选区（蓝框与 activeId）。 */
  onSelectionChange: (ids: string[]) => void
  serverSeq: number
  csrf: string
  authenticated: boolean
  /** 设置对话框关闭后递增，让面板重新读取模型连接。 */
  settingsVersion: number
  /** 点击顶栏「对话」时递增，让面板以当前选区重新锚定上下文。 */
  selectionVersion: number
  /** 备份导入/恢复后递增，重新读取本地 AI 对话。 */
  conversationsVersion: number
  flush: () => Promise<AiFlushResult>
  onOpenSettings: () => void
  /** 当前对话上下文依据的节点（用于在脑图节点上画非持久化的 机器人头像标记）。 */
  onContextAnchorsChange?: (anchors: { mapId: string; nodeIds: string[] } | null) => void
}

type AiConversation = AiConversationView
type ChatItem = AiConversationMessage

function newId(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`
}

function messageOf(error: unknown): string {
  if (error instanceof AiClientError) return error.message
  return error instanceof Error ? error.message : '操作失败，请稍后重试'
}

const AI_PANEL_WIDTH_KEY = 'mindme.ai.panel.width.v1'
const AI_PANEL_MIN_WIDTH = 320
const AI_PANEL_MAX_WIDTH = 760
const AI_PANEL_DEFAULT_WIDTH = 430
const CONVERSATION_VIRTUALIZE_AFTER = 80
const CONVERSATION_VIRTUAL_ROW_HEIGHT = 61
const CONVERSATION_VIRTUAL_ROW_GAP = 3
const CONVERSATION_VIRTUAL_HEADER_HEIGHT = 22
const CONVERSATION_VIRTUAL_GROUP_GAP = 10
const CONVERSATION_VIRTUAL_OVERSCAN = 400
const CONVERSATION_VIRTUAL_OVERLAY_ROOM = 120

type ConversationListEntry =
  | { kind: 'header'; key: string; label: string; top: number; height: number }
  | {
      kind: 'conversation'
      key: string
      conversation: AiConversation
      top: number
      height: number
      position: number
    }

function clampPanelWidth(width: number): number {
  const max =
    typeof window === 'undefined'
      ? AI_PANEL_MAX_WIDTH
      : Math.max(AI_PANEL_MIN_WIDTH, Math.min(AI_PANEL_MAX_WIDTH, window.innerWidth - 48))
  return Math.min(Math.max(AI_PANEL_MIN_WIDTH, width), max)
}

function loadPanelWidth(): number {
  try {
    const raw = localStorage.getItem(AI_PANEL_WIDTH_KEY)
    const parsed = raw ? Number(raw) : NaN
    if (Number.isFinite(parsed)) return clampPanelWidth(parsed)
  } catch {
    // localStorage 不可用时使用默认宽度。
  }
  return AI_PANEL_DEFAULT_WIDTH
}

function sameIds(a: string[], b: string[]) {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((id) => set.has(id))
}

/** 模型回答里的 [n1] 这类内部别名 → 对用户可读的【节点名】。 */
function displayNodeAliases(text: string, aliases?: Record<string, string>): string {
  if (!aliases) return text
  return text.replace(/\[(n\d+)\]/gi, (match, alias: string) => {
    const name = aliases[alias.toLowerCase()]
    return name ? `【${name}】` : match
  })
}

function conversationTimeLabel(at: number): string {
  const date = new Date(at)
  const now = new Date()
  if (date.toDateString() === now.toDateString())
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return '昨天'
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function conversationDateGroup(at: number): string {
  const date = new Date(at)
  const now = new Date()
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (date.toDateString() === now.toDateString()) return '今天'
  if (date.toDateString() === yesterday.toDateString()) return '昨天'
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

function conversationSignature(conversation: AiConversation): string {
  const { rev: _rev, ...rest } = conversation
  return JSON.stringify(rest)
}

function conversationMessageContent(message: AiConversationMessage): string {
  const { seq: _seq, ...rest } = message
  return JSON.stringify(rest)
}

/**
 * 仅当消息没有删除/重排、且新消息都在末尾时返回增量请求。
 * 新建、压缩替换摘要、删除等会返回 null，调用方回退完整快照保存。
 */
function buildConversationDelta(
  previous: AiConversation | undefined,
  current: AiConversation,
): AiConversationDeltaRequest | null {
  if (!previous || previous.deletedAt !== null || current.deletedAt !== null) return null
  if (previous.rev !== current.rev) return null
  const previousIds = previous.messages.map((message) => message.id)
  const currentIds = current.messages.map((message) => message.id)
  if (currentIds.length < previousIds.length) return null
  if (previousIds.some((id, index) => currentIds[index] !== id)) return null
  const beforeById = new Map(previous.messages.map((message) => [message.id, message]))
  const upsertMessages = current.messages.filter((message) => {
    const before = beforeById.get(message.id)
    return !before || conversationMessageContent(before) !== conversationMessageContent(message)
  })
  return {
    baseRev: current.rev,
    title: current.title,
    mapId: current.mapId,
    mode: current.mode,
    draft: current.draft,
    createdAt: current.createdAt,
    updatedAt: current.updatedAt,
    archivedAt: current.archivedAt,
    upsertMessages,
  }
}

function applyConversationSyncDelta(
  current: AiConversation | undefined,
  delta: AiConversationSyncDeltaItem,
): AiConversation {
  const { full, messages: changedMessages, ...meta } = delta
  if (full || !current || delta.deletedAt !== null)
    return normalizeLoadedConversation({ ...meta, messages: changedMessages })
  const byId = new Map(current.messages.map((message) => [message.id, message]))
  for (const message of changedMessages) byId.set(message.id, message)
  const messages = [...byId.values()].sort(
    (left, right) => (left.seq ?? Number.MAX_SAFE_INTEGER) - (right.seq ?? Number.MAX_SAFE_INTEGER),
  )
  return normalizeLoadedConversation({ ...current, ...meta, messages })
}

/** 持久化读取时把上次中断留下的 streaming 标记改为 interrupted，避免刷新后一直显示生成中。 */
function normalizeLoadedConversation(conversation: AiConversation): AiConversation {
  return {
    ...conversation,
    archivedAt: conversation.archivedAt ?? null,
    deletedAt: conversation.deletedAt ?? null,
    rev: Number.isFinite(conversation.rev) ? conversation.rev : 0,
    messages: (conversation.messages ?? [])
      .map((message) =>
        message.status === 'streaming' ? { ...message, status: 'interrupted' as const } : message,
      )
      .sort(
        (left, right) =>
          (left.seq ?? Number.MAX_SAFE_INTEGER) - (right.seq ?? Number.MAX_SAFE_INTEGER),
      ),
  }
}

function messageHasHistoryContent(item: ChatItem): boolean {
  return !!(
    item.content.trim() ||
    (item.attachments?.length ?? 0) > 0 ||
    (item.role === 'assistant' && item.reasoningContent?.trim())
  )
}

function estimateConversationMessageTokens(item: ChatItem): number {
  let tokens = 8 + estimateTextTokens(item.content)
  if (item.reasoningContent) tokens += estimateTextTokens(item.reasoningContent)
  for (const attachment of item.attachments ?? [])
    tokens +=
      attachment.kind === 'image'
        ? AI_LIMITS.attachmentImageTokens
        : estimateTextTokens(attachment.data)
  return tokens
}

function coveredMessageIds(messages: ChatItem[]): Set<string> {
  const covered = new Set<string>()
  for (const message of messages) for (const id of message.summaryOf ?? []) covered.add(id)
  return covered
}

function activeHistoryMessages(messages: ChatItem[]): ChatItem[] {
  const covered = coveredMessageIds(messages)
  return messages.filter((message) => !covered.has(message.id) && messageHasHistoryContent(message))
}

export function estimateConversationTokens(messages: ChatItem[]): number {
  return activeHistoryMessages(messages).reduce(
    (total, message) => total + estimateConversationMessageTokens(message),
    0,
  )
}

interface CompactionResult {
  messages: ChatItem[]
  compacted: boolean
  error?: string
}

const SUMMARY_KEYWORD_RE =
  /(必须|务必|严禁|禁止|不要|不得|不能|需要|要求|决定|确认|约定|结论|约束|限制|注意|下一步|待办|截止|目标|优先|至少|最多|不超过|只允许|只能)/

interface SummarySentence {
  order: number
  role: 'user' | 'assistant'
  text: string
  score: number
}

/** 从较早消息中选关键句：优先约束/决定/待办和带数字日期的句子，并保持原对话顺序。 */
function collectCompactSummaryCandidates(compacted: ChatItem[]): SummarySentence[] {
  const candidates: SummarySentence[] = []
  const seen = new Set<string>()
  let order = 0
  for (const message of compacted) {
    const role: 'user' | 'assistant' = message.role === 'user' ? 'user' : 'assistant'
    const sentences: string[] = []
    for (const line of message.content.replace(/\r\n?/g, '\n').split('\n')) {
      const cleaned = line
        .replace(/^\s*(?:[-*+]\s+|#{1,6}\s+|\d+[.)]\s+)/, '')
        .replace(/\s+/g, ' ')
        .trim()
      if (!cleaned || cleaned.startsWith('较早对话的自动压缩摘要')) continue
      for (const part of cleaned.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? [cleaned]) {
        const text = part.trim()
        if (text.length >= 2) sentences.push(text)
      }
    }
    const ranked = sentences
      .map((text, index) => ({
        text,
        index,
        score:
          (SUMMARY_KEYWORD_RE.test(text) ? 8 : 0) +
          (/[0-9０-９]|第[一二三四五六七八九十]|明天|今天|本周|下周|截止|截至|之前|之后/.test(text)
            ? 2
            : 0) +
          (/[?？]$/.test(text) ? 2 : 0) +
          (index === 0 ? 2 : 0) +
          (index === sentences.length - 1 ? 1 : 0) +
          (role === 'user' ? 1 : 0) +
          (text.length <= 120 ? 1 : 0),
      }))
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .slice(0, 3)
      .sort((left, right) => left.index - right.index)
    for (const sentence of ranked) {
      const key = sentence.text.replace(/\s+/g, ' ')
      if (seen.has(key)) continue
      seen.add(key)
      candidates.push({ order: order++, role, text: sentence.text, score: sentence.score })
    }
    if (message.attachments?.length) {
      const names = message.attachments
        .slice(0, 3)
        .map((attachment) => attachment.name)
        .join('、')
      const text = `（附件 ${message.attachments.length} 个：${names}）`
      candidates.push({ order: order++, role, text, score: 2 })
    }
  }
  return candidates
}

/** 接近上下文预算时，把较早的非固定消息压成一条可展开摘要；原文保留在对话中。 */
export function compactConversationMessages(
  messages: ChatItem[],
  availableTokens: number,
): CompactionResult {
  const effective = activeHistoryMessages(messages)
  const total = estimateConversationTokens(messages)
  if (total <= availableTokens) return { messages, compacted: false }
  if (availableTokens < 128)
    return {
      messages,
      compacted: false,
      error: '上下文预算不足以容纳对话历史；请缩小本轮上下文或调高单次最大输出限额。',
    }
  const pinned = effective.filter((message) => message.pinned)
  const pinnedTokens = pinned.reduce(
    (sum, message) => sum + estimateConversationMessageTokens(message),
    0,
  )
  if (pinnedTokens >= availableTokens)
    return {
      messages,
      compacted: false,
      error: '已固定消息仍超出上下文预算：请取消部分固定消息或缩小本轮上下文后再试。',
    }
  const keep = new Set(pinned.map((message) => message.id))
  let usedTokens = pinnedTokens
  // 保留最近的非固定消息，留出预算给摘要。
  const recentBudget = Math.max(64, Math.floor((availableTokens - pinnedTokens) * 0.55))
  let recentTokens = 0
  for (let index = effective.length - 1; index >= 0; index--) {
    const message = effective[index]
    if (message.pinned || message.summaryOf?.length) continue
    const tokens = estimateConversationMessageTokens(message)
    if (recentTokens + tokens <= recentBudget) {
      keep.add(message.id)
      recentTokens += tokens
      usedTokens += tokens
    }
  }
  const compacted = effective.filter((message) => !keep.has(message.id))
  if (!compacted.length)
    return {
      messages,
      compacted: false,
      error: '对话历史超出上下文预算，但当前没有可自动压缩的较早消息。请缩小本轮上下文或新建对话。',
    }
  const covered = new Set<string>()
  for (const message of compacted) {
    covered.add(message.id)
    for (const id of message.summaryOf ?? []) covered.add(id)
  }
  const room = availableTokens - usedTokens - 8
  if (room < 16)
    return {
      messages,
      compacted: false,
      error: '自动压缩后上下文仍超出预算：请取消部分固定消息、缩小本轮上下文或新建对话。',
    }
  const candidates = collectCompactSummaryCandidates(compacted)
  if (!candidates.length)
    return {
      messages,
      compacted: false,
      error: '自动压缩后上下文仍超出预算：请取消部分固定消息、缩小本轮上下文或新建对话。',
    }
  const header = `较早对话的自动压缩摘要（本地关键句摘要，覆盖 ${covered.size} 条消息，原文仍保留在对话中）：\n`
  if (estimateTextTokens(header) > room)
    return {
      messages,
      compacted: false,
      error: '自动压缩后上下文仍超出预算：请取消部分固定消息、缩小本轮上下文或新建对话。',
    }
  let budgetLeft = room - estimateTextTokens(header)
  const chosen: (SummarySentence & { line: string })[] = []
  const usedLines = new Set<string>()
  for (const candidate of [...candidates].sort(
    (left, right) => right.score - left.score || left.order - right.order,
  )) {
    const who = candidate.role === 'user' ? '用户' : '助手'
    let line = `${who}：${truncateLabel(candidate.text, 200)}`
    if (usedLines.has(line)) continue
    let lineTokens = estimateTextTokens(line) + 1
    if (lineTokens > budgetLeft) {
      const clipped = truncateLabel(candidate.text, Math.max(12, Math.min(200, budgetLeft - 8)))
      line = `${who}：${clipped}`
      lineTokens = estimateTextTokens(line) + 1
    }
    if (lineTokens > budgetLeft) continue
    usedLines.add(line)
    chosen.push({ ...candidate, line })
    budgetLeft -= lineTokens
  }
  if (!chosen.length)
    return {
      messages,
      compacted: false,
      error: '自动压缩后上下文仍超出预算：请取消部分固定消息、缩小本轮上下文或新建对话。',
    }
  chosen.sort((left, right) => left.order - right.order)
  let summary = `${header}${chosen.map((candidate) => `- ${candidate.line}`).join('\n')}`
  const omitted = candidates.length - chosen.length
  if (omitted > 0) {
    const note = `\n…（已按关键句抽取；另有 ${omitted} 条候选句未列入，原文仍保留在对话中）`
    if (estimateTextTokens(summary + note) <= room) summary += note
  }
  if (estimateTextTokens(summary) > room) summary = summary.slice(0, Math.max(16, room - 1))
  const summaryItem: ChatItem = {
    id: `summary-${crypto.randomUUID()}`,
    role: 'assistant',
    content: summary,
    status: 'complete',
    createdAt: Date.now(),
    summaryOf: [...covered],
  }
  const next = [summaryItem, ...messages.filter((message) => !message.summaryOf?.length)]
  if (estimateConversationTokens(next) > availableTokens)
    return {
      messages,
      compacted: false,
      error: '自动压缩后上下文仍超出预算：请取消部分固定消息、缩小本轮上下文或新建对话。',
    }
  return { messages: next, compacted: true }
}

function usageText(usage: AiUsageView): string {
  if (!usage.known) return '用量未知（供应商未返回 usage）'
  return `输入 ${usage.inputTokens ?? '未知'} · 输出 ${usage.outputTokens ?? '未知'} tokens`
}

function formatElapsed(ms: number, precise = false): string {
  const seconds = Math.max(0, ms) / 1000
  if (seconds < 60) return `${precise ? seconds.toFixed(1) : Math.floor(seconds)} 秒`
  const minutes = Math.floor(seconds / 60)
  return precise
    ? `${minutes} 分 ${(seconds % 60).toFixed(1)} 秒`
    : `${minutes} 分 ${Math.floor(seconds % 60)} 秒`
}

/** 思考过程面板：思考时自动展开并跟随滚动到底部；输出完成后自动折叠，用户可再次点开。 */
function AiReasoning({ text, streaming }: { text: string; streaming: boolean }) {
  const [open, setOpen] = useState(streaming)
  const wasStreaming = useRef(streaming)
  const textRef = useRef<HTMLDivElement | null>(null)
  const followLatest = useRef(true)
  useEffect(() => {
    if (streaming) setOpen(true)
    else if (wasStreaming.current) setOpen(false)
    wasStreaming.current = streaming
  }, [streaming])
  useEffect(() => {
    if (!streaming || !open) return
    const element = textRef.current
    if (element && followLatest.current) element.scrollTop = element.scrollHeight
  }, [text, streaming, open])
  return (
    <details
      className="ai-reasoning"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{streaming ? '思考中…' : '思考过程'}</summary>
      <div
        className="ai-reasoning-text"
        ref={textRef}
        onScroll={(event) => {
          const element = event.currentTarget
          followLatest.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < 24
        }}
      >
        {text}
      </div>
    </details>
  )
}

/**
 * AI 助手面板：流式问答与受控写入提案。对话只保存在当前页面的 React 内存中，刷新即丢失；
 * 写入需经五类三档授权，提案应用与冲突/历史快照由服务端强制校验。
 */
export function AiPanel({
  open,
  onClose,
  map,
  selectionIds,
  onSelectionChange,
  serverSeq,
  csrf,
  authenticated,
  settingsVersion,
  selectionVersion,
  conversationsVersion,
  flush,
  onOpenSettings,
  onContextAnchorsChange,
}: Props) {
  const [settings, setSettings] = useState<AiSettingsView | null>(null)
  const [settingsError, setSettingsError] = useState('')
  const [providerId, setProviderId] = useState('')
  const [model, setModel] = useState('')
  const [thinkingEffort, setThinkingEffort] = useState('')
  const [thinkingNotice, setThinkingNotice] = useState('')
  const [modelNotice, setModelNotice] = useState('')
  const [preview, setPreview] = useState<AiContextPreview | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [allowTruncated, setAllowTruncated] = useState(false)
  const [wholeConfirm, setWholeConfirm] = useState(false)
  const [branchQuery, setBranchQuery] = useState('')
  const [branchPickerOpen, setBranchPickerOpen] = useState(false)
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [clockNow, setClockNow] = useState(() => Date.now())
  const [scrollAtBottom, setScrollAtBottom] = useState(true)
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null)
  const [stage, setStage] = useState('')
  const [error, setError] = useState('')
  const [flushBlock, setFlushBlock] = useState('')
  const [forceServerVersion, setForceServerVersion] = useState(false)
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const [panelWidth, setPanelWidth] = useState(() => loadPanelWidth())
  const [resizing, setResizing] = useState(false)
  const [attachments, setAttachments] = useState<AiAttachment[]>([])
  const [attachmentBusy, setAttachmentBusy] = useState(false)
  const [attachmentError, setAttachmentError] = useState('')
  const [contextCollapsed, setContextCollapsed] = useState(false)
  const [contextManualOpen, setContextManualOpen] = useState(false)
  const [conversations, setConversations] = useState<AiConversation[]>([])
  const [activeConversationId, setActiveConversationId] = useState('')
  const [conversationsReady, setConversationsReady] = useState(false)
  const [syncPulse, setSyncPulse] = useState(0)
  const [conversationConflict, setConversationConflict] = useState<{
    conversationId: string
    server: AiConversationView
  } | null>(null)
  const [conflictBusy, setConflictBusy] = useState(false)
  const [conversationFilter, setConversationFilter] = useState<'active' | 'archived'>('active')
  const [conversationSearch, setConversationSearch] = useState('')
  const [conversationListOpen, setConversationListOpen] = useState(false)
  const [conversationMenuId, setConversationMenuId] = useState<string | null>(null)
  const conversationMenuRef = useRef<HTMLDivElement | null>(null)
  const conversationMenuTriggerRef = useRef<HTMLButtonElement | null>(null)
  const conversationListRef = useRef<HTMLDivElement | null>(null)
  const [conversationListScrollTop, setConversationListScrollTop] = useState(0)
  const [conversationListViewportHeight, setConversationListViewportHeight] = useState(0)
  const [renameConversationId, setRenameConversationId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)
  const [conversationNotice, setConversationNotice] = useState('')
  const abortRef = useRef<AbortController | null>(null)
  const wasOpen = useRef(false)
  const handledSelectionVersion = useRef(0)
  const previewTicket = useRef(0)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottom = useRef(true)
  const modelPickerRef = useRef<HTMLDivElement | null>(null)
  const conversationBarRef = useRef<HTMLDivElement | null>(null)
  const resizingRef = useRef<{ startX: number; startWidth: number } | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const copyTimer = useRef<number | null>(null)
  const conversationsRef = useRef<AiConversation[]>([])
  const lastSyncedSignatures = useRef(new Map<string, string>())
  const lastSyncedConversationsRef = useRef(new Map<string, AiConversation>())
  const aiSyncRev = useRef(0)
  const aiSyncInFlight = useRef(false)
  const conversationConflictRef = useRef(false)

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    },
    [],
  )

  // 只在有流式回答时走动；结束后在消息上固化的 durationMs 不再变化。
  useEffect(() => {
    if (!streaming) return
    setClockNow(Date.now())
    const timer = window.setInterval(() => setClockNow(Date.now()), 250)
    return () => window.clearInterval(timer)
  }, [streaming])

  const activeConversation =
    conversations.find((conversation) => conversation.id === activeConversationId) ?? null
  const messages = activeConversation?.messages ?? []
  const draft = activeConversation?.draft ?? null
  const mode = activeConversation?.mode ?? 'map'
  const historyTokenEstimate = useMemo(() => estimateConversationTokens(messages), [messages])
  const conversationChoices = useMemo(
    () =>
      conversations
        .filter(
          (conversation) =>
            conversation.deletedAt === null &&
            conversation.mapId === (map?.id ?? null) &&
            (conversationFilter === 'archived'
              ? conversation.archivedAt !== null
              : conversation.archivedAt === null),
        )
        .sort((left, right) => right.updatedAt - left.updatedAt),
    [conversations, map?.id, conversationFilter],
  )

  const conversationGroups = useMemo(() => {
    const query = conversationSearch.trim().toLowerCase()
    const groups = new Map<string, AiConversation[]>()
    for (const conversation of conversationChoices) {
      if (query && !conversation.title.toLowerCase().includes(query)) continue
      const label = conversationDateGroup(conversation.updatedAt)
      const group = groups.get(label) ?? []
      group.push(conversation)
      groups.set(label, group)
    }
    return [...groups].map(([label, conversations]) => ({ label, conversations }))
  }, [conversationChoices, conversationSearch])
  const searchedConversationCount = conversationGroups.reduce(
    (total, group) => total + group.conversations.length,
    0,
  )
  const conversationVirtualized = searchedConversationCount > CONVERSATION_VIRTUALIZE_AFTER
  const conversationVirtualData = useMemo(() => {
    const entries: ConversationListEntry[] = []
    let top = 0
    let position = 0
    for (const [groupIndex, group] of conversationGroups.entries()) {
      if (groupIndex > 0) top += CONVERSATION_VIRTUAL_GROUP_GAP
      entries.push({
        kind: 'header',
        key: `header-${group.label}`,
        label: group.label,
        top,
        height: CONVERSATION_VIRTUAL_HEADER_HEIGHT,
      })
      top += CONVERSATION_VIRTUAL_HEADER_HEIGHT
      for (const [conversationIndex, conversation] of group.conversations.entries()) {
        if (conversationIndex > 0) top += CONVERSATION_VIRTUAL_ROW_GAP
        entries.push({
          kind: 'conversation',
          key: conversation.id,
          conversation,
          top,
          height: CONVERSATION_VIRTUAL_ROW_HEIGHT,
          position: ++position,
        })
        top += CONVERSATION_VIRTUAL_ROW_HEIGHT
      }
    }
    return { entries, totalHeight: top, position }
  }, [conversationGroups])
  const conversationVirtualWindow = useMemo(() => {
    if (!conversationVirtualized) return []
    const start = conversationListScrollTop - CONVERSATION_VIRTUAL_OVERSCAN
    const end =
      conversationListScrollTop +
      Math.max(conversationListViewportHeight, 1) +
      CONVERSATION_VIRTUAL_OVERSCAN
    return conversationVirtualData.entries.filter(
      (entry) => entry.top + entry.height >= start && entry.top <= end,
    )
  }, [
    conversationVirtualized,
    conversationListScrollTop,
    conversationListViewportHeight,
    conversationVirtualData,
  ])

  useEffect(() => {
    if (!conversationListOpen) return
    const list = conversationListRef.current
    if (!list) return
    const measure = () => setConversationListViewportHeight(list.clientHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    return () => observer.disconnect()
  }, [conversationListOpen])

  useEffect(() => {
    if (!conversationListOpen) return
    setConversationListScrollTop(0)
    if (conversationListRef.current) conversationListRef.current.scrollTop = 0
  }, [conversationListOpen, conversationSearch, conversationFilter])

  const pullConversations = async (forceFull = false) => {
    if (!authenticated) return
    try {
      if (!forceFull && aiSyncRev.current > 0) {
        const sync = await syncAiConversationDeltas(aiSyncRev.current)
        if (conversationConflictRef.current) return
        aiSyncRev.current = sync.rev
        for (const item of sync.conversations) {
          const merged = applyConversationSyncDelta(
            conversationsRef.current.find((conversation) => conversation.id === item.id),
            item,
          )
          lastSyncedSignatures.current.set(item.id, conversationSignature(merged))
          lastSyncedConversationsRef.current.set(item.id, merged)
        }
        if (sync.conversations.length)
          setConversations((current) => {
            const next = new Map(current.map((conversation) => [conversation.id, conversation]))
            for (const item of sync.conversations)
              next.set(item.id, applyConversationSyncDelta(next.get(item.id), item))
            return [...next.values()]
          })
        await appStore.getAiDatabase()?.setAiMeta('lastSyncRev', sync.rev)
        return
      }
      const sync = await syncAiConversations(forceFull ? 0 : aiSyncRev.current)
      if (conversationConflictRef.current) return
      aiSyncRev.current = sync.rev
      for (const conversation of sync.conversations) {
        const normalized = normalizeLoadedConversation(conversation)
        lastSyncedSignatures.current.set(conversation.id, conversationSignature(normalized))
        lastSyncedConversationsRef.current.set(conversation.id, normalized)
      }
      if (sync.conversations.length)
        setConversations((current) => {
          const next = new Map(current.map((conversation) => [conversation.id, conversation]))
          for (const conversation of sync.conversations)
            next.set(conversation.id, normalizeLoadedConversation(conversation))
          return [...next.values()]
        })
      await appStore.getAiDatabase()?.setAiMeta('lastSyncRev', sync.rev)
    } catch {
      // 离线时保留本地内容，下一次打开或变更后再尝试。
    }
  }

  // M3：首次装载 IndexedDB 对话；已登录时按 since 拉取服务器增量（含删除墓碑）。
  useEffect(() => {
    let cancelled = false
    setConversationsReady(false)
    void (async () => {
      const db = appStore.getAiDatabase()
      let local: AiConversation[] = []
      let rev = 0
      if (db) {
        try {
          const rows = await db.listAiConversations<AiConversation>()
          local = rows
            .filter((conversation) => conversation && typeof conversation.id === 'string')
            .map(normalizeLoadedConversation)
          const raw = await db.getAiMeta('lastSyncRev')
          rev = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 0
        } catch {
          // WebKit/Safari 的 IndexedDB 可能不可用：不阻断内存对话。
        }
      }
      if (cancelled) return
      aiSyncRev.current = rev
      let serverConversationIds: Set<string> | null = null
      if (authenticated) {
        try {
          const sync = await syncAiConversations(0)
          if (cancelled) return
          const next = new Map(local.map((conversation) => [conversation.id, conversation]))
          for (const conversation of sync.conversations)
            next.set(conversation.id, normalizeLoadedConversation(conversation))
          local = [...next.values()]
          aiSyncRev.current = sync.rev
          serverConversationIds = new Set(sync.conversations.map((conversation) => conversation.id))
          await db?.setAiMeta('lastSyncRev', sync.rev)
        } catch {
          // 取不到服务器时照样以本地对话启动。
        }
      }
      if (cancelled) return
      const syncedLocal = local.filter(
        (conversation) =>
          serverConversationIds === null || serverConversationIds.has(conversation.id),
      )
      lastSyncedSignatures.current = new Map(
        syncedLocal.map((conversation) => [conversation.id, conversationSignature(conversation)]),
      )
      lastSyncedConversationsRef.current = new Map(
        syncedLocal.map((conversation) => [conversation.id, conversation]),
      )
      conversationsRef.current = local
      setConversations(local)
      setConversationsReady(true)
    })()
    return () => {
      cancelled = true
    }
  }, [authenticated, conversationsVersion])

  useEffect(() => {
    conversationsRef.current = conversations
  }, [conversations])

  // M3：本地 IndexedDB 保存（短防抖，刷新前尽量落盘）。
  useEffect(() => {
    if (!conversationsReady) return
    const timer = window.setTimeout(() => {
      void appStore
        .getAiDatabase()
        ?.replaceAiConversations(conversations)
        .catch(() => undefined)
    }, 80)
    return () => window.clearTimeout(timer)
  }, [conversations, conversationsReady])

  // M3：在线且不在流式输出时把变更快照推到服务器。
  useEffect(() => {
    if (!conversationsReady || !authenticated || streaming || conversationConflict) return
    const timer = window.setTimeout(() => {
      if (aiSyncInFlight.current) return
      const snapshot = conversations
      const dirty = snapshot.filter(
        (conversation) =>
          conversationSignature(conversation) !== lastSyncedSignatures.current.get(conversation.id),
      )
      if (!dirty.length) return
      aiSyncInFlight.current = true
      void (async () => {
        let conflictHalted = false
        try {
          for (const conversation of dirty) {
            try {
              const delta = buildConversationDelta(
                lastSyncedConversationsRef.current.get(conversation.id),
                conversation,
              )
              let savedConversation: AiConversation
              if (delta) {
                const result = await saveAiConversationDelta(csrf, conversation.id, delta)
                const changedMessages = new Map(
                  result.messages.map((message) => [message.id, message]),
                )
                savedConversation = {
                  ...conversation,
                  ...result.conversation,
                  messages: conversation.messages.map(
                    (message) => changedMessages.get(message.id) ?? message,
                  ),
                }
              } else {
                savedConversation = (await saveAiConversation(csrf, conversation, conversation.rev))
                  .conversation
              }
              const sentSignature = conversationSignature(conversation)
              lastSyncedSignatures.current.set(
                conversation.id,
                conversationSignature(savedConversation),
              )
              lastSyncedConversationsRef.current.set(conversation.id, savedConversation)
              // 保存往返期间本地可能又有新消息（例如刚流式到的提案）；只有本地没变才用响应覆盖。
              setConversations((current) =>
                current.map((item) =>
                  item.id === conversation.id && conversationSignature(item) === sentSignature
                    ? savedConversation
                    : item,
                ),
              )
              if (savedConversation.rev > aiSyncRev.current) {
                aiSyncRev.current = savedConversation.rev
                await appStore.getAiDatabase()?.setAiMeta('lastSyncRev', aiSyncRev.current)
              }
            } catch (error) {
              if (
                error instanceof AiClientError &&
                (error.code === 'AI_CONVERSATION_CONFLICT' ||
                  error.code === 'AI_CONVERSATION_DELETED') &&
                error.conversation
              ) {
                // 不静默用服务器版本覆盖本地；停下同步，等用户明确选择。
                conversationConflictRef.current = true
                setConversationConflict({
                  conversationId: conversation.id,
                  server: error.conversation,
                })
                conflictHalted = true
              } else if (
                error instanceof AiClientError &&
                (error.code === 'AI_CONVERSATION_CONFLICT' ||
                  error.code === 'AI_CONVERSATION_DELETED')
              ) {
                await pullConversations(true)
                setError(error.message)
              }
              break
            }
          }
        } finally {
          aiSyncInFlight.current = false
          if (
            !conflictHalted &&
            conversationsRef.current.some(
              (conversation) =>
                conversationSignature(conversation) !==
                lastSyncedSignatures.current.get(conversation.id),
            )
          )
            setSyncPulse((value) => value + 1)
        }
      })()
    }, 300)
    return () => window.clearTimeout(timer)
  }, [
    conversations,
    conversationsReady,
    authenticated,
    streaming,
    csrf,
    syncPulse,
    conversationConflict,
  ])

  // 面板打开时及每 15 秒增量拉取；当前在流式输出时跳过，避免覆盖本地正在增长的消息。
  useEffect(() => {
    if (!open || !authenticated || !conversationsReady || streaming || conversationConflict) return
    void pullConversations()
    const timer = window.setInterval(() => void pullConversations(), 15000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, authenticated, conversationsReady, streaming, conversationConflict])

  const mapConversationCounts = useMemo(() => {
    let active = 0
    let archived = 0
    for (const conversation of conversations) {
      if (conversation.deletedAt !== null || conversation.mapId !== (map?.id ?? null)) continue
      if (conversation.archivedAt === null) active++
      else archived++
    }
    return { active, archived }
  }, [conversations, map?.id])

  const contextAnchorNodeIds = useMemo(() => {
    if (!map || !draft || mode !== 'map' || draft.mapId !== map.id) return []
    if (draft.includeWholeMap) return map.nodes[map.rootId] ? [map.rootId] : []
    const ids = [...new Set([...draft.primaryNodeIds, ...draft.extraNodeIds])]
    return ids.filter((id) => !!map.nodes[id])
  }, [draft, map, mode])
  const contextAnchorKey = contextAnchorNodeIds.join('\u0000')

  useEffect(() => {
    if (!open || !map || !draft || mode !== 'map' || contextAnchorNodeIds.length === 0) {
      onContextAnchorsChange?.(null)
      return
    }
    onContextAnchorsChange?.({ mapId: map.id, nodeIds: contextAnchorNodeIds })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, map?.id, mode, contextAnchorKey])

  const patchActiveConversation = (updater: (conversation: AiConversation) => AiConversation) => {
    if (!activeConversationId) return
    setConversations((current) =>
      current.map((conversation) =>
        conversation.id === activeConversationId ? updater(conversation) : conversation,
      ),
    )
  }
  const setMessages = (value: ChatItem[] | ((current: ChatItem[]) => ChatItem[])) => {
    patchActiveConversation((conversation) => ({
      ...conversation,
      messages: typeof value === 'function' ? value(conversation.messages) : value,
    }))
  }
  const setDraft = (
    value:
      | AiContextSelection
      | null
      | ((current: AiContextSelection | null) => AiContextSelection | null),
  ) => {
    patchActiveConversation((conversation) => ({
      ...conversation,
      draft: typeof value === 'function' ? value(conversation.draft) : value,
    }))
  }
  const setMode = (value: 'map' | 'independent') => {
    patchActiveConversation((conversation) => ({ ...conversation, mode: value }))
  }

  const providers = settings?.providers ?? []
  const provider: AiProviderView | undefined = providers.find((item) => item.id === providerId)
  const thinkingValues = useMemo(
    () => (provider ? aiThinkingValues(provider.baseUrl, model) : []),
    [provider, model],
  )
  const thinkingKey = thinkingValues.join(',')

  const loadSettings = async () => {
    if (!authenticated) return
    try {
      const next = await getAiSettings()
      setSettings(next)
      setSettingsError('')
    } catch (caught) {
      setSettingsError(messageOf(caught))
    }
  }

  useEffect(() => {
    if (!authenticated) return
    void loadSettings()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authenticated, settingsVersion])

  // 初次打开面板：默认关联当前脑图与当前选区（选中节点及其子树）。
  useEffect(() => {
    if (open && !wasOpen.current) {
      setError('')
      setFlushBlock('')
      setWholeConfirm(false)
      setBranchQuery('')
      stickToBottom.current = true
      setConversationListOpen(false)
    }
    wasOpen.current = open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // 顶栏「对话」再次点击：以当前选区（节点及其全部子节点）重新锚定上下文范围。
  useEffect(() => {
    if (!open || selectionVersion === 0) return
    if (!activeConversation || activeConversation.mapId !== (map?.id ?? null)) return
    handledSelectionVersion.current = selectionVersion
    if (!map) {
      setMode('independent')
      setDraft(null)
      return
    }
    setMode('map')
    setDraft(defaultSelectionForMap(map, selectionIds))
    setWholeConfirm(false)
    setBranchQuery('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionVersion])

  // 弹层：点击外部或按 Escape 关闭。
  useEffect(() => {
    if (!modelMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (modelPickerRef.current && !modelPickerRef.current.contains(event.target as Node))
        setModelMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setModelMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [modelMenuOpen])

  useEffect(() => {
    if (!open) setModelMenuOpen(false)
  }, [open])

  useEffect(() => {
    if (!conversationListOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (deleteConfirmId) {
        setDeleteConfirmId(null)
        return
      }
      if (renameConversationId) {
        setRenameConversationId(null)
        return
      }
      if (conversationMenuId) {
        setConversationMenuId(null)
        queueMicrotask(() => conversationMenuTriggerRef.current?.focus())
        return
      }
      setConversationListOpen(false)
      setConversationSearch('')
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [conversationListOpen, conversationMenuId, deleteConfirmId, renameConversationId])

  useEffect(() => {
    if (!conversationMenuId) return
    conversationMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
  }, [conversationMenuId])

  useEffect(() => {
    if (!conversationNotice) return
    const timer = window.setTimeout(() => setConversationNotice(''), 4000)
    return () => window.clearTimeout(timer)
  }, [conversationNotice])

  // 面板宽度：记住用户拖动后的宽度；窗口变化时夹在可用范围内。
  useEffect(() => {
    try {
      localStorage.setItem(AI_PANEL_WIDTH_KEY, String(Math.round(panelWidth)))
    } catch {
      // 本地偏好不可写时忽略。
    }
  }, [panelWidth])

  useEffect(() => {
    const handleResize = () => setPanelWidth((value) => clampPanelWidth(value))
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  // 拖动面板左边缘调整宽度。
  useEffect(() => {
    if (!resizing) return
    const previousUserSelect = document.body.style.userSelect
    const previousCursor = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    const onMove = (event: PointerEvent) => {
      const start = resizingRef.current
      if (!start) return
      setPanelWidth(clampPanelWidth(start.startWidth + (start.startX - event.clientX)))
    }
    const finish = () => {
      resizingRef.current = null
      setResizing(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    return () => {
      document.body.style.userSelect = previousUserSelect
      document.body.style.cursor = previousCursor
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
  }, [resizing])

  // 新消息/流式增量时让可滚动中部跟随到底部；用户主动上翻后不抢回滚动位置。
  useEffect(() => {
    if (!open || !stickToBottom.current) return
    const element = scrollRef.current
    if (element) {
      element.scrollTop = element.scrollHeight
      setScrollAtBottom(true)
    }
  }, [open, messages, stage])

  // 每条对话归属于其脑图：切换脑图时切到该脑图最近的对话，否则新建一条。
  useEffect(() => {
    if (!conversationsReady || !open || streaming) return
    const targetMapId = map?.id ?? null
    const current = conversations.find((conversation) => conversation.id === activeConversationId)
    if (current && current.deletedAt === null && current.mapId === targetMapId) return
    const candidates = conversations.filter(
      (conversation) => conversation.deletedAt === null && conversation.mapId === targetMapId,
    )
    if (candidates.length > 0) {
      const latest = candidates.reduce((left, right) =>
        left.updatedAt >= right.updatedAt ? left : right,
      )
      const shouldAnchor = selectionVersion > handledSelectionVersion.current
      setActiveConversationId(latest.id)
      if (shouldAnchor) {
        handledSelectionVersion.current = selectionVersion
        setConversations((current) =>
          current.map((conversation) =>
            conversation.id === latest.id
              ? {
                  ...conversation,
                  draft: map ? defaultSelectionForMap(map, selectionIds) : null,
                  mode: map ? 'map' : 'independent',
                }
              : conversation,
          ),
        )
      }
      setError('')
      setAttachments([])
      setAttachmentError('')
      setInput('')
      setFlushBlock('')
      setForceServerVersion(false)
      setWholeConfirm(false)
      setBranchQuery('')
      setConversationListOpen(false)
      setContextManualOpen(false)
      setContextCollapsed(false)
      setAllowTruncated(false)
      stickToBottom.current = true
      return
    }
    const now = Date.now()
    const conversation: AiConversation = {
      id: newId('conv'),
      title: '新对话',
      mapId: targetMapId,
      mode: map ? 'map' : 'independent',
      draft: map ? defaultSelectionForMap(map, selectionIds) : null,
      messages: [],
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      rev: 0,
    }
    setConversations((current) => [...current, conversation])
    setActiveConversationId(conversation.id)
    handledSelectionVersion.current = selectionVersion
    setError('')
    setAttachments([])
    setAttachmentError('')
    setInput('')
    setFlushBlock('')
    setForceServerVersion(false)
    setWholeConfirm(false)
    setBranchQuery('')
    setConversationListOpen(false)
    setContextManualOpen(false)
    setContextCollapsed(false)
    setAllowTruncated(false)
    stickToBottom.current = true
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, map?.id, conversations, activeConversationId, streaming])

  // 设置刷新后确保当前选择仍然有效；否则落到默认连接/模型。
  useEffect(() => {
    if (!settings) return
    const current = settings.providers.find((item) => item.id === providerId)
    if (current) return
    const next =
      settings.providers.find((item) => item.id === settings.defaultProviderId) ??
      settings.providers[0]
    if (!next) {
      setProviderId('')
      setModelNotice('')
      return
    }
    setProviderId(next.id)
    setModel(
      next.defaultModel ||
        (settings.defaultProviderId === next.id ? (settings.defaultModel ?? '') : '') ||
        next.models[0] ||
        '',
    )
    setThinkingEffort('')
    setModelNotice('')
  }, [settings, providerId])

  // 切换模型后，原思考深度不再受支持时回落到「跟随模型」并提示。
  useEffect(() => {
    if (!thinkingEffort) return
    if (!thinkingValues.includes(thinkingEffort)) {
      setThinkingEffort('')
      setThinkingNotice(
        '当前模型没有确认支持原思考深度，已改回「跟随模型」，不会向该模型发送该参数。',
      )
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thinkingKey, thinkingEffort])

  useEffect(() => {
    setAllowTruncated(false)
  }, [draft])

  // 上下文预览：始终由服务端按已同步 state 构建，客户端只传选择描述与 expectedSeq。
  useEffect(() => {
    if (mode !== 'map' || !authenticated || !draft || !map || draft.mapId !== map.id) {
      setPreview(null)
      setPreviewError('')
      setPreviewLoading(false)
      return
    }
    const ticket = ++previewTicket.current
    setPreviewLoading(true)
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const result = await previewAiContext(csrf, {
            selection: draft,
            expectedSeq: serverSeq,
            providerId: providerId || null,
            model: model || null,
          })
          if (previewTicket.current !== ticket) return
          setPreview(result.preview)
          setPreviewError('')
        } catch (caught) {
          if (previewTicket.current !== ticket) return
          setPreviewError(messageOf(caught))
          setPreview(null)
        } finally {
          if (previewTicket.current === ticket) setPreviewLoading(false)
        }
      })()
    }, 200)
    return () => clearTimeout(timer)
  }, [mode, draft, map, serverSeq, providerId, model, authenticated, csrf])

  const includedIds = useMemo(
    () => (map && draft ? selectionNodeIds(map, draft) : new Set<string>()),
    [map, draft],
  )
  const branchCandidates = useMemo(
    () => (map && draft ? findBranchCandidates(map, branchQuery, includedIds) : []),
    [map, draft, branchQuery, includedIds],
  )

  const selectedPrimaryLabels = useMemo(
    () =>
      (draft?.primaryNodeIds ?? [])
        .map((id) => map?.nodes[id]?.text ?? '')
        .filter(Boolean)
        .map((text) => truncateLabel(text, 24)),
    [draft, map],
  )

  const parentSelectionIds = useMemo(() => {
    if (!map || !draft || draft.includeWholeMap) return []
    const parentIds = new Set<string>()
    for (const id of draft.primaryNodeIds) {
      const parentId = map.nodes[id]?.parentId
      if (parentId && map.nodes[parentId]) parentIds.add(parentId)
    }
    return [...parentIds]
  }, [draft, map])

  const patchMessage = (id: string, patch: Partial<ChatItem>) => {
    setMessages((current) => current.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  }

  const replaceMessageProposal = (messageId: string, next: AiProposalView) => {
    setMessages((current) =>
      current.map((item) =>
        item.id === messageId
          ? {
              ...item,
              proposals: (item.proposals ?? []).map((proposal) =>
                proposal.id === next.id ? next : proposal,
              ),
            }
          : item,
      ),
    )
  }

  const resetConversationUi = () => {
    setError('')
    setFlushBlock('')
    setForceServerVersion(false)
    setThinkingNotice('')
    setAttachments([])
    setAttachmentError('')
    setInput('')
    setAllowTruncated(false)
    setWholeConfirm(false)
    setBranchQuery('')
    setConversationListOpen(false)
    setContextManualOpen(false)
    setContextCollapsed(false)
    stickToBottom.current = true
  }

  const startNewConversation = () => {
    if (streaming) return
    resetConversationUi()
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    if (activeConversation && activeConversation.messages.length === 0) {
      if (map) setDraft(defaultSelectionForMap(map, selectionIds))
      return
    }
    const now = Date.now()
    const conversation: AiConversation = {
      id: newId('conv'),
      title: '新对话',
      mapId: map?.id ?? null,
      mode: map ? mode : 'independent',
      draft: map ? defaultSelectionForMap(map, selectionIds) : null,
      messages: [],
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      rev: 0,
    }
    setConversations((current) => [...current, conversation])
    setActiveConversationId(conversation.id)
  }

  const switchConversation = (id: string) => {
    if (streaming || id === activeConversationId) {
      setConversationListOpen(false)
      return
    }
    setActiveConversationId(id)
    setConversationListOpen(false)
    setConversationMenuId(null)
    setRenameConversationId(null)
    setDeleteConfirmId(null)
    setError('')
    setFlushBlock('')
    setForceServerVersion(false)
    setThinkingNotice('')
    setAttachments([])
    setAttachmentError('')
    setInput('')
    setAllowTruncated(false)
    setWholeConfirm(false)
    setBranchQuery('')
    setContextManualOpen(false)
    setContextCollapsed(false)
    stickToBottom.current = true
  }

  const openConversationRename = (conversation: AiConversation) => {
    if (streaming) return
    setConversationMenuId(null)
    setDeleteConfirmId(null)
    setError('')
    setRenameValue(conversation.title)
    setRenameConversationId(conversation.id)
  }

  const saveConversationRename = () => {
    const id = renameConversationId
    if (!id) return
    const title = renameValue.trim()
    if (!title) {
      setError('对话名称不能为空。')
      return
    }
    if (title.length > 200) {
      setError('对话名称最多 200 个字符。')
      return
    }
    setConversations((current) =>
      current.map((conversation) =>
        conversation.id === id ? { ...conversation, title, updatedAt: Date.now() } : conversation,
      ),
    )
    setRenameConversationId(null)
    setConversationNotice('已重命名对话。')
    setError('')
  }

  const toggleArchiveConversation = (id: string) => {
    if (streaming) return
    const conversation = conversationsRef.current.find((item) => item.id === id)
    if (!conversation) return
    const archived = conversation.archivedAt === null
    setConversations((current) =>
      current.map((item) =>
        item.id === id
          ? { ...item, archivedAt: archived ? Date.now() : null, updatedAt: Date.now() }
          : item,
      ),
    )
    setConversationMenuId(null)
    setConversationNotice(
      archived
        ? `已归档「${conversation.title}」，可在「已归档」中查看或恢复。`
        : `已恢复「${conversation.title}」。`,
    )
    if (!archived) setConversationFilter('active')
    setError('')
  }

  const toggleActiveArchive = () => {
    if (!activeConversation) return
    toggleArchiveConversation(activeConversation.id)
  }

  const deleteConversationById = async (id: string) => {
    if (streaming) return
    const target = conversationsRef.current.find((conversation) => conversation.id === id)
    if (!target) return
    try {
      let result: Awaited<ReturnType<typeof deleteAiConversation>> | null = null
      for (let attempt = 0; attempt < 2; attempt++) {
        const current =
          (attempt === 0
            ? target
            : conversationsRef.current.find((conversation) => conversation.id === id)) ?? target
        try {
          result = await deleteAiConversation(csrf, id, current.rev)
          break
        } catch (caught) {
          if (
            caught instanceof AiClientError &&
            caught.code === 'AI_CONVERSATION_CONFLICT' &&
            attempt === 0
          ) {
            // 冲突响应带有服务器最新快照；直接用其 rev 重试，避免等待 pull/state 往返。
            if (caught.conversation?.deletedAt !== null && caught.conversation) {
              result = { conversation: caught.conversation }
              break
            }
            if (caught.conversation) {
              result = await deleteAiConversation(csrf, id, caught.conversation.rev)
              break
            }
            await pullConversations(true)
            await new Promise<void>((resolve) => window.setTimeout(resolve, 60))
            continue
          }
          throw caught
        }
      }
      if (!result) return
      lastSyncedSignatures.current.set(id, conversationSignature(result.conversation))
      lastSyncedConversationsRef.current.set(id, result.conversation)
      setConversations((current) =>
        current.map((conversation) =>
          conversation.id === id ? result!.conversation : conversation,
        ),
      )
      if (result.conversation.rev > aiSyncRev.current) {
        aiSyncRev.current = result.conversation.rev
        await appStore.getAiDatabase()?.setAiMeta('lastSyncRev', aiSyncRev.current)
      }
      setConversationListOpen(false)
      setConversationMenuId(null)
      setRenameConversationId(null)
      setDeleteConfirmId(null)
      setConversationNotice('已删除对话。')
      setError('')
    } catch (caught) {
      if (caught instanceof AiClientError && caught.code === 'AI_CONVERSATION_CONFLICT') {
        await pullConversations(true)
        setError('对话已在其他设备更新或删除，已重新同步后再试。')
      } else setError(messageOf(caught))
    }
  }

  const adoptServerConflict = async () => {
    if (!conversationConflict || conflictBusy) return
    setConflictBusy(true)
    const server = conversationConflict.server
    lastSyncedSignatures.current.set(server.id, conversationSignature(server))
    lastSyncedConversationsRef.current.set(server.id, server)
    setConversations((current) =>
      current.map((conversation) => (conversation.id === server.id ? server : conversation)),
    )
    if (server.rev > aiSyncRev.current) {
      aiSyncRev.current = server.rev
      await appStore.getAiDatabase()?.setAiMeta('lastSyncRev', aiSyncRev.current)
    }
    conversationConflictRef.current = false
    setConversationConflict(null)
    setConflictBusy(false)
    setConversationNotice(
      server.deletedAt !== null ? '已按服务器同步删除状态。' : '已载入服务器版本。',
    )
    setError('')
  }

  const overwriteServerConflict = async () => {
    if (!conversationConflict || conflictBusy) return
    const id = conversationConflict.conversationId
    const local = conversationsRef.current.find((conversation) => conversation.id === id)
    if (!local || local.deletedAt !== null) return
    setConflictBusy(true)
    try {
      const result = await saveAiConversation(csrf, local, conversationConflict.server.rev)
      const sentSignature = conversationSignature(local)
      lastSyncedSignatures.current.set(id, conversationSignature(result.conversation))
      lastSyncedConversationsRef.current.set(id, result.conversation)
      setConversations((current) =>
        current.map((conversation) =>
          conversation.id === id && conversationSignature(conversation) === sentSignature
            ? result.conversation
            : conversation,
        ),
      )
      if (result.conversation.rev > aiSyncRev.current) {
        aiSyncRev.current = result.conversation.rev
        await appStore.getAiDatabase()?.setAiMeta('lastSyncRev', aiSyncRev.current)
      }
      conversationConflictRef.current = false
      setConversationConflict(null)
      setConversationNotice('已用本机版本覆盖服务器上的更新。')
      setError('')
    } catch (caught) {
      if (
        caught instanceof AiClientError &&
        (caught.code === 'AI_CONVERSATION_CONFLICT' || caught.code === 'AI_CONVERSATION_DELETED') &&
        caught.conversation
      ) {
        setConversationConflict({ conversationId: id, server: caught.conversation })
      } else setError(messageOf(caught))
    } finally {
      setConflictBusy(false)
    }
  }

  const togglePinMessage = (messageId: string) => {
    if (!activeConversation || streaming) return
    setMessages((current) =>
      current.map((message) =>
        message.id === messageId ? { ...message, pinned: !message.pinned } : message,
      ),
    )
  }

  const removeAttachment = (index: number) => {
    setAttachments((current) => current.filter((_, itemIndex) => itemIndex !== index))
  }

  const addAttachmentFiles = async (files: File[]) => {
    if (!files.length || attachmentBusy) return
    setAttachmentError('')
    setAttachmentBusy(true)
    try {
      const added: AiAttachment[] = []
      for (const file of files) added.push(await parseAttachmentFile(file))
      const next = [...attachments, ...added]
      const historyAttachments = messages.flatMap((item) => item.attachments ?? [])
      const limitError = attachmentLimitError([...historyAttachments, ...next])
      if (limitError) {
        setAttachmentError(limitError)
        return
      }
      setAttachments(next)
    } catch (caught) {
      setAttachmentError(caught instanceof Error ? caught.message : '读取附件失败')
    } finally {
      setAttachmentBusy(false)
    }
  }

  const handleAttachmentFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    void addAttachmentFiles(files)
  }

  /** 剪贴板中有图片或其他文件时转成待发送附件；普通文字仍走 textarea 默认粘贴。 */
  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const clipboard = event.clipboardData
    if (!clipboard) return
    const files = Array.from(clipboard.files ?? [])
    if (!files.length) {
      for (const item of Array.from(clipboard.items ?? [])) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (!files.length) return
    event.preventDefault()
    void addAttachmentFiles(files)
  }

  const selectParentNodes = () => {
    if (!draft || !map || draft.includeWholeMap) return
    const parentIds = [
      ...new Set(
        draft.primaryNodeIds
          .map((id) => map.nodes[id]?.parentId ?? null)
          .filter((parentId): parentId is string => !!parentId && !!map.nodes[parentId]),
      ),
    ]
    if (!parentIds.length) return
    setDraft(defaultSelectionForMap(map, parentIds))
    onSelectionChange(parentIds)
  }

  const addExtraNode = (id: string) => {
    if (!draft || draft.extraNodeIds.includes(id)) return
    setDraft({ ...draft, extraNodeIds: [...draft.extraNodeIds, id] })
    setBranchQuery('')
  }

  const removeExtraNode = (id: string) => {
    if (!draft) return
    setDraft({ ...draft, extraNodeIds: draft.extraNodeIds.filter((item) => item !== id) })
  }

  const send = async () => {
    const text = input.trim()
    const attachedNow = attachments
    if ((!text && !attachedNow.length) || streaming || attachmentBusy) return
    if (activeConversation?.archivedAt != null) {
      setError('该对话已归档，恢复后才能继续发送。')
      return
    }
    if (!authenticated) {
      setError('请先登录并使用同步服务器，再使用AI 助手。')
      return
    }
    if (!settings?.configured) {
      setError(settings?.unavailableReason ?? '服务器未配置AI 助手加密密钥，暂不可用。')
      return
    }
    if (!provider) {
      setError('请先在「模型设置」中添加并选择一个模型连接。')
      return
    }
    if (!model.trim()) {
      setError('请选择模型列表中已有的模型，或手动填写模型名。')
      return
    }
    const effort = thinkingValues.includes(thinkingEffort) ? thinkingEffort : ''
    let assistantId = ''
    let userId = ''
    let appended = false
    let latestPreview = preview
    primeAgentSound()
    setStreaming(true)
    const turnStartedAt = Date.now()
    setModelMenuOpen(false)
    setConversationListOpen(false)
    setError('')
    setFlushBlock('')
    setStage('正在确认上下文…')
    const controller = new AbortController()
    abortRef.current = controller
    try {
      let expectedSeq: number | null = null
      if (mode === 'map') {
        if (!map || !draft) throw new Error('请选择关联的脑图与上下文范围。')
        const flushed = await flush()
        if (!flushed.ok && !forceServerVersion) {
          setFlushBlock(
            flushed.reason ??
              '本地修改还没有同步到云端。请稍后重试，或明确选择「使用服务器已同步版本发送」。',
          )
          return
        }
        const fresh = await previewAiContext(csrf, {
          selection: draft,
          expectedSeq: flushed.seq,
          providerId,
          model,
        })
        latestPreview = fresh.preview
        setPreview(fresh.preview)
        if (fresh.preview.stale) {
          setError('云端脑图已更新，已刷新上下文预览；请确认后再次发送。')
          return
        }
        if (fresh.preview.truncated && !allowTruncated) {
          setError('上下文超出模型窗口，请先勾选「只发送已显示部分」或缩小范围。')
          return
        }
        expectedSeq = fresh.preview.seq
      }
      setStage('等待模型响应…')
      const modelBudget = aiTokenBudget(provider.baseUrl, model)
      const budgetForMessages =
        mode === 'map' && latestPreview
          ? latestPreview.budgetTokens
          : Math.max(512, modelBudget.budgetTokens - AI_LIMITS.systemPromptReserveTokens)
      const availableForMessages = Math.max(
        256,
        budgetForMessages - (latestPreview?.estimatedContextTokens ?? 0) - 512,
      )
      const compacted = compactConversationMessages(messages, availableForMessages)
      if (compacted.error) {
        setError(compacted.error)
        return
      }
      const workingMessages = compacted.messages
      if (compacted.compacted) setMessages(workingMessages)
      const covered = coveredMessageIds(workingMessages)
      const history: AiChatMessage[] = workingMessages
        .filter((item) => !covered.has(item.id) && messageHasHistoryContent(item))
        .map((item) => ({
          role: item.role,
          content:
            item.role === 'assistant'
              ? displayNodeAliases(item.content, item.context?.nodeAliases)
              : item.content,
          ...(item.role === 'assistant' && item.reasoningContent
            ? { reasoningContent: item.reasoningContent }
            : {}),
          ...(item.attachments?.length ? { attachments: item.attachments } : {}),
        }))
      userId = newId('u')
      assistantId = newId('a')
      const userItem: ChatItem = {
        id: userId,
        role: 'user',
        content: text,
        status: 'complete',
        ...(attachedNow.length ? { attachments: attachedNow } : {}),
      }
      const assistantItem: ChatItem = {
        id: assistantId,
        role: 'assistant',
        content: '',
        status: 'streaming',
        startedAt: turnStartedAt,
        model,
        thinkingEffort: effort || undefined,
        usage: null,
        context:
          mode === 'map' && preview
            ? {
                mapId: preview.mapId,
                seq: preview.seq,
                nodeCount: preview.nodeCount,
                truncated: preview.truncated,
              }
            : { mapId: null, seq: null, nodeCount: 0, truncated: false },
      }
      stickToBottom.current = true
      setContextManualOpen(false)
      setContextCollapsed(true)
      const firstUserTurn = !messages.some((item) => item.role === 'user')
      setMessages((current) => [...current, userItem, assistantItem])
      patchActiveConversation((conversation) => ({
        ...conversation,
        updatedAt: Date.now(),
        title: firstUserTurn
          ? truncateLabel(text || attachedNow[0]?.name || '附件对话', 29)
          : conversation.title,
      }))
      appended = true
      setInput('')
      setAttachments([])
      setAttachmentError('')
      setForceServerVersion(false)
      const outcome = await streamAiTurn(
        csrf,
        {
          requestId: crypto.randomUUID().replace(/-/g, ''),
          conversationId: activeConversationId || null,
          providerId,
          model: model.trim(),
          thinkingEffort: effort || undefined,
          messages: [
            ...history,
            {
              role: 'user',
              content: text,
              ...(attachedNow.length ? { attachments: attachedNow } : {}),
            },
          ],
          context: mode === 'map' ? draft : null,
          expectedSeq,
          allowTruncated: mode === 'map' ? allowTruncated : undefined,
        },
        controller.signal,
        {
          onContext: (event) => {
            patchMessage(assistantId, {
              context: {
                mapId: event.mapId,
                seq: event.seq,
                nodeCount: event.nodeCount,
                truncated: event.truncated,
                nodeAliases: event.nodeAliases,
              },
            })
          },
          onReasoning: (chunk) => {
            setMessages((current) =>
              current.map((item) =>
                item.id === assistantId
                  ? { ...item, reasoningContent: (item.reasoningContent ?? '') + chunk }
                  : item,
              ),
            )
          },
          onToken: (chunk) => {
            setMessages((current) =>
              current.map((item) =>
                item.id === assistantId ? { ...item, content: item.content + chunk } : item,
              ),
            )
          },
          onUsage: (usage) => patchMessage(assistantId, { usage }),
          onProposal: (proposal) =>
            setMessages((current) =>
              current.map((item) =>
                item.id === assistantId
                  ? { ...item, proposals: [...(item.proposals ?? []), proposal] }
                  : item,
              ),
            ),
          onProposalRejected: (event) =>
            setMessages((current) =>
              current.map((item) =>
                item.id === assistantId ? { ...item, writeNotice: event.message } : item,
              ),
            ),
          onError: (event) => setError(event.message),
        },
      )
      patchMessage(assistantId, { status: outcome, durationMs: Date.now() - turnStartedAt })
      if (outcome === 'complete') playAgentCompleteSound()
    } catch (caught) {
      if (caught instanceof AiClientError && caught.code === 'CONTEXT_CHANGED' && caught.preview) {
        setPreview(caught.preview)
        setError(`${caught.message} 已刷新上下文预览。`)
      } else if (caught instanceof Error) {
        setError(caught.message)
      } else {
        setError('AI 助手请求失败，请稍后重试。')
      }
      if (appended) {
        // 还没收到任何文本就失败：撤回占位消息并把用户输入还回去，便于重试。
        setMessages((current) =>
          current.filter((item) => item.id !== assistantId && item.id !== userId),
        )
        setInput(text)
        setAttachments(attachedNow)
      }
    } finally {
      abortRef.current = null
      setStreaming(false)
      setStage('')
    }
  }

  const stop = () => {
    abortRef.current?.abort()
  }

  const modelNoticeText = (nextProvider: AiProviderView, nextModel: string) => {
    let host = nextProvider.baseUrl
    try {
      host = new URL(nextProvider.baseUrl).host
    } catch {
      // 地址异常时保留原值，仅用于提示。
    }
    return `已切换到 ${nextProvider.name} · ${nextModel}。后续内容将发往该服务（${host}）。`
  }

  const chooseModel = (nextModel: string) => {
    setModel(nextModel)
    if (provider && nextModel) setModelNotice(modelNoticeText(provider, nextModel))
  }

  const chooseProvider = (nextId: string) => {
    setProviderId(nextId)
    const next = settings?.providers.find((item) => item.id === nextId)
    if (next) {
      const nextModel =
        next.defaultModel ||
        (settings?.defaultProviderId === next.id ? (settings.defaultModel ?? '') : '') ||
        next.models[0] ||
        ''
      setModel(nextModel)
      setModelNotice(nextModel ? modelNoticeText(next, nextModel) : '')
    } else setModelNotice('')
    setThinkingEffort('')
    setThinkingNotice('')
  }

  const sendDisabled =
    streaming ||
    attachmentBusy ||
    (!input.trim() && attachments.length === 0) ||
    !authenticated ||
    !settings?.configured ||
    !provider ||
    !model.trim()

  /** 只复制一条消息的文字；助手回答不包含 reasoning_content、耗时和用量等界面信息。 */
  const copyMessageText = async (item: ChatItem) => {
    const text =
      item.role === 'assistant'
        ? displayNodeAliases(item.content, item.context?.nodeAliases)
        : item.content
    if (!text.trim()) return
    try {
      await navigator.clipboard.writeText(text)
      setCopiedMessageId(item.id)
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => {
        setCopiedMessageId((current) => (current === item.id ? null : current))
      }, 1600)
    } catch {
      setError('复制失败，请手动选择文本复制')
    }
  }

  const copyButton = (item: ChatItem) => {
    const copied = copiedMessageId === item.id
    return (
      <button
        type="button"
        className={`ai-copy-button ${copied ? 'copied' : ''}`}
        aria-label={item.role === 'user' ? '复制这条提问' : '复制这条回答'}
        title={copied ? '已复制' : item.role === 'user' ? '复制这条提问' : '复制这条回答'}
        data-copied={copied ? 'true' : undefined}
        onClick={() => void copyMessageText(item)}
      >
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      </button>
    )
  }

  const pinButton = (item: ChatItem) => (
    <button
      type="button"
      className={`ai-copy-button ai-pin-button ${item.pinned ? 'pinned' : ''}`}
      aria-label={item.pinned ? '取消固定这条消息' : '固定这条消息'}
      aria-pressed={!!item.pinned}
      title={item.pinned ? '取消固定这条消息' : '固定这条消息'}
      disabled={streaming}
      onClick={() => togglePinMessage(item.id)}
    >
      <Pin size={14} aria-hidden="true" />
    </button>
  )

  const renderConversationRecord = (conversation: AiConversation) => {
    const archived = conversation.archivedAt !== null
    return (
      <>
        <div className="ai-conversation-history-row">
          <button
            type="button"
            className={`ai-conversation-history-main ${
              conversation.id === activeConversationId ? 'active' : ''
            }`}
            aria-current={conversation.id === activeConversationId ? 'true' : undefined}
            disabled={streaming}
            onClick={() => switchConversation(conversation.id)}
          >
            <span className="ai-conversation-history-name">{conversation.title}</span>
            <span className="muted small ai-conversation-history-meta">
              {conversation.messages.length} 条 · {conversationTimeLabel(conversation.updatedAt)}
              {archived && <span className="ai-conversation-archived-tag">已归档</span>}
            </span>
          </button>
          <button
            type="button"
            className="ai-conversation-history-more"
            aria-label={`对话操作：${conversation.title}`}
            aria-haspopup="menu"
            aria-expanded={conversationMenuId === conversation.id}
            disabled={streaming}
            onClick={(event) => {
              const opening = conversationMenuId !== conversation.id
              setConversationMenuId(opening ? conversation.id : null)
              setDeleteConfirmId(null)
              if (opening) conversationMenuTriggerRef.current = event.currentTarget
            }}
          >
            ⋯
          </button>
        </div>
        {conversationMenuId === conversation.id && (
          <div
            ref={conversationMenuRef}
            className="ai-conversation-history-menu"
            role="menu"
            aria-label={`对话操作：${conversation.title}`}
            onKeyDown={(event) => {
              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
              )
              if (items.length === 0) return
              const current = items.indexOf(document.activeElement as HTMLButtonElement)
              const focusAt = (index: number) =>
                items[(index + items.length) % items.length]?.focus()
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                focusAt(current + 1)
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                focusAt(current - 1)
              } else if (event.key === 'Home') {
                event.preventDefault()
                focusAt(0)
              } else if (event.key === 'End') {
                event.preventDefault()
                focusAt(items.length - 1)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                setConversationMenuId(null)
                conversationMenuTriggerRef.current?.focus()
              } else if (event.key === 'Tab') {
                event.preventDefault()
                setConversationMenuId(null)
                conversationMenuTriggerRef.current?.focus()
              }
            }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => openConversationRename(conversation)}
            >
              重命名
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => toggleArchiveConversation(conversation.id)}
            >
              {archived ? '恢复' : '归档'}
            </button>
            <button
              type="button"
              role="menuitem"
              className="danger"
              onClick={() => {
                setConversationMenuId(null)
                setDeleteConfirmId(conversation.id)
              }}
            >
              删除
            </button>
          </div>
        )}
        {deleteConfirmId === conversation.id && (
          <div className="ai-conversation-row-delete" role="alertdialog" aria-label="确认删除对话">
            <p>
              删除「{conversation.title}
              」及全部消息？删除会同步到其他设备，且无法恢复；不保证上游模型服务商已删除。
            </p>
            <div className="button-row">
              <button
                type="button"
                className="danger"
                onClick={() => void deleteConversationById(conversation.id)}
              >
                确认删除
              </button>
              <button type="button" onClick={() => setDeleteConfirmId(null)}>
                取消
              </button>
            </div>
          </div>
        )}
      </>
    )
  }

  return (
    <aside
      className={`ai-panel ${open ? '' : 'hidden'} ${
        conversationListOpen ? 'ai-manager-open' : ''
      }`}
      aria-label="AI 助手面板"
      aria-hidden={!open}
      style={{ width: `${panelWidth}px` }}
    >
      <div
        className="ai-panel-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整AI 助手面板宽度"
        aria-valuemin={AI_PANEL_MIN_WIDTH}
        aria-valuemax={AI_PANEL_MAX_WIDTH}
        aria-valuenow={Math.round(panelWidth)}
        tabIndex={open ? 0 : -1}
        title="按住左键拖动调整面板宽度（聚焦后可用 ← → 调整）"
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.preventDefault()
          resizingRef.current = { startX: event.clientX, startWidth: panelWidth }
          setResizing(true)
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') {
            event.preventDefault()
            setPanelWidth((value) => clampPanelWidth(value + 20))
          } else if (event.key === 'ArrowRight') {
            event.preventDefault()
            setPanelWidth((value) => clampPanelWidth(value - 20))
          } else if (event.key === 'Home') {
            event.preventDefault()
            setPanelWidth(clampPanelWidth(AI_PANEL_DEFAULT_WIDTH))
          }
        }}
      />
      <header className="ai-panel-head">
        <div>
          <h2>AI 助手</h2>
          <p className="ai-panel-subtitle">Mindme AI · 基于当前脑图上下文</p>
        </div>
        <button aria-label="关闭AI 助手面板" onClick={onClose}>
          ×
        </button>
      </header>
      {authenticated && settings && (
        <div className="ai-conversation-bar" ref={conversationBarRef}>
          <div
            className={`ai-conversation-head ${
              conversationListOpen ? 'ai-conversation-manager-head' : ''
            }`}
          >
            {conversationListOpen ? (
              <>
                <button
                  type="button"
                  className="ai-conversation-manager-back"
                  aria-label="返回对话"
                  onClick={() => {
                    setConversationListOpen(false)
                    setConversationSearch('')
                    setConversationMenuId(null)
                    setRenameConversationId(null)
                    setDeleteConfirmId(null)
                  }}
                >
                  ← 返回对话
                </button>
                <h3>对话管理</h3>
              </>
            ) : (
              <div className="ai-conversation-current">
                <button
                  type="button"
                  className="ai-conversation-title"
                  aria-label={`打开对话管理，切换历史对话，共 ${conversationChoices.length} 个`}
                  aria-expanded={conversationListOpen}
                  disabled={streaming}
                  onClick={() => {
                    setConversationListOpen(true)
                    setConversationFilter('active')
                    setConversationSearch('')
                    setConversationMenuId(null)
                    setRenameConversationId(null)
                    setDeleteConfirmId(null)
                  }}
                >
                  <span className="ai-conversation-title-text">
                    {activeConversation?.title ?? '新对话'}
                  </span>
                  <ChevronDown size={17} aria-hidden="true" />
                </button>
                <span className="muted small">
                  对话 · {messages.length} 条消息 · 历史约 {historyTokenEstimate} tokens{' '}
                  {streaming ? `· ${stage}` : ''}
                </span>
              </div>
            )}
            <button
              type="button"
              className="ai-conversation-new"
              onClick={startNewConversation}
              disabled={streaming}
            >
              新对话
            </button>
          </div>
          {conversationNotice && (
            <p className="ai-conversation-notice muted small" role="status">
              {conversationNotice}
            </p>
          )}
          {activeConversation && activeConversation.archivedAt !== null && (
            <div className="ai-archived-banner" role="note">
              已归档 · 当前只能查看，恢复后才能继续发送。
              <button type="button" onClick={toggleActiveArchive} disabled={streaming}>
                恢复对话
              </button>
            </div>
          )}
        </div>
      )}
      {conversationConflict && (
        <div className="ai-conversation-conflict" role="alert">
          <p>
            {conversationConflict.server.deletedAt !== null
              ? `对话「${
                  conversations.find(
                    (conversation) => conversation.id === conversationConflict.conversationId,
                  )?.title ?? conversationConflict.server.title
                }」已在其他设备删除，本机修改没有保存。`
              : `对话「${
                  conversations.find(
                    (conversation) => conversation.id === conversationConflict.conversationId,
                  )?.title ?? conversationConflict.server.title
                }」已在其他设备更新，本机这次修改没有保存。`}
          </p>
          <div className="button-row">
            <button
              type="button"
              disabled={conflictBusy}
              onClick={() => void adoptServerConflict()}
            >
              {conversationConflict.server.deletedAt !== null ? '载入删除状态' : '载入服务器版本'}
            </button>
            {conversationConflict.server.deletedAt === null && (
              <button
                type="button"
                disabled={conflictBusy}
                onClick={() => void overwriteServerConflict()}
              >
                用本机版本覆盖
              </button>
            )}
          </div>
        </div>
      )}
      {authenticated && settings && conversationListOpen && (
        <div className="ai-conversation-manager" role="region" aria-label="对话管理">
          <div className="ai-conversation-manager-search">
            <input
              type="search"
              aria-label="搜索对话"
              placeholder="搜索对话标题…"
              value={conversationSearch}
              autoFocus
              onChange={(event) => setConversationSearch(event.target.value)}
            />
            {conversationSearch && (
              <button
                type="button"
                aria-label="清除搜索"
                title="清除搜索"
                onClick={() => setConversationSearch('')}
              >
                ×
              </button>
            )}
          </div>
          <div className="ai-conversation-filters" role="group" aria-label="对话筛选">
            <button
              type="button"
              aria-pressed={conversationFilter === 'active'}
              onClick={() => {
                setConversationFilter('active')
                setConversationMenuId(null)
                setDeleteConfirmId(null)
              }}
            >
              活跃 {mapConversationCounts.active}
            </button>
            <button
              type="button"
              aria-pressed={conversationFilter === 'archived'}
              onClick={() => {
                setConversationFilter('archived')
                setConversationMenuId(null)
                setDeleteConfirmId(null)
              }}
            >
              已归档 {mapConversationCounts.archived}
            </button>
          </div>
          <p className="muted small ai-conversation-manager-summary">
            {map ? `当前脑图《${map.title}》的对话` : '独立对话'} · 共 {searchedConversationCount}{' '}
            个
          </p>
          <div
            ref={conversationListRef}
            className="ai-conversation-manager-list"
            onScroll={(event) => setConversationListScrollTop(event.currentTarget.scrollTop)}
          >
            {conversationVirtualized ? (
              <ul
                className="ai-conversation-history-list ai-conversation-history-list-virtual"
                aria-label="对话列表"
                style={{
                  height: conversationVirtualData.totalHeight + CONVERSATION_VIRTUAL_OVERLAY_ROOM,
                }}
              >
                {conversationVirtualWindow.map((entry) =>
                  entry.kind === 'header' ? (
                    <li
                      key={entry.key}
                      className="ai-conversation-group ai-conversation-virtual-header"
                      role="presentation"
                      style={{ top: entry.top, height: entry.height }}
                    >
                      <h4>{entry.label}</h4>
                    </li>
                  ) : (
                    <li
                      key={entry.key}
                      className={entry.conversation.id === activeConversationId ? 'active' : ''}
                      aria-posinset={entry.position}
                      aria-setsize={conversationVirtualData.position}
                      style={{ top: entry.top, height: entry.height }}
                    >
                      {renderConversationRecord(entry.conversation)}
                    </li>
                  ),
                )}
              </ul>
            ) : (
              <>
                {conversationGroups.map((group) => (
                  <section
                    key={group.label}
                    className="ai-conversation-group"
                    aria-label={group.label}
                  >
                    <h4>{group.label}</h4>
                    <ul className="ai-conversation-history-list">
                      {group.conversations.map((conversation) => (
                        <li
                          key={conversation.id}
                          className={conversation.id === activeConversationId ? 'active' : ''}
                        >
                          {renderConversationRecord(conversation)}
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
                {conversationGroups.length === 0 && (
                  <p className="muted small ai-conversation-manager-empty">
                    {conversationSearch.trim()
                      ? '没有匹配的对话。'
                      : conversationFilter === 'archived'
                        ? '暂无已归档对话。'
                        : '暂无活跃对话。'}
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {renameConversationId && (
        <Dialog
          title="重命名对话"
          description="在历史对话里更容易找到"
          close={() => {
            setRenameConversationId(null)
            setError('')
          }}
          className="ai-rename-dialog"
        >
          <form
            className="ai-rename-dialog-form"
            onSubmit={(event) => {
              event.preventDefault()
              saveConversationRename()
            }}
          >
            <label className="field-label" htmlFor="ai-rename-dialog-name">
              对话名称
            </label>
            <input
              id="ai-rename-dialog-name"
              aria-label="对话名称"
              value={renameValue}
              maxLength={200}
              autoFocus
              onChange={(event) => setRenameValue(event.target.value)}
            />
            {error && (
              <p className="error-message" role="alert">
                {error}
              </p>
            )}
            <div className="dialog-actions">
              <button
                type="button"
                onClick={() => {
                  setRenameConversationId(null)
                  setError('')
                }}
              >
                取消
              </button>
              <button type="submit" className="primary">
                保存
              </button>
            </div>
          </form>
        </Dialog>
      )}
      <div className="ai-scroll-area">
        <div
          className="ai-panel-scroll"
          ref={scrollRef}
          onScroll={(event) => {
            const element = event.currentTarget
            const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 60
            stickToBottom.current = nearBottom
            setScrollAtBottom(nearBottom)
            if (element.scrollTop <= 8) {
              if (contextManualOpen) setContextManualOpen(false)
              if (contextCollapsed) setContextCollapsed(false)
            } else if (element.scrollTop >= 80 && !contextManualOpen && !contextCollapsed) {
              setContextCollapsed(true)
            }
          }}
        >
          {!authenticated && (
            <p className="ai-warning" role="note">
              AI 助手需要登录并通过本机服务端代理调用模型。请先登录并与云端同步。
            </p>
          )}
          {authenticated && settingsError && (
            <p className="error-message" role="alert">
              {settingsError}
            </p>
          )}
          {authenticated && settings && !settings.configured && (
            <div className="ai-warning" role="alert">
              <b>AI 助手暂不可用</b>
              <p>{settings.unavailableReason}</p>
              <p className="small">
                在服务器私有环境文件配置 MINDME_AI_ENCRYPTION_KEY（32 字节
                base64）后重新创建应用容器。
              </p>
            </div>
          )}
          {authenticated && settings && (
            <>
              <div className="ai-context-dock">
                {contextCollapsed ? (
                  <div
                    className="ai-context-compact"
                    role="region"
                    aria-label="当前对话上下文（已收起）"
                  >
                    <div className="ai-context-compact-body">
                      {mode === 'independent' || !map ? (
                        <b>
                          {mode === 'independent' ? '独立对话 · 不读取脑图' : '当前没有打开的脑图'}
                        </b>
                      ) : (
                        <>
                          <b>《{map.title}》</b>
                          <span>
                            {' '}
                            ·{' '}
                            {draft?.includeWholeMap
                              ? '整张脑图'
                              : draft && draft.primaryNodeIds.length > 0
                                ? `基于 ${selectedPrimaryLabels.join('、')} 及其子节点`
                                : '未选中节点'}
                            {draft?.includeAncestors && !draft.includeWholeMap
                              ? ' · 含上级路径'
                              : ''}
                            {draft && draft.extraNodeIds.length > 0
                              ? ` · 另加 ${draft.extraNodeIds.length} 个分支`
                              : ''}
                          </span>
                          <span>
                            {' '}
                            ·{' '}
                            {preview
                              ? `${preview.nodeCount} 个节点 · 估算 ${preview.estimatedContextTokens} tokens`
                              : '预览计算中…'}
                            {preview?.truncated ? ' · 已截断' : ''}
                          </span>
                        </>
                      )}
                    </div>
                    <button
                      type="button"
                      className="ai-context-toggle"
                      aria-label="展开上下文信息与选区设置"
                      title="展开上下文信息与选区设置"
                      onClick={() => {
                        setContextCollapsed(false)
                        setContextManualOpen(true)
                      }}
                    >
                      <ChevronDown size={16} aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="ai-context-controls">
                      <div className="ai-mode-row" role="group" aria-label="对话模式">
                        <button
                          type="button"
                          aria-pressed={mode === 'map'}
                          className={mode === 'map' ? 'active' : ''}
                          disabled={streaming || !map}
                          onClick={() => map && setMode('map')}
                        >
                          关联当前脑图
                        </button>
                        <button
                          type="button"
                          aria-pressed={mode === 'independent'}
                          className={mode === 'independent' ? 'active' : ''}
                          disabled={streaming}
                          onClick={() => setMode('independent')}
                        >
                          独立对话（不读脑图）
                        </button>
                      </div>
                      {contextManualOpen && (
                        <button
                          type="button"
                          className="ai-context-toggle"
                          aria-label="收起上下文信息与选区设置"
                          title="收起上下文信息与选区设置"
                          onClick={() => {
                            setContextCollapsed(true)
                            setContextManualOpen(false)
                          }}
                        >
                          <ChevronUp size={16} aria-hidden="true" />
                        </button>
                      )}
                    </div>

                    {mode === 'independent' ? (
                      <p className="ai-context-summary">独立对话只发送本条对话文字，不读取脑图。</p>
                    ) : map && draft ? (
                      <section className="ai-context" aria-label="上下文选择">
                        <div className="ai-context-head">
                          <p className="ai-context-summary">当前脑图：《{map.title}》</p>
                          <span className="ai-context-live">已授权 · 可调整</span>
                        </div>
                        <div
                          className="button-row ai-context-actions"
                          role="group"
                          aria-label="上下文范围"
                        >
                          <button
                            type="button"
                            className={
                              sameIds(draft.primaryNodeIds, selectionIds) &&
                              !draft.includeAncestors &&
                              !draft.includeWholeMap &&
                              draft.extraNodeIds.length === 0
                                ? 'active'
                                : ''
                            }
                            aria-pressed={
                              sameIds(draft.primaryNodeIds, selectionIds) &&
                              !draft.includeAncestors &&
                              !draft.includeWholeMap &&
                              draft.extraNodeIds.length === 0
                            }
                            disabled={
                              streaming ||
                              (sameIds(draft.primaryNodeIds, selectionIds) &&
                                !draft.includeAncestors &&
                                !draft.includeWholeMap &&
                                draft.extraNodeIds.length === 0)
                            }
                            onClick={() => setDraft(defaultSelectionForMap(map, selectionIds))}
                          >
                            当前节点
                          </button>
                          <button
                            type="button"
                            disabled={
                              streaming || draft.includeWholeMap || parentSelectionIds.length === 0
                            }
                            title={
                              draft.includeWholeMap
                                ? '已选整图'
                                : parentSelectionIds.length > 0
                                  ? '把主选区切换到上一级（父节点）'
                                  : '当前选区已是根节点，没有上级节点'
                            }
                            onClick={selectParentNodes}
                          >
                            父级
                          </button>
                          <button
                            type="button"
                            className={draft.includeWholeMap ? 'active' : ''}
                            aria-pressed={draft.includeWholeMap}
                            disabled={streaming}
                            onClick={() =>
                              draft.includeWholeMap
                                ? setDraft({ ...draft, includeWholeMap: false })
                                : setWholeConfirm(true)
                            }
                          >
                            整图
                          </button>
                        </div>
                        {wholeConfirm && !draft.includeWholeMap && (
                          <div
                            className="ai-confirm"
                            role="alertdialog"
                            aria-label="确认读取整张脑图"
                          >
                            <p>
                              将读取《{map.title}》的全部 {Object.keys(map.nodes).length}{' '}
                              个节点并发送给模型服务，确认加入整图？
                            </p>
                            <div className="button-row">
                              <button
                                type="button"
                                className="danger"
                                onClick={() => {
                                  setDraft({ ...draft, includeWholeMap: true })
                                  setWholeConfirm(false)
                                }}
                              >
                                确认读取整图
                              </button>
                              <button type="button" onClick={() => setWholeConfirm(false)}>
                                取消
                              </button>
                            </div>
                          </div>
                        )}
                        <div className={`ai-branch-picker${branchPickerOpen ? ' is-open' : ''}`}>
                          <button
                            type="button"
                            className="ai-branch-toggle"
                            aria-expanded={branchPickerOpen}
                            onClick={() => {
                              setBranchPickerOpen((open) => !open)
                              setContextManualOpen(true)
                            }}
                          >
                            添加其他分支（搜索节点）
                          </button>
                          {branchPickerOpen && (
                            <>
                              <input
                                type="search"
                                aria-label="搜索其他分支节点"
                                placeholder="输入节点文字搜索当前脑图"
                                value={branchQuery}
                                disabled={streaming}
                                onChange={(event) => setBranchQuery(event.target.value)}
                              />
                              {branchQuery.trim() && !branchCandidates.length && (
                                <p className="muted small">没有匹配的未包含节点。</p>
                              )}
                              <ul className="ai-branch-candidates">
                                {branchCandidates.map((candidate) => {
                                  const pathParts = candidate.path.split(' / ')
                                  const title = pathParts.pop() ?? candidate.path
                                  const ancestor = pathParts.join(' › ')
                                  return (
                                    <li key={candidate.id}>
                                      <button
                                        type="button"
                                        className="ai-branch-candidate"
                                        aria-label={`添加分支：${candidate.path}`}
                                        onClick={() => addExtraNode(candidate.id)}
                                      >
                                        <span
                                          className="ai-branch-candidate-glyph"
                                          aria-hidden="true"
                                        >
                                          ↳
                                        </span>
                                        <span className="ai-branch-candidate-copy">
                                          <span className="ai-branch-candidate-title">
                                            {truncateLabel(title, 40)}
                                          </span>
                                          {ancestor && (
                                            <span className="ai-branch-candidate-path">
                                              {truncateLabel(ancestor, 56)}
                                            </span>
                                          )}
                                        </span>
                                        <span
                                          className="ai-branch-candidate-plus"
                                          aria-hidden="true"
                                        >
                                          ＋
                                        </span>
                                      </button>
                                    </li>
                                  )
                                })}
                              </ul>
                            </>
                          )}
                        </div>
                        {draft.extraNodeIds.length > 0 && (
                          <ul className="ai-extra-list" aria-label="已添加的其他分支">
                            {draft.extraNodeIds.map((id) => (
                              <li key={id}>
                                <span className="ai-extra-copy">
                                  <span className="ai-extra-title">
                                    {map.nodes[id]?.text ?? id}
                                  </span>
                                  <span className="ai-extra-path">
                                    {map.nodes[id] ? truncateLabel(nodePath(map, id), 60) : id}
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  className="ai-extra-remove"
                                  aria-label="移除这个分支"
                                  disabled={streaming}
                                  onClick={() => removeExtraNode(id)}
                                >
                                  ×
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                        <div className="ai-preview" aria-live="polite">
                          {previewLoading && <p className="muted small">正在计算上下文预览…</p>}
                          {previewError && (
                            <p className="error-message" role="alert">
                              {previewError}
                            </p>
                          )}
                          {preview && !previewError && (
                            <>
                              {preview.truncated && (
                                <div className="ai-warning" role="alert">
                                  <b>上下文超出预算，不会静默截断。</b>{' '}
                                  请缩小范围，或明确确认只发送已显示部分（未包含{' '}
                                  {preview.omittedNodes} 个节点）。
                                  <label className="ai-check">
                                    <input
                                      type="checkbox"
                                      checked={allowTruncated}
                                      disabled={streaming}
                                      onChange={(event) => setAllowTruncated(event.target.checked)}
                                    />
                                    只发送已显示部分
                                  </label>
                                </div>
                              )}
                              {preview.stale && (
                                <p className="ai-warning" role="alert">
                                  云端脑图在预览后已有更新（当前修订 {preview.seq}
                                  ）。发送时会再次校验；如已过期将返回冲突并刷新预览，不会悄悄使用旧内容回答。
                                </p>
                              )}
                            </>
                          )}
                        </div>
                        <div className="ai-context-anchor ai-context-confirm" role="note">
                          {draft.includeWholeMap ? (
                            <>
                              <div className="ai-context-confirm-kicker">
                                <span className="ai-context-confirm-check" aria-hidden="true">
                                  ✓
                                </span>
                                本次提问将读取整张脑图
                              </div>
                              <p className="ai-context-confirm-main">《{map.title}》</p>
                              <p className="ai-context-confirm-sub">
                                全部 {Object.keys(map.nodes).length} 个节点
                              </p>
                            </>
                          ) : draft.primaryNodeIds.length > 0 ? (
                            <>
                              <div className="ai-context-confirm-kicker">
                                <span className="ai-context-confirm-check" aria-hidden="true">
                                  ✓
                                </span>
                                本次提问基于所选：
                              </div>
                              <p className="ai-context-confirm-main">
                                {selectedPrimaryLabels.map((label, index) => (
                                  <span key={`${label}-${index}`}>
                                    {index > 0 ? '、' : ''}《{label}》
                                  </span>
                                ))}
                                <span className="ai-context-confirm-sub"> 及其所有子节点</span>
                              </p>
                              {draft.includeAncestors && (
                                <p className="ai-context-confirm-sub">含上级路径</p>
                              )}
                              {draft.extraNodeIds.length > 0 && (
                                <div className="ai-context-confirm-extras">
                                  <div className="ai-context-confirm-extras-head">
                                    <span className="ai-context-confirm-num">
                                      ＋ {draft.extraNodeIds.length}
                                    </span>
                                    另外加入的分支
                                  </div>
                                  <ul aria-label="本次额外加入的分支">
                                    {draft.extraNodeIds.map((id) => (
                                      <li key={id}>
                                        <span>{map.nodes[id]?.text ?? id}</span>
                                        <small>
                                          {truncateLabel(
                                            nodePath(map, id).split(' / ').slice(0, -1).join(' › '),
                                            72,
                                          )}
                                        </small>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                            </>
                          ) : (
                            <p className="ai-context-confirm-main">
                              当前未选中节点：本轮不会附带脑图内容。
                            </p>
                          )}
                          {preview && !previewError && (
                            <div className="ai-context-confirm-total">
                              将发送 <b>{preview.nodeCount}</b> 个节点 · <b>{preview.charCount}</b>{' '}
                              字符 · 估算 {preview.estimatedContextTokens} tokens / 预算{' '}
                              {preview.budgetTokens} tokens
                            </div>
                          )}
                          {previewLoading && (
                            <div className="ai-context-confirm-total">正在计算上下文预览…</div>
                          )}
                        </div>
                      </section>
                    ) : (
                      <p className="ai-context-summary">当前没有打开的脑图，只能使用独立对话。</p>
                    )}
                  </>
                )}
              </div>

              <div className="ai-conversation">
                <ol className="ai-messages" aria-label="AI 助手对话消息">
                  {messages.length === 0 && (
                    <li className="ai-empty muted small">在下方输入问题开始对话。</li>
                  )}
                  {messages.map((item) => (
                    <li key={item.id} className={`ai-message ${item.role}`}>
                      <div className="ai-message-box">
                        <div className="ai-message-head">
                          <b>{item.role === 'user' ? '你' : 'Mindme AI'}</b>
                          {item.role === 'assistant' && item.model && (
                            <span className="muted small">
                              {item.model}
                              {item.thinkingEffort
                                ? ` · 思考 ${aiThinkingLabel(item.thinkingEffort)}(${item.thinkingEffort})`
                                : ' · 思考跟随模型'}
                            </span>
                          )}
                        </div>
                        {item.role === 'assistant' && item.reasoningContent && (
                          <AiReasoning
                            text={item.reasoningContent}
                            streaming={item.status === 'streaming'}
                          />
                        )}
                        {item.role === 'assistant' ? (
                          item.summaryOf?.length ? (
                            <details className="ai-summary-message">
                              <summary>
                                自动压缩摘要 · 覆盖 {item.summaryOf.length} 条较早消息（原文仍保留）
                              </summary>
                              <div className="ai-summary-text">{item.content}</div>
                            </details>
                          ) : item.content ? (
                            <AiMarkdown
                              text={displayNodeAliases(item.content, item.context?.nodeAliases)}
                            />
                          ) : null
                        ) : item.content ? (
                          <div className="ai-message-body">{item.content}</div>
                        ) : null}
                        {item.role === 'user' &&
                          item.attachments &&
                          item.attachments.length > 0 && (
                            <ul className="ai-message-attachments" aria-label="消息附件">
                              {item.attachments.map((attachment, index) => (
                                <li key={`${attachment.name}-${index}`}>
                                  <span className="ai-attachment-kind">
                                    {attachmentKindLabel(attachment)}
                                  </span>
                                  <span>{attachment.name}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                        {item.role === 'assistant' &&
                          item.proposals &&
                          item.proposals.length > 0 && (
                            <div className="ai-proposals">
                              {item.proposals.map((proposal) => (
                                <AiProposalCard
                                  key={proposal.id}
                                  proposal={proposal}
                                  csrf={csrf}
                                  onUpdated={(next) => replaceMessageProposal(item.id, next)}
                                />
                              ))}
                            </div>
                          )}
                        {item.role === 'assistant' && item.writeNotice && (
                          <p className="ai-write-notice" role="status">
                            {item.writeNotice}
                          </p>
                        )}
                        {item.role === 'assistant' && item.status === 'streaming' && (
                          <span className="ai-cursor" aria-hidden="true">
                            ▍
                          </span>
                        )}
                        {item.role === 'assistant' && item.status === 'interrupted' && (
                          <p className="ai-status" role="note">
                            已停止 · 回答不完整（未完成内容不能作为任何写入依据）
                          </p>
                        )}
                        {item.role === 'assistant' && item.status === 'error' && (
                          <p className="ai-status danger" role="note">
                            出错 · 回答不完整
                          </p>
                        )}
                        {item.role === 'assistant' &&
                          (item.startedAt !== undefined || item.usage) && (
                            <p className="ai-status muted small ai-stream-stats">
                              {item.status === 'streaming' && item.startedAt !== undefined ? (
                                <>
                                  已用时 {formatElapsed(clockNow - item.startedAt)} · 输出约{' '}
                                  {estimateTextTokens((item.reasoningContent ?? '') + item.content)}{' '}
                                  tokens（估算，含思考）
                                </>
                              ) : (
                                [
                                  item.durationMs !== undefined
                                    ? `用时 ${formatElapsed(item.durationMs, true)}`
                                    : null,
                                  item.usage
                                    ? usageText(item.usage)
                                    : item.content || item.reasoningContent
                                      ? `输出约 ${estimateTextTokens(
                                          (item.reasoningContent ?? '') + item.content,
                                        )} tokens（估算）`
                                      : null,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')
                              )}
                            </p>
                          )}
                        {item.role === 'assistant' && item.context && (
                          <p className="ai-status muted small">
                            {item.context.mapId === null
                              ? '独立对话 · 未读取脑图'
                              : `回答依据：修订 ${item.context.seq ?? '?'} · ${item.context.nodeCount} 个节点${
                                  item.context.truncated ? ' · 已截断（不完整）' : ''
                                }`}
                          </p>
                        )}
                      </div>
                      {item.role === 'user' &&
                        (item.content.trim() || (item.attachments?.length ?? 0) > 0) && (
                          <div className="ai-message-actions ai-message-actions-user">
                            {item.content.trim() && copyButton(item)}
                            {pinButton(item)}
                          </div>
                        )}
                      {item.role === 'assistant' &&
                        item.content.trim() &&
                        !item.summaryOf?.length && (
                          <div className="ai-message-actions ai-message-actions-assistant">
                            {copyButton(item)}
                            {pinButton(item)}
                          </div>
                        )}
                    </li>
                  ))}
                </ol>
              </div>

              {error && (
                <p className="error-message" role="alert">
                  {error}
                </p>
              )}
              {flushBlock && (
                <div className="ai-warning" role="alert">
                  <p>{flushBlock}</p>
                  <div className="button-row">
                    <button
                      type="button"
                      onClick={() => {
                        setForceServerVersion(true)
                        setFlushBlock('')
                      }}
                    >
                      使用服务器已同步版本发送
                    </button>
                    <button type="button" onClick={() => setFlushBlock('')}>
                      取消
                    </button>
                  </div>
                </div>
              )}
              {forceServerVersion && (
                <p className="muted small" role="status">
                  已确认使用服务器已同步版本发送：本机未同步改动不会进入上下文，下一次发送时会再次核对修订。
                </p>
              )}
            </>
          )}
        </div>
        {!scrollAtBottom && (
          <button
            type="button"
            className="ai-scroll-bottom"
            aria-label="回到底部"
            title="回到最新消息"
            onClick={() => {
              const element = scrollRef.current
              if (!element) return
              element.scrollTop = element.scrollHeight
              stickToBottom.current = true
              setScrollAtBottom(true)
            }}
          >
            <ArrowDown size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      {authenticated && settings && (
        <div className="ai-panel-footer">
          <div className="ai-composer">
            {attachments.length > 0 && (
              <ul className="ai-attachment-list" aria-label="待发送附件">
                {attachments.map((attachment, index) => (
                  <li key={`${attachment.name}-${index}`} className="ai-attachment-chip">
                    <span className="ai-attachment-kind">{attachmentKindLabel(attachment)}</span>
                    <span className="ai-attachment-name" title={attachment.name}>
                      {attachment.name}
                    </span>
                    <button
                      type="button"
                      aria-label={`移除附件 ${attachment.name}`}
                      disabled={streaming}
                      onClick={() => removeAttachment(index)}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {attachmentBusy && <p className="muted small">正在读取附件…</p>}
            {attachmentError && (
              <p className="error-message" role="alert">
                {attachmentError}
              </p>
            )}
            {attachments.some((attachment) => attachment.kind === 'image') && (
              <p className="muted small">
                图片需要支持图像理解的模型（DeepSeek 官方 deepseek-flash 支持，deepseek-v4-pro
                不支持）。
              </p>
            )}
            <textarea
              aria-label="向AI 助手提问"
              placeholder="输入问题…"
              value={input}
              disabled={streaming}
              rows={3}
              onChange={(event) => setInput(event.target.value)}
              onPaste={handlePaste}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                // 输入法组合中的回车是选词，不能当成发送。
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                // Shift+Enter 用 textarea 默认换行；Enter / Command·Ctrl+Enter 都发送。
                if (event.shiftKey) return
                event.preventDefault()
                void send()
              }}
            />
            <div className="ai-composer-actions">
              <div className="ai-model-picker" ref={modelPickerRef}>
                <button
                  type="button"
                  className="ai-model-trigger"
                  aria-haspopup="dialog"
                  aria-expanded={modelMenuOpen}
                  aria-label="选择模型连接、模型与思考深度"
                  disabled={streaming}
                  onClick={() => setModelMenuOpen((value) => !value)}
                >
                  <span className="ai-model-trigger-main">
                    <span className="ai-model-trigger-conn">
                      {provider ? provider.name : '未配置模型连接'}
                    </span>
                    <span className="ai-model-trigger-model">{model || '选择模型'}</span>
                  </span>
                  {thinkingEffort && (
                    <span className="ai-badge">思考 {aiThinkingLabel(thinkingEffort)}</span>
                  )}
                  <ChevronUp size={15} aria-hidden="true" />
                </button>
                {modelMenuOpen && (
                  <div
                    className="ai-model-popover"
                    role="dialog"
                    aria-label="选择模型连接、模型与思考深度"
                  >
                    <div className="ai-picker-section">
                      <span className="ai-picker-label">模型连接</span>
                      {providers.length > 0 ? (
                        <div className="ai-picker-options" role="group" aria-label="选择模型连接">
                          {providers.map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              className={`ai-picker-option ${item.id === providerId ? 'selected' : ''}`}
                              aria-pressed={item.id === providerId}
                              onClick={() => chooseProvider(item.id)}
                            >
                              <span>{item.name}</span>
                              {item.isDefault && <span className="ai-picker-meta">默认</span>}
                            </button>
                          ))}
                        </div>
                      ) : (
                        <p className="muted small">还没有模型连接，请先添加。</p>
                      )}
                    </div>
                    <div className="ai-picker-section">
                      <span className="ai-picker-label">模型</span>
                      {provider && provider.models.length > 0 && (
                        <div className="ai-picker-options" role="group" aria-label="选择模型">
                          {provider.models.map((item) => (
                            <button
                              key={item}
                              type="button"
                              className={`ai-picker-option ${item === model ? 'selected' : ''}`}
                              aria-pressed={item === model}
                              onClick={() => chooseModel(item)}
                            >
                              {item}
                            </button>
                          ))}
                        </div>
                      )}
                      {(!provider || provider.models.length === 0) && (
                        <p className="muted small">
                          还没有已获取的模型列表；可到模型设置获取列表或手填默认模型。
                        </p>
                      )}
                    </div>
                    {thinkingValues.length > 0 ? (
                      <div className="ai-picker-section">
                        <span className="ai-picker-label">思考深度</span>
                        <div className="ai-picker-options" role="group" aria-label="选择思考深度">
                          <button
                            type="button"
                            className={`ai-picker-option ${!thinkingEffort ? 'selected' : ''}`}
                            aria-pressed={!thinkingEffort}
                            onClick={() => {
                              setThinkingEffort('')
                              setThinkingNotice('')
                            }}
                          >
                            跟随模型
                          </button>
                          {thinkingValues.map((value) => (
                            <button
                              key={value}
                              type="button"
                              className={`ai-picker-option ${thinkingEffort === value ? 'selected' : ''}`}
                              aria-pressed={thinkingEffort === value}
                              onClick={() => {
                                setThinkingEffort(value)
                                setThinkingNotice('')
                              }}
                            >
                              {aiThinkingLabel(value)} · {value}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <p className="muted small">
                        该模型没有已确认支持的思考深度，不显示也不发送该参数。
                      </p>
                    )}
                  </div>
                )}
              </div>
              <button
                type="button"
                className="ai-add-model"
                aria-label="上传附件"
                title="上传附件（图片 / Markdown / Word / Excel）"
                disabled={streaming || attachmentBusy}
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip size={16} aria-hidden="true" />
              </button>
              <input
                ref={fileInputRef}
                className="ai-file-input"
                type="file"
                accept={ATTACHMENT_ACCEPT}
                multiple
                aria-label="选择附件文件"
                onChange={handleAttachmentFiles}
              />
              <button
                type="button"
                className="ai-add-model"
                aria-label="模型设置"
                title="模型设置"
                onClick={() => {
                  setModelMenuOpen(false)
                  onOpenSettings()
                }}
              >
                <Settings size={16} aria-hidden="true" />
              </button>
              <div className="ai-composer-send">
                <button
                  type="button"
                  className="primary"
                  disabled={sendDisabled}
                  onClick={() => void send()}
                >
                  发送
                </button>
                {streaming && (
                  <button type="button" className="danger" onClick={stop}>
                    停止生成
                  </button>
                )}
              </div>
            </div>
            {modelNotice && (
              <p className="ai-model-notice" role="status">
                {modelNotice}
              </p>
            )}
            {thinkingNotice && <p className="muted small">{thinkingNotice}</p>}
            <p className="muted small">Enter 发送 · Shift+Enter 换行 · 停止只中断本次生成。</p>
          </div>
        </div>
      )}
    </aside>
  )
}
