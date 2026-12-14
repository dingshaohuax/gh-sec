export type GitHubUser = { login: string; avatar_url: string }
export type Repository = {
  id: number
  full_name: string
  private: boolean
  archived: boolean
  fork: boolean
  language?: string | null
  permissions?: { admin?: boolean; push?: boolean }
}
export type RepoVariable = { name: string; value: string; updated_at: string }
export type RepoSecret = { name: string; updated_at: string }
export const prefix = { Secret: 'GHSEC_SEC_', Variable: 'GHSEC_VAR_' } as const
export const secretPrefix = 'ghsec:v2:'

export function splitSecret(value: string) {
  if (!value.startsWith(secretPrefix)) return
  const [iv, payload, extra] = value.slice(secretPrefix.length).split(':', 3)
  if (iv && payload && extra === undefined) return { iv, payload }
}

export type SessionInfo = {
  configured: boolean
  user: GitHubUser | null
  source: string | null
  sessionId: string | null
}

export function validRepo(fullName: string): boolean {
  return /^[\w-]+\/[\w.-]+$/.test(fullName) && !/\/\.{1,2}$|\.git$/i.test(fullName)
}

export function validateName(name: string) {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || name.startsWith('GITHUB_')) {
    throw new Error('名称只能包含英文字母、数字和下划线，不能以数字或 GITHUB_ 开头。')
  }
}

export function checkVariable(value: string) {
  if (!value.trim()) throw new Error('请填写配置值。')
  if (new TextEncoder().encode(value).length > 48 * 1024) throw new Error('配置值超过 48 KB。')
  if (/-----BEGIN [^-]*PRIVATE KEY-----|^ghsec:/i.test(value.trimStart())) {
    throw new Error('私钥或密文不能直接写入 Variable，请使用 Secret 保存原始敏感值。')
  }
}
