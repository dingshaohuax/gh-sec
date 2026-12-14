import { useState } from 'react'
import { Alert, Input, Modal, Segmented } from 'antd'
import { Braces, KeyRound, ShieldCheck } from 'lucide-react'
import { type Config, type ConfigType } from '../lib/configs'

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
    modal: { open: true, centered: true, cancelText: '取消', onCancel: () => !busy && close(), confirmLoading: busy },
    submit, error: error && <Alert showIcon type="error" title={error}/>,
  }
}

export function EditorDialog(props: {
  item?: Config
  close: () => void
  save: (draft: Config) => Promise<void>
}) {
  const { item } = props
  const [name, setName] = useState(item?.name ?? '')
  const [kind, setKind] = useState<ConfigType>(item?.kind ?? 'Variable')
  const [value, setValue] = useState(item?.kind === 'Variable' ? item.value : '')
  const { modal, submit, error } = useSubmit(props.close)
  const secret = kind === 'Secret'
  const save = submit(async () => {
    if (!name.trim() || !value.trim()) throw new Error('请填写配置名称和值。')
    await props.save({ name: name.trim().toUpperCase(), kind, value })
  })

  return <Modal {...modal} title={item ? '编辑配置' : '新建配置'} onOk={save}
    okText={secret ? '加密并保存' : '保存配置'} width={490}>
    <div className="fields">
      <Segmented size="large" block disabled={!!item} value={kind}
        onChange={next => { setKind(next as ConfigType); setValue('') }}
        options={[
          { value: 'Variable', label: 'Variable', icon: <Braces size={16}/> },
          { value: 'Secret', label: 'Secret', icon: <KeyRound size={16}/> },
        ]}/>
      <label>配置名称
        <Input size="large" disabled={!!item} value={name} onChange={e => setName(e.target.value.toUpperCase())}
          autoComplete="off" spellCheck={false} placeholder={secret ? '例如 MAIN_SERVER_SSH_KEY' : '例如 SERVER_HOST'}/>
      </label>
      <label>{secret && item ? '替换密钥' : '配置值'}
        <Input.TextArea rows={4} value={value} onChange={e => setValue(e.target.value)}
          placeholder={secret ? '输入新的敏感值，支持多行内容' : '请输入非敏感配置值'}
          autoComplete="off" spellCheck={false} />
      </label>
      <p className="safety"><ShieldCheck size={16}/>{secret
        ? '浏览器会自动加密 Secret，保存后不再显示原文。'
        : 'Variable 会以明文保存。私钥、令牌和密码请使用 Secret。'}</p>
      {error}
    </div>
  </Modal>
}

export function RemoveDialog({ item, close, remove }: {
  item: Config; close: () => void; remove: () => Promise<void>
}) {
  const { modal, submit, error } = useSubmit(close)
  return <Modal {...modal} title="删除配置" okText="确认删除" okButtonProps={{ danger: true }} onOk={submit(remove)}>
    <div className="fields">
      <p>将从配置仓库永久删除 <b>{item.name}</b>。已注入其他仓库的值会保留。</p>
      {error}
    </div>
  </Modal>
}
