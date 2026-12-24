import { describe, expect, it } from 'vitest'
import {
  apiKeyHint,
  decryptAiKey,
  encryptAiKey,
  parseAiEncryptionKey,
} from '../../server/ai/crypto'
import {
  AiBaseUrlError,
  isPublicIpv4,
  isPublicIpv6,
  validateProviderBaseUrl,
} from '../../server/ai/url'

const keyText = Buffer.alloc(32, 7).toString('base64')

describe('内置 Agent 密钥加密', () => {
  it('解析 32 字节 base64 主密钥；缺失或不合规时明确不可用', () => {
    expect(parseAiEncryptionKey(null).key).toBeNull()
    expect(parseAiEncryptionKey(null).error).toContain('MINDME_AI_ENCRYPTION_KEY')
    expect(parseAiEncryptionKey('').key).toBeNull()
    expect(parseAiEncryptionKey('不是 base64').key).toBeNull()
    expect(parseAiEncryptionKey(Buffer.alloc(31, 1).toString('base64')).key).toBeNull()
    expect(parseAiEncryptionKey(`${keyText}AAAA`).key).toBeNull()
    const parsed = parseAiEncryptionKey(keyText)
    expect(parsed.error).toBeNull()
    expect(parsed.key?.length).toBe(32)
  })

  it('AES-256-GCM 往返、随机 IV、AAD 绑定连接与字段', () => {
    const key = parseAiEncryptionKey(keyText).key!
    const secret = ['sk', 'test', '1234567890abcdef'].join('-')
    const first = encryptAiKey(key, 'provider-a', secret)
    const second = encryptAiKey(key, 'provider-a', secret)
    expect(first).not.toBe(second)
    expect(first.startsWith('v1:')).toBe(true)
    expect(first).not.toContain(secret)
    expect(decryptAiKey(key, 'provider-a', first)).toBe(secret)
    // AAD 绑定连接 id：把密文挪到另一个连接无法解出。
    expect(() => decryptAiKey(key, 'provider-b', first)).toThrow('无法解密')
  })

  it('篡改密文、换错主密钥都会失败且不返回部分明文', () => {
    const key = parseAiEncryptionKey(keyText).key!
    const stored = encryptAiKey(key, 'provider-a', 'sk-secret-key-here')
    const [version, iv, tag, ciphertext] = stored.split(':')
    const flipped = Buffer.from(ciphertext, 'base64')
    flipped[0] = flipped[0] ^ 0xff
    expect(() =>
      decryptAiKey(key, 'provider-a', [version, iv, tag, flipped.toString('base64')].join(':')),
    ).toThrow()
    const otherKey = parseAiEncryptionKey(Buffer.alloc(32, 9).toString('base64')).key!
    expect(() => decryptAiKey(otherKey, 'provider-a', stored)).toThrow()
    expect(() => decryptAiKey(key, 'provider-a', 'v2:a:b:c')).toThrow('格式')
  })

  it('只返回尾号提示，短密钥不暴露内容', () => {
    expect(apiKeyHint('sk-abcdefgh1234')).toBe('••••1234')
    expect(apiKeyHint('short')).toBe('••••')
    expect(apiKeyHint('sk-abcdefgh1234')).not.toContain('abcdefgh')
  })
})

describe('baseURL 校验与 SSRF 防护', () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }]
  const options = { development: false, lookup }

  it('只接受 HTTPS；开发环境显式允许 http://127.0.0.1', async () => {
    expect((await validateProviderBaseUrl('https://api.deepseek.com/', options)).baseUrl).toBe(
      'https://api.deepseek.com',
    )
    expect((await validateProviderBaseUrl('https://api.deepseek.com/v1/', options)).baseUrl).toBe(
      'https://api.deepseek.com/v1',
    )
    await expect(validateProviderBaseUrl('http://api.deepseek.com', options)).rejects.toThrow(
      'HTTPS',
    )
    expect(
      (
        await validateProviderBaseUrl('http://127.0.0.1:8080', {
          development: true,
          lookup,
        })
      ).baseUrl,
    ).toBe('http://127.0.0.1:8080')
    await expect(
      validateProviderBaseUrl('http://127.0.0.1:8080', { development: false, lookup }),
    ).rejects.toThrow(AiBaseUrlError)
    await expect(
      validateProviderBaseUrl('https://127.0.0.1:8080', { development: true, lookup }),
    ).rejects.toThrow('环回')
  })

  it('拒绝 URL 凭据、片段、查询参数、非法地址与完整端点', async () => {
    for (const url of [
      'https://user:pass@api.deepseek.com',
      'https://api.deepseek.com/#frag',
      'https://api.deepseek.com/?q=1',
      'not-a-url',
      'https://api.deepseek.com/chat/completions',
      'https://api.deepseek.com/v1/models',
    ]) {
      await expect(validateProviderBaseUrl(url, options)).rejects.toThrow(AiBaseUrlError)
    }
  })

  it('拒绝环回、私网、链路本地、云元数据与保留地址', async () => {
    for (const url of [
      'https://127.0.0.1',
      'https://10.0.0.5',
      'https://172.16.0.1',
      'https://192.168.1.1',
      'https://169.254.169.254/latest/meta-data',
      'https://100.64.0.1',
      'https://[::1]',
      'https://[fe80::1]',
      'https://[fc00::1]',
      'https://[::ffff:127.0.0.1]',
      'https://0.0.0.0',
      'https://224.0.0.1',
    ]) {
      await expect(validateProviderBaseUrl(url, options), url).rejects.toThrow(AiBaseUrlError)
    }
    expect(isPublicIpv4('93.184.216.34')).toBe(true)
    expect(isPublicIpv4('127.0.0.1')).toBe(false)
    expect(isPublicIpv6('2606:4700:4700::1111')).toBe(true)
    expect(isPublicIpv6('::1')).toBe(false)
  })

  it('解析域名时任一地址非公网都会拒绝（含 DNS 重绑定结果）', async () => {
    await expect(validateProviderBaseUrl('https://localhost', options)).rejects.toThrow(
      AiBaseUrlError,
    )
    await expect(
      validateProviderBaseUrl('https://internal.example', {
        development: false,
        lookup: async () => [{ address: '192.168.1.20', family: 4 }],
      }),
    ).rejects.toThrow('环回、私网')
    await expect(
      validateProviderBaseUrl('https://mixed.example', {
        development: false,
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.8', family: 4 },
        ],
      }),
    ).rejects.toThrow('环回、私网')
    await expect(
      validateProviderBaseUrl('https://unresolved.example', {
        development: false,
        lookup: async () => {
          throw new Error('ENOTFOUND')
        },
      }),
    ).rejects.toThrow('无法解析')
  })
})
