import { describe, expect, it, vi } from 'vitest'
import { importVaultKey, openValue, resealValue, sealValue, verifyValue } from './vault'

const name = 'DEMO'
const key = btoa('0123456789abcdef0123456789abcdef')
// Independent AES-256-GCM fixture generated with Node's createCipheriv, AAD "ghsec:v2:DEMO".
const value = 'ghsec:v2:MDEyMzQ1Njc4OWFi:fxVz3edwkhOhZAecVBH7YBNew7gPmnU='
const failure = '密钥不匹配或密文已损坏，请检查当前账号、配置仓库和 SESSION_SECRET。'

describe('vault v2', () => {
  it('imports a non-exportable AES-256 key and opens the independent fixture', async () => {
    const vault = await importVaultKey(key)
    expect(vault.extractable).toBe(false)
    expect(vault.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 })
    expect(vault.usages).toEqual(['encrypt', 'decrypt'])
    expect(await openValue(vault, name, value)).toBe('演示\n')
  })

  it('requires canonical standard Base64 and exactly 32 bytes', async () => {
    const valid = btoa('\xff'.repeat(32))
    await importVaultKey(valid)
    for (const input of [
      '', 'x'.repeat(32), btoa('x'.repeat(31)), btoa('x'.repeat(33)), valid.slice(1),
      valid.replaceAll('/', '_'), valid.replace(/8=$/, '9='), key + '\n',
    ]) {
      await expect(importVaultKey(input)).rejects.toThrow('无法加载加密密钥，请检查服务端配置。')
    }
  })

  it('uses a new 96-bit IV per write and preserves multiline UTF-8', async () => {
    const vault = await importVaultKey(key)
    const text = '\uFEFF 演示用多行文本 🔐\r\n  第二行\n'
    const a = await sealValue(vault, name, text)
    const b = await sealValue(vault, name, text)
    expect(a).toMatch(/^ghsec:v2:[a-zA-Z0-9+/]{16}:[a-zA-Z0-9+/]+=*$/)
    expect(a.split(':')[2]).not.toBe(b.split(':')[2])
    expect(a).not.toContain(text)
    expect(a).not.toContain(key)
    expect(await openValue(await importVaultKey(key), name, a)).toBe(text)
  })

  it('verifies the ciphertext without decoding text and clears the decrypted bytes', async () => {
    const vault = await importVaultKey(key)
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt')
    const decode = vi.spyOn(TextDecoder.prototype, 'decode')
    try {
      expect(await verifyValue(vault, name, value)).toBeUndefined()
      expect(decode).not.toHaveBeenCalled()
      const bytes = new Uint8Array(await decrypt.mock.results[0]!.value)
      expect(bytes).toEqual(new Uint8Array(7))
    } finally {
      decrypt.mockRestore()
      decode.mockRestore()
    }
  })

  it('renames with fresh IV and new authenticated name without decoding the plaintext', async () => {
    const vault = await importVaultKey(key)
    const text = '\uFEFF第一行 🔐\r\n \0第二行 \n'
    const original = await sealValue(vault, name, text)
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt')
    const decode = vi.spyOn(TextDecoder.prototype, 'decode')
    try {
      const renamed = await resealValue(vault, name, 'NEW_NAME', original)
      expect(decode).not.toHaveBeenCalled()
      const bytes = new Uint8Array(await decrypt.mock.results[0]!.value)
      expect(bytes).toEqual(new Uint8Array(new TextEncoder().encode(text).length))
      expect(renamed.split(':')[2]).not.toBe(original.split(':')[2])
      expect(await openValue(vault, 'NEW_NAME', renamed)).toBe(text)
      await expect(openValue(vault, name, renamed)).rejects.toThrow(failure)
    } finally {
      decrypt.mockRestore()
      decode.mockRestore()
    }
  })

  it('rejects damaged data and wrong original names before encryption and clears bytes on failure', async () => {
    const vault = await importVaultKey(key)
    const encrypt = vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValueOnce(new Error('failure'))
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt')
    try {
      await expect(resealValue(vault, 'OTHER', 'NEW_NAME', value)).rejects.toThrow(failure)
      await expect(resealValue(vault, name, 'NEW_NAME', value.replace('fxVz', 'gxVz'))).rejects.toThrow(failure)
      expect(encrypt).not.toHaveBeenCalled()
      await expect(resealValue(vault, name, 'NEW_NAME', value)).rejects.toThrow('加密失败')
      const bytes = new Uint8Array(await decrypt.mock.results.at(-1)!.value)
      expect(bytes).toEqual(new Uint8Array(7))
    } finally {
      encrypt.mockRestore()
      decrypt.mockRestore()
    }
  })

  it('rejects name swaps, wrong keys, plaintext, malformed and tampered envelopes', async () => {
    const vault = await importVaultKey(key)
    const other = await importVaultKey(btoa('x'.repeat(32)))
    for (const read of [openValue, verifyValue]) {
      await expect(read(vault, 'OTHER', value)).rejects.toThrow(failure)
      await expect(read(other, name, value)).rejects.toThrow(failure)
      for (const input of [
        'plaintext', value.replace('v2', 'v3'), value.replace('MDEy', 'NDEy'), value.replace('fxVz', 'gxVz'),
        value.replace('MDEy', ''), value.replace('fxVz', 'fxVz\n'), value.slice(0, -1), value.slice(0, -4),
        value + ':', value + '0'.repeat(48 * 1024),
      ]) {
        await expect(read(vault, name, input)).rejects.toThrow(failure)
      }
    }
  })

  it('includes the envelope, UTF-8 bytes, padding and tag in the 48 KB limit', async () => {
    const vault = await importVaultKey(key)
    const maxBytes = 36_827
    const limit = '文' + 'a'.repeat(maxBytes - 3)
    const encrypted = await sealValue(vault, name, limit)
    expect(encrypted.length).toBe(49_150)
    expect(await openValue(vault, name, encrypted)).toBe(limit)
    const renamed = await resealValue(vault, name, 'NEW_NAME', encrypted)
    expect(renamed.length).toBe(encrypted.length)
    expect(await openValue(vault, 'NEW_NAME', renamed)).toBe(limit)
    await expect(sealValue(vault, name, limit + 'a')).rejects.toThrow('48 KB')
    await expect(sealValue(vault, name, '')).rejects.toThrow('请填写密钥内容')
  })
})
