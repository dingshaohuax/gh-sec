import sodium from 'libsodium-wrappers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configId, groupKey, sourceName, type Config } from './configs'
import { GitHubApi } from './github'
import { saveTarget, type TargetItem } from './targets'
import { importVaultKey, sealValue } from './vault'

const source = 'alice/gh-sec'
const repo = 'alice/site'
const updated = '2026-12-14T00:00:00Z'
const variable: TargetItem = { kind: 'Variable', name: 'HOST', value: 'old', updated_at: updated }
const secret: TargetItem = { kind: 'Secret', name: 'DEPLOY', updated_at: updated }
const draft: Config = { kind: 'Secret', name: secret.name, value: '' }
const request = vi.fn<typeof fetch>()

beforeEach(() => vi.stubGlobal('fetch', request.mockReset()))
afterEach(() => vi.unstubAllGlobals())

describe('repository configuration', () => {
  it('distinguishes creating a variable from editing one and preserves whitespace', async () => {
    const api = new GitHubApi('session')
    const write = vi.spyOn(api, 'upsertVariable').mockResolvedValue(undefined)
    const change = { ...variable, value: '  new\n' }
    await saveTarget(api, repo, change, undefined, source, [])
    await saveTarget(api, repo, change, variable, source, [])
    expect(write.mock.calls).toEqual([
      [repo, variable.name, change.value, 'absent'], [repo, variable.name, change.value, updated],
    ])
  })

  it('rejects invalid names, changing the name or type, and writing to the source', async () => {
    const api = new GitHubApi('session')
    const change = { ...draft, value: 'example' }
    await expect(saveTarget(api, repo, { ...change, name: 'GITHUB_TEST' }, undefined, source, [])).rejects.toThrow()
    await expect(saveTarget(api, repo, { ...change, name: 'NEW' }, secret, source, [])).rejects.toThrow()
    await expect(saveTarget(api, repo, { ...change, kind: 'Variable' }, secret, source, [])).rejects.toThrow()
    await expect(saveTarget(api, source.toUpperCase(), change, secret, source, [])).rejects.toThrow()
    await expect(saveTarget(api, repo, { ...variable, value: 'ghsec:v2:example' }, variable, source, [])).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  })

  it('checks manual Secret values in UTF-8 bytes before sealing them', async () => {
    const api = new GitHubApi('session')
    const write = vi.spyOn(api, 'putSecret').mockResolvedValue(undefined)
    const value = '文'.repeat(16 * 1024)
    for (const input of [' \n', value + 'a']) {
      await expect(saveTarget(api, repo, { ...draft, value: input }, undefined, source, [])).rejects.toThrow()
    }
    await saveTarget(api, repo, { ...draft, value }, undefined, source, [])
    expect(write.mock.calls).toEqual([[repo, secret.name, value, 'absent']])
    expect(request).not.toHaveBeenCalled()
  })

  it('opens a selected Secret by its source name and seals it for the target without sending plaintext', async () => {
    await sodium.ready
    const api = new GitHubApi('session')
    const key = btoa('a'.repeat(32))
    const original = 'test-value\n测试\n'
    const value = await sealValue(await importVaultKey(key), 'ORIGIN', original)
    const fromSecret: Config = { kind: 'Secret', name: 'ORIGIN', value }
    const { publicKey, privateKey } = sodium.crypto_box_keypair()
    const variant = sodium.base64_variants.ORIGINAL
    request
      .mockResolvedValueOnce(Response.json({ items: [{ name: 'GHSEC_SEC_ORIGIN', value }], hasNext: false }))
      .mockResolvedValueOnce(Response.json({ key }))
      .mockResolvedValueOnce(Response.json({ key_id: '123', key: sodium.to_base64(publicKey, variant) }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    await saveTarget(api, repo, { ...draft, fromSecret }, secret, source, [fromSecret])
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `/api/github/source/${source}/variables?page=1`, `/api/github/source/${source}/vault-key`,
      `/api/github/targets/${repo}/secrets/public-key`,
      `/api/github/targets/${repo}/secrets/DEPLOY?expected=${encodeURIComponent(updated)}`,
    ])
    expect(JSON.stringify(request.mock.calls)).not.toContain('test-value')
    const body = JSON.parse(String(request.mock.calls[3]?.[1]?.body))
    const sealed = sodium.from_base64(body.encrypted_value, variant)
    expect(sodium.to_string(sodium.crypto_box_seal_open(sealed, publicKey, privateKey))).toBe(original)
  })

  it('chooses the requested group and checks its label when the library has repeated names', async () => {
    const api = new GitHubApi('session')
    const write = vi.spyOn(api, 'putSecret').mockResolvedValue(undefined)
    const key = await importVaultKey(btoa('a'.repeat(32)))
    vi.spyOn(api, 'vaultKey').mockResolvedValue(key)
    const east = { id: 'A'.repeat(16), name: '上海' }
    const north = { id: 'B'.repeat(16), name: '北京' }
    const groups = [east, north]
    async function makeSecret(group: string, value: string) {
      const item = { ...draft, name: 'SERVER_SSH_KEY', group }
      return { ...item, value: await sealValue(key, configId(item), value) }
    }
    const fromSecret = await makeSecret(north.id, 'north value')
    const configs = [await makeSecret(east.id, 'east value'), fromSecret]
    vi.spyOn(api, 'listVariables').mockResolvedValue([
      ...configs.map(item => ({ name: sourceName(item), value: item.value, updated_at: updated })),
      ...groups.map(group => ({ name: groupKey(group.id), value: group.name, updated_at: updated })),
    ])
    const change = { ...draft, fromSecret }
    await expect(saveTarget(api, repo, change, secret, source, configs, [east, { ...north, name: '旧组名' }]))
      .rejects.toThrow('已变化')
    await saveTarget(api, repo, change, secret, source, configs, groups)
    expect(write.mock.calls).toEqual([[repo, secret.name, 'north value', updated]])
    expect(request).not.toHaveBeenCalled()
  })

  it('does not reuse a missing, changed, or invalid source Secret', async () => {
    const api = new GitHubApi('session')
    const fromSecret = { ...draft, value: 'invalid' }
    const change = { ...draft, fromSecret }
    await expect(saveTarget(api, repo, change, secret, source, [])).rejects.toThrow()
    await expect(saveTarget(api, repo, { ...change, kind: 'Variable' }, undefined, source, [fromSecret])).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
    request
      .mockResolvedValueOnce(Response.json({ items: [], hasNext: false }))
      .mockResolvedValueOnce(Response.json({ items: [{ name: 'GHSEC_SEC_DEPLOY', value: fromSecret.value }], hasNext: false }))
      .mockResolvedValueOnce(Response.json({ key: btoa('a'.repeat(32)) }))
    await expect(saveTarget(api, repo, change, secret, source, [fromSecret])).rejects.toThrow('已变化')
    await expect(saveTarget(api, repo, change, secret, source, [fromSecret])).rejects.toThrow('密文')
    expect(request.mock.calls.every(([url]) => String(url).includes('/source/'))).toBe(true)
  })
})
