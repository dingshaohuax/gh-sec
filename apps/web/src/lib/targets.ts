import { checkVariable, configId, ensureCurrent, validateName, type Config, type Group, type Store } from './configs'
import type { RepoSecret, RepoVariable } from './github'
import { openValue } from './vault'

export type TargetItem = ({ kind: 'Variable' } & RepoVariable) | ({ kind: 'Secret' } & RepoSecret)
export type TargetDraft = Config & { fromSecret?: Config }

export async function saveTarget(
  api: Store, repo: string, draft: TargetDraft, existing: TargetItem | undefined, source: string, configs: Config[],
  groups?: Group[],
) {
  const { kind, name, value, fromSecret } = draft
  validateName(name)
  if (repo.toLowerCase() === source.toLowerCase()) throw new Error('请在配置管理中编辑配置仓库。')
  if (existing && (existing.kind !== kind || existing.name !== name || !existing.updated_at)) {
    throw new Error('仓库配置已变化，请刷新后重试。')
  }
  const expected = existing ? existing.updated_at : 'absent'
  if (fromSecret) {
    const id = configId(fromSecret)
    const selected = configs.find(item => item.kind === 'Secret' && configId(item) === id)
    if (kind !== 'Secret' || fromSecret.kind !== 'Secret' || value || selected?.value !== fromSecret.value) {
      throw new Error('请重新选择配置库中的 Secret。')
    }
    await ensureCurrent(api, source, configs, groups)
    const key = await api.vaultKey(source)
    const plaintext = await openValue(key, id, selected.value)
    return api.putSecret(repo, name, plaintext, expected)
  }
  if (kind === 'Variable') {
    checkVariable(value)
    return api.upsertVariable(repo, name, value, expected)
  }
  if (!value.trim()) throw new Error('请填写 Secret 值。')
  if (new TextEncoder().encode(value).length > 48 * 1024) throw new Error('Secret 值超过 48 KB。')
  return api.putSecret(repo, name, value, expected)
}
