import { version as codexVersion } from '../../scripts/codex.json'
import { useState, type FormEvent } from 'react'
import { FolderOpen, SquareTerminal } from 'lucide-react'
import { agentEngine, clients, codexModes, codexNames, type Cli, type CodexMode, type CodexSource, type ConnectionMode, type Environment, type Project } from './ipc'
import { Select } from './select'
import { DirectoryAccess, projectPaths } from './project'
import { useApp } from './state'
import { closeTerminal, dispatch } from './transport'
import { LiveTerminal, useTerminalLaunch } from './terminal'
import type { TerminalSession } from './terminalProtocol'

type Options = {
  environmentId?: string
  initial?: Cli
  selected?: Project
  initialMode?: ConnectionMode
  initialSource?: CodexSource
  initialPermission?: CodexMode
}

// The executor checks the actual, single-use offer. Show its constraints
// before submitting so a mismatched start cannot spend it by accident.
function checkConsoleOffer(project: Project, bundledCodex: boolean, full: boolean) {
  if (project.terminalFullAccess == null)
    return '此目录未授权终端。请从本机桌面打开执行端，或在执行端控制台另行授权并重新选择项目。'
  if (!bundledCodex) return '本机仅授权内置 Codex。请切换工具和来源。'
  if (project.terminalFullAccess === full) return ''
  return project.terminalFullAccess
    ? '本机仅授权 Full Access。请核对风险后手动选择该模式，或重新申请普通终端。'
    : '本机仅授权自动审核或手动审批。请重新选择审批模式。'
}

export function Interactive(props: Options) {
  const [session, attach] = useState<TerminalSession | null>(null)
  const { webFeatures: features, environments } = useApp().snapshot
  if (session) return <LiveTerminal session={session} />
  if (props.environmentId !== undefined) {
    const env = environments?.find(item => item.id === props.environmentId)
    return env?.state === 'running' ? <GuestLaunch key={env.id} env={env} attach={attach} />
      : <p id="terminal-title" className="warning">专属环境已停止或不可用。请从助手设置检查并启动环境。</p>
  }
  // Revoke any previous consent when returning from the native picker,
  // including when no intermediate trust dialog was needed.
  const key = [props.selected?.id, features?.terminal, features?.nativeTerminal, features?.fullAccess].join('/')
  return <Launch key={key} {...props} attach={attach} />
}

