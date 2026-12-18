import { APP_VERSION } from '../version'

export const DEFAULT_UPDATE_REPOSITORY = 'yihannangua/mindme'
export const UPDATE_CACHE_KEY = 'mindme.update.v1'
export const UPDATE_SETTINGS_KEY = 'mindme.update.settings.v1'
export const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000
export const UPDATE_MIN_INTERVAL_MS = 10 * 60 * 1000
export const UPDATE_FAILURE_BACKOFF_MS = 60 * 60 * 1000
export const UPDATE_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 8000

export interface ReleaseInfo {
  repository: string
  version: string
  tag: string
  url: string
  name?: string
  publishedAt?: string
}

export type UpdateCheckStatus = 'updated' | 'current' | 'error' | 'disabled' | 'offline'

export interface UpdateCheckResult {
  status: UpdateCheckStatus
  release?: ReleaseInfo | null
  error?: string
}

export interface UpdateSnapshot {
  latest: ReleaseInfo | null
  checking: boolean
  lastChecked: number | null
  error: string | null
  featureEnabled: boolean
  autoCheck: boolean
}

interface CachedRelease {
  repository: string
  release: ReleaseInfo
  checkedAt: number
}

export interface UpdateMonitorOptions {
  currentVersion?: string
  repository?: string
  fetchImpl?: typeof fetch
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  now?: () => number
  /** 兼容旧测试参数；等同 featureEnabled。 */
  enabled?: boolean
  featureEnabled?: boolean
  autoCheck?: boolean
  timeoutMs?: number
  cacheTtlMs?: number
  minIntervalMs?: number
  failureBackoffMs?: number
  pollIntervalMs?: number
}

const defaultStorage = (): Pick<Storage, 'getItem' | 'setItem'> | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

const defaultFetch = (): typeof fetch => globalThis.fetch.bind(globalThis)

const configuredEnv = () =>
  import.meta.env as ImportMetaEnv & {
    readonly VITE_UPDATE_CHECK?: string
    readonly VITE_UPDATE_REPOSITORY?: string
  }

export function normalizeRepository(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_UPDATE_REPOSITORY
  const repository = value.trim()
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
    ? repository
    : DEFAULT_UPDATE_REPOSITORY
}

export function autoUpdateCheckEnabled(): boolean {
  const env = configuredEnv()
  if (env.VITE_UPDATE_CHECK === 'false') return false
  if (env.VITE_UPDATE_CHECK === 'true') return true
  return env.PROD === true
}

export function updateFeatureEnabled(): boolean {
  return configuredEnv().VITE_UPDATE_CHECK !== 'false'
}

export function readAutoCheckPreference(storage: Pick<Storage, 'getItem'> | null): boolean | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(UPDATE_SETTINGS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { version?: unknown; autoCheck?: unknown } | null
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.autoCheck !== 'boolean'
    )
      return null
    return parsed.autoCheck
  } catch {
    return null
  }
}

export function writeAutoCheckPreference(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null,
  autoCheck: boolean,
) {
  if (!storage) return
  try {
    storage.setItem(UPDATE_SETTINGS_KEY, JSON.stringify({ version: 1, autoCheck }))
  } catch {
    // 浏览器存储不可用时仅保留本次页面状态，不影响手动检测。
  }
}

export function parseVersion(
  value: string,
): { major: number; minor: number; patch: number } | null {
  if (typeof value !== 'string') return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim())
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

export function compareVersions(a: string, b: string): number | null {
  const left = parseVersion(a),
    right = parseVersion(b)
  if (!left || !right) return null
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  return left.patch - right.patch
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const comparison = compareVersions(candidate, current)
  return comparison !== null && comparison > 0
}

export function releaseUrl(repository: string, tag: string): string {
  return `https://github.com/${repository}/releases/tag/${encodeURIComponent(tag)}`
}

export function repositoryUrl(repository: string): string {
  return `https://github.com/${repository}`
}

function isAllowedReleaseUrl(value: unknown, repository: string): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      url.hostname === 'github.com' &&
      url.pathname.startsWith(`/${repository}/releases/`)
    )
  } catch {
    return false
  }
}

function normalizeRelease(value: unknown, repository: string): ReleaseInfo | null {
  if (!value || typeof value !== 'object') return null
  const release = value as Record<string, unknown>
  if (typeof release.version !== 'string' || typeof release.tag !== 'string') return null
  if (!isAllowedReleaseUrl(release.url, repository)) return null
  if (typeof release.repository !== 'string' || release.repository !== repository) return null
  const version = parseVersion(release.tag)
  if (!version) return null
  const normalizedVersion = `${version.major}.${version.minor}.${version.patch}`
  if (release.version !== normalizedVersion) return null
  return {
    repository,
    version: normalizedVersion,
    tag: release.tag,
    url: release.url,
    ...(typeof release.name === 'string' && release.name.trim()
      ? { name: release.name.trim().slice(0, 200) }
      : {}),
    ...(typeof release.publishedAt === 'string' && !Number.isNaN(Date.parse(release.publishedAt))
      ? { publishedAt: release.publishedAt }
      : {}),
  }
}

