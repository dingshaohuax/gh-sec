import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    host: 'localhost',
    port: 5173,
    strictPort: true,
    cors: false,
    // Keep the Worker's local credentials outside Vite's file server.
    fs: { allow: ['.', '../../shared', '../../node_modules'] },
    proxy: { '/api/': { target: 'http://127.0.0.1:8787', changeOrigin: false } },
  },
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
})
