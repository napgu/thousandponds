import { version as codexVersion } from '../../scripts/codex.json'
export type ID = string
export type Cli = 'codex' | 'claude' | 'opencode'
export type CodexSource = 'bundled' | 'local'
export type EnvironmentSpec = {
  accelerator: 'kvm' | 'whpx' | 'tcg'
  cpus: number
  memoryMib: number
  diskGib: number
  template: 'debian13' | 'debian13-shell'
}
export type Environment = EnvironmentSpec & {
  id: ID
  assistantId: ID
  state: 'starting' | 'running' | 'stopping' | 'stopped' | 'error'
  error?: string | null
  pid?: number | null
  cpuMs?: number | null
  residentMib?: number | null
  codexSource?: CodexSource | null
}
export type EnvironmentHost = {
  platform: 'linux' | 'windows' | 'unsupported'
  qemu: boolean
  image: boolean
  hardware: boolean
  detail: string
  preparation?: 'idle' | 'preparing' | 'error' | 'ready' | 'external' | 'cancelling'
  preparationError?: string | null
  python?: boolean
}
export type EnvironmentFile = { path: string; content: string }
type EnvironmentRequest =
  | { op: 'prepare_environment_image'; confirmed: true }
  | { op: 'cancel_environment_image' }
  | ({ op: 'create_environment'; assistantId: ID; confirmed: true; trustedTest?: true } & EnvironmentSpec)
  | ({ op: 'configure_environment'; environmentId: ID; confirmed: true; trustedTest?: true }
    & Pick<EnvironmentSpec, 'accelerator' | 'cpus' | 'memoryMib'>)
  | { op: 'start_environment' | 'stop_environment'; environmentId: ID }
  | { op: 'delete_environment'; environmentId: ID; confirmId: string }
  | { op: 'import_environment'; environmentId: ID; path: string; content: string; authorized: true }
  | { op: 'export_environment'; environmentId: ID; path: string; authorized: true }
  | { op: 'import_environment_project'; environmentId: ID; path: string; files: EnvironmentFile[]; authorized: true }
  | { op: 'export_environment_project'; environmentId: ID; path: string; authorized: true }
export const codexModes = { auto_review: '自动审核', manual: '手动审批', full_access: 'Full Access' }
export type CodexMode = keyof typeof codexModes
export type Project = {
  id: ID
  environmentId?: ID
  path: string
  paths: string[]
  pendingTrust: string[]
  terminalFullAccess?: boolean
  directoryAccess?: { path: string; enter: boolean | null; list: boolean | null; create: boolean | null }[]
}
export type Preapproval = { writePaths: string[]; commands: string[]; minutes: number }
export type ActiveGrant = Omit<Preapproval, 'minutes'> & { treeId: ID; path: string; expiresAt: number }
export type ProjectApproval = {
  // Older project-only snapshots have no routing metadata.
  kind?: 'project' | 'question'
  rootId?: ID
  treeId?: ID
  sessionId?: ID | null
  expiresAt?: number
  risk?: string
  policy?: string
  reviews?: { assistantId: ID; advice: string; source: 'assistant' | 'policy' }[]
  id: ID
  taskId: ID
  path: string
  action: string
  detail: string
  before?: string | null
  after?: string
}
export type ReviewHistory = Pick<ProjectApproval,
  'id' | 'kind' | 'taskId' | 'treeId' | 'rootId' | 'action' | 'policy' | 'risk' | 'reviews'
> & { outcome: string }
export type CodexProcess = {
  environmentId?: ID | null
  cliVersion?: string | null
  projectRootCount?: number | null
  id: number
  taskId: ID
  source: CodexSource
  pid: number | null
  startedAt: number
  endedAt: number | null
  exitCode: number | null
  status: 'starting' | 'running' | 'succeeded' | 'waiting' | 'failed' | 'interrupted' | 'cancelled'
  reason: string | null
}
export type ConnectionMode = 'login' | 'api'
export type CredentialRequest = {
  op: 'linux_credential_status' | 'install_linux_credentials' | 'activate_linux_credentials'
}
export type CredentialStatus = {
  tool: 'ready' | 'missing' | 'unsafe'
  service: 'ready' | 'missing' | 'inactive' | 'locked' | 'denied' | 'unavailable' | 'unconfigured' | 'no_session'
  installer: 'apt' | 'unsupported' | 'unavailable' | 'restricted'
  packages: ('libsecret-tools' | 'gnome-keyring')[]
  message: string | null
}
export type UpdateChannel = 'stable' | 'preview'
export type UpdateRequest =
  | { op: 'update_status' }
  | { op: 'set_update_channel'; channel: UpdateChannel }
  | { op: 'check_update' }
  | { op: 'install_update'; version: string; channel: UpdateChannel; authorized: true }
  | { op: 'open_releases' }
