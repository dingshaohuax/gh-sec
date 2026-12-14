import { useEffect, useRef, useState } from 'react'
import { NavLink, Navigate, Route, Routes, useLocation } from 'react-router'
import { Alert, App as AntApp, Button, Dropdown, Modal, Spin, Tooltip } from 'antd'
import { GithubFilled } from '@ant-design/icons'
import {
  BookMarked, ChevronDown, CircleHelp, ExternalLink, History as HistoryIcon,
  Layers, LockKeyhole, LockKeyholeOpen, LogOut, Send, ShieldCheck, SlidersHorizontal, X,
} from 'lucide-react'
import { authConfigured, completeLogin, logout, startLogin } from './lib/auth'
import { GitHubApi, type GitHubUser, type Repository } from './lib/github'
import { ensureCurrent, parseConfigs, saveConfig, sourceName, writable, type Config, type Store } from './lib/configs'
import { createDemo, demoSource } from './lib/demo'
import type { VaultKey } from './lib/vault'
import { planWrites, runBatch, type Run, type Write } from './lib/batch'
import { EditorDialog, errorText, RemoveDialog, UnlockDialog } from './components/ConfigDialogs'
import { ConfigPanel, RepoPanel } from './components/Selectors'
import { ConfirmDialog, History, ReportDialog } from './components/Runs'

interface Session {
  api: Store
  source: string
  user?: GitHubUser
  controller?: AbortController
  warning?: string
}

const pages = [
  { path: '/', title: '批量注入', icon: Layers, description: '选择配置项和目标仓库，批量写入 GitHub Actions Secrets 和 Variables。' },
  { path: '/configs', title: '配置管理', icon: SlidersHorizontal, description: '管理常用的 Variables 和加密保存的 Secrets，修改后可再次注入。' },
  { path: '/history', title: '注入记录', icon: HistoryIcon, description: '仅记录当前会话的仓库、配置名称和执行结果，刷新页面后清空。' },
]

type Dialog = { type: 'unlock'; jobs?: Write[] } | { type: 'edit'; item?: Config } |
  { type: 'remove'; item: Config } | { type: 'run'; jobs: Write[] } |
  { type: 'report'; run: Run; retry?: boolean } | { type: 'help' }

async function initialize(): Promise<Session> {
  let warning
  try {
    const token = await completeLogin()
    if (token) {
      const controller = new AbortController()
      const api = new GitHubApi(token, controller.signal)
      const user = await api.getUser()
      const source = import.meta.env.VITE_STORAGE_REPO?.trim() || user.login + '/gh-sec'
      return { api, user, source, controller }
    }
  } catch (err) {
    warning = errorText(err)
    await logout().catch(() => undefined)
  }
  return { api: await createDemo(), source: demoSource, warning }
}

export function App() {
  const [session, setSession] = useState<Session>()
  const [error, setError] = useState('')
  useEffect(() => {
    void initialize().then(setSession).catch(err => setError(errorText(err)))
  }, [])
  if (error) return <div className="boot"><Alert showIcon type="error" title={error}/></div>
  if (!session) return <div className="boot"><Spin size="large"/></div>
  return <Workspace {...session}/>
}

