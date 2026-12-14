import { beforeAll, describe, expect, it, vi } from 'vitest'
import { planWrites, runBatch } from './batch'
import {
  type Config, type Store, checkVariable, ensureCurrent, parseConfigs, saveConfig, writable,
} from './configs'
import { GitHubError, type RepoVariable } from './github'
import { createVaultKey, openValue, sealValue, type VaultKey } from './vault'

const source = 'alice/gh-sec'
const repos = ['alice/client', 'team/server']
const host: Config = { kind: 'Variable', name: 'HOST', value: 'demo.example.org' }
const draft: Config = { kind: 'Secret', name: 'KEY', value: 'demo-only-sensitive\nline 2\n' }
const row = (name: string, value: string): RepoVariable => ({ name, value, updated_at: '' })
const remoteHost = row('GHSEC_VAR_HOST', host.value)
let key: VaultKey
let secret: Config

beforeAll(async () => {
  key = await createVaultKey('demo-only-password')
  secret = { ...draft, value: await sealValue(key, draft.name, draft.value) }
})

function mockStore(rows: RepoVariable[] = []) {
  return {
    listRepositories: vi.fn<Store['listRepositories']>().mockResolvedValue([]),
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
      row('HOST', 'unmanaged'), row('VITE_SUPABASE_URL', 'unmanaged'), row('GHSEC_OTHER', ''),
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
    await expect(saveConfig(api, source, [], draft, false, null)).rejects.toThrow('解锁')
    expect(api.createVariable).not.toHaveBeenCalled()
    const saved = await saveConfig(api, source, [], draft, false, key)
    expect(saved.value).toMatch(/^ghsec:v1:/)
    expect(api.createVariable.mock.calls).toEqual([[source, 'GHSEC_SEC_KEY', saved.value]])
    api.listVariables.mockResolvedValue([row('GHSEC_SEC_KEY', saved.value)])
    const next = await saveConfig(api, source, [saved], { ...draft, value: 'updated' }, true, key)
    expect(api.updateVariable.mock.calls).toEqual([[source, 'GHSEC_SEC_KEY', next.value]])
    expect(await openValue(key, draft.name, next.value)).toBe('updated')
  })

  it('creates ordinary variables separately and prevents replacing a Secret with a Variable', async () => {
    const api = mockStore([row('GHSEC_SEC_KEY', secret.value)])
    await saveConfig(api, source, [secret], host, false, null)
    expect(api.createVariable.mock.calls).toEqual([[source, 'GHSEC_VAR_HOST', host.value]])
    const duplicate = { ...host, name: secret.name }
    for (const editing of [false, true]) {
      await expect(saveConfig(api, source, [secret], duplicate, editing, null)).rejects.toThrow()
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
      await expect(saveConfig(api, source, [host], host, true, null)).rejects.toThrow('已变化')
    }
    expect(api.updateVariable).not.toHaveBeenCalled()
  })

  it('guards variable writes in both the configuration store and destination repositories', async () => {
    const api = mockStore()
    const values = ['  ', '-----BEGIN OPENSSH PRIVATE KEY-----', secret.value, ' \n' + secret.value]
    for (const value of values) {
      const input = { ...host, value }
      await expect(saveConfig(api, source, [], input, false, null)).rejects.toThrow()
      const jobs = planWrites(repos, [input])
      const results = await runBatch(api, jobs, [input], null, new AbortController().signal, vi.fn())
      expect(results.map(result => result.status)).toEqual(['failed', 'failed'])
    }
    expect(api.createVariable).not.toHaveBeenCalled()
    expect(api.upsertVariable).not.toHaveBeenCalled()
    expect(() => checkVariable('文'.repeat(16 * 1024))).not.toThrow()
    expect(() => checkVariable('文'.repeat(16 * 1024) + 'a')).toThrow('48 KB')
  })
})

describe('batch writes', () => {
  it('only gives decrypted values to putSecret and keeps plans, progress and results value-free', async () => {
    const api = mockStore()
    const configs = [secret, host]
    const jobs = planWrites(repos, configs)
    const progress = vi.fn()
    const results = await runBatch(api, jobs, configs, key, new AbortController().signal, progress)
    expect(api.putSecret.mock.calls).toEqual(repos.map(repo => [repo, draft.name, draft.value]))
    expect(api.upsertVariable.mock.calls).toEqual(repos.map(repo => [repo, host.name, host.value]))
    expect(progress.mock.calls).toEqual([[1], [2], [3], [4]])
    expect(results).toEqual(jobs.map(job => ({ ...job, status: 'success' })))
    const log = JSON.stringify([jobs, progress.mock.calls, results])
    for (const value of ['demo-only-sensitive', secret.value, host.value]) expect(log).not.toContain(value)
  })

  it('fails closed for changed, missing, locked or corrupt secrets', async () => {
    const api = mockStore()
    const jobs = planWrites(repos, [secret])
    const cases: [Config[], VaultKey | null][] = [
      [[], key], [[{ ...secret, kind: 'Variable' }], key], [[draft], key], [[secret], null],
    ]
    for (const [configs, vault] of cases) {
      const results = await runBatch(api, jobs, configs, vault, new AbortController().signal, vi.fn())
      expect(results.map(result => result.status)).toEqual(['failed', 'failed'])
    }
    expect(api.upsertVariable).not.toHaveBeenCalled()
    expect(api.putSecret).not.toHaveBeenCalled()
  })

  it('continues after isolated failures and sanitizes unexpected errors', async () => {
    const api = mockStore()
    api.putSecret.mockRejectedValueOnce(new Error(draft.value))
    api.upsertVariable.mockRejectedValueOnce(new GitHubError(403))
    const configs = [secret, host]
    const results = await runBatch(api, planWrites(repos, configs), configs, key, new AbortController().signal, vi.fn())
    expect(results.map(result => result.status)).toEqual(['failed', 'failed', 'success', 'success'])
    expect(JSON.stringify(results)).not.toContain('demo-only-sensitive')
  })

  it.each([401, 429])('stops on HTTP %i and marks pending jobs as skipped', async status => {
    const api = mockStore()
    api.upsertVariable.mockRejectedValueOnce(new GitHubError(status))
    const configs = [host, secret]
    const results = await runBatch(api, planWrites(repos, configs), configs, key, new AbortController().signal, vi.fn())
    expect(results.map(result => result.status)).toEqual(['failed', 'skipped', 'skipped', 'skipped'])
    expect(api.upsertVariable).toHaveBeenCalledTimes(1)
    expect(api.putSecret).not.toHaveBeenCalled()
  })

  it('keeps completed jobs and stops before starting the next repository', async () => {
    const api = mockStore()
    const abort = new AbortController()
    const results = await runBatch(api, planWrites(repos, [host]), [host], null, abort.signal, () => abort.abort())
    expect(results.map(result => result.status)).toEqual(['success', 'skipped'])
    expect(api.upsertVariable).toHaveBeenCalledTimes(1)
  })

  it('skips a cancelled secret while decryption is in progress', async () => {
    const api = mockStore()
    const abort = new AbortController()
    const pending = runBatch(api, planWrites(repos, [secret]), [secret], key, abort.signal, vi.fn())
    abort.abort()
    expect((await pending).map(result => result.status)).toEqual(['skipped', 'skipped'])
    expect(api.putSecret).not.toHaveBeenCalled()
  })
})
