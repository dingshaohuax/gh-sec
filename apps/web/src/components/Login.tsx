import { useState } from 'react'
import { Alert, Button, Modal, Typography } from 'antd'
import { GithubFilled } from '@ant-design/icons'
import { ArrowUpRight, BookOpen, ShieldCheck } from 'lucide-react'

const docs = 'https://github.com/dingshaohuax/gh-sec#readme'
const callback = location.origin + '/api/auth/callback'
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)

export function Login({ configured, error }: { configured?: boolean; error: string }) {
  const [setup, setSetup] = useState(false)
  const [pending, setPending] = useState(false)
  function login() {
    if (!configured) return setSetup(true)
    setPending(true)
    location.assign('/api/auth/login')
  }
  return <main className="login-page">
    <header className="login-header">
      <div className="brand"><img src="/mark.svg" alt=""/>GhSec</div>
      <a href={docs} target="_blank" rel="noopener noreferrer"><BookOpen size={16}/>使用文档<ArrowUpRight size={14}/></a>
    </header>
    <div className="login-body">
      <section className="login-card">
        <div className="login-art"><img src="/flow.svg" alt=""/></div>
        <h1>登录 GhSec</h1>
        <p>集中管理 GitHub Actions 配置，<br/>将 Secrets 和 Variables 批量写入多个仓库。</p>
        {error && <Alert type="warning" showIcon title={error}/>}
        {configured === undefined
          ? <Button block size="large" onClick={() => location.reload()}>重新连接</Button>
          : <Button block type="primary" className="github" icon={<GithubFilled aria-hidden/>}
              size="large" loading={pending} onClick={login}>使用 GitHub 登录</Button>}
        {configured === false
          ? <button className="setup-link" onClick={() => setSetup(true)}>登录尚未配置，查看接入步骤 <ArrowUpRight size={14}/></button>
          : <div className="scope">登录时将请求 GitHub 的 <code>repo</code> 权限</div>}
      </section>
      <div className="login-foot"><ShieldCheck size={16}/>Secret 在浏览器中加密后保存</div>
    </div>
    <Modal open={setup} centered title="配置 GitHub 登录" onCancel={() => setSetup(false)}
      footer={<Button type="primary" onClick={() => setSetup(false)}>知道了</Button>}>
      <div className="fields">
        <p>在 GitHub <a href="https://github.com/settings/applications/new" target="_blank"
          rel="noopener noreferrer">创建 OAuth App ↗</a>，填写下面两个地址。</p>
        <div>
          <p>Homepage URL</p>
          <Typography.Text copyable={{ text: location.origin + '/' }}><code>{location.origin}/</code></Typography.Text>
        </div>
        <div>
          <p>Authorization callback URL</p>
          <Typography.Text copyable={{ text: callback }}><code>{callback}</code></Typography.Text>
        </div>
        <p>{local ? <>在 <code>apps/worker/.dev.vars</code> 中填写</> : '在 Cloudflare Worker 的 Variables and Secrets 中设置'}
          {' '}<code>GITHUB_CLIENT_ID</code>、<code>GITHUB_CLIENT_SECRET</code> 和 <code>SESSION_SECRET</code>。
          {local ? '重启本地服务后刷新页面。' : '部署设置后刷新页面。'}</p>
        <p>请用至少 32 个随机字符设置并备份 <code>SESSION_SECRET</code>。本地和线上共用加密配置时需填相同的值。</p>
        <a href={docs} target="_blank" rel="noopener noreferrer">查看完整配置说明 ↗</a>
      </div>
    </Modal>
  </main>
}
