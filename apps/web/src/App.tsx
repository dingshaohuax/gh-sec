import { useEffect, useRef, useState } from 'react'
import { NavLink, Navigate, Route, Routes, useLocation } from 'react-router'
import { Alert, App as AntApp, Button, Dropdown, Modal, Spin } from 'antd'
import { Login } from './components/Login'
import {
  BookMarked, ChevronDown, CircleHelp, ExternalLink, FolderGit2, History as HistoryIcon,
  Layers, LogOut, Send, ShieldCheck, SlidersHorizontal, X,
} from 'lucide-react'
import { loginError, logout, readSession, watchSession } from './lib/auth'
import { GitHubApi, type GitHubUser, type Repository } from './lib/github'
import { ensureCurrent, parseConfigs, saveConfig, sourceName, writable, type Config } from './lib/configs'
import { planWrites, runBatch, type Run, type Write } from './lib/batch'
import { useIdleTimeout } from './lib/useIdleTimeout'
import { EditorDialog, errorText, RemoveDialog } from './components/ConfigDialogs'
import { ConfigPanel, RepoPanel } from './components/Selectors'
import { RepositoryManager } from './components/RepositoryManager'
import { ConfirmDialog, History, ReportDialog } from './components/Runs'

interface Session {
  sessionId: string
  api: GitHubApi
  source: string
  user: GitHubUser
  controller: AbortController
}

const pages = [
  { path: '/', title: '批量注入', icon: Layers, description: '选择配置项和目标仓库，批量写入 GitHub Actions Secrets 和 Variables。' },
  { path: '/configs', title: '配置管理', icon: SlidersHorizontal, description: '管理常用的 Variables 和加密保存的 Secrets，修改后可再次注入。' },
  { path: '/repositories', title: '仓库管理', icon: FolderGit2, description: '直接管理单个仓库的 Actions Variables 和 Secrets，修改只影响所选仓库。' },
  { path: '/history', title: '注入记录', icon: HistoryIcon, description: '仅记录当前会话的仓库、配置名称和执行结果，刷新页面后清空。' },
]

type Dialog = { type: 'edit'; item?: Config } |
  { type: 'remove'; item: Config } | { type: 'run'; jobs: Write[] } |
  { type: 'report'; run: Run; retry?: boolean } | { type: 'help' }

export function App() {
  const [session, setSession] = useState<Session>()
  const [interrupted, setInterrupted] = useState<Run>()
  const [configured, setConfigured] = useState<boolean>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    const url = new URL(location.href)
    if (url.searchParams.has('error')) {
      setError(loginError(url.searchParams.get('error')))
      history.replaceState(history.state, '', '/')
    }
    const controller = new AbortController()
    function expired() {
      controller.abort()
      setError('GitHub 会话已过期或已切换，请重新登录。')
      setSession(undefined)
    }
    void readSession().then(({ configured, user, source, sessionId }) => {
      if (controller.signal.aborted) return
      setConfigured(configured)
      if (user && source && sessionId) {
        watchSession(sessionId, expired, controller.signal)
        const api = new GitHubApi(sessionId, controller.signal, expired)
        setSession({ api, user, source, sessionId, controller })
      }
    }).catch(() => setError('暂时无法连接登录服务，请稍后重试。'))
      .finally(() => setLoading(false))
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) location.reload()
    }
    window.addEventListener('pageshow', restored)
    return () => {
      controller.abort()
      window.removeEventListener('pageshow', restored)
    }
  }, [])
  if (loading) return <div className="boot"><Spin size="large"/></div>
  if (!session) return <>
    <Login configured={configured} error={error}/>
    {interrupted && <ReportDialog run={interrupted} close={() => setInterrupted(undefined)}/>}
  </>
  return <Workspace {...session} onInterrupted={setInterrupted}/>
}

