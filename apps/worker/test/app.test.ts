import { afterEach, expect, it, vi } from 'vitest'
import app from '../src/index'

const origin = 'https://app.example'
const env = {
  GITHUB_CLIENT_ID: 'test-app',
  GITHUB_CLIENT_SECRET: 'test-secret',
  SESSION_SECRET: 'a-test-key-that-is-longer-than-thirty-two',
  APP_ORIGIN: origin,
}

afterEach(() => { vi.unstubAllGlobals() })

it('serves only anonymous metadata when unconfigured and never falls back to demo data', async () => {
  const response = await app.request(origin + '/api/auth/session', {}, {})
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toEqual({ configured: false, user: null, source: null, sessionId: null })
  expect((await app.request(origin + '/api/github/repositories', {}, {})).status).toBe(401)
  expect((await app.request(origin + '/api/unknown', {}, {})).status).toBe(404)
})

it('rejects mutations without matching Origin and enforces a configured canonical origin', async () => {
  const api = origin + '/api/github/targets/alice/tools/variables/PORT'
  for (const value of ['', 'null', 'https://different.example']) {
    const res = await app.request(api, { method: 'PUT', headers: { Origin: value } }, env)
    expect(res.status).toBe(403)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
    expect(res.headers.get('cache-control')).toBe('no-store')
  }
  expect((await app.request(api, { method: 'PUT', headers: { Origin: origin } }, env)).status).toBe(401)
  expect((await app.request('https://different.example/api/auth/login', {}, env)).status).toBe(403)
  expect((await app.request(origin + '/api/auth/logout', { method: 'POST' }, env)).status).toBe(403)
})

it('ties the OAuth cookie to the authenticated API and invalidates a revoked session', async () => {
  const github = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: 'mock-token', scope: 'repo' }))
    .mockResolvedValueOnce(Response.json({ login: 'alice', avatar_url: 'avatar' }))
    .mockResolvedValueOnce(Response.json([{ id: 1, full_name: 'alice/tools' }]))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
  vi.stubGlobal('fetch', github)
  const login = await app.request(origin + '/api/auth/login', {}, env)
  const state = new URL(login.headers.get('location')!).searchParams.get('state')
  const callback = await app.request(origin + '/api/auth/callback?code=test&state=' + state,
    { headers: { Cookie: login.headers.get('set-cookie')!.split(';')[0]! } }, env)
  const cookie = callback.headers.getSetCookie().find(h => h.startsWith('__Host-gh-sec-session='))!.split(';')[0]!
  const info = await app.request(origin + '/api/auth/session', { headers: { Cookie: cookie } }, env)
  const { sessionId } = await info.json() as { sessionId: string }
  const headers = { Cookie: cookie, Origin: origin, 'X-GhSec-Session': sessionId }
  const stale = await app.request(origin + '/api/github/targets/alice/tools/variables/PORT', {
    method: 'PUT', headers: { ...headers, 'X-GhSec-Session': 'previous-session' },
  }, env)
  expect(stale.status).toBe(401)
  expect(stale.headers.get('set-cookie')).toBeNull()
  expect(github).toHaveBeenCalledTimes(2)
  const path = origin + '/api/github/repositories'
  const data = await app.request(path, { headers }, env)
  expect(await data.json()).toMatchObject({ items: [{ full_name: 'alice/tools' }] })
  expect(data.headers.get('cache-control')).toBe('no-store')
  const revoked = await app.request(path, { headers }, env)
  expect(revoked.status).toBe(401)
  expect(revoked.headers.get('set-cookie')).toContain('Max-Age=0')
  const logout = await app.request(origin + '/api/auth/logout', { headers, method: 'POST' }, env)
  expect(logout.status).toBe(204)
  expect(logout.headers.getSetCookie()).toHaveLength(2)
})
