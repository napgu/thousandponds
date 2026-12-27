import { useRef, useState, type FormEvent } from 'react'
import { Cpu, Download, HardDrive, MemoryStick, Play, Server, Square, SquareTerminal, Trash2, Upload } from 'lucide-react'
import {
  agentEngine, describe, environmentOf, vmStates,
  type Assistant, type Environment, type EnvironmentHost, type EnvironmentSpec,
} from './ipc'
import { Select } from './select'
import { useApp } from './state'
import { dispatch } from './transport'
import { ProjectTransfer } from './projectTransfer'
import './environment.css'

const templates = {
  debian13: 'Debian 13 · Codex 和 Shell',
  'debian13-shell': 'Debian 13 · 仅 Shell',
}
const accelerators = { kvm: 'KVM', whpx: 'WHPX', tcg: 'TCG 软件模拟' }
const tcgNote = 'TCG 速度较慢，无法为不受信任的代码提供安全保证。仅用于可信文件和测试任务。'
const imageState = {
  idle: '尚未准备镜像', preparing: '正在准备镜像', cancelling: '正在取消',
  error: '准备失败', ready: '镜像已就绪', external: '已指定外部镜像',
}

function ImagePreparation({ host }: { host: EnvironmentHost }) {
  const { busy, write } = useApp()
  const [consent, agree] = useState(false)
  const state = host.preparation
  if (!state) return null
  const preparing = state === 'preparing' || state === 'cancelling'
  const download = state === 'idle' || state === 'error'
  return (
    <section className="vm-image box" aria-label="镜像准备">
      <strong role="status">{imageState[state]}</strong>
      {state === 'external' && <p>执行端已设置 <code>THOUSANDPONDS_VM_IMAGE</code>，不会下载或替换手动指定的镜像。</p>}
      {state === 'ready' && <p>已为当前用户准备 Linux 镜像和原版 Codex。启动时会再次核验。</p>}
      {state === 'error' && <p className="warning" role="alert">
        {host.preparationError || '请检查 Python、网络和可用磁盘空间，然后重新确认下载。'}
      </p>}
      {preparing && <>
        <progress aria-label="镜像准备进度" />
        <p>{state === 'cancelling' ? '正在结束准备程序，请稍候。' : '执行端正在下载、核验并构建镜像。关闭网页不会中止准备。'}</p>
        <button type="button" className="outline" disabled={busy || state === 'cancelling'}
          onClick={() => void write({ op: 'cancel_environment_image' }, '')}>取消准备</button>
      </>}
      {download && !host.python && <p className="warning">
        未找到支持的 Python。{host.platform === 'windows'
          ? '请从 python.org 安装 Python 3.10 至 3.14 的 64 位版本，使用默认目录。'
          : <>请通过系统软件包管理器安装 Python 3.10 或更高版本，路径为 <code>/usr/bin/python3</code>。</>}
        安装后重启执行端。
      </p>}
      {download && host.python && <>
        <p>调用本机 Python，从网络下载固定版本的 Debian 软件包和原版 Linux Codex，核验后写入当前用户的私有镜像目录。
          首次下载约 205 MiB，请预留 1.5 GiB 空间。</p>
        <small>本机下载程序可使用无需账号的 HTTPS 代理，代理设置不会传入虚拟机。不会安装 QEMU、启用系统功能、写入项目目录或覆盖手动镜像。</small>
        <label className="check">
          <input type="checkbox" checked={consent} disabled={busy} onChange={e => agree(e.target.checked)} />
          我同意下载并核验上述文件，授权本次准备。
        </label>
        <button type="button" className="primary" disabled={!consent || busy} onClick={() => {
          if (!consent || busy) return
          agree(false)
          void write({ op: 'prepare_environment_image', confirmed: true }, '')
        }}><Download size={15} />下载并准备镜像</button>
      </>}
    </section>
  )
}

