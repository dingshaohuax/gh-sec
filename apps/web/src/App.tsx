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
import { configId, ensureCurrent, parseLibrary, saveConfig, sourceName, writable, type Config, type Group } from './lib/configs'
import { IncompleteGroupError, removeGroup, saveGroup } from './lib/groups'
import { duplicateNames, planWrites, runBatch, type Run, type Write } from './lib/batch'
import { useIdleTimeout } from './lib/useIdleTimeout'
import { EditorDialog, errorText, GroupDialog, RemoveDialog, RemoveGroupDialog } from './components/ConfigDialogs'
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
  { path: '/', title: '批量注入', icon: Layers, description: '选择配置组或单项配置，批量写入目标仓库的 GitHub Actions Secrets 和 Variables。' },
  { path: '/configs', title: '配置管理', icon: SlidersHorizontal, description: '用配置组区分不同服务器。不同组可以使用相同的配置名称，注入时不加组名前缀。' },
  { path: '/repositories', title: '仓库管理', icon: FolderGit2, description: '直接管理单个仓库的 Actions Variables 和 Secrets，修改只影响所选仓库。' },
  { path: '/history', title: '注入记录', icon: HistoryIcon, description: '仅记录当前会话的仓库、组名、配置名称和执行结果，刷新页面后清空。' },
]

