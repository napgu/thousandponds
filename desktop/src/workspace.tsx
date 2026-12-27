import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  ArrowUp,
  BookOpen,
  ChevronRight,
  CirclePlus,
  FolderOpen,
  GitBranch,
  MessagesSquare,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Server,
  Settings2,
  SlidersHorizontal,
  SquareTerminal,
  Waves,
  X,
} from 'lucide-react'
import {
  type Assistant, type CodexMode, type ID, type Project, type Task,
  agentEngine, clients, codexModes, codexNames, environmentOf, executionPlace, shortId, unfinished, vmStates,
} from './ipc'
import { Select } from './select'
import { useApp } from './state'
import { Avatar, Jump, PageTitle } from './shared'
import { Conversation } from './conversation'
import { projectPaths } from './project'

export function Workspace({ assistant: a, selected }: { assistant: Assistant; selected?: ID | null }) {
  const { snapshot, active, go, show, who, serviceOf, busy, write, preferences, pickProject } = useApp()
  const service = serviceOf(a)
  const env = environmentOf(snapshot, a.id)
  const blocked = !env ? '' : env.template === 'debian13-shell' ? '此环境仅支持 Shell，不能运行助手任务。'
    : env.state === 'stopping' ? '正在停止专属环境，请等待关机完成。'
    : env.state === 'starting' ? '正在启动专属环境，请稍候。'
    : env.state !== 'running' ? '专属环境未运行，请先启动环境。'
    : env.codexSource && env.codexSource !== snapshot.codexSource ? 'Codex 来源已变更，请重启专属环境。' : ''
  const sessions = snapshot.sessions.filter((s) => s.assistantId === a.id).reverse()
  const matches = (s: (typeof sessions)[number]) =>
    s.serviceId === a.serviceId && (s.environmentId ?? null) === (env?.id ?? null)
  const [session, setSession] = useState<ID | null>(() =>
    selected === undefined ? (sessions.find(matches)?.id ?? null) : selected,
  )
  // Session changes stay in the current history entry. Reloading must not switch
  // a reply to the newest conversation, or carry a draft or authorization.
  useLayoutEffect(() => {
    try {
      history.replaceState({ name: 'assistant', id: a.id, session }, '')
    } catch {
      // Selecting a session still works if the browser disallows history writes.
    }
  }, [a.id, session])
  const [submitted, track] = useState<ID | null>(null)
  // Keep the workspace mounted while resizing or toggling the inspector.
  const [details, setDetails] = useState(() => matchMedia('(min-width: 1081px)').matches)
  useEffect(() => {
    const wide = matchMedia('(min-width: 1081px)')
    const resize = () => setDetails(wide.matches)
    wide.addEventListener('change', resize)
    return () => wide.removeEventListener('change', resize)
  }, [])
  const [prompt, edit] = useState('')
  const [draftService, setDraftService] = useState(a.serviceId)
  const [recursiveService, setRecursiveService] = useState<ID | null>(null)
  const [autonomousService, setAutonomousService] = useState<ID | null>(null)
  const [assistantInteraction, setInteraction] = useState(true)
  const [codexMode, setMode] = useState<CodexMode>('auto_review')
  const [optionsOpen, expandOptions] = useState(false)
  const autonomous = assistantInteraction && !!service && service.id === autonomousService
  const [project, setProject] = useState<Project | null>(null)
  const [backend, choose] = useState<Task['backend']>('responses')
  const [model, setModel] = useState('')
  const [hasKey, setHasKey] = useState(false)
  const secret = useRef<HTMLInputElement>(null)
  const draft = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const cliText = !env && snapshot.cliTextSupported
  const fullAccess = !!env || snapshot.webFeatures?.fullAccess === true
  const cli = backend !== 'responses'
  const provider = backend === 'claude' ? 'Anthropic' : 'OpenAI'
  const tasks = session ? snapshot.tasks.filter((t) => t.assistantId === a.id && t.sessionId === session) : []
  const first = tasks[0]
  const recursive = session
    ? (first?.phase ?? 'standard') !== 'standard'
    : !!service?.allowDelegation && service.id === recursiveService
  const previous = sessions.find((s) => s.id === session)
  const old = !!session && (!previous || !matches(previous))
  const waiting = tasks.some(unfinished)
  const stale = !cli && !!prompt && draftService !== a.serviceId
  const canSend = !busy && !blocked && !submitted && snapshot.workerRunning && !!prompt.trim() &&
    (cli ? cliText && hasKey && !!model.trim() : !old && !stale && service?.configured &&
      (codexMode !== 'full_access' || (fullAccess && !!project)))
  const children = active.filter((c) => c.parentId === a.id)
  const memories = snapshot.memories.filter((m) =>
    m.assistantId === a.id && (m.environmentId ?? null) === (env?.id ?? null))
  const openService = () => show({ name: 'service', id: a.id })
  const manage = () => show({ name: 'environment', id: a.id })

  function selectProject(next: Project | null) {
    // Never carry Full Access to a different selection or the next task.
    if (codexMode === 'full_access') setMode('auto_review')
    setProject(next)
  }

  function switchBackend(next: Task['backend']) {
    expandOptions(false)
    setHasKey(false)
    setModel('')
    setRecursiveService(null)
    setAutonomousService(null)
    setProject(null)
    setMode('auto_review')
    setInteraction(true)
    choose(next)
  }
  function openSession(id: ID | null) {
    edit('')
    switchBackend('responses')
    setSession(id)
    track(null)
    draft.current?.focus()
  }

  function updateDraft(text: string) {
    setDraftService(a.serviceId)
    edit(text)
  }

  function send() {
    if (!canSend) return
    const base = { assistantId: a.id, prompt: prompt.trim(), authorized: true } as const
    if (backend === 'responses') {
      if (!service || (codexMode === 'full_access' && (!project || !fullAccess))) return
      const command = {
        op: 'submit', ...base, sessionId: session, serviceId: service.id,
        ...(env && { environmentId: env.id }),
        codexMode, assistantInteraction,
        ...(recursive && { recursive }), ...(autonomous && { autonomous }),
      } as const
      const then = (id: ID | null) => {
        selectProject(null)
        setAutonomousService(null)
        if (!id) return
        edit('')
        track(id)
        draft.current?.focus()
      }
      if (project) show({ name: 'project', project, command, then })
      else void write(command, waiting ? '已加入会话队列' : '任务已提交', then)
    } else {
      // Keep one-use secrets out of React state. Consume even if the IPC response is lost.
      const input = secret.current
      if (!input?.value.trim()) return
      const apiKey = input.value
      input.value = ''
      setHasKey(false)
      void write(
        { op: 'submit_cli', ...base, backend, model: model.trim(), apiKey },
        '单次文本任务已提交',
        (id) => { if (id) go({ name: 'tasks', id }) },
      )
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== 'Enter' || e.altKey) return
    // IME key events can straddle compositionstart/end. Leave them to the browser.
    if (composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    const modified = e.ctrlKey || e.metaKey
    if (!e.shiftKey && modified === preferences.ctrlToSend) {
      e.preventDefault()
      if (!e.repeat) send()
    } else if (modified && !busy) {
      // Some browsers suppress the native newline on Ctrl + Enter.
      e.preventDefault()
      const field = e.currentTarget
      field.setRangeText('\n', field.selectionStart, field.selectionEnd, 'end')
      updateDraft(field.value)
    }
  }

  useEffect(() => {
    if (!submitted) return
    const found = snapshot.tasks.find((t) => t.id === submitted)
    if (found) {
      setSession(found.sessionId)
      track(null)
    }
  }, [submitted, snapshot.tasks])

  if (a.deletedAt !== null) {
    return (
      <div className="page workspace">
        <PageTitle title={a.name} subtitle="助手已删除，历史会话仅供查看。">
          <Jump onClick={() => go({ name: 'tasks', owner: a.id })}>任务记录</Jump>
        </PageTitle>
        <div className="panel chat grow">
          <Conversation key={session} assistant={a} tasks={tasks} />
        </div>
      </div>
    )
  }

  return (
    <div className="page workspace">
      <header className="page-header">
        <Avatar a={a} />
        <div className="grow">
          <h1 className="cut" title={a.name}>{a.name}</h1>
          <p className="cut">
            {a.parentId ? '支流 · 上级 ' + who(a.parentId) : '源泉'} · {shortId(a.id)}
          </p>
        </div>
        {env && <button className="text vm-button" aria-label="管理专属环境" title={executionPlace(env.id)} onClick={manage}>
          <Server size={16} /><span>{env.accelerator.toUpperCase()} · {vmStates[env.state]}</span>
        </button>}
        <button className="text" aria-label="助手设置" title="助手设置" onClick={() => show({ name: 'profile', id: a.id })}>
          <Settings2 size={16} />
          <span>助手设置</span>
        </button>
        <button className="outline" aria-label="新建支流" title="新建支流" onClick={() => show({ name: 'create', parent: a.id })}>
          <GitBranch size={16} />
          <span>新建支流</span>
        </button>
        <button
          className="icon details-toggle" aria-controls="assistant-details" aria-expanded={details}
          aria-label={details ? '收起助手资料' : '展开助手资料'}
          title={details ? '收起助手资料' : '展开助手资料'}
          onClick={() => setDetails(!details)}
        >
          {details ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
        </button>
      </header>
      <div className={details ? 'desk with-details' : 'desk'}>
        <div className="chat">
          <div className="chat-controls row">
            <MessagesSquare size={17} />
            <Select
              className="plain grow" label="选择会话" searchLabel="筛选会话" disabled={busy}
              value={session || ''} onChange={(id) => openSession(id || null)}
              options={[
                { value: '', label: '新会话' },
                ...sessions.map((s) => {
                  const first = snapshot.tasks.find((t) => t.sessionId === s.id)
                  const source = first?.initiatorId ? '来自助手 · ' + who(first.initiatorId) + ' · ' : ''
                  const prefix = matches(s) ? '' : '历史 · '
                  const place = env || s.environmentId ? executionPlace(s.environmentId) + ' · ' : ''
                  return { value: s.id, label: prefix + place + source + (first?.prompt.slice(0, 64) ?? '') + ' · ' + shortId(s.id) }
                }),
              ]}
            />
            <button className="text" disabled={busy} onClick={() => openSession(null)}>
              <Plus size={15} />
              新会话
            </button>
          </div>
          {tasks.length ? (
            <Conversation key={session} assistant={a} tasks={tasks} />
          ) : (
            <div className="history" aria-label="对话记录">
              <div className="welcome">
                <div className="ripples">
                  <Waves size={27} />
                </div>
                <h2>{cli ? '单次文本任务' : '交给' + a.name + '一项任务'}</h2>
                <p>
                  {cli
                    ? '只处理本次文本。要操作项目，请打开交互式 CLI。'
                    : service
                      ? env && !project ? '点「选择项目」可授权此环境的 /workspace。未授权时只聊天，不使用本机目录。'
                      : project
                        ? '发送前请核对全部目录、写入权限和模型服务。'
                        : '点「选择项目」可选择一个或多个目录，无需 Git 仓库。首次使用时请确认信任，发送前再授权本次任务。'
                      : cliText
                        ? '配置模型服务，或在下方选择单次文本任务。'
                        : '配置模型服务后可发送任务，也可为本次任务选择项目。'}
                </p>
                {!cli && !service && (
                  <button className="outline" onClick={openService}>
                    配置模型服务
                  </button>
                )}
              </div>
            </div>
          )}
          <div className="compose">
            {!cli && !old && service?.configured && (
              <button
                className="compose-options text" aria-expanded={optionsOpen} title="审批与交互选项"
                aria-controls="task-options" onClick={() => expandOptions(!optionsOpen)}
              >
                <SlidersHorizontal size={15} />
                {codexModes[codexMode]} · {autonomous ? '完全自主' : assistantInteraction ? '允许交互' : '由我答复'}
                {recursive && ' · 递归委派'}
                {codexMode === 'full_access' && <strong className="caution">取消沙箱</strong>}
                <ChevronRight className="push" size={15} />
              </button>
            )}
            <div id="task-options">
              {!cli && !session && service && (
                <div className="session-mode">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={recursive}
                      disabled={busy || !service.allowDelegation}
                      aria-describedby="recursive-note"
                      onChange={(e) => setRecursiveService(e.target.checked ? service.id : null)}
                    />
                    递归委派
                  </label>
                  <small id="recursive-note">
                    {service.allowDelegation
                      ? '逐层拆分任务并创建支流。只有末级助手调用 CLI 执行，上级汇总结果。'
                      : '需先在模型服务中授权管理下级。'}
                  </small>
                </div>
              )}
              {!cli && session && (recursive || (!old && first?.initiatorId)) && (
                <div className="session-mode">
                  {recursive && <span><GitBranch size={14} />递归委派</span>}
                  {!old && first?.initiatorId && (
                    <small>追问按顺序处理，不打断当前任务，回复不会自动发给上级。</small>
                  )}
                </div>
              )}
              {!cli && !old && service?.configured && (
                <div className="autonomous-mode">
                  <Select
                    label="Codex 审批模式"
                    title={!fullAccess ? '网页仅提供自动审核和手动审批，均使用工作区写入沙箱。'
                      : '自动审核和手动审批使用工作区写入沙箱。Full Access 需先选择项目并单独确认。'}
                    disabled={busy} value={codexMode}
                    onChange={(value) => setMode(value as CodexMode)}
                    options={Object.entries(codexModes)
                      .filter(([value]) => fullAccess || value !== 'full_access')
                      .map(([value, label]) => ({ value, label, disabled: value === 'full_access' && !project }))}
                  />
                  <label className="check">
                    <input
                      type="checkbox" checked={assistantInteraction} disabled={busy}
                      aria-describedby="interaction-note"
                      onChange={(e) => {
                        setInteraction(e.target.checked)
                        setAutonomousService(null)
                      }}
                    />
                    允许助手进行交互
                  </label>
                  <small id="interaction-note">
                    {codexMode === 'full_access'
                      ? env ? '仅取消虚拟机内 Codex 沙箱，不授予宿主权限。'
                      : fullAccess ? '将取消 Codex 文件和网络沙箱。' : '当前执行端不可用，请重新选择审批模式。'
                      : assistantInteraction ? '助手可答技术问题。Codex 原生询问和授权由你处理。' : '问题直接交给你，不改变审批模式。'}
                  </small>
                </div>
              )}
              {!cli && !old && service?.configured && assistantInteraction && (
                <div className="autonomous-mode">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={autonomous}
                      disabled={busy}
                      aria-describedby="autonomous-note"
                      onChange={(e) => setAutonomousService(e.target.checked ? service.id : null)}
                    />
                    完全自主模式
                  </label>
                  <small id="autonomous-note">
                    仅本次任务可让下级额外核对一次现有资料，仍有疑问时交给你。
                  </small>
                </div>
              )}
            </div>
            {cli && (
              <div key={backend} className="provider-fields cli-key">
                <label>
                  {provider} 模型
                  <input
                    value={model}
                    disabled={busy}
                    placeholder="模型 ID"
                    spellCheck={false}
                    onChange={(e) => setModel(e.currentTarget.value)}
                  />
                </label>
                <label>
                  {provider} 单次 API Key
                  <input
                    ref={secret}
                    type="password"
                    disabled={busy}
                    placeholder="仅供本次使用"
                    autoComplete="new-password"
                    spellCheck={false}
                    autoCapitalize="none"
                    onInput={(e) => setHasKey(!!e.currentTarget.value.trim())}
                  />
                </label>
              </div>
            )}
            {!cli && !old && project && (
              <div className="project-path">
                <FolderOpen size={15} />
                {project.paths.length > 1 && <strong>{project.paths.length} 个目录</strong>}
                <bdi className="grow" dir="ltr" tabIndex={0}>{projectPaths(project)}</bdi>
                {!env && snapshot.webFeatures?.projectPicker !== false && <button
                  className="text project-pick" disabled={busy || project.paths.length >= 16}
                  title="向本次项目添加其他目录，最多 16 个，不能重复或相互包含"
                  onClick={() => void pickProject(selectProject, project.id)}
                >
                  <Plus size={15} />添加目录
                </button>}
                <button
                  className="icon" aria-label="移除项目" title="清空全部目录，改为无项目聊天"
                  disabled={busy} onClick={() => selectProject(null)}
                >
                  <X size={15} />
                </button>
              </div>
            )}
            {!cli && old ? (
              <div className="row">
                <p className="grow">{(previous?.environmentId ?? null) !== (env?.id ?? null) ? '执行环境已变更，旧会话仅供查看。' : '服务已变更，旧会话仅供查看。'}</p>
                <button className="text" disabled={busy} onClick={() => openSession(null)}>
                  另开会话
                </button>
              </div>
            ) : (
              <textarea
                rows={3}
                aria-label="任务文本"
                placeholder={cli ? '填写本次要发送给 CLI 的文本…' : waiting ? '继续发送，消息将在当前任务结束后处理…' : '输入任务，或继续提问…'}
                value={prompt}
                readOnly={busy}
                onChange={(e) => updateDraft(e.currentTarget.value)}
                onCompositionStart={() => { composing.current = true }}
                onCompositionEnd={() => { composing.current = false }}
                onBlur={() => { composing.current = false }}
                onKeyDown={onKeyDown}
                ref={draft}
              />
            )}
            <div className="row compose-actions">
              <Select
                label="执行方式" title="下次发送的执行方式。历史任务以各自的进程记录为准。"
                value={backend} disabled={busy} onChange={(value) => switchBackend(value as Task['backend'])}
                options={[
                  { value: 'responses', label: agentEngine(snapshot.codexSource) },
                  ...(cliText ? Object.entries(clients).map(([value, client]) => ({
                    value, group: '单次文本工具',
                    label: (value === 'codex' ? codexNames[snapshot.codexSource] : client.name) + ' · 单次文本',
                  })) : []),
                ]}
              />
              {backend !== 'responses' ? (
                <button
                  className="text open-terminal"
                  aria-haspopup="dialog"
                  onClick={() => show({ name: 'interactive', backend })}
                >
                  <SquareTerminal size={15} />
                  在终端打开
                </button>
              ) : (
                <button className="text shrink" aria-label="模型服务" title={service?.model ?? '配置模型服务'} onClick={openService}>
                  <SlidersHorizontal size={15} />
                  <span className="cut">{service?.model ?? '配置服务'}</span>
                </button>
              )}
              {!cli && !old && service?.configured && !(env && project) && (
                <button
                  className="text project-pick" disabled={busy || !!blocked}
                  title={env ? '选择此环境内的 /workspace' : project ? '重新选择全部目录' : '选择一个或多个文件夹，首次使用需确认信任。未选择时只聊天。'}
                  onClick={() => env
                    ? selectProject({ id: env.id, environmentId: env.id, path: '/workspace', paths: ['/workspace'], pendingTrust: [] })
                    : void pickProject(selectProject)}
                >
                  <FolderOpen size={15} />
                  {project ? '更换项目' : '选择项目'}
                </button>
              )}
              <button className="primary push" disabled={!canSend} aria-haspopup={project ? 'dialog' : undefined} onClick={send}>
                发送
                <ArrowUp size={16} />
              </button>
            </div>
          </div>
          <small className="foot">
            {env && <button className="text" disabled={busy} onClick={manage}>
              {executionPlace(env.id)}{env.accelerator === 'tcg' && ' · TCG 仅测试'}
            </button>}
            {!snapshot.workerRunning ? '后台已停止，恢复运行后再提交。'
              : blocked ? blocked
              : stale && !old ? '模型服务已变更，请核对并重新编辑草稿。'
              : cli && !cliText ? '当前执行端不支持单次文本，请改选助手模型服务。'
              : cli ? '在空目录运行，不附带历史或记忆。API 可能收费，文本和结果将保留在本机。'
              : old ? '历史会话仅供查看，当前设置只影响后续任务。'
              : <>
                {service?.configured && (
                  <span>{project ? '仅新任务使用此项目，发送前需授权'
                    : env ? '未选择项目时仅聊天，不授权使用 /workspace。'
                    : '未授权项目。请选择项目并授权新任务。'}</span>
                )}
                {service && <span>{recursive
                  ? '递归委派可能多次计费'
                  : (service.allowDelegation ? '已授权管理下级' : '未授权管理下级') + '，可能多次计费'}</span>}
                {!project && <span className="shortcut">{preferences.ctrlToSend
                  ? 'Ctrl + Enter 发送，Enter 或 Shift + Enter 换行'
                  : 'Enter 发送，Ctrl + Enter 或 Shift + Enter 换行'}</span>}
              </>}
          </small>
        </div>
        <aside className="details" id="assistant-details" aria-label="助手资料" hidden={!details}>
          <section>
            <div className="row">
              <h3>助手资料</h3>
              <Jump onClick={() => go({ name: 'tasks', owner: a.id })}>任务记录</Jump>
            </div>
            <dl>
              <dt>创建者</dt>
              <dd>{who(a.creatorId)}</dd>
              <dt>上级</dt>
              <dd>{a.parentId ? who(a.parentId) : '无'}</dd>
              <dt>管理链</dt>
              <dd>{a.deletable ? '可删除' : '不可删除'}</dd>
            </dl>
            {snapshot.environmentHost && <button className="rail-action" onClick={manage}>
              <Server size={16} />
              <span className="cut">{env ? executionPlace(env.id) : '创建专属环境'}</span>
              <ChevronRight size={15} />
            </button>}
            <button className="rail-action" onClick={openService}>
              <SlidersHorizontal size={16} />
              <span className="cut">{service?.model ?? '配置模型服务'}</span>
              <ChevronRight size={15} />
            </button>
          </section>
          <section>
            <div className="row">
              <h3>记忆库</h3>
              <button
                className="icon"
                aria-label="新增记忆"
                onClick={() => show({ name: 'record', owner: a.id })}
              >
                <CirclePlus size={17} />
              </button>
            </div>
            <p>
              {memories.filter((m) => m.state === 'retained').length} 条保留 ·{' '}
              {memories.filter((m) => m.state === 'pending').length} 条待确认
            </p>
            <button className="rail-action" onClick={() => go({ name: 'memories', owner: a.id })}>
              <BookOpen size={16} />
              管理记忆
              <ChevronRight size={15} />
            </button>
          </section>
          <section>
            <h3>直属支流 · {children.length}</h3>
            {children.length === 0 && <p>可创建支流，分工处理任务。</p>}
            {children.map((c) => (
              <button key={c.id} className="rail-action" onClick={() => go({ name: 'assistant', id: c.id })}>
                <GitBranch size={15} />
                <span className="cut">{c.name}</span>
                <ChevronRight size={15} />
              </button>
            ))}
          </section>
        </aside>
      </div>
    </div>
  )
}
