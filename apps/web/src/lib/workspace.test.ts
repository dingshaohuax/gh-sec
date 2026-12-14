import { beforeAll, describe, expect, it, vi } from 'vitest'
import { duplicateNames, planWrites, runBatch } from './batch'
import {
  type Config, type Store, checkVariable, configId, ensureCurrent, parseConfigs, saveConfig, writable,
} from './configs'
import { GitHubError, type RepoVariable } from './github'
import { importVaultKey, openValue, sealValue, type VaultKey } from './vault'

const source = 'alice/gh-sec'
const repos = ['alice/client', 'team/server']
const host: Config = { kind: 'Variable', name: 'HOST', value: 'demo.example.org' }
const draft: Config = { kind: 'Secret', name: 'KEY', value: 'demo-only-sensitive\nline 2\n' }
const row = (name: string, value: string): RepoVariable => ({ name, value, updated_at: '' })
const remoteHost = row('GHSEC_VAR_HOST', host.value)
let key: VaultKey
let secret: Config

beforeAll(async () => {
  key = await importVaultKey(btoa('a'.repeat(32)))
  secret = { ...draft, value: await sealValue(key, draft.name, draft.value) }
})

function mockStore(rows: RepoVariable[] = []) {
  return {
    listRepositories: vi.fn<Store['listRepositories']>().mockResolvedValue([]),
    vaultKey: vi.fn<Store['vaultKey']>().mockResolvedValue(key),
    listVariables: vi.fn<Store['listVariables']>().mockResolvedValue(rows),
    createVariable: vi.fn<Store['createVariable']>().mockResolvedValue(undefined),
    updateVariable: vi.fn<Store['updateVariable']>().mockResolvedValue(undefined),
    deleteVariable: vi.fn<Store['deleteVariable']>().mockResolvedValue(undefined),
    putSecret: vi.fn<Store['putSecret']>().mockResolvedValue(undefined),
    upsertVariable: vi.fn<Store['upsertVariable']>().mockResolvedValue(undefined),
  }
}

