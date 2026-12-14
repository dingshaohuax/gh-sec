import { useEffect, useState } from 'react'
import { Alert, App, Button, Empty, Input, Modal } from 'antd'
import { BookMarked, FolderGit2, Pencil, Plus, Trash2 } from 'lucide-react'
import { writable, type Config, type ConfigType, type Group } from '../lib/configs'
import type { GitHubApi, Repository } from '../lib/github'
import { saveTarget, type TargetItem } from '../lib/targets'
import { useIdleTimeout } from '../lib/useIdleTimeout'
import { EditorDialog, errorText, RemoveDialog } from './ConfigDialogs'
import { ConfigInfo, Panel, RefreshButton, RepoPanel } from './Selectors'

type ManagerProps = {
  api: GitHubApi
  source: string
  configs: Config[]
  groups: Group[]
  repos: Repository[]
  loading: boolean
  refresh: () => void
}

export function RepositoryManager({ repos, refresh, ...props }: ManagerProps) {
  const [current, openRepo] = useState('')
  const repo = repos.find(r => r.full_name === current)
  return <div className="columns repositories">
    <RepoPanel repos={repos} source={props.source} loading={props.loading} refresh={refresh}
      current={current} openRepo={openRepo}/>
    {repo ? <TargetPanel key={repo.id} {...props} repo={repo}/> :
      <section className="panel pick-repo">
        <FolderGit2 size={40}/><h2>选择仓库后查看配置</h2>
        <p>可查看变量值和更新时间。GitHub 不提供 Secret 原文。</p>
      </section>}
  </div>
}

type TargetList = { items: TargetItem[]; errors: Partial<Record<ConfigType, string>> }
type Dialog = { type: 'edit'; item?: TargetItem } | { type: 'remove'; item: TargetItem }
  | { type: 'view'; item: TargetItem & { kind: 'Variable' } }

async function loadTarget(api: GitHubApi, name: string): Promise<TargetList> {
  const [variables, secrets] = await Promise.allSettled([
    api.listTargetVariables(name), api.listTargetSecrets(name),
  ])
  const items: TargetItem[] = []
  const errors: TargetList['errors'] = {}
  if (variables.status === 'fulfilled') {
    for (const variable of variables.value) items.push({ ...variable, kind: 'Variable' })
  } else errors.Variable = errorText(variables.reason)
  if (secrets.status === 'fulfilled') {
    for (const secret of secrets.value) items.push({ ...secret, kind: 'Secret' })
  } else errors.Secret = errorText(secrets.reason)
  return { items, errors }
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false })
const filters = ['全部类型', 'Variable', 'Secret']

function TargetPanel({ api, repo, source, configs, groups, loading }: Omit<ManagerProps, 'repos' | 'refresh'> & { repo: Repository }) {
  const { message } = App.useApp()
  const [list, setList] = useState<TargetList>()
  const [revision, setRevision] = useState(0)
  const [dialog, setDialog] = useState<Dialog>()
  const [[kind, text], filter] = useState<[number, string]>([0, ''])
  const name = repo.full_name
  const restricted = writable(repo, source)
  const busy = loading || !list
  const items = list?.items.filter(item => (!kind || filters[kind] === item.kind) && item.name.toLowerCase().includes(text))
  const close = () => setDialog(undefined)
  const reload = () => setRevision(n => n + 1)
  useIdleTimeout(!!dialog, close)

  useEffect(() => {
    let active = true
    setList(undefined)
    void loadTarget(api, repo.full_name).then(result => {
      if (active) setList(result)
    })
    return () => { active = false }
  }, [api, repo, revision])

  function completed(action: string) {
    setDialog(current => current === dialog ? undefined : current)
    void message.success(name + ' 的配置已' + action)
    reload()
  }

  return <>
    <Panel title={<><BookMarked size={18}/><span title={name}>{name}</span></>}
      filters={filters} placeholder="搜索配置名称" onFilter={(value, text) => filter([value, text])}
      loading={busy} actions={<>
        <RefreshButton title="重新读取当前仓库的配置" loading={busy} refresh={reload}/>
        {restricted ? <span className="visibility">{restricted}</span> :
          <Button type="primary" icon={<Plus size={16}/>} disabled={busy || !!(list.errors.Variable && list.errors.Secret)}
            onClick={() => setDialog({ type: 'edit' })}>新建配置</Button>}
      </>}>
      <div className="rows target-rows">
        {list && Object.entries(list.errors).map(([type, reason]) =>
          <Alert key={type} showIcon type="warning" title={type + ' 读取失败。' + reason}/>)}
        {list && !items?.length && !Object.keys(list.errors).length &&
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={list.items.length ? '没有匹配的配置' : '此仓库暂无配置'}/>}
        {items?.map(item => <div className="row config-admin" key={item.kind + ':' + item.name}>
          <ConfigInfo item={item}/>
          <time dateTime={item.updated_at} title={new Date(item.updated_at).toLocaleString('zh-CN')}>
            更新于 {timeFormat.format(new Date(item.updated_at))}
          </time>
          {restricted ? item.kind === 'Variable' &&
            <Button type="text" onClick={() => setDialog({ type: 'view', item })}>查看</Button> :
            <span className="actions">
              <Button type="text" disabled={busy} icon={<Pencil size={16}/>} title={item.kind === 'Secret' ? '替换' : '编辑'}
                aria-label={(item.kind === 'Secret' ? '替换 ' : '编辑 ') + item.name}
                onClick={() => setDialog({ type: 'edit', item })}/>
              <Button type="text" disabled={busy} danger icon={<Trash2 size={16}/>} title="删除"
                aria-label={'删除 ' + item.kind + ' ' + item.name} onClick={() => setDialog({ type: 'remove', item })}/>
            </span>}
        </div>)}
      </div>
    </Panel>
    {dialog?.type === 'view' && <Modal open centered title={dialog.item.name} onCancel={close} footer={null}>
      <Input.TextArea rows={6} readOnly value={dialog.item.value}/>
    </Modal>}
    {dialog?.type === 'edit' && <EditorDialog groups={groups} item={dialog.item} close={close}
      target={{ repo, secrets: configs.filter(item => item.kind === 'Secret'), errors: list?.errors ?? {} }}
      save={async draft => {
        if (!list || list.errors[draft.kind]) throw new Error('未能读取该类型的配置，请刷新后重试。')
        if (!dialog.item && list.items.some(item => item.kind === draft.kind && item.name === draft.name)) {
          throw new Error('此仓库已有同名的 ' + draft.kind + '，请直接编辑。')
        }
        await saveTarget(api, name, draft, dialog.item, source, configs, groups)
        completed('保存')
      }}/>}
    {dialog?.type === 'remove' && <RemoveDialog item={dialog.item} target={name} close={close} remove={async () => {
      const { kind, name: key, updated_at } = dialog.item
      await api.deleteTarget(name, kind, key, updated_at)
      completed('删除')
    }}/>}
  </>
}
