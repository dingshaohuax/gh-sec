import type { SessionInfo } from '../../../../shared/github'

const errors = new Map([
  ['auth_config', 'GitHub 登录尚未配置，请检查 Worker 设置。'],
  ['auth_state', '授权链接已过期，请在当前浏览器重新登录。'],
  ['auth_denied', '授权已取消或缺少 repo 权限，请重新授权。'],
  ['auth_user', '当前 GitHub 账号没有此站点的访问权限。'],
  ['auth_failed', 'GitHub 授权失败，请稍后再试。'],
])

export function loginError(code: string | null): string {
  return code ? errors.get(code) ?? 'GitHub 登录失败，请重试。' : ''
}

const options: RequestInit = {
  cache: 'no-store', referrerPolicy: 'same-origin', credentials: 'same-origin', redirect: 'error',
}

export async function readSession(): Promise<SessionInfo> {
  const response = await fetch('/api/auth/session', options)
  if (!response.ok) throw new Error('暂时无法连接登录服务。')
  const { configured, user, source, sessionId } = await response.json() as SessionInfo
  if (typeof configured !== 'boolean' || (user && (!configured || !user.login || !source || !sessionId))) {
    throw new Error('登录服务返回的数据不完整。')
  }
  return { configured, user, source, sessionId }
}

export async function logout(sessionId: string) {
  const response = await fetch('/api/auth/logout', {
    ...options, method: 'POST', headers: { 'X-GhSec-Session': sessionId },
  })
  if (response.status !== 204 && response.status !== 401) throw new Error('退出登录失败，请重试。')
}

// Another tab may have replaced the HttpOnly cookie while this page was open.
export function watchSession(sessionId: string, expired: () => void, signal: AbortSignal) {
  function check() {
    if (signal.aborted) return
    void readSession().then(next => {
      if (!signal.aborted && next.sessionId !== sessionId) expired()
    }).catch(() => { /* Worker also checks the session ID on every request. */ })
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check() }, { signal })
  if (typeof BroadcastChannel === 'undefined') return
  const channel = new BroadcastChannel('gh-sec-session')
  channel.onmessage = check
  channel.postMessage('check')
  signal.addEventListener('abort', () => {
    channel.postMessage('check')
    channel.close()
  }, { once: true })
}
