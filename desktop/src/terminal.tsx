import { useEffect, useRef, useState } from 'react'
import { SquareTerminal } from 'lucide-react'
import { clients, executionPlace } from './ipc'
import { visiblePath } from './project'
import { useApp } from './state'
import { closeTerminal } from './transport'
import { connectTerminal, type TerminalState } from './terminalConnection'
import type { TerminalSession } from './terminalProtocol'
import '@xterm/xterm/css/xterm.css'
import './terminal.css'

// Each native picker result remounts the form. Focus the new authorization
// target, and let an in-flight open dispose its PTY if the form has closed.
export function useTerminalLaunch(selected: boolean) {
  const pending = useRef(false)
  const projectSummary = useRef<HTMLElement>(null)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    if (selected) {
      projectSummary.current?.focus({ preventScroll: true })
      projectSummary.current?.scrollIntoView({ block: 'start' })
    }
    return () => { mounted.current = false }
  }, [selected])
  return { mounted, pending, projectSummary }
}

export function LiveTerminal({ session }: { session: TerminalSession }) {
  const { show, terminalClose } = useApp()
  const [state, setState] = useState<TerminalState>('connecting')
  const [status, setStatus] = useState('正在连接…')
  const [reading, setReading] = useState(false)
  const [warning, warn] = useState('')
  const [pause, paused] = useState('')
  const [confirm, ask] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [unconfirmed, setUnconfirmed] = useState(false)
  const cancel = useRef<HTMLButtonElement>(null)
  const screenReader = useRef<HTMLInputElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const connection = useRef<ReturnType<typeof connectTerminal> | null>(null)

  useEffect(() => {
    const terminal = connectTerminal(host.current!, session.sessionId, {
      state(value, message) { setState(value); setStatus(message) },
      paused, warn, leave() { screenReader.current?.focus() },
    })
    connection.current = terminal
    return () => {
      terminal.dispose()
      connection.current = null
    }
  }, [session.sessionId])

  // The dialog's X, Esc outside the PTY and browser Back share the same
  // confirmation as the footer. A failed close must not trap the user here.
  useEffect(() => {
    terminalClose.current = () => {
      if (state === 'ended' || unconfirmed) return true
      if (!stopping) ask(true)
      return false
    }
    return () => { terminalClose.current = null }
  }, [state, stopping, unconfirmed, terminalClose])
  useEffect(() => { if (confirm) cancel.current?.focus() }, [confirm])

  async function stop() {
    if (stopping || !confirm) return
    ask(false)
    setStopping(true)
    warn('')
    if (await closeTerminal(session.sessionId)) {
      terminalClose.current = null
      show(null)
    } else {
      warn('没有收到结束回执，请先在本机检查终端是否仍在运行。可点右上角关闭窗口。')
      setUnconfirmed(true)
      setStopping(false)
    }
  }

  return (
    <section className="terminal-live">
      <header>
        <h2 id="terminal-title"><SquareTerminal size={20} />
          {session.backend === 'shell' ? 'Shell' : clients[session.backend].name} · {session.environmentId
            ? executionPlace(session.environmentId)
            : session.mode === 'api' ? '独立 API' : '保留登录'}
        </h2>
        <span className={'badge ' + (state === 'connected' ? 'succeeded' : 'waiting')} role="status">{status}</span>
      </header>
      <bdi dir="ltr">{visiblePath(session.paths[0])}
        {session.paths.length > 1 && <small> · 另有 {session.paths.length - 1} 个附加目录</small>}
      </bdi>
      <div className="terminal-surface"><div ref={host} /></div>
      <p id="terminal-help">F6 移出终端，Esc 发送到 CLI。关闭此窗口会结束交互，不影响助手任务。</p>
      {warning && <div className="warning" role="alert">{warning}
        <button className="text" onClick={() => warn('')}>知道了</button>
      </div>}
      {pause && state !== 'ended' && <div className="warning" role="alert">{pause}
        <button className="outline" disabled={state !== 'connected'} onClick={() => connection.current?.resume()}>恢复输入</button>
      </div>}
      <footer>
        <label className="check">
          <input ref={screenReader} type="checkbox" checked={reading} onChange={(event) => {
            setReading(event.target.checked)
            connection.current?.screenReader(event.target.checked)
          }} />
          读屏模式
        </label>
        {state === 'ended' ? <button className="outline push" onClick={() => show(null)}>完成</button>
          : (confirm ? <>
          <span className="push">未保存的工作可能丢失。</span>
          <button className="outline" ref={cancel} onClick={() => {
            ask(false)
            host.current?.querySelector('textarea')?.focus()
          }}>取消</button>
          <button className="danger" onClick={() => void stop()}>确认结束</button>
        </> : <button className="outline red push" disabled={stopping}
          onClick={() => ask(true)}>{stopping ? '正在结束…' : '结束终端'}</button>)}
      </footer>
    </section>
  )
}
