import { afterEach, expect, it, vi } from 'vitest'
import { loginError, logout, readSession } from './auth'

afterEach(() => { vi.unstubAllGlobals() })

it('uses an allowlist for messages from the login redirect', () => {
  expect(loginError(null)).toBe('')
  expect(loginError('auth_state')).toContain('过期')
  expect(loginError('untrusted-error')).not.toContain('untrusted-error')
})

it('only reads session metadata and posts logout to same-origin routes', async () => {
  const user = { login: 'alice', avatar_url: 'avatar' }
  const session = { configured: true, user, source: 'alice/gh-sec', sessionId: 'signed-in' }
  const request = vi.fn().mockResolvedValueOnce(Response.json(session))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', request)
  expect(await readSession()).toEqual(session)
  await logout('signed-in')
  expect(request).toHaveBeenCalledWith('/api/auth/session', expect.objectContaining({
    credentials: 'same-origin', cache: 'no-store', redirect: 'error',
  }))
  expect(request).toHaveBeenCalledWith('/api/auth/logout', expect.objectContaining({
    method: 'POST', headers: { 'X-GhSec-Session': 'signed-in' },
  }))
})

it('treats unavailable authentication separately from an anonymous session', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ configured: false, user: null, source: null, sessionId: null }))
    .mockResolvedValueOnce(new Response('error', { status: 500 }))
    .mockResolvedValueOnce(new Response('error', { status: 403 }))
  vi.stubGlobal('fetch', request)
  expect((await readSession()).configured).toBe(false)
  await expect(readSession()).rejects.toThrow()
  await expect(logout('signed-in')).rejects.toThrow()
})

it('rejects an authenticated response without a tab session identifier', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
    configured: true, user: { login: 'alice' }, source: 'alice/gh-sec',
  })))
  await expect(readSession()).rejects.toThrow('不完整')
})
