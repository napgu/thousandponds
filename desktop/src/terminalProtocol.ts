import type { Cli, CodexMode, CodexSource, ConnectionMode, ID } from './ipc'

export type TerminalSession = { sessionId: ID; backend: Cli; mode: ConnectionMode; path: string }
type TerminalSize = { cols: number; rows: number }

export type TerminalRequest =
  | ({
      op: 'terminal_open'
      backend: Cli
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
// bytes as standard base64. The ordinary write receipt covers other mutations.
export type TerminalReply =
  | { ok: true; sessionId: ID }
  | { ok: true; data: string; nextCursor: number; exited: boolean; truncated?: boolean }
