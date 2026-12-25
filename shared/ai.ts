/**
 * AI 助手的服务端与浏览器共享类型、边界与模型能力表。
 * M1：模型连接、上下文选择与流式只读问答；M2：提案写入与五类三档授权。
 */

export const AI_LIMITS = {
  name: 60,
  baseUrl: 500,
  apiKey: 500,
  model: 120,
  /** 历史对话最多条数（含本轮用户消息）。 */
  messages: 60,
  messageChars: 20000,
  /** 单条 assistant 思考内容 reasoning_content 的字符上限。 */
  reasoningContentChars: 300000,
  /** 历史对话正文字符上限（含 reasoning_content）。 */
  historyChars: 800000,
  /** 选择描述里节点 id 的数量上限（不是展开后的节点数）。 */
  selectionIds: 500,
  /** 单次上下文正文的字符硬上限，避免超大图请求占用过多服务端内存。 */
  contextChars: 300000,
  /** 单次上下文展开后的节点硬上限。 */
  contextNodes: 50000,
  /** 已确认能力的 DeepSeek 模型允许的单次最大输出 tokens（对齐官方 384K；具体设置项在 M3 实现）。 */
  maxOutputTokens: 384000,
  /** 未知能力模型保持保守的单次最大输出，避免把 32K 上下文窗口全部算作输出。 */
  unknownMaxOutputTokens: 4096,
  /** 流式 SSE 原始字节的保守预留：按每个最大输出 token 计（含 JSON 外壳/分片开销）。 */
  responseBytesPerOutputToken: 1024,
  /** 没有能力表时的保守上下文窗口与安全余量。 */
  defaultContextWindow: 32768,
  safetyTokens: 512,
  /** 为AI 助手系统说明（规则/格式/M2 写入工具说明）预留的估算 tokens。 */
  systemPromptReserveTokens: 4096,
  /** 上游流式响应累计读取字节上限。 */
  maxResponseBytes: 2 * 1024 * 1024,
  /** 连接/首字节等待上限（收到响应头前）。 */
  firstByteTimeoutMs: 30000,
  /** 两次上游数据之间的最长等待。 */
  idleTimeoutMs: 60000,
  /** 一轮上游请求的总时长上限。 */
  totalTimeoutMs: 180000,
  /** 上游错误响应正文最多读取的字节数。 */
  maxErrorBytes: 16 * 1024,
  /** 模型列表最多保留的条目数。 */
  maxModels: 500,
  /** 附件：所有用户消息累计最多附件数。 */
  attachments: 6,
  /** 单个文本附件提取后的字符上限。 */
  attachmentTextChars: 100000,
  /** 所有文本附件提取后的总字符上限。 */
  attachmentTextTotalChars: 200000,
  /** 所有用户消息累计图片数上限。 */
  attachmentImageCount: 4,
  /** 单张图片原始字节上限（5 MiB）。 */
  attachmentImageBytes: 5 * 1024 * 1024,
  /** 所有图片原始字节合计上限（12 MiB）。 */
  attachmentImageTotalBytes: 12 * 1024 * 1024,
  /** 每张图片按供应商上限估算的 token（DeepSeek 文档：每张最多 1024）。 */
  attachmentImageTokens: 1024,
  /** /api/ai/turns 请求体（含 base64 图片）上限。 */
  turnBodyBytes: 24 * 1024 * 1024,
  /** Word/Excel 原始 .docx/.xlsx 文件大小上限（解析后文本仍受 attachmentTextChars 限制）。 */
  attachmentOfficeBytes: 10 * 1024 * 1024,
  /** 模型工具调用参数累计字节上限，防止异常响应占用过多内存。 */
  writeToolArgsBytes: 256 * 1024,
} as const

/** 选择描述：客户端只传节点 id 与开关，正文由服务端按已同步 state 重新构建。 */
export interface AiContextSelection {
  mapId: string
  primaryNodeIds: string[]
  includeAncestors: boolean
  extraNodeIds: string[]
  includeWholeMap: boolean
}