function Prerequisites({ host }: { host: EnvironmentHost }) {
  const { snapshot } = useApp()
  if (host.platform === 'unsupported') return <p className="warning">当前系统不支持专属环境。{host.detail}</p>
  const windows = host.platform === 'windows'
  return (
    <details className="vm-prerequisites">
      <summary>准备依赖 · {windows ? 'Windows' : 'Linux'} x64
        <span>{host.qemu ? '已找到 QEMU' : '缺少 QEMU'} · {host.preparation && host.preparation !== 'external'
          ? imageState[host.preparation] : host.image ? '已找到镜像' : '缺少镜像'} ·
          {host.hardware ? ' 已检测到硬件支持' : ' 请检查硬件加速'}</span>
      </summary>
      <ImagePreparation key={[host.platform, host.preparation, host.python].join('/')} host={host} />
      {host.detail && <p>{host.detail}</p>}
      <ol>
        <li>请另行核对来源并安装 QEMU x86_64。{windows
          ? '在 Windows 上安装受信任的 QEMU 发行版。'
          : '在 Debian 或 Ubuntu 上可通过软件包管理器安装 qemu-system-x86。'}</li>
        <li>{windows ? '使用 WHPX 需先在固件中开启虚拟化，在 Windows 功能中启用「Windows 虚拟机监控程序平台」并重启。'
          : '使用 KVM 需在固件中开启虚拟化，确认内核支持 KVM 且当前账户有权访问 /dev/kvm。'}</li>
        <li>助手选用{agentEngine(snapshot.codexSource)}。{snapshot.codexSource === 'local'
          ? <>请用 <code>THOUSANDPONDS_VM_LOCAL_CODEX</code> 指定匹配的 Linux 版程序，不能使用 Windows 程序。</>
          : '虚拟机内仅使用核验通过的 Linux 版程序。'}</li>
      </ol>
      <details>
        <summary>手动准备镜像与指定路径</summary>
        <p>如需手动制作镜像，在同版源码根目录执行 <code>{windows ? 'python' : 'python3'} -IB scripts/pond_vm/build.py --output pond-image --codex</code>。</p>
        <p>将 <code>THOUSANDPONDS_VM_IMAGE</code> 指向该目录的绝对路径。如未自动找到 QEMU，可用 <code>THOUSANDPONDS_QEMU</code> 指定程序绝对路径。</p>
      </details>
      <small>修改环境变量后重启执行端。启动失败不会切换到其他后端或本机。</small>
    </details>
  )
}

