import { hkdfSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { deriveCookieKey, deriveVaultKey } from '../src/keys'

const secret = 'example-root-secret-for-tests-only'
const encoder = new TextEncoder()
const aad = encoder.encode('["v1","session","https://example.test","client"]')

describe('HKDF key derivation', () => {
  it('keeps the vault encoding stable across deployments and repository casing', async () => {
    const expected = hkdfSync('sha256', secret, 'gh-sec:hkdf:v1', 'vault:[42,"alice/gh-sec"]', 32)
    const key = await deriveVaultKey(secret, 42, 'Alice/GH-sec')
    expect(key).toBe(Buffer.from(expected).toString('base64'))
    expect(atob(key)).toHaveLength(32)
    expect(await deriveVaultKey(' ' + secret + '\n', 42, 'alice/gh-sec')).toBe(key)
  })

  it('binds a vault to the root, account ID and full source repository', async () => {
    const keys = await Promise.all([
      deriveVaultKey(secret, 42, 'alice/gh-sec'),
      deriveVaultKey(secret + '2', 42, 'alice/gh-sec'),
      deriveVaultKey(secret, 43, 'alice/gh-sec'),
      deriveVaultKey(secret, 42, 'alice/other'),
      deriveVaultKey(secret, 42, 'other/gh-sec'),
    ])
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('derives non-exportable cookie keys isolated even from vault keys with identical context bytes', async () => {
    const context = encoder.encode('[42,"alice/gh-sec"]')
    const key = await deriveCookieKey(secret, context)
    expect(key.extractable).toBe(false)
    expect(key.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 })
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow()
    const vaultBytes = Buffer.from(await deriveVaultKey(secret, 42, 'alice/gh-sec'), 'base64')
    const vault = await crypto.subtle.importKey('raw', vaultBytes, 'AES-GCM', false, ['decrypt'])
    const algorithm = { name: 'AES-GCM', iv: crypto.getRandomValues(new Uint8Array(12)) }
    const cleartext = encoder.encode('test')
    const sealed = await crypto.subtle.encrypt(algorithm, key, cleartext)
    for (const other of [vault, await deriveCookieKey(secret, aad)]) {
      await expect(crypto.subtle.decrypt(algorithm, other, sealed)).rejects.toThrow()
    }
    const copy = await deriveCookieKey(secret + '\n', context)
    const value = await crypto.subtle.decrypt(algorithm, copy, sealed)
    expect(new Uint8Array(value)).toEqual(cleartext)
  })

  it('checks the root length after trimming for both keys', async () => {
    const short = ' ' + 'x'.repeat(31) + '\n'
    await expect(deriveVaultKey(short, 42, 'alice/gh-sec')).rejects.toThrow('SESSION_SECRET')
    await expect(deriveCookieKey(short, aad)).rejects.toThrow('SESSION_SECRET')
    expect(await deriveVaultKey('x'.repeat(32), 42, 'alice/gh-sec')).toHaveLength(44)
  })

  it('rejects malformed user and repository identities', async () => {
    for (const id of [NaN, 0, -1, 3.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(deriveVaultKey(secret, id, 'alice/gh-sec')).rejects.toThrow()
    }
    for (const source of ['repo', 'alice/..', 'alice/repo.git', 'https://example.test/owner/repo']) {
      await expect(deriveVaultKey(secret, 42, source)).rejects.toThrow()
    }
  })
})