export function parseLatestRelease(
  value: unknown,
  repository = normalizeRepository(configuredEnv().VITE_UPDATE_REPOSITORY),
): ReleaseInfo | null {
  if (!value || typeof value !== 'object') return null
  const body = value as Record<string, unknown>
  if (body.draft === true || body.prerelease === true) return null
  if (typeof body.tag_name !== 'string') return null
  const version = parseVersion(body.tag_name)
  if (!version) return null
  const normalizedVersion = `${version.major}.${version.minor}.${version.patch}`
  const tag = body.tag_name.trim().startsWith('v')
    ? body.tag_name.trim()
    : `v${body.tag_name.trim()}`
  const url = body.html_url === undefined ? releaseUrl(repository, tag) : body.html_url
  if (!isAllowedReleaseUrl(url, repository)) return null
  return normalizeRelease(
    {
      repository,
      version: normalizedVersion,
      tag,
      url,
      ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name } : {}),
      ...(typeof body.published_at === 'string' && !Number.isNaN(Date.parse(body.published_at))
        ? { publishedAt: body.published_at }
        : {}),
    },
    repository,
  )
}

export function apiUrl(repository: string): string {
  return `https://api.github.com/repos/${repository}/releases/latest`
}

export function readCachedRelease(
  storage: Pick<Storage, 'getItem'> | null,
  repository: string,
  now: number,
  cacheTtlMs: number,
): CachedRelease | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(UPDATE_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || parsed.repository !== repository || typeof parsed.checkedAt !== 'number')
      return null
    if (!Number.isFinite(parsed.checkedAt) || parsed.checkedAt <= 0) return null
    if (now - parsed.checkedAt > cacheTtlMs) return null
    const release = normalizeRelease(parsed.release, repository)
    if (!release) return null
    return { repository, release, checkedAt: parsed.checkedAt }
  } catch {
    return null
  }
}

export function writeCachedRelease(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null,
  release: ReleaseInfo,
  checkedAt: number,
) {
  if (!storage) return
  try {
    storage.setItem(
      UPDATE_CACHE_KEY,
      JSON.stringify({ repository: release.repository, release, checkedAt }),
    )
  } catch {
    // 浏览器存储不可用或配额不足时不影响更新检查。
  }
}

