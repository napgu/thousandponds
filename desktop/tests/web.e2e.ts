import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { choose, combo, expectOptions } from './choices'

const metadata = execFileSync('cargo', ['metadata', '--locked', '--no-deps', '--format-version=1', '--manifest-path', '../Cargo.toml'])
const debug = join(JSON.parse(metadata.toString()).target_directory, 'debug')
const windows = process.platform === 'win32'
const ext = windows ? '.exe' : ''
const executor = process.env.PONDS_EXECUTOR_BIN ?? join(debug, 'thousandponds-executor' + ext)
const web = process.env.PONDS_WEB_BIN ?? join(debug, 'thousandponds-web' + ext)
const fixture = join(debug, 'examples', 'web_fixture' + ext)

function start(root: string, bin: string, ...args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_DATA_HOME: root, TMPDIR: root }
  if (bin === fixture && process.env.PONDS_VM_E2E === '1') {
    // The offline fixture does not contact a provider. Verify that nonempty
    // host-only values are actually absent in the guest's interactive shell.
    env.OPENAI_API_KEY = 'vm-host-canary-only'
    env.PONDS_TOKEN = 'vm-host-canary-only'
    env.SSH_AUTH_SOCK = join(root, 'no-agent.sock')
  }
  for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']) delete env[key]
  const child = spawn(bin, args, { env, windowsHide: true })
  const stderr = createInterface({ input: child.stderr })
  stderr.on('line', line => console.error(line))
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  return {
    closed,
    input: child.stdin,
    lines,
    async project(path: string) {
      // Wait until the console has accepted the selection before picking it.
      const reply = once(stderr, 'line')
      child.stdin.write('project ' + path + '\n')
      expect((await reply)[0]).toContain('已选择目录')
    },
    async link(renew = false) {
      if (renew) child.stdin.write('open\n')
      for (;;) {
        const line = await lines.next()
        if (line.done) throw Error('网页服务未输出本机入口')
        const url = line.value.match(/http:\/\/127\.0\.0\.1:\d+\/#ticket=[a-f0-9]+/)?.[0]
        if (url) return new URL(url)
      }
    },
    async stop(signal = false) {
      if (child.exitCode === null && child.signalCode === null) {
        if (signal) child.kill('SIGTERM')
        else child.stdin.write('quit\n')
      }
      expect(await closed).toBe(0)
    },
    async cleanup() {
      if (bin === fixture && env.PONDS_VM_E2E === '1' && child.exitCode === null && child.signalCode === null) {
        // An assertion can fail while both machines are active. Let their
        // supervisor shut down and reap its children before removing the profile.
        const timeout = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        }, 30_000)
        try {
          child.stdin.once('error', () => {}) // May already be exiting.
          child.stdin.end('quit\n')
          await closed
        } finally {
          clearTimeout(timeout)
        }
        return
      }
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    },
  }
}