type Context = { assistant: Assistant; host: EnvironmentHost }
function Settings({ assistant, host, env, finish }: Context & { env?: Environment; finish: () => void }) {
  const { busy, write, setError } = useApp()
  const hardware = host.platform === 'windows' ? 'whpx' : 'kvm'
  const [spec, setSpec] = useState<EnvironmentSpec>(env ? {
    accelerator: env.accelerator, template: env.template, cpus: env.cpus, memoryMib: env.memoryMib, diskGib: env.diskGib,
  } : {
    accelerator: hardware, template: 'debian13', cpus: 2, memoryMib: 2048, diskGib: 4,
  })
  const [confirmed, confirm] = useState(false)
  const [trusted, trust] = useState(false)
  const test = spec.accelerator === 'tcg'
  const ready = confirmed && (!test || trusted) && !busy
  function change(fields: Partial<EnvironmentSpec>) {
    confirm(false)
    trust(false)
    setSpec({ ...spec, ...fields })
  }
  function save(event: FormEvent) {
    event.preventDefault()
    if (!ready) return
    const consent = { confirmed: true, trustedTest: test ? true : undefined } as const
    if (env) {
      const { cpus, memoryMib, accelerator } = spec
      void write({ op: 'configure_environment', environmentId: env.id, cpus, memoryMib, accelerator, ...consent }, '', finish)
    } else {
      void write({ op: 'create_environment', assistantId: assistant.id, ...spec, ...consent }, '')
    }
  }
  return (
    <form onSubmit={save}>
      {env ? <>
        <code>{env.id}</code>
        <p>镜像模板和磁盘大小创建后不可更改。新的 CPU、内存和虚拟化后端在下次启动时生效。</p>
      </> : <p>创建后，{assistant.name} 将在独立的 Linux 虚拟机中运行。停止环境后仍保留 <code>/workspace</code>，原有本机会话只能查看。</p>}
      <label>镜像模板
        <Select label="镜像模板" value={spec.template} disabled={busy || !!env}
          options={Object.entries(templates).map(([value, label]) => ({ value, label }))}
          onChange={value => change({ template: value as EnvironmentSpec['template'] })} />
      </label>
      {spec.template === 'debian13-shell' && <p className="warning">此模板只能使用交互式 Shell，无法发送助手任务。</p>}
      <label>虚拟化后端
        <Select label="虚拟化后端" value={spec.accelerator} disabled={busy}
          options={[{ value: hardware, label: accelerators[hardware] + ' 硬件加速' }, { value: 'tcg', label: accelerators.tcg + ' · 仅测试' }]}
          onChange={value => change({ accelerator: value as EnvironmentSpec['accelerator'] })} />
      </label>
      {!host.hardware && !test && <small className="caution">未检测到硬件加速，启动前请检查系统设置。不会自动降级到软件模拟。</small>}
      <div className="vm-quotas">
        <label>虚拟 CPU
          <input type="number" required disabled={busy} min={1} max={4} value={spec.cpus || ''}
            onChange={e => change({ cpus: Number(e.target.value) })} />
        </label>
        <label>内存 MiB
          <input type="number" required disabled={busy} min={1024} max={4096} value={spec.memoryMib || ''}
            onChange={e => change({ memoryMib: Number(e.target.value) })} />
        </label>
        <label>磁盘 GiB
          <input type="number" required disabled={busy || !!env} min={1} max={32} value={spec.diskGib || ''}
            onChange={e => change({ diskGib: Number(e.target.value) })} />
        </label>
      </div>
      <small>最多同时运行两个环境，合计内存上限 6144 MiB。运行虚拟机还需要额外的宿主内存。</small>
      {test && <label className="check warning">
        <input type="checkbox" checked={trusted} disabled={busy} onChange={e => trust(e.target.checked)} />
        我确认仅做可信测试。{tcgNote}
      </label>}
      <label className="check">
        <input type="checkbox" checked={confirmed} disabled={busy} onChange={e => confirm(e.target.checked)} />
        {env ? '我同意按上述配置调整此环境，并保留工作区。' : '我同意为此助手创建并绑定专属环境，按上述配额使用本机资源。'}
      </label>
      <footer>
        <button type="button" className="outline" disabled={busy} onClick={() => { setError(''); finish() }}>取消</button>
        <button type="submit" className="primary" disabled={!ready}>{env ? '保存环境配置' : '创建专属环境'}</button>
      </footer>
    </form>
  )
}

