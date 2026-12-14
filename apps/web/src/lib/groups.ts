import {
  ensureCurrent, groupKey, prepareConfig, sourceName, validateGroupName,
  type Config, type Group, type Store,
} from './configs'

export type ServerDraft = { ip: string; port: string; key: string }

export class IncompleteGroupError extends Error {}

// Group labels can change without renaming every variable or re-encrypting its value.
export async function saveGroup(
  api: Store, source: string, configs: Config[], groups: Group[],
  name: string, original?: Group, server?: ServerDraft,
) {
  validateGroupName(name)
  if (groups.some(group => group.id !== original?.id && group.name.toLowerCase() === name.toLowerCase())) {
    throw new Error('配置组名称已存在，请换一个名称。')
  }
  const id = original?.id ?? crypto.randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()
  const group = { id, name }
  const items: Config[] = []
  if (server && !original) {
    if (!server.ip.trim()) throw new Error('请填写服务器地址。')
    if (!server.key.trim()) throw new Error('请填写 SSH 私钥。')
    const entries: Config[] = [
      { group: id, kind: 'Variable', name: 'SERVER_IP', value: server.ip },
      { group: id, kind: 'Variable', name: 'SERVER_PORT', value: server.port },
      { group: id, kind: 'Secret', name: 'SERVER_SSH_KEY', value: server.key },
    ]
    // Validate and seal all inputs before creating even the group label.
    for (const entry of entries) items.push(await prepareConfig(api, source, configs, entry))
  }
  await ensureCurrent(api, source, configs, groups)
  if (original) await api.updateVariable(source, groupKey(id), name)
  else {
    await api.createVariable(source, groupKey(id), name)
    for (const item of items) {
      try {
        await api.createVariable(source, sourceName(item), item.value)
      } catch {
        throw new IncompleteGroupError(`配置组已创建，写入 ${item.name} 时中断。请核对组内已保存的配置，补齐缺少的项目。`)
      }
    }
  }
  return { group, items }
}

export async function removeGroup(api: Store, source: string, configs: Config[], groups: Group[], group: Group) {
  if (configs.some(item => item.group === group.id)) throw new Error('请先移出或删除组内配置。')
  await ensureCurrent(api, source, configs, groups)
  await api.deleteVariable(source, groupKey(group.id))
}
