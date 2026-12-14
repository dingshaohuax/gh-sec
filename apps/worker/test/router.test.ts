import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerEnvironment } from '../src/env'
import { router } from '../src/router'

const app = new Hono<WorkerEnvironment>()
app.use('*', async (c, next) => {
  c.set('session', {
    token: 'test-session-token', user: { login: 'alice', avatar_url: '' }, source: 'alice/gh-sec',
  })
  await next()
})
app.route('/api/github', router)

const upstream = vi.fn<typeof fetch>()
const base = 'https://api.github.com'
const store = '/source/alice/gh-sec/variables'
const target = '/targets/team/app'
const variables = `${base}/repos/team/app/actions/variables`
const configs = `${base}/repos/alice/gh-sec/actions/variables`
const envelope = `ghsec:v1:${btoa('a'.repeat(16))}:${btoa('b'.repeat(12))}:${btoa('c'.repeat(17))}`
const sealed = { key_id: '12345', encrypted_value: btoa('z'.repeat(49)) }

function send(path: string, method = 'GET', data?: unknown) {
  return app.request('/api/github' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'untrusted', Cookie: 'untrusted' },
    body: JSON.stringify(data),
  })
}

beforeEach(() => { vi.stubGlobal('fetch', upstream.mockReset()) })
afterEach(() => { vi.unstubAllGlobals() })