function Workspace({ api, user, source, sessionId, controller, onInterrupted }: Session & { onInterrupted: (run: Run) => void }) {
  const { message } = AntApp.useApp()
  const { pathname } = useLocation()
  const page = pages.find(p => p.path === pathname) ?? pages[0]!
  const [dialog, setDialog] = useState<Dialog>()
  const [configs, setConfigs] = useState<Config[]>([])
  const [repos, setRepos] = useState<Repository[]>([])
  const [configNames, selectConfigs] = useState<string[]>([])
  const [repoNames, selectRepos] = useState<string[]>([])
  const [runs, setRuns] = useState<Run[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<{ message: string; repos: boolean }>()
  const [redirecting, setRedirecting] = useState(false)
  const writes = configNames.length * repoNames.length
  const running = useRef<AbortController | null>(null)
  const sensitive = dialog?.type === 'edit' || (dialog?.type === 'run' && dialog.jobs.some(job => job.kind === 'Secret'))
  // A delayed save must not close a new dialog after an idle timeout.
  const activeDraft = useRef<Dialog | undefined>(undefined)
  useEffect(() => { activeDraft.current = dialog }, [dialog])
  const clear = () => { selectConfigs([]); selectRepos([]) }
  const close = () => setDialog(undefined)

  async function refresh(initial = false) {
    setLoading(true)
    setLoadError(undefined)
    const [repoList, variables] = await Promise.allSettled([api.listRepositories(), api.listVariables(source)])
    setRepos(repoList.status === 'fulfilled' ? repoList.value : [])
    try {
      if (repoList.status === 'rejected') throw repoList.reason
      if (variables.status === 'rejected') throw variables.reason
      const items = parseConfigs(variables.value)
      setConfigs(items)
      const projects = repoList.value
      selectRepos(current => current.filter(name => projects.some(repo => repo.full_name === name && !writable(repo, source))))
      selectConfigs(current => current.filter(name => items.some(c => c.name === name)))
      if (!initial) void message.success('仓库和配置已刷新')
    } catch (err) {
      setLoadError({ message: errorText(err), repos: repoList.status === 'rejected' })
      setConfigs([])
      clear()
    } finally { setLoading(false) }
  }

  useEffect(() => { void refresh(true) }, [])
  useIdleTimeout(sensitive, () => {
    activeDraft.current = undefined
    running.current?.abort()
    setDialog(active => active?.type === 'edit' ? undefined : active)
  })

  useEffect(() => {
    const stop = () => controller.abort()
    window.addEventListener('pagehide', stop)
    return () => window.removeEventListener('pagehide', stop)
  }, [controller])

  async function signOut() {
    setRedirecting(true)
    try {
      await logout(sessionId)
      controller.abort()
      location.replace('/')
    } catch {
      setRedirecting(false)
      void message.error('未能退出登录，请检查网络后重试。')
    }
  }

  function confirm(jobs: Write[]) {
    if (jobs.length) setDialog({ type: 'run', jobs })
  }

  const configPanel = <ConfigPanel configs={configs} manage={pathname === '/configs'} selected={configNames}
    onChange={selectConfigs} edit={item => {
      if (loadError) void message.warning('请先重新加载仓库和配置。')
      else setDialog({ type: 'edit', item })
    }}
    remove={item => setDialog({ type: 'remove', item })} refresh={() => void refresh()} loading={loading}/>

  if (redirecting) return <div className="boot"><Spin size="large"/></div>
  return <>
    <header className="masthead">
      <div className="container nav-bar">
        <NavLink className="brand" to="/"><img src="./mark.svg" alt=""/>GhSec</NavLink>
        <nav>{pages.map(({ path, icon: Icon, title }) =>
          <NavLink to={path} key={path} end><Icon size={17}/>{title}</NavLink>)}</nav>
        <div className="account">
          <Button type="text" shape="circle" className="help" aria-label="使用帮助"
            icon={<CircleHelp size={19}/>} onClick={() => setDialog({ type: 'help' })}/>
          <Dropdown trigger={['click']} menu={{ items: [
            { key: 'out', label: '退出登录', icon: <LogOut size={16}/>, onClick: signOut },
          ] }}>
            <Button type="text" loading={redirecting} className="user">
              <img width={26} height={26} alt="" src={user.avatar_url}/>{user.login}<ChevronDown size={14}/>
            </Button>
          </Dropdown>
        </div>
      </div>
    </header>
    <main className="container">
      <div className="intro">
        <div><h1>{page.title}</h1><p>{page.description}</p></div>
        <img src="./flow.svg" alt="" className="flow"/>
      </div>
      {loadError && <Alert className="notice" type="error" showIcon title={loadError.message}
        description={loadError.repos ? '无法加载仓库列表，请检查 GitHub 授权后重试。' :
          pathname === '/repositories' ? '暂时无法从配置库选择 Secret。仍可直接管理有权限的仓库。' :
          <>请确认配置仓库 <b>{source}</b> 已存在，且有权读写其 Actions Variables。
          {source === user.login + '/gh-sec' && !repos.some(r => r.full_name.toLowerCase() === source.toLowerCase()) && <>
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
              <Button type="primary" icon={<Send size={16}/>} disabled={!writes || loading || !!loadError}
                onClick={() => confirm(planWrites(repoNames, configs.filter(c => configNames.includes(c.name))))}>
                批量注入
              </Button>
            </div>
          </section>
        </>}/>
        <Route path="/configs" element={<div className="manage">{configPanel}</div>}/>
        <Route path="/repositories" element={<RepositoryManager api={api} repos={repos} source={source}
          configs={configs} loading={loading} refresh={() => void refresh()}/>}/>
        <Route path="/history" element={<History runs={runs} view={run => setDialog({ type: 'report', run })}/>}/>
        <Route path="*" element={<Navigate to="/" replace/>}/>
      </Routes>
      <footer>
        <span><ShieldCheck size={15}/>Secret 在浏览器中自动加密</span>
        <span><BookMarked size={14}/>配置仓库
          <a href={'https://github.com/' + source + '/settings/variables/actions'}
            target="_blank" rel="noopener noreferrer">{source}<ExternalLink size={12}/></a>
        </span>
      </footer>
    </main>
    {dialog?.type === 'help' && <HelpDialog close={close} />}
    {dialog?.type === 'edit' && <EditorDialog close={close} item={dialog.item} save={async draft => {
      const original = dialog.item
      const saved = await saveConfig(api, source, configs, draft, original)
      if (activeDraft.current !== dialog) {
        void message.info('配置已保存，请刷新列表。')
        return
      }
      setConfigs(original ? configs.map(item => item.name === original.name ? saved : item) : [saved, ...configs])
      if (original && original.name !== saved.name) {
        selectConfigs(names => names.map(name => name === original.name ? saved.name : name))
      }
      close()
      void message.success('配置已保存')
    }}/>}
    {dialog?.type === 'remove' && <RemoveDialog item={dialog.item} close={close} remove={async () => {
      await ensureCurrent(api, source, configs)
      await api.deleteVariable(source, sourceName(dialog.item))
      setConfigs(configs.filter(item => item.name !== dialog.item.name))
      selectConfigs(configNames.filter(name => name !== dialog.item.name))
      close()
      void message.success('配置已删除')
    }}/>}
    {dialog?.type === 'run' && <ConfirmDialog jobs={dialog.jobs} repos={repos} close={close}
      execute={async (batch, progress) => {
        running.current = batch
        try {
          await ensureCurrent(api, source, configs)
          const signal = AbortSignal.any([batch.signal, controller.signal])
          const results = await runBatch(api, dialog.jobs, configs, source, signal, progress)
          const run = { time: Date.now(), results }
          if (controller.signal.aborted) return onInterrupted(run)
          setRuns(previous => [run, ...previous])
          setDialog({ type: 'report', run, retry: true })
        } finally {
          running.current = null
        }
      }}/>}
    {dialog?.type === 'report' && <ReportDialog run={dialog.run}
      close={close} retry={dialog.retry ? confirm : undefined}/>}
  </>
}

function HelpDialog({ close }: { close: () => void }) {
  return <Modal open centered title="使用帮助" onCancel={close}
    footer={<Button type="primary" onClick={close}>知道了</Button>}>
    <div className="fields">
      <p>在「配置管理」中添加配置。Variable 以明文保存，Secret 会在浏览器中自动加密。</p>
      <p>勾选配置与目标仓库，在确认窗口核对后写入。已写入的同名配置会被覆盖。</p>
      <p>在「仓库管理」中直接修改或删除单个仓库的配置。GitHub 不返回 Secret 原文，可输入新值或从配置库选择 Secret 替换。</p>
      <p>登录后即可使用已保存的 Secret。刷新页面会保留登录状态，使用共享电脑时请点击头像退出登录。</p>
      <a href="https://github.com/dingshaohuax/gh-sec#readme" target="_blank" rel="noopener noreferrer">查看部署与使用说明 ↗</a>
    </div>
  </Modal>
}