type Dialog = { type: 'edit'; item?: Config; group?: string } |
  { type: 'group'; group?: Group } | { type: 'removeGroup'; group: Group } |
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
  const [groups, setGroups] = useState<Group[]>([])
  const [repos, setRepos] = useState<Repository[]>([])
  const [configIds, selectConfigs] = useState<string[]>([])
  const [repoNames, selectRepos] = useState<string[]>([])
  const [runs, setRuns] = useState<Run[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<{ message: string; repos: boolean }>()
  const [redirecting, setRedirecting] = useState(false)
  const selected = configs.filter(c => configIds.includes(configId(c)))
  const conflicts = duplicateNames(selected)
  const writes = selected.length * repoNames.length
  const running = useRef<AbortController | null>(null)
  const sensitive = dialog?.type === 'edit' || dialog?.type === 'group' || (dialog?.type === 'run' && dialog.jobs.some(job => job.kind === 'Secret'))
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
      const { configs: items, groups } = parseLibrary(variables.value)
      setGroups(groups)
      setConfigs(items)
      const projects = repoList.value
      selectRepos(current => current.filter(name => projects.some(repo => repo.full_name === name && !writable(repo, source))))
      selectConfigs(current => current.filter(id => items.some(c => configId(c) === id)))
      if (!initial) void message.success('仓库和配置已刷新')
    } catch (err) {
      setLoadError({ message: errorText(err), repos: repoList.status === 'rejected' })
      setGroups([])
      setConfigs([])
      clear()
    } finally { setLoading(false) }
  }

  useEffect(() => { void refresh(true) }, [])
  useIdleTimeout(sensitive, () => {
    activeDraft.current = undefined
    running.current?.abort()
    setDialog(active => active?.type === 'edit' || active?.type === 'group' ? undefined : active)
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

  function openEditor(editor: Dialog) {
    if (loadError) void message.warning('请先重新加载仓库和配置。')
    else setDialog(editor)
  }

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
            <ConfigPanel configs={configs} groups={groups} loading={loading} selected={configIds} onChange={selectConfigs}/>
            <RepoPanel repos={repos} source={source} selected={repoNames} onChange={selectRepos}
              loading={loading} refresh={() => void refresh()}/>
          </div>
          {!!conflicts.length && <Alert className="conflict" type="warning" showIcon
            title="所选配置存在同名项，请为每个名称只保留一份。"
            description={conflicts.join('、')}/>}
          <section className="summary">
            <div className="equation">已选 <b>{configIds.length}</b> 项配置 <X size={14}/>
              <b>{repoNames.length}</b> 个仓库 <span className="sum">共 <b>{writes}</b> 次写入</span>
            </div>
            <div className="actions">
              <Button type="text" className="clear" disabled={!configIds.length && !repoNames.length}
                onClick={clear}>清空选择</Button>
              <Button type="primary" icon={<Send size={16}/>} disabled={!writes || loading || !!loadError || !!conflicts.length}
                onClick={() => confirm(planWrites(repoNames, selected, groups))}>
                批量注入
              </Button>
            </div>
          </section>
        </>}/>
        <Route path="/configs" element={<div className="manage">
          <ConfigPanel configs={configs} groups={groups} loading={loading} refresh={() => void refresh()}
            edit={(item, group) => openEditor({ type: 'edit', item, group })}
            editGroup={group => openEditor({ type: 'group', group })}
            removeGroup={group => setDialog({ type: 'removeGroup', group })}
            remove={item => setDialog({ type: 'remove', item })}/>
        </div>}/>
        <Route path="/repositories" element={<RepositoryManager api={api} repos={repos} source={source}
          configs={configs} groups={groups} loading={loading} refresh={() => void refresh()}/>}/>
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
    {dialog?.type === 'group' && <GroupDialog group={dialog.group} close={close} save={async (name, server) => {
      try {
        const { group, items } = await saveGroup(api, source, configs, groups, name, dialog.group, server)
        if (activeDraft.current !== dialog) {
          void message.info('配置组已保存，请刷新列表。')
          return
        }
        setGroups(dialog.group ? groups.map(g => g.id === group.id ? group : g) : [group, ...groups])
        if (items.length) setConfigs([...items, ...configs])
        close()
        void message.success(dialog.group ? '配置组已重命名' : '配置组已创建')
      } catch (err) {
        if (!(err instanceof IncompleteGroupError)) throw err
        if (activeDraft.current === dialog) {
          close()
          await refresh(true)
        }
        void message.warning(err.message, 8)
      }
    }}/>}
    {dialog?.type === 'removeGroup' && <RemoveGroupDialog group={dialog.group} close={close} remove={async () => {
      await removeGroup(api, source, configs, groups, dialog.group)
      setGroups(groups.filter(g => g.id !== dialog.group.id))
      close()
      void message.success('配置组已删除')
    }}/>}
    {dialog?.type === 'edit' && <EditorDialog groups={groups} initialGroup={dialog.group} close={close} item={dialog.item} save={async draft => {
      const original = dialog.item
      const saved = await saveConfig(api, source, configs, draft, original, groups)
      if (activeDraft.current !== dialog) {
        void message.info('配置已保存，请刷新列表。')
        return
      }
      setConfigs(original ? configs.map(item => configId(item) === configId(original) ? saved : item) : [saved, ...configs])
      if (original && configId(original) !== configId(saved)) {
        selectConfigs(ids => ids.map(id => id === configId(original) ? configId(saved) : id))
      }
      close()
      void message.success('配置已保存')
    }}/>}
    {dialog?.type === 'remove' && <RemoveDialog item={dialog.item} groupName={groups.find(g => g.id === dialog.item.group)?.name} close={close} remove={async () => {
      await ensureCurrent(api, source, configs, groups)
      await api.deleteVariable(source, sourceName(dialog.item))
      setConfigs(configs.filter(item => configId(item) !== configId(dialog.item)))
      selectConfigs(configIds.filter(id => id !== configId(dialog.item)))
      close()
      void message.success('配置已删除')
    }}/>}
    {dialog?.type === 'run' && <ConfirmDialog jobs={dialog.jobs} repos={repos} close={close}
      execute={async (batch, progress) => {
        running.current = batch
        try {
          await ensureCurrent(api, source, configs, groups)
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
      <p>新建「服务器」组可一次保存地址、端口和私钥。已有配置可以在编辑时移入空白组。组名不会写入目标仓库。</p>
      <p>勾选配置与目标仓库，在确认窗口核对后写入。已写入的同名配置会被覆盖。</p>
      <p>在「仓库管理」中直接修改或删除单个仓库的配置。GitHub 不返回 Secret 原文，可输入新值或从配置库选择 Secret 替换。</p>
      <p>登录后即可使用已保存的 Secret。刷新页面会保留登录状态，使用共享电脑时请点击头像退出登录。</p>
      <a href="https://github.com/dingshaohuax/gh-sec#readme" target="_blank" rel="noopener noreferrer">查看部署与使用说明 ↗</a>
    </div>
  </Modal>
}