describe('shared configurations', () => {
  it('isolates managed names and refuses conflicts and invalid destination names', () => {
    expect(parseConfigs([
      row('HOST', 'unmanaged'), row('BUILD_ONLY', 'unmanaged'), row('GHSEC_OTHER', ''),
      row('ghsec_sec_key', secret.value), remoteHost,
    ])).toEqual([secret, host])
    expect(() => parseConfigs([remoteHost, row('GHSEC_SEC_HOST', secret.value)])).toThrow('同名')
    for (const name of ['', 'GITHUB_TOKEN', '9HOST', 'A-B']) {
      expect(() => parseConfigs([row('GHSEC_VAR_' + name, '')])).toThrow()
    }
  })

  it('excludes the source, archived and read-only repositories', () => {
    const repo = { id: 1, full_name: 'alice/client', private: true, archived: false, fork: false }
    expect(writable(repo, source)).toBe('')
    expect(writable({ ...repo, full_name: 'Alice/GH-SEC' }, source)).toBeTruthy()
    expect(writable({ ...repo, archived: true }, source)).toBeTruthy()
    expect(writable({ ...repo, permissions: { push: false } }, source)).toBeTruthy()
  })

  it('creates and updates only sealed values under GHSEC_SEC_', async () => {
    const api = mockStore()
    api.vaultKey.mockRejectedValueOnce(new GitHubError(403))
    await expect(saveConfig(api, source, [], draft)).rejects.toMatchObject({ status: 403 })
    expect(api.createVariable).not.toHaveBeenCalled()
    const saved = await saveConfig(api, source, [], draft)
    expect(saved.value).toMatch(/^ghsec:v2:/)
    expect(api.createVariable.mock.calls).toEqual([[source, 'GHSEC_SEC_KEY', saved.value]])
    api.listVariables.mockResolvedValue([row('GHSEC_SEC_KEY', saved.value)])
    const next = await saveConfig(api, source, [saved], { ...draft, value: 'updated' }, saved)
    expect(api.updateVariable.mock.calls).toEqual([[source, 'GHSEC_SEC_KEY', next.value]])
    expect(await openValue(key, draft.name, next.value)).toBe('updated')
  })

  it('renames a Variable in place and accepts a simultaneous value update', async () => {
    for (const value of [host.value, 'changed']) {
      const api = mockStore([remoteHost])
      const renamed = { ...host, name: 'NEW_HOST', value }
      expect(await saveConfig(api, source, [host], renamed, host)).toEqual(renamed)
      expect(api.updateVariable.mock.calls).toEqual([[source, 'GHSEC_VAR_HOST', value, 'GHSEC_VAR_NEW_HOST']])
      expect(api.createVariable).not.toHaveBeenCalled()
      expect(api.deleteVariable).not.toHaveBeenCalled()
      expect(api.vaultKey).not.toHaveBeenCalled()
    }
  })

  it.each(['', 'replacement'])('binds a renamed Secret to its new name with input "%s"', async value => {
    const api = mockStore([row('GHSEC_SEC_KEY', secret.value)])
    const renamed = await saveConfig(api, source, [secret], { ...draft, name: 'NEW_KEY', value }, secret)
    expect(renamed.name).toBe('NEW_KEY')
    expect(renamed.value).not.toBe(secret.value)
    expect(await openValue(key, renamed.name, renamed.value)).toBe(value || draft.value)
    await expect(openValue(key, secret.name, renamed.value)).rejects.toThrow()
    expect(api.updateVariable.mock.calls).toEqual([[source, 'GHSEC_SEC_KEY', renamed.value, 'GHSEC_SEC_NEW_KEY']])
    expect(api.createVariable).not.toHaveBeenCalled()
    expect(api.deleteVariable).not.toHaveBeenCalled()
  })

  it('blocks invalid, duplicate or stale renames without changing the original', async () => {
    const api = mockStore([remoteHost, row('GHSEC_SEC_KEY', secret.value)])
    const configs = [host, secret]
    const rename = { ...draft, name: 'NEXT', value: '' }
    for (const name of ['HOST', 'KEY', 'GITHUB_RESERVED', 'NOT-VALID', '']) {
      await expect(saveConfig(api, source, configs, { ...rename, name }, secret)).rejects.toThrow()
    }
    await expect(saveConfig(api, source, configs, rename, host)).rejects.toThrow()
    await expect(saveConfig(api, source, configs, rename, { ...secret, value: 'stale' })).rejects.toThrow()
    await expect(saveConfig(api, source, configs, rename)).rejects.toThrow()
    await expect(saveConfig(api, source, configs, { ...rename, value: '  ' }, secret)).rejects.toThrow()
    expect(api.vaultKey).not.toHaveBeenCalled()
    api.vaultKey.mockResolvedValueOnce(await importVaultKey(btoa('b'.repeat(32))))
    await expect(saveConfig(api, source, configs, rename, secret)).rejects.toThrow('SESSION_SECRET')
    api.listVariables.mockResolvedValue([remoteHost, row('GHSEC_SEC_KEY', secret.value), row('GHSEC_VAR_NEXT', 'other')])
    await expect(saveConfig(api, source, configs, rename, secret)).rejects.toThrow('已变化')
    expect(api.updateVariable).not.toHaveBeenCalled()
    expect(api.createVariable).not.toHaveBeenCalled()
    expect(api.deleteVariable).not.toHaveBeenCalled()
  })

  it('refuses to overwrite a Secret or mix keys across deployments', async () => {
    const api = mockStore([row('GHSEC_SEC_KEY', secret.value)])
    api.vaultKey.mockResolvedValue(await importVaultKey(btoa('b'.repeat(32))))
    await expect(saveConfig(api, source, [secret], draft, secret)).rejects.toThrow('SESSION_SECRET')
    const second = { ...draft, name: 'OTHER' }
    await expect(saveConfig(api, source, [secret], second)).rejects.toThrow('SESSION_SECRET')
    expect(api.createVariable).not.toHaveBeenCalled()
    expect(api.updateVariable).not.toHaveBeenCalled()
  })

  it('creates ordinary variables separately and prevents replacing a Secret with a Variable', async () => {
    const api = mockStore([row('GHSEC_SEC_KEY', secret.value)])
    await saveConfig(api, source, [secret], host)
    expect(api.vaultKey).not.toHaveBeenCalled()
    expect(api.createVariable.mock.calls).toEqual([[source, 'GHSEC_VAR_HOST', host.value]])
    const duplicate = { ...host, name: secret.name }
    for (const original of [undefined, secret]) {
      await expect(saveConfig(api, source, [secret], duplicate, original)).rejects.toThrow()
    }
    expect(api.createVariable).toHaveBeenCalledTimes(1)
    expect(api.updateVariable).not.toHaveBeenCalled()
  })

  it('ignores unrelated remote changes and catches additions, removals, type and value changes', async () => {
    const api = mockStore([row('UNRELATED', 'changed'), remoteHost])
    await ensureCurrent(api, source, [host])
    for (const rows of [
      [], [remoteHost, row('GHSEC_SEC_KEY', secret.value)],
      [row('GHSEC_SEC_HOST', host.value)], [row('GHSEC_VAR_HOST', 'changed')],
    ]) {
      api.listVariables.mockResolvedValue(rows)
      await expect(saveConfig(api, source, [host], host, host)).rejects.toThrow('已变化')
    }
    expect(api.updateVariable).not.toHaveBeenCalled()
  })

  it('guards variable writes in both the configuration store and destination repositories', async () => {
    const api = mockStore()
    const values = ['  ', '-----BEGIN OPENSSH PRIVATE KEY-----', secret.value, ' \n' + secret.value]
    for (const value of values) {
      const input = { ...host, value }
      await expect(saveConfig(api, source, [], input)).rejects.toThrow()
      const jobs = planWrites(repos, [input])
      const results = await runBatch(api, jobs, [input], source, new AbortController().signal, vi.fn())
      expect(results.map(result => result.status)).toEqual(['failed', 'failed'])
    }
    expect(api.createVariable).not.toHaveBeenCalled()
    expect(api.upsertVariable).not.toHaveBeenCalled()
    expect(() => checkVariable('文'.repeat(16 * 1024))).not.toThrow()
    expect(() => checkVariable('文'.repeat(16 * 1024) + 'a')).toThrow('48 KB')
  })
})

