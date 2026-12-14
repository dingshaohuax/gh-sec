import { useState } from 'react'
import { Alert, Input, Modal, Radio, Segmented, Select } from 'antd'
import { BookMarked, Braces, Folder, KeyRound, Server, ShieldCheck } from 'lucide-react'
import { configId, type Config, type ConfigType, type Group } from '../lib/configs'
import type { ServerDraft } from '../lib/groups'
import type { Repository } from '../lib/github'
import type { TargetDraft, TargetItem } from '../lib/targets'

export const errorText = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试。'

function useSubmit(close: () => void) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = (action: () => Promise<void>) => async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try { await action() }
    catch (err) { setError(errorText(err)) }
    finally { setBusy(false) }
  }
  return {
    modal: {
      open: true, centered: true, cancelText: '取消', onCancel: () => !busy && close(), confirmLoading: busy,
      closable: !busy, cancelButtonProps: { disabled: busy },
    },
    submit, clearError: () => setError(''), error: error && <Alert showIcon type="error" title={error}/>,
  }
}

export function EditorDialog(props: {
  item?: Config | TargetItem
  groups: Group[]
  initialGroup?: string
  target?: { repo: Repository; secrets: Config[]; errors: Partial<Record<ConfigType, string>> }
  close: () => void
  save: (draft: TargetDraft) => Promise<void>
}) {
  const { item, target, groups } = props
  const originalGroup = item && 'group' in item ? item.group : props.initialGroup
  const [group, setGroup] = useState(originalGroup ?? '')
  const [name, setName] = useState(item?.name ?? '')
  const [kind, setKind] = useState<ConfigType>(item?.kind ?? (target?.errors.Variable ? 'Secret' : 'Variable'))
  const [value, setValue] = useState(item?.kind === 'Variable' ? item.value : '')
  const [useLibrary, setUseLibrary] = useState(false)
  const [secretId, setSecretId] = useState<string>()
  const selectedSecret = target?.secrets.find(s => configId(s) === secretId)
  const { modal, submit, error, clearError } = useSubmit(props.close)
  const busy = modal.confirmLoading
  const secret = kind === 'Secret'
  const replacing = !!target && !!item && secret
  const normalizedName = name.trim().toUpperCase()
  const editingSource = !!item && !target
  const renamed = editingSource && !!normalizedName && normalizedName !== item.name
  const moved = editingSource && group !== (originalGroup ?? '')
  const sameValue = editingSource && (item.kind === 'Secret' ? value === '' : value === item.value)
  const saveLabel = (renamed || moved) && sameValue ? '保存更改' : replacing ? '确认替换' : secret ? '加密并保存' : '保存配置'
  const placeholder = editingSource && secret ? '仅改名或移动分组时留空，原密钥会保留'
    : secret ? '输入新的敏感值，支持多行内容' : '请输入非敏感配置值'
  const hint = !secret ? 'Variable 会以明文保存。私钥、令牌和密码请使用 Secret。'
    : target ? '请确认目标仓库及其工作流可信。GitHub 不提供 Secret 原文，写入后无法找回旧值。'
    : '浏览器会自动加密 Secret，保存后不再显示原文。'
  const save = submit(async () => {
    const fromSecret = useLibrary ? selectedSecret : undefined
    if (useLibrary && !fromSecret) throw new Error('请选择配置库中的 Secret。')
    if (!normalizedName) throw new Error('请填写配置名称。')
    if (!fromSecret && !value.trim() && !((renamed || moved) && sameValue)) throw new Error('请填写配置值。')
    await props.save({ name: normalizedName, kind, value, ...(group && !target && { group }), ...(fromSecret && { fromSecret }) })
  })

  return <Modal {...modal} title={replacing ? '替换 Secret' : item ? '编辑配置' : '新建配置'} onOk={save}
    okText={saveLabel} okButtonProps={{ disabled: sameValue && normalizedName === item?.name && !moved }} width={490}>
    <div className="fields" onChange={clearError}>
      {target && <div className="target-context">
        <BookMarked size={16}/><b>{target.repo.full_name}</b>
        <span className="visibility">{target.repo.private ? '私有仓库' : '公开仓库'}</span>
      </div>}
      {target && item ? <div className="target-identity">
        <span className={'kind-tag ' + item.kind}>{item.kind}</span><code>{item.name}</code>
      </div> : <>
        <Segmented size="large" block disabled={!!item || busy} value={kind}
          onChange={next => { setKind(next as ConfigType); setValue(''); setUseLibrary(false); setSecretId(undefined) }}
          options={[
            { value: 'Variable', label: 'Variable', disabled: !!target?.errors.Variable, icon: <Braces size={16}/> },
            { value: 'Secret', label: 'Secret', disabled: !!target?.errors.Secret, icon: <KeyRound size={16}/> },
          ]}/>
        {!target && !!groups.length && <label>配置组
          <Select size="large" disabled={busy} value={group} onChange={id => { setGroup(id); clearError() }}
            options={[{ value: '', label: '未分组' }, ...groups.map(g => ({ value: g.id, label: g.name }))]}/>
        </label>}
        <label>配置名称
          <Input size="large" disabled={busy} value={name} onChange={e => setName(e.target.value.toUpperCase())}
            autoComplete="off" spellCheck={false} placeholder={secret ? '例如 SERVER_SSH_KEY' : '例如 SERVER_IP'}/>
        </label>
        {renamed && <Alert type="warning" showIcon title={<>
          已注入的仓库仍保留 <b>{item.name}</b>。下次注入会使用新名称，工作流中的引用需手动更新。
        </>}/>}
      </>}
      {target && secret && <Radio.Group disabled={busy} value={useLibrary} onChange={event => {
        setUseLibrary(event.target.value)
        setValue('')
      }} options={[
        { label: '手动输入', value: false },
        { label: target.secrets.length ? '从配置库选择' : '配置库暂无可用 Secret', value: true, disabled: !target.secrets.length },
      ]}/>}
      {target && useLibrary ? <label>配置库中的 Secret
        <Select size="large" showSearch={{ optionFilterProp: 'label' }} disabled={busy} value={secretId} placeholder="搜索组名或 Secret"
          notFoundContent="没有匹配的 Secret"
          options={target.secrets.map(s => ({
            value: configId(s), label: (groups.find(g => g.id === s.group)?.name ?? '未分组') + ' / ' + s.name,
          }))}
          onChange={next => {
            if (!item && (!name.trim() || name === selectedSecret?.name)) {
              setName(target.secrets.find(s => configId(s) === next)?.name ?? '')
            }
            setSecretId(next)
          }}/>
      </label> : !target && !secret && normalizedName === 'SERVER_PORT' ? <label>端口号
        <Input size="large" inputMode="numeric" disabled={busy} value={value} autoComplete="off"
          onChange={e => setValue(e.target.value)} placeholder="1–65535"/>
      </label> : <label>{secret && item ? '替换密钥' : '配置值'}{editingSource && secret && '（可选）'}
        <Input.TextArea rows={4} disabled={busy} value={value} onChange={e => setValue(e.target.value)}
          placeholder={placeholder}
          autoComplete="off" spellCheck={false} />
      </label>}
      <p className="safety"><ShieldCheck size={16}/>{hint}</p>
      {error}
    </div>
  </Modal>
}

