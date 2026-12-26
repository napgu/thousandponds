import { dispatch } from './transport'
import { useUpdates } from './updates'
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import {
  describe,
  type ID,
  type Assistant,
  type Cli,
  type CodexMode,
  type CodexSource,
  type Project,
  type ProjectApproval,
  type Snapshot,
  type Write,
} from './ipc'

export type View =
  | { name: 'home' }
  | { name: 'providers' }
  | { name: 'assistant'; id: ID; session?: ID | null }
  | { name: 'process'; id: number; taskId: ID; startedAt: number }
  | { name: 'tasks'; id?: ID; owner?: ID }
  | { name: 'memories'; owner?: ID; pending?: boolean }

export type Modal =
  | { name: 'connect' }
  | { name: 'provider'; id?: ID }
  | { name: 'create'; parent: ID | null }
  | { name: 'profile' | 'service' | 'environment'; id: ID }
  | { name: 'record'; owner?: ID }
  | { name: 'settings' }
  | { name: 'processes' }
  | { name: 'trust'; project: Project; select: (project: Project) => void }
  | { name: 'project'; project: Project; command: Extract<Write, { op: 'submit' }>; then: (id: ID | null) => void }
  | { name: 'review'; approval: ProjectApproval }
  | { name: 'preapproval'; treeId: ID }
  | {
      name: 'interactive'
      environmentId?: ID
      backend?: Cli
      project?: Project
      mode?: 'login' | 'api'
      source?: CodexSource
      codexMode?: CodexMode
    }
  | {
      name: 'confirm'
      title: string
      detail: string
      label: string
      command: Write
      danger?: boolean
      then?: () => void
    }

// Older snapshots and isolated fixtures only have origin-local preferences.
type Preferences = { ctrlToSend: boolean; defaultDelegation: boolean }
const preferenceKey = 'thousandponds.preferences.v1'
function loadPreferences(): Preferences {
  try {
    const stored = JSON.parse(localStorage.getItem(preferenceKey) ?? '{}')
    return { ctrlToSend: stored.ctrlToSend === true, defaultDelegation: stored.defaultDelegation !== false }
  } catch {
    return { ctrlToSend: false, defaultDelegation: true }
  }
}

// Only route identifiers enter history. Never persist prompts, authorizations,
// names, project paths, search terms or keys. Read the data from the new snapshot.
function initialView(): View {
  const key = window.history.state
  if (key?.name === 'process' && Number.isSafeInteger(key.id) &&
    typeof key.taskId === 'string' && Number.isSafeInteger(key.startedAt)) {
    return { name: 'process', id: key.id, taskId: key.taskId, startedAt: key.startedAt }
  }
  if (key) {
    const id = typeof key.id === 'string' ? key.id : undefined
    const owner = typeof key.owner === 'string' ? key.owner : undefined
    if (key.name === 'assistant' && id) {
      const session = typeof key.session === 'string' || key.session === null ? key.session : undefined
      return { name: 'assistant', id, session }
    }
    if (key.name === 'tasks') return { name: 'tasks', id, owner }
    if (key.name === 'memories') return { name: 'memories', owner, pending: key.pending === true }
    if (key.name === 'providers') return { name: 'providers' }
  }
  return { name: 'home' }
}

