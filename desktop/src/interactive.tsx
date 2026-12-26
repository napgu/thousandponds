import { useEffect, useRef, useState, type FormEvent } from 'react'
import { FolderOpen, SquareTerminal } from 'lucide-react'
import { clients, codexModes, codexNames, type Cli, type CodexMode, type CodexSource, type ConnectionMode, type Project } from './ipc'
import { Select } from './select'
import { DirectoryAccess, projectPaths } from './project'
import { useApp } from './state'
import { browser, closeTerminal, dispatch } from './transport'
import { LiveTerminal } from './terminal'
import type { TerminalSession } from './terminalProtocol'

type Options = {
  initial?: Cli
  selected?: Project
  initialMode?: ConnectionMode
  initialSource?: CodexSource
  initialPermission?: CodexMode
}

export function Interactive(props: Options) {
  const [session, attach] = useState<TerminalSession | null>(null)
  const { webFeatures: features } = useApp().snapshot
  if (session) return <LiveTerminal session={session} />
  // Revoke any previous consent when returning from the native picker,
  // including when no intermediate trust dialog was needed.
  const key = [props.selected?.id, features?.terminal, features?.nativeTerminal, features?.fullAccess].join('/')
  return <Launch key={key} {...props} attach={attach} />
}

function Launch({ initial, selected, initialMode, initialSource, initialPermission, attach }:
  Options & { attach: (session: TerminalSession) => void }) {
  const { busy, show, write, setError, snapshot, pickProject } = useApp()
  const native = !browser || snapshot.webFeatures?.nativeTerminal === true
  const web = snapshot.webFeatures?.terminal === true
  const [backend, choose] = useState<Cli>(initial ?? 'codex')
  const [mode, select] = useState<ConnectionMode>(initialMode ?? 'login')
  const [source, setSource] = useState<CodexSource>(initialSource ?? 'bundled')
  const [permission, setPermission] = useState<CodexMode>(initialPermission ?? 'auto_review')
  const [fullConfirmed, confirmFull] = useState(false)
  const [spent, consume] = useState(false)
  const [system, setSystem] = useState(false)
  const [approved, approve] = useState(false)
  const [starting, setStarting] = useState(false)
  const pending = useRef(false)
  const disabled = busy || starting
  const client = clients[backend]
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const inline = web && !system
  const codex = inline && backend === 'codex'
  const full = codex && permission === 'full_access'
  const canStart = !inline || (!!selected && !spent && selected.paths.length === 1 && !selected.pendingTrust.length)
  const canConfirm = canStart && (!full || (fullConfirmed && snapshot.webFeatures?.fullAccess))
  const available = inline || native

  function revise() {
    approve(false)
    confirmFull(false)
    setError('')
  }

  async function launch(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!approved || !canConfirm || disabled || pending.current || !available) return
    revise()
    if (!inline) {
      void write(
        { op: 'open_interactive', backend, mode, authorized: true },
        '已提交终端启动请求，请在终端继续确认。',
      )
      return
    }
    if (!selected) return
    pending.current = true
    setStarting(true)
    consume(true)
    try {
      const reply = await dispatch({
        op: 'terminal_open', backend, mode, projectId: selected.id, authorized: true, cols: 80, rows: 24,
        source: codex ? source : 'local',
        ...(codex && { codexMode: permission }),
        ...(full && { fullAccessConfirmed: true }),
      })
      if (!reply.ok) {
        if (mounted.current) setError(reply.error)
      } else if ('sessionId' in reply && reply.sessionId) {
        if (mounted.current) attach({ sessionId: reply.sessionId, backend, mode, path: selected.path })
        else void closeTerminal(reply.sessionId)
      } else throw Error()
    } catch {
      if (mounted.current) setError('未收到启动回执。请在本机核对是否已有终端，避免重复打开。')
    } finally {
      pending.current = false
      setStarting(false)
    }
  }

  return (
    <form className="terminal" onSubmit={launch}>
      <header>
        <h2 id="terminal-title">
          <SquareTerminal size={21} />
          交互式 CLI
        </h2>
        <p>千潭阁不传入助手内容，不会创建任务或记忆。请在原版工具中登录和审批。</p>
        {native && <details>
          <summary>终端要求</summary>
          <p>
            Windows x64 使用系统控制台，Debian 使用 xterm 398-1。
            系统终端需安装受支持的原版程序。启动失败时不会切换账号或提交单次文本任务。
          </p>
        </details>}
      </header>
      {!native && !web ? (
        <section className="warning" role="status">
          当前执行端不支持交互式 CLI。请在本机启动带终端支持的千潭阁安装版，再从启动器打开网页。已有任务会继续运行。
        </section>
      ) : <>
        <div className="terminal-fields">
          <fieldset disabled={disabled}>
            <legend>原版工具</legend>
            <div className="choices">
              {(Object.keys(clients) as Cli[]).map((key) => (
                <label key={key}>
                  <input type="radio" name="backend" value={key} checked={backend === key}
                    onChange={() => { revise(); choose(key); setSystem(false) }} />
                  {clients[key].name}
                </label>
              ))}
            </div>
          </fieldset>
          {native && web && (
            <fieldset disabled={disabled}>
              <legend>终端位置</legend>
              <div className="choices">
                {[false, true].map((value) => (
                  <label key={String(value)}>
                    <input type="radio" name="location" checked={system === value}
                      onChange={() => { revise(); setSystem(value) }} />
                    {value ? '系统终端' : '当前网页'}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <fieldset disabled={disabled}>
            <legend>连接方式</legend>
            <div className="choices">
              <label>
                <input type="radio" name="mode" value="login" checked={mode === 'login'}
                  onChange={() => { revise(); select('login') }} />
                保留登录
              </label>
              <label>
                <input type="radio" name="mode" value="api" checked={mode === 'api'}
                  onChange={() => { revise(); select('api') }} />
                独立 API
              </label>
            </div>
            <p className="mode-info" aria-live="polite">
              {mode === 'login'
                ? '沿用本机账号和配置。请在终端核对服务商和计费方式，不保证使用订阅额度。'
                : <>使用独立临时配置，正常退出后清理，不注销日常账号。请在终端填写 {client.protocol} 的完整 HTTPS 地址、模型和密钥。</>}
            </p>
          </fieldset>
          {codex && <div className="terminal-policy">
            <div>Codex 来源
              <Select label="终端 Codex 来源" disabled={disabled} value={source}
                options={Object.entries(codexNames).map(([value, label]) => ({ value, label }))}
                onChange={(value) => { revise(); setSource(value as CodexSource) }} />
            </div>
            <div>审批模式
              <Select label="终端审批模式" disabled={disabled} value={permission}
                options={Object.entries(codexModes)
                  .filter(([value]) => value !== 'full_access' || snapshot.webFeatures?.fullAccess)
                  .map(([value, label]) => ({ value, label }))}
                onChange={(value) => { revise(); setPermission(value as CodexMode) }} />
            </div>
          </div>}
          {inline && <section className="terminal-project">
            <button type="button" className="outline" disabled={disabled} onClick={() => {
              revise()
              void pickProject((project) => show({ name: 'interactive', backend, mode, project, source, codexMode: permission }))
            }}>
              <FolderOpen size={16} />{selected ? '重新选择项目' : '选择项目目录'}
            </button>
            {selected && !spent && (selected.directoryAccess?.length
              ? <DirectoryAccess project={selected} />
              : <bdi dir="ltr">{projectPaths(selected)}</bdi>)}
            {spent && !starting && <p>此次选择已使用，请重新选择项目。</p>}
            {selected && selected.paths.length !== 1 && <p role="alert">一次只能打开一个项目，请重新选择。</p>}
          </section>}
          <section className="warning">
            项目配置、插件和工具权限可能生效。工作目录不限制文件访问范围。工具可能多次发送项目内容并产生费用，请在终端逐次核对操作。
          </section>
          {full && <label className="check warning">
            <input type="checkbox" required disabled={disabled || !canStart} checked={fullConfirmed}
              onChange={(e) => { approve(false); confirmFull(e.target.checked) }} />
            我确认使用 Full Access，允许本次 Codex 访问项目外文件和网络，取消文件及网络沙箱限制。
          </label>}
          <label className="check">
            <input type="checkbox" required disabled={disabled || !canConfirm}
              checked={approved} onChange={(e) => approve(e.target.checked)} />
            我有权使用所选项目，同意本次打开 {client.name}。
          </label>
        </div>
        <footer>
          {!inline && <small>首次选择需确认目录信任。启动后请在终端再次确认。</small>}
          <button type="button" className="outline" disabled={disabled} onClick={() => show(null)}>
            取消
          </button>
          <button type="submit" className="primary" disabled={disabled || !approved || !available || !canConfirm}>
            {inline ? <><SquareTerminal size={16} />{starting ? '正在启动…' : '打开网页终端'}</> : <><FolderOpen size={16} />选择项目目录</>}
          </button>
        </footer>
      </>}
    </form>
  )
}
