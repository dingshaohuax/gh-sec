import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import {
  checkVariable, parseSourceName, secretPrefix, splitSecret, validateGroupName, validateName, validatePort, validRepo,
  type Repository, type RepoSecret, type RepoVariable,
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
  try {
    return parseSourceName(name)
  } catch {
    return undefined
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

function validValue(value: unknown, { kind, name }: { kind: 'Group' | 'Variable' | 'Secret'; name?: string }): value is string {
  if (typeof value !== 'string' || value.length > limit) return false
  if (kind === 'Secret') {
    const sealed = splitSecret(value)
    return !!sealed && base64Length(sealed.iv) === 12 && base64Length(sealed.payload) > 16
  }
  try {
    if (kind === 'Group') validateGroupName(value)
    else if (name === 'SERVER_PORT') validatePort(value)
    else checkVariable(value)
    return true
  } catch {
    return false
  }
}

async function jsonFields<K extends string, O extends string = never>(
  c: Ctx, keys: K[], optional: O[] = [],
): Promise<(Record<K, string> & Partial<Record<O, string>>) | null> {
  if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '')) return null
  const data = await c.req.json<Record<string, unknown>>().catch(() => null)
  const allowed: string[] = [...keys, ...optional]
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || !keys.every(key => Object.hasOwn(data, key))
    || !Object.keys(data).every(key => allowed.includes(key) && typeof data[key] === 'string')) return null
  return data as Record<K, string> & Partial<Record<O, string>>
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

const pageSize = 30

function hasNextPage(response: Response, page: number, count: number, total: number) {
  return count > 0 && ((page - 1) * pageSize + count < total
    || response.headers.get('link')?.includes('rel="next"') === true)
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
  const response = await github(c, `${path}/variables?per_page=${pageSize}&page=${page}`)
  if (!response.ok) return response
  const { variables, total_count } = await response.json<{ variables: RepoVariable[]; total_count: number }>()
  // Compute pagination before filtering. Unmanaged variables never cross the Worker boundary.
  const hasNext = hasNextPage(response, page, variables.length, total_count)
  const items: RepoVariable[] = []
  for (const { name, value, updated_at } of variables) {
    const kind = managed(name)?.kind
    if (!kind) continue
    // Unsupported encrypted formats must not block access to other entries.
    if (kind === 'Secret' && typeof value === 'string' && value.startsWith('ghsec:')
      && !value.startsWith(secretPrefix)) continue
    // Allow existing values to be read and corrected even if a port was stored in a different format.
    if (!validValue(value, { kind })) return c.body(null, 422)
    items.push({ name, value, updated_at })
  }
  return c.json({ items, hasNext })
})

// The browser's list omits unsupported ciphertext versions. Check raw membership before deleting a label.
async function checkEmptyGroup(c: Ctx, path: string, id: string) {
  for (let page = 1; ; page++) {
    const response = await github(c, `${path}?per_page=${pageSize}&page=${page}`)
    if (!response.ok) return response
    const data = await response.json<{ variables: RepoVariable[]; total_count: number }>().catch(() => null)
    if (!data || !Array.isArray(data.variables) || !Number.isSafeInteger(data.total_count)) return c.body(null, 502)
    for (const variable of data.variables) {
      const entry = managed(variable.name)
      if (entry && entry.kind !== 'Group' && entry.group === id) return c.body(null, 409)
    }
    if (response.headers.get('x-ratelimit-remaining') === '0') return c.body(null, 429)
    if (!hasNextPage(response, page, data.variables.length, data.total_count)) return
  }
}

router.on(['POST', 'PATCH', 'DELETE'], '/source/:owner/:repo/variables/:name', async c => {
  const path = repoPath(c, 'source')
  const name = c.req.param('name')
  const original = managed(name)
  if (!path || !original) return c.body(null, 400)
  const variables = `${path}/variables`
  if (c.req.method === 'DELETE') {
    if (c.req.raw.body && (await c.req.text()).length > 0) return c.body(null, 400)
    if (original.kind === 'Group') {
      const error = await checkEmptyGroup(c, variables, original.id)
      if (error) return error
    }
    return write(c, `${variables}/${name}`, 'DELETE')
  }
  const data = await jsonFields(c, ['value'], c.req.method === 'PATCH' ? ['name'] : [])
  if (!data) return c.body(null, 400)
  const next = data.name === undefined ? original : managed(data.name)
  if (!next || next.kind !== original.kind || (next.kind === 'Group' && data.name !== undefined)
    || !validValue(data.value, next)) return c.body(null, 400)
  const body = { name: data.name ?? name, value: data.value }
  return c.req.method === 'POST'
    ? write(c, variables, 'POST', body)
    : write(c, `${variables}/${name}`, 'PATCH', body)
})

