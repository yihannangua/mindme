/** AI 助手回答完成的轻提示音：Web Audio 实时合成，无外部音频文件。 */

export const AGENT_SOUND_PREFERENCE_KEY = 'mindme.ai.sound.v1'

let sharedAudioContext: AudioContext | null = null

/** 回答完成提示音是设备级偏好，默认开启；本地存储不可用时仍按开启处理。 */
export function isAgentSoundEnabled(): boolean {
  try {
    return window.localStorage.getItem(AGENT_SOUND_PREFERENCE_KEY) !== 'off'
  } catch {
    return true
  }
}

export function setAgentSoundEnabled(enabled: boolean): void {
  try {
    if (enabled) window.localStorage.removeItem(AGENT_SOUND_PREFERENCE_KEY)
    else window.localStorage.setItem(AGENT_SOUND_PREFERENCE_KEY, 'off')
  } catch {
    // 浏览器禁用本地存储时只保留当前页面状态，不阻止对话。
  }
}

function getAudioContext(): AudioContext | null {
  if (sharedAudioContext) return sharedAudioContext
  if (typeof window === 'undefined') return null
  const audioWindow = window as Window & { webkitAudioContext?: typeof AudioContext }
  const AudioContextClass = window.AudioContext ?? audioWindow.webkitAudioContext
  if (!AudioContextClass) return null
  try {
    sharedAudioContext = new AudioContextClass()
  } catch {
    return null
  }
  return sharedAudioContext
}

/** 在点击发送/按 Enter 的用户手势中先唤醒 AudioContext，避免回答完成时被自动播放策略拦截。 */
export function primeAgentSound(): void {
  if (!isAgentSoundEnabled()) return
  const context = getAudioContext()
  if (!context) return
  if (context.state === 'suspended') void context.resume().catch(() => undefined)
}

/** 播放一声轻柔的双音「叮」。 */
export function playAgentCompleteSound(): void {
  if (!isAgentSoundEnabled()) return
  const context = getAudioContext()
  if (!context) return
  try {
    if (context.state === 'suspended') void context.resume().catch(() => undefined)
    const now = context.currentTime + 0.01
    const master = context.createGain()
    master.gain.value = 0.5
    master.connect(context.destination)
    const tones = [
      { frequency: 1046.5, start: 0, duration: 0.24 },
      { frequency: 1318.51, start: 0.12, duration: 0.36 },
    ]
    for (const tone of tones) {
      const oscillator = context.createOscillator()
      oscillator.type = 'sine'
      oscillator.frequency.value = tone.frequency
      const envelope = context.createGain()
      envelope.gain.setValueAtTime(0.0001, now + tone.start)
      envelope.gain.exponentialRampToValueAtTime(0.07, now + tone.start + 0.015)
      envelope.gain.exponentialRampToValueAtTime(0.0001, now + tone.start + tone.duration)
      oscillator.connect(envelope)
      envelope.connect(master)
      oscillator.start(now + tone.start)
      oscillator.stop(now + tone.start + tone.duration + 0.02)
    }
  } catch {
    // 浏览器不支持或页面处于不可播放状态时静默跳过，不影响回答显示。
  }
}