export interface AiContextPreview {
  mapId: string
  mapTitle: string
  seq: number
  /** 实际将发送的节点数与正文字符数（截断后）。 */
  nodeCount: number
  charCount: number
  /** 选择范围原本包含的节点数/字符数（未截断前）。 */
  totalNodes: number
  totalChars: number
  omittedNodes: number
  omittedChars: number
  truncated: boolean
  includesWholeMap: boolean
  estimatedContextTokens: number
  budgetTokens: number
  contextWindow: number
  contextWindowKnown: boolean
  maxOutputTokens: number
  /** 传入的 expectedSeq 已经落后于服务器当前修订号；预览基于最新内容。 */
  stale: boolean
}

export interface AiProviderView {
  id: string
  name: string
  baseUrl: string
  /** 只显示尾号提示，永远没有完整密钥。 */
  keyHint: string
  defaultModel: string
  models: string[]
  modelsFetchedAt: number | null
  createdAt: number
  updatedAt: number
  isDefault: boolean
  hasKey: boolean
}

export const AI_WRITE_OPERATIONS = ['text', 'add', 'delete', 'move', 'marker'] as const
export type AiWriteOperation = (typeof AI_WRITE_OPERATIONS)[number]
export type AiWriteMode = 'off' | 'confirm' | 'auto'
export type AiWritePolicy = Record<AiWriteOperation, AiWriteMode>

export interface AiWriteLimits {
  /** 单次自动写入最多影响的节点数。 */
  singleNodes: number
  /** 每个自然日（Asia/Shanghai）自动写入累计最多影响的节点数。 */
  dailyNodes: number
}

export const AI_WRITE_DEFAULT_LIMITS: AiWriteLimits = { singleNodes: 500, dailyNodes: 1000 }
export const AI_WRITE_DEFAULT_POLICY: AiWritePolicy = {
  text: 'confirm',
  add: 'confirm',
  delete: 'confirm',
  move: 'confirm',
  marker: 'confirm',
}
export const AI_WRITE_OPERATION_LABELS: Record<AiWriteOperation, string> = {
  text: '修改文字',
  add: '新增节点',
  delete: '删除节点',
  move: '移动节点',
  marker: '设置图标',
}
export const AI_WRITE_MODE_LABELS: Record<AiWriteMode, string> = {
  off: '不允许',
  confirm: '需确认',
  auto: '自动应用',
}

export type AiProposalStatus =
  'pending' | 'applying' | 'applied' | 'denied' | 'expired' | 'conflict'

/** 提案操作的服务端归一化只读视图；index 对应服务端 ops 数组下标。 */
export interface AiProposalOpView {
  index: number
  type: AiWriteOperation
  /** 修改/删除/移动/图标：目标节点完整路径；新增：父节点路径。 */
  path: string
  before?: string
  text?: string
  subtreeCount?: number
  targetParentPath?: string
  targetIndex?: number
  category?: string
  categoryLabel?: string
  value?: string | null
  beforeValue?: string | null
  valueLabel?: string | null
  beforeValueLabel?: string | null
  /** 新增节点深度（根为 1），仅用于缩进展示。 */
  depth?: number
}

export interface AiProposalView {
  id: string
  mapId: string
  mapTitle: string
  summary: string
  ops: AiProposalOpView[]
  status: AiProposalStatus
  createdAt: number
  expiresAt: number
  decidedAt: number | null
  appliedRevision: number | null
  conflictReason: string | null
  affectedNodes: number
  kinds: AiWriteOperation[]
  version: number
}

export interface AiWriteUsageView {
  day: string
  usedNodes: number
}

