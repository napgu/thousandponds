import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { AlertCircle, ChevronRight, Server, SlidersHorizontal, Trash2, X } from 'lucide-react'
import {
  agentEngine, dateTime, describe, environmentOf, protocols, shortId, unfinished, vmStates,
  type Assistant, type CodexSource, type Service,
} from './ipc'
import { Select } from './select'
import { useApp, type Modal } from './state'
import { Connect } from './connect'
import { ProviderForm, ProviderChoice, useBinding } from './providers'
import { CodexProcesses } from './processes'
import { Interactive } from './interactive'
import { GrantDetails, ProjectGrant, ProjectTrust, ReviewProject, TrustedProjects } from './project'
import { UpdateSettings } from './updates'
import { CredentialSettings } from './credentials'
import { EnvironmentPanel } from './environment'

function Submit({ label, disabled, danger }: { label: string; disabled?: boolean; danger?: boolean }) {
  const { busy, show } = useApp()
  return (
    <footer>
      <button type="button" className="outline" onClick={() => show(null)}>
        取消
      </button>
      <button type="submit" className={danger ? 'danger' : 'primary'} disabled={busy || disabled}>
        {label}
      </button>
    </footer>
  )
}

function Create({ parent }: { parent: string | null }) {
  const { write, go, active } = useApp()
  const [selected, select] = useState(parent || '')
  const [name, setName] = useState('')
  const [deletable, permit] = useState(false)
  const choice = useBinding()
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void write(
          { op: 'create_assistant', parentId: selected || null, name: name.trim(), deletable, ...choice.binding },
          '助手已创建',
          (id) => {
            if (id) go({ name: 'assistant', id })
          },
        )
      }}
    >
      <h2 id="dialog-title">{selected ? '新建支流' : '新建源泉'}</h2>
      <label>
        助手名称
        <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="例如，阅读助手" />
      </label>
      <label>
        上级助手
        <Select
          label="上级助手" value={selected} onChange={select}
          options={[
            { value: '', label: '无上级，作为独立源泉' },
            ...active.map((a) => ({ value: a.id, label: describe(a) })),
          ]}
        />
      </label>
      <small>创建后无法移动助手。供应商和模型可随时调整。</small>
      <ProviderChoice {...choice} />
      <label className="check">
        <input type="checkbox" checked={deletable} onChange={(e) => permit(e.target.checked)} />
        允许管理链中的上级助手删除
      </label>
      <small>默认受保护。删除前须先处理下级助手和未结束的任务。</small>
      <Submit
        label="创建助手"
        disabled={!name.trim() || (!!choice.binding && !choice.valid) || (!!selected && !active.some((a) => a.id === selected))}
      />
    </form>
  )
}

