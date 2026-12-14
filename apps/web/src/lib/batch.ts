import { checkVariable, validateName, type Config, type ConfigType, type Store } from './configs'
import { GitHubError } from './github'
import { openValue, verifyValue } from './vault'

export type Write = { repo: string; name: string; kind: ConfigType }
export type Result = Write & { status: 'success' | 'failed' | 'skipped'; message?: string }
export type Run = { time: number; results: Result[] }

export function planWrites(repos: string[], configs: Config[]): Write[] {
  return repos.flatMap(repo => configs.map(({ name, kind }) => ({ repo, name, kind })))
}

export async function runBatch(
  api: Pick<Store, 'putSecret' | 'upsertVariable' | 'vaultKey'>,
  jobs: Write[], configs: Config[], source: string, signal: AbortSignal,
  progress: (done: number) => void,
) {
  const byName = new Map(configs.map(item => [item.name, item]))
  const secrets = new Set(jobs.filter(job => job.kind === 'Secret').map(job => job.name))
  const key = secrets.size && !signal.aborted ? await api.vaultKey(source) : null
  // Check each selected Secret once before the first write, even in mixed batches.
  if (key) {
    for (const name of secrets) {
      if (signal.aborted) break
      const item = byName.get(name)
      if (item?.kind !== 'Secret') throw new Error('配置已更改，请刷新后重试。')
      await verifyValue(key, name, item.value)
    }
  }

  const results: Result[] = []
  let stop = ''
  for (const { repo, name, kind } of jobs) {
    const job = { repo, name, kind }
    if (signal.aborted || stop) {
      results.push({ ...job, status: 'skipped', message: stop || '已停止' })
      continue
    }
    try {
      const item = byName.get(name)
      validateName(name)
      if (!item || item.kind !== kind) throw new Error('配置已更改')
      if (kind === 'Secret') {
        if (!key) throw new Error('无法加载加密密钥')
        const value = await openValue(key, name, item.value)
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
