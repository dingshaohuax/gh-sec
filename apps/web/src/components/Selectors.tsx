import { useState, type ReactNode } from 'react'
import { Button, Checkbox, Dropdown, Empty, Input, Select, Spin, Tooltip } from 'antd'
import {
  BookMarked, Braces, ChevronDown, ChevronRight, Ellipsis, Folder, FolderPlus, KeyRound, LockKeyhole, Pencil,
  Plus, RefreshCw, Search, Trash2,
} from 'lucide-react'
import { configId, writable, type Config, type Group } from '../lib/configs'
import type { Repository } from '../lib/github'
import type { TargetItem } from '../lib/targets'

type Selection = {
  selected: string[]
  onChange: (names: string[]) => void
}

function SelectionBox({ selected, onChange, visible, label, children }: Selection & {
  visible: string[]; label?: string; children?: ReactNode
}) {
  const count = visible.filter(name => selected.includes(name)).length
  return <Checkbox aria-label={label} checked={count > 0 && count === visible.length}
    indeterminate={count > 0 && count < visible.length}
    disabled={!visible.length}
    onChange={({ target }) => onChange(target.checked
      ? Array.from(new Set([...selected, ...visible]))
      : selected.filter(name => !visible.includes(name)))}>
    {children}
  </Checkbox>
}

function SelectAll({ visible, ...selection }: Selection & { visible: string[] }) {
  const { selected } = selection
  return <div className="select-all">
    <SelectionBox {...selection} visible={visible}>全选 <span className="total">({visible.length})</span></SelectionBox>
    <span>已选 <strong>{selected.length}</strong></span>
  </div>
}

function Row({ selected, onChange, name, label, disabled, children }: Selection & {
  name: string; label?: string; disabled?: boolean; children: ReactNode
}) {
  const checked = selected.includes(name)
  return <label className={`row ${checked ? 'chosen' : ''} ${disabled ? 'disabled' : ''}`}>
    <Checkbox checked={checked} disabled={disabled} aria-label={label ?? name}
      onChange={() => onChange(checked ? selected.filter(n => n !== name) : [...selected, name])} />
    {children}
  </label>
}

type PanelProps = {
  title: ReactNode; step?: number; actions: ReactNode; children: ReactNode
  filters: string[]; onFilter: (value: number, text: string) => void
  loading: boolean; placeholder: string
}

export function Panel({ title, step, actions, children, filters, onFilter, loading, placeholder }: PanelProps) {
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState(0)
  return <section className="panel">
    <header className="panel-top">
      <h2>{step && <span className="step">{step}</span>}{title}</h2>
      {actions && <div className="actions">{actions}</div>}
    </header>
    <div className="filters">
      <Input placeholder={placeholder} aria-label={placeholder} prefix={<Search size={16} />}
        allowClear value={search} onChange={event => {
          setSearch(event.target.value)
          onFilter(filter, event.target.value.trim().toLowerCase())
        }} />
      <Select value={filter} aria-label={filters[0]} popupMatchSelectWidth={false}
        suffix={<ChevronDown size={15}/>} options={filters.map((label, value) => ({ label, value }))}
        onChange={value => {
          setFilter(value)
          onFilter(value, search.trim().toLowerCase())
        }}/>
    </div>
    <Spin spinning={loading}>{children}</Spin>
  </section>
}

export function ConfigInfo({ item }: { item: Config | TargetItem }) {
  const secret = item.kind === 'Secret'
  return <>
    <span className={`kind-icon ${item.kind}`}>{secret ? <KeyRound size={18} /> : <Braces size={19} />}</span>
    <span className="entry">
      <span className="config-name" title={item.name}>{item.name}</span>
      {secret ? <span className="masked">••••••••••••</span>
        : <span className="preview" title={item.value}>{item.value}</span>}
    </span>
    <span className={`kind-tag ${item.kind}`}>{item.kind}</span>
  </>
}

type ConfigMode = Selection | {
  edit: (item?: Config, group?: string) => void; remove: (item: Config) => void
  editGroup: (group?: Group) => void; removeGroup: (group: Group) => void
  refresh: () => void
}