export interface AiSettingsView {
  /** 服务器正确配置了 MINDME_AI_ENCRYPTION_KEY 才为 true；否则AI 助手不可用。 */
  configured: boolean
  unavailableReason: string | null
  providers: AiProviderView[]
  defaultProviderId: string | null
  defaultModel: string | null
  encryptionKeyHintRequired: string
  writePolicy: AiWritePolicy
  writeLimits: AiWriteLimits
  writeUsage: AiWriteUsageView
  usageLimits: AiUsageLimits
  usage: AiUsageSummaryView
}

export interface AiAttachment {
  /** 显示用文件名（不含路径）。 */
  name: string
  /** text：已提取的文字；image：data:<mime>;base64,... */
  kind: 'text' | 'image'
  mime: string
  data: string
  /** 原始文件字节数，仅用于界面展示。 */
  bytes?: number
}

export interface AiChatMessage {
  role: 'user' | 'assistant'
  content: string
  /** 仅 assistant 消息可带：思考模式返回的 reasoning_content；带 tools 时 DeepSeek 要求历史回传。 */
  reasoningContent?: string
  /** 仅 user 消息可带附件；M1 中随页面内存对话保留，下一轮会一并作为历史发送。 */
  attachments?: AiAttachment[]
}

export interface AiTurnRequest {
  requestId: string
  /** 页面内存对话 id，仅用于提案/审计归属。 */
  conversationId?: string | null
  providerId?: string
  model?: string
  thinkingEffort?: string
  /** 此前对话 + 本轮用户消息；最后一条必须是 user。 */
  messages: AiChatMessage[]
  /** null 表示独立对话，不读取任何脑图节点。 */
  context: AiContextSelection | null
  expectedSeq: number | null
  allowTruncated?: boolean
}

export interface AiUsageView {
  inputTokens: number | null
  outputTokens: number | null
  /** 上游没有返回 usage 时为 false，绝不当成 0。 */
  known: boolean
}

export interface AiMessageContextView {
  mapId: string | null
  seq: number | null
  nodeCount: number
  truncated: boolean
  nodeAliases?: Record<string, string>
}

/** 持久化到 IndexedDB 与服务器的消息；字段与 AiPanel 的 ChatItem 一致。 */
export interface AiConversationMessage {
  id: string
  /** 服务器分配的对话内顺序号（0 起）；随同步返回，本地未保存的临时消息可缺省。 */
  seq?: number
  role: 'user' | 'assistant'
  content: string
  status: 'streaming' | 'complete' | 'interrupted' | 'error'
  createdAt?: number
  attachments?: AiAttachment[]
  proposals?: AiProposalView[]
  writeNotice?: string
  reasoningContent?: string
  startedAt?: number
  durationMs?: number
  model?: string
  thinkingEffort?: string
  usage?: AiUsageView | null
  context?: AiMessageContextView
  /** 固定：自动压缩时优先保留，原文计入占用。 */
  pinned?: boolean
  /** 自动压缩生成的摘要消息（role 仍为 assistant），列出它覆盖的原消息 id。 */
  summaryOf?: string[]
}

export interface AiConversationView {
  id: string
  title: string
  mapId: string | null
  mode: 'map' | 'independent'
  draft: AiContextSelection | null
  messages: AiConversationMessage[]
  createdAt: number
  updatedAt: number
  archivedAt: number | null
  deletedAt: number | null
  rev: number
}

/** /api/ai/sync 的响应；conversations 包含已删除记录（deletedAt 非空）作为墓碑。 */
export interface AiConversationSyncResponse {
  rev: number
  conversations: AiConversationView[]
}

/** 对话的轻量元数据：增量同步/保存时不携带完整消息。 */
export type AiConversationMetaView = Omit<AiConversationView, 'messages'>

/** `syncDeltas` 的条目：full=true 时 messages 是整份消息，否则只包含 rev 之后变化的消息。 */
export interface AiConversationSyncDeltaItem extends AiConversationMetaView {
  full: boolean
  messages: AiConversationMessage[]
}

export interface AiConversationSyncDeltaResponse {
  rev: number
  conversations: AiConversationSyncDeltaItem[]
}