export function usePonds() {
  const [view, navigate] = useState<View>(initialView)
  const [modal, setModal] = useState<Modal | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [offline, setOffline] = useState('')
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const installed = snapshot?.webFeatures?.installed === true
  const updater = useUpdates(installed && modal?.name === 'settings')
  const [localPreferences, setLocalPreferences] = useState(loadPreferences)
  const [savingPreferences, setSavingPreferences] = useState<Preferences | null>(null)
  const preferences = savingPreferences ?? snapshot?.webPreferences ?? localPreferences
  const preparation = snapshot?.environmentHost?.preparation
  const changingEnvironment = preparation === 'preparing' || preparation === 'cancelling' ||
    snapshot?.environments?.some(env => env.state === 'starting' || env.state === 'stopping')
  const pollingMs = snapshot?.codexProcesses.some((p) => p.endedAt === null) || snapshot?.tasks.some((task) =>
    task.status === 'queued' || task.status === 'running' || task.status === 'waiting',
  ) ? 300 : changingEnvironment ? 1000 : 2500
  const lock = useRef(false)
  const terminalClose = useRef<(() => boolean) | null>(null)
  const polling = useRef<Promise<void> | null>(null)

  function changePreferences(change: Partial<Preferences>) {
    const next = { ...preferences, ...change }
    if (snapshot?.webPreferences) {
      if (lock.current || offline) return
      // A new local port is a different browser origin. Persist with the executor.
      setSavingPreferences(next)
      void write({ op: 'set_web_preferences', ctrlToSend: next.ctrlToSend, defaultDelegation: next.defaultDelegation }, '')
        .finally(() => setSavingPreferences(null))
      return
    }
    setLocalPreferences(next)
    try {
      localStorage.setItem(preferenceKey, JSON.stringify(next))
      setError('')
    } catch {
      setError('无法保存偏好设置，本次修改仅在当前窗口有效。')
    }
  }

  const refresh = useCallback(() => {
    if (polling.current) return polling.current
    polling.current = dispatch({ op: 'snapshot' })
      .then((reply) => {
        if (!reply.ok) setOffline(reply.error)
        else if ('snapshot' in reply && Array.isArray(reply.snapshot?.codexProcesses)) {
          setSnapshot(reply.snapshot)
          setOffline('')
        } else setOffline('后台未返回兼容的水域数据。请确认网页服务和执行端使用相同版本。')
      })
      .catch(() => setOffline('无法连接本机后台。页面会自动重试。若网页服务已重启，请从启动器重新打开网页，或使用独立服务的新链接。'))
      .finally(() => {
        polling.current = null
      })
    return polling.current
  }, [])

  useEffect(() => {
    const sync = () => {
      if (!lock.current && !document.hidden) void refresh()
    }
    sync()
    const timer = window.setInterval(sync, pollingMs)
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('focus', sync)
    window.addEventListener('online', sync)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('focus', sync)
      window.removeEventListener('online', sync)
    }
  }, [refresh, pollingMs])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 3200)
    return () => window.clearTimeout(timer)
  }, [notice])

  function show(next: Modal | null) {
    // A preferences write refreshes the snapshot but never changes the view
    // or opens a dialog. Allow dismissal while retaining the mutation lock.
    const dismissPreferences = !next && modal?.name === 'settings' && savingPreferences
    if (lock.current && !dismissPreferences) return
    // The dialog's X, Escape and browser back should offer the same confirmation
    // as the terminal's own stop button while an interactive process is running.
    if (!next && modal?.name === 'interactive' && terminalClose.current && !terminalClose.current()) return
    setError('')
    if (!next && modal?.name === 'trust') {
      // Finish cancellation before exposing the draft again. A stale ID or
      // disconnected executor must not trap the user in the trust prompt.
      void write({ op: 'cancel_project_trust', projectId: modal.project.id }, '')
        .finally(() => setModal(null))
      return
    }
    setModal(next)
  }
  function go(next: View) {
    if (lock.current) return
    setError('')
    setModal(null)
    try {
      if (JSON.stringify(next) !== JSON.stringify(initialView())) window.history.pushState(next, '')
    } catch {
      // Navigation still works in memory when history writes are restricted.
    }
    navigate(next)
  }

  useEffect(() => {
    // A session selected in the workspace can differ from the original link.
    const current = initialView()
    function restore() {
      // Never restore an approval or change the target of an in-flight operation.
      if (lock.current || modal) {
        try { history.pushState(current, '') } catch { /* History may be unavailable. */ }
        if (!lock.current) show(null)
        return
      }
      setError('')
      setNotice('')
      navigate(initialView())
    }
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [view, modal, busy])
  async function pickProject(select: (project: Project) => void, previousProjectId?: ID) {
    if (lock.current || offline) return
    lock.current = true
    setBusy(true)
    setError('')
    let picked: Project | undefined
    try {
      const request = { op: 'pick_project', ...(previousProjectId && { previousProjectId }) } as const
      const reply = await dispatch(request)
      if (!reply.ok) setError(reply.error)
      else if (!('project' in reply)) throw Error()
      else if (reply.project !== null) {
        const { id, path, paths, pendingTrust } = reply.project
        if (typeof id !== 'string' || !id || !path || !Array.isArray(paths) || paths[0] !== path ||
          paths.some((p) => typeof p !== 'string' || !p) ||
          !Array.isArray(pendingTrust) || pendingTrust.some((p) => !paths.includes(p))) throw Error()
        if (pendingTrust.length) setModal({ name: 'trust', project: reply.project, select })
        else picked = reply.project
      }
    } catch {
      setError('无法确认项目目录，请重新选择。')
    } finally {
      lock.current = false
      setBusy(false)
    }
    // Like the trust confirmation path, allow the callback to open a dialog.
    if (picked) select(picked)
  }
  async function write(request: Write, message: string, done?: (id: ID | null) => void) {
    if (lock.current || offline) return
    lock.current = true
    setBusy(true)
    setNotice('')
    setError('')
    let id: ID | null
    const environmentChange = request.op === 'prepare_environment_image' || request.op === 'cancel_environment_image' ||
      request.op === 'start_environment' || request.op === 'stop_environment' ||
      request.op === 'import_environment' || request.op === 'import_environment_project' ||
      request.op === 'configure_environment'
    try {
      // Drain the previous read before the mutation, and never retry a write on transport failure.
      if (polling.current) await polling.current
      const reply = await dispatch(request)
      if (!reply.ok) {
        setError(reply.error)
        return
      }
      if (!('id' in reply)) {
        if (!environmentChange && request.op !== 'delete_environment') throw Error()
        id = null
      } else {
        if ((request.op === 'open_interactive' && reply.id !== null) ||
          (request.op === 'confirm_project_trust' && reply.id !== request.projectId)) throw Error()
        id = reply.id
      }
      await refresh()
    } catch {
      setError(
        request.op === 'open_interactive'
          ? '未收到启动回执。请先检查是否已有终端窗口，避免重复打开。'
          : '未收到操作回执。请先查看最新记录，确认结果后再操作。',
      )
      await refresh()
      return
    } finally {
      lock.current = false
      setBusy(false)
    }
    // Keep the settings sheet and its scroll position after inline changes.
    if (request.op === 'set_web_preferences') return
    if (request.op === 'create_environment' || environmentChange) {
      done?.(id)
      return
    }
    setModal(null)
    setNotice(message)
    done?.(id)
  }

  const active = snapshot?.assistants.filter((a) => a.deletedAt === null) ?? []
  const byId = new Map(snapshot?.assistants.map((a) => [a.id, a]))
  function who(id: ID | null) {
    if (!id) return '我'
    const a = byId.get(id)
    return a ? describe(a) : id
  }
  function serviceOf(assistant: Assistant) {
    return snapshot?.services.find((s) => s.id === assistant.serviceId)
  }
  return {
    view,
    modal,
    updater,
    installed,
    preferences,
    savingPreferences: !!savingPreferences,
    changePreferences,
    show,
    go,
    snapshot,
    offline,
    refresh,
    notice,
    error,
    setError,
    busy: busy || !!offline,
    terminalClose,
    pickProject,
    write,
    active,
    byId,
    who,
    serviceOf,
  }
}

type Context = ReturnType<typeof usePonds> & { snapshot: Snapshot }
export const AppState = createContext<Context | null>(null)
export const useApp = () => useContext(AppState)!