export type UpdateStatus = {
  currentVersion: string
  channel: UpdateChannel
  availability: 'ready' | 'unconfigured' | 'unsupported' | 'not_installed' | 'linux_manual' | 'appimage_unavailable'
  phase: 'idle' | 'checking' | 'available' | 'current' | 'ahead' | 'downloading' | 'installing' | 'failed'
  candidate: { version: string; notes: string; size: number } | null
  downloaded: number
  message: string | null
}

export const protocols = {
  openai: 'OpenAI Responses',
  openai_chat: 'OpenAI Chat Completions',
  claude: 'Claude Messages',
}
export type Protocol = keyof typeof protocols
export type Provider = {
  id: ID
  name: string
  protocol: Protocol
  url: string
  models: string[]
  customModels: string[]
  defaultModel: string
  isDefault: boolean
}
export type Binding = { providerId: ID; model: string; allowDelegation: boolean }

export type ConnectRequest =
  | { op: 'start_connect' }
  | { op: 'connect_status'; connectionId: ID }
  | { op: 'cancel_connect'; connectionId: ID }

type TerminalRequest = import('./terminalProtocol').TerminalRequest
type TerminalReply = import('./terminalProtocol').TerminalReply

export type Command =
  | EnvironmentRequest
  | TerminalRequest
  | UpdateRequest
  | CredentialRequest
  | ConnectRequest
  | { op: 'save_connect'; connectionId: ID; name: string; defaultModel: string }
  | { op: 'snapshot' }
  | { op: 'set_web_preferences'; ctrlToSend: boolean; defaultDelegation: boolean }
  | { op: 'pick_project'; previousProjectId?: ID }
  | { op: 'confirm_project_trust' | 'cancel_project_trust'; projectId: ID }
  | { op: 'revoke_project_trust'; id: ID }
  | { op: 'review_project'; id: ID; approved: boolean }
  | { op: 'answer_question'; id: ID; answer: string }
  | { op: 'revoke_preapproval'; treeId: ID }
  | { op: 'open_interactive'; backend: Cli; mode: ConnectionMode; authorized: true }
  | ({ op: 'create_assistant'; parentId: ID | null; name: string; deletable: boolean } & Partial<Binding>)
  | { op: 'set_deletable'; id: ID; deletable: boolean }
  | { op: 'delete_assistant'; id: ID }
  | { op: 'fetch_models'; id: ID | null; protocol: Protocol; url: string; apiKey: string }
  | ({ op: 'save_provider'; id: ID | null; apiKey: string } & Omit<Provider, 'id'>)
  | { op: 'set_default_provider'; id: ID }
  | { op: 'delete_provider'; id: ID }
  | ({ op: 'bind_provider'; assistantId: ID } & Binding)
  | { op: 'bind_service'; assistantId: ID; serviceId: ID | null }
  | {
      op: 'submit'
      environmentId?: ID
      assistantId: ID
      serviceId: ID
      authorized: true
      sessionId: ID | null
      prompt: string
      codexMode: CodexMode
      assistantInteraction: boolean
      fullAccessConfirmed?: true
      recursive?: boolean
      projectId?: ID
      projectAuthorized?: true
      autonomous?: boolean
      preapproval?: Preapproval
    }
  | {
      op: 'submit_cli'
      assistantId: ID
      backend: Cli
      model: string
      prompt: string
      apiKey: string
      authorized: true
    }
  | { op: 'cancel'; taskId: ID }
  | { op: 'retry'; taskId: ID }
  | { op: 'add_memory'; assistantId: ID; body: string; environmentId?: ID }
  | { op: 'review_memory'; id: ID; state: 'retained' | 'retired' }
  | { op: 'delete_memory'; id: ID }
  | { op: 'set_codex_source'; source: CodexSource }
  | { op: 'set_autostart'; enabled: boolean }

export type Reply =
  | TerminalReply
  | { ok: true; content: string }
  | { ok: true; files: EnvironmentFile[]; data: string }
  | { ok: true; connectionId: ID; redirectOrigin: string }
  | { ok: true; connectModels: string[] | null }
  | { ok: true; models: string[] }
  | { ok: true; project: Project | null }
  | { ok: true; update: UpdateStatus }
  | { ok: true; credentials: CredentialStatus }
  | { ok: true; snapshot: Snapshot } // 仅 snapshot
  | { ok: true; id: ID | null } // 写操作返回新建 ID，其他 null
  | { ok: false; error: string } // 可读中文。IPC 连接中断也可能 reject，不自动补发写操作