describe('batch writes', () => {
  const east = { id: 'A'.repeat(16), name: '上海' }
  const north = { id: 'B'.repeat(16), name: '北京' }
  const port = { ...host, name: 'SERVER_PORT', group: east.id, value: '2222' }
  const ssh = { ...draft, name: 'SERVER_SSH_KEY', group: east.id }

  it('blocks duplicate destinations in the selection and in a retry before any writes', async () => {
    const api = mockStore()
    const other = { ...ssh, group: north.id }
    const selected = [port, ssh, other, { ...secret, name: port.name }]
    expect(duplicateNames(selected)).toEqual([ssh.name, port.name])
    expect(() => planWrites(repos, selected, [east, north])).toThrow('同名')
    const jobs = [...planWrites(repos, [port, ssh], [east]), ...planWrites(repos, [other], [north])]
    await expect(runBatch(api, jobs, selected, source, new AbortController().signal, vi.fn())).rejects.toThrow('同名')
    expect(api.vaultKey).not.toHaveBeenCalled()
    expect(api.putSecret).not.toHaveBeenCalled()
    expect(api.upsertVariable).not.toHaveBeenCalled()
  })

  it('keeps each group on retries and reports while writing only unprefixed names', async () => {
    const api = mockStore()
    const sealed = { ...ssh, value: await sealValue(key, configId(ssh), ssh.value) }
    const other = { ...ssh, group: north.id }
    const configs = [
      { ...port, group: north.id, value: '22' },
      { ...other, value: await sealValue(key, configId(other), 'other key') },
      port, sealed,
    ]
    const jobs = planWrites(repos, [port, sealed], [north, east])
    const signal = new AbortController().signal
    api.putSecret.mockRejectedValueOnce(new GitHubError(403))
    const results = await runBatch(api, jobs, configs, source, signal, vi.fn())
    expect(results.every(r => r.group === east.id && r.groupName === east.name)).toBe(true)
    const retry = await runBatch(api, results.filter(r => r.status === 'failed'), configs, source, signal, vi.fn())
    expect(retry).toEqual([{ ...jobs[1], status: 'success' }])
    expect(api.putSecret.mock.calls).toEqual([...repos, repos[0]].map(repo => [repo, ssh.name, ssh.value]))
    expect(api.upsertVariable.mock.calls).toEqual(repos.map(repo => [repo, port.name, port.value]))
    const log = JSON.stringify([jobs, results, retry])
    for (const value of [sealed.value, port.value, 'demo-only-sensitive']) expect(log).not.toContain(value)
  })

  it('refuses to substitute another same-named group secret before writing the port', async () => {
    const api = mockStore()
    const other = { ...ssh, group: north.id }
    const swapped = { ...ssh, value: await sealValue(key, configId(other), 'other key') }
    const jobs = planWrites(repos, [port, ssh], [east])
    for (const item of [other, swapped]) {
      await expect(runBatch(api, jobs, [port, item], source, new AbortController().signal, vi.fn()))
        .rejects.toThrow(/已更改|密文/)
    }
    expect(api.upsertVariable).not.toHaveBeenCalled()
    expect(api.putSecret).not.toHaveBeenCalled()
  })

  it('only gives decrypted values to putSecret and keeps plans, progress and results value-free', async () => {
    const api = mockStore()
    const configs = [secret, host]
    const jobs = planWrites(repos, configs)
    const progress = vi.fn()
    const results = await runBatch(api, jobs, configs, source, new AbortController().signal, progress)
    expect(api.vaultKey.mock.calls).toEqual([[source]])
    expect(api.putSecret.mock.calls).toEqual(repos.map(repo => [repo, draft.name, draft.value]))
    expect(api.upsertVariable.mock.calls).toEqual(repos.map(repo => [repo, host.name, host.value]))
    expect(progress.mock.calls).toEqual([[1], [2], [3], [4]])
    expect(results).toEqual(jobs.map(job => ({ ...job, status: 'success' })))
    const log = JSON.stringify([jobs, progress.mock.calls, results])
    for (const value of ['demo-only-sensitive', secret.value, host.value]) expect(log).not.toContain(value)
  })

  it('checks every selected Secret before any writes, even when a Variable comes first', async () => {
    const api = mockStore()
    const another = { ...draft, name: 'OTHER' }
    const jobs = planWrites(repos, [host, secret, another])
    const otherKey = await importVaultKey(btoa('b'.repeat(32)))
    const wrongKey = { ...another, value: await sealValue(otherKey, another.name, another.value) }
    const wrongKind: Config = { ...another, kind: 'Variable' }
    for (const extra of [[], [wrongKind], [another], [wrongKey]]) {
      const configs = [host, secret, ...extra]
      await expect(runBatch(api, jobs, configs, source, new AbortController().signal, vi.fn()))
        .rejects.toThrow(/配置已更改|SESSION_SECRET/)
    }
    expect(api.upsertVariable).not.toHaveBeenCalled()
    expect(api.putSecret).not.toHaveBeenCalled()
  })

  it('does not request keys for unselected Secrets or cancelled batches', async () => {
    const api = mockStore()
    const configs = [host, secret]
    const abort = new AbortController()
    await runBatch(api, planWrites(repos, [host]), configs, source, abort.signal, vi.fn())
    abort.abort()
    await runBatch(api, planWrites(repos, configs), configs, source, abort.signal, vi.fn())
    expect(api.vaultKey).not.toHaveBeenCalled()
    expect(api.upsertVariable).toHaveBeenCalledTimes(2)
    expect(api.putSecret).not.toHaveBeenCalled()
  })

  it('continues after isolated failures and sanitizes unexpected errors', async () => {
    const api = mockStore()
    api.putSecret.mockRejectedValueOnce(new Error(draft.value))
    api.upsertVariable.mockRejectedValueOnce(new GitHubError(403))
    const configs = [secret, host]
    const results = await runBatch(api, planWrites(repos, configs), configs, source, new AbortController().signal, vi.fn())
    expect(results.map(result => result.status)).toEqual(['failed', 'failed', 'success', 'success'])
    expect(JSON.stringify(results)).not.toContain('demo-only-sensitive')
  })

  it.each([401, 429])('stops on HTTP %i and marks pending jobs as skipped', async status => {
    const api = mockStore()
    api.upsertVariable.mockRejectedValueOnce(new GitHubError(status))
    const configs = [host, secret]
    const results = await runBatch(api, planWrites(repos, configs), configs, source, new AbortController().signal, vi.fn())
    expect(results.map(result => result.status)).toEqual(['failed', 'skipped', 'skipped', 'skipped'])
    expect(api.upsertVariable).toHaveBeenCalledTimes(1)
    expect(api.putSecret).not.toHaveBeenCalled()
  })

  it('keeps completed jobs and stops before starting the next repository', async () => {
    const api = mockStore()
    const abort = new AbortController()
    const results = await runBatch(api, planWrites(repos, [host]), [host], source, abort.signal, () => abort.abort())
    expect(results.map(result => result.status)).toEqual(['success', 'skipped'])
    expect(api.upsertVariable).toHaveBeenCalledTimes(1)
  })

  it('skips a cancelled secret while the key request is in progress', async () => {
    const api = mockStore()
    const abort = new AbortController()
    const pending = runBatch(api, planWrites(repos, [secret]), [secret], source, abort.signal, vi.fn())
    abort.abort()
    expect((await pending).map(result => result.status)).toEqual(['skipped', 'skipped'])
    expect(api.putSecret).not.toHaveBeenCalled()
  })
})
