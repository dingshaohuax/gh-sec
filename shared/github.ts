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
export type ConfigName = { kind: 'Secret' | 'Variable'; name: string; group?: string }
export const prefix = { Secret: 'GHSEC_SEC_', Variable: 'GHSEC_VAR_' } as const
const groupedPrefix = { Secret: 'GHSEC_GSEC_', Variable: 'GHSEC_GVAR_' }
const groupPrefix = 'GHSEC_GROUP_'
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

export function validateGroupId(id: string) {
  if (!/^[A-F0-9]{16}$/.test(id)) throw new Error('配置组标识无效。')
}

export function validateGroupName(name: string) {
  if (!name.trim() || name === '未分组') throw new Error('请填写有效的配置组名称。')
  if (name !== name.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) || [...name].length > 40) {
    throw new Error('配置组名称不能包含首尾空格或换行，最多 40 个字符。')
  }
  checkVariable(name)
}

export function validatePort(value: string) {
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) {
    throw new Error('端口号必须是 1 到 65535 之间的整数。')
  }
}

export function groupKey(id: string) {
  validateGroupId(id)
  return groupPrefix + id
}

export function sourceName({ kind, name, group }: ConfigName) {
  validateName(name)
  if (group === undefined) return prefix[kind] + name
  validateGroupId(group)
  return groupedPrefix[kind] + group + '_' + name
}

// Only the stable group ID appears in the storage key. Display names can change independently.
export function parseSourceName(key: string): ConfigName | { kind: 'Group'; id: string } | undefined {
  if (key.startsWith(groupPrefix)) {
    const id = key.slice(groupPrefix.length)
    validateGroupId(id)
    return { kind: 'Group', id }
  }
  for (const kind of ['Secret', 'Variable'] as const) {
    if (key.startsWith(prefix[kind])) {
      const name = key.slice(prefix[kind].length)
      validateName(name)
      return { kind, name }
    }
    if (key.startsWith(groupedPrefix[kind])) {
      const suffix = key.slice(groupedPrefix[kind].length)
      const split = suffix.indexOf('_')
      if (split < 0) throw new Error('配置组标识无效。')
      const group = suffix.slice(0, split)
      const name = suffix.slice(split + 1)
      validateGroupId(group)
      validateName(name)
      return { kind, name, group }
    }
  }
}

export function checkVariable(value: string) {
  if (!value.trim()) throw new Error('请填写配置值。')
  if (new TextEncoder().encode(value).length > 48 * 1024) throw new Error('配置值超过 48 KB。')
  if (/-----BEGIN [^-]*PRIVATE KEY-----|^ghsec:/i.test(value.trimStart())) {
    throw new Error('私钥或密文不能直接写入 Variable，请使用 Secret 保存原始敏感值。')
  }
}
