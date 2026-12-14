import { describe, expect, it } from 'vitest'
import { createVaultKey, openValue, sealValue, unlockVault } from './vault'

const password = 'demo-only'
const name = 'DEMO'
// Independent v1 fixture generated with Node's pbkdf2Sync and createCipheriv.
const value = 'ghsec:v1:MDEyMzQ1Njc4OWFiY2RlZg==:MDEyMzQ1Njc4OWFi:8JtuAD+ulW+Q2tqNCL5OOypk9atRMm8='
const failure = '主密码错误，或加密配置已损坏。'

describe('vault v1', () => {
  it('reads previously saved values with a non-exportable AES key', async () => {
    const vault = await unlockVault(password, [{ name, value }])
    expect(vault.key.extractable).toBe(false)
    expect(vault.key.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 })
    expect(await openValue(vault, name, value)).toBe('演示\n')
  })

  it('rejects short or blank passwords', async () => {
    for (const input of ['short', '        ', '🔒🔒🔒🔒']) {
      await expect(createVaultKey(input)).rejects.toThrow('8 个字符')
    }
  })

  it('uses a fresh salt per vault and a fresh nonce on every write', async () => {
    const vault = await createVaultKey(password)
    const other = await createVaultKey(password)
    expect(vault.salt).not.toBe(other.salt)
    const text = '\uFEFF 演示用多行文本 🔐\r\n  第二行\n'
    const a = await sealValue(vault, name, text)
    const b = await sealValue(vault, name, text)
    const c = await sealValue(vault, 'OTHER', 'another')
    expect(a.split(':')[3]).not.toBe(b.split(':')[3])
    expect(a).not.toContain(text)
    const unlocked = await unlockVault(password, [{ name, value: a }, { name: 'OTHER', value: c }])
    expect(await openValue(unlocked, name, b)).toBe(text)
    await expect(openValue(other, name, a)).rejects.toThrow(failure)
  })

  it('authenticates all entries and never identifies which entry failed', async () => {
    const first = { name, value }
    await expect(unlockVault(password, [])).rejects.toThrow(failure)
    await expect(unlockVault('wrong password', [first])).rejects.toThrow(failure)
    await expect(unlockVault(password, [first, { name: 'SWAPPED', value }])).rejects.toThrow(failure)
    const other = await createVaultKey(password)
    const mixed = { name: 'MIXED', value: await sealValue(other, 'MIXED', 'data') }
    await expect(unlockVault(password, [first, mixed])).rejects.toThrow(failure)
  })

  it('rejects malformed, changed and unsupported envelopes', async () => {
    const vault = await unlockVault(password, [{ name, value }])
    const invalid = [
      'plaintext', value.replace('v1', 'v2'), value.replace('8Jtu', '9Jtu'),
      value.replace('==', ''), value.replace('8Jtu', '8Jtu\n'), value.slice(0, -4),
      value + ':', value + '0'.repeat(48 * 1024),
    ]
    for (const input of invalid) {
      await expect(openValue(vault, name, input)).rejects.toThrow(failure)
    }
  })

  it('accounts for the envelope, UTF-8 bytes, padding and tag in the 48 KB limit', async () => {
    const vault = await createVaultKey(password)
    const maxBytes = Math.floor((48 * 1024 - 51) / 4) * 3 - 16
    const limit = '文' + 'a'.repeat(maxBytes - 3)
    const encrypted = await sealValue(vault, name, limit)
    expect(encrypted.length).toBeLessThanOrEqual(48 * 1024)
    expect(await openValue(vault, name, encrypted)).toBe(limit)
    await expect(sealValue(vault, name, limit + 'a')).rejects.toThrow('48 KB')
  })
})