function GuestLaunch({ env, attach }: { env: Environment; attach: (session: TerminalSession) => void }) {
  const { busy, byId, show, setError, snapshot, serviceOf, who } = useApp()
  const { mounted, pending } = useTerminalLaunch(false)
  const [starting, start] = useState(false)
  const [backend, choose] = useState<'shell' | 'codex'>('shell')
  const [permission, setPermission] = useState<CodexMode>('auto_review')
  const [grant, consent] = useState('')
  const [fullGrant, consentFull] = useState('')
  const assistant = byId.get(env.assistantId)
  const service = assistant && serviceOf(assistant)
  const codex = backend === 'codex'
  const [mode, setMode] = useState<ConnectionMode>('login')
  const api = codex && mode === 'api'
  const full = codex && permission === 'full_access'
  const source = env.codexSource ?? snapshot.codexSource
  const disabled = starting || busy
  const available = !disabled && !!assistant && assistant.deletedAt === null && (!api || (service?.configured && service.protocol === 'openai')) &&
    (!codex || (env.template === 'debian13' && source === snapshot.codexSource))
  const scope = [backend, mode, source, permission, env.id, service?.id].join('/')
  const ready = available && grant === scope && (!full || fullGrant === scope)
  function revise() {
    consent('')
    consentFull('')
    setError('')
  }
  async function launch(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!ready || pending.current) return
    revise()
    pending.current = true
    start(true)
    try {
      const reply = await dispatch({
        op: 'terminal_open', environmentId: env.id, assistantId: env.assistantId, projectId: env.id,
        backend, mode: api ? 'api' : 'login', source: codex ? source : 'local', cols: 80, rows: 24,
        authorized: true, ...(api && { serviceId: service?.id }),
        ...(codex && { codexMode: permission }), ...(full && { fullAccessConfirmed: true }),
      })
      if (!reply.ok) {
        if (mounted.current) setError(reply.error)
      } else if ('sessionId' in reply && reply.sessionId) {
        if (mounted.current) attach({
          sessionId: reply.sessionId, environmentId: env.id, backend, mode, paths: ['/workspace'],
        })
        else void closeTerminal(reply.sessionId)
      } else throw Error()
    } catch {
      if (mounted.current) setError('未收到启动回执，请先检查专属环境，避免重复打开。')
    } finally {
      pending.current = false
      start(false)
    }
  }
  return (
    <form className="terminal" onSubmit={launch}>
      <header>
        <h2 id="terminal-title"><SquareTerminal size={21} />交互式 CLI · 专属环境</h2>
        <p>{who(env.assistantId)} · Linux /workspace</p>
        <p>{env.id}</p>
      </header>
      <div className="terminal-fields">
        <fieldset disabled={disabled}>
          <legend>环境内工具</legend>
          <div className="choices">
            <label><input type="radio" name="tool" checked={!codex} onChange={() => { revise(); choose('shell') }} />Shell</label>
            {env.template === 'debian13' && <label>
              <input type="radio" name="tool" checked={codex} onChange={() => { revise(); choose('codex') }} />
              {agentEngine(source)}
            </label>}
          </div>
        </fieldset>
        {codex && <>
          <fieldset disabled={disabled}>
            <legend>连接方式</legend>
            <div className="choices">
              <label><input type="radio" name="mode" checked={!api} onChange={() => { revise(); setMode('login') }} />环境内离线</label>
              <label><input type="radio" name="mode" checked={api} onChange={() => { revise(); setMode('api') }} />助手模型服务</label>
            </div>
            {api && <p className="mode-info">{service?.configured && service.protocol === 'openai'
              ? <>授权经本机转发给 <bdi>{service.model} · {service.url}</bdi>。可能发送项目内容并产生费用。</>
              : '环境终端仅支持 OpenAI Responses。请先为此助手配置兼容的模型服务。'}</p>}
          </fieldset>
          <label>审批模式
            <Select label="终端审批模式" value={permission} disabled={disabled}
              options={Object.entries(codexModes).map(([value, label]) => ({ value, label }))}
              onChange={value => { revise(); setPermission(value as CodexMode) }} />
          </label>
          {source !== snapshot.codexSource && <p className="warning">请重启专属环境以使用新的 Codex 来源。</p>}
        </>}
        <p className="warning">终端内的操作可以修改此环境中的文件。不会沿用宿主登录、密钥和项目目录，也不会开放外部网络。
          {env.accelerator === 'tcg' && 'TCG 仅限可信测试，不能保证不受信任代码的安全隔离。'}</p>
        {full && <label className="check warning">
          <input type="checkbox" checked={fullGrant === scope} disabled={!available}
            onChange={e => { consent(''); consentFull(e.target.checked ? scope : '') }} />
          我确认使用 Full Access，取消虚拟机内 Codex 沙箱和操作审批，不授予宿主机权限。
        </label>}
        <label className="check">
          <input type="checkbox" checked={grant === scope} disabled={!available || (full && fullGrant !== scope)}
            onChange={e => consent(e.target.checked ? scope : '')} />
          我有权使用此工作区，授权本次在专属环境中打开 {codex ? 'Codex' : 'Shell'}。
        </label>
      </div>
      <footer>
        <button type="button" className="outline" disabled={disabled} onClick={() => show(null)}>取消</button>
        <button type="submit" className="primary" disabled={!ready}>
          <SquareTerminal size={16} />{starting ? '正在启动…' : '打开网页终端'}
        </button>
      </footer>
    </form>
  )
}

