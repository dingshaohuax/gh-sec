import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { validRepo } from '../../../shared/github'
import { storageRepo, type Bindings, type WorkerEnvironment } from './env'
import { challenge, clearCookie, randomValue, readCookie, writeCookie } from './session'

type RequestContext = Context<WorkerEnvironment>
const sessionLifetime = 8 * 60 * 60
const agent = 'gh-sec'

function settings(c: RequestContext) {
  const id = c.env.GITHUB_CLIENT_ID?.trim()
  const secret = c.env.GITHUB_CLIENT_SECRET?.trim()
  if (!id || !secret || (c.env.SESSION_SECRET?.trim().length ?? 0) < 32) return null
  const source = c.env.STORAGE_REPO?.trim()
  if (source && !validRepo(source)) return null
  const request = new URL(c.req.url)
  if (request.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(request.hostname)) return null
  const origin = c.env.APP_ORIGIN?.trim().replace(/\/$/, '') || request.origin
  if (origin !== request.origin) return null
  return { id, secret, callback: origin + '/api/auth/callback' }
}

function allowed(env: Bindings, login: string) {
  const expected = env.ALLOWED_GITHUB_USER?.trim()
  return !expected || login.toLowerCase() === expected.toLowerCase()
}

async function currentSession(c: RequestContext) {
  const session = await readCookie(c, 'session')
  if (!session?.sessionId || !allowed(c.env, session.user.login)) return null
  return session
}

// The browser shares cookies across tabs. The page keeps this identifier in
// memory so an old page cannot act as an account signed in from another tab.
function differentSession(c: RequestContext, sessionId: string) {
  return c.req.header('X-GhSec-Session') !== sessionId
}

export const requireSession: MiddlewareHandler<WorkerEnvironment> = async (c, next) => {
  const session = settings(c) && await currentSession(c)
  if (!session) return c.json({ error: 'GitHub 登录已失效，请重新登录。' }, 401)
  if (differentSession(c, session.sessionId)) return c.json({ error: '登录账号已更改，请刷新页面。' }, 401)
  c.set('session', { ...session, source: storageRepo(c.env, session.user.login) })
  await next()
  if (c.res.status === 401) clearCookie(c, 'session')
}

export const authRouter = new Hono<WorkerEnvironment>()

authRouter.get('/session', async c => {
  const configured = !!settings(c)
  const session = configured ? await currentSession(c) : null
  return c.json({
    configured,
    user: session?.user ?? null,
    source: session ? storageRepo(c.env, session.user.login) : null,
    sessionId: session?.sessionId ?? null,
  })
})

authRouter.get('/login', async c => {
  const config = settings(c)
  if (!config) return c.redirect('/?error=auth_config')
  const state = randomValue()
  const verifier = randomValue()
  const params = new URLSearchParams({
    client_id: config.id, redirect_uri: config.callback, scope: 'repo', state,
    code_challenge_method: 'S256', code_challenge: await challenge(verifier),
  })
  await writeCookie(c, 'oauth', { state, verifier }, 600)
  return c.redirect('https://github.com/login/oauth/authorize?' + params.toString())
})

type TokenResponse = { access_token?: string; scope?: string; expires_in?: number; error?: string }

authRouter.get('/callback', async c => {
  const config = settings(c)
  clearCookie(c, 'oauth')
  if (!config) return c.redirect('/?error=auth_config')
  const oauth = await readCookie(c, 'oauth')
  if (!oauth || oauth.state !== c.req.query('state')) return c.redirect('/?error=auth_state')
  const code = c.req.query('code')
  if (c.req.query('error') || !code) return c.redirect('/?error=auth_denied')

  try {
    const response = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15_000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': agent },
      body: new URLSearchParams({
        client_id: config.id, client_secret: config.secret, redirect_uri: config.callback,
        code, code_verifier: oauth.verifier,
      }),
    })
    if (!response.ok) return c.redirect('/?error=auth_failed')
    const { access_token: token, scope, expires_in, error } = await response.json() as TokenResponse
    if (error === 'incorrect_client_credentials' || error === 'redirect_uri_mismatch') return c.redirect('/?error=auth_config')
    if (error || typeof token !== 'string' || !token) return c.redirect('/?error=auth_failed')
    if (!scope?.split(/[,\s]+/).includes('repo')) return c.redirect('/?error=auth_denied')
    const maxAge = Math.min(sessionLifetime, expires_in ?? sessionLifetime)
    if (!Number.isInteger(maxAge) || maxAge <= 0) return c.redirect('/?error=auth_failed')

    const profile = await fetch('https://api.github.com/user', {
      redirect: 'manual', signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token,
        'User-Agent': agent, 'X-GitHub-Api-Version': '2026-03-10',
      },
    })
    if (!profile.ok) return c.redirect('/?error=auth_failed')
    const { login, avatar_url } = await profile.json() as { login: string; avatar_url: string }
    if (typeof login !== 'string' || !login || typeof avatar_url !== 'string') return c.redirect('/?error=auth_failed')
    if (!allowed(c.env, login)) return c.redirect('/?error=auth_user')
    await writeCookie(c, 'session', { token, user: { login, avatar_url }, sessionId: randomValue() }, maxAge)
    return c.redirect('/')
  } catch {
    return c.redirect('/?error=auth_failed')
  }
})

authRouter.post('/logout', async c => {
  const session = settings(c) && await currentSession(c)
  if (session && differentSession(c, session.sessionId)) return c.json({ error: '登录账号已更改，请刷新页面。' }, 401)
  clearCookie(c, 'session')
  clearCookie(c, 'oauth')
  return c.body(null, 204)
})
