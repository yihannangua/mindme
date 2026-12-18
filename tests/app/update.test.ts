import { describe, expect, it, vi } from 'vitest'
import {
  autoUpdateCheckEnabled,
  checkServerVersion,
  compareVersions,
  DEFAULT_UPDATE_REPOSITORY,
  hasAvailableUpdate,
  isNewerVersion,
  parseLatestRelease,
  parseVersion,
  readAutoCheckPreference,
  UPDATE_CACHE_KEY,
  UPDATE_SETTINGS_KEY,
  updateFeatureEnabled,
  UpdateMonitor,
  writeAutoCheckPreference,
} from '../../src/app/update'

const releaseBody = {
  tag_name: 'v1.0.1',
  name: 'v1.0.1 — 更新',
  html_url: 'https://github.com/yihannangua/mindme/releases/tag/v1.0.1',
  published_at: '2026-12-18T00:00:00Z',
  draft: false,
  prerelease: false,
}

const jsonResponse = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value)
    },
  }
}

describe('版本解析与比较', () => {
  it('解析并比较语义版本，兼容 v 前缀', () => {
    expect(parseVersion('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 })
    expect(parseVersion('1.0')).toBeNull()
    expect(parseVersion('1.0.0-beta')).toBeNull()
    expect(compareVersions('v1.0.1', '1.0.0')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0', 'v1.0.0')).toBe(0)
    expect(compareVersions('1.0.0', '1.1.0')).toBeLessThan(0)
    expect(compareVersions('invalid', '1.0.0')).toBeNull()
    expect(isNewerVersion('v1.0.1', '1.0.0')).toBe(true)
    expect(isNewerVersion('1.0.0', '1.0.0')).toBe(false)
    expect(isNewerVersion('0.9.9', '1.0.0')).toBe(false)
  })

  it('解析 GitHub Release，过滤草稿、预发布和非法地址', () => {
    expect(parseLatestRelease(releaseBody, DEFAULT_UPDATE_REPOSITORY)).toEqual({
      repository: 'yihannangua/mindme',
      version: '1.0.1',
      tag: 'v1.0.1',
      url: releaseBody.html_url,
      name: releaseBody.name,
      publishedAt: releaseBody.published_at,
    })
    expect(parseLatestRelease({ ...releaseBody, draft: true })).toBeNull()
    expect(parseLatestRelease({ ...releaseBody, prerelease: true })).toBeNull()
    expect(
      parseLatestRelease(
        { ...releaseBody, html_url: 'https://evil.example/releases/tag/v1.0.1' },
        DEFAULT_UPDATE_REPOSITORY,
      ),
    ).toBeNull()
    expect(
      parseLatestRelease(
        {
          ...releaseBody,
          tag_name: 'v1.0.0-alpha',
          html_url: 'https://github.com/yihannangua/mindme/releases/tag/v1.0.0-alpha',
        },
        DEFAULT_UPDATE_REPOSITORY,
      ),
    ).toBeNull()
    expect(
      parseLatestRelease({ ...releaseBody, html_url: undefined }, DEFAULT_UPDATE_REPOSITORY)?.url,
    ).toBe('https://github.com/yihannangua/mindme/releases/tag/v1.0.1')
  })
})

describe('UpdateMonitor', () => {
  it('发现更高版本并写入缓存，缓存有效期内不重复请求', async () => {
    let now = 100000
    const storage = memoryStorage()
    const fetchImpl = vi.fn(async () => jsonResponse(releaseBody))
    const monitor = new UpdateMonitor({
      currentVersion: '1.0.0',
      repository: DEFAULT_UPDATE_REPOSITORY,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
      now: () => now,
      enabled: true,
      timeoutMs: 100,
    })
    await monitor.check(true)
    expect(monitor.getSnapshot().latest?.version).toBe('1.0.1')
    expect(monitor.getSnapshot().checking).toBe(false)
    expect(monitor.getSnapshot().lastChecked).toBe(now)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    const nextFetch = vi.fn(async () => jsonResponse(releaseBody))
    now += 500
    const restored = new UpdateMonitor({
      currentVersion: '1.0.0',
      repository: DEFAULT_UPDATE_REPOSITORY,
      fetchImpl: nextFetch as unknown as typeof fetch,
      storage,
      now: () => now,
      enabled: true,
      cacheTtlMs: 1000,
      timeoutMs: 100,
    })
    await restored.check()
    expect(restored.getSnapshot().latest?.version).toBe('1.0.1')
    expect(nextFetch).not.toHaveBeenCalled()

    now += 2000
    await restored.check()
    expect(nextFetch).toHaveBeenCalledTimes(1)
  })

  it('请求失败静默记录错误并在退避后重试', async () => {
    let now = 200000
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'rate limit' }, 429))
    const monitor = new UpdateMonitor({
      currentVersion: '1.0.0',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: memoryStorage(),
      now: () => now,
      enabled: true,
      minIntervalMs: 100,
      failureBackoffMs: 500,
      timeoutMs: 100,
    })
    await monitor.check(true)
    expect(monitor.getSnapshot().checking).toBe(false)
    expect(monitor.getSnapshot().latest).toBeNull()
    expect(monitor.getSnapshot().error).toContain('429')
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += 200
    await monitor.check()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += 400
    await monitor.check()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('请求超时后恢复可用状态', async () => {
    const fetchImpl = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    const monitor = new UpdateMonitor({
      currentVersion: '1.0.0',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: memoryStorage(),
      enabled: true,
      timeoutMs: 10,
    })
    await monitor.check(true)
    expect(monitor.getSnapshot().checking).toBe(false)
    expect(monitor.getSnapshot().latest).toBeNull()
    expect(monitor.getSnapshot().error).toBeTruthy()
  })

  it('同源健康接口返回版本，异常时静默为空', async () => {
    const okFetch = vi.fn(async () => jsonResponse({ version: '1.0.1', ok: true }))
    await expect(checkServerVersion(okFetch as unknown as typeof fetch)).resolves.toBe('1.0.1')
    const failFetch = vi.fn(async () => jsonResponse({}, 404))
    await expect(checkServerVersion(failFetch as unknown as typeof fetch)).resolves.toBeNull()
    const networkError = vi.fn(async () => {
      throw new Error('offline')
    })
    await expect(checkServerVersion(networkError as unknown as typeof fetch)).resolves.toBeNull()
  })
})

describe('自动检测与手动检查设置', () => {
  it('区分构建功能开关与自动检测默认策略', () => {
    vi.stubEnv('VITE_UPDATE_CHECK', 'false')
    expect(updateFeatureEnabled()).toBe(false)
    expect(autoUpdateCheckEnabled()).toBe(false)
    vi.stubEnv('VITE_UPDATE_CHECK', 'true')
    expect(updateFeatureEnabled()).toBe(true)
    expect(autoUpdateCheckEnabled()).toBe(true)
    vi.unstubAllEnvs()
  })

  it('构建总开关关闭时不请求且手动检测返回 disabled', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(releaseBody))
    const monitor = new UpdateMonitor({
      currentVersion: '1.0.0',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: memoryStorage(),
      enabled: false,
      timeoutMs: 100,
    })
    monitor.start()
    await expect(monitor.check(true)).resolves.toMatchObject({ status: 'disabled' })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(monitor.getSnapshot()).toMatchObject({ featureEnabled: false, autoCheck: false })
    monitor.setAutoCheck(true)
    expect(monitor.getSnapshot().autoCheck).toBe(false)
    monitor.stop()
  })

  it('自动检测偏好独立保存并在缓存清除后保留，损坏或禁用存储回退', () => {
    const storage = memoryStorage()
    writeAutoCheckPreference(storage, true)
    expect(readAutoCheckPreference(storage)).toBe(true)
    const monitor = new UpdateMonitor({
      currentVersion: '1.0.0',
      fetchImpl: vi.fn(async () => jsonResponse(releaseBody)) as unknown as typeof fetch,
      storage,
      enabled: true,
      timeoutMs: 100,
    })
    expect(monitor.getSnapshot().autoCheck).toBe(true)
    monitor.setAutoCheck(false)
    expect(readAutoCheckPreference(storage)).toBe(false)
    expect(monitor.getSnapshot().autoCheck).toBe(false)
    storage.setItem(UPDATE_CACHE_KEY, 'stale cache')
    storage.values.delete(UPDATE_CACHE_KEY)
    expect(readAutoCheckPreference(storage)).toBe(false)
    storage.setItem(UPDATE_SETTINGS_KEY, '{bad')
    expect(readAutoCheckPreference(storage)).toBeNull()
    const blocked = {
      getItem: () => {
        throw new Error('存储被禁用')
      },
      setItem: () => {
        throw new Error('存储额度不足')
      },
    }
    expect(readAutoCheckPreference(blocked)).toBeNull()
    const fallback = new UpdateMonitor({
      currentVersion: '1.0.0',
      fetchImpl: vi.fn(async () => jsonResponse(releaseBody)) as unknown as typeof fetch,
      storage: blocked,
      enabled: true,
      autoCheck: true,
      timeoutMs: 100,
    })
    expect(() => fallback.setAutoCheck(false)).not.toThrow()
    expect(fallback.getSnapshot().autoCheck).toBe(false)
  })

  it('关闭自动检测不自动请求，手动检测强制绕过新鲜缓存与失败退避', async () => {
    const storage = memoryStorage()
    const fetchImpl = vi.fn(async () => jsonResponse(releaseBody))
    let now = 100000
    const monitor = new UpdateMonitor({
      currentVersion: '1.0.0',
      repository: DEFAULT_UPDATE_REPOSITORY,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
      now: () => now,
      enabled: true,
      autoCheck: false,
      timeoutMs: 100,
    })
    monitor.start()
    expect(fetchImpl).not.toHaveBeenCalled()
    await expect(monitor.check(true)).resolves.toMatchObject({ status: 'updated' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    now += 1000
    await expect(monitor.check()).resolves.toMatchObject({ status: 'updated' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await expect(monitor.check(true)).resolves.toMatchObject({ status: 'updated' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    monitor.stop()

    const failingFetch = vi.fn(async () => jsonResponse({ error: 'rate limit' }, 429))
    const failingNow = 200000
    const failing = new UpdateMonitor({
      currentVersion: '1.0.0',
      fetchImpl: failingFetch as unknown as typeof fetch,
      storage: memoryStorage(),
      now: () => failingNow,
      enabled: true,
      autoCheck: false,
      timeoutMs: 100,
    })
    await expect(failing.check(true)).resolves.toMatchObject({ status: 'error' })
    await expect(failing.check()).resolves.toMatchObject({ status: 'current' })
    expect(failingFetch).toHaveBeenCalledTimes(1)
    await expect(failing.check(true)).resolves.toMatchObject({ status: 'error' })
    expect(failingFetch).toHaveBeenCalledTimes(2)
  })

  it('自动检测开启时启动会检查，关闭后持久化并可重新打开', async () => {
    const storage = memoryStorage()
    const fetchImpl = vi.fn(async () => jsonResponse(releaseBody))
    const monitor = new UpdateMonitor({
      currentVersion: '1.0.0',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
      enabled: true,
      autoCheck: true,
      timeoutMs: 100,
    })
    monitor.start()
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1), { timeout: 500 })
    monitor.setAutoCheck(false)
    expect(readAutoCheckPreference(storage)).toBe(false)
    expect(monitor.getSnapshot().autoCheck).toBe(false)
    monitor.setAutoCheck(true)
    expect(readAutoCheckPreference(storage)).toBe(true)
    expect(monitor.getSnapshot().autoCheck).toBe(true)
    monitor.stop()
  })

  it('返回结构化结果并处理离线与发现更新判断', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(releaseBody))
    const same = new UpdateMonitor({
      currentVersion: '1.0.1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: memoryStorage(),
      enabled: true,
      timeoutMs: 100,
    })
    await expect(same.check(true)).resolves.toMatchObject({ status: 'current' })
    const newer = new UpdateMonitor({
      currentVersion: '1.0.0',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: memoryStorage(),
      enabled: true,
      timeoutMs: 100,
    })
    await expect(newer.check(true)).resolves.toMatchObject({ status: 'updated' })
    vi.stubGlobal('navigator', { onLine: false })
    try {
      const offlineFetch = vi.fn(async () => jsonResponse(releaseBody))
      const offline = new UpdateMonitor({
        currentVersion: '1.0.0',
        fetchImpl: offlineFetch as unknown as typeof fetch,
        storage: memoryStorage(),
        enabled: true,
        timeoutMs: 100,
      })
      await expect(offline.check(true)).resolves.toMatchObject({ status: 'offline' })
      expect(offlineFetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
    const release = {
      repository: DEFAULT_UPDATE_REPOSITORY,
      version: '1.0.1',
      tag: 'v1.0.1',
      url: releaseBody.html_url,
    }
    expect(hasAvailableUpdate({ latest: release, featureEnabled: true }, '1.0.0')).toBe(true)
    expect(hasAvailableUpdate({ latest: release, featureEnabled: false }, '1.0.0')).toBe(false)
    expect(hasAvailableUpdate({ latest: release, featureEnabled: true }, '1.0.1')).toBe(false)
  })
})