function Launch({ initial, selected, initialMode, initialSource, initialPermission, attach }:
  Options & { attach: (session: TerminalSession) => void }) {
  const { busy, show, write, setError, snapshot, pickProject } = useApp()
  const native = snapshot.webFeatures?.nativeTerminal === true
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
  const { mounted, pending, projectSummary } = useTerminalLaunch(!!selected)
  const disabled = busy || starting
  const client = clients[backend]
  const inline = web && !system
  const codex = inline && backend === 'codex'
  const full = codex && permission === 'full_access'
  const allowFull = snapshot.webFeatures?.fullAccess || (source === 'bundled' && selected?.terminalFullAccess)
  // A new offer or source can invalidate the selected preset. Do not
  // substitute another mode or show the raw wire value on a closed trigger.
  const unavailableFull = full && !allowFull
  const headless = snapshot.webFeatures?.projectPicker === false
  const requiredGrant = inline && headless && selected && !spent
    ? checkConsoleOffer(selected, codex && source === 'bundled', full) : ''
  const canStart = !inline || (!!selected && !spent && !requiredGrant &&
    (codex || selected.paths.length === 1) && !selected.pendingTrust.length)
  const canConfirm = canStart && (!full || (fullConfirmed && allowFull))
  const available = inline || native

  function chooseProject(previousProjectId?: string) {
    revise()
    void pickProject((project) => show({
      name: 'interactive', backend, mode, project, source, codexMode: permission,
    }), previousProjectId)
  }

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
        if (mounted.current) attach({ sessionId: reply.sessionId, backend, mode, paths: selected.paths })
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
            Windows x64 使用系统控制台。支持原版 Codex {codexVersion}、Claude Code 2.1.351 和 OpenCode
            2.6.1 的本机 .exe，不运行 WSL 或脚本。Linux 外部终端支持 xterm 或 xfce4-terminal。启动失败时不会切换账号或提交单次文本任务。
          </p>
          {!web && <p>当前执行端在 Linux 上仅支持 Debian 13 的 xterm 398-1。</p>}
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
                    onChange={() => { revise(); choose(key) }} />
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
                : <>使用独立临时配置，正常退出后清理，不注销日常账号。请在终端填写 {client.protocol} 的完整 HTTPS 地址、模型和密钥。{inline && '即使密钥不回显，输入也会经过当前网页和执行端。'}</>}
            </p>
          </fieldset>
          {!inline && backend === 'codex' && (
            <p className="mode-info" aria-live="polite">
              系统终端使用{agentEngine(snapshot.codexSource)}。可在「全局设置」中更改助手 Codex 来源。
            </p>
          )}
          {codex && <div className="terminal-policy">
            <div>Codex 来源
              <Select label="终端 Codex 来源" disabled={disabled} value={source}
                options={Object.entries(codexNames).map(([value, label]) => ({ value, label }))}
                onChange={(value) => { revise(); setSource(value as CodexSource) }} />
            </div>
            <div>审批模式
              <Select label="终端审批模式" disabled={disabled} value={unavailableFull ? '' : permission}
                options={[
                  ...(unavailableFull ? [{ value: '', label: '请重选审批模式', disabled: true }] : []),
                  ...Object.entries(codexModes)
                    .filter(([value]) => value !== 'full_access' || allowFull)
                    .map(([value, label]) => ({ value, label })),
                ]}
                onChange={(value) => { revise(); setPermission(value as CodexMode) }} />
            </div>
          </div>}
          {inline && <section className="terminal-project" tabIndex={-1} ref={projectSummary} aria-label="本次项目目录">
            <div className="row">
              <button type="button" className="outline" disabled={disabled} onClick={() => chooseProject()}>
                <FolderOpen size={16} />{selected ? '重新选择项目' : '选择项目目录'}
              </button>
              {codex && !headless && selected && !spent && (
                <button type="button" className="text" disabled={disabled || selected.paths.length >= 16}
                  title="最多 16 个目录，不能重复或相互包含" onClick={() => chooseProject(selected.id)}>
                  添加目录
                </button>
              )}
            </div>
            {selected && !spent && (selected.directoryAccess?.length
              ? <DirectoryAccess project={selected} />
              : <bdi dir="ltr">{projectPaths(selected)}</bdi>)}
            {requiredGrant && <p role="status">{requiredGrant}</p>}
            {headless && (!selected || spent || requiredGrant) && (
              <details>
                <summary>没有本机目录选择器，如何授权？</summary>
                <p>如果已在启动时授权，请直接选择项目。否则，请在本机执行端控制台输入
                  <code>terminal-project 目录绝对路径</code>，回到网页再选择项目。</p>
                <p>这会允许领取目录的网页启动一次内置 Codex 终端，并可能使用已有登录。仅在可信会话中授权，适用于自动审核或手动审批。</p>
              </details>
            )}
            {spent && !starting && <p>此次选择已使用，请重新选择项目。</p>}
            {selected && !spent && selected.paths.length > 1 && (codex
              ? <p>第一个目录为工作目录，其余目录作为附加目录授权。</p>
              : <p role="alert">此工具只能打开一个项目，请重新选择。</p>)}
          </section>}
          <section className="warning">
            项目配置、插件和工具权限可能生效。工作目录不限制文件访问范围。工具可能多次发送项目内容并产生费用，请在终端逐次核对操作。
          </section>
          {full && allowFull && <label className="check warning">
            <input type="checkbox" required disabled={disabled || !canStart} checked={fullConfirmed}
              onChange={(e) => { approve(false); confirmFull(e.target.checked) }} />
            我确认使用 Full Access，允许本次 Codex 访问项目外文件和网络，取消文件及网络沙箱限制和操作审批。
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