export type Snapshot = {
  environments?: Environment[]
  environmentHost?: EnvironmentHost
  codexVersion?: string
  webPreferences?: { ctrlToSend: boolean; defaultDelegation: boolean }
  webFeatures?: {
    installed: boolean
    nativeTerminal: boolean
    terminal: boolean
    fullAccess: boolean
    projectPicker: boolean
  }
  codexSource: CodexSource
  codexProcesses: CodexProcess[]
  trustedProjects: { id: ID; path: string }[]
  projectApprovals?: ProjectApproval[]
  preapprovals?: ActiveGrant[]
  reviewHistory?: ReviewHistory[]
  live?: Record<ID, string>
  providers: Provider[]
  assistants: {
    id: ID
    rootId: ID
    parentId: ID | null
    creatorId: ID | null
    name: string
    deletable: boolean
    serviceId: ID | null
    createdAt: number
    deletedAt: number | null
  }[]
  services: {
    id: ID
    providerId: ID | null
    protocol: Protocol
    rootId: ID
    url: string
    model: string
    allowDelegation: boolean
    configured: boolean
    createdAt: number
  }[]
  sessions: { id: ID; assistantId: ID; serviceId: ID; createdAt: number; environmentId?: ID | null }[]
  tasks: {
    id: ID
    environmentId?: ID | null
    rootId: ID
    assistantId: ID
    initiatorId: ID | null
    parentId: ID | null
    sessionId: ID | null
    serviceId: ID | null
    backend: 'responses' | Cli
    phase?: 'standard' | 'planning' | 'leaf' | 'summarizing' // Older snapshots have no recursive phase.
    project?: boolean
    codexMode?: CodexMode | 'legacy'
    assistantInteraction?: boolean
    autonomous?: boolean
    prompt: string
    status: 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
    result: string | null
    createdAt: number
    updatedAt: number
  }[]
  memories: {
    id: ID
    assistantId: ID
    environmentId?: ID | null
    taskId: ID | null
    body: string
    state: 'pending' | 'retained' | 'retired'
    createdAt: number
    confirmedAt: number | null
  }[]
  events: { seq: number; taskId: ID; assistantId: ID; kind: string; detail: string; createdAt: number }[]
  workerRunning: boolean
  autostart: boolean | null // null 表示不可查询
  cliTextSupported: boolean
  keychainSupported: boolean // 平台支持，锁定或授权失败在实际配置/执行时报错
  linuxCredentials?: boolean
}

export type Assistant = Snapshot['assistants'][number]
export type Service = Snapshot['services'][number]
export type Memory = Snapshot['memories'][number]
export type Task = Snapshot['tasks'][number]
export type Write = Exclude<Command, {
  op: 'snapshot' | 'fetch_models' | 'pick_project' | 'export_environment' | 'export_environment_project'
} | UpdateRequest | CredentialRequest | ConnectRequest | TerminalRequest>

export const codexNames = { bundled: '内置 Codex', local: '本机 Codex' }
export const agentEngine = (source: CodexSource) => codexNames[source] + ' ' + codexVersion
export const clients = {
  codex: { name: 'Codex', protocol: 'Responses' },
  claude: { name: 'Claude Code', protocol: 'Messages' },
  opencode: { name: 'OpenCode', protocol: 'Chat Completions' },
} satisfies Record<Cli, { name: string; protocol: string }>
export const tools = {
  responses: '模型服务',
  codex: clients.codex.name + ' CLI',
  claude: clients.claude.name + ' CLI',
  opencode: clients.opencode.name + ' CLI',
}
export const states = {
  queued: '排队中',
  running: '执行中',
  waiting: '等待下级',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
}
export const phases = {
  standard: '普通任务',
  planning: '评估拆分',
  leaf: '叶子执行',
  summarizing: '协调汇总',
}
export const memoryStates = { pending: '待确认', retained: '已保留', retired: '已弃用' }
export const unfinished = (task: Task) =>
  ['queued', 'running', 'waiting', 'interrupted'].includes(task.status)
export const dateTime = (ms: number) =>
  new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(ms)
export const shortId = (id: ID) => id.slice(-8)
export const executionPlace = (id?: ID | null) => id ? '专属环境 · ' + shortId(id) : '本机'
export const environmentOf = (snapshot: Snapshot, assistantId: ID) =>
  snapshot.environments?.find((env) => env.assistantId === assistantId)
export const vmStates = { starting: '启动中', running: '运行中', stopping: '停止中', stopped: '已停止', error: '启动异常' }
export const describe = (a: Assistant) =>
  `${a.name}${a.deletedAt !== null ? '（已删除）' : ''} · ${shortId(a.id)}`
