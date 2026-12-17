import { describe, expect, it, vi } from 'vitest'
import {
  checkServerVersion,
  compareVersions,
  DEFAULT_UPDATE_REPOSITORY,
  isNewerVersion,
  parseLatestRelease,
  parseVersion,
  UpdateMonitor,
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