function Profile({ a }: { a: Assistant }) {
  const { snapshot, active, who, show, write, go, busy } = useApp()
  const env = environmentOf(snapshot, a.id)
  const children = active.filter((c) => c.parentId === a.id)
  const locked = snapshot.tasks.some((t) => t.assistantId === a.id && unfinished(t))
  return (
    <>
      <h2 id="dialog-title">助手设置</h2>
      <dl>
        <dt>名称</dt>
        <dd>{a.name}</dd>
        <dt>编号</dt>
        <dd>{a.id}</dd>
        <dt>所属源泉</dt>
        <dd>{who(a.rootId)}</dd>
        <dt>上级</dt>
        <dd>{a.parentId ? who(a.parentId) : '无'}</dd>
        <dt>创建者</dt>
        <dd>{who(a.creatorId)}</dd>
        <dt>创建时间</dt>
        <dd>{dateTime(a.createdAt)}</dd>
        <dt>上级删除权限</dt>
        <dd>{a.deletable ? '可删除' : '不可删除'}</dd>
      </dl>
      {snapshot.environmentHost && <button className="outline" aria-label="专属环境"
        onClick={() => show({ name: 'environment', id: a.id })}>
        <Server size={15} />专属环境
        <small>{env ? vmStates[env.state] : '当前使用本机'}</small>
      </button>}
      <button className="outline" onClick={() => show({ name: 'service', id: a.id })}>
        <SlidersHorizontal size={15} />
        设置供应商和模型
      </button>
      {a.creatorId ? (
        <small>助手创建的支流始终可删除。</small>
      ) : (
        <button
          className="outline"
          disabled={busy}
          onClick={() =>
            void write({ op: 'set_deletable', id: a.id, deletable: !a.deletable }, '已更新删除权限')
          }
        >
          {a.deletable ? '禁止上级删除' : '允许上级删除'}
        </button>
      )}
      <hr />
      <p>
        {env ? '请先停机并删除这个助手的专属环境。' : children.length
          ? '请先处理所有下级助手。'
          : locked
            ? '请先完成或取消所有未结束的任务，包括已中断任务。'
            : '作为所有者，你可以删除受保护的助手。任务历史将保留，旧记忆可在记忆库中清除。'}
      </p>
      <button
        className="text red"
        disabled={busy || locked || !!env || children.length > 0}
        onClick={() =>
          show({
            name: 'confirm',
            title: '删除助手',
            label: '确认删除',
            danger: true,
            detail: `删除「${describe(a)}」后无法恢复。任务历史和既有记忆仍可查看。`,
            command: { op: 'delete_assistant', id: a.id },
            then: () => go({ name: 'home' }),
          })
        }
      >
        <Trash2 size={15} />
        删除助手
      </button>
    </>
  )
}

function ServiceInfo({ service }: { service: Service }) {
  const { snapshot } = useApp()
  const provider = snapshot.providers.find((p) => p.id === service.providerId)
  return (
    <dl className="box">
      <dt>供应商</dt>
      <dd>{provider?.name ?? '原助手配置'} · {protocols[service.protocol]}</dd>
      <dt>端点</dt>
      <dd>{service.url}</dd>
      <dt>模型</dt>
      <dd>{service.model}</dd>
      <dt>版本</dt>
      <dd>{shortId(service.id)}</dd>
      <dt>凭证</dt>
      <dd>{service.configured ? '已设置' : '未设置'}</dd>
      <dt>下级管理</dt>
      <dd>{service.allowDelegation ? '已授权' : '未授权'}</dd>
    </dl>
  )
}