const maxTransfer = 32 * 1024
function Transfer({ env }: { env: Environment }) {
  const { busy, write, setError } = useApp()
  const [direction, choose] = useState<'import' | 'export'>('import')
  const [path, setPath] = useState('')
  const [text, setText] = useState('')
  const [result, setResult] = useState<string | null>(null)
  const [imported, mark] = useState('')
  const [pending, wait] = useState(false)
  const importing = direction === 'import'
  const bytes = new TextEncoder().encode(text).length
  const file = useRef<HTMLInputElement>(null)
  const disabled = busy || pending
  const valid = path && path.trim() === path && !path.split('/').some(part =>
    !part || part.startsWith('.') || /[\\:\p{Cc}\p{Cf}]/u.test(part))
  function clear() {
    mark('')
    setResult(null)
    setError('')
  }
  async function read(selected?: File) {
    clear()
    if (!selected) return
    wait(true)
    setText('')
    try {
      if (selected.size > maxTransfer) throw Error()
      const data = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await selected.arrayBuffer())
      if (data.includes('\0')) throw Error()
      setPath(selected.name)
      setText(data)
    } catch {
      setError('请只选择不超过 32 KiB 的 UTF-8 文本文件。')
    } finally {
      wait(false)
      if (file.current) file.current.value = ''
    }
  }
  async function transfer(event: FormEvent) {
    event.preventDefault()
    if (disabled || !valid) return
    clear()
    const target = { environmentId: env.id, path, authorized: true } as const
    if (importing) {
      if (bytes > maxTransfer) return
      await write({ op: 'import_environment', ...target, content: text }, '', () => {
        mark(path)
        setText('')
        setPath('')
      })
      return
    }
    wait(true)
    try {
      const reply = await dispatch({ op: 'export_environment', ...target })
      if (!reply.ok) setError(reply.error)
      else if ('content' in reply && typeof reply.content === 'string' && new TextEncoder().encode(reply.content).length <= 2 * maxTransfer) {
        setResult(reply.content)
      } else throw Error()
    } catch {
      setError('未收到有效的环境文件，请检查环境状态。')
    } finally {
      wait(false)
    }
  }
  // Download only on a second explicit action. A guest name can never select
  // a local path, extension, MIME type or navigation URL.
  function download(content: string) {
    const link = document.createElement('a')
    const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }))
    link.href = url
    link.download = 'pond-export.txt'
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <details className="vm-transfer">
      <summary>导入或导出文本文件</summary>
      <form onSubmit={transfer}>
        <div className="choices">
          {(['import', 'export'] as const).map(value => (
            <label key={value}>
              <input type="radio" name="transfer" disabled={disabled} checked={value === direction}
                onChange={() => { choose(value); clear(); setText('') }} />
              {value === 'import' ? '导入新文件' : '导出到网页'}
            </label>
          ))}
        </div>
        <small>仅支持 UTF-8 文本。导入最多 32 KiB，导出最多 64 KiB。请勿导入密钥或私人信息。导入不会覆盖已有文件。</small>
        {importing && <label>选择一个本机文件或直接填写下方内容
          <input type="file" ref={file} disabled={disabled} onChange={e => void read(e.target.files?.[0])} />
        </label>}
        <label>环境内相对路径
          <input dir="ltr" required maxLength={512} placeholder="example.txt" disabled={disabled} value={path} autoComplete="off"
            onChange={e => { clear(); setPath(e.target.value) }} />
        </label>
        {valid ? <code dir="ltr">/workspace/{path}</code> : path && <small className="caution">请填写有效的相对路径，不能包含隐藏项。</small>}
        {importing && <label>导入内容
          <textarea rows={4} spellCheck={false} autoComplete="off" disabled={disabled} value={text}
            onChange={e => { clear(); setText(e.target.value) }} />
          <small className={bytes > maxTransfer ? 'caution' : ''}>{bytes} / {maxTransfer} 字节</small>
        </label>}
        <button type="submit" className="outline" disabled={disabled || !valid || bytes > maxTransfer}>
          {importing ? <><Upload size={15} />确认导入</> : <><Download size={15} />确认导出到网页</>}
        </button>
        {imported && <p role="status">已导入 /workspace/{imported}</p>}
        {result !== null && <>
          <label>导出内容<textarea readOnly rows={4} dir="ltr" value={result} /></label>
          <button type="button" className="outline" onClick={() => download(result)}>下载为纯文本</button>
        </>}
      </form>
    </details>
  )
}

