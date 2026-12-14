import { useRef, useState } from 'react'
import { Alert, Button, Empty, Modal, Progress } from 'antd'
import { CheckCircle2, CircleAlert, ChevronRight, Clock3, Send } from 'lucide-react'
import type { Result, Run, Write } from '../lib/batch'
import type { Repository } from '../lib/github'
import { errorText } from './ConfigDialogs'

function summary(results: Result[]) {
  return {
    success: results.filter(r => r.status === 'success').length,
    failed: results.filter(r => r.status === 'failed').length,
    skipped: results.filter(r => r.status === 'skipped').length,
  }
}

function Totals({ results }: { results: Result[] }) {
  const { success, failed, skipped } = summary(results)
  return <span className="totals">
    <span>成功 {success}</span>
    {!!failed && <span>失败 {failed}</span>}
    {!!skipped && <span>未执行 {skipped}</span>}
  </span>
}

export function History({ runs, view }: { runs: Run[]; view: (run: Run) => void }) {
  return <section className="panel history">
    <header className="panel-top"><h2><Clock3 size={18}/>最近的注入</h2></header>
    {!runs.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="本次会话暂无注入记录"/>}
    {runs.map(run => <button key={run.time} onClick={() => view(run)} className="run">
      <span>{new Date(run.time).toLocaleString('zh-CN', { hour12: false })}</span>
      <span>{new Set(run.results.map(r => r.repo)).size} 个仓库</span>
      <Totals results={run.results}/><ChevronRight size={16}/>
    </button>)}
  </section>
}

export function ReportDialog({ run, close, retry }: {
  run: Run; close: () => void; retry?: (jobs: Write[]) => void
}) {
  const unfinished = run.results.filter(r => r.status !== 'success')
  return <Modal open centered title={<h2>{unfinished.length ? <CircleAlert size={20}/> : <CheckCircle2 size={20}/>}
    注入结果</h2>} width={610} onCancel={close}
    footer={<>
      {!!unfinished.length && retry && <Button onClick={() => retry(unfinished)}>重试未成功项</Button>}
      <Button type="primary" onClick={close}>完成</Button>
    </>}>
    <div className="fields">
      <Totals results={run.results}/>
      <div className="result-list">
        {run.results.map(r => <div key={r.repo + ':' + r.name}>
          <span>{r.repo} · {r.groupName ?? '未分组'} / <code>{r.name}</code></span>
          <span className={r.status}>{r.status === 'success' ? '成功' : r.status === 'failed' ? '失败' : '未执行'}</span>
          {r.message && <small>{r.message}</small>}
        </div>)}
      </div>
    </div>
  </Modal>
}

function Sources({ jobs }: { jobs: Write[] }) {
  const groups = new Map<string | undefined, string[]>()
  for (const { groupName, name, kind } of jobs) {
    const names = groups.get(groupName) ?? []
    names.push(name + ' (' + kind + ')')
    groups.set(groupName, names)
  }
  return <>{[...groups].map(([group, names]) =>
    <small key={group ?? ''}><b>{group ?? '未分组'}</b> · {names.join('、')}</small>)}</>
}

export function ConfirmDialog({ jobs, repos, close, execute }: {
  jobs: Write[]; repos: Repository[]; close: () => void
  execute: (batch: AbortController, progress: (count: number) => void) => Promise<void>
}) {
  const [done, setDone] = useState(0)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState('')
  const controller = useRef<AbortController | null>(null)
  const targets = new Set(jobs.map(j => j.repo))
  const serverGroups = new Set(jobs.filter(job => ['SERVER_IP', 'SERVER_PORT', 'SERVER_SSH_KEY'].includes(job.name))
    .map(job => job.group))
  const hasPublic = repos.some(r => !r.private && targets.has(r.full_name))
  async function submit() {
    if (controller.current) return
    controller.current = new AbortController()
    setBusy(true)
    try { await execute(controller.current, setDone) }
    catch (err) { setError(errorText(err)); setBusy(false) }
  }

  return <Modal open centered width={565} title={<h2><Send size={18}/>确认批量注入</h2>}
    closable={!busy} onCancel={() => !busy && close()} footer={busy
      ? <Button danger disabled={stopping} onClick={() => {
          controller.current?.abort()
          setStopping(true)
        }}>{stopping ? '正在停止' : '当前项完成后停止'}</Button>
      : <><Button onClick={close}>取消</Button>
        <Button type="primary" disabled={!!error} onClick={submit}>确认注入</Button></>}>
    <div className="fields">
      <p>将向 <b>{targets.size}</b> 个仓库写入 <b>{jobs.length}</b> 项配置。</p>
      <div className="result-list">
        {[...targets].map(repo => <div key={repo}>
          <b>{repo}</b>
          <Sources jobs={jobs.filter(j => j.repo === repo)}/>
        </div>)}
      </div>
      {serverGroups.size > 1 && <Alert showIcon type="warning" title="服务器配置来自不同组，请核对地址、端口和私钥是否匹配。"/>}
      <Alert showIcon type="warning" title={(hasPublic ? '目标包含公开仓库。' : '') + '同名同类型的值会被覆盖，已写入的项无法自动回滚。请确认目标仓库及其工作流可信。'}/>
      {busy && <Progress percent={Math.round(done / jobs.length * 100)} format={() => done + '/' + jobs.length}/>}
      {error && <Alert showIcon type="error" title={error}/>}
    </div>
  </Modal>
}
