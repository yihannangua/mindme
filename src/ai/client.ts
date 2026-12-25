import type {
  AiContextEvent,
  AiContextPreview,
  AiContextSelection,
  AiConversationDeltaRequest,
  AiConversationDeltaResponse,
  AiConversationSyncDeltaResponse,
  AiConversationSyncResponse,
  AiConversationView,
  AiProposalView,
  AiProviderView,
  AiSettingsView,
  AiSseEvent,
  AiTurnRequest,
  AiUsageClearResult,
  AiUsageHistoryView,
  AiUsageView,
} from '../../shared/ai'

export class AiClientError extends Error {
  readonly status: number
  readonly code: string | undefined
  readonly preview: AiContextPreview | undefined
  readonly proposal: AiProposalView | undefined
  readonly conversation: AiConversationView | undefined
  constructor(
    message: string,
    status: number,
    code?: string,
    preview?: AiContextPreview,
    proposal?: AiProposalView,
    conversation?: AiConversationView,
  ) {
    super(message)
    this.name = 'AiClientError'
    this.status = status
    this.code = code
    this.preview = preview
    this.proposal = proposal
    this.conversation = conversation
  }
}

interface RequestOptions {
  method?: string
  body?: unknown
  csrf?: string
  signal?: AbortSignal
}

async function call<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const response = await fetch(path, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers: {
      accept: 'application/json',
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.csrf ? { 'X-CSRF-Token': options.csrf } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  })
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    throw new AiClientError(
      typeof data.error === 'string' ? data.error : `AI 助手请求失败（${response.status}）`,
      response.status,
      typeof data.code === 'string' ? data.code : undefined,
      data.preview as AiContextPreview | undefined,
      data.proposal as AiProposalView | undefined,
      data.conversation as AiConversationView | undefined,
    )
  }
  return data as T
}

export const getAiSettings = () => call<AiSettingsView>('/api/ai/settings')

export const getAiUsageHistory = (limit = 50, offset = 0) =>
  call<AiUsageHistoryView>(
    `/api/ai/usage?limit=${Math.max(1, Math.floor(limit))}&offset=${Math.max(0, Math.floor(offset))}`,
  )

export const clearAiUsageBeforeToday = (csrf: string) =>
  call<AiUsageClearResult>('/api/ai/usage/clear', { method: 'POST', csrf, body: {} })

export async function fetchAiUsageCsv(): Promise<{ text: string; filename: string }> {
  const response = await fetch('/api/ai/usage/export', {
    credentials: 'same-origin',
    headers: { accept: 'text/csv' },
  })
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>
    throw new AiClientError(
      typeof data.error === 'string' ? data.error : `导出用量历史失败（${response.status}）`,
      response.status,
      typeof data.code === 'string' ? data.code : undefined,
    )
  }
  const disposition = response.headers.get('content-disposition') ?? ''
  const filename = /filename="?([^";]+)"?/.exec(disposition)?.[1] ?? 'mindme-ai-usage.csv'
  return { text: await response.text(), filename }
}

export const syncAiConversations = (since: number) =>
  call<AiConversationSyncResponse>(`/api/ai/sync?since=${Math.max(0, Math.floor(since))}`)

export const syncAiConversationDeltas = (since: number) =>
  call<AiConversationSyncDeltaResponse>(
    `/api/ai/sync/delta?since=${Math.max(0, Math.floor(since))}`,
  )

export const saveAiConversation = (
  csrf: string,
  conversation: AiConversationView,
  baseRev: number,
) =>
  call<{ conversation: AiConversationView }>(
    `/api/ai/conversations/${encodeURIComponent(conversation.id)}/save`,
    {
      method: 'POST',
      csrf,
      body: {
        baseRev,
        title: conversation.title,
        mapId: conversation.mapId,
        mode: conversation.mode,
        draft: conversation.draft,
        messages: conversation.messages,
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
        archivedAt: conversation.archivedAt,
      },
    },
  )

export const saveAiConversationDelta = (
  csrf: string,
  id: string,
  body: AiConversationDeltaRequest,
) =>
  call<AiConversationDeltaResponse>(`/api/ai/conversations/${encodeURIComponent(id)}/delta`, {
    method: 'POST',
    csrf,
    body,
  })

export const deleteAiConversation = (csrf: string, id: string, baseRev: number) =>
  call<{ conversation: AiConversationView }>(
    `/api/ai/conversations/${encodeURIComponent(id)}/delete`,
    { method: 'POST', csrf, body: { baseRev } },
  )

export interface ProviderMutationResult {
  settings: AiSettingsView
  provider: AiProviderView
}

export const createAiProvider = (csrf: string, body: Record<string, unknown>) =>
  call<ProviderMutationResult>('/api/ai/providers', { method: 'POST', body, csrf })

export const updateAiProvider = (csrf: string, id: string, body: Record<string, unknown>) =>
  call<ProviderMutationResult>(`/api/ai/providers/${encodeURIComponent(id)}`, {
    method: 'POST',
    body,
    csrf,
  })

export const deleteAiProvider = (csrf: string, id: string) =>
  call<{ settings: AiSettingsView }>(`/api/ai/providers/${encodeURIComponent(id)}/delete`, {
    method: 'POST',
    body: {},
    csrf,
  })

export const fetchAiProviderModels = (csrf: string, id: string) =>
  call<ProviderMutationResult>(`/api/ai/providers/${encodeURIComponent(id)}/models`, {
    method: 'POST',
    body: {},
    csrf,
  })