/** 只提交变化消息；删除/重排/新建仍走完整快照保存。 */
export interface AiConversationDeltaRequest {
  baseRev: number
  title: string
  mapId: string | null
  mode: 'map' | 'independent'
  draft: AiContextSelection | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
  upsertMessages: AiConversationMessage[]
}

export interface AiConversationDeltaResponse {
  conversation: AiConversationMetaView
  messages: AiConversationMessage[]
}

export interface AiUsageLimits {
  dailyCalls: number
  maxOutputTokens: number
  /** 用量历史保留天数；0 表示永久保留。 */
  historyDays: number
}

/** 默认每日调用 100 次；单次最大输出默认对齐已确认模型的 384K（不回退到 4096）。 */
export const AI_USAGE_DEFAULT_LIMITS: AiUsageLimits = {
  dailyCalls: 100,
  maxOutputTokens: 384000,
  historyDays: 180,
}

export interface AiUsageRecordView {
  at: number
  providerId: string | null
  model: string
  conversationId: string | null
  inputTokens: number | null
  outputTokens: number | null
  known: boolean
  ok: boolean
  durationMs: number
}

export interface AiUsageSummaryView {
  day: string
  calls: number
  dailyCallLimit: number
  inputTokens: number | null
  outputTokens: number | null
  unknownCalls: number
  recent: AiUsageRecordView[]
}

/** 完整用量历史条目（含服务端标识、自然日、类型与请求标识）。 */
export interface AiUsageHistoryRecordView extends AiUsageRecordView {
  id: string
  day: string
  kind: string
  requestId: string
}

export interface AiUsageHistoryView {
  records: AiUsageHistoryRecordView[]
  total: number
  limit: number
  offset: number
}

export interface AiUsageClearResult {
  removed: number
  usage: AiUsageSummaryView
}

/** 流式开始时发送的上下文元数据（独立对话没有脑图上下文）。 */
export interface AiContextEvent {
  type: 'context'
  /** 内部别名 → 节点文字，仅用于把回答里的 [n1] 显示成【节点名】；不要向用户展示编号。 */
  nodeAliases: Record<string, string>
  mapId: string | null
  mapTitle: string | null
  seq: number | null
  nodeCount: number
  charCount: number
  totalNodes: number
  totalChars: number
  omittedNodes: number
  omittedChars: number
  truncated: boolean
  includesWholeMap: boolean
  estimatedContextTokens: number
  budgetTokens: number
  contextWindow: number
  contextWindowKnown: boolean
  maxOutputTokens: number
}

export type AiSseEvent =
  | AiContextEvent
  | { type: 'reasoning'; text: string }
  | { type: 'token'; text: string }
  | ({ type: 'usage' } & AiUsageView)
  | { type: 'proposal'; proposal: AiProposalView }
  | { type: 'proposal_rejected'; code: string; message: string }
  | { type: 'message'; status: 'complete' | 'interrupted' | 'error' }
  | { type: 'done'; status: 'complete' | 'interrupted' | 'error' }
  | { type: 'error'; code: string; message: string }

export type AiThinkingParameter = 'reasoning_effort'

export interface AiModelCapability {
  contextWindow: number
  maxOutput: number
  thinking?: {
    parameter: AiThinkingParameter
    values: readonly string[]
    source: string
    verifiedAt: string
  }
  /** 已由供应商文档确认支持图片输入才为 true；未知模型可由上游决定。 */
  vision?: boolean
}

const DEEPSEEK_THINKING_SOURCE = 'https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/'
const DEEPSEEK_PRICING_SOURCE = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/'
const DEEPSEEK_VISION_SOURCE = 'https://api-docs.deepseek.com/zh-cn/guides/vision/'

/**
 * 只收录已由供应商公开文档确认的模型能力。未知模型不给思考深度选项，也不发送该参数。
 * DeepSeek 官方文档：deepseek-flash / deepseek-v4-pro，上下文 1M，输出最大 384K；
 * 思考强度用 reasoning_effort，取值为 low / high / max（文档映射表确认）。
 */
