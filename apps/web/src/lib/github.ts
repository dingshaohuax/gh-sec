import { validateName, validRepo, type Repository, type RepoSecret, type RepoVariable } from '../../../../shared/github'
import type { ConfigType } from './configs'
import { importVaultKey } from './vault'
export type { Repository, RepoSecret, RepoVariable, GitHubUser } from '../../../../shared/github'

const errors: Record<number, string> = {
  0: '无法连接服务，请检查网络后重试。',
  400: '仓库名称、配置名称或配置内容无效。',
  401: 'GitHub 授权已失效，请重新登录。',
  403: 'GitHub 拒绝访问，请检查仓库权限、repo 授权和组织 SSO。',
  404: '仓库或配置不存在，或你没有访问权限。',
  409: '仓库配置发生冲突，请刷新后重试。',
  413: '配置内容超过大小限制。',
  422: 'GitHub 未接受该配置，请检查名称、重复项和大小限制。',
  429: 'GitHub 请求已达速率限制，请稍后重试。',
}

export class GitHubError extends Error {
  readonly status: number

  constructor(status: number, message = errors[status] ?? `GitHub 请求失败（HTTP ${status}）。`) {
    super(message)
    this.name = 'GitHubError'
    this.status = status
  }
}

function repoPath(area: 'source' | 'targets', repo: string) {
  if (!validRepo(repo)) {
    throw new GitHubError(400, '请使用 owner/repo 格式的仓库名。')
  }
  return `/${area}/${repo}`
}

function configName(name: string) {
  try {
    validateName(name)
  } catch {
    throw new GitHubError(400, '配置名称不符合 GitHub 命名规则。')
  }
  return name
}

function targetName(name: string, expected?: string) {
  return configName(name) + (expected === undefined ? '' : `?expected=${encodeURIComponent(expected)}`)
}

function pause(ms: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    function abort() {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

async function readJson<T>(response: Response): Promise<T> {
  try {
    return await response.json()
  } catch {
    throw new GitHubError(502, '无法读取 GitHub 返回的数据。')
  }
}

export class GitHubApi {
  #sessionId: string
  #signal?: AbortSignal
  #onUnauthorized?: () => void
  #limitedUntil = 0
  #nextWrite = 0
  #writes = Promise.resolve()

  constructor(sessionId: string, signal?: AbortSignal, onUnauthorized?: () => void) {
    this.#sessionId = sessionId
    this.#signal = signal
    this.#onUnauthorized = onUnauthorized
  }

  async #request(path: string, method = 'GET', body?: Record<string, string>) {
    this.#signal?.throwIfAborted()
    if (this.#limitedUntil > Date.now()) throw new GitHubError(429)

    let response: Response
    try {
      response = await fetch(`/api/github${path}`, {
        method,
        headers: {
          'X-GhSec-Session': this.#sessionId,
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: JSON.stringify(body),
        cache: 'no-store',
        credentials: 'same-origin',
        mode: 'same-origin',
        referrerPolicy: 'same-origin',
        redirect: 'error',
        signal: this.#signal,
      })
    } catch {
      this.#signal?.throwIfAborted()
      throw new GitHubError(0)
    }
    const { status, headers } = response
    const exhausted = headers.get('x-ratelimit-remaining') === '0'
    if (exhausted) {
      const reset = Number(headers.get('x-ratelimit-reset')) * 1000
      this.#limitedUntil = Math.max(this.#limitedUntil, reset || Date.now() + 60_000)
    }
    if (response.ok) return response

    if (status === 401) {
      const notify = this.#onUnauthorized
      this.#onUnauthorized = undefined
      notify?.()
    }
    if (status === 429) {
      const retryAfter = Number(headers.get('retry-after')) * 1000
      const delay = retryAfter || (exhausted ? 0 : 60_000)
      this.#limitedUntil = Math.max(this.#limitedUntil, Date.now() + delay)
    }
    throw new GitHubError(status)
  }

  // GitHub recommends serial mutations with at least a second between writes.
  #write(method: string, path: string, body?: Record<string, string>) {
    const write = this.#writes.then(async () => {
      const delay = this.#nextWrite - Date.now()
      if (delay > 0) await pause(delay, this.#signal)
      try {
        await this.#request(path, method, body)
      } finally {
        this.#nextWrite = Date.now() + 1000
      }
    })
    this.#writes = write.catch(() => {})
    return write
  }

  async #pages<T>(path: string) {
    const result: T[] = []
    for (let page = 1; ; page++) {
      const response = await this.#request(`${path}?page=${page}`)
      const { items, hasNext } = await readJson<{ items: T[]; hasNext: boolean }>(response)
      result.push(...items)
      // A whole source page can be filtered out by the Worker.
      if (!hasNext) return result
    }
  }

  listRepositories() {
    return this.#pages<Repository>('/repositories')
  }

  async listVariables(repo: string) {
    return this.#pages<RepoVariable>(`${repoPath('source', repo)}/variables`)
  }

  async listTargetVariables(repo: string) {
    return this.#pages<RepoVariable>(`${repoPath('targets', repo)}/variables`)
  }

  async listTargetSecrets(repo: string) {
    return this.#pages<RepoSecret>(`${repoPath('targets', repo)}/secrets`)
  }

  async vaultKey(repo: string) {
    const response = await this.#request(`${repoPath('source', repo)}/vault-key`, 'POST')
    const { key } = await readJson<{ key: string }>(response)
    return importVaultKey(key)
  }

  async createVariable(repo: string, name: string, value: string) {
    return this.#write('POST', `${repoPath('source', repo)}/variables/${configName(name)}`, { value })
  }

  async updateVariable(repo: string, name: string, value: string, newName?: string) {
    const path = `${repoPath('source', repo)}/variables/${configName(name)}`
    return this.#write('PATCH', path, newName === undefined ? { value } : { name: configName(newName), value })
  }

  async deleteVariable(repo: string, name: string) {
    return this.#write('DELETE', `${repoPath('source', repo)}/variables/${configName(name)}`)
  }

  async deleteTarget(repo: string, kind: ConfigType, name: string, expected: string) {
    const resource = kind === 'Secret' ? 'secrets' : 'variables'
    return this.#write('DELETE', `${repoPath('targets', repo)}/${resource}/${targetName(name, expected)}`)
  }

  async upsertVariable(repo: string, name: string, value: string, expected?: string) {
    return this.#write('PUT', `${repoPath('targets', repo)}/variables/${targetName(name, expected)}`, { value })
  }

  async putSecret(repo: string, name: string, value: string, expected?: string) {
    const path = `${repoPath('targets', repo)}/secrets`
    const target = `${path}/${targetName(name, expected)}`
    const { key, key_id } = await readJson<{ key: string; key_id: string }>(
      await this.#request(`${path}/public-key`),
    )
    let encrypted_value: string
    try {
      const { default: sodium } = await import('libsodium-wrappers')
      await sodium.ready
      const base64 = sodium.base64_variants.ORIGINAL
      const publicKey = sodium.from_base64(key, base64)
      const message = sodium.from_string(value)
      try {
        encrypted_value = sodium.to_base64(sodium.crypto_box_seal(message, publicKey), base64)
      } finally {
        sodium.memzero(message)
      }
    } catch {
      throw new GitHubError(0, '无法使用仓库公钥加密 Secret，未发送内容。')
    }
    await this.#write('PUT', target, { key_id, encrypted_value })
  }
}
