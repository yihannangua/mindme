import { AI_LIMITS, aiMaxResponseBytes, type AiUsageView } from '../../shared/ai'

export class AiUpstreamError extends Error {
  readonly code: string
  readonly status: number | null
  constructor(code: string, message: string, status: number | null = null) {
    super(message)
    this.name = 'AiUpstreamError'
    this.code = code
    this.status = status
  }
}

export class AiAbortedError extends Error {
  readonly code = 'AI_ABORTED'
  constructor() {
    super('已停止')
    this.name = 'AiAbortedError'
  }
}

export interface AiProviderConnection {
  baseUrl: string
  apiKey: string
}

export type UpstreamChatRole = 'system' | 'user' | 'assistant'

export type UpstreamContentPart =
  { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

export interface UpstreamChatMessage {
  role: UpstreamChatRole
  content: string | UpstreamContentPart[]
  /** DeepSeek 思考模式：历史 assistant 消息在带 tools 时需要完整回传。 */
  reasoning_content?: string
}

export interface UpstreamThinking {
  parameter: 'reasoning_effort'
  value: string
}

export interface UpstreamToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface UpstreamToolCall {
  id: string
  name: string
  arguments: string
}

export interface ChatStreamOptions {
  model: string
  messages: UpstreamChatMessage[]
  maxOutputTokens: number
  tools?: UpstreamToolDefinition[]
  thinking?: UpstreamThinking
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  timeouts?: Partial<{
    firstByteMs: number
    idleMs: number
    totalMs: number
    maxResponseBytes: number
  }>
}

export type ChatStreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'finish'; reason: string }
  | { type: 'tool_calls'; calls: UpstreamToolCall[] }
  | ({ type: 'usage' } & AiUsageView)

type AbortKind = 'caller' | 'timeout' | 'total' | null

/** 去掉可能被上游错误正文回显的密钥，避免进入日志或界面。 */
export function redactSecrets(text: string, apiKey: string): string {
  let result = text
  if (apiKey) result = result.split(apiKey).join('***')
  return result.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***').slice(0, 500)
}

function sseErrorMessage(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown }
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.error === 'string') return parsed.error
      if (
        parsed.error &&
        typeof parsed.error === 'object' &&
        typeof parsed.error.message === 'string'
      )
        return parsed.error.message
      if (typeof parsed.message === 'string') return parsed.message
    }
  } catch {
    // 不是 JSON，直接使用脱敏后的短文。
  }
  return raw
}

function sanitizeMessage(message: string, apiKey: string): string {
  return redactSecrets(message.replace(/\s+/g, ' ').trim(), apiKey) || '模型服务返回错误'
}

function parseUsage(value: unknown): { inputTokens: number | null; outputTokens: number | null } {
  if (!value || typeof value !== 'object') return { inputTokens: null, outputTokens: null }
  const record = value as Record<string, unknown>
  const pick = (a: unknown, b: unknown) => {
    const candidate = typeof a === 'number' ? a : b
    return typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0
      ? candidate
      : null
  }
  return {
    inputTokens: pick(record.prompt_tokens, record.input_tokens),
    outputTokens: pick(record.completion_tokens, record.output_tokens),
  }
}

/**
 * 调用 OpenAI Chat Completions 兼容的流式接口。
 * 只返回文本增量与最终 usage；不把上游 reasoning_content 当作回答文本。
 * 重定向一律不跟随；响应读取有字节上限、首字节/空闲/总时长超时。
 */