export async function checkServerVersion(
  fetchImpl: typeof fetch = defaultFetch(),
  timeoutMs = 5000,
): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl('/api/health', {
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok) return null
    const data = (await response.json()) as { version?: unknown }
    return typeof data?.version === 'string' ? data.version : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export class UpdateMonitor {
  private readonly currentVersion: string
  private readonly repository: string
  private readonly fetchImpl: typeof fetch
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null
  private readonly now: () => number
  private readonly featureEnabled: boolean
  private autoCheck: boolean
  private readonly timeoutMs: number
  private readonly cacheTtlMs: number
  private readonly minIntervalMs: number
  private readonly failureBackoffMs: number
  private readonly pollIntervalMs: number
  private readonly listeners = new Set<() => void>()
  private state: UpdateSnapshot = {
    latest: null,
    checking: false,
    lastChecked: null,
    error: null,
    featureEnabled: true,
    autoCheck: false,
  }
  private started = false
  private timer: ReturnType<typeof setInterval> | null = null
  private autoAttached = false
  private inFlight: Promise<UpdateCheckResult> | null = null
  private lastAttempt = 0
  private lastFailure = 0

  constructor(options: UpdateMonitorOptions = {}) {
    const env = configuredEnv()
    this.currentVersion = options.currentVersion ?? APP_VERSION
    this.repository = normalizeRepository(
      options.repository ?? env.VITE_UPDATE_REPOSITORY ?? DEFAULT_UPDATE_REPOSITORY,
    )
    this.fetchImpl = options.fetchImpl ?? defaultFetch()
    this.storage = options.storage === undefined ? defaultStorage() : options.storage
    this.now = options.now ?? (() => Date.now())
    this.featureEnabled = options.featureEnabled ?? options.enabled ?? updateFeatureEnabled()
    const savedAutoCheck = readAutoCheckPreference(this.storage)
    this.autoCheck = this.featureEnabled
      ? (options.autoCheck ?? savedAutoCheck ?? autoUpdateCheckEnabled())
      : false
    this.state = {
      ...this.state,
      featureEnabled: this.featureEnabled,
      autoCheck: this.autoCheck,
    }
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
    this.cacheTtlMs = options.cacheTtlMs ?? UPDATE_CACHE_TTL_MS
    this.minIntervalMs = options.minIntervalMs ?? UPDATE_MIN_INTERVAL_MS
    this.failureBackoffMs = options.failureBackoffMs ?? UPDATE_FAILURE_BACKOFF_MS
    this.pollIntervalMs = options.pollIntervalMs ?? UPDATE_POLL_INTERVAL_MS
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = () => this.state

  private emit(patch: Partial<UpdateSnapshot>) {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  private restoreCache() {
    const cached = readCachedRelease(this.storage, this.repository, this.now(), this.cacheTtlMs)
    if (cached && (!this.state.latest || cached.checkedAt >= (this.state.lastChecked ?? 0)))
      this.emit({ latest: cached.release, lastChecked: cached.checkedAt })
    return cached
  }

  private attachAuto() {
    if (this.autoAttached || !this.started || !this.featureEnabled || !this.autoCheck) return
    if (typeof window !== 'undefined') window.addEventListener('online', this.handleOnline)
    if (typeof document !== 'undefined')
      document.addEventListener('visibilitychange', this.handleVisibility)
    this.timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden')
        void this.check()
    }, this.pollIntervalMs)
    this.autoAttached = true
  }

  private detachAuto() {
    if (!this.autoAttached) return
    if (typeof window !== 'undefined') window.removeEventListener('online', this.handleOnline)
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', this.handleVisibility)
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.autoAttached = false
  }

  start() {
    if (this.started) return
    this.started = true
    if (!this.featureEnabled) return
    this.restoreCache()
    if (!this.autoCheck) return
    this.attachAuto()
    void this.check()
  }

  stop() {
    if (!this.started) return
    this.started = false
    this.detachAuto()
  }

  setAutoCheck(value: boolean) {
    if (!this.featureEnabled || this.autoCheck === value) return
    this.autoCheck = value
    writeAutoCheckPreference(this.storage, value)
    this.emit({ autoCheck: value })
    if (!this.started) return
    if (value) {
      this.attachAuto()
      void this.check()
    } else this.detachAuto()
  }

  private handleOnline = () => {
    void this.check()
  }

  private handleVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') void this.check()
  }

  async check(force = false): Promise<UpdateCheckResult> {
    if (!this.featureEnabled) return { status: 'disabled', release: this.state.latest }
    if (this.inFlight) return this.inFlight
    const now = this.now()
    const cached = this.restoreCache()
    const currentResult = (release: ReleaseInfo | null): UpdateCheckResult => ({
      status:
        release && isNewerVersion(release.version, this.currentVersion) ? 'updated' : 'current',
      release,
    })
    if (!force && cached && now - cached.checkedAt < this.cacheTtlMs)
      return currentResult(cached.release)
    if (!force && this.lastAttempt && now - this.lastAttempt < this.minIntervalMs)
      return currentResult(this.state.latest)
    if (!force && this.lastFailure && now - this.lastFailure < this.failureBackoffMs)
      return currentResult(this.state.latest)
    if (typeof navigator !== 'undefined' && navigator.onLine === false)
      return { status: 'offline', release: this.state.latest }
    this.lastAttempt = now
    this.emit({ checking: true, error: null })
    this.inFlight = this.fetchAndUpdate().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private async fetchAndUpdate(): Promise<UpdateCheckResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchImpl(apiUrl(this.repository), {
        headers: { Accept: 'application/vnd.github+json' },
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`GitHub Release 请求失败（${response.status}）`)
      const release = parseLatestRelease(await response.json(), this.repository)
      if (!release) throw new Error('GitHub Release 响应格式不合法')
      const checkedAt = this.now()
      this.lastFailure = 0
      writeCachedRelease(this.storage, release, checkedAt)
      this.emit({ latest: release, checking: false, lastChecked: checkedAt, error: null })
      return {
        status: isNewerVersion(release.version, this.currentVersion) ? 'updated' : 'current',
        release,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '更新检查失败'
      this.lastFailure = this.now()
      this.emit({ checking: false, error: message })
      return { status: 'error', error: message, release: this.state.latest }
    } finally {
      clearTimeout(timer)
    }
  }

  get currentVersionName() {
    return this.currentVersion
  }

  get repositoryName() {
    return this.repository
  }
}

export const updateMonitor = new UpdateMonitor()

export function hasAvailableUpdate(
  snapshot: Pick<UpdateSnapshot, 'latest'> & Partial<Pick<UpdateSnapshot, 'featureEnabled'>>,
  currentVersion = APP_VERSION,
) {
  return (
    snapshot.featureEnabled !== false &&
    !!snapshot.latest &&
    isNewerVersion(snapshot.latest.version, currentVersion)
  )
}
