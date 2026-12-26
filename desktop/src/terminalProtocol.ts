import type { Cli, CodexMode, CodexSource, ConnectionMode, ID } from './ipc'

export type TerminalSession = {
  sessionId: ID
  backend: Cli | 'shell'
  mode: ConnectionMode
  paths: string[]
  environmentId?: ID
}
type TerminalSize = { cols: number; rows: number }

export type TerminalRequest =
  | ({
      op: 'terminal_open'
      backend: Cli | 'shell'
      environmentId?: ID
      assistantId?: ID
      serviceId?: ID
      mode: ConnectionMode
      source: CodexSource
      projectId: ID
      authorized: true
      codexMode?: CodexMode
      fullAccessConfirmed?: true
    } & TerminalSize)
  | { op: 'terminal_read'; sessionId: ID; cursor: number }
  | { op: 'terminal_write'; sessionId: ID; data: string }
  | ({ op: 'terminal_resize'; sessionId: ID } & TerminalSize)
  | { op: 'terminal_close'; sessionId: ID }

// PTY chunks may split any UTF-8 character or escape sequence. Transport raw
// bytes as standard base64. Write, resize and close acknowledge only ok:true.
export type TerminalReply =
  | { ok: true }
  | { ok: true; sessionId: ID }
  | { ok: true; data: string; nextCursor: number; exited: boolean; truncated?: boolean }