function validTimestamp(value: unknown) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value))
}

// Check the snapshot shown to the user immediately before writing. The GitHub
// read and mutation are separate requests, so this is not an atomic lock.
async function checkTarget(c: Ctx, path: string) {
  const versions = c.req.queries('expected')
  const expected = versions?.[0]
  if (versions && (versions.length !== 1 || (expected !== 'absent' && !validTimestamp(expected)))) {
    return c.body(null, 400)
  }
  if (c.req.method === 'DELETE' && (!expected || expected === 'absent')) return c.body(null, 400)
  const existing = await github(c, path)
  if (!existing.ok && existing.status !== 404) return existing
  if (existing.headers.get('x-ratelimit-remaining') === '0') return c.body(null, 429)
  if (expected === undefined) return existing.ok
  if (expected === 'absent') return existing.ok ? c.body(null, 409) : false
  if (!existing.ok) return c.body(null, 409)
  const current = await existing.json<RepoSecret>().catch(() => null)
  if (!current || !validTimestamp(current.updated_at)) return c.body(null, 502)
  return current.updated_at === expected ? true : c.body(null, 409)
}

for (const collection of ['variables', 'secrets'] as const) {
  const route = `/targets/:owner/:repo/${collection}`
  router.get(route, async c => {
    const path = repoPath(c, 'targets')
    const page = pageNumber(c)
    if (!path || !page) return c.body(null, 400)
    const response = await github(c, `${path}/${collection}?per_page=${pageSize}&page=${page}`)
    if (!response.ok) return response
    const data = await response.json<{
      total_count: number; secrets?: RepoSecret[]; variables?: RepoVariable[]
    }>().catch(() => null)
    const rows = data?.[collection]
    if (!data || !Array.isArray(rows) || !Number.isSafeInteger(data.total_count)) return c.body(null, 502)
    const items: (RepoSecret | RepoVariable)[] = []
    for (const row of rows) {
      if (typeof row?.name !== 'string' || !validName(row.name) || !validTimestamp(row.updated_at)) {
        return c.body(null, 502)
      }
      const { name, updated_at } = row
      if (collection === 'secrets') {
        items.push({ name, updated_at })
      } else {
        if (!('value' in row) || typeof row.value !== 'string') return c.body(null, 502)
        items.push({ name, updated_at, value: row.value })
      }
    }
    return c.json({ items, hasNext: hasNextPage(response, page, rows.length, data.total_count) })
  })

  router.delete(`${route}/:name`, async c => {
    const path = repoPath(c, 'targets')
    const name = c.req.param('name')
    if (!path || !validName(name) || (c.req.raw.body && (await c.req.arrayBuffer()).byteLength)) {
      return c.body(null, 400)
    }
    const item = `${path}/${collection}/${name}`
    const existing = await checkTarget(c, item)
    if (typeof existing !== 'boolean') return existing
    return write(c, item, 'DELETE')
  })
}

router.put('/targets/:owner/:repo/variables/:name', async c => {
  const path = repoPath(c, 'targets')
  const name = c.req.param('name')
  const data = await jsonFields(c, ['value'])
  if (!path || !validName(name) || !data || !validValue(data.value, { kind: 'Variable' })) return c.body(null, 400)
  const variables = `${path}/variables`
  const existing = await checkTarget(c, `${variables}/${name}`)
  if (typeof existing !== 'boolean') return existing
  const body = { name, value: data.value }
  // A 404 can also mean no repository access. Return any error from the create attempt.
  return existing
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
  const item = `${path}/secrets/${name}`
  if (c.req.query('expected') !== undefined) {
    const existing = await checkTarget(c, item)
    if (typeof existing !== 'boolean') return existing
  }
  return write(c, item, 'PUT', data)
})
