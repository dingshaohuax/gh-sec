import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isPublicKey } from './authConfig'

const base = 'https://example.github.io/gh-sec/'
const project = 'https://project.supabase.co'
const publicKey = 'sb_publishable_mock_key'
const jwt = (role: string) => 'header.' + btoa(JSON.stringify({ role })).replace(/=+$/, '') + '.mock'

describe('Supabase configuration', () => {
  it('allows public credentials only', () => {
    expect(isPublicKey(publicKey)).toBe(true)
    expect(isPublicKey(jwt('anon'))).toBe(true)
    for (const key of [jwt('service_role'), jwt('authenticated'), 'sb_secret_mock', '', 'bad.jwt.key']) {
      expect(isPublicKey(key)).toBe(false)
    }
  })

  it('rejects insecure endpoints and accepts a local anon key', async () => {
    vi.stubEnv('VITE_SUPABASE_URL', 'http://project.example')
    expect((await import('./auth')).authConfigured).toBe(false)
    vi.resetModules()
    vi.stubEnv('VITE_SUPABASE_URL', 'http://127.0.0.1:54321')
    vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', '')
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', jwt('anon'))
    expect((await import('./auth')).authConfigured).toBe(true)
  })
})

const assign = vi.fn<(url: string) => void>()
const fetchMock = vi.fn<typeof fetch>()
const stored = new Map<string, string>()

function visit(path: string) {
  const location = Object.assign(new URL(base + path), { assign })
  vi.stubGlobal('location', location)
  vi.stubGlobal('window', { location })
  vi.stubGlobal('document', {})
  vi.stubGlobal('history', {
    replaceState: (_state: unknown, _title: string, url: string) => { location.href = url },
  })
}

beforeEach(() => {
  vi.resetModules()
  vi.stubEnv('VITE_SUPABASE_URL', project)
  vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', publicKey)
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => stored.set(k, v),
    removeItem: (k: string) => stored.delete(k),
  })
  visit('#/settings')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  stored.clear()
})

describe('GitHub OAuth with the Supabase SDK', () => {
  it('round trips a single-use PKCE verifier and never persists sessions or tokens', async () => {
    const auth = await import('./auth')
    expect(await auth.completeLogin()).toBeNull()
    expect(location.hash).toBe('#/settings')
    await auth.startLogin()
    const redirect = new URL(assign.mock.calls[0]![0])
    expect(redirect.origin + redirect.pathname).toBe(project + '/auth/v1/authorize')
    expect(redirect.searchParams.get('provider')).toBe('github')
    expect(redirect.searchParams.get('scopes')).toBe('repo')
    expect(redirect.searchParams.get('redirect_to')).toBe(base)
    expect(redirect.searchParams.get('code_challenge_method')).toBe('s256')
    expect(stored.size).toBe(1)
    const verifier = JSON.parse(Array.from(stored.values())[0]!)
    visit('?code=temporary')
    fetchMock.mockImplementationOnce(async (url, init) => {
      expect(location.href).toBe(base)
      expect(String(url)).toBe(project + '/auth/v1/token?grant_type=pkce')
      expect(JSON.parse(String(init?.body))).toEqual({ auth_code: 'temporary', code_verifier: verifier })
      return Response.json({
        access_token: 'supabase', refresh_token: 'refresh', provider_token: 'github',
        token_type: 'bearer', expires_in: 3600, user: { id: 'test' },
      })
    })
    const tokens = await Promise.all([auth.completeLogin(), auth.completeLogin()])
    expect(tokens).toEqual(['github', 'github'])
    expect(await auth.completeLogin()).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(stored.size).toBe(0)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await auth.logout()
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/auth/v1/logout?scope=local')
    expect(stored.size).toBe(0)
  })

  it.each(['#error=access_denied&error_description=unsafe', '#access_token=unsafe', '?code=unverified'])(
    'cleans up and refuses an invalid callback %s', async path => {
      visit(path)
      const auth = await import('./auth')
      await expect(auth.completeLogin()).rejects.toThrow(/登录/)
      expect(location.href).toBe(base)
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('clears the verifier after authorization is cancelled', async () => {
    const auth = await import('./auth')
    await auth.startLogin()
    expect(stored.size).toBe(1)
    visit('#error=access_denied&error_description=private')
    await expect(auth.completeLogin()).rejects.toThrow(/^GitHub 登录已取消或授权失败，请重试。$/)
    expect(stored.size).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('clears the callback URL even if browser storage is blocked', async () => {
    const auth = await import('./auth')
    vi.stubGlobal('sessionStorage', {
      getItem: () => { throw new DOMException('blocked') },
      setItem: () => { throw new DOMException('blocked') },
    })
    await expect(auth.startLogin()).rejects.toThrow(/会话存储/)
    expect(assign).not.toHaveBeenCalled()
    visit('?code=temporary')
    await expect(auth.completeLogin()).rejects.toThrow(/会话存储/)
    expect(location.href).toBe(base)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not use a Supabase access token when the provider token is missing', async () => {
    const auth = await import('./auth')
    await auth.startLogin()
    visit('?code=temporary')
    fetchMock.mockResolvedValueOnce(Response.json({
      access_token: 'supabase', refresh_token: 'refresh',
      token_type: 'bearer', expires_in: 3600, user: { id: 'test' },
    }))
    await expect(auth.completeLogin()).rejects.toThrow(/GitHub 授权/)
    expect(stored.size).toBe(0)
  })
})
