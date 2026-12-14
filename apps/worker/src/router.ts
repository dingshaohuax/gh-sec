import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import {
  checkVariable, prefix, secretPrefix, splitSecret, validateName, validRepo, type Repository, type RepoVariable,
} from '../../../shared/github'
import type { WorkerEnvironment } from './env'
import { deriveVaultKey } from './keys'

type Ctx = Context<WorkerEnvironment>
const limit = 48 * 1024
const keyId = /^[a-zA-Z0-9_-]{1,128}$/
export const router = new Hono<WorkerEnvironment>()

// One UTF-8 byte can occupy six JSON bytes when escaped. Limit the decoded value separately.
router.use('*', bodyLimit({ maxSize: 6 * limit + 1024, onError: c => c.body(null, 413) }))

function repoPath(c: Ctx, area: 'source' | 'targets') {
  const { owner, repo } = c.req.param()
  const fullName = `${owner}/${repo}`
  if (!owner || !repo || !validRepo(fullName)) return
  const isSource = fullName.toLowerCase() === c.get('session').source.toLowerCase()
  if (isSource !== (area === 'source')) return
  return `/repos/${fullName}/actions`
}

function validName(name: string) {
  try {
    validateName(name)
    return true
  } catch {
    return false
  }
}

function managed(name: string) {
  for (const start of Object.values(prefix)) {
    if (name.startsWith(start) && validName(name.slice(start.length))) return start
  }
}

function base64Length(input: unknown) {
  if (typeof input !== 'string' || input.length > (limit + 48) * 4 / 3) return -1
  try {
    const bytes = atob(input)
    return btoa(bytes) === input ? bytes.length : -1
  } catch {
    return -1
  }
}

function validValue(value: unknown, secret: boolean): value is string {
  if (typeof value !== 'string' || value.length > limit) return false
  if (secret) {
    const sealed = splitSecret(value)
    return !!sealed && base64Length(sealed.iv) === 12 && base64Length(sealed.payload) > 16
  }
  try {
    checkVariable(value)
    return true
  } catch {
    return false
  }
}

async function jsonFields<K extends string>(c: Ctx, keys: K[]): Promise<Record<K, string> | null> {
  if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '')) return null
  const data = await c.req.json<Record<K, unknown>>().catch(() => null)
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || Object.keys(data).length !== keys.length || !keys.every(k => typeof data[k] === 'string')) return null
  return data as Record<K, string>
}