export const saveAiSettings = (csrf: string, body: Record<string, unknown>) =>
  call<{ settings: AiSettingsView }>('/api/ai/settings', { method: 'POST', body, csrf })

export const decideAiProposal = (
  csrf: string,
  id: string,
  body: { decision: 'confirm' | 'deny'; expectedVersion?: number },
) =>
  call<{ proposal: AiProposalView }>(`/api/ai/proposals/${encodeURIComponent(id)}/decision`, {
    method: 'POST',
    body,
    csrf,
  })

export const editAiProposal = (
  csrf: string,
  id: string,
  body: { version: number; edits?: { index: number; text: string }[]; remove?: number[] },
) =>
  call<{ proposal: AiProposalView }>(`/api/ai/proposals/${encodeURIComponent(id)}/edit`, {
    method: 'POST',
    body,
    csrf,
  })

export interface ContextPreviewRequest {
  selection: AiContextSelection
  expectedSeq?: number | null
  providerId?: string | null
  model?: string | null
}

export const previewAiContext = (csrf: string, body: ContextPreviewRequest) =>
  call<{ preview: AiContextPreview }>('/api/ai/context/preview', {
    method: 'POST',
    body,
    csrf,
  })

export interface AiTurnHandlers {
  onContext?: (event: AiContextEvent) => void
  /** 上游思考内容，不展示，仅用于回传给模型的下一次请求。 */
  onReasoning?: (text: string) => void
  onToken?: (text: string) => void
  onUsage?: (usage: AiUsageView) => void
  onError?: (event: { code: string; message: string }) => void
  onProposal?: (proposal: AiProposalView) => void
  onProposalRejected?: (event: { code: string; message: string }) => void
}

export type AiTurnOutcome = 'complete' | 'interrupted' | 'error'

/**
 * POST /api/ai/turns 并读取 SSE。解析器按「行」缓冲，跨 chunk 的 UTF-8 多字节字符与
 * 拆开的换行都能正确还原。HTTP 级错误（含 409 CONTEXT_CHANGED 的 preview）抛 AiClientError；
 * 已开始的流内错误通过 onError 回调后返回 error。
 */
export async function streamAiTurn(
  csrf: string,
  body: AiTurnRequest,
  signal: AbortSignal | undefined,
  handlers: AiTurnHandlers,
): Promise<AiTurnOutcome> {
  let response: Response
  try {
    response = await fetch('/api/ai/turns', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        accept: 'text/event-stream',
        'content-type': 'application/json',
        'X-CSRF-Token': csrf,
      },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) return 'interrupted'
    throw error
  }
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>
    throw new AiClientError(
      typeof data.error === 'string' ? data.error : `AI 助手请求失败（${response.status}）`,
      response.status,
      typeof data.code === 'string' ? data.code : undefined,
      data.preview as AiContextPreview | undefined,
      data.proposal as AiProposalView | undefined,
      data.conversation as AiConversationView | undefined,
    )
  }
  if (!response.headers.get('content-type')?.includes('text/event-stream'))
    throw new AiClientError('AI 助手返回了无法识别的响应格式', response.status)
  const reader = response.body?.getReader()
  if (!reader) throw new AiClientError('AI 助手没有返回响应内容', response.status)
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let dataLines: string[] = []
  let sawDone = false
  let terminal: AiTurnOutcome = 'error'
  let streamError = false
  const dispatch = () => {
    if (!dataLines.length) return
    const raw = dataLines.join('\n')
    dataLines = []
    let event: AiSseEvent
    try {
      event = JSON.parse(raw) as AiSseEvent
    } catch {
      return
    }
    if (!event || typeof event !== 'object') return
    switch (event.type) {
      case 'context':
        handlers.onContext?.(event)
        break
      case 'token':
        if (typeof event.text === 'string') handlers.onToken?.(event.text)
        break
      case 'reasoning':
        if (typeof event.text === 'string') handlers.onReasoning?.(event.text)
        break
      case 'usage':
        handlers.onUsage?.({
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          known: event.known,
        })
        break
      case 'proposal':
        if (event.proposal) handlers.onProposal?.(event.proposal)
        break
      case 'proposal_rejected':
        handlers.onProposalRejected?.({ code: event.code, message: event.message })
        break
      case 'error':
        streamError = true
        terminal = 'error'
        handlers.onError?.({ code: event.code, message: event.message })
        break
      case 'message':
        if (event.status === 'interrupted') terminal = 'interrupted'
        if (event.status === 'complete' && terminal !== 'error') terminal = 'complete'
        break
      case 'done':
        sawDone = true
        terminal = event.status
        break
      default:
        break
    }
  }
  const processLine = (rawLine: string) => {
    let line = rawLine
    if (line.endsWith('\r')) line = line.slice(0, -1)
    if (line === '') {
      dispatch()
      return
    }
    if (line.startsWith(':')) return
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
  }
  const feed = (text: string) => {
    buffer += text
    let index: number
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      processLine(line)
    }
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined)
        return 'interrupted'
      }
      feed(decoder.decode(value, { stream: true }))
    }
    feed(decoder.decode())
    if (buffer) {
      processLine(buffer)
      buffer = ''
    }
    dispatch()
  } catch {
    if (signal?.aborted) return 'interrupted'
    handlers.onError?.({ code: 'AI_STREAM_INTERRUPTED', message: '连接中断，回答不完整。' })
    return 'error'
  }
  if (!sawDone) {
    if (signal?.aborted) return 'interrupted'
    if (!streamError)
      handlers.onError?.({ code: 'AI_STREAM_INTERRUPTED', message: '连接中断，回答不完整。' })
    return 'error'
  }
  return terminal
}
