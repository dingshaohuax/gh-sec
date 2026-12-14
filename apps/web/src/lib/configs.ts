import { checkVariable, prefix, validateName } from '../../../../shared/github'
import { type GitHubApi, type Repository, type RepoVariable } from './github'
import { resealValue, sealValue, verifyValue } from './vault'

export type ConfigType = 'Secret' | 'Variable'
export type Config = { name: string; kind: ConfigType; value: string }
export type Store = Pick<GitHubApi,
  'listRepositories' | 'listVariables' | 'createVariable' | 'updateVariable' |
  'deleteVariable' | 'upsertVariable' | 'putSecret' | 'vaultKey'>

export { checkVariable, validateName }
export const sourceName = (item: Pick<Config, 'name' | 'kind'>) => prefix[item.kind] + item.name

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

// Compare the managed subset only. This also detects a new vault created in another tab.
export async function ensureCurrent(api: Store, source: string, expected: Config[]) {
  const current = parseConfigs(await api.listVariables(source))
  const saved = new Map(current.map(item => [sourceName(item), item.value]))
  if (expected.length !== current.length || expected.some(item => saved.get(sourceName(item)) !== item.value)) {
    throw new Error('远程配置已变化，请刷新列表后重试。')
  }
}

export async function saveConfig(
  api: Store, source: string, configs: Config[], draft: Config, original?: Config,
) {
  const { name, kind, value } = draft
  validateName(name)
  if (original && (original.kind !== kind || !configs.some(item =>
    item.name === original.name && item.kind === kind && item.value === original.value))) {
    throw new Error('原配置已变化，请刷新列表后重试。')
  }
  if (name !== original?.name && configs.some(item => item.name === name)) {
    throw new Error('配置名称已存在，请使用其他名称。')
  }
  const keepSecret = original && kind === 'Secret' && name !== original.name && value === ''
  if (!keepSecret && !value.trim()) throw new Error('请填写配置值。')
  const saved = { name, kind, value }
  if (kind === 'Secret') {
    const key = await api.vaultKey(source)
    if (keepSecret) {
      saved.value = await resealValue(key, original.name, name, original.value)
    } else {
      // A different deployment may use a different root for the same repository.
      const reference = original ?? configs.find(item => item.kind === 'Secret')
      if (reference) await verifyValue(key, reference.name, reference.value)
      saved.value = await sealValue(key, name, value)
    }
  } else {
    checkVariable(value)
  }
  await ensureCurrent(api, source, configs)
  if (!original) await api.createVariable(source, sourceName(saved), saved.value)
  else if (name === original.name) await api.updateVariable(source, sourceName(original), saved.value)
  else await api.updateVariable(source, sourceName(original), saved.value, sourceName(saved))
  return saved
}
