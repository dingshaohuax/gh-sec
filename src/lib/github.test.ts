import sodium from 'libsodium-wrappers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitHubApi } from './github'

const request = vi.fn<typeof fetch>()
const base = 'https://api.github.com'
const repo = 'alice/team-tools'
const actions = `${base}/repos/${repo}/actions`
const variables = `${actions}/variables`
const next = { headers: { Link: '<https://invalid.example/page2>; rel="next"' } }

beforeEach(() => {
  vi.stubGlobal('fetch', request.mockReset())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('GitHub Actions API', () => {
  it('only sends authorization to GitHub and returns the required profile fields', async () => {
    const api = new GitHubApi('test')
    request.mockResolvedValueOnce(Response.json({ login: 'alice', avatar_url: 'avatar', email: 'omitted' }))
    expect(await api.getUser()).toEqual({ login: 'alice', avatar_url: 'avatar' })
    expect(request).toHaveBeenCalledWith(`${base}/user`, expect.objectContaining({
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      headers: expect.objectContaining({ Authorization: 'Bearer test' }),
    }))
    await expect(api.putSecret('../..', 'KEY', 'value')).rejects.toMatchObject({ status: 400 })
    await expect(api.upsertVariable(repo, '../../foo', 'value')).rejects.toMatchObject({ status: 400 })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('paginates repositories and variables without following arbitrary URLs', async () => {
    const api = new GitHubApi('test')
    request
      .mockResolvedValueOnce(Response.json([{ id: 1 }], next))
      .mockResolvedValueOnce(Response.json([{ id: 2 }]))
      .mockResolvedValueOnce(Response.json({ total_count: 2, variables: [{ name: 'A' }] }))
      .mockResolvedValueOnce(Response.json({ total_count: 2, variables: [{ name: 'B' }] }))
    expect(await api.listRepositories()).toEqual([{ id: 1 }, { id: 2 }])
    expect(await api.listVariables(repo)).toEqual([{ name: 'A' }, { name: 'B' }])
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `${base}/user/repos?per_page=100&page=1`, `${base}/user/repos?per_page=100&page=2`,
      `${variables}?per_page=30&page=1`, `${variables}?per_page=30&page=2`,
    ])
  })

  it.each([
    [200, 'PATCH', `${variables}/PORT`, 204],
    [404, 'POST', variables, 201],
  ] as const)('upserts a variable after a %i lookup', async (status, method, url, written) => {
    const api = new GitHubApi('test')
    request
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response(null, { status: written }))
    await api.upsertVariable(repo, 'PORT', '8080')
    expect(request).toHaveBeenNthCalledWith(1, `${variables}/PORT`, expect.objectContaining({ method: 'GET' }))
    expect(request).toHaveBeenNthCalledWith(2, url, expect.objectContaining({
      method, body: JSON.stringify({ name: 'PORT', value: '8080' }),
    }))
  })

  it('propagates access failures, including a 404 for an inaccessible repository', async () => {
    const api = new GitHubApi('test')
    request
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
    await expect(api.upsertVariable(repo, 'PORT', '8080')).rejects.toMatchObject({ status: 403 })
    expect(request).toHaveBeenCalledTimes(1)
    await expect(api.upsertVariable(repo, 'PORT', '8080')).rejects.toMatchObject({ status: 404 })
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('seals multiline UTF-8 values to the repository public key before upload', async () => {
    await sodium.ready
    const api = new GitHubApi('test')
    const { publicKey, privateKey } = sodium.crypto_box_keypair()
    const variant = sodium.base64_variants.ORIGINAL
    const key = sodium.to_base64(publicKey, variant)
    const secret = 'test-sensitive\n演示 🗝️\n'
    request
      .mockResolvedValueOnce(Response.json({ key, key_id: '12345' }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
    await api.putSecret(repo, 'PRIVATE', secret)
    expect(request).toHaveBeenNthCalledWith(1, `${actions}/secrets/public-key`, expect.anything())
    expect(request).toHaveBeenNthCalledWith(2, `${actions}/secrets/PRIVATE`, expect.objectContaining({ method: 'PUT' }))
    expect(JSON.stringify(request.mock.calls)).not.toContain('test-sensitive')
    const body = JSON.parse(String(request.mock.calls[1]?.[1]?.body))
    expect(body).toEqual({ key_id: '12345', encrypted_value: expect.any(String) })
    const sealed = sodium.from_base64(body.encrypted_value, variant)
    expect(sodium.to_string(sodium.crypto_box_seal_open(sealed, publicKey, privateKey))).toBe(secret)
  })

  it('stops when encryption fails and redacts API and transport errors', async () => {
    const api = new GitHubApi('test')
    request
      .mockResolvedValueOnce(Response.json({ key: 'bad', key_id: '12345' }))
      .mockResolvedValueOnce(Response.json({ message: 'private input' }, { status: 422 }))
      .mockRejectedValueOnce(new Error('private input'))
    await expect(api.putSecret(repo, 'PRIVATE', 'data')).rejects.toThrow('加密')
    expect(request).toHaveBeenCalledTimes(1)
    await expect(api.createVariable(repo, 'PORT', 'data')).rejects.toThrow(/^(?!.*private input).*GitHub/)
    await expect(api.getUser()).rejects.toThrow(/^(?!.*private input).*GitHub/)
  })

  it('respects the rate limit and allows later retries', async () => {
    vi.useFakeTimers()
    const api = new GitHubApi('test')
    request
      .mockResolvedValueOnce(new Response(null, { status: 403, headers: { 'Retry-After': '10' } }))
      .mockResolvedValueOnce(Response.json([]))
    await expect(api.getUser()).rejects.toMatchObject({ status: 429 })
    await expect(api.listRepositories()).rejects.toMatchObject({ status: 429 })
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await api.listRepositories()).toEqual([])
  })

  it('does not spend another request after using the final quota slot', async () => {
    const api = new GitHubApi('test')
    request.mockResolvedValueOnce(Response.json([], { headers: {
      'X-RateLimit-Remaining': '0',
      'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 3600),
    } }))
    expect(await api.listRepositories()).toEqual([])
    await expect(api.getUser()).rejects.toMatchObject({ status: 429 })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('paces mutations and cancels queued requests on logout', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const api = new GitHubApi('test', controller.signal)
    request.mockResolvedValue(new Response(null, { status: 204 }))
    const first = api.createVariable(repo, 'PORT', '8080')
    const second = api.deleteVariable(repo, 'PORT')
    const third = api.createVariable(repo, 'PORT', '8081')
    await first
    await vi.advanceTimersByTimeAsync(999)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await second
    expect(request).toHaveBeenNthCalledWith(2, `${variables}/PORT`, expect.objectContaining({ method: 'DELETE' }))
    controller.abort()
    await expect(third).rejects.toMatchObject({ name: 'AbortError' })
    expect(request).toHaveBeenCalledTimes(2)
  })
})
