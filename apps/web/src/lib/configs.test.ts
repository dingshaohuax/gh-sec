import { describe, expect, it, vi } from 'vitest'
import {
  configId, ensureCurrent, groupKey, parseLibrary, saveConfig, sourceName, validateGroupName, validatePort,
  type Config, type Store,
} from './configs'
import { removeGroup, saveGroup } from './groups'
import { importVaultKey, openValue } from './vault'

const source = 'alice/gh-sec'
const a = { id: '0123456789ABCDEF', name: '阿里云 · 北京' }
const b = { id: 'FEDCBA9876543210', name: '腾讯云 · 上海' }
const groups = [a, b]
const row = (name: string, value: string) => ({ name, value, updated_at: '' })
const labels = groups.map(({ id, name }) => row(groupKey(id), name))
const port: Config = { kind: 'Variable', name: 'SERVER_PORT', value: '2222', group: a.id }

function store() {
  return {
    listRepositories: vi.fn(), vaultKey: vi.fn<Store['vaultKey']>(),
    listVariables: vi.fn<Store['listVariables']>().mockResolvedValue(labels),
    createVariable: vi.fn(), updateVariable: vi.fn(), deleteVariable: vi.fn(),
    putSecret: vi.fn(), upsertVariable: vi.fn(),
  } satisfies Store
}

describe('configuration groups', () => {
  it('reads legacy and grouped names independently even if metadata comes last', () => {
    const { configs, groups: parsed } = parseLibrary([
      row('GHSEC_VAR_SERVER_PORT', '22'),
      row('GHSEC_GVAR_0123456789ABCDEF_SERVER_PORT', '2222'),
      row('GHSEC_GVAR_FEDCBA9876543210_SERVER_PORT', '2022'),
      ...labels,
    ])
    expect(parsed).toEqual(groups)
    expect(configs).toEqual([
      { kind: 'Variable', name: 'SERVER_PORT', value: '22' }, port,
      { ...port, group: b.id, value: '2022' },
    ])
    expect(configs.map(configId)).toEqual(['SERVER_PORT', a.id + ':SERVER_PORT', b.id + ':SERVER_PORT'])
  })

  it('rejects orphaned members, invalid IDs and ambiguous names', () => {
    const member = row(sourceName(port), port.value)
    expect(() => parseLibrary([member])).toThrow(groupKey(a.id))
    expect(() => parseLibrary([row('GHSEC_GVAR_SHORT_KEY', '22')])).toThrow()
    expect(() => parseLibrary([member, row('GHSEC_GSEC_' + a.id + '_SERVER_PORT', 'sealed'), ...labels])).toThrow('同名')
    expect(() => parseLibrary([row(groupKey(a.id), 'Test'), row(groupKey(b.id), 'TEST')])).toThrow('重复')
    for (const name of ['未分组', '', ' A', 'B\nC', 'a'.repeat(41)]) expect(() => validateGroupName(name)).toThrow()
  })

  it('compares group metadata as well as contents, without depending on response order', async () => {
    const api = store()
    await ensureCurrent(api, source, [], [b, a])
    await expect(ensureCurrent(api, source, [], [a])).rejects.toThrow('已变化')
    await expect(ensureCurrent(api, source, [], [a, { ...b, name: '已改名' }])).rejects.toThrow('已变化')
    await expect(saveConfig(api, source, [], { ...port, group: 'F'.repeat(16) }, undefined, groups))
      .rejects.toThrow('找不到配置组')
    expect(api.createVariable).not.toHaveBeenCalled()
  })

  it('validates decimal port values before saving or moving into a group', async () => {
    const api = store()
    for (const value of ['1', '22', '65535']) expect(() => validatePort(value)).not.toThrow()
    for (const value of ['0', '65536', '01', '1e2', '2.2', ' 22', '-1']) {
      await expect(saveConfig(api, source, [], { ...port, value }, undefined, groups)).rejects.toThrow('端口')
    }
    expect(api.createVariable).not.toHaveBeenCalled()
    const current = await saveConfig(api, source, [], port, undefined, groups)
    api.listVariables.mockResolvedValue([...labels, row(sourceName(current), current.value)])
    const other = { ...port, group: b.id }
    await saveConfig(api, source, [current], other, undefined, groups)
    await expect(saveConfig(api, source, [current, other], other, current, groups)).rejects.toThrow('已存在')
    expect(api.updateVariable).not.toHaveBeenCalled()
  })

  it('reseals Secrets moved between groups or back to legacy storage with no new plaintext', async () => {
    const api = store()
    const key = await importVaultKey(btoa('a'.repeat(32)))
    api.vaultKey.mockResolvedValue(key)
    const draft: Config = { kind: 'Secret', name: 'SERVER_SSH_KEY', value: 'demo only' }
    let current = await saveConfig(api, source, [], draft, undefined, groups)
    for (const group of [a.id, b.id, undefined]) {
      api.listVariables.mockResolvedValue([...labels, row(sourceName(current), current.value)])
      const moved = await saveConfig(api, source, [current], { ...draft, group, value: '' }, current, groups)
      expect(api.updateVariable).toHaveBeenLastCalledWith(source, sourceName(current), moved.value, sourceName(moved))
      expect(await openValue(key, configId(moved), moved.value)).toBe(draft.value)
      await expect(openValue(key, configId(current), moved.value)).rejects.toThrow()
      current = moved
    }
    expect(sourceName(current)).toBe('GHSEC_SEC_SERVER_SSH_KEY')
    expect(JSON.stringify(api.updateVariable.mock.calls)).not.toContain(draft.value)
  })
})