function ServiceForm({ a }: { a: Assistant }) {
  const { snapshot, write, active, serviceOf } = useApp()
  const current = serviceOf(a)
  const options = snapshot.services.filter(
    (s) => s.rootId === a.rootId && s.id !== a.serviceId && active.some((owner) => owner.serviceId === s.id),
  )
  const choice = useBinding(current)
  const [mode, setMode] = useState('provider')
  const [id, setId] = useState(options[0]?.id ?? '')
  const next = options.find((s) => s.id === id)
  const locked = snapshot.tasks.some((t) => t.assistantId === a.id && unfinished(t))
  const { binding } = choice
  const unchanged = current && binding && current.providerId === binding.providerId &&
    current.model === binding.model && current.allowDelegation === binding.allowDelegation

  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (locked) return
    if (mode === 'provider' && binding && choice.valid && !unchanged) {
      void write({ op: 'bind_provider', assistantId: a.id, ...binding }, '服务已配置，请开始新会话')
    } else if ((mode === 'share' && next) || mode === 'unbind') {
      void write(
        { op: 'bind_service', assistantId: a.id, serviceId: mode === 'share' ? id : null },
        mode === 'share' ? '已切换服务，请开始新会话' : '已解除绑定',
      )
    }
  }
  return (
    <form onSubmit={save}>
      <h2 id="dialog-title">模型服务</h2>
      <p>{describe(a)}</p>
      {current && (
        <details className="current-service">
          <summary>当前配置 · {snapshot.providers.find((p) => p.id === current.providerId)?.name ?? '原助手配置'} · {current.model}</summary>
          <ServiceInfo service={current} />
        </details>
      )}
      {(current || options.length > 0) && (
        <label>
          服务操作
          <Select
            label="服务操作" value={mode} onChange={setMode}
            options={[
              { value: 'provider', label: '选择供应商和模型' },
              ...(options.length ? [{ value: 'share', label: '共用同水系服务' }] : []),
              ...(current ? [{ value: 'unbind', label: '解除当前绑定' }] : []),
            ]}
          />
        </label>
      )}
      {mode === 'provider' && <ProviderChoice {...choice} />}
      {mode === 'share' && (
        <>
          <label>
            选择服务版本
            <Select
              label="选择服务版本" searchLabel="筛选服务版本" value={id} onChange={setId}
              options={options.map((s) => ({
                value: s.id,
                label: active.filter((b) => b.serviceId === s.id).map((b) => b.name).join('、') +
                  ' · ' + s.model + ' · ' + shortId(s.id),
              }))}
            />
          </label>
          {next && <ServiceInfo service={next} />}
          <small>将共用此版本的凭证、计费和管理授权。只有同一版本的上下级才能协作。</small>
        </>
      )}
      {current && <small>切换服务后，旧会话仅供查看。</small>}
      {locked && <p className="warning">请先处理此助手未结束的任务，再切换服务。</p>}
      {(mode !== 'provider' || binding) && (
        <Submit
          disabled={locked || (mode === 'provider' && (!choice.valid || !!unchanged)) || (mode === 'share' && !next)}
          label={mode === 'share' ? '确认共用' : mode === 'provider' ? '保存并绑定' : '确认解绑'}
          danger={mode === 'unbind'}
        />
      )}
    </form>
  )
}

function RecordMemory({ owner }: { owner?: string }) {
  const { active, snapshot, write, go } = useApp()
  const recipient = (id: string) => ({ id, environmentId: environmentOf(snapshot, id)?.id })
  const [{ id, environmentId }, choose] = useState(() => recipient(owner ?? active[0]?.id ?? ''))
  const [body, setBody] = useState('')
  const stale = environmentId !== environmentOf(snapshot, id)?.id || !active.some(a => a.id === id)
  const valid = !!body.trim() && !stale
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (!valid) return
        void write({ op: 'add_memory', assistantId: id, body: body.trim(), ...(environmentId && { environmentId }) }, '已保留记忆', () =>
          go({ name: 'memories', owner: id }),
        )
      }}
    >
      <h2 id="dialog-title">新增记忆</h2>
      <label>
        所属助手
        <Select
          label="所属助手" value={id} onChange={next => {
            const target = recipient(next)
            if (environmentId !== target.environmentId || stale) setBody('')
            choose(target)
          }}
          options={active.map((a) => ({ value: a.id, label: describe(a) }))}
        />
      </label>
      {stale ? <p role="alert" className="warning">助手或执行环境已变更。请关闭窗口后重新核对。</p>
        : <p>记忆仅用于该助手的{environmentId ? <>专属环境 <bdi>{environmentId}</bdi></> : '本机任务'}。</p>}
      <label>
        记忆内容
        <textarea
          required
          rows={5}
          placeholder="例如，整理笔记时优先使用简体中文。"
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
      </label>
      <small>确认后，该助手可在后续模型请求中使用这条记忆。请勿填写密钥等敏感信息。</small>
      <Submit label="确认保留" disabled={!valid} />
    </form>
  )
}

