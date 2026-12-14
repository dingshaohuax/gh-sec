import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { isPublicKey } from './src/lib/authConfig.ts'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  for (const key of [env.VITE_SUPABASE_PUBLISHABLE_KEY, env.VITE_SUPABASE_ANON_KEY]) {
    if (key && !isPublicKey(key.trim())) throw new Error('只允许使用 Supabase publishable 或 anon 公钥。')
  }
  const origin = env.VITE_SUPABASE_URL ? new URL(env.VITE_SUPABASE_URL).origin : ''
  const csp = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https://avatars.githubusercontent.com",
    "font-src 'self'",
    "connect-src 'self' https://api.github.com " + origin,
  ].join('; ')
  return {
    base: './',
    build: {
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              { name: 'react', test: /node_modules\/(react|react-dom|react-router|scheduler)\//, priority: 30 },
              { name: 'controls', test: /node_modules\/@rc-component\//, priority: 20 },
              { name: 'antd', test: /node_modules\/(antd|@ant-design)\//, priority: 10 },
            ],
          },
        },
      },
    },
    plugins: [react(), {
      name: 'gh-sec-csp',
      apply: 'build',
      transformIndexHtml: {
        order: 'post',
        handler: html => html.replace('<head>', '<head>\n    <meta http-equiv="Content-Security-Policy" content="' + csp + '">'),
      },
    }],
  }
})