function Workspace({ api, user, source, warning, controller }: Session) {
  const { message } = AntApp.useApp()
  const { pathname } = useLocation()
  const page = pages.find(p => p.path === pathname) ?? pages[0]!
  const [dialog, setDialog] = useState<Dialog>()
  const [configs, setConfigs] = useState<Config[]>([])
  const [repos, setRepos] = useState<Repository[]>([])
  const [configNames, selectConfigs] = useState<string[]>([])
  const [repoNames, selectRepos] = useState<string[]>([])
  const [key, setKey] = useState<VaultKey | null>(null)
  const [runs, setRuns] = useState<Run[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [redirecting, setRedirecting] = useState(false)
  const demo = !user
  const secrets = configs.filter(item => item.kind === 'Secret')
  const writes = configNames.length * repoNames.length
  const lastActivity = useRef(Date.now())
  const running = useRef<AbortController | null>(null)
  const hasDraft = dialog?.type === 'edit' || dialog?.type === 'unlock'
  // A delayed save or password derivation must not unlock a later session.
  const activeDraft = useRef<Dialog | undefined>(undefined)
  useEffect(() => { activeDraft.current = dialog }, [dialog])
  const clear = () => { selectConfigs([]); selectRepos([]) }
  const close = () => setDialog(undefined)
  const unlock = (vault: VaultKey | null) => { lastActivity.current = Date.now(); setKey(vault) }

  async function refresh(initial = false) {
    setLoading(true)
    setKey(null)
    setLoadError('')
    try {
      const [repoList, variables] = await Promise.allSettled([api.listRepositories(), api.listVariables(source)])
      setRepos(repoList.status === 'fulfilled' ? repoList.value : [])
      if (variables.status === 'rejected') throw variables.reason
      const items = parseConfigs(variables.value)
      setConfigs(items)
      if (repoList.status === 'rejected') throw repoList.reason
      const projects = repoList.value
      selectRepos(current => initial && demo ? projects.slice(0, 2).map(repo => repo.full_name)
        : current.filter(name => projects.some(repo => repo.full_name === name && !writable(repo, source))))
      selectConfigs(current => initial && demo ? items.slice(0, 3).map(c => c.name)
        : current.filter(name => items.some(c => c.name === name)))
      if (!initial) void message.success('仓库和配置已刷新')
    } catch (err) {
      setLoadError(errorText(err))
      setConfigs([])
      clear()
    } finally { setLoading(false) }
  }

  useEffect(() => { void refresh(true) }, [])
  useEffect(() => {
    if (!key && !hasDraft) return
    lastActivity.current = Date.now()
    function lock() {
      activeDraft.current = undefined
      running.current?.abort()
      setKey(null)
      setDialog(active => active?.type === 'edit' || active?.type === 'unlock' ? undefined : active)
    }
    function checkExpiry() {
      if (Date.now() - lastActivity.current >= 600_000) lock()
    }
    function active() {
      checkExpiry()
      lastActivity.current = Date.now()
    }
    const timer = window.setInterval(checkExpiry, 5000)
    window.addEventListener('pointerdown', active)
    window.addEventListener('keydown', active)
    window.addEventListener('pagehide', lock)
    document.addEventListener('visibilitychange', checkExpiry)
    return () => {
      clearInterval(timer)
      window.removeEventListener('pointerdown', active)
      window.removeEventListener('keydown', active)
      window.removeEventListener('pagehide', lock)
      document.removeEventListener('visibilitychange', checkExpiry)
    }
  }, [key, hasDraft])

  useEffect(() => {
    if (!controller) return
    function onRestore(event: PageTransitionEvent) {
      if (event.persisted) location.reload()
    }
    const stop = () => controller.abort()
    window.addEventListener('pagehide', stop)
    window.addEventListener('pageshow', onRestore)
    return () => {
      window.removeEventListener('pagehide', stop)
      window.removeEventListener('pageshow', onRestore)
    }
  }, [controller])

  async function login() {
    if (!authConfigured) return setDialog({ type: 'help' })
    setRedirecting(true)
    try { await startLogin() }
    catch (err) { setRedirecting(false); void message.error(errorText(err)) }
  }

  async function signOut() {
    controller?.abort()
    setKey(null)
    setRedirecting(true)
    try { await logout() }
    finally { location.reload() }
  }

  function confirm(jobs: Write[]) {
    if (jobs.length === 0) return
    setDialog({ type: !key && jobs.some(j => j.kind === 'Secret') ? 'unlock' : 'run', jobs })
  }

  const lockButton = secrets.length > 0 && <Button className="lock" icon={key ? <LockKeyholeOpen size={16}/> : <LockKeyhole size={16}/>}
    onClick={() => key ? setKey(null) : setDialog({ type: 'unlock' })}>{key ? '锁定密钥' : '解锁密钥'}</Button>
  const configPanel = <ConfigPanel configs={configs} manage={pathname === '/configs'} selected={configNames}
    onChange={selectConfigs} edit={item => {
      if (loadError) void message.warning('请先重新加载仓库和配置。')
      else setDialog({ type: 'edit', item })
    }}
    remove={item => setDialog({ type: 'remove', item })} refresh={() => void refresh()} loading={loading}/>
  const keyProps = { close, demo, secrets }

  if (user && redirecting) return <div className="boot"><Spin size="large"/></div>
  return <>
    <header className="masthead">
      <div className="container nav-bar">
        <NavLink className="brand" to="/"><img src="./mark.svg" alt=""/>GhSec</NavLink>
        <nav>{pages.map(({ path, icon: Icon, title }) =>
          <NavLink to={path} key={path} end><Icon size={17}/>{title}</NavLink>)}</nav>
        <div className="account">
          {demo && <Tooltip title="使用本地示例数据，刷新后重置。不会写入真实仓库。">
            <button className="demo-label" onClick={() => setDialog({ type: 'help' })}><i/>演示模式</button>
          </Tooltip>}
          <Button type="text" shape="circle" className="help" aria-label="使用帮助"
            icon={<CircleHelp size={19}/>} onClick={() => setDialog({ type: 'help' })}/>
          {user ? <Dropdown trigger={['click']} menu={{ items: [
            { key: 'out', label: '退出登录', icon: <LogOut size={16}/>, onClick: signOut },
          ] }}>
            <Button type="text" loading={redirecting} className="user">
              <img width={26} height={26} alt="" src={user.avatar_url}/>{user.login}<ChevronDown size={14}/>
            </Button>
          </Dropdown> : <Button className="github" aria-label="GitHub 登录" icon={<GithubFilled/>} loading={redirecting} onClick={login}>
            GitHub 登录
          </Button>}
        </div>
      </div>
    </header>
    <main className="container">
      <div className="intro">
        <div><h1>{page.title}</h1><p>{page.description}</p></div>
        {pathname === '/configs' ? lockButton : <img src="./flow.svg" alt="" className="flow"/>}
      </div>
      {warning && <Alert className="notice" type="warning" title={warning} showIcon closable/>}
      {loadError && <Alert className="notice" type="error" showIcon title={loadError}
        description={<>请确认配置仓库 <b>{source}</b> 已存在，且有权读写其 Actions Variables。
          {source === user?.login + '/gh-sec' && !repos.some(r => r.full_name.toLowerCase() === source.toLowerCase()) && <>
            {' '}<a href="https://github.com/new?name=gh-sec" target="_blank" rel="noopener noreferrer">新建 gh-sec 仓库 ↗</a>
          </>}</>}
        action={<Button onClick={() => void refresh()}>重新加载</Button>}/>}
      <Routes>
        <Route path="/" element={<>
          <div className="columns">
            {configPanel}
            <RepoPanel repos={repos} source={source} selected={repoNames} onChange={selectRepos}
              loading={loading} refresh={() => void refresh()}/>
          </div>
          <section className="summary">
            <div className="equation">已选 <b>{configNames.length}</b> 项配置 <X size={14}/>
              <b>{repoNames.length}</b> 个仓库 <span className="sum">共 <b>{writes}</b> 次写入</span>
            </div>
            <div className="actions">
              <Button type="text" className="clear" disabled={!configNames.length && !repoNames.length}
                onClick={clear}>清空选择</Button>
              {lockButton}
              <Button type="primary" icon={<Send size={16}/>} disabled={!writes || loading || !!loadError}
                onClick={() => confirm(planWrites(repoNames, configs.filter(c => configNames.includes(c.name))))}>
                批量注入
              </Button>
            </div>
          </section>
        </>}/>
        <Route path="/configs" element={<div className="manage">{configPanel}</div>}/>
        <Route path="/history" element={<History runs={runs} view={run => setDialog({ type: 'report', run })}/>}/>
        <Route path="*" element={<Navigate to="/" replace/>}/>
      </Routes>
      <footer>
        <span><ShieldCheck size={15}/>密钥仅在浏览器本地解密</span>
        <span><BookMarked size={14}/>配置仓库
          {demo ? <span>{source}</span> : <a href={'https://github.com/' + source + '/settings/variables/actions'}
            target="_blank" rel="noopener noreferrer">{source}<ExternalLink size={12}/></a>}
        </span>
      </footer>
    </main>
    {dialog?.type === 'help' && <HelpDialog close={close} demo={demo} />}
    {dialog?.type === 'unlock' && <UnlockDialog {...keyProps} unlock={vault => {
      if (activeDraft.current !== dialog) return
      unlock(vault)
      if (dialog.jobs) setDialog({ type: 'run', jobs: dialog.jobs })
      else { close(); void message.success('密钥已解锁') }
    }}/>}
    {dialog?.type === 'edit' && <EditorDialog {...keyProps} item={dialog.item} vault={key} save={async (draft, vault) => {
      if (activeDraft.current !== dialog) return
      const saved = await saveConfig(api, source, configs, draft, !!dialog.item, vault)
      if (activeDraft.current !== dialog) {
        void message.info('有配置在锁定后保存成功，请刷新列表。')
        return
      }
      setConfigs(dialog.item ? configs.map(item => item.name === saved.name ? saved : item) : [saved, ...configs])
      if (saved.kind === 'Secret') unlock(vault)
      close()
      void message.success('配置已保存')
    }}/>}
    {dialog?.type === 'remove' && <RemoveDialog item={dialog.item} close={close} remove={async () => {
      await ensureCurrent(api, source, configs)
      await api.deleteVariable(source, sourceName(dialog.item))
      setConfigs(configs.filter(item => item.name !== dialog.item.name))
      selectConfigs(configNames.filter(name => name !== dialog.item.name))
      if (dialog.item.kind === 'Secret' && secrets.length === 1) setKey(null)
      close()
      void message.success('配置已删除')
    }}/>}
    {dialog?.type === 'run' && <ConfirmDialog jobs={dialog.jobs} repos={repos} demo={demo} close={close}
      execute={async (batch, progress) => {
        if (dialog.jobs.some(job => job.kind === 'Secret')) {
          if (!key) throw new Error('密钥已锁定，请重新解锁。')
          running.current = batch
        }
        try {
          await ensureCurrent(api, source, configs)
          const results = await runBatch(api, dialog.jobs, configs, key, batch.signal, progress)
          const run = { time: Date.now(), results }
          setRuns(previous => [run, ...previous])
          setDialog({ type: 'report', run, retry: true })
        } finally {
          running.current = null
        }
      }}/>}
    {dialog?.type === 'report' && <ReportDialog run={dialog.run} demo={demo}
      close={close} retry={dialog.retry ? confirm : undefined}/>}
  </>
}

function HelpDialog({ close, demo }: { close: () => void; demo: boolean }) {
  return <Modal open centered title={authConfigured ? '使用帮助' : '配置 GitHub 登录'} onCancel={close}
    footer={<Button type="primary" onClick={close}>知道了</Button>}>
    <div className="fields">
      {demo && <Alert title="演示模式只使用本页的示例数据，请勿输入真实密钥。" showIcon type="info"/>}
      {!authConfigured && <>
        <p>在 Supabase Auth 中启用 GitHub 登录，将以下页面加入 Redirect URLs。</p>
        <code>{location.origin + location.pathname}</code>
        <p>在本地 .env.local 或 Pages 仓库的 Actions Variables 中设置以下两项，重新启动或构建前端。</p>
        <code>VITE_SUPABASE_URL<br/>VITE_SUPABASE_PUBLISHABLE_KEY</code>
      </>}
      <p>GitHub 登录会请求 <code>repo</code> 权限。请仅在可信站点授权。刷新后需重新登录。</p>
      <p>默认使用登录账号下的 gh-sec 仓库保存配置。新建 Secret 时设置主密码，之后选择配置和仓库，解锁并确认写入。</p>
      <a href="https://github.com/dingshaohuax/gh-sec#readme" target="_blank" rel="noopener noreferrer">查看部署与使用说明 ↗</a>
    </div>
  </Modal>
}
