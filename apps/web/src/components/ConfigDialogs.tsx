import { useState } from 'react'
import { Alert, Input, Modal, Radio, Segmented, Select } from 'antd'
import { BookMarked, Braces, KeyRound, ShieldCheck } from 'lucide-react'
import type { Config, ConfigType } from '../lib/configs'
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
  target?: { repo: Repository; secrets: Config[]; errors: Partial<Record<ConfigType, string>> }
  close: () => void
  save: (draft: TargetDraft) => Promise<void>
}) {
  const { item, target } = props
  const [name, setName] = useState(item?.name ?? '')
  const [kind, setKind] = useState<ConfigType>(item?.kind ?? (target?.errors.Variable ? 'Secret' : 'Variable'))
  const [value, setValue] = useState(item?.kind === 'Variable' ? item.value : '')
  const [useLibrary, setUseLibrary] = useState(false)
  const [sourceName, setSourceName] = useState<string>()
  const { modal, submit, error, clearError } = useSubmit(props.close)
  const busy = modal.confirmLoading
  const secret = kind === 'Secret'
  const replacing = !!target && !!item && secret
  const normalizedName = name.trim().toUpperCase()
  const editingSource = !!item && !target
  const renamed = editingSource && !!normalizedName && normalizedName !== item.name
  const sameValue = editingSource && (item.kind === 'Secret' ? value === '' : value === item.value)
  const saveLabel = renamed && sameValue ? '保存名称' : replacing ? '确认替换' : secret ? '加密并保存' : '保存配置'
  const placeholder = editingSource && secret ? '只改名称时留空，原密钥会保留'
    : secret ? '输入新的敏感值，支持多行内容' : '请输入非敏感配置值'
  const hint = !secret ? 'Variable 会以明文保存。私钥、令牌和密码请使用 Secret。'
    : target ? '请确认目标仓库及其工作流可信。GitHub 不提供 Secret 原文，写入后无法找回旧值。'
    : '浏览器会自动加密 Secret，保存后不再显示原文。'
  const save = submit(async () => {
    const fromSecret = useLibrary ? target?.secrets.find(s => s.name === sourceName) : undefined
    if (useLibrary && !fromSecret) throw new Error('请选择配置库中的 Secret。')
    if (!normalizedName) throw new Error('请填写配置名称。')
    if (!fromSecret && !value.trim() && !(renamed && sameValue)) throw new Error('请填写配置值。')
    await props.save({ name: normalizedName, kind, value, ...(fromSecret && { fromSecret }) })
  })

  return <Modal {...modal} title={replacing ? '替换 Secret' : item ? '编辑配置' : '新建配置'} onOk={save}
    okText={saveLabel} okButtonProps={{ disabled: sameValue && normalizedName === item?.name }} width={490}>
    <div className="fields" onChange={clearError}>
      {target && <div className="target-context">
        <BookMarked size={16}/><b>{target.repo.full_name}</b>
        <span className="visibility">{target.repo.private ? '私有仓库' : '公开仓库'}</span>
      </div>}
      {target && item ? <div className="target-identity">
        <span className={'kind-tag ' + item.kind}>{item.kind}</span><code>{item.name}</code>
      </div> : <>
        <Segmented size="large" block disabled={!!item || busy} value={kind}
          onChange={next => { setKind(next as ConfigType); setValue(''); setUseLibrary(false); setSourceName(undefined) }}
          options={[
            { value: 'Variable', label: 'Variable', disabled: !!target?.errors.Variable, icon: <Braces size={16}/> },
            { value: 'Secret', label: 'Secret', disabled: !!target?.errors.Secret, icon: <KeyRound size={16}/> },
          ]}/>
        <label>配置名称
          <Input size="large" disabled={busy} value={name} onChange={e => setName(e.target.value.toUpperCase())}
            autoComplete="off" spellCheck={false} placeholder={secret ? '例如 MAIN_SERVER_SSH_KEY' : '例如 SERVER_HOST'}/>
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
        <Select size="large" showSearch disabled={busy} value={sourceName} placeholder="搜索或选择 Secret"
          notFoundContent="没有匹配的 Secret"
          options={target.secrets.map(({ name }) => ({ value: name, label: name }))}
          onChange={next => {
            if (!item && (!name.trim() || name === sourceName)) setName(next)
            setSourceName(next)
          }}/>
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

export function RemoveDialog({ item, target, close, remove }: {
  item: Config | TargetItem; target?: string; close: () => void; remove: () => Promise<void>
}) {
  const { modal, submit, error } = useSubmit(close)
  return <Modal {...modal} title="删除配置" okText="确认删除" okButtonProps={{ danger: true }} onOk={submit(remove)}>
    <div className="fields">
      {target ? <p>将从仓库 <b>{target}</b> 永久删除 {item.kind} <b>{item.name}</b>。
        依赖此配置的工作流可能会失败。配置库和其他仓库不受影响。</p>
        : <p>将从配置仓库永久删除 <b>{item.name}</b>。已注入其他仓库的值会保留。</p>}
      {error}
    </div>
  </Modal>
}
