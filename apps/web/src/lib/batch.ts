import { checkVariable, configId, validateName, type Config, type Group, type Store } from './configs'
import { GitHubError } from './github'
import { openValue, verifyValue } from './vault'

export type Write = Pick<Config, 'name' | 'kind' | 'group'> & { repo: string; groupName?: string }
export type Result = Write & { status: 'success' | 'failed' | 'skipped'; message?: string }
export type Run = { time: number; results: Result[] }

export function duplicateNames(configs: Config[]): string[] {
  const seen = new Set<string>()
  const conflicts = new Set<string>()
  for (const { name } of configs) {
    if (seen.has(name)) conflicts.add(name)
    seen.add(name)
  }
  return [...conflicts]
}

export function planWrites(repos: string[], configs: Config[], groups: Group[] = []): Write[] {
  const conflicts = duplicateNames(configs)
  if (conflicts.length) throw new Error('所选配置中有同名项，请只保留一份。')
  const labels = new Map(groups.map(({ id, name }) => [id, name]))
  const sources = configs.map(({ name, kind, group }) => {
    if (!group) return { name, kind }
    const groupName = labels.get(group)
    if (!groupName) throw new Error('配置组已更改，请刷新后重试。')
    return { name, kind, group, groupName }
  })
  return repos.flatMap(repo => sources.map(item => ({ repo, ...item })))
}

export async function runBatch(
  api: Pick<Store, 'putSecret' | 'upsertVariable' | 'vaultKey'>,
  jobs: Write[], configs: Config[], source: string, signal: AbortSignal,
  progress: (done: number) => void,
) {
  const byId = new Map(configs.map(item => [configId(item), item]))
  const targets = new Set<string>()
  const secrets = new Set<string>()
  for (const job of jobs) {
    const target = job.repo.toLowerCase() + ':' + job.name
    if (targets.has(target)) throw new Error('同一仓库不能重复写入同名配置。')
    targets.add(target)
    const id = configId(job)
    if (byId.get(id)?.kind !== job.kind) throw new Error('配置已更改，请刷新后重试。')
    if (job.kind === 'Secret') secrets.add(id)
  }
  const key = secrets.size && !signal.aborted ? await api.vaultKey(source) : null
  // Check each selected Secret once before the first write, even in mixed batches.
  if (key) {
    for (const id of secrets) {
      if (signal.aborted) break
      await verifyValue(key, id, byId.get(id)!.value)
    }
  }

  const results: Result[] = []
  let stop = ''
  for (const { repo, name, kind, group, groupName } of jobs) {
    // A retry may carry the previous status and message; only copy source metadata.
    const job = { repo, name, kind, ...(group && { group, groupName }) }
    if (signal.aborted || stop) {
      results.push({ ...job, status: 'skipped', message: stop || '已停止' })
      continue
    }
    try {
      const id = configId(job)
      const item = byId.get(id)!
      validateName(name)
      if (kind === 'Secret') {
        if (!key) throw new Error('无法加载加密密钥')
        const value = await openValue(key, id, item.value)
        if (signal.aborted) {
          results.push({ ...job, status: 'skipped', message: '已停止' })
          continue
        }
        await api.putSecret(repo, name, value)
      } else {
        checkVariable(item.value)
        await api.upsertVariable(repo, name, item.value)
      }
      results.push({ ...job, status: 'success' })
    } catch (error) {
      const message = error instanceof GitHubError ? error.message
        : '配置无效，请检查配置后重试。'
      results.push({ ...job, status: 'failed', message })
      if (error instanceof GitHubError && [401, 429].includes(error.status)) stop = message
    }
    progress(results.length)
  }
  return results
}
