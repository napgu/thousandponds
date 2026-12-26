import { useState, type ChangeEvent } from 'react'
import { Download, FolderOpen, Upload } from 'lucide-react'
import type { EnvironmentFile } from './ipc'
import { useApp } from './state'
import { dispatch } from './transport'

const encoder = new TextEncoder()
const size = (text: string) => encoder.encode(text).byteLength
const ignored = new Set(['__pycache__', 'node_modules', 'target', 'dist', 'build', 'venv'])
const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?: *\.|$)/i
const credentials = /(?:^|[-_.])(?:credentials?|secrets?|access[-_]?token|api[-_]?key|service[-_]?account|id_rsa|id_ed25519|id_dsa|id_ecdsa|passwords?)(?:[-_.]|$)|^(?:auth\.json|netrc|kubeconfig)$|\.(?:pem|key|pfx|p12|jks|keystore)$/i
const limits = '最多 128 个 UTF-8 文本文件，每个 64 KiB，合计 512 KiB。'
const safeName = (value: string) => !!value && value.trim() === value && size(value) <= 255 &&
  !value.startsWith('.') && !value.endsWith('.') && !reserved.test(value) &&
  !/[\\/:<>"|?*\p{C}\p{Z}]/u.test(value.replaceAll(' ', ''))
const key = (value: string) => value.normalize('NFKC').toLowerCase().toUpperCase().normalize('NFKC').toLowerCase()
const validName = (value: string) => safeName(value) && safeName(value.normalize('NFKC'))
const validRoot = (name: string) => validName(name) && !ignored.has(key(name))

class Issue extends Error {}
type Preview = { files: EnvironmentFile[]; bytes: number; skipped: number; archive?: Blob }

// Keep the approved strings in memory. Never re-read a local file after preview.
function check(files: EnvironmentFile[], skipped = 0): Preview {
  if (!files.length) throw new Issue('没有可传输的文本文件，空目录不会保留。')
  const paths = new Set<string>()
  const folders = new Map<string, string>()
  let bytes = 0
  for (const { path, content } of files) {
    const parts = path.split('/')
    const normalized = key(path)
    if (parts.length > 16 || size(path) > 512 || !parts.every(validName) || paths.has(normalized) || folders.has(normalized))
      throw new Issue('请检查文件路径。不能含有重复路径或不兼容名称，最多 16 层、512 字节。')
    paths.add(normalized)
    for (let i = 1; i < parts.length; i++) {
      const directory = parts.slice(0, i).join('/')
      const id = key(directory)
      if (paths.has(id) || (folders.has(id) && folders.get(id) !== directory) || ignored.has(key(parts[i - 1])))
        throw new Issue('请检查目录名称，文件和目录不能重名，也不能仅大小写不同。')
      folders.set(id, directory)
    }
    if (typeof content !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(content))
      throw new Issue('只接受 UTF-8 纯文本，控制字符仅支持制表符和换行。')
    const count = size(content)
    bytes += count
    if (files.length > 128 || count > 65536 || bytes > 524288) throw new Issue(limits)
  }
  return { files, bytes, skipped }
}

async function previewLocal(selection: FileList) {
  const files: EnvironmentFile[] = []
  let total = 0
  let skipped = 0
  let folder = ''
  for (const file of selection) {
    const [root, ...parts] = file.webkitRelativePath.split('/')
    if (!validRoot(root) || !parts.length || (folder && root !== folder))
      throw new Issue('请在支持目录选择的浏览器中选择一个非隐藏的普通项目目录。')
    folder = root
    if (parts.some((part, index) => key(part).startsWith('.') || credentials.test(key(part)) ||
      (index < parts.length - 1 && ignored.has(key(part))))) {
      skipped++
      continue
    }
    total += file.size
    if (files.length >= 128 || file.size > 65536 || total > 524288) throw new Issue(limits)
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer())
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(content)) {
      skipped++
      continue
    }
    files.push({ path: parts.join('/'), content })
  }
  return check(files.sort((a, b) => a.path.localeCompare(b.path)), skipped)
}

// Rust creates a stored ZIP from the same checked list. No guest-provided
// filename, local filesystem path or MIME type is used in this download.
function archive(data: string) {
  if (data.length > 1536 * 1024 || !data.startsWith('UEsDB')) throw Error()
  const raw = atob(data)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return new Blob([bytes], { type: 'application/zip' })
}

function save(contents: Blob) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(contents)
  link.href = url
  link.download = 'pond-project.zip'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function Files({ preview }: { preview: Preview }) {
  const [selected, select] = useState(0)
  const current = preview.files[selected] ?? preview.files[0]
  return (
    <section className="directory-preview" aria-label="项目文件清单">
      <strong>{preview.files.length} 个文件 · {preview.bytes} 字节</strong>
      {!!preview.skipped && <small className="caution">已跳过 {preview.skipped} 个隐藏项、依赖、构建产物或疑似凭据文件。</small>}
      <ul>
        {preview.files.map(({ path, content }, index) => (
          <li key={path}>
            <button type="button" aria-pressed={current.path === path} onClick={() => select(index)}>
              <bdi dir="ltr">{path}</bdi><small>{size(content)} 字节</small>
            </button>
          </li>
        ))}
      </ul>
      <label>文件预览 · <bdi dir="ltr">{current.path}</bdi>
        <textarea rows={4} readOnly value={current.content} dir="ltr" spellCheck={false} />
      </label>
    </section>
  )
}

