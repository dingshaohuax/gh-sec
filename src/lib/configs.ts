import { type GitHubApi, type Repository, type RepoVariable } from './github'
import { sealValue, type VaultKey } from './vault'

export type ConfigType = 'Secret' | 'Variable'
export type Config = { name: string; kind: ConfigType; value: string }
export type Store = Pick<GitHubApi,
  'listRepositories' | 'listVariables' | 'createVariable' | 'updateVariable' |
  'deleteVariable' | 'upsertVariable' | 'putSecret'>

const prefix = { Secret: 'GHSEC_SEC_', Variable: 'GHSEC_VAR_' }
export const sourceName = (item: Pick<Config, 'name' | 'kind'>) => prefix[item.kind] + item.name

export function validateName(name: string) {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || name.startsWith('GITHUB_')) {
    throw new Error('名称只能包含英文字母、数字和下划线，不能以数字或 GITHUB_ 开头。')
  }
}

export function parseConfigs(variables: RepoVariable[]): Config[] {
  const configs: Config[] = []
  const used = new Set<string>()
  for (const variable of variables) {
    const source = variable.name.toUpperCase()
    const kind = source.startsWith(prefix.Secret) ? 'Secret'
      : source.startsWith(prefix.Variable) ? 'Variable' : null
    if (!kind) continue
    const name = source.slice(prefix[kind].length)
    validateName(name)
    if (used.has(name)) throw new Error(`配置仓库中有多个同名配置 ${name}，请先在 GitHub 中处理。`)
    used.add(name)
    configs.push({ name, kind, value: variable.value })
  }
  return configs
}

export function writable(repo: Repository, source: string) {
  if (repo.full_name.toLowerCase() === source.toLowerCase()) return '配置仓库'
  if (repo.archived) return '已归档'
  if (repo.permissions?.push === false && !repo.permissions.admin) return '只读'
  return ''
}

export function checkVariable(value: string) {
  if (!value.trim()) throw new Error('请填写配置值。')
  if (new TextEncoder().encode(value).length > 48 * 1024) throw new Error('配置值超过 48 KB。')
  if (/-----BEGIN [^-]*PRIVATE KEY-----|^ghsec:/i.test(value.trimStart())) {
    throw new Error('私钥或密文不能直接写入 Variable，请使用 Secret 保存原始敏感值。')
  }
}

// Compare the managed subset only. This also detects a new vault created in another tab.
export async function ensureCurrent(api: Store, source: string, expected: Config[]) {
  const current = parseConfigs(await api.listVariables(source))
  const saved = new Map(current.map(item => [sourceName(item), item.value]))
  if (expected.length !== current.length || expected.some(item => saved.get(sourceName(item)) !== item.value)) {
    throw new Error('远程配置已变化，请刷新列表后重试。')
  }
}

export async function saveConfig(
  api: Store, source: string, configs: Config[], draft: Config, editing: boolean, key: VaultKey | null,
) {
  const { name, kind, value } = draft
  validateName(name)
  const existing = configs.find(item => item.name === name)
  if (editing ? existing?.kind !== kind : !!existing) throw new Error('配置名称重复或类型已改变。')
  if (!value.trim()) throw new Error('请填写配置值。')
  if (kind === 'Secret' && !key) throw new Error('请先解锁密钥。')
  if (kind === 'Variable') checkVariable(value)
  const saved = { name, kind, value: kind === 'Secret' ? await sealValue(key!, name, value) : value }
  await ensureCurrent(api, source, configs)
  if (editing) await api.updateVariable(source, sourceName(saved), saved.value)
  else await api.createVariable(source, sourceName(saved), saved.value)
  return saved
}
