import { isPublicKey } from './authConfig'

const projectUrl = import.meta.env.VITE_SUPABASE_URL?.trim().replace(/\/+$/, '') || ''
const publicKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim()
  || import.meta.env.VITE_SUPABASE_ANON_KEY?.trim() || ''

function validUrl(value: string): boolean {
  try {
    const url = new URL(value)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.username || url.password || url.search || url.hash) return false
    return url.protocol === 'https:' || (local && url.protocol === 'http:')
  } catch {
    return false
  }
}

export const authConfigured = validUrl(projectUrl) && isPublicKey(publicKey)

function verifierKey() {
  return `gh-sec:pkce:${location.pathname}:${projectUrl}`
}

async function createAuth(savedVerifier?: string) {
  const { AuthClient } = await import('@supabase/supabase-js')
  // Isolate SDK session broadcasts per page. Only the current PKCE verifier
  // must survive the redirect in this tab.
  const storageKey = `gh-sec:${crypto.randomUUID()}`
  const verifier = storageKey + '-code-verifier'
  const memory = new Map<string, string>()
  if (savedVerifier) memory.set(verifier, savedVerifier)
  return new AuthClient({
    url: projectUrl + '/auth/v1',
    headers: { apikey: publicKey, Authorization: `Bearer ${publicKey}` },
    flowType: 'pkce',
    autoRefreshToken: false,
    detectSessionInUrl: false,
    storageKey,
    persistSession: true, // Required for the SDK to use our storage adapter.
    storage: {
      getItem(key) {
        return memory.get(key) ?? null
      },
      setItem(key, value) {
        if (key === verifier) sessionStorage.setItem(verifierKey(), value)
        memory.set(key, value)
      },
      removeItem(key) {
        memory.delete(key)
      },
    },
  })
}

let session: Awaited<ReturnType<typeof createAuth>> | undefined
let exchange: Promise<string | null> | undefined

export async function startLogin(): Promise<void> {
  if (!authConfigured) throw new Error('请先配置 Supabase 项目地址和公开密钥。')
  if (!globalThis.crypto?.subtle) throw new Error('请使用 HTTPS 或 localhost 打开页面。')

  let auth: typeof session
  try {
    auth = await createAuth()
    const { error } = await auth.signInWithOAuth({
      provider: 'github',
      options: { scopes: 'repo', redirectTo: location.origin + location.pathname },
    })
    if (error) throw error
  } catch {
    throw new Error('无法启动 GitHub 登录，请检查网络和浏览器的会话存储权限。')
  } finally {
    await auth?.dispose()
  }
}

async function handleCallback(): Promise<string | null> {
  const url = new URL(location.href)
  const query = url.searchParams
  const fragment = new URLSearchParams(url.hash.substring(1))
  const failed = ['error', 'error_code', 'error_description', 'access_token', 'provider_token', 'refresh_token']
    .some(key => query.has(key) || fragment.has(key))
  if (!query.has('code') && !failed) return null

  // Strip credentials before loading the SDK or making any requests.
  history.replaceState(history.state, '', url.origin + url.pathname)
  const code = query.get('code')
  let verifier: string | null
  try {
    verifier = sessionStorage.getItem(verifierKey())
    sessionStorage.removeItem(verifierKey())
  } catch {
    throw new Error('浏览器禁止会话存储，请启用后重新登录。')
  }
  if (failed || !code) throw new Error('GitHub 登录已取消或授权失败，请重试。')
  if (!authConfigured) throw new Error('请检查 Supabase 登录配置。')
  if (!verifier) throw new Error('登录请求已失效，请在当前标签页重新登录。')

  let auth: typeof session
  try {
    auth = await createAuth(verifier)
    const { data, error } = await auth.exchangeCodeForSession(code)
    if (error) throw error
    if (!data.session?.provider_token) throw new Error('缺少 GitHub 授权。')
    session = auth
    return data.session.provider_token
  } catch {
    await auth?.dispose()
    throw new Error('未获得 GitHub 授权，请检查登录配置并重新登录。')
  }
}

// StrictMode may run the effect twice. Share only the in-flight exchange,
// then release the promise so it doesn't retain the provider token.
export async function completeLogin(): Promise<string | null> {
  exchange ??= handleCallback().finally(() => { exchange = undefined })
  return exchange
}

export async function logout(): Promise<void> {
  const auth = session
  session = undefined
  if (!auth) return
  try {
    await auth.signOut({ scope: 'local' })
  } finally {
    await auth.dispose()
  }
}