function DirectoryForm({ environmentId, importing }: { environmentId: string; importing: boolean }) {
  const { busy, write } = useApp()
  const [root, name] = useState('project')
  const [preview, show] = useState<Preview | null>(null)
  const [consent, agree] = useState(false)
  const [pending, wait] = useState(false)
  const [message, report] = useState('')
  const [success, done] = useState('')
  const disabled = busy || pending
  const canSubmit = !disabled && validRoot(root) && consent && (importing ? !!preview : !preview)
  function reset() {
    agree(false)
    report('')
    done('')
  }
  async function inspect(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    if (!input.files?.length) return
    reset()
    show(null)
    wait(true)
    try {
      show(await previewLocal(input.files))
    } catch (e) {
      report(e instanceof Issue ? e.message : '无法读取目录，请仅选择可读的 UTF-8 文本文件。')
    } finally {
      input.value = ''
      wait(false)
    }
  }
  async function transfer() {
    if (!canSubmit) return
    const target = { environmentId, path: root, authorized: true } as const
    reset()
    wait(true)
    try {
      if (importing && preview) {
        const request = { op: 'import_environment_project', ...target, files: preview.files } as const
        if (size(JSON.stringify(request)) > 2 * 1024 * 1024) throw new Issue('传输请求过大，请缩小目录。')
        await write(request, '', () => {
          done('已导入 /workspace/' + root + '，共 ' + preview.files.length + ' 个文件。')
          show(null)
        })
      } else if (!importing) {
        const reply = await dispatch({ op: 'export_environment_project', ...target })
        if (!reply.ok) throw new Issue(reply.error)
        if (!('files' in reply) || !Array.isArray(reply.files)) throw Error()
        show({ ...check(reply.files), archive: archive(reply.data) })
      }
    } catch (e) {
      report(e instanceof Issue ? e.message : '无法核对目录内容，请检查文件和环境状态。')
    } finally {
      wait(false)
    }
  }
  return (
    <div className="directory-form">
      {importing && <>
        <small>仅在浏览器内预览。会跳过常见凭据文件名与私钥标头，仍请逐项核对敏感内容。不会覆盖现有目录。</small>
        <label>选择本机项目目录
          <input type="file" multiple {...{ webkitdirectory: '' }} disabled={disabled} onChange={e => void inspect(e)} />
        </label>
      </>}
      <label>环境内项目目录名
        <input dir="ltr" value={root} maxLength={512} autoComplete="off" spellCheck={false} disabled={disabled} onChange={e => {
          reset()
          name(e.target.value)
          if (!importing) show(null)
        }} />
      </label>
      {validRoot(root) ? <code dir="ltr">/workspace/{root}</code> :
        <small className="caution">请输入单个有效目录名，不能包含斜杠、隐藏项、保留名称或首尾空格。</small>}
      {preview && <Files preview={preview} />}
      {message && <p className="warning" role="alert">{message}</p>}
      {success && <p role="status">{success}</p>}
      {pending && <p role="status">正在处理目录…</p>}
      {preview?.archive ? <>
        <small>下载前请核对清单和文件内容。仅在可信位置解压，避免直接执行未知代码。</small>
        <button type="button" className="outline" onClick={() => save(preview.archive!)}>
          <Download size={15} />下载 pond-project.zip
        </button>
      </> : <>
        <label className="check">
          <input type="checkbox" checked={consent} disabled={disabled || !validRoot(root) || (importing && !preview)}
            onChange={e => agree(e.target.checked)} />
          {importing ? '我已核对清单，授权将这些文件导入本环境。' : '我授权将此目录的文件清单和内容读取到当前网页。'}
        </label>
        <button type="button" className="outline" disabled={!canSubmit} onClick={() => void transfer()}>
          {importing ? <><Upload size={15} />确认导入项目</> : <><FolderOpen size={15} />读取并预览项目</>}
        </button>
      </>}
    </div>
  )
}

export function ProjectTransfer({ environmentId }: { environmentId: string }) {
  const [open, toggle] = useState(false)
  const [importing, change] = useState(true)
  return (
    <details className="vm-transfer" onToggle={event => toggle(event.currentTarget.open)}>
      <summary>导入或导出项目目录</summary>
      {open && <>
        <p>请先结束此环境内的任务和终端。{limits}</p>
        <small>忽略空目录、隐藏项和 __pycache__、node_modules、target、dist、build、venv 目录。请选择不含凭据的项目。</small>
        <div className="choices">
          <label><input type="radio" name="directory" checked={importing} onChange={() => change(true)} />导入目录</label>
          <label><input type="radio" name="directory" checked={!importing} onChange={() => change(false)} />导出目录</label>
        </div>
        <DirectoryForm key={String(importing)} environmentId={environmentId} importing={importing} />
      </>}
    </details>
  )
}
