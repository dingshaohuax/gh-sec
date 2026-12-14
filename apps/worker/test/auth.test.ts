import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authRouter, requireSession } from '../src/auth'
import type { Bindings, WorkerEnvironment } from '../src/env'

const app = new Hono<WorkerEnvironment>()
app.route('/api/auth', authRouter)
app.get('/api/github/test', requireSession, c => c.text(c.get('session').source))
app.get('/api/github/revoked', requireSession, c => c.body(null, 401))
const origin = 'https://app.example'
const env = {
  GITHUB_CLIENT_ID: 'test-client', GITHUB_CLIENT_SECRET: 'test-secret',
  SESSION_SECRET: 'test-only-strong-random-placeholder',
}
const user = { login: 'alice', avatar_url: 'https://avatars.githubusercontent.com/u/1' }
const token = { access_token: 'private-oauth-value', scope: 'user:email,repo' }
const github = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.stubGlobal('fetch', github)
})

afterEach(() => {
  github.mockReset()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function request(path: string, cookie = '', config: Bindings = env, host = origin, sessionId?: string) {
  return app.request(host + '/api/' + path, {
    method: path === 'auth/logout' ? 'POST' : 'GET',
    headers: { Cookie: cookie, ...(sessionId ? { 'X-GhSec-Session': sessionId } : {}) },
  }, config)
}

function cookieHeader(res: Response, name: string) {
  return res.headers.getSetCookie().find(c => c.startsWith('__Host-gh-sec-' + name + '='))!
}

async function start() {
  const res = await request('auth/login')
  const redirect = new URL(res.headers.get('location')!)
  const cookie = cookieHeader(res, 'oauth')
  return {
    redirect, cookie,
    browser: cookie.split(';')[0]!,
    callback: 'auth/callback?code=temporary&state=' + redirect.searchParams.get('state'),
  }
}

async function login(extra: Bindings = {}, response: typeof token & { expires_in?: number } = token, profile = user) {
  const flow = await start()
  github.mockResolvedValueOnce(Response.json(response)).mockResolvedValueOnce(Response.json(profile))
  const result = await request(flow.callback, flow.browser, { ...env, ...extra })
  return { ...flow, result, session: cookieHeader(result, 'session') }
}

async function metadata(cookie: string) {
  const res = await request('auth/session', cookie)
  return await res.json() as { sessionId: string }
}

describe('OAuth and session endpoints', () => {
  it('keeps OAuth secrets server-side, validates PKCE, and returns just the public profile', async () => {
    const { result, redirect, cookie, session } = await login({ ALLOWED_GITHUB_USER: 'ALICE' })
    expect(redirect.origin + redirect.pathname).toBe('https://github.com/login/oauth/authorize')
    expect(redirect.searchParams.get('redirect_uri')).toBe(origin + '/api/auth/callback')
    expect(redirect.searchParams.get('scope')).toBe('repo')
    expect(redirect.searchParams.get('code_challenge_method')).toBe('S256')
    expect(redirect.searchParams.get('state')).toHaveLength(43)
    expect(redirect.href).not.toContain(env.GITHUB_CLIENT_SECRET)
    expect(cookie).toContain('Max-Age=600')
    expect(cookie).not.toContain(redirect.searchParams.get('state'))
    expect(cookieHeader(result, 'oauth')).toContain('Max-Age=0')
    expect(result.headers.get('location')).toBe('/')
    const [url, options] = github.mock.calls[0]!
    expect(url).toBe('https://github.com/login/oauth/access_token')
    expect(options).toMatchObject({ method: 'POST', redirect: 'manual' })
    const params = options!.body as URLSearchParams
    expect(params.get('code')).toBe('temporary')
    expect(params.get('client_secret')).toBe(env.GITHUB_CLIENT_SECRET)
    expect(params.get('redirect_uri')).toBe(redirect.searchParams.get('redirect_uri'))
    const verifier = params.get('code_verifier')!
    expect(verifier).toHaveLength(43)
    expect(cookie).not.toContain(verifier)
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
    expect(Buffer.from(hash).toString('base64url')).toBe(redirect.searchParams.get('code_challenge'))
    expect(github.mock.calls[1]).toMatchObject(['https://api.github.com/user', {
      headers: { Authorization: 'Bearer ' + token.access_token }, redirect: 'manual',
    }])
    for (const value of [cookie, session]) {
      for (const flag of ['HttpOnly', 'Secure', 'Path=/', 'SameSite=Lax']) expect(value).toContain(flag)
      expect(value).not.toContain(token.access_token)
    }
    expect(session).toContain('Max-Age=28800')
    const browser = session.split(';')[0]!
    const info = await metadata(browser)
    expect(info).toEqual({
      configured: true, user, source: 'alice/gh-sec', sessionId: expect.stringMatching(/^[\w-]{43}$/),
    })
    const source = await request('github/test', browser, { ...env, STORAGE_REPO: 'team/store' }, origin, info.sessionId)
    expect(await source.text()).toBe('team/store')
    const logout = await request('auth/logout', browser, env, origin, info.sessionId)
    expect(logout.status).toBe(204)
    expect(cookieHeader(logout, 'session')).toContain('Max-Age=0')
    expect(cookieHeader(logout, 'oauth')).toContain('Max-Age=0')
    expect(github).toHaveBeenCalledTimes(2)
  })

  it('rejects stale tabs without clearing the new session or signing it out', async () => {
    const first = (await login()).session.split(';')[0]!
    const next = (await login({}, token, { ...user, login: 'bob' })).session.split(';')[0]!
    const firstId = (await metadata(first)).sessionId
    const nextId = (await metadata(next)).sessionId
    expect(firstId).not.toBe(nextId)
    for (const path of ['github/test', 'auth/logout']) {
      for (const staleId of [undefined, firstId]) {
        const denied = await request(path, next, env, origin, staleId)
        expect(denied.status).toBe(401)
        expect(denied.headers.get('set-cookie')).toBeNull()
      }
    }
    const current = await request('github/test', next, env, origin, nextId)
    expect(await current.text()).toBe('bob/gh-sec')
    expect((await request('auth/logout')).status).toBe(204)
    expect(await metadata('')).toEqual({ configured: true, user: null, source: null, sessionId: null })
  })

  it('fails closed without a strong key, on an untrusted host, or with a nonlocal HTTP origin', async () => {
    for (const config of [
      {}, { ...env, SESSION_SECRET: 'too short' }, { ...env, APP_ORIGIN: 'https://other.example' },
      { ...env, STORAGE_REPO: 'user/repo.git' }, { ...env, STORAGE_REPO: 'https://github.com/user/repo' },
    ]) {
      expect((await request('auth/login', '', config)).headers.get('location')).toBe('/?error=auth_config')
      expect(await (await request('auth/session', '', config)).json()).toEqual({
        configured: false, user: null, source: null, sessionId: null,
      })
    }
    const http = await request('auth/login', '', env, 'http://app.example')
    expect(http.headers.get('location')).toBe('/?error=auth_config')
    const local = await request('auth/login', '', env, 'http://localhost:5173')
    expect(local.headers.get('set-cookie')).not.toContain('Secure')
    expect(new URL(local.headers.get('location')!).searchParams.get('redirect_uri'))
      .toBe('http://localhost:5173/api/auth/callback')
    expect(github).not.toHaveBeenCalled()
  })

  it('rejects a missing, stale, or mismatched login cookie before exchanging a code', async () => {
    const { callback, browser } = await start()
    const other = await start()
    for (const cookie of ['', other.browser, browser + 'x']) {
      expect((await request(callback, cookie)).headers.get('location')).toBe('/?error=auth_state')
    }
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 601_000)
    expect((await request(callback, browser)).headers.get('location')).toBe('/?error=auth_state')
    expect(github).not.toHaveBeenCalled()
  })

  it('refuses insufficient scopes and users outside the allowlist', async () => {
    const denied = await login({}, { ...token, scope: 'public_repo' })
    expect(denied.result.headers.get('location')).toBe('/?error=auth_denied')
    expect(denied.session).toBeUndefined()
    expect(github).toHaveBeenCalledTimes(1)
    github.mockReset()
    const unauthorized = await login({ ALLOWED_GITHUB_USER: 'bob' })
    expect(unauthorized.result.headers.get('location')).toBe('/?error=auth_user')
    expect(unauthorized.session).toBeUndefined()
  })

  it('keeps upstream errors and authorization details out of redirects', async () => {
    const { callback, browser } = await start()
    github.mockRejectedValueOnce(new Error('private provider detail'))
    const res = await request(callback, browser)
    expect(res.headers.get('location')).toBe('/?error=auth_failed')
    expect(cookieHeader(res, 'oauth')).toContain('Max-Age=0')
    expect(cookieHeader(res, 'session')).toBeUndefined()
  })

  it('clears a session after GitHub refuses its token', async () => {
    const { session } = await login()
    const browser = session.split(';')[0]!
    const revoked = await request('github/revoked', browser, env, origin, (await metadata(browser)).sessionId)
    expect(revoked.status).toBe(401)
    expect(cookieHeader(revoked, 'session')).toContain('Max-Age=0')
  })

  it('binds encrypted sessions to their purpose, host, client ID, allowlist, and expiry', async () => {
    const { session, browser } = await login({}, { ...token, expires_in: 60 })
    const auth = session.split(';')[0]!
    const { sessionId } = await metadata(auth)
    expect(session).toContain('Max-Age=60')
    for (const value of ['', browser.replace('-oauth=', '-session='), auth + 'x']) {
      expect((await request('github/test', value, env, origin, sessionId)).status).toBe(401)
    }
    for (const changes of [{ GITHUB_CLIENT_ID: 'other' }, { SESSION_SECRET: 'z'.repeat(32) }, { ALLOWED_GITHUB_USER: 'bob' }]) {
      expect((await request('github/test', auth, { ...env, ...changes }, origin, sessionId)).status).toBe(401)
    }
    expect((await request('github/test', auth, env, 'https://alias.example', sessionId)).status).toBe(401)
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 61_000)
    expect((await request('github/test', auth, env, origin, sessionId)).status).toBe(401)
  })
})
