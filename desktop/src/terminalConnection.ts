import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { closeTerminal, dispatch } from './transport'
import type { TerminalRequest } from './terminalProtocol'

export type TerminalState = 'connecting' | 'connected' | 'offline' | 'ended'

type Events = {
  state: (value: TerminalState, message: string) => void
  warn: (message: string) => void
  paused: (message: string) => void
  leave: () => void
}

const maxInput = 16 * 1024
const maxOutput = 64 * 1024

// One reader and at most one pending write. Never resend an input, approval
// keystroke or stop after a lost receipt, even across an executor reconnect.
export function connectTerminal(host: HTMLElement, sessionId: string, events: Events) {
  const term = new Terminal({
    fontFamily: 'Consolas, "DejaVu Sans Mono", monospace', fontSize: 14, lineHeight: 1.2,
    theme: { background: '#102926', foreground: '#eaf5ee', cursor: '#98ead9' },
    minimumContrastRatio: 4.5, scrollback: 2000, logLevel: 'off',
    disableStdin: true, altClickMovesCursor: false,
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  // Avoid opening hyperlinks or sharing clipboard/title via escape sequences.
  for (const code of [0, 1, 2, 8, 52]) term.parser.registerOscHandler(code, () => true)

  // Nonce only the styles xterm created before receiving any terminal bytes.
  // Never relax style-src or install a document-wide mutation observer.
  const mount = document.createElement('div')
  term.open(mount)
  const nonce = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce
  if (nonce) mount.querySelectorAll('style').forEach((style) => { style.nonce = nonce })
  host.replaceChildren(...mount.childNodes)
  const textarea = term.textarea!
  textarea.setAttribute('aria-label', '原版终端输入')
  textarea.setAttribute('aria-describedby', 'terminal-help')
  textarea.autocomplete = 'off'
  term.attachCustomKeyEventHandler((event) => {
    if (event.key === 'F6') {
      event.preventDefault()
      if (event.type === 'keydown') events.leave()
      return false
    }
    if (event.key === 'Escape' && !event.isComposing) event.preventDefault()
    // Ctrl+C copies selected text. Without a selection the CLI receives SIGINT.
    return !(event.ctrlKey && event.key.toLowerCase() === 'c' && term.hasSelection())
  })
  function paste(event: ClipboardEvent) {
    const text = event.clipboardData?.getData('text/plain') ?? ''
    if (!/[\u0000-\u001f\u007f-\u009f]/.test(text)) return
    event.preventDefault()
    event.stopPropagation()
    events.warn('粘贴内容含换行或控制字符，已拦截。请逐行粘贴并自行按 Enter 确认。')
  }
  host.addEventListener('paste', paste, true)

  let disposed = false
  let cursor = 0
  let failures = 0
  let timer = 0
  let online = false
  let paused = false
  let writing = false
  let queue = ''
  let dimensions = ''
  function pause(reason: string) {
    paused = true
    term.options.disableStdin = true
    queue = ''
    events.paused(reason)
  }

  async function flush() {
    if (disposed || writing || paused || !online) return
    const { cols, rows } = term
    const size = cols + 'x' + rows
    if (!queue && dimensions === size) return
    const request: TerminalRequest = queue
      ? { op: 'terminal_write', sessionId, data: btoa(queue) }
      : { op: 'terminal_resize', sessionId, cols, rows }
    queue = ''
    writing = true
    try {
      const reply = await dispatch(request)
      if (disposed) return
      if (!reply.ok) throw Error()
      if (request.op === 'terminal_resize') dimensions = size
    } catch {
      if (!disposed) pause('未确认上次输入或窗口调整是否生效。已停止发送并清空待发按键，请核对终端后恢复。')
    } finally {
      writing = false
      if (!disposed) void flush()
    }
  }

  function send(bytes: string) {
    if (!online || paused || disposed) return
    if (queue.length + bytes.length > maxInput) {
      pause('待发输入过长，已清空。请确认终端内容，恢复后分段输入。')
      return
    }
    queue += bytes
    void flush()
  }
  term.onData((value) => {
    const bytes = new TextEncoder().encode(value)
    if (bytes.length > maxInput) events.warn('单次输入超过 16 KiB，已拦截。请分段输入。')
    else send(String.fromCharCode(...bytes))
  })
  term.onBinary(send)

  function resize() {
    const size = fit.proposeDimensions()
    // During dialog teardown the host may no longer have a computed height.
    // Fit can report NaN, which xterm rejects even after clamping.
    if (!size || !Number.isSafeInteger(size.cols) || !Number.isSafeInteger(size.rows)) return
    term.resize(Math.max(20, Math.min(300, size.cols)), Math.max(5, Math.min(100, size.rows)))
    void flush()
  }
  const observer = new ResizeObserver(resize)
  observer.observe(host)
  resize()
  term.focus()

  async function read() {
    try {
      const reply = await dispatch({ op: 'terminal_read', sessionId, cursor })
      if (disposed) return
      if (!reply.ok || !('nextCursor' in reply)) throw Error()
      const { data, nextCursor: next, truncated = false, exited } = reply
      if (!Number.isSafeInteger(next) || next < cursor || typeof data !== 'string' ||
          data.length > Math.ceil(maxOutput / 3) * 4 || (data && next === cursor) ||
          typeof truncated !== 'boolean' || typeof exited !== 'boolean') throw Error()
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
      if (bytes.length > maxOutput) throw Error()
      if (truncated) {
        term.reset()
        pause('较早的终端内容已超出缓存。请先核对当前界面，必要时退出并重新启动。')
      }
      if (!exited && !online) {
        online = true
        failures = 0
        events.state('connected', '已连接')
        term.options.disableStdin = paused
        void flush()
      }
      if (exited) {
        online = false
        queue = ''
        term.options.disableStdin = true
      }
      // Commit the cursor only after the emulator has parsed the whole chunk.
      if (bytes.length) await new Promise<void>((resolve) => term.write(bytes, resolve))
      if (disposed) return
      cursor = next
      if (exited) {
        events.state('ended', '已结束')
        if (!await closeTerminal(sessionId) && !disposed) events.warn('未收到会话清理回执。请在本机核对。')
        return
      }
      timer = window.setTimeout(read, bytes.length ? 0 : 100)
    } catch {
      if (disposed) return
      online = false
      term.options.disableStdin = true
      if (queue || writing) pause('连接中断，已清空待发输入。重连后请先核对终端。')
      events.state('offline', '连接中断，正在重连。执行端重启后需重新打开。')
      timer = window.setTimeout(read, Math.min(5000, 500 * 2 ** failures++))
    }
  }
  void read()

  return {
    resume() {
      if (!online || writing) return
      paused = false
      events.paused('')
      term.options.disableStdin = false
      term.focus()
      void flush()
    },
    screenReader(value: boolean) {
      term.options.screenReaderMode = value
      term.focus()
    },
    dispose() {
      disposed = true
      queue = ''
      window.clearTimeout(timer)
      observer.disconnect()
      host.removeEventListener('paste', paste, true)
      term.dispose()
      host.replaceChildren()
      void closeTerminal(sessionId)
    },
  }
}
