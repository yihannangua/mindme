import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_SOUND_PREFERENCE_KEY,
  isAgentSoundEnabled,
  setAgentSoundEnabled,
} from '../../src/ai/sound'

function fakeStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('AI 助手提示音偏好', () => {
  it('默认开启；关闭写入 off，重新开启清除偏好', () => {
    const storage = fakeStorage()
    vi.stubGlobal('window', { localStorage: storage })
    expect(isAgentSoundEnabled()).toBe(true)
    setAgentSoundEnabled(false)
    expect(storage.getItem(AGENT_SOUND_PREFERENCE_KEY)).toBe('off')
    expect(isAgentSoundEnabled()).toBe(false)
    setAgentSoundEnabled(true)
    expect(storage.getItem(AGENT_SOUND_PREFERENCE_KEY)).toBeNull()
    expect(isAgentSoundEnabled()).toBe(true)
  })

  it('本地存储不可用时默认开启且读写不抛错', () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('blocked')
        },
        setItem: () => {
          throw new Error('blocked')
        },
        removeItem: () => {
          throw new Error('blocked')
        },
      },
    })
    expect(isAgentSoundEnabled()).toBe(true)
    expect(() => setAgentSoundEnabled(false)).not.toThrow()
  })
})
