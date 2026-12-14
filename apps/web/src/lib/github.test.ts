import sodium from 'libsodium-wrappers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitHubApi } from './github'

const request = vi.fn<typeof fetch>()
const base = '/api/github'
const repo = 'alice/team-tools'
const target = `${base}/targets/${repo}`
const source = 'alice/gh-sec'
const variables = `${base}/source/${source}/variables`
const empty = { items: [], hasNext: false }
const updated = '2026-12-14T00:00:00Z'

beforeEach(() => {
  vi.stubGlobal('fetch', request.mockReset())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('GitHub Actions API', () => {
  it('uses the same-origin session without browser-side authorization headers', async () => {
    const api = new GitHubApi('signed-in')
    request.mockResolvedValueOnce(Response.json(empty))
    expect(await api.listRepositories()).toEqual([])
    expect(request).toHaveBeenCalledWith(`${base}/repositories?page=1`, expect.objectContaining({
      cache: 'no-store',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      headers: { 'X-GhSec-Session': 'signed-in' },
    }))
    await expect(api.putSecret('../..', 'KEY', 'value')).rejects.toMatchObject({ status: 400 })
    await expect(api.upsertVariable(repo, '../../foo', 'value')).rejects.toMatchObject({ status: 400 })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('requests a fresh, non-exportable vault key for each operation', async () => {
    const api = new GitHubApi('signed-in')
    request.mockImplementation(async () => Response.json({ key: btoa('a'.repeat(32)) }))
    const first = await api.vaultKey(source)
    expect(first).toMatchObject({ extractable: false, algorithm: { name: 'AES-GCM', length: 256 } })
    expect(await api.vaultKey(source)).not.toBe(first)
    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenCalledWith(`${base}/source/${source}/vault-key`, expect.objectContaining({
      method: 'POST', body: undefined, cache: 'no-store', mode: 'same-origin',
      headers: { 'X-GhSec-Session': 'signed-in' },
    }))
    await expect(api.vaultKey('../..')).rejects.toMatchObject({ status: 400 })
    request.mockResolvedValueOnce(Response.json({ key: 'invalid' }))
    await expect(api.vaultKey(source)).rejects.toThrow('加密密钥')
  })

  it('paginates through empty filtered pages and ignores external link headers', async () => {
    const api = new GitHubApi('signed-in')
    const next = { headers: { Link: '<https://invalid.example/page2>; rel="next"' } }
    request
      .mockResolvedValueOnce(Response.json({ items: [{ id: 1 }], hasNext: true }, next))
      .mockResolvedValueOnce(Response.json({ items: [{ id: 2 }], hasNext: false }))
      .mockResolvedValueOnce(Response.json({ items: [], hasNext: true }))
      .mockResolvedValueOnce(Response.json({ items: [{ name: 'GHSEC_VAR_B' }], hasNext: false }))
    expect(await api.listRepositories()).toEqual([{ id: 1 }, { id: 2 }])
    expect(await api.listVariables(source)).toEqual([{ name: 'GHSEC_VAR_B' }])
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `${base}/repositories?page=1`, `${base}/repositories?page=2`,
      `${variables}?page=1`, `${variables}?page=2`,
    ])
  })

  it('reads both kinds of repository configuration across pages, independently of the source', async () => {
    const api = new GitHubApi('signed-in')
    const secret = { name: 'PORT', updated_at: updated }
    const variable = { ...secret, value: '8080' }
    request
      .mockResolvedValueOnce(Response.json({ items: [variable], hasNext: true }))
      .mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(Response.json({ items: [secret], hasNext: true }))
      .mockResolvedValueOnce(Response.json(empty))
    expect(await api.listTargetVariables(repo)).toEqual([variable])
    expect(await api.listTargetSecrets(repo)).toEqual([secret])
    await expect(api.listTargetVariables('owner/..')).rejects.toMatchObject({ status: 400 })
    await expect(api.listTargetSecrets('owner/..')).rejects.toMatchObject({ status: 400 })
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `${target}/variables?page=1`, `${target}/variables?page=2`,
      `${target}/secrets?page=1`, `${target}/secrets?page=2`,
    ])
  })

  it.each([['Variable', 'variables'], ['Secret', 'secrets']] as const)(
    'deletes a %s only at its displayed revision', async (kind, resource) => {
      const api = new GitHubApi('signed-in')
      request.mockResolvedValueOnce(new Response(null, { status: 204 }))
      await expect(api.deleteTarget(repo, kind, 'PORT?x=1', updated)).rejects.toMatchObject({ status: 400 })
      await api.deleteTarget(repo, kind, 'PORT', updated)
      expect(request).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledWith(`${target}/${resource}/PORT?expected=${encodeURIComponent(updated)}`,
        expect.objectContaining({ method: 'DELETE', body: undefined }))
    },
  )

  it('surfaces a create conflict without falling back to an unguarded write', async () => {
    const api = new GitHubApi('signed-in')
    request.mockResolvedValueOnce(new Response(null, { status: 409 }))
    await expect(api.upsertVariable(repo, 'PORT', '80', 'absent')).rejects.toMatchObject({ status: 409 })
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(`${target}/variables/PORT?expected=absent`,
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ value: '80' }) }))
  })

  it.each([
    ['createVariable', 'POST', source, 'GHSEC_VAR_PORT', variables],
    ['updateVariable', 'PATCH', source, 'GHSEC_VAR_PORT', variables],
    ['upsertVariable', 'PUT', repo, 'PORT', `${target}/variables`],
  ] as const)('uses a dedicated route for %s', async (action, method, repo, name, path) => {
    const api = new GitHubApi('signed-in')
    request.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await api[action](repo, name, '8080')
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(`${path}/${name}`, expect.objectContaining({
      method, headers: { 'X-GhSec-Session': 'signed-in', 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: '8080' }),
    }))
  })

  it('patches the original configuration with its new name and value in one request', async () => {
    const api = new GitHubApi('signed-in')
    request.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(api.updateVariable(source, 'GHSEC_VAR_PORT', '80', 'bad/name')).rejects.toMatchObject({ status: 400 })
    await api.updateVariable(source, 'GHSEC_VAR_PORT', '80', 'GHSEC_VAR_WEB_PORT')
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(`${variables}/GHSEC_VAR_PORT`, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ name: 'GHSEC_VAR_WEB_PORT', value: '80' }),
    }))
  })

  it('seals multiline UTF-8 values to the repository public key before upload', async () => {
    await sodium.ready
    const api = new GitHubApi('signed-in')
    const { publicKey, privateKey } = sodium.crypto_box_keypair()
    const variant = sodium.base64_variants.ORIGINAL
    const key = sodium.to_base64(publicKey, variant)
    const secret = 'test-sensitive\n演示 🗝️\n'
    request
      .mockResolvedValueOnce(Response.json({ key, key_id: '12345' }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
    await api.putSecret(repo, 'PRIVATE', secret)
    expect(request).toHaveBeenNthCalledWith(1, `${target}/secrets/public-key`, expect.anything())
    expect(request).toHaveBeenNthCalledWith(2, `${target}/secrets/PRIVATE`, expect.objectContaining({ method: 'PUT' }))
    expect(JSON.stringify(request.mock.calls)).not.toContain('test-sensitive')
    const body = JSON.parse(String(request.mock.calls[1]?.[1]?.body))
    expect(body).toEqual({ key_id: '12345', encrypted_value: expect.any(String) })
    const sealed = sodium.from_base64(body.encrypted_value, variant)
    expect(sodium.to_string(sodium.crypto_box_seal_open(sealed, publicKey, privateKey))).toBe(secret)
  })

  it('stops when encryption fails and redacts API and transport errors', async () => {
    const api = new GitHubApi('signed-in')
    request
      .mockResolvedValueOnce(Response.json({ key: 'bad', key_id: '12345' }))
      .mockResolvedValueOnce(Response.json({ message: 'private input' }, { status: 422 }))
      .mockRejectedValueOnce(new Error('private input'))
    await expect(api.putSecret(repo, 'PRIVATE', 'data')).rejects.toThrow('加密')
    expect(request).toHaveBeenCalledTimes(1)
    await expect(api.createVariable(source, 'GHSEC_VAR_PORT', 'data')).rejects.toThrow(/^(?!.*private input).*GitHub/)
    await expect(api.listRepositories()).rejects.toThrow(/^(?!.*private input).*无法连接服务/)
  })

  it('notifies once when parallel requests discover an expired session', async () => {
    const notify = vi.fn()
    const api = new GitHubApi('signed-in', undefined, notify)
    request.mockResolvedValue(new Response(null, { status: 401 }))
    const requests = [api.listRepositories(), api.listVariables(source)]
    await Promise.all(requests.map(promise => expect(promise).rejects.toMatchObject({ status: 401 })))
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('respects the rate limit and allows later retries', async () => {
    vi.useFakeTimers()
    const api = new GitHubApi('signed-in')
    request
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '10' } }))
      .mockResolvedValueOnce(Response.json(empty))
    await expect(api.listRepositories()).rejects.toMatchObject({ status: 429 })
    await expect(api.listRepositories()).rejects.toMatchObject({ status: 429 })
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await api.listRepositories()).toEqual([])
  })

  it('does not spend another request after using the final quota slot', async () => {
    const api = new GitHubApi('signed-in')
    request.mockResolvedValueOnce(Response.json(empty, { headers: {
      'X-RateLimit-Remaining': '0',
      'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 3600),
    } }))
    expect(await api.listRepositories()).toEqual([])
    await expect(api.listRepositories()).rejects.toMatchObject({ status: 429 })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('paces mutations and cancels queued requests on logout', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const api = new GitHubApi('signed-in', controller.signal)
    request.mockResolvedValue(new Response(null, { status: 204 }))
    const first = api.createVariable(source, 'GHSEC_VAR_PORT', '8080')
    const second = api.deleteVariable(source, 'GHSEC_VAR_PORT')
    const third = api.createVariable(source, 'GHSEC_VAR_PORT', '8081')
    await first
    await vi.advanceTimersByTimeAsync(999)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await second
    expect(request).toHaveBeenNthCalledWith(2, `${variables}/GHSEC_VAR_PORT`, expect.objectContaining({ method: 'DELETE' }))
    controller.abort()
    await expect(third).rejects.toMatchObject({ name: 'AbortError' })
    expect(request).toHaveBeenCalledTimes(2)
  })
})
