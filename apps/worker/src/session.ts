import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { WorkerEnvironment } from './env'

type RequestContext = Context<WorkerEnvironment>
type Cookies = {
  oauth: { state: string; verifier: string }
  session: Omit<WorkerEnvironment['Variables']['session'], 'source'> & { sessionId: string }
}
type Purpose = keyof Cookies
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function randomValue(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)))
}

export async function challenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))))
}

function cookie(c: RequestContext, purpose: Purpose) {
  const secure = new URL(c.req.url).protocol === 'https:'
  const name = (secure ? '__Host-' : '') + 'gh-sec-' + purpose
  return { name, options: { path: '/', secure, httpOnly: true, sameSite: 'Lax' as const } }
}

async function cookieKey(c: RequestContext) {
  // SESSION_SECRET is high-entropy random material, not a human password.
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(c.env.SESSION_SECRET))
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

function aad(c: RequestContext, name: string) {
  return encoder.encode(JSON.stringify(['v1', name, new URL(c.req.url).origin, c.env.GITHUB_CLIENT_ID]))
}

export async function writeCookie<K extends Purpose>(
  c: RequestContext, purpose: K, data: Cookies[K], maxAge: number,
) {
  const { name, options } = cookie(c, purpose)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const payload = JSON.stringify({ expires: Date.now() + maxAge * 1000, data })
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(c, name) }, await cookieKey(c), encoder.encode(payload),
  )
  const value = base64url(new Uint8Array([...iv, ...new Uint8Array(sealed)]))
  if (value.length > 3800) throw new Error('登录信息超出浏览器限制。')
  setCookie(c, name, value, { ...options, maxAge })
}

export async function readCookie<K extends Purpose>(c: RequestContext, purpose: K): Promise<Cookies[K] | null> {
  const { name } = cookie(c, purpose)
  const value = getCookie(c, name)
  if (!value || value.length > 3800 || !/^[\w-]+$/.test(value)) return null
  try {
    const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
    const bytes = Uint8Array.from(raw, ch => ch.charCodeAt(0))
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: aad(c, name) },
      await cookieKey(c), bytes.slice(12),
    )
    const { data, expires } = JSON.parse(decoder.decode(decrypted))
    return Number.isFinite(expires) && expires > Date.now() ? data : null
  } catch {
    return null
  }
}

export function clearCookie(c: RequestContext, purpose: Purpose) {
  const { name, options } = cookie(c, purpose)
  deleteCookie(c, name, options)
}