function Settings() {
  const { snapshot, write, busy, offline, updater, installed, preferences, changePreferences, savingPreferences, go } = useApp()
  const provider = snapshot.providers.find((p) => p.isDefault)
  return (
    <>
      <h2 id="settings-title">全局设置</h2>
      <div className="settings-grid">
        <section className="preferences" aria-labelledby="preferences-title">
          <h3 id="preferences-title">对话与模型</h3>
          <label>
            发送快捷键
            <Select
              label="发送快捷键" value={preferences.ctrlToSend ? 'ctrl' : 'enter'} disabled={busy}
              onChange={(value) => changePreferences({ ctrlToSend: value === 'ctrl' })}
              options={[
                { value: 'enter', label: 'Enter 发送，Ctrl + Enter 或 Shift + Enter 换行' },
                { value: 'ctrl', label: 'Ctrl + Enter 发送，Enter 或 Shift + Enter 换行' },
              ]}
            />
          </label>
          <label>
            助手 Codex 来源
            <Select
              label="助手 Codex 来源" value={snapshot.codexSource} disabled={busy}
              onChange={(source) => void write(
                { op: 'set_codex_source', source: source as CodexSource },
                '助手 Codex 来源已更新',
              )}
              options={[
                { value: 'bundled', label: agentEngine('bundled') + '（默认）' },
                { value: 'local', label: agentEngine('local') + '（需自行安装）' },
              ]}
            />
          </label>
          <small>
            助手模型服务在启动进程时选用此来源。{snapshot.cliTextSupported && 'Codex 单次文本任务在提交时固定来源。'}
            校验失败时停止，授权和计费方式不变。网页终端可单独选择 Codex 来源。系统终端中的 Codex 沿用上方来源，Claude Code 和 OpenCode 需本机安装。
            {snapshot.environmentHost && '专属环境仅使用核验过的 Linux 版，切换后请停止并重新启动环境。'}
          </small>
          <label className="check">
            <input
              type="checkbox"
              disabled={busy}
              checked={preferences.defaultDelegation}
              onChange={(e) => changePreferences({ defaultDelegation: e.target.checked })}
            />
            新建助手时默认授权管理下级并分派任务
          </label>
          <small>可在创建或绑定模型时单独调整，已绑定的助手不受影响。</small>
          {savingPreferences && <small role="status">正在保存偏好设置…</small>}
          <button className="rail-action" aria-label="供应商设置" disabled={savingPreferences} onClick={() => go({ name: 'providers' })}>
            <Server size={16} />
            供应商设置
            <small className="cut">{provider ? provider.name + ' · ' + provider.defaultModel : '添加供应商'}</small>
            <ChevronRight size={16} />
          </button>
          <TrustedProjects />
        </section>
        <section className="runtime-settings" aria-labelledby="runtime-title">
          <h3 id="runtime-title">运行设置</h3>
          <dl>
            <dt>本机后台</dt>
            <dd>{offline ? '连接已断开' : snapshot.workerRunning ? '运行中' : '已停止'}</dd>
            <dt>系统凭证库</dt>
            <dd><CredentialSettings /></dd>
            {installed && <>
              <dt>登录时启动</dt>
              <dd>{snapshot.autostart === null ? '状态不可用' : snapshot.autostart ? '已开启' : '已关闭'}</dd>
            </>}
          </dl>
          <p>关闭网页或退出网页会话后，后台会继续运行。请及时回来处理审批和询问。</p>
          {installed && snapshot.autostart !== null && (
            <button
              className="outline"
              disabled={busy}
              onClick={() => void write({ op: 'set_autostart', enabled: !snapshot.autostart }, '启动设置已更新')}
            >
              {snapshot.autostart ? '关闭' : '开启'}登录时启动
            </button>
          )}
          {installed ? <UpdateSettings updater={updater} blocked={busy} /> : (
            <section className="updates" aria-labelledby="manual-update-title">
              <h3 id="manual-update-title">软件更新</h3>
              <p>当前使用独立运行包。请在
                <a href="https://github.com/napgu/thousandponds/releases" target="_blank" rel="noopener noreferrer">发布页</a>
                下载并验证新版 ThousandPonds-Local。任务结束后停止两个进程，备份数据，再从新目录启动新版。
              </p>
            </section>
          )}
        </section>
      </div>
    </>
  )
}

