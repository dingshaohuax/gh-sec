import { validRepo } from '../../../shared/github'

const encoder = new TextEncoder()
const salt = encoder.encode('gh-sec:hkdf:v1')

// SESSION_SECRET must be high-entropy random material shared by the deployments.
function rootKey(secret: string, usage: 'deriveKey' | 'deriveBits') {
  const root = secret.trim()
  if (root.length < 32) throw new Error('SESSION_SECRET 至少需要 32 个随机字符。')
  return crypto.subtle.importKey('raw', encoder.encode(root), 'HKDF', false, [usage])
}

function params(purpose: 'cookie' | 'vault', context: Uint8Array) {
  const info = new Uint8Array([...encoder.encode(purpose + ':'), ...context])
  return { name: 'HKDF', hash: 'SHA-256', salt, info }
}

export async function deriveCookieKey(secret: string, aad: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    params('cookie', aad), await rootKey(secret, 'deriveKey'),
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  )
}

export async function deriveVaultKey(secret: string, id: number, source: string): Promise<string> {
  const repo = source.trim().toLowerCase()
  if (!Number.isSafeInteger(id) || id <= 0 || !validRepo(repo)) throw new Error('无效的 GitHub 用户或配置仓库。')
  // Persisted ciphertext depends on this encoding. Keep it independent of the
  // OAuth app, browser session, and host so local and hosted instances agree.
  const context = encoder.encode(JSON.stringify([id, repo]))
  const key = await crypto.subtle.deriveBits(params('vault', context), await rootKey(secret, 'deriveBits'), 256)
  return btoa(String.fromCharCode(...new Uint8Array(key)))
}