describe('server templates and group management', () => {
  const server = { ip: '192.0.2.1', port: '2222', key: 'test-private-value' }

  it('saves a group with an address, a configurable port and a sealed SSH key', async () => {
    const api = store()
    const key = await importVaultKey(btoa('a'.repeat(32)))
    api.vaultKey.mockResolvedValue(key)
    const { group, items } = await saveGroup(api, source, [], groups, '杭州', undefined, server)
    const secret = items[2]!
    expect(api.createVariable.mock.calls).toEqual([
      [source, groupKey(group.id), '杭州'],
      [source, 'GHSEC_GVAR_' + group.id + '_SERVER_IP', server.ip],
      [source, 'GHSEC_GVAR_' + group.id + '_SERVER_PORT', server.port],
      [source, 'GHSEC_GSEC_' + group.id + '_SERVER_SSH_KEY', secret.value],
    ])
    expect(JSON.stringify(api.createVariable.mock.calls)).not.toContain(server.key)
    expect(await openValue(key, configId(secret), secret.value)).toBe(server.key)
  })

  it('creates nothing on invalid input or encryption failure and stops on partial writes', async () => {
    const api = store()
    for (const invalid of [{ ip: '' }, { port: '65536' }, { key: ' ' }]) {
      await expect(saveGroup(api, source, [], groups, 'Test', undefined, { ...server, ...invalid })).rejects.toThrow()
    }
    expect(api.vaultKey).not.toHaveBeenCalled()
    api.vaultKey.mockRejectedValueOnce(new Error('offline'))
    await expect(saveGroup(api, source, [], groups, 'Test', undefined, server)).rejects.toThrow('offline')
    expect(api.createVariable).not.toHaveBeenCalled()
    api.vaultKey.mockResolvedValue(await importVaultKey(btoa('a'.repeat(32))))
    api.createVariable.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('failed'))
    await expect(saveGroup(api, source, [], groups, 'Test', undefined, server)).rejects.toThrow('SERVER_PORT')
    expect(api.createVariable).toHaveBeenCalledTimes(3)
    expect(api.deleteVariable).not.toHaveBeenCalled()
  })

  it('only changes the label on rename, refuses duplicate labels and protects nonempty groups', async () => {
    const api = store()
    await expect(saveGroup(api, source, [], groups, b.name, a)).rejects.toThrow('已存在')
    await expect(removeGroup(api, source, [port], groups, a)).rejects.toThrow('移出')
    expect(api.deleteVariable).not.toHaveBeenCalled()
    await saveGroup(api, source, [], groups, '新名称', a)
    expect(api.updateVariable.mock.calls).toEqual([[source, groupKey(a.id), '新名称']])
    await removeGroup(api, source, [], groups, b)
    expect(api.deleteVariable.mock.calls).toEqual([[source, groupKey(b.id)]])
    expect(api.vaultKey).not.toHaveBeenCalled()
  })
})