// Build all upstream requests locally. No client URL, header or arbitrary body is forwarded.
async function github(c: Ctx, path: string, method = 'GET', body?: Record<string, string>) {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    cache: 'no-store',
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${c.get('session').token}`,
      'User-Agent': 'gh-sec',
      'X-GitHub-Api-Version': '2026-03-10',
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: JSON.stringify(body),
  })
  const { headers, status } = response
  for (const name of ['retry-after', 'x-ratelimit-remaining', 'x-ratelimit-reset']) {
    const value = headers.get(name)
    if (value && /^\d+$/.test(value)) c.header(name, value)
  }
  if (response.ok) return response

  // Never send upstream diagnostics, redirects, or echoed input to the browser.
  if (status === 429 || (status === 403 && (headers.has('retry-after')
    || headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(await response.text())))) {
    return c.body(null, 429)
  }
  switch (status) {
    case 400: case 401: case 403: case 404: case 409: case 413: case 422:
      return c.body(null, status)
    default:
      return c.body(null, 502)
  }
}

async function write(c: Ctx, path: string, method: string, body?: Record<string, string>) {
  const response = await github(c, path, method, body)
  return response.ok ? c.body(null, 204) : response
}

function pageNumber(c: Ctx) {
  const page = c.req.query('page') ?? '1'
  return /^[1-9]\d{0,5}$/.test(page) ? Number(page) : 0
}

router.get('/repositories', async c => {
  const page = pageNumber(c)
  if (!page) return c.body(null, 400)
  const response = await github(c, `/user/repos?per_page=100&page=${page}`)
  if (!response.ok) return response
  const rows = await response.json<Repository[]>()
  const items = rows.map(({ id, full_name, private: privateRepo, archived, fork, language, permissions }) => ({
    id, full_name, private: privateRepo, archived, fork, language,
    permissions: permissions && { admin: permissions.admin, push: permissions.push },
  }))
  const link = response.headers.get('link')
  return c.json({ items, hasNext: link ? link.includes('rel="next"') : rows.length === 100 })
})

router.post('/source/:owner/:repo/vault-key', async c => {
  c.header('Cache-Control', 'no-store')
  const path = repoPath(c, 'source')
  if (!path || (c.req.raw.body && (await c.req.arrayBuffer()).byteLength)) return c.body(null, 400)
  const secret = c.env?.SESSION_SECRET
  if (!secret || secret.trim().length < 32) return c.body(null, 503)

  // Recheck both the current OAuth identity and the source grant on every key request.
  const account = await github(c, '/user')
  if (!account.ok) return account
  const profile = await account.json<{ login: string; id: number }>().catch(() => null)
  const { user, source } = c.get('session')
  if (typeof profile?.login !== 'string' || profile.login.toLowerCase() !== user.login.toLowerCase()
    || !Number.isSafeInteger(profile.id) || profile.id <= 0) return c.body(null, 401)
  if (account.headers.get('x-ratelimit-remaining') === '0') return c.body(null, 429)

  const access = await github(c, `${path}/variables?per_page=1`)
  if (!access.ok) return access
  const page = await access.json<{ variables: unknown }>().catch(() => null)
  if (!Array.isArray(page?.variables)) return c.body(null, 502)
  return c.json({ key: await deriveVaultKey(secret, profile.id, source) })
})

router.get('/source/:owner/:repo/variables', async c => {
  const path = repoPath(c, 'source')
  const page = pageNumber(c)
  if (!path || !page) return c.body(null, 400)
  const response = await github(c, `${path}/variables?per_page=30&page=${page}`)
  if (!response.ok) return response
  const { variables, total_count } = await response.json<{ variables: RepoVariable[]; total_count: number }>()
  // Compute pagination before filtering. Unmanaged variables never cross the Worker boundary.
  const hasNext = variables.length > 0 && ((page - 1) * 30 + variables.length < total_count
    || response.headers.get('link')?.includes('rel="next"') === true)
  const items: RepoVariable[] = []
  for (const { name, value, updated_at } of variables) {
    const kind = managed(name)
    if (!kind) continue
    // Unsupported encrypted formats must not block access to other entries.
    if (kind === prefix.Secret && typeof value === 'string' && value.startsWith('ghsec:')
      && !value.startsWith(secretPrefix)) continue
    if (!validValue(value, kind === prefix.Secret)) return c.body(null, 422)
    items.push({ name, value, updated_at })
  }
  return c.json({ items, hasNext })
})

router.on(['POST', 'PATCH', 'DELETE'], '/source/:owner/:repo/variables/:name', async c => {
  const path = repoPath(c, 'source')
  const name = c.req.param('name')
  const kind = managed(name)
  if (!path || !kind) return c.body(null, 400)
  const variables = `${path}/variables`
  if (c.req.method === 'DELETE') {
    if (c.req.raw.body && (await c.req.text()).length > 0) return c.body(null, 400)
    return write(c, `${variables}/${name}`, 'DELETE')
  }
  const data = await jsonFields(c, ['value'])
  if (!data || !validValue(data.value, kind === prefix.Secret)) return c.body(null, 400)
  const body = { name, value: data.value }
  return c.req.method === 'POST'
    ? write(c, variables, 'POST', body)
    : write(c, `${variables}/${name}`, 'PATCH', body)
})

router.put('/targets/:owner/:repo/variables/:name', async c => {
  const path = repoPath(c, 'targets')
  const name = c.req.param('name')
  const data = await jsonFields(c, ['value'])
  if (!path || !validName(name) || !data || !validValue(data.value, false)) return c.body(null, 400)
  const variables = `${path}/variables`
  const existing = await github(c, `${variables}/${name}`)
  if (!existing.ok && existing.status !== 404) return existing
  if (existing.headers.get('x-ratelimit-remaining') === '0') return c.body(null, 429)
  const body = { name, value: data.value }
  // A 404 can also mean no repository access. Return any error from the create attempt.
  return existing.ok
    ? write(c, `${variables}/${name}`, 'PATCH', body)
    : write(c, variables, 'POST', body)
})

router.get('/targets/:owner/:repo/secrets/public-key', async c => {
  const path = repoPath(c, 'targets')
  if (!path) return c.body(null, 400)
  const response = await github(c, `${path}/secrets/public-key`)
  if (!response.ok) return response
  const { key_id, key } = await response.json<{ key_id: string; key: string }>()
  if (typeof key_id !== 'string' || !keyId.test(key_id) || base64Length(key) !== 32) return c.body(null, 502)
  return c.json({ key_id, key })
})

router.put('/targets/:owner/:repo/secrets/:name', async c => {
  const path = repoPath(c, 'targets')
  const name = c.req.param('name')
  const data = await jsonFields(c, ['key_id', 'encrypted_value'])
  // A libsodium sealed box adds a 32-byte ephemeral public key and a 16-byte MAC.
  if (!path || !validName(name) || !data || !keyId.test(data.key_id)
    || base64Length(data.encrypted_value) <= 48) return c.body(null, 400)
  return write(c, `${path}/secrets/${name}`, 'PUT', data)
})