function Body({ modal }: { modal: Modal }) {
  const { write, byId, snapshot } = useApp()
  switch (modal.name) {
    case 'connect':
      return <Connect />
    case 'provider': {
      const provider = snapshot.providers.find((p) => p.id === modal.id)
      if (modal.id && !provider) return <p id="provider-title">此供应商已删除。</p>
      return <ProviderForm provider={provider} />
    }
    case 'create':
      return <Create parent={modal.parent} />
    case 'interactive':
      return (
        <Interactive
          initial={modal.backend} selected={modal.project} initialMode={modal.mode} environmentId={modal.environmentId}
          initialSource={modal.source} initialPermission={modal.codexMode}
        />
      )
    case 'processes':
      return <CodexProcesses />
    case 'trust':
      return <ProjectTrust modal={modal} />
    case 'project':
      return <ProjectGrant modal={modal} />
    case 'review':
      return <ReviewProject key={modal.approval.id} approval={modal.approval} />
    case 'preapproval':
      return <GrantDetails treeId={modal.treeId} />
    case 'settings':
      return <Settings />
    case 'record':
      return <RecordMemory owner={modal.owner} />
    case 'profile':
    case 'environment':
    case 'service': {
      const a = byId.get(modal.id)
      if (!a || a.deletedAt !== null) return <p id="dialog-title">此助手已删除。</p>
      if (modal.name === 'environment') return <EnvironmentPanel assistant={a} />
      return modal.name === 'profile' ? <Profile a={a} /> : <ServiceForm a={a} />
    }
    case 'confirm':
      return (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void write(modal.command, '操作已完成', modal.then)
          }}
        >
          <h2 id="dialog-title">{modal.title}</h2>
          <p className="copy">{modal.detail}</p>
          <Submit label={modal.label} danger={modal.danger} />
        </form>
      )
  }
}

export function Dialogs({ modal }: { modal: Modal }) {
  const { show, error, offline, refresh } = useApp()
  const dialog = useRef<HTMLDialogElement>(null)
  // Close before unmount so the browser can return focus to the trigger.
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    // Consent and review dialogs should open at their identity summary.
    if (node.getAttribute('aria-labelledby') !== 'project-title') {
      node.querySelector<HTMLElement>(
        'input[type=radio]:checked, input:not([type=checkbox],[type=radio],[type=hidden],[aria-hidden=true],:disabled), ' +
        'textarea:enabled, [role=combobox]:enabled',
      )?.focus()
    }
    return () => node.close()
  }, [])
  useEffect(() => {
    if (error || offline) dialog.current?.querySelector('[role=alert]')?.scrollIntoView({ block: 'nearest' })
  }, [error, offline])
  return (
    <dialog
      className={
        modal.name === 'interactive' ? 'terminal-dialog'
          : modal.name === 'environment' ? 'environment-dialog'
          : modal.name === 'provider' || modal.name === 'connect' ? 'provider-dialog'
            : modal.name === 'create' || modal.name === 'service' ? 'binding-dialog' : undefined
      }
      aria-labelledby={
        modal.name === 'interactive' ? 'terminal-title'
          : modal.name === 'processes' ? 'processes-title'
            : modal.name === 'settings' ? 'settings-title'
              : modal.name === 'provider' || modal.name === 'connect' ? 'provider-title'
                : ['trust', 'project', 'review', 'preapproval'].includes(modal.name) ? 'project-title' : 'dialog-title'
      }
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault()
        show(null)
      }}
    >
      <button className="icon close" aria-label="关闭" onClick={() => show(null)}>
        <X size={20} />
      </button>
      <Body modal={modal} />
      {(error || offline) && (
        <div role="alert" className="warning">
          <AlertCircle size={16} />
          <span>{[error, offline].filter(Boolean).join(' ')}</span>
          {offline && <button className="outline" onClick={() => void refresh()}>重新连接</button>}
        </div>
      )}
    </dialog>
  )
}
