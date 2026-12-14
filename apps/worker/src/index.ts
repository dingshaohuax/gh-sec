import { Hono } from 'hono'
import { authRouter, requireSession } from './auth'
import type { WorkerEnvironment } from './env'
import { router } from './router'

const app = new Hono<WorkerEnvironment>()

app.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
  const origin = new URL(c.req.url).origin
  const expectedOrigin = c.env.APP_ORIGIN?.trim().replace(/\/$/, '')
  if (expectedOrigin && origin !== expectedOrigin) {
    return c.json({ error: '请通过已配置的站点访问。' }, 403)
  }
  // OAuth redirects navigate from GitHub. All mutations come from this site's JS.
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    if (c.req.header('Origin') !== origin || c.req.header('Sec-Fetch-Site') === 'cross-site') {
      return c.json({ error: '请求来源不匹配。' }, 403)
    }
  }
  await next()
})

app.route('/api/auth', authRouter)
app.use('/api/github/*', requireSession)
app.route('/api/github', router)
app.notFound(c => c.json({ error: '接口不存在。' }, 404))
// Upstream responses and exceptions may include credentials or submitted values.
app.onError((_err, c) => c.json({ error: '服务暂时不可用。' }, 500))

export default app