export function RemoveDialog({ item, target, groupName, close, remove }: {
  item: Config | TargetItem; target?: string; groupName?: string; close: () => void; remove: () => Promise<void>
}) {
  const { modal, submit, error } = useSubmit(close)
  return <Modal {...modal} title="删除配置" okText="确认删除" okButtonProps={{ danger: true }} onOk={submit(remove)}>
    <div className="fields">
      {target ? <p>将从仓库 <b>{target}</b> 永久删除 {item.kind} <b>{item.name}</b>。
        依赖此配置的工作流可能会失败。配置库和其他仓库不受影响。</p>
        : <p>将从{groupName ? <>「{groupName}」组</> : '配置仓库'}永久删除 <b>{item.name}</b>。已注入其他仓库的值会保留。</p>}
      {error}
    </div>
  </Modal>
}

export function GroupDialog({ group, close, save }: {
  group?: Group; close: () => void; save: (name: string, server?: ServerDraft) => Promise<void>
}) {
  const [name, setName] = useState(group?.name ?? '')
  const [template, setTemplate] = useState('server')
  const [ip, setIp] = useState('')
  const [port, setPort] = useState('22')
  const [key, setKey] = useState('')
  const { modal, submit, error, clearError } = useSubmit(close)
  const server = !group && template === 'server'
  const disabled = modal.confirmLoading
  return <Modal {...modal} width={508} title={group ? '重命名配置组' : '新建配置组'}
    okText={group ? '保存' : '创建配置组'}
    onOk={submit(() => save(name.trim(), server ? { ip: ip.trim(), port: port.trim(), key } : undefined))}>
    <div className="fields" onChange={clearError}>
      {!group && <Segmented size="large" block disabled={disabled} value={template}
        onChange={next => { setTemplate(next); clearError() }} options={[
          { value: 'server', label: '服务器', icon: <Server size={16}/> },
          { value: 'empty', label: '空白组', icon: <Folder size={16}/> },
        ]}/>}
      <label>配置组名称
        <Input size="large" disabled={disabled} value={name} onChange={e => setName(e.target.value)}
          autoComplete="off" placeholder={server ? '例如 阿里云 · 北京' : '例如 公共配置'}/>
      </label>
      {server ? <>
        <div className="server-address">
          <label><span>服务器地址 <code>SERVER_IP</code></span>
            <Input size="large" autoComplete="off" disabled={disabled} value={ip} spellCheck={false}
              onChange={e => setIp(e.target.value)} placeholder="IP 地址或域名"/>
          </label>
          <label><span>端口 <code>SERVER_PORT</code></span>
            <Input size="large" inputMode="numeric" disabled={disabled} value={port} autoComplete="off"
              onChange={e => setPort(e.target.value)} placeholder="1–65535"/>
          </label>
        </div>
        <label><span>SSH 私钥 <code>SERVER_SSH_KEY</code></span>
          <Input.TextArea rows={4} disabled={disabled} value={key} onChange={e => setKey(e.target.value)}
            placeholder="粘贴完整私钥，支持多行内容" autoComplete="off" spellCheck={false}/>
        </label>
        <p className="safety"><ShieldCheck size={16}/>地址和端口保存为 Variable，私钥加密保存为 Secret。</p>
      </> : <p>组名只用于区分配置，注入时会保留原有的配置名称。</p>}
      {error}
    </div>
  </Modal>
}

export function RemoveGroupDialog({ group, close, remove }: {
  group: Group; close: () => void; remove: () => Promise<void>
}) {
  const { modal, submit, error } = useSubmit(close)
  return <Modal {...modal} title="删除配置组" okText="确认删除" okButtonProps={{ danger: true }} onOk={submit(remove)}>
    <div className="fields"><p>将删除空配置组「{group.name}」。已注入的仓库不受影响。</p>{error}</div>
  </Modal>
}
