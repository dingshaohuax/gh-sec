export type GitHubUser = { login: string; avatar_url: string }
export type Repository = {
  id: number
  full_name: string
  private: boolean
  archived: boolean
  fork: boolean
  language?: string | null
  permissions?: { admin?: boolean; push?: boolean }
}
export type RepoVariable = { name: string; value: string; updated_at: string }

const errors: Record<number, string> = {
  0: '无法连接 GitHub，请检查网络后重试。',
  401: 'GitHub 授权已失效，请重新登录。',
  403: 'GitHub 拒绝访问，请检查仓库权限、repo 授权和组织 SSO。',
  404: '仓库或配置不存在，或你没有访问权限。',
  409: '仓库配置发生冲突，请刷新后重试。',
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

function actionsPath(repo: string) {
  if (!/^[\w-]+\/[\w.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new GitHubError(400, '请使用 owner/repo 格式的仓库名。')
  }
  return `/repos/${repo}/actions`
}

function configName(name: string) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name) || /^github_/i.test(name)) {
    throw new GitHubError(400, '配置名称不符合 GitHub 命名规则。')
  }
  return name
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
  #token: string
  #signal?: AbortSignal
  #limitedUntil = 0
  #nextWrite = 0
  #writes = Promise.resolve()

  constructor(token: string, signal?: AbortSignal) {
    this.#token = token
    this.#signal = signal
  }

  async #request(path: string, method = 'GET', body?: Record<string, string>) {
    this.#signal?.throwIfAborted()
    if (this.#limitedUntil > Date.now()) throw new GitHubError(429)

    let response: Response
    try {
      response = await fetch(`https://api.github.com${path}`, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.#token}`,
          'X-GitHub-Api-Version': '2026-03-10',
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: JSON.stringify(body),
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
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

    // Never surface response bodies: validation errors may echo submitted values.
    const retryAfter = Number(headers.get('retry-after')) * 1000
    if (status === 429 || (status === 403 && (
      exhausted || retryAfter || /rate limit/i.test(await response.text().catch(() => ''))
    ))) {
      const delay = retryAfter || (exhausted ? 0 : 60_000)
      this.#limitedUntil = Math.max(this.#limitedUntil, Date.now() + delay)
      throw new GitHubError(429)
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

  async #pages<T, Page>(
    path: string,
    perPage: number,
    unpack: (page: Page) => { items: T[]; total?: number },
  ) {
    const result: T[] = []
    for (let page = 1; ; page++) {
      // Construct pages ourselves. A Link URL must never receive the OAuth token.
      const response = await this.#request(`${path}?per_page=${perPage}&page=${page}`)
      const { items, total } = unpack(await readJson<Page>(response))
      result.push(...items)
      if (!items.length) return result
      if (total !== undefined) {
        if (result.length >= total) return result
        continue
      }
      const link = response.headers.get('link')
      if (link ? !link.includes('rel="next"') : items.length < perPage) return result
    }
  }

  async getUser(): Promise<GitHubUser> {
    const { login, avatar_url } = await readJson<GitHubUser>(await this.#request('/user'))
    return { login, avatar_url }
  }

  listRepositories() {
    return this.#pages<Repository, Repository[]>('/user/repos', 100, items => ({ items }))
  }

  async listVariables(repo: string) {
    return this.#pages<RepoVariable, { variables: RepoVariable[]; total_count: number }>(
      `${actionsPath(repo)}/variables`,
      30,
      page => ({ items: page.variables, total: page.total_count }),
    )
  }

  async createVariable(repo: string, name: string, value: string) {
    return this.#write('POST', `${actionsPath(repo)}/variables`, { name: configName(name), value })
  }

  async updateVariable(repo: string, name: string, value: string) {
    return this.#write('PATCH', `${actionsPath(repo)}/variables/${configName(name)}`, { name, value })
  }

  async deleteVariable(repo: string, name: string) {
    return this.#write('DELETE', `${actionsPath(repo)}/variables/${configName(name)}`)
  }

  async upsertVariable(repo: string, name: string, value: string) {
    try {
      await this.#request(`${actionsPath(repo)}/variables/${configName(name)}`)
    } catch (error) {
      if (!(error instanceof GitHubError) || error.status !== 404) throw error
      // GitHub also returns 404 for inaccessible repositories. Never mask a failed create.
      return this.createVariable(repo, name, value)
    }
    return this.updateVariable(repo, name, value)
  }

  async putSecret(repo: string, name: string, value: string) {
    const path = `${actionsPath(repo)}/secrets`
    const target = `${path}/${configName(name)}`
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