function GroupHeader({ group, items, visible, mode, expanded, toggle }: {
  group: Group; items: Config[]; visible: Config[]; mode: ConfigMode; expanded: boolean; toggle: () => void
}) {
  const manage = 'edit' in mode
  const selected = manage ? 0 : visible.filter(item => mode.selected.includes(configId(item))).length
  const variable = (name: string) => items.find(c => c.name === name && c.kind === 'Variable')?.value
  const host = variable('SERVER_IP')
  const port = variable('SERVER_PORT')
  const filtered = visible.length < items.length
  return <div className={'group-header' + (selected ? ' active' : '')}>
    {!manage && <SelectionBox {...mode} visible={visible.map(configId)}
      label={'选择' + group.name + (filtered ? '的筛选结果' : '全部配置')}/>}
    <button className="group-title" aria-expanded={expanded} onClick={toggle}>
      <Folder size={17}/>
      <b title={group.name}>{group.name}</b>
      <span className="group-count">{filtered ? `匹配 ${visible.length}/${items.length}`
        : selected ? `${selected}/${items.length}` : items.length}</span>
      {!expanded && host && !filtered && <span className="group-host">{host}{port && ':' + port}</span>}
      {expanded ? <ChevronDown size={15}/> : <ChevronRight size={15}/>}
    </button>
    {manage && group.id && <Dropdown trigger={['click']} menu={{
      items: [
        { key: 'add', label: '添加配置', icon: <Plus size={14}/> },
        { key: 'rename', label: '重命名配置组', icon: <Pencil size={14}/> },
        { key: 'delete', label: items.length ? '移出所有配置后可删除组' : '删除空配置组',
          icon: <Trash2 size={14}/>, danger: true, disabled: !!items.length },
      ],
      onClick: ({ key }) => {
        if (key === 'add') mode.edit(undefined, group.id)
        else if (key === 'rename') mode.editGroup(group)
        else mode.removeGroup(group)
      },
    }}>
      <Button type="text" aria-label={group.name + ' 分组操作'} icon={<Ellipsis size={17}/>}/>
    </Dropdown>}
  </div>
}

export function ConfigPanel({ configs, groups, loading, ...mode }: ConfigMode & {
  configs: Config[]; groups: Group[]; loading: boolean
}) {
  const manage = 'edit' in mode
  const [[type, text], filter] = useState<[number, string]>([0, ''])
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const options = ['全部类型', 'Variable', 'Secret']
  const filtering = !!text || !!type
  const sections = [...groups, { id: '', name: '未分组' }].flatMap(group => {
    const items = configs.filter(c => (c.group ?? '') === group.id)
    if (group.id) items.sort((a, b) => a.name.localeCompare(b.name))
    const matchesGroup = group.name.toLowerCase().includes(text)
    const visible = items.filter(c => (!type || c.kind === options[type]) &&
      (matchesGroup || c.name.toLowerCase().includes(text)))
    const showEmptyGroup = manage && group.id && !items.length && !type && matchesGroup
    if (!visible.length && !showEmptyGroup) return []
    return [{ group, items, visible }]
  })
  return <Panel step={manage ? undefined : 1} title={manage ? '全部配置' : '选择配置'}
    filters={options} onFilter={(value, text) => filter([value, text])}
    loading={loading} placeholder="搜索配置或组名" actions={manage && <>
      <RefreshButton loading={loading} refresh={mode.refresh}/>
      <Button type="link" disabled={loading} icon={<Plus size={16}/>} onClick={() => mode.edit()}>新建配置</Button>
      <Button type="primary" disabled={loading} icon={<FolderPlus size={16}/>}
        onClick={() => mode.editGroup()}>新建组</Button>
    </>}>
    {!manage && <SelectAll {...mode} visible={sections.flatMap(s => s.visible.map(configId))}/>}
    <div className="rows config-rows">
      {!sections.length && !loading && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={configs.length || filtering ? '没有匹配的配置' : manage ? '还没有配置' : '暂无配置，请先在「配置管理」中添加。'}/>}
      {sections.map(({ group, items, visible }, index) => {
        const key = (filtering ? 'search:' : '') + group.id
        const open = !groups.length || (expanded[key] ?? (manage || filtering || index === 0))
        return <div key={group.id} className={groups.length ? 'config-group' : undefined}>
          {!!groups.length && <GroupHeader mode={mode} group={group} items={items} visible={visible} expanded={open}
            toggle={() => setExpanded(prev => ({ ...prev, [key]: !open }))}/>}
          {manage && open && !visible.length && <button className="group-empty" onClick={() => mode.edit(undefined, group.id)}>
            <Plus size={14}/> 添加第一项配置
          </button>}
          {open && visible.map(item => {
            const id = configId(item)
            const label = (group.id ? group.name + ' ' : '') + item.name
            return manage ? <div key={id} className="row config-admin">
              <ConfigInfo item={item}/>
              <span className="actions">
                <Button type="text" aria-label={'编辑 ' + label} icon={<Pencil size={16}/>} onClick={() => mode.edit(item)}/>
                <Button type="text" danger aria-label={'删除 ' + label} icon={<Trash2 size={16}/>} onClick={() => mode.remove(item)}/>
              </span>
            </div> : <Row key={id} name={id} label={label} {...mode}><ConfigInfo item={item}/></Row>
          })}
        </div>
      })}
    </div>
  </Panel>
}