export async function* streamChatCompletion(
  connection: AiProviderConnection,
  options: ChatStreamOptions,
): AsyncGenerator<ChatStreamEvent, void, void> {
  const fetchImpl = options.fetchImpl ?? fetch
  const maxBytes = options.timeouts?.maxResponseBytes ?? aiMaxResponseBytes(options.maxOutputTokens)
  const firstByteMs = options.timeouts?.firstByteMs ?? AI_LIMITS.firstByteTimeoutMs
  const idleMs = options.timeouts?.idleMs ?? AI_LIMITS.idleTimeoutMs
  const totalMs = options.timeouts?.totalMs ?? AI_LIMITS.totalTimeoutMs
  const controller = new AbortController()
  let abortKind: AbortKind = null
  const abortWith = (kind: AbortKind) => {
    if (abortKind === null) abortKind = kind
    controller.abort()
  }
  const caller = options.signal
  const onCallerAbort = () => abortWith('caller')
  if (caller?.aborted) throw new AiAbortedError()
  caller?.addEventListener('abort', onCallerAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | null = null
  const arm = (ms: number, kind: AbortKind) => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => abortWith(kind), ms)
    timer.unref?.()
  }
  arm(firstByteMs, 'timeout')
  const totalTimer = setTimeout(() => abortWith('total'), totalMs)
  totalTimer.unref?.()
  const classify = (error: unknown): never => {
    if (abortKind === 'caller') throw new AiAbortedError()
    if (abortKind === 'timeout')
      throw new AiUpstreamError('AI_UPSTREAM_TIMEOUT', '模型服务响应超时，请稍后重试。')
    if (abortKind === 'total')
      throw new AiUpstreamError('AI_UPSTREAM_TIMEOUT', '本轮模型请求超过总时长上限，已停止。')
    if (error instanceof AiUpstreamError) throw error
    throw new AiUpstreamError('AI_UPSTREAM_UNAVAILABLE', '无法连接模型服务，请检查接口地址与网络。')
  }
  const body = {
    model: options.model,
    messages: options.messages,
    stream: true,
    max_tokens: options.maxOutputTokens,
    stream_options: { include_usage: true },
    ...(options.thinking ? { [options.thinking.parameter]: options.thinking.value } : {}),
    ...(options.tools?.length ? { tools: options.tools, tool_choice: 'auto' } : {}),
  }
  let response: Response
  try {
    response = await fetchImpl(`${connection.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.apiKey}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: controller.signal,
    })
  } catch (error) {
    classify(error)
    throw error
  }
  try {
    if (response.status >= 300 && response.status < 400)
      throw new AiUpstreamError(
        'AI_UPSTREAM_REDIRECT',
        '模型服务返回重定向，已拒绝跟随。',
        response.status,
      )
    if (response.type === 'opaqueredirect')
      throw new AiUpstreamError('AI_UPSTREAM_REDIRECT', '模型服务返回重定向，已拒绝跟随。')
    if (!response.ok) {
      let raw = ''
      try {
        const text = await response.text()
        raw = text.slice(0, AI_LIMITS.maxErrorBytes)
      } catch {
        // 错误正文读取失败时使用通用提示。
      }
      const status = response.status
      const message =
        status === 401 || status === 403
          ? '模型服务认证失败，请检查该连接的 API 密钥。'
          : status === 429
            ? '模型服务限流或额度不足，请稍后重试。'
            : status >= 500
              ? '模型服务暂时不可用，请稍后重试。'
              : `模型服务拒绝了请求（HTTP ${status}）：${sanitizeMessage(sseErrorMessage(raw), connection.apiKey)}`
      throw new AiUpstreamError('AI_UPSTREAM_REJECTED', message, status)
    }
    if (!response.body) throw new AiUpstreamError('AI_UPSTREAM_EMPTY', '模型服务没有返回响应内容。')
    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let bytes = 0
    let sawDone = false
    let finishReason: string | null = null
    const usageBox: {
      current: { inputTokens: number | null; outputTokens: number | null } | null
    } = {
      current: null,
    }
    const pending: ChatStreamEvent[] = []
    const toolCalls = new Map<number, UpstreamToolCall>()
    let toolArgBytes = 0
    const handleLine = (rawLine: string) => {
      let line = rawLine
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (!line || line.startsWith(':')) return
      if (!line.startsWith('data:')) return
      const data = line.slice(5).replace(/^ /, '')
      if (data === '[DONE]') {
        sawDone = true
        return
      }
      let parsed: {
        error?: { message?: unknown } | string
        usage?: unknown
        choices?: {
          finish_reason?: unknown
          delta?: { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown }
        }[]
      }
      try {
        parsed = JSON.parse(data)
      } catch {
        throw new AiUpstreamError('AI_UPSTREAM_FORMAT', '模型服务的流式响应格式无法解析。')
      }
      if (parsed && parsed.error) {
        const detail =
          typeof parsed.error === 'string'
            ? parsed.error
            : typeof parsed.error.message === 'string'
              ? parsed.error.message
              : '上游返回错误'
        throw new AiUpstreamError('AI_UPSTREAM_ERROR', sanitizeMessage(detail, connection.apiKey))
      }
      const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : undefined
      const content = choice?.delta?.content
      if (typeof content === 'string' && content) pending.push({ type: 'delta', text: content })
      const reasoning = choice?.delta?.reasoning_content
      if (typeof reasoning === 'string' && reasoning)
        pending.push({ type: 'reasoning', text: reasoning })
      const toolDeltas = choice?.delta?.tool_calls
      if (Array.isArray(toolDeltas)) {
        for (const rawDelta of toolDeltas) {
          if (!rawDelta || typeof rawDelta !== 'object') continue
          const delta = rawDelta as {
            index?: unknown
            id?: unknown
            function?: { name?: unknown; arguments?: unknown }
          }
          const index = typeof delta.index === 'number' ? delta.index : 0
          const current = toolCalls.get(index) ?? { id: '', name: '', arguments: '' }
          if (typeof delta.id === 'string' && delta.id) current.id = delta.id
          if (delta.function && typeof delta.function === 'object') {
            if (typeof delta.function.name === 'string' && delta.function.name)
              current.name += delta.function.name
            if (typeof delta.function.arguments === 'string') {
              toolArgBytes += Buffer.byteLength(delta.function.arguments, 'utf8')
              if (toolArgBytes > AI_LIMITS.writeToolArgsBytes)
                throw new AiUpstreamError(
                  'AI_UPSTREAM_TOO_LARGE',
                  '模型返回的工具调用参数超过大小上限，已停止。',
                )
              current.arguments += delta.function.arguments
            }
          }
          toolCalls.set(index, current)
        }
      }
      if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason
        pending.push({ type: 'finish', reason: choice.finish_reason })
      }
      if (parsed?.usage) usageBox.current = parseUsage(parsed.usage)
    }
    const flushLines = (final: boolean) => {
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        handleLine(line)
      }
      if (final && buffer) {
        const line = buffer
        buffer = ''
        handleLine(line)
      }
    }
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        arm(idleMs, 'timeout')
        bytes += value.byteLength
        if (bytes > maxBytes)
          throw new AiUpstreamError('AI_UPSTREAM_TOO_LARGE', '模型服务的响应超过大小上限，已停止。')
        if (abortKind) classify(null)
        buffer += decoder.decode(value, { stream: true })
        flushLines(false)
        while (pending.length) yield pending.shift()!
      }
      if (abortKind) classify(null)
      buffer += decoder.decode()
      flushLines(true)
      while (pending.length) yield pending.shift()!
      if (!sawDone && !finishReason)
        throw new AiUpstreamError(
          'AI_UPSTREAM_INTERRUPTED',
          '模型服务的响应流意外中断，回答不完整。',
        )
      if (toolCalls.size > 0) {
        const calls = [...toolCalls.entries()]
          .sort((left, right) => left[0] - right[0])
          .map(([, call]) => ({ ...call, name: call.name.trim() }))
        if (calls.some((call) => !call.name))
          throw new AiUpstreamError('AI_UPSTREAM_FORMAT', '模型服务的工具调用缺少名称。')
        yield { type: 'tool_calls', calls }
      }
      const finalUsage = usageBox.current
      yield {
        type: 'usage',
        inputTokens: finalUsage?.inputTokens ?? null,
        outputTokens: finalUsage?.outputTokens ?? null,
        known:
          finalUsage !== null &&
          finalUsage.inputTokens !== null &&
          finalUsage.outputTokens !== null,
      }
    } catch (error) {
      classify(error)
    } finally {
      try {
        await reader.cancel()
      } catch {
        // 流已经结束或断开。
      }
    }
  } finally {
    if (timer) clearTimeout(timer)
    clearTimeout(totalTimer)
    caller?.removeEventListener('abort', onCallerAbort)
  }
}

export interface ListModelsOptions {
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/** 通过 OpenAI 兼容的 GET /models 获取模型列表；失败时抛出可读错误，但不阻断手填模型。 */
export async function listProviderModels(
  connection: AiProviderConnection,
  options: ListModelsOptions = {},
): Promise<string[]> {
  const fetchImpl = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? 20000
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  const caller = options.signal
  const onCallerAbort = () => controller.abort()
  if (caller?.aborted) {
    clearTimeout(timer)
    throw new AiAbortedError()
  }
  caller?.addEventListener('abort', onCallerAbort, { once: true })
  try {
    let response: Response
    try {
      response = await fetchImpl(`${connection.baseUrl}/models`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${connection.apiKey}`,
          accept: 'application/json',
        },
        redirect: 'manual',
        signal: controller.signal,
      })
    } catch {
      if (controller.signal.aborted && !caller?.aborted)
        throw new AiUpstreamError(
          'AI_UPSTREAM_TIMEOUT',
          '获取模型列表超时，请稍后重试或手动填写模型名。',
        )
      if (caller?.aborted) throw new AiAbortedError()
      throw new AiUpstreamError(
        'AI_UPSTREAM_UNAVAILABLE',
        '无法连接模型服务，请检查接口地址与网络。',
      )
    }
    if (response.status >= 300 && response.status < 400)
      throw new AiUpstreamError('AI_UPSTREAM_REDIRECT', '模型服务返回重定向，已拒绝跟随。')
    if (!response.ok) {
      if (response.status === 401 || response.status === 403)
        throw new AiUpstreamError(
          'AI_UPSTREAM_REJECTED',
          '获取模型列表失败：认证未通过，请检查该连接的 API 密钥。',
          response.status,
        )
      throw new AiUpstreamError(
        'AI_UPSTREAM_REJECTED',
        `获取模型列表失败（HTTP ${response.status}）；也可以手动填写模型名。`,
        response.status,
      )
    }
    const text = await response.text()
    if (text.length > 512 * 1024)
      throw new AiUpstreamError('AI_UPSTREAM_TOO_LARGE', '模型列表响应过大。')
    let parsed: { data?: unknown; models?: unknown }
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new AiUpstreamError(
        'AI_UPSTREAM_FORMAT',
        '模型列表响应不是合法 JSON；可以手动填写模型名。',
      )
    }
    const rows = Array.isArray(parsed?.data)
      ? parsed.data
      : Array.isArray(parsed?.models)
        ? parsed.models
        : []
    const models: string[] = []
    const seen = new Set<string>()
    for (const row of rows) {
      const id =
        typeof row === 'string'
          ? row
          : row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string'
            ? (row as { id: string }).id
            : null
      if (!id) continue
      const trimmed = id.trim()
      if (!trimmed || trimmed.length > 120 || seen.has(trimmed)) continue
      seen.add(trimmed)
      models.push(trimmed)
      if (models.length >= AI_LIMITS.maxModels) break
    }
    return models
  } finally {
    clearTimeout(timer)
    caller?.removeEventListener('abort', onCallerAbort)
  }
}