describe('restricted GitHub routes', () => {
  it('uses only session credentials and projects the allowed repository fields', async () => {
    const repo = { id: 1, full_name: 'team/app', private: true, archived: false, fork: false, language: 'Go' }
    upstream.mockResolvedValueOnce(Response.json([
      { ...repo, description: 'hidden', permissions: { push: true, admin: false, maintain: true } },
    ], { headers: { Link: '<https://invalid.example/>; rel="next"', 'Set-Cookie': 'blocked' } }))
    const response = await send('/repositories?page=2&arbitrary=ignored')
    expect(await response.json()).toEqual({
      items: [{ ...repo, permissions: { push: true, admin: false } }], hasNext: true,
    })
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(upstream).toHaveBeenCalledWith(`${base}/user/repos?per_page=100&page=2`, expect.objectContaining({
      method: 'GET', redirect: 'manual',
      headers: {
        Authorization: 'Bearer test-session-token', 'User-Agent': 'gh-sec',
        Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10',
      },
    }))
    expect(JSON.stringify(upstream.mock.calls)).not.toContain('untrusted')
  })

  it('paginates before filtering and never returns unrelated variables', async () => {
    const unrelated = { name: 'UNMANAGED', value: 'hidden' }
    const variable = { name: 'GHSEC_VAR_PORT', value: '8080', updated_at: 'today' }
    const secret = { name: 'GHSEC_SEC_KEY', value: envelope, updated_at: 'yesterday' }
    upstream.mockResolvedValueOnce(Response.json({ total_count: 33, variables: Array(30).fill(unrelated) }))
      .mockResolvedValueOnce(Response.json({
        total_count: 33, variables: [unrelated, { ...variable, extra: 'hidden' }, secret],
      }))
    expect(await (await send(store + '?page=1')).json()).toEqual({ items: [], hasNext: true })
    expect(await (await send(store + '?page=2')).json()).toEqual({ items: [variable, secret], hasNext: false })
    expect(upstream.mock.calls.map(([url]) => url)).toEqual([
      `${configs}?per_page=30&page=1`, `${configs}?per_page=30&page=2`,
    ])
  })

  it('does not return malformed source secrets', async () => {
    upstream.mockResolvedValueOnce(Response.json({
      total_count: 1, variables: [{ name: 'GHSEC_SEC_KEY', value: 'unencrypted' }],
    }))
    const response = await send(store)
    expect(response.status).toBe(422)
    expect(await response.text()).toBe('')
  })

  it.each([
    ['POST', 'GHSEC_SEC_KEY', envelope],
    ['PATCH', 'GHSEC_VAR_PORT', '22'],
    ['DELETE', 'GHSEC_SEC_KEY', undefined],
  ] as const)('limits source %s to managed names and strips the response', async (method, name, value) => {
    upstream.mockResolvedValueOnce(Response.json({ hidden: 'ignored' }, { status: 201 }))
    const result = await send(`${store}/${name}`, method, value && { value })
    expect(result.status).toBe(204)
    expect(await result.text()).toBe('')
    expect(upstream).toHaveBeenCalledWith(method === 'POST' ? configs : `${configs}/${name}`,
      expect.objectContaining({ method, body: value && JSON.stringify({ name, value }) }))
  })

  it.each([
    [200, 'PATCH', `${variables}/PORT`],
    [404, 'POST', variables],
  ] as const)('upserts after a %i existence check without exposing previous values', async (status, method, path) => {
    upstream.mockResolvedValueOnce(Response.json({ value: 'previous' }, { status }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const response = await send(target + '/variables/PORT', 'PUT', { value: '8080' })
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    expect(upstream).toHaveBeenNthCalledWith(1, `${variables}/PORT`, expect.objectContaining({ method: 'GET' }))
    expect(upstream).toHaveBeenNthCalledWith(2, path, expect.objectContaining({
      method, body: JSON.stringify({ name: 'PORT', value: '8080' }),
    }))
  })

  it('does not swallow a failed create when the repository is inaccessible', async () => {
    upstream.mockResolvedValue(new Response(null, { status: 404 }))
    expect((await send(target + '/variables/PORT', 'PUT', { value: '22' })).status).toBe(404)
    expect(upstream).toHaveBeenCalledTimes(2)
  })

  it('exposes only the repository public key and accepts sealed boxes', async () => {
    const key = { key_id: sealed.key_id, key: btoa('p'.repeat(32)) }
    upstream.mockResolvedValueOnce(Response.json({ ...key, extra: 'hidden' }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
    expect(await (await send(target + '/secrets/public-key')).json()).toEqual(key)
    expect((await send(target + '/secrets/KEY', 'PUT', sealed)).status).toBe(204)
    const path = `${base}/repos/team/app/actions/secrets`
    expect(upstream).toHaveBeenNthCalledWith(1, path + '/public-key', expect.objectContaining({ method: 'GET' }))
    expect(upstream).toHaveBeenNthCalledWith(2, path + '/KEY', expect.objectContaining({
      method: 'PUT', body: JSON.stringify(sealed),
    }))
  })

  it.each([
    ['GET', '/repositories?page=01'],
    ['GET', store + '?page=1%26token'],
    ['GET', '/source/alice/other/variables'],
    ['GET', '/targets/ALICE/GH-SEC/secrets/public-key'],
    ['GET', '/targets/team/app%2Fother/secrets/public-key'],
    ['GET', target + '/variables/PORT'],
    ['GET', '/repos/team/app/contents'],
    ['GET', '/user'],
    ['DELETE', store + '/OTHER'],
    ['DELETE', store + '/GHSEC_VAR_GITHUB_TOKEN'],
    ['PATCH', store + '/GHSEC_SEC_NAME', { value: 'ghsec:v1:invalid' }],
    ['POST', store + '/GHSEC_SEC_NAME', { value: 'plaintext' }],
    ['POST', store + '/GHSEC_VAR_NAME', { value: envelope }],
    ['POST', store + '/GHSEC_VAR_NAME', { value: '-----BEGIN OPENSSH PRIVATE KEY-----' }],
    ['PUT', '/targets/ALICE/GH-SEC/variables/PORT', { value: '22' }],
    ['PUT', '/targets/alice/gh-sec.git/secrets/KEY', sealed],
    ['PUT', target + '/variables/PORT', { value: '文'.repeat(16385) }],
    ['PUT', target + '/variables/PORT', { value: '22', name: 'OVERRIDE' }],
    ['PUT', target + '/variables/PORT', { value: 123 }],
    ['PUT', target + '/variables/PORT', { value: envelope }],
    ['PUT', target + '/variables/GITHUB_TOKEN', { value: '22' }],
    ['PUT', target + '/secrets/KEY', { value: 'plaintext' }],
    ['PUT', target + '/secrets/KEY', { ...sealed, value: 'plaintext' }],
    ['PUT', target + '/secrets/KEY', { ...sealed, key_id: 'bad id' }],
    ['PUT', target + '/secrets/KEY', { ...sealed, encrypted_value: 'plaintext' }],
    ['PUT', target + '/secrets/KEY', { ...sealed, encrypted_value: btoa('z'.repeat(48)) }],
    ['PUT', target + '/secrets/KEY', { ...sealed, encrypted_value: btoa('z'.repeat(49152 + 49)) }],
  ] as const)('rejects invalid %s %s before any GitHub call', async (method, path, data) => {
    expect([400, 404]).toContain((await send(path, method, data)).status)
    expect(upstream).not.toHaveBeenCalled()
  })

  it('rejects malformed JSON, invalid media types and excessive request bodies', async () => {
    const path = '/api/github' + store + '/GHSEC_VAR_PORT'
    for (const [type, body] of [['text/plain', '{"value":"22"}'], ['application/json', '{']] as const) {
      const result = await app.request(path, { method: 'POST', headers: { 'Content-Type': type }, body })
      expect(result.status).toBe(400)
    }
    const tooBig = await send(store + '/GHSEC_VAR_PORT', 'PATCH', { value: 'x'.repeat(300_000) })
    expect(tooBig.status).toBe(413)
    expect(upstream).not.toHaveBeenCalled()
  })

  it.each([[302, 502], [401, 401], [403, 403], [422, 422], [503, 502]])(
    'redacts GitHub %i responses and blocks redirects', async (status, expected) => {
      upstream.mockResolvedValueOnce(Response.json({ message: 'sensitive' }, {
        status, headers: { Location: 'https://invalid.example/' },
      }))
      const response = await send(target + '/variables/PORT', 'PUT', { value: '8080' })
      expect(response.status).toBe(expected)
      expect(response.headers.has('location')).toBe(false)
      expect(await response.text()).toBe('')
      expect(upstream).toHaveBeenCalledTimes(1)
    },
  )

  it('forwards safe retry metadata and avoids writes after exhausting quota', async () => {
    upstream.mockResolvedValueOnce(new Response(null, { status: 403, headers: { 'Retry-After': '120' } }))
      .mockResolvedValueOnce(new Response(null, { headers: { 'X-RateLimit-Remaining': '0' } }))
    const retry = await send('/repositories')
    expect(retry.status).toBe(429)
    expect(retry.headers.get('retry-after')).toBe('120')
    const empty = await send(target + '/variables/PORT', 'PUT', { value: '8080' })
    expect(empty.status).toBe(429)
    expect(empty.headers.get('x-ratelimit-remaining')).toBe('0')
    expect(upstream).toHaveBeenCalledTimes(2)
  })
})