const languages: Record<string, string> = {
  TypeScript: '#3178c6', JavaScript: '#e9c933', Python: '#3974a5', Vue: '#41b883',
  Go: '#00add8', Rust: '#d79678', CSS: '#663399', Java: '#b07219', Shell: '#89c755',
  HTML: '#e34c26', Ruby: '#b42023', Swift: '#f05138', Kotlin: '#a97bff', Dart: '#00b4ab',
}

export function RefreshButton({ refresh, loading, title = '重新加载仓库和配置' }: {
  refresh: () => void; loading: boolean; title?: string
}) {
  return <Tooltip title={title}>
    <Button type="text" className="refresh" icon={<RefreshCw size={15}/>} loading={loading} onClick={refresh}>刷新</Button>
  </Tooltip>
}

type RepoPicker = { current: string; openRepo: (name: string) => void }

export function RepoPanel({ repos, source, loading, refresh, ...selection }: (Selection | RepoPicker) & {
  repos: Repository[]; source: string; loading: boolean; refresh: () => void
}) {
  const [[scope, text], filter] = useState<[number, string]>([0, ''])
  const single = 'openRepo' in selection
  const filters = ['全部仓库', '公开仓库', '私有仓库']
  if (!single) filters.push('仅看已选')
  const items = repos.filter(repo => repo.full_name.toLowerCase().includes(text)
    && (scope === 0 || (scope === 1 && !repo.private) || (scope === 2 && repo.private)
      || (scope === 3 && !single && selection.selected.includes(repo.full_name))))
  return <Panel step={single ? undefined : 2} title={single ? '选择仓库' : '目标仓库'} placeholder="搜索仓库名称" loading={loading}
    filters={filters} onFilter={(value, text) => filter([value, text])}
    actions={<RefreshButton loading={loading} refresh={refresh}/>}>
    {!single && <SelectAll {...selection} visible={items.filter(repo => !writable(repo, source)).map(r => r.full_name)} />}
    <div className="rows">
      {!items.length && !loading && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的仓库"/>}
      {items.map(repo => {
        const restricted = writable(repo, source)
        const [owner, name] = repo.full_name.split('/')
        const info = <>
          <BookMarked size={18} className="repo-icon"/>
          <span className="repo-name" title={repo.full_name}>
            <span className="repo-owner">{owner}<span className="slash">/</span></span><b>{name}</b>
          </span>
          <span className="visibility">
            {repo.private && !restricted && <LockKeyhole size={11}/>}
            {restricted || (repo.private ? 'Private' : 'Public')}
          </span>
        </>
        if (single) {
          const current = selection.current === repo.full_name
          const isSource = repo.full_name.toLowerCase() === source.toLowerCase()
          return <button key={repo.id} className={`row repo-option ${current ? 'chosen' : ''}`}
            aria-pressed={current} aria-label={repo.full_name} disabled={isSource}
            title={isSource ? '请在「配置管理」中管理配置仓库' : repo.full_name}
            onClick={() => selection.openRepo(repo.full_name)}>
            {info}<ChevronRight size={16}/>
          </button>
        }
        return <Row {...selection} key={repo.id} name={repo.full_name} disabled={!!restricted}>
          {info}
          {repo.language && <span className="language">
            <i style={{ backgroundColor: languages[repo.language] ?? '#8b97ac' }}/>
            {repo.language}
          </span>}
        </Row>
      })}
    </div>
  </Panel>
}