const DEEPSEEK_CAPABILITIES: Record<string, AiModelCapability> = {
  'deepseek-flash': {
    contextWindow: 1_000_000,
    maxOutput: 384_000,
    thinking: {
      parameter: 'reasoning_effort',
      values: ['low', 'high', 'max'],
      source: DEEPSEEK_THINKING_SOURCE,
      verifiedAt: '2026-12-23',
    },
    vision: true,
  },
  'deepseek-v4-pro': {
    contextWindow: 1_000_000,
    maxOutput: 384_000,
    thinking: {
      parameter: 'reasoning_effort',
      values: ['low', 'high', 'max'],
      source: DEEPSEEK_THINKING_SOURCE,
      verifiedAt: '2026-12-23',
    },
  },
}

export const AI_CAPABILITY_SOURCES = {
  deepseekThinking: DEEPSEEK_THINKING_SOURCE,
  deepseekPricing: DEEPSEEK_PRICING_SOURCE,
  deepseekVision: DEEPSEEK_VISION_SOURCE,
} as const

/** 能力表按「官方接口主机 + 精确模型名」匹配；代理/未知连接一律视为未知。 */
export function aiModelCapability(baseUrl: string, model: string): AiModelCapability | null {
  let host = ''
  try {
    host = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return null
  }
  if (host !== 'api.deepseek.com') return null
  return DEEPSEEK_CAPABILITIES[model.trim()] ?? null
}

/** 当前模型可选的思考深度值；空数组表示不支持（界面只显示「跟随模型」或整个下拉隐藏）。 */
export function aiThinkingValues(baseUrl: string, model: string): readonly string[] {
  return aiModelCapability(baseUrl, model)?.thinking?.values ?? []
}

export function aiThinkingLabel(value: string): string {
  switch (value) {
    case 'low':
      return '低'
    case 'high':
      return '高'
    case 'max':
      return '最高'
    default:
      return value
  }
}

export function aiIsThinkingSupported(
  baseUrl: string,
  model: string,
  effort: string | undefined,
): boolean {
  if (!effort) return true
  return aiThinkingValues(baseUrl, model).includes(effort)
}

/** 上下文窗口与最大输出；未知模型使用保守默认并标记为未知。 */
export function aiTokenBudget(baseUrl: string, model: string) {
  const capability = aiModelCapability(baseUrl, model)
  const contextWindow = capability?.contextWindow ?? AI_LIMITS.defaultContextWindow
  const contextWindowKnown = !!capability
  const maxOutputTokens = capability ? capability.maxOutput : AI_LIMITS.unknownMaxOutputTokens
  return {
    contextWindow,
    contextWindowKnown,
    maxOutputTokens,
    budgetTokens: Math.max(512, contextWindow - maxOutputTokens - AI_LIMITS.safetyTokens),
  }
}

/**
 * 没有可靠 tokenizer 时的保守估算：CJK 与全角标点按 1 token/字符，
 * 其余 ASCII 等按 0.35 token/字符并向上取整；只用于预算与展示「估算」。
 */
/** 根据本次允许的最大输出 tokens 计算流式响应原始字节的安全上限（防失控，不限制实际 token 生成）。 */
export function aiMaxResponseBytes(maxOutputTokens: number): number {
  return Math.max(
    AI_LIMITS.maxResponseBytes,
    maxOutputTokens * AI_LIMITS.responseBytesPerOutputToken,
  )
}

export function estimateTextTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (code >= 0x2e80) cjk++
    else other++
  }
  return Math.ceil(cjk + other * 0.35)
}

export function estimateMessagesTokens(messages: AiChatMessage[]): number {
  let tokens = 16
  for (const message of messages) tokens += estimateTextTokens(message.content) + 8
  return tokens
}