type Services = {
  root: string
  profile: string
  run: (bin: string, ...args: string[]) => ReturnType<typeof start>
}
const test = base.extend<{ services: Services }>({
  services: async ({ page }, use) => {
    const root = mkdtempSync(join(tmpdir(), 'ponds-web-'))
    const processes: ReturnType<typeof start>[] = []
    const errors: string[] = []
    function watch(tab: Page) {
      // A new launcher ticket may point to a different local port.
      let origin: string | undefined
      tab.on('pageerror', e => errors.push(e.message))
      tab.on('request', req => {
        origin ??= new URL(req.url()).origin
        if (new URL(req.url()).origin !== origin) errors.push('存在非同源请求')
      })
    }
    watch(page)
    page.context().on('page', watch)
    try {
      await use({
        root, profile: join(root, 'profile'),
        run(bin, ...args) {
          const proc = start(root, bin, ...args)
          processes.push(proc)
          return proc
        },
      })
      expect(errors).toEqual([])
    } finally {
      await Promise.allSettled(processes.map(p => p.cleanup()))
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }
})

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function clickCommand(target: Locator, op: string) {
  // Closing a trust dialog can hide it before the executor acknowledges cancellation.
  const response = target.page().waitForResponse(r =>
    r.url().endsWith('/api/v1/commands') && r.request().postDataJSON().op === op)
  await target.click()
  const reply = await (await response).json()
  expect(reply.ok).toBe(true)
  return reply
}

async function login(page: Page, url: URL) {
  const session = page.waitForResponse(url.origin + '/api/v1/session')
  const document = await page.goto(url.href)
  // Reopening a ticket in the same document can be a fragment navigation.
  if (document) expect(document.headers()['content-security-policy']).toContain("connect-src 'self'")
  const { token } = await (await session).json()
  expect(!!token).toBe(true)
  expect(page.url()).toBe(url.origin + '/')
  expect(await page.evaluate(() => '__TAURI_INTERNALS__' in window)).toBe(false)
  return async (data: object, headers: Record<string, string> = {}) => {
    const op = 'op' in data && typeof data.op === 'string' && /^[a-z_]+$/.test(data.op) ? data.op : 'unknown'
    const project = op === 'import_environment_project' || op === 'export_environment_project'
    try {
      return await page.request.post(url.origin + '/api/v1/commands', {
        data, headers: { Origin: url.origin, Authorization: 'Bearer ' + token, ...headers },
        ...(project && { timeout: 60_000 }),
      })
    } catch {
      // Playwright's default exception includes the Authorization header.
      throw Error('本机测试请求未收到响应 · ' + op)
    }
  }
}

async function create(page: Page) {
  await button(page, '添加水系').click()
  await page.getByLabel('助手名称').fill('网页助手')
  await button(page, '创建助手').click()
  await expect(page.getByRole('heading', { name: '网页助手', exact: true })).toBeVisible()
}

function sharedProject(root: string) {
  const parent = join(root, 'shared')
  mkdirSync(parent)
  if (windows) execFileSync('icacls.exe', [parent, '/grant', '*S-1-5-32-545:(OI)(CI)(M)'])
  const plain = join(parent, 'web-project')
  const git = join(plain, 'git-project')
  mkdirSync(git, { recursive: true })
  execFileSync('git', ['init', '--quiet', git])
  for (const dir of [plain, git]) {
    if (!windows) chmodSync(dir, 0o777)
    else {
      // Assert a real, inherited write grant to BUILTIN\Users regardless of OS language.
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        $acl = [IO.Directory]::GetAccessControl([Environment]::CurrentDirectory)
        $rules = $acl.GetAccessRules($false,$true,[Security.Principal.SecurityIdentifier])
        if (!($rules | Where-Object {
          $_.IdentityReference.Value -eq 'S-1-5-32-545' -and $_.AccessControlType -eq 'Allow' -and
          ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::WriteData)
        })) { throw 'Expected inherited write access for Users' }
      `], { cwd: dir })
    }
  }
  const file = join(plain, 'main.js')
  writeFileSync(file, 'export default 17;\n', { flag: 'wx' })
  return { plain: realpathSync.native(plain), git: realpathSync.native(git), file }
}

const snapshot = { op: 'snapshot' }
test('无桌面启动、会话边界、单写者、断开重连与退出', async ({ page, services: { run, profile, root } }) => {
  const server = run(web, '--data-dir', profile)
  const url = await server.link()
  const command = await login(page, url)
  expect((await command(snapshot)).status()).toBe(503)
  const worker = run(executor, '--data-dir', profile)
  if (!windows) worker.input.end() // No interactive terminal. Stop via SIGTERM below.
  await create(page)
  await expect(button(page, '交互式 CLI')).toBeVisible()
  const first = (await (await command(snapshot)).json()).snapshot
  expect(first.webFeatures.installed).toBe(false)
  expect(first.webPreferences).toEqual({ ctrlToSend: false, defaultDelegation: true })
  await button(page, '全局设置').click()
  await expect(page.getByRole('region', { name: '软件更新' })).toContainText('独立运行包')
  const saved = page.waitForResponse(r =>
    r.url().endsWith('/api/v1/commands') && r.request().postDataJSON().op === 'set_web_preferences')
  await choose(combo(page, '发送快捷键'), /^Ctrl \+ Enter 发送/)
  expect((await (await saved).json()).ok).toBe(true)
  await expect(combo(page, '发送快捷键')).toContainText('Ctrl + Enter 发送')
  await button(page, '关闭').click()
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(page.getByLabel('API Key')).toHaveCount(0)
  expect(await run(executor, '--data-dir', profile).closed).toBe(1)
  const replay = await page.request.post(url.origin + '/api/v1/session', {
    headers: { Origin: url.origin }, data: { ticket: url.hash.slice('#ticket='.length) },
  })
  expect(replay.status()).toBe(401)
  expect((await command(snapshot, { Authorization: 'Bearer invalid' })).status()).toBe(401)
  expect((await command(snapshot, { Origin: 'https://example.invalid' })).status()).toBe(403)
  expect((await command(snapshot, { Host: 'example.invalid' })).status()).toBe(403)
  for (const body of [
    { op: 'open_interactive', backend: 'codex', mode: 'api', authorized: true },
    { op: 'pick_project', path: profile },
    { op: 'snapshot', extra: true },
    { op: 'submit_cli', authorized: true },
    { op: 'fetch_models', apiKey: 'never-echo', url: 'https://example.invalid', protocol: 'openai', redirect: 'https://example.org' },
    { op: 'save_provider', apiKey: 'never-echo', keyFile: 'unsafe' },
    { op: 'start_connect', url: 'https://example.org' },
    { op: 'pick_project', previousProjectId: 'x', paths: [profile] },
    { op: 'set_web_preferences', ctrlToSend: false, defaultDelegation: 'yes' },
    { op: 'terminal_open', backend: 'codex', authorized: true, command: 'untrusted' },
    { op: 'set_autostart', enabled: true },
    { op: 'install_update' },
    { op: 'quit' },
  ]) {
    const refused = await command(body)
    expect(refused.status()).toBe(403)
    expect(await refused.text()).not.toContain('never-echo')
  }

  // The executor committed the write, but the browser lost its reply.
  let writes = 0
  await page.route('**/api/v1/commands', async route => {
    if (route.request().postDataJSON().op !== 'create_assistant') return route.continue()
    ++writes
    await route.fetch()
    await route.abort()
  })
  await button(page, '添加水系').click()
  await page.getByLabel('助手名称').fill('只创建一次')
  await button(page, '创建助手').click()
  await expect(page.getByRole('alert')).toContainText('未收到操作回执')
  await page.reload()
  await expect(button(page, '只创建一次')).toHaveCount(1)
  expect(writes).toBe(1)
  await page.unroute('**/api/v1/commands')
  await worker.stop(!windows)
  await expect(page.getByRole('alert')).toContainText('当前显示上次读取的记录')
  mkdirSync(join(root, 'native-project'))
  const folder = realpathSync.native(join(root, 'native-project'))
  const restarted = run(executor, '--data-dir', profile, '--project', folder)
  await expect(page.getByRole('alert')).toHaveCount(0)
  const pick = { op: 'pick_project' }
  const { project } = await (await command(pick)).json()
  expect(project.paths).toEqual([folder])
  expect(project.terminalFullAccess).toBeUndefined()
  if (!windows && first.webFeatures.terminal) {
    // Grant directory trust first. Neither legacy --project nor trust should
    // substitute for an independent native confirmation, including Full Access.
    expect((await (await command({ op: 'confirm_project_trust', projectId: project.id })).json()).ok).toBe(true)
    for (const codexMode of ['manual', 'full_access']) {
      const response = await command({
        op: 'terminal_open', backend: 'codex', source: 'bundled', projectId: project.id, mode: 'api',
        authorized: true, cols: 80, rows: 24, codexMode, ...(codexMode === 'full_access' && { fullAccessConfirmed: true }),
      })
      expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining('本机图形桌面') })
    }
  }
  // Windows with a desktop can open the native picker after consuming an offer.
  if (!windows) expect((await (await command(pick)).json()).ok).toBe(false)
  expect((await (await command(snapshot)).json()).snapshot.webPreferences.ctrlToSend).toBe(true)
  await expect(button(page, '网页助手')).toBeVisible()
  await button(page, '退出网页会话').click()
  await expect(page.getByRole('status')).toContainText('已退出网页会话')
  await expect(button(page, '网页助手')).toHaveCount(0)
  expect((await command(snapshot)).status()).toBe(401)
  await login(page, await server.link(true))
  await expect(button(page, '网页助手')).toBeVisible()
  await server.stop()
  const next = run(web, '--data-dir', profile, '--port', url.port)
  await next.link()
  // The existing page must discard the stale session on its next poll.
  await expect(page.getByRole('status')).toContainText('网页会话已失效')
  await restarted.stop()
  await next.stop()
})

test('共享目录取消与信任、关闭网页后恢复离线审批、正式执行端重启后 Git 子目录继承和撤销', async ({ page, services: { run, profile, root } }) => {
  const data = join(profile, 'local-v1')
  const { plain, git, file } = sharedProject(root)
  const offline = run(fixture, profile)
  const server = run(web, '--data-dir', data)
  let command = await login(page, await server.link())
  await button(page, '全局设置').click()
  await button(page, '供应商设置').click()
  await expect(button(page, '一键接入百川阁')).toBeEnabled()
  await expect(button(page, '添加供应商')).toBeEnabled()
  await button(page, '编辑').click()
  const provider = page.getByRole('dialog')
  const key = provider.locator('input[type=password]')
  await expect(key).toHaveValue('')
  await provider.getByLabel('供应商名称').fill('网页隔离服务')
  await clickCommand(button(page, '保存供应商'), 'save_provider')
  await expect(provider).toBeHidden()
  await expect(page.getByRole('heading', { name: '网页隔离服务' })).toBeVisible()
  // Route invalid input all the way to the Rust provider validator, without
  // accessing a real credential or initiating a provider network connection.
  const rejected = await command({ op: 'fetch_models', protocol: 'openai', id: null,
    apiKey: 'never-echo', url: 'file:///not-allowed' })
  expect(rejected.status()).toBe(200)
  const result = await rejected.json()
  expect(result.ok).toBe(false)
  expect(JSON.stringify(result)).not.toContain('never-echo')
  await create(page)
  const { snapshot: view } = await (await command(snapshot)).json()
  expect(view.trustedProjects).toEqual([])
  const owner = view.assistants[0]
  const submit = {
    op: 'submit', assistantId: owner.id, serviceId: owner.serviceId, authorized: true,
    prompt: '禁止提交', sessionId: null, codexMode: 'manual', assistantInteraction: true,
  }
  expect((await command({ ...submit, authorized: false })).status()).toBe(403)
  expect((await command({ ...submit, codexMode: 'full_access', fullAccessConfirmed: false,
    projectId: 'unknown', projectAuthorized: true })).status()).toBe(403)
  expect((await (await command({ ...submit, projectId: 'unknown', projectAuthorized: true })).json()).ok).toBe(false)
  expect((await (await command({ op: 'review_project', id: 'unknown', approved: true })).json()).ok).toBe(false)

  const draft = page.getByLabel('任务文本')
  await draft.fill('整理计划')
  await button(page, '发送').click()
  await expect(page.locator('.history article').last()).toContainText('离线应答：整理计划')
  const mode = combo(page, 'Codex 审批模式')
  await expectOptions(mode, view.webFeatures.fullAccess ? ['自动审核', '手动审批', 'Full Access'] : ['自动审核', '手动审批'])
  await choose(mode, '手动审批')
  await draft.fill('修改项目')
  await offline.project(plain)
  const { project } = await clickCommand(button(page, '选择项目'), 'pick_project')
  let trust = page.getByRole('dialog', { name: '信任项目目录？' })
  await expect(trust.locator('bdi')).toHaveText(plain)
  expect(project.pendingTrust).toEqual([plain])
  const confirm = { op: 'confirm_project_trust', projectId: project.id }
  expect((await command(confirm, { Authorization: 'Bearer invalid' })).status()).toBe(401)
  expect((await command(confirm, { Origin: 'https://example.invalid' })).status()).toBe(403)
  expect((await command({ ...confirm, path: root })).status()).toBe(403)
  expect((await (await command({ ...submit, projectId: project.id, projectAuthorized: true })).json()).ok).toBe(false)
  await clickCommand(trust.getByRole('button', { name: '取消' }), 'cancel_project_trust')
  await expect(trust).toHaveCount(0)
  await expect(page.locator('.project-path')).toHaveCount(0)
  expect((await (await command(confirm)).json()).ok).toBe(false)
  const cancelled = (await (await command(snapshot)).json()).snapshot
  expect(cancelled.trustedProjects).toEqual([])
  expect(cancelled.tasks).toHaveLength(1)
  expect(readFileSync(file, 'utf8')).toBe('export default 17;\n')

  await offline.project(plain)
  await button(page, '选择项目').click()
  await expect(trust.locator('bdi')).toHaveText(plain)
  await button(page, '信任目录').click()
  await expect(page.locator('.project-path bdi')).toHaveText(plain)
  await button(page, '发送').click()
  const grant = button(page, '授权并发送')
  await expect(grant).toBeDisabled()
  await page.getByRole('dialog').getByRole('checkbox').check()
  const submitted = await clickCommand(grant, 'submit')
  await expect(page.locator('.project-requests').getByRole('button', { name: /写入 main.js/ })).toBeVisible()
  const pending = (await (await command(snapshot)).json()).snapshot.projectApprovals
  expect(pending).toMatchObject([{ id: expect.any(String), taskId: submitted.id }])

  // Close the only tab with a live request awaiting the owner's approval.
  // A fresh ticket must recover the same request, without authorizing or replaying it.
  const context = page.context()
  await page.close()
  expect(context.pages()).toHaveLength(0)
  page = await context.newPage()
  command = await login(page, await server.link(true))
  const resumed = (await (await command(snapshot)).json()).snapshot
  expect(resumed.tasks).toHaveLength(2)
  expect(resumed.projectApprovals).toMatchObject([{ id: pending[0].id, taskId: submitted.id }])
  await button(page, '网页助手').click()
  trust = page.getByRole('dialog', { name: '信任项目目录？' })
  const last = page.locator('.history article').last()
  await page.locator('.project-requests').getByRole('button', { name: /写入 main.js/ }).click()
  expect(readFileSync(file, 'utf8')).toBe('export default 17;\n')
  await button(page, '仅批准这一次').click()
  await expect(last).toContainText('离线应答：修改项目')
  expect(readFileSync(file, 'utf8')).toBe('export default 42;\n')
  if (!windows) expect((await (await command({ op: 'pick_project' })).json()).ok).toBe(false)

  const report = await (await command(snapshot)).text()
  expect(report).not.toMatch(/web-fixture-only-credential|457afde6-796b-48b9-b225-2940af2fbccb|credentialRef/)
  const before = JSON.parse(report).snapshot
  expect(before.tasks).toHaveLength(2)
  expect(before.trustedProjects).toEqual([{ id: expect.any(String), path: plain }])
  await offline.stop()
  const worker = run(executor, '--data-dir', data, '--project', git)
  await page.reload()
  await button(page, '网页助手').click()
  await expect(last).toContainText('离线应答：修改项目')
  const { snapshot: after } = await (await command(snapshot)).json()
  for (const field of ['providers', 'assistants', 'services', 'sessions', 'tasks', 'events']) {
    expect(after[field]).toEqual(before[field])
  }
  const inherited = await clickCommand(button(page, '选择项目'), 'pick_project')
  expect(inherited.project).toMatchObject({ paths: [git], pendingTrust: [] })
  await expect(page.locator('.project-path bdi')).toHaveText(git)
  await expect(trust).toHaveCount(0)
  await button(page, '移除项目').click()

  // An in-tree link to a same-prefix sibling is a different trust decision.
  const sibling = plain + '-other'
  const alias = join(plain, 'outside')
  mkdirSync(sibling)
  symlinkSync(sibling, alias, windows ? 'junction' : 'dir')
  await worker.project(alias)
  await button(page, '选择项目').click()
  await expect(trust.locator('bdi')).toHaveText(sibling)
  await clickCommand(trust.getByRole('button', { name: '取消' }), 'cancel_project_trust')

  // Preselect while inherited trust is active, then revoke it before pickup.
  await worker.project(git)
  await button(page, '全局设置').click()
  const trusted = page.getByRole('region', { name: '已信任的项目目录' })
  await expect(trusted.locator('bdi')).toHaveText([plain])
  await clickCommand(trusted.getByRole('button', { name: '撤销信任' }), 'revoke_project_trust')
  expect((await (await command(snapshot)).json()).snapshot.trustedProjects).toEqual([])
  await page.reload()
  await button(page, '网页助手').click()
  await button(page, '选择项目').click()
  await expect(trust.locator('bdi')).toHaveText(git)
  await clickCommand(trust.getByRole('button', { name: '取消' }), 'cancel_project_trust')
  await expect(trust).toHaveCount(0)
  await worker.stop()
  await server.stop()
})

// Optional Linux check against the actual preview.12 executable, built separately.
// The old example deletes its own temporary profile on EOF. Snapshot its WAL via
// a read-only connection, then use the real default XDG path for both programs.
const previous = process.env.PONDS_12_FIXTURE
if (process.platform === 'linux' && previous) {
  test('.12 原有数据与凭证引用在默认目录原地保留', async ({ page, services: { root, run } }) => {
    const { DatabaseSync, backup } = await import('node:sqlite')
    const old = run(previous)
    async function send(request: object) {
      old.input.write(JSON.stringify(request) + '\n')
      const line = await old.lines.next()
      if (line.done) throw Error('.12 测试进程提前退出')
      const reply = JSON.parse(line.value)
      expect(reply.ok).toBe(true)
      return reply
    }
    await send({
      op: 'save_provider', id: null, name: '预览版供应商', protocol: 'openai',
      url: 'https://baseline.example.invalid/v1', apiKey: 'fixture-only',
      models: ['model12'], customModels: [], defaultModel: 'model12', isDefault: true,
    })
    const { id } = await send({ op: 'create_assistant', parentId: null, name: '预览版助手', deletable: false })
    await send({ op: 'add_memory', assistantId: id, body: '预览版记忆' })
    const serviceId = (await send(snapshot)).snapshot.assistants[0].serviceId
    const { project } = await send({ op: 'pick_project' })
    for (const task of [
      { prompt: '预览版记录' },
      { prompt: '修改项目', projectId: project.id, projectAuthorized: true },
    ]) {
      await send({
        op: 'submit', assistantId: id, serviceId, authorized: true, sessionId: null,
        codexMode: 'auto_review', assistantInteraction: true, ...task,
      })
      await expect.poll(async () => (await send(snapshot)).snapshot.tasks.at(-1).status).toBe('succeeded')
    }
    const before = (await send(snapshot)).snapshot
    const [temporary] = readdirSync(root)
    const name = 'thousandponds.sqlite3'
    const dir = join(root, 'com.water555.thousandponds', 'local-v1')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, name)
    const source = new DatabaseSync(join(root, temporary, 'data', name), { readOnly: true })
    const lookup = 'SELECT credential_ref FROM providers'
    const reference = source.prepare(lookup).get()!.credential_ref as string
    try {
      await backup(source, file)
      chmodSync(file, 0o600)
    } finally {
      source.close()
      old.input.end()
    }
    expect(await old.closed).toBe(0)

    const worker = run(executor)
    const server = run(web)
    const command = await login(page, await server.link())
    await button(page, '预览版助手').click()
    await expect(page.locator('.history')).toContainText('项目修改完成')
    await button(page, '记忆库').click()
    await expect(page.locator('body')).toContainText('预览版记忆')
    const report = await (await command(snapshot)).text()
    expect(report).not.toContain(reference)
    expect(report).not.toContain('fixture-only')
    const after = JSON.parse(report).snapshot
    expect(after.trustedProjects).toEqual([])
    for (const field of ['providers', 'assistants', 'services', 'sessions', 'tasks', 'events', 'memories']) {
      expect(after[field]).toEqual(before[field])
    }
    await worker.stop()
    await server.stop()
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(6)
      expect(db.prepare(lookup).get()?.credential_ref).toBe(reference)
      expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
    } finally {
      db.close()
    }
  })
}

// Copy the whole stopped profile. On Windows keep the executor's private ACL
// instead of inheriting the permissions of the runner's temporary directory.
function copyProfile(source: string, destination: string) {
  if (!windows) return cpSync(source, destination, { recursive: true })
  const copy = spawnSync('robocopy.exe', [source, destination, '/E', '/COPY:DATS', '/R:1', '/W:1'])
  expect(copy.status).toBe(1) // New destination, files copied without mismatches.
}

// Build both the example and executor from the exact .14 source in one isolated target.
// Only the model and vault are synthetic. The old program creates its own
// original database. The new executor must reuse it without any import step.
const legacy = process.env.PONDS_14_FIXTURE
if (legacy) {
  test('.14 备份、首次启动 v5 升 v6、跨端口保留偏好、旧版拒读新库及完整恢复', async ({ page, services: { run, profile } }) => {
    const { DatabaseSync } = await import('node:sqlite')
    const data = join(profile, 'local-v1')
    const old = run(legacy, profile)
    const service = run(web, '--data-dir', data)
    const entry = await service.link()
    const oldCommand = await login(page, entry)
    await create(page)
    await page.getByLabel('任务文本').fill('升级前记录')
    await button(page, '发送').click()
    await expect(page.locator('.history')).toContainText('离线应答：升级前记录')
    const id = (await (await oldCommand(snapshot)).json()).snapshot.assistants[0].id
    expect((await (await oldCommand({ op: 'add_memory', assistantId: id, body: '升级前记忆' })).json()).ok).toBe(true)
    const before = (await (await oldCommand(snapshot)).json()).snapshot
    expect(before.webPreferences).toBeUndefined()
    await service.stop()
    await old.stop()
    const backup = join(profile, 'backup-v5')
    const retained = join(profile, 'retained-v6')
    const check = (directory: string, version: 5 | 6) => {
      const db = new DatabaseSync(join(directory, 'thousandponds.sqlite3'), { readOnly: true })
      try {
        expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(version)
        expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        if (version === 6) {
          expect(db.prepare('SELECT id FROM pond_environments').all()).toEqual([])
          for (const table of ['sessions', 'tasks', 'memories']) {
            expect(db.prepare(`SELECT environment_id FROM ${table} WHERE environment_id IS NOT NULL`).all()).toEqual([])
          }
          if (directory === retained) {
            expect(db.prepare('SELECT ctrl_to_send FROM web_preferences').get()?.ctrl_to_send).toBe(1)
          }
        }
        return db.prepare('SELECT credential_ref FROM providers').get()!.credential_ref
      } finally { db.close() }
    }
    copyProfile(data, backup)
    const syntheticRef = check(data, 5)
    expect(typeof syntheticRef).toBe('string')
    const worker = run(executor, '--data-dir', data)
    const upgraded = run(web, '--data-dir', data)
    const upgradedEntry = await upgraded.link()
    const upgradedPage = await page.context().newPage()
    const upgradedCommand = await login(upgradedPage, upgradedEntry)
    const fields = ['providers','assistants','services','sessions','tasks','events','memories']
    await expect.poll(async () => (await upgradedCommand(snapshot)).status()).toBe(200)
    expect(check(data, 6)).toBe(syntheticRef)
    const after = (await (await upgradedCommand(snapshot)).json()).snapshot
    for (const field of fields) expect(after[field]).toEqual(before[field])
    expect(JSON.stringify(after)).not.toContain(String(syntheticRef))
    expect((await (await upgradedCommand({ op: 'set_web_preferences', ctrlToSend: true, defaultDelegation: false })).json()).ok).toBe(true)
    const replacement = run(web, '--data-dir', data)
    const next = await replacement.link()
    expect(next.port).not.toBe(upgradedEntry.port)
    await upgradedPage.close()
    await upgraded.stop()
    const fresh = await page.context().newPage()
    const command = await login(fresh, next)
    await button(fresh, '网页助手').click()
    await expect(fresh.locator('.history')).toContainText('离线应答：升级前记录')
    await button(fresh, '全局设置').click()
    await expect(combo(fresh, '发送快捷键')).toContainText('Ctrl + Enter 发送')
    await expect(fresh.getByRole('checkbox', { name: /新建助手时默认授权/ })).not.toBeChecked()
    expect((await (await command(snapshot)).json()).snapshot.webPreferences.ctrlToSend).toBe(true)
    await fresh.close()
    await replacement.stop()
    await worker.stop()

    // Keep the new data intact. Only a throwaway copy goes to the old reader.
    renameSync(data, retained)
    const probe = join(profile, 'probe-v6')
    copyProfile(retained, probe)
    const reader = join(dirname(legacy), '..', 'thousandponds-executor' + ext)
    const refusal = spawnSync(reader, ['--data-dir', probe], { input: 'quit\n', encoding: 'utf8', timeout: 15_000 })
    expect(refusal.status).toBe(1)
    expect(refusal.stderr).toContain('本地数据版本不兼容，请更新应用')

    copyProfile(backup, data)
    const restored = run(reader, '--data-dir', data)
    const restoredWeb = run(web, '--data-dir', data)
    const restoredPage = await page.context().newPage()
    const restoredCommand = await login(restoredPage, await restoredWeb.link())
    await expect.poll(async () => (await restoredCommand(snapshot)).status()).toBe(200)
    const rollback = (await (await restoredCommand(snapshot)).json()).snapshot
    for (const field of fields) expect(rollback[field]).toEqual(before[field])
    expect(rollback.webPreferences).toBeUndefined()
    await restoredPage.close()
    await restoredWeb.stop()
    await restored.stop()
    expect(check(data, 5)).toBe(syntheticRef)
    expect(check(retained, 6)).toBe(syntheticRef)
  })
}

if (process.env.PONDS_VM_E2E === '1') {
  test('QEMU 专属环境 · 真实双机、原版 Codex、审批恢复、隔离和持久化', async ({ page, services: { root, run, profile } }) => {
    test.setTimeout(20 * 60_000)
    const { exerciseGuests } = await import('./pond-environments')
    const data = join(profile, 'local-v1')
    const offline = run(fixture, profile)
    const server = run(web, '--data-dir', data)
    const command = await login(page, await server.link())
    await exerciseGuests(page, command, clickCommand, root, data, async fresh => login(fresh, await server.link(true)))
    await offline.stop()
    await server.stop()
  })
}

if (process.arch === 'x64' && (windows || process.platform === 'linux')) {
  test('停止的专属环境跨后台重启保留绑定，拒绝本机任务、越权转移和未确认的删除', async ({ page, services: { run, profile } }) => {
    const { bindGuest, deleteGuest } = await import('./pond-environments')
    const data = join(profile, 'local-v1')
    const offline = run(fixture, profile)
    const server = run(web, '--data-dir', data)
    const command = await login(page, await server.link())
    const { id, assistantId } = await bindGuest(page, clickCommand, '独立潭')
    const first = (await (await command(snapshot)).json()).snapshot
    const env = { environmentId: id }
    const config = { op: 'configure_environment', ...env, cpus: 2, memoryMib: 2048, accelerator: 'tcg', confirmed: true }
    const submit = { op: 'submit', assistantId, authorized: true, serviceId: first.assistants[0].serviceId,
      prompt: '拒绝宿主回退', sessionId: null, codexMode: 'manual', assistantInteraction: true }
    for (const body of [
      submit, { ...submit, ...env }, { ...submit, environmentId: null },
      { op: 'export_environment', ...env, authorized: true, path: '../thousandponds.sqlite3' },
      { op: 'import_environment', ...env, authorized: true, path: 'file.txt', content: 'never' },
      { op: 'start_environment', ...env, executable: 'untrusted' },
      config, { ...config, trustedTest: true, confirmed: false }, { ...config, trustedTest: true, diskGib: 4 },
      { op: 'add_memory', assistantId, body: '过期的本机请求' },
      { op: 'add_memory', assistantId, environmentId: assistantId, body: '不匹配的环境请求' },
      { op: 'terminal_open', ...env, backend: 'shell', mode: 'login', source: 'local', authorized: true, projectId: id,
        assistantId, cols: 80, rows: 24 },
      { op: 'delete_environment', ...env, confirmId: id.slice(1) },
      { op: 'delete_assistant', id: assistantId },
    ]) expect((await (await command(body)).json()).ok).toBe(false)
    expect((await command({ op: 'start_environment', ...env }, { Origin: 'https://example.invalid' })).status()).toBe(403)
    expect((await command({ op: 'start_environment', ...env }, { Authorization: 'Bearer invalid' })).status()).toBe(401)
    await button(page, '编辑环境配置').click()
    const dialog = page.getByRole('dialog')
    await expect(combo(dialog, '镜像模板')).toBeDisabled()
    await expect(dialog.getByLabel('磁盘 GiB')).toBeDisabled()
    await expect(dialog.getByLabel('虚拟 CPU')).toHaveValue('1')
    const save = button(page, '保存环境配置')
    const trust = dialog.getByRole('checkbox', { name: /仅做可信测试/ })
    const authorize = dialog.getByRole('checkbox', { name: /同意按上述配置/ })
    await authorize.check()
    await expect(save).toBeDisabled()
    await trust.check()
    await expect(save).toBeEnabled()
    await dialog.getByLabel('虚拟 CPU').fill('2')
    await dialog.getByLabel('内存 MiB').fill('2048')
    await expect(authorize).not.toBeChecked()
    await expect(trust).not.toBeChecked()
    await choose(combo(dialog, '虚拟化后端'), /硬件加速/)
    await expect(trust).toHaveCount(0)
    await authorize.check()
    await clickCommand(save, 'configure_environment')
    const info = page.getByRole('region', { name: '环境状态' })
    await expect(info).toContainText('2 vCPU')
    await expect(info).toContainText('2048 MiB')
    await expect(info).toContainText(windows ? 'WHPX' : 'KVM')
    await button(page, '关闭').click()
    await page.getByLabel('任务文本').fill('即使有配置也不在宿主机运行')
    await expect(button(page, '发送')).toBeDisabled()
    await expect(button(page, '选择项目')).toBeDisabled()
    await button(page, '交互式 CLI · 专属环境').click()
    await expect(page.getByRole('dialog')).toContainText('专属环境已停止')
    await button(page, '关闭').click()
    await button(page, '新增记忆').click()
    await expect(dialog).toContainText(id)
    await dialog.getByLabel('记忆内容').fill('仅在此环境保留')
    await clickCommand(button(page, '确认保留'), 'add_memory')
    const memory = page.locator('.memory-list article').filter({ hasText: '仅在此环境保留' })
    await expect(memory).toContainText('专属环境 · ' + id.slice(-8))
    await button(page, '独立潭').click()
    await expect(page.locator('#assistant-details')).toContainText('1 条保留')
    await offline.stop()
    const worker = run(executor, '--data-dir', data)
    await expect.poll(async () => (await command(snapshot)).status()).toBe(200)
    await page.reload()
    await button(page, '管理专属环境').click()
    await expect(info).toContainText(id)
    await expect(info).toContainText('2048 MiB')
    await expect(info).toContainText(windows ? 'WHPX' : 'KVM')
    await page.setViewportSize({ width: 360, height: 670 })
    await expect(page.getByRole('dialog')).toBeVisible()
    expect(await page.getByRole('dialog').evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true)
    await deleteGuest(page, id, clickCommand)
    await page.setViewportSize({ width: 1280, height: 820 })
    await expect(page.locator('#assistant-details')).toContainText('0 条保留')
    await button(page, '管理记忆').click()
    await expect(memory).toContainText('当前环境不使用')
    const after = (await (await command(snapshot)).json()).snapshot
    expect(after.environments).toEqual([])
    expect(after.tasks).toEqual([])
    expect(after.trustedProjects).toEqual([])
    expect(after.assistants).toEqual(first.assistants)
    expect(after.memories).toMatchObject([{ assistantId, environmentId: id, body: '仅在此环境保留' }])
    await worker.stop()
    await server.stop()
  })
}
