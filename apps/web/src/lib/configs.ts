import {
  checkVariable, parseSourceName, sourceName, validateGroupId, validateGroupName, validateName, validatePort, type ConfigName,
} from '../../../../shared/github'
import { type GitHubApi, type Repository, type RepoVariable } from './github'
import { resealValue, sealValue, verifyValue } from './vault'

export type Group = { id: string; name: string }
export type ConfigType = ConfigName['kind']
export type Config = ConfigName & { value: string }
export type Store = Pick<GitHubApi,
  'listRepositories' | 'listVariables' | 'createVariable' | 'updateVariable' |
  'deleteVariable' | 'upsertVariable' | 'putSecret' | 'vaultKey'>

export { checkVariable, groupKey, sourceName, validateGroupName, validateName, validatePort } from '../../../../shared/github'

// Bind selections and encrypted Secrets to their source, preserving the original AAD for ungrouped items.
export function configId({ name, group }: Pick<Config, 'name' | 'group'>) {
  return group === undefined ? name : group + ':' + name
}

export function parseLibrary(variables: RepoVariable[]) {
  const configs: Config[] = []
  const groups: Group[] = []
  const used = new Set<string>()
  for (const { name, value } of variables) {
    const entry = parseSourceName(name.toUpperCase())
    if (!entry) continue
    if (entry.kind === 'Group') {
      validateGroupName(value)
      if (groups.some(g => g.id === entry.id || g.name.toLowerCase() === value.toLowerCase())) {
        throw new Error('配置仓库中有重复的配置组，请先在 GitHub 中处理。')
      }
      groups.push({ id: entry.id, name: value })
      continue
    }
    const id = configId(entry)
    if (used.has(id)) throw new Error(`配置仓库中有多个同名配置 ${entry.name}，请先在 GitHub 中处理。`)
    used.add(id)
    configs.push({ ...entry, value })
  }
  // Metadata can follow its members, including on a later page.
  for (const item of configs) {
    if (item.group && !groups.some(g => g.id === item.group)) {
      throw new Error(`找不到 ${item.name} 所属的配置组，请在 GitHub 中检查 GHSEC_GROUP_${item.group}。`)
    }
  }
  return { configs, groups }
}

export function parseConfigs(variables: RepoVariable[]) {
  return parseLibrary(variables).configs
}

export function writable(repo: Repository, source: string) {
  if (repo.full_name.toLowerCase() === source.toLowerCase()) return '配置仓库'
  if (repo.archived) return '已归档'
  if (repo.permissions?.push === false && !repo.permissions.admin) return '只读'
  return ''
}

// Compare the managed subset only. This also detects a new vault created in another tab.
export async function ensureCurrent(api: Store, source: string, expected: Config[], groups?: Group[]) {
  const current = parseLibrary(await api.listVariables(source))
  const saved = new Map(current.configs.map(item => [sourceName(item), item.value]))
  const names = new Map(current.groups.map(group => [group.id, group.name]))
  if (expected.length !== saved.size || expected.some(item => saved.get(sourceName(item)) !== item.value)
    || (groups && (groups.length !== names.size || groups.some(g => names.get(g.id) !== g.name)))) {
    throw new Error('远程配置已变化，请刷新列表后重试。')
  }
  return current.groups
}

export async function prepareConfig(
  api: Store, source: string, configs: Config[], draft: Config, original?: Config,
) {
  const { name, kind, value, group } = draft
  validateName(name)
  if (group !== undefined) validateGroupId(group)
  const id = configId(draft)
  const previous = original && configId(original)
  if (original && (original.kind !== kind || !configs.some(item =>
    configId(item) === previous && item.kind === kind && item.value === original.value))) {
    throw new Error('原配置已变化，请刷新后重试。')
  }
  if (id !== previous && configs.some(item => configId(item) === id)) {
    throw new Error('配置名称已存在，请使用其他名称。')
  }
  const keepSecret = original && kind === 'Secret' && id !== previous && value === ''
  if (!keepSecret && !value.trim()) throw new Error('请填写配置值。')
  const saved: Config = { name, kind, value, ...(group && { group }) }
  if (kind === 'Secret') {
    const key = await api.vaultKey(source)
    if (keepSecret) {
      saved.value = await resealValue(key, configId(original), id, original.value)
    } else {
      // A different deployment may use a different root for the same repository.
      const reference = original ?? configs.find(item => item.kind === 'Secret')
      if (reference) await verifyValue(key, configId(reference), reference.value)
      saved.value = await sealValue(key, id, value)
    }
  } else {
    checkVariable(value)
    if (name === 'SERVER_PORT') validatePort(value)
  }
  return saved
}

export async function saveConfig(
  api: Store, source: string, configs: Config[], draft: Config, original?: Config, groups?: Group[],
) {
  const saved = await prepareConfig(api, source, configs, draft, original)
  const current = await ensureCurrent(api, source, configs, groups)
  if (saved.group && !current.some(g => g.id === saved.group)) throw new Error('找不到配置组，请刷新后重试。')
  const next = sourceName(saved)
  if (!original) await api.createVariable(source, next, saved.value)
  else if (next === sourceName(original)) await api.updateVariable(source, next, saved.value)
  else await api.updateVariable(source, sourceName(original), saved.value, next)
  return saved
}
