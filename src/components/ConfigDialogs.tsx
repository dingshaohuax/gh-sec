import { useState } from 'react'
import { Alert, Button, Input, Modal, Segmented } from 'antd'
import { Braces, KeyRound, LockKeyhole, ShieldCheck } from 'lucide-react'
import { type Config, type ConfigType } from '../lib/configs'
import { createVaultKey, unlockVault, type VaultKey } from '../lib/vault'
import { demoPassword } from '../lib/demo'

export const errorText = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试。'

type KeyProps = { secrets: Config[]; demo: boolean; close: () => void }

function usePassword({ secrets, demo }: KeyProps) {
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const first = secrets.length === 0
  async function derive() {
    if (!password) throw new Error('请输入主密码。')
    if (!first) return unlockVault(password, secrets)
    if (password !== confirm) throw new Error('两次输入的主密码不一致。')
    return createVaultKey(password)
  }
  const fields = <>
    {first && <Alert type="warning" showIcon title="首次保存 Secret，请设置并备份主密码。忘记后无法恢复。"/>}
    {demo && !first && <div className="demo-tip">
      <span>演示主密码 <code>{demoPassword}</code></span>
      <Button type="link" size="small" onClick={() => setPassword(demoPassword)}>填入</Button>
    </div>}
    <label>{first ? '设置主密码' : '主密码'}
      <Input.Password size="large" value={password} onChange={e => setPassword(e.target.value)}
        placeholder={first ? '至少 8 个字符，建议使用随机长密码' : '输入主密码'}
        autoComplete="off"/>
    </label>
    {first && <label>确认主密码
      <Input.Password size="large" value={confirm} onChange={e => setConfirm(e.target.value)}
        placeholder="再次输入主密码" autoComplete="off"/>
    </label>}
  </>
  return { derive, fields }
}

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

export function UnlockDialog(props: KeyProps & { unlock: (key: VaultKey) => void }) {
  const { fields, derive } = usePassword(props)
  const { modal, submit, error } = useSubmit(props.close)
  const unlock = submit(async () => props.unlock(await derive()))
  return <Modal {...modal} title={<h2><LockKeyhole size={19}/>解锁密钥</h2>} width={438}
    okText="解锁" onOk={unlock}>
    <form className="fields" onSubmit={e => { e.preventDefault(); void unlock() }}>
      <p>主密码仅用于在本机解密 {props.secrets.length} 项 Secret。连续 10 分钟未操作会自动锁定。</p>
      {fields}
      {error}
    </form>
  </Modal>
}

export function EditorDialog(props: KeyProps & {
  item?: Config; vault: VaultKey | null
  save: (draft: Config, key: VaultKey | null) => Promise<void>
}) {
  const { item, demo, vault } = props
  const [name, setName] = useState(item?.name ?? '')
  const [kind, setKind] = useState<ConfigType>(item?.kind ?? 'Variable')
  const [value, setValue] = useState(item?.kind === 'Variable' ? item.value : '')
  const { fields, derive } = usePassword(props)
  const { modal, submit, error } = useSubmit(props.close)
  const secret = kind === 'Secret'
  const needsKey = secret && !vault
  const save = submit(async () => {
    if (!name.trim() || !value.trim()) throw new Error('请填写配置名称和值。')
    await props.save({ name: name.trim().toUpperCase(), kind, value }, needsKey ? await derive() : vault)
  })

  return <Modal {...modal} title={item ? '编辑配置' : '新建配置'} onOk={save}
    okText={secret ? '加密并保存' : '保存配置'} width={490}>
    <div className="fields">
      {demo && <p className="demo-tip">演示数据只在本页有效，请勿输入真实凭据。</p>}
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
        ? '先在浏览器内加密，再保存到配置仓库。原文不会回显。'
        : 'Variable 会以明文保存。私钥、令牌和密码请使用 Secret。'}</p>
      {needsKey && fields}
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