function Manage({ env, assistant, host }: Context & { env: Environment }) {
  const { busy, show, write, snapshot } = useApp()
  const [editing, edit] = useState(false)
  const [confirmId, setId] = useState('')
  const [local, accept] = useState(false)
  const [pending, setPending] = useState(false)
  const running = env.state === 'running'
  const starting = env.state === 'starting'
  const stopping = env.state === 'stopping'
  const idle = env.state === 'stopped' || env.state === 'error'
  const matches = confirmId === env.id && local
  if (editing) return <Settings env={env} host={host} assistant={assistant} finish={() => edit(false)} />
  async function toggle() {
    setPending(true)
    try {
      await write({ op: running ? 'stop_environment' : 'start_environment', environmentId: env.id }, '')
    } finally {
      setPending(false)
    }
  }
  return (
    <>
      <section className="vm-status box" aria-label="环境状态">
        <div className="row">
          <strong>{templates[env.template]}</strong>
          <span className={'badge push ' + (running ? 'succeeded' : env.state === 'error' ? 'failed' : '')} role="status">
            {pending ? running ? '正在停止…' : '正在启动…' : vmStates[env.state]}
          </span>
        </div>
        <code>{env.id}</code>
        <div className="vm-quotas" role="group" aria-label="环境资源配额">
          <span><Cpu size={16} />{env.cpus} vCPU</span>
          <span><MemoryStick size={16} />{env.memoryMib} MiB</span>
          <span><HardDrive size={16} />{env.diskGib} GiB</span>
        </div>
        <small>{accelerators[env.accelerator]} · /workspace{env.pid && ' · QEMU PID ' + env.pid}
          {env.codexSource && ' · ' + agentEngine(env.codexSource)}</small>
        {(running || starting) && env.pid && (
          <div className="vm-usage" role="group" aria-label="QEMU 宿主资源用量">
            <span>累计 CPU 时间 <b>{env.cpuMs == null ? '暂无数据' : (env.cpuMs / 1000).toFixed(1) + ' 秒'}</b></span>
            <span>宿主驻留内存 <b>{env.residentMib == null ? '暂无数据' : env.residentMib + ' MiB'}</b></span>
          </div>
        )}
      </section>
      {env.accelerator === 'tcg' && <p className="warning">{tcgNote}</p>}
      {env.error && <p role="alert" className="warning">{env.error}</p>}
      {running && env.codexSource && snapshot.codexSource !== env.codexSource &&
        <p className="warning">已切换 Codex 来源。请停止并重新启动环境。</p>}
      <div className="row actions">
        <button className={running || stopping ? 'outline' : 'primary'} disabled={busy || starting || stopping} onClick={() => void toggle()}>
          {running || stopping ? <><Square size={15} />停止环境</> : <><Play size={15} />启动环境</>}
        </button>
        <button className="outline" disabled={busy || !running}
          onClick={() => show({ name: 'interactive', environmentId: env.id })}>
          <SquareTerminal size={16} />打开环境终端
        </button>
        {idle && host.platform !== 'unsupported' && (
          <button className="outline" disabled={busy} onClick={() => {
            setId('')
            accept(false)
            edit(true)
          }}>编辑环境配置</button>
        )}
      </div>
      <small>停止后保留工作区，关闭网页不会停机。请先结束环境终端和活动任务，再停止环境。</small>
      {running ? <>
        <Transfer env={env} />
        <ProjectTransfer key={env.pid} environmentId={env.id} />
      </> : idle && (
        <details className="vm-delete" onToggle={e => {
          if (!e.currentTarget.open) { setId(''); accept(false) }
        }}>
          <summary>删除专属环境</summary>
          <p>此操作将永久删除虚拟磁盘和工作区，无法撤销。请先导出要保留的文件。任务记录和记忆会保留。</p>
          <label>输入完整环境编号以确认
            <code>{env.id}</code>
            <input autoComplete="off" spellCheck={false} disabled={busy} value={confirmId} onChange={e => setId(e.target.value)} />
          </label>
          <label className="check">
            <input type="checkbox" checked={local} disabled={busy} onChange={e => accept(e.target.checked)} />
            我确认永久删除此环境，并将助手切换回本机执行。
          </label>
          <button className="danger" disabled={busy || !matches} onClick={() => {
            if (matches) void write({ op: 'delete_environment', environmentId: env.id, confirmId }, '已删除专属环境，助手已切换回本机')
          }}><Trash2 size={15} />确认删除环境</button>
        </details>
      )}
    </>
  )
}

export function EnvironmentPanel({ assistant }: { assistant: Assistant }) {
  const { snapshot, show } = useApp()
  const host = snapshot.environmentHost
  const env = environmentOf(snapshot, assistant.id)
  return (
    <>
      <h2 id="dialog-title"><Server size={20} />专属环境</h2>
      <p>{describe(assistant)}</p>
      {host ? <>
        {env && <Manage key={[env.id, env.state, env.accelerator, env.cpus, env.memoryMib].join('/')}
          env={env} host={host} assistant={assistant} />}
        <Prerequisites host={host} />
        <small>环境无外部网络和端口转发。只有经授权的模型请求会经本机转发，可能计费。环境不继承本机项目、登录或密钥。</small>
        {!env && host.platform !== 'unsupported' && <Settings assistant={assistant} host={host} finish={() => show(null)} />}
      </> : <p className="warning">执行端没有返回环境信息。请检查后台版本与连接。</p>}
    </>
  )
}
