import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export interface AiEncryptionState {
  /** 32 字节 AES-256-GCM 主密钥；缺失或格式不合规时为 null，绝不降级明文。 */
  key: Buffer | null
  /** 不可用原因（可展示给用户；不含密钥原文）。 */
  error: string | null
}

export const AI_ENCRYPTION_ENV = 'MINDME_AI_ENCRYPTION_KEY'

/**
 * 解析 MINDME_AI_ENCRYPTION_KEY：必须恰好是 32 字节的 base64。
 * 不合规时返回明确的不可用状态（不抛出，避免影响其它功能）。
 */
export function parseAiEncryptionKey(raw: string | null | undefined): AiEncryptionState {
  if (!raw || !raw.trim())
    return {
      key: null,
      error: `服务器未配置内置 Agent 加密密钥 ${AI_ENCRYPTION_ENV}，内置 Agent 不可用。`,
    }
  const text = raw.trim()
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0)
    return {
      key: null,
      error: `${AI_ENCRYPTION_ENV} 格式不合规：需要 32 字节的 base64 字符串。`,
    }
  const key = Buffer.from(text, 'base64')
  if (key.length !== 32 || key.toString('base64') !== text)
    return {
      key: null,
      error: `${AI_ENCRYPTION_ENV} 格式不合规：需要 32 字节的 base64 字符串。`,
    }
  return { key, error: null }
}

const aadFor = (providerId: string, field: string) =>
  Buffer.from(`mindme-ai-provider:${providerId}:${field}`, 'utf8')

/** 加密 API 密钥。随机 12 字节 IV；AAD 绑定连接 id 与字段名；输出 v1:<iv>:<tag>:<ciphertext>。 */
export function encryptAiKey(masterKey: Buffer, providerId: string, apiKey: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv)
  cipher.setAAD(aadFor(providerId, 'api_key'))
  const ciphertext = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return ['v1', iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(
    ':',
  )
}

/** 解密 API 密钥；任何格式/认证错误都抛出可读错误，不返回部分明文。 */
export function decryptAiKey(masterKey: Buffer, providerId: string, stored: string): string {
  const parts = stored.split(':')
  if (parts.length !== 4 || parts[0] !== 'v1')
    throw new Error('已保存的密钥格式不受支持，请重新填写该连接的密钥。')
  const [, ivText, tagText, ciphertextText] = parts
  let iv: Buffer
  let tag: Buffer
  let ciphertext: Buffer
  try {
    iv = Buffer.from(ivText, 'base64')
    tag = Buffer.from(tagText, 'base64')
    ciphertext = Buffer.from(ciphertextText, 'base64')
  } catch {
    throw new Error('已保存的密钥无法读取，请重新填写该连接的密钥。')
  }
  if (iv.length !== 12 || tag.length !== 16)
    throw new Error('已保存的密钥无法读取，请重新填写该连接的密钥。')
  try {
    const decipher = createDecipheriv('aes-256-gcm', masterKey, iv)
    decipher.setAAD(aadFor(providerId, 'api_key'))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch {
    // 主密钥更换、数据损坏或密文被篡改；不要泄露底层错误细节。
    throw new Error('无法解密已保存的密钥（主密钥可能已更换），请重新填写该连接的密钥。')
  }
}

/** 只返回尾号提示；短密钥不暴露完整内容。 */
export function apiKeyHint(apiKey: string): string {
  const trimmed = apiKey.trim()
  if (trimmed.length < 8) return '••••'
  return `••••${trimmed.slice(-4)}`
}

export function assertCleanApiKey(value: unknown): string {
  if (typeof value !== 'string') throw new Error('密钥必须是字符串')
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 500) throw new Error('密钥长度必须在 1 到 500 个字符之间')
  if (/[\r\n\0]/.test(trimmed)) throw new Error('密钥不能包含换行或控制字符')
  return trimmed
}
