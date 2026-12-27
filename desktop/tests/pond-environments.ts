// Use the released Web transport and real xterm.js, worker, QEMU and guest.
// web_fixture supplies only a synthetic provider and an in-memory vault.
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type APIResponse, type Locator, type Page } from '@playwright/test'
import type { Environment, Snapshot } from '../src/ipc'
import { choose, combo, expectOptions } from './choices'
import { transferProject } from './environment-directory'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
type Click = (target: Locator, op: string) => Promise<{ id: string }>
type Auth = (data: object, headers?: Record<string, string>) => Promise<APIResponse>

export async function bindGuest(
  page: Page, click: Click, name: string, { shell, hardware }: { shell?: boolean; hardware?: boolean } = {},
) {
  await button(page, '添加水系').click()
  await page.getByLabel('助手名称').fill(name)
  const { id: assistantId } = await click(button(page, '创建助手'), 'create_assistant')
  await button(page, '助手设置').click()
  await button(page, '专属环境').click()
  const dialog = page.getByRole('dialog', { name: '专属环境' })
  const create = dialog.getByRole('button', { name: '创建专属环境', exact: true })
  await expect(create).toBeDisabled()
  if (shell) await choose(combo(dialog, '镜像模板'), /仅 Shell/)
  if (hardware) await expect(combo(dialog, '虚拟化后端')).toContainText(process.platform === 'win32' ? 'WHPX' : 'KVM')
  else await choose(combo(dialog, '虚拟化后端'), /TCG/)
  await dialog.getByLabel('虚拟 CPU').fill('1')
  await dialog.getByLabel('内存 MiB').fill('1536')
  await dialog.getByLabel('磁盘 GiB').fill('1')
  await dialog.getByRole('checkbox', { name: /我同意为此助手/ }).check()
  const trust = dialog.getByRole('checkbox', { name: /仅做可信测试/ })
  if (hardware) await expect(trust).toHaveCount(0)
  else {
    await expect(create).toBeDisabled()
    await trust.check()
  }
  const { id } = await click(create, 'create_environment')
  await expect(dialog.getByRole('region', { name: '环境状态' })).toContainText(id)
  await expect(dialog).toContainText('1536 MiB')
  return { assistantId, id }
}

export async function deleteGuest(page: Page, id: string, click: Click) {
  await page.getByText('删除专属环境', { exact: true }).click()
  const input = page.getByLabel(/输入完整环境编号/)
  const confirm = button(page, '确认删除环境')
  await input.fill(id.slice(0, -1))
  await expect(confirm).toBeDisabled()
  await input.fill(id)
  await expect(confirm).toBeDisabled()
  await page.getByRole('checkbox', { name: /永久删除此环境/ }).check()
  await click(confirm, 'delete_environment')
  await expect(page.getByRole('dialog')).toBeHidden()
}

export async function exerciseGuests(
  page: Page, command: Auth, click: Click, root: string, data: string,
  reconnect: (fresh: Page) => Promise<Auth>,
) {
  const random = randomUUID().slice(0, 12)
  const hardware = process.env.PONDS_VM_HARDWARE === '1'
  const accelerator = hardware ? process.platform === 'win32' ? 'whpx' : 'kvm' : 'tcg'
  const started = Date.now()
  const stage = (name: string) => console.log('[VM ' + accelerator + ' +' + Math.floor((Date.now() - started) / 1000) + 's] ' + name)
  const filename = 'probe-' + random + '.txt'
  const sentinel = join(root, 'host-' + random)
  writeFileSync(sentinel, 'host:' + random, { flag: 'wx' })
  const snapshot = async (): Promise<Snapshot> => {
    const reply = await (await command({ op: 'snapshot' })).json()
    expect(reply.ok).toBe(true)
    return reply.snapshot
  }
  const env = async (id: string) => (await snapshot()).environments!.find(e => e.id === id)!
  async function ready(id: string) {
    await expect.poll(async () => (await env(id)).state, { timeout: 245_000 }).not.toBe('starting')
    const view = await env(id)
    expect(view.state, view.error ?? '环境启动失败').toBe('running')
    expect(view.accelerator).toBe(accelerator)
    expect(view.pid).toBeGreaterThan(1)
    expect(view.cpuMs).toBeGreaterThan(0)
    expect(view.residentMib).toBeGreaterThan(0)
    return view
  }
  async function refused(request: object) {
    const reply = await (await command(request)).json()
    expect(reply.ok).toBe(false)
  }
  const open = async (name: string) => {
    await button(page, name).click()
    await button(page, '管理专属环境').click()
  }
  const close = async () => {
    await button(page, '关闭').click()
    await expect(page.getByRole('dialog')).toBeHidden()
  }
  const start = async () => {
    await click(button(page, '启动环境'), 'start_environment')
    await expect(page.locator('.vm-status [role=status]')).toHaveText(/^(启动中|运行中|启动异常)$/)
    await close()
  }
  const stop = async () => {
    await click(button(page, '停止环境'), 'stop_environment')
    await expect(page.locator('.vm-status [role=status]')).toHaveText('已停止', { timeout: 90_000 })
    await expect(button(page, '启动环境')).toBeEnabled()
  }
  const checkText = async (id: string, path: string, content: string) => {
    const req = { op: 'export_environment', environmentId: id, path, authorized: true }
    expect(await (await command(req)).json()).toEqual({ ok: true, content })
  }
  await expect(button(page, '添加水系')).toBeVisible()
  stage('启动两台虚拟机并检查并发上限')
  const a = await bindGuest(page, click, '甲潭', { hardware })
  await start()
  const b = await bindGuest(page, click, '乙潭', { hardware })
  await start()
  expect(a.id).not.toBe(b.id)
  const reserve = await bindGuest(page, click, '备用潭', { hardware, shell: true })
  await button(page, '启动环境').click()
  await expect(page.getByRole('alert')).toContainText('最多运行两个环境')
  await deleteGuest(page, reserve.id, click)
  const [first, second] = await Promise.all([ready(a.id), ready(b.id)])
  stage('已启动双机，检查授权范围和文件传输')
  expect(first.pid).not.toBe(second.pid)
  const send = { op: 'submit', assistantId: a.assistantId, sessionId: null, prompt: 'should not start',
    authorized: true, serviceId: (await snapshot()).assistants.find(owner => owner.id === a.assistantId)!.serviceId,
    codexMode: 'manual', assistantInteraction: true }
  await refused(send)
  await refused({ ...send, environmentId: b.id })
  await refused({ ...send, environmentId: a.id, projectId: a.id, projectAuthorized: false })
  await refused({ ...send, environmentId: a.id, projectId: a.id, projectAuthorized: true, codexMode: 'full_access' })
  await refused({ ...send, environmentId: a.id, projectId: b.id, projectAuthorized: true })
  await refused({ op: 'configure_environment', environmentId: a.id, cpus: 2, memoryMib: 2048, accelerator,
    confirmed: true, ...(hardware ? {} : { trustedTest: true }) })
  await refused({ op: 'terminal_open', backend: 'shell', source: 'local', mode: 'login', authorized: true,
    environmentId: a.id, assistantId: b.assistantId, projectId: a.id, cols: 80, rows: 24 })
  const read = { op: 'export_environment', environmentId: a.id, authorized: true }
  for (const path of ['/etc/passwd', '../host', '../' + b.id + '/workspace.raw']) await refused({ ...read, path })
  await refused({ ...read, path: filename, authorized: false })
  await open('甲潭')
  const usage = page.getByRole('group', { name: 'QEMU 宿主资源用量' })
  await expect(usage).toContainText(/累计 CPU 时间 \d+\.\d 秒/)
  await expect(usage).toContainText(/宿主驻留内存 \d+ MiB/)
  await page.getByText('导入或导出文本文件', { exact: true }).click()
  await page.getByLabel('环境内相对路径').fill('owner.txt')
  await page.getByLabel('导入内容').fill('first-' + random)
  await click(button(page, '确认导入'), 'import_environment')
  await expect(page.getByText('已导入 /workspace/owner.txt')).toBeVisible()
  await refused({ op: 'import_environment', environmentId: a.id, authorized: true, path: 'owner.txt', content: 'overwritten' })
  await page.getByRole('radio', { name: '导出到网页' }).check()
  await page.getByLabel('环境内相对路径').fill('owner.txt')
  await click(button(page, '确认导出到网页'), 'export_environment')
  await expect(page.getByLabel('导出内容')).toHaveValue('first-' + random)
  await transferProject(page, root, a.id, random)
  stage('已核对目录清单与 ZIP 内容')
  const directory = { op: 'export_environment_project', environmentId: a.id, path: 'project', authorized: true }
  await refused({ ...directory, authorized: false })
  await refused({ ...directory, environmentId: b.id })
  await refused({ ...directory, op: 'import_environment_project', files: [{ path: 'README.md', content: 'replacement' }] })
  await checkText(a.id, 'project/README.md', 'Demo')
  await close()
  await refused({ ...read, environmentId: b.id, path: 'owner.txt' })

  async function shell(target: Environment, value: string) {
    await button(page, '交互式 CLI · 专属环境').click()
    await expect(page.getByRole('dialog')).toContainText(target.id)
    await expect(page.getByRole('radio', { name: '保留登录' })).toHaveCount(0)
    await page.getByRole('checkbox', { name: /授权本次在专属环境/ }).check()
    await click(button(page, '打开网页终端'), 'terminal_open')
    await refused({ op: 'stop_environment', environmentId: target.id })
    const terminal = page.locator('.xterm-rows')
    await expect(page.getByRole('status').filter({ hasText: '已连接' })).toBeVisible()
    const line = async (input: string, output: string) => {
      const keys = page.getByLabel('原版终端输入')
      await keys.focus()
      await page.keyboard.insertText(input)
      await page.keyboard.press('Enter')
      await expect(terminal).toContainText(output, { timeout: 125_000 })
    }
    await line('pwd; id -u; uname -s; codex --version', 'codex-cli 0.180.0')
    await expect(terminal).toContainText('/workspace')
    await expect(terminal).toContainText('1000')
    await expect(terminal).toContainText('Linux')
    // Distinct output cannot be satisfied by command echo or a mock terminal.
    await line("test ! -e owner.txt && printf '%s' " + value + " >owner.txt && printf 'file-%s' created", 'file-created')
    await line("test -z \"$SSH_AUTH_SOCK$OPENAI_API_KEY$PONDS_TOKEN\" && test ! -e /var/run/docker.sock && printf 'clean-%s' login", 'clean-login')
    await line("test \"$(ls /sys/class/net)\" = lo && printf 'isolated-%s' network", 'isolated-network')
    if (process.platform === 'linux') {
      await line("test ! -e '" + sentinel.replaceAll("'", "'\\''") + "' && printf 'isolated-%s' host", 'isolated-host')
      await line("ln -s /etc/passwd outside.txt && printf 'created-%s' link", 'created-link')
      await refused({ ...read, environmentId: target.id, path: 'outside.txt' })
    }
    await button(page, '结束终端').click()
    await click(button(page, '确认结束'), 'terminal_close')
    await expect(page.getByRole('dialog')).toBeHidden()
  }
  await button(page, '乙潭').click()
  stage('检查网页 Shell 和环境边界')
  await shell(second, 'second-' + random)
  await checkText(b.id, 'owner.txt', 'second-' + random)
  await checkText(a.id, 'owner.txt', 'first-' + random)
  const api = { op: 'terminal_open', backend: 'codex', source: 'bundled', mode: 'api', authorized: true,
    environmentId: b.id, assistantId: b.assistantId, projectId: b.id, codexMode: 'manual', cols: 80, rows: 24 }
  await refused(api)
  await refused({ ...api, serviceId: randomUUID() })
  stage('启动原版 Codex 交互终端')
  await button(page, '交互式 CLI · 专属环境').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('radio', { name: /内置 Codex/ }).check()
  await dialog.getByRole('radio', { name: '助手模型服务' }).check()
  await expect(dialog).toContainText('test-model · https://web.example.invalid/v1/responses')
  await choose(combo(dialog, '终端审批模式'), 'Full Access')
  const authorize = dialog.getByRole('checkbox', { name: /授权本次在专属环境/ })
  await expect(authorize).toBeDisabled()
  await choose(combo(dialog, '终端审批模式'), '手动审批')
  await authorize.check()
  await click(button(page, '打开网页终端'), 'terminal_open')
  const rows = dialog.locator('.xterm-rows')
  await expect(rows).toContainText('Ask Codex', { timeout: 125_000 })
  await page.getByLabel('原版终端输入').focus()
  await page.keyboard.insertText('VM CHAT')
  await expect(rows).toContainText('VM CHAT', { timeout: 30_000 })
  await page.keyboard.press('Enter')
  await expect(rows).toContainText('VM OK', { timeout: 125_000 })
  await expect(rows).not.toContainText('web-fixture-only-credential')
  // The same valid workspace Shell used above must be refused while the
  // provider-authorized Codex PTY is active under the guest's workspace UID.
  await refused({ op: 'terminal_open', backend: 'shell', source: 'local', mode: 'login', authorized: true,
    environmentId: b.id, assistantId: b.assistantId, projectId: b.id, cols: 80, rows: 24 })
  await expect(dialog.getByRole('status')).toContainText('已连接')
  stage('已拒绝同一工作区内与授权 Codex 并发的 Shell')
  await button(page, '结束终端').click()
  await click(button(page, '确认结束'), 'terminal_close')
  await expect(dialog).toBeHidden()
  await button(page, '甲潭').click()
  await expectOptions(combo(page, '执行方式'), [/内置 Codex/])
  const submit = async (prompt: string) => {
    await page.getByLabel('任务文本').fill(prompt)
    await button(page, '选择项目').click()
    await expect(page.locator('.project-path')).toContainText('/workspace')
    await expect(button(page, '添加目录')).toHaveCount(0)
    await button(page, '发送').click()
    await expect(page.getByRole('dialog', { name: '授权本次项目任务' })).toContainText(a.id)
    await page.getByRole('checkbox', { name: /我有权共享项目/ }).check()
    const { id } = await click(button(page, '授权并发送'), 'submit')
    await expect(page.getByRole('dialog')).toBeHidden()
    return id
  }
  async function finished(id: string, result: string) {
    const current = async () => (await snapshot()).tasks.find(t => t.id === id)!
    await expect.poll(async () => (await current()).status, { timeout: 125_000 }).not.toMatch(/^(running|queued|waiting)$/)
    expect(await current()).toMatchObject({ status: 'succeeded', result: expect.stringContaining(result), environmentId: a.id })
    await expect(page.locator('.history')).toContainText(result)
  }
  stage('检查纯聊天与未授权写入')
  await page.getByLabel('任务文本').fill('VM CHAT')
  const chat = await click(button(page, '发送'), 'submit')
  await finished(chat.id, 'VM OK')
  const task = (await snapshot()).tasks.find(t => t.id === chat.id)!
  expect(task.project).toBe(false)
  expect(task.sessionId).toBeTruthy()
  expect((await snapshot()).sessions.find(s => s.id === task.sessionId)?.environmentId).toBe(a.id)
  await button(page, '新会话').click()
  const deniedFile = 'ungranted-' + random + '.txt'
  await page.getByLabel('任务文本').fill('VM WRITE ' + deniedFile + ' never')
  const denied = await click(button(page, '发送'), 'submit')
  await finished(denied.id, 'VM WRITE DENIED')
  await refused({ ...read, path: deniedFile })
  await button(page, '新会话').click()
  await choose(combo(page, 'Codex 审批模式'), '手动审批')
  const write = await submit('VM WRITE ' + filename + ' ' + random)
  const requests = () => page.locator('.project-requests').getByRole('button').first()
  async function waitForApproval(root: string, action: string) {
    stage('等待审批 · ' + action)
    let diagnostic = ''
    try {
      await expect.poll(async () => {
        const view = await snapshot()
        const ids = new Set([root])
        for (const id of ids) {
          for (const child of view.tasks) if (child.parentId === id) ids.add(child.id)
        }
        const tasks = view.tasks.filter(t => ids.has(t.id))
        // Synthetic results only. Never dump command envelopes or a full snapshot.
        diagnostic = JSON.stringify(tasks.map(({ status, result }) => ({
          status, result: result?.replace(/web-fixture-only-credential|vm-host-canary-only|[A-Za-z0-9_-]{32,}/g, '[redacted]').slice(0, 256),
        })))
        if (tasks.some(t => /^(failed|cancelled|interrupted)$/.test(t.status) ||
          (t.id === root && t.status === 'succeeded'))) throw Error()
        return view.projectApprovals?.some(item => ids.has(item.taskId)) && await requests().isVisible()
      }, { timeout: 125_000 }).toBe(true)
    } catch {
      throw Error(action + ' 未能进入审批，任务状态和结果 ' + diagnostic)
    }
  }
  await waitForApproval(write, '手动写入')
  const before = (await snapshot()).projectApprovals![0]
  await refused({ ...read, path: filename })
  const context = page.context()
  await page.close()
  page = await context.newPage()
  command = await reconnect(page)
  expect((await snapshot()).projectApprovals![0].id).toBe(before.id)
  await button(page, '甲潭').click()
  async function approve(id: string, action: string) {
    await waitForApproval(id, action)
    await requests().click()
    await expect(page.getByRole('dialog')).toContainText(a.id)
    await click(button(page, '仅批准这一次'), 'review_project')
  }
  await approve(write, '重连原审批单')
  await finished(write, 'VM OK')
  await checkText(a.id, filename, random)
  await refused({ ...read, environmentId: b.id, path: filename })
  const record = (await snapshot()).codexProcesses.find(p => p.taskId === write)
  expect(record).toMatchObject({ environmentId: a.id, source: 'bundled', pid: expect.any(Number) })
  const run = await submit('VM RUN pwd')
  await approve(run, '运行 pwd')
  await finished(run, '/workspace')
  stage('停止并重启，检查来源和持久化')
  await open('甲潭')
  await stop()
  await close()
  await refused({ ...send, environmentId: a.id })
  await expect(button(page, '发送')).toBeDisabled()
  await checkText(b.id, 'owner.txt', 'second-' + random)
  if (process.env.THOUSANDPONDS_VM_LOCAL_CODEX) {
    await button(page, '全局设置').click()
    await choose(combo(page, '助手 Codex 来源'), /本机 Codex/)
    await expect(page.getByRole('dialog')).toBeHidden()
  }
  await open('甲潭')
  await start()
  const restarted = await ready(a.id)
  expect(restarted.pid).not.toBe(first.pid)
  await checkText(a.id, filename, random)
  await checkText(a.id, 'project/README.md', 'Demo')
  const loaded = await submit('VM READ ' + filename)
  await finished(loaded, 'VM OK ' + random)
  if (process.env.THOUSANDPONDS_VM_LOCAL_CODEX) {
    expect((await snapshot()).codexProcesses.find(p => p.taskId === loaded)?.source).toBe('local')
  }
  await button(page, '新会话').click()
  await page.getByRole('checkbox', { name: '递归委派' }).check()
  const recursive = await submit('VM RECURSIVE leaf.txt ' + random)
  await approve(recursive, '递归叶任务')
  await finished(recursive, 'VM SUMMARY')
  const leaves = (await snapshot()).tasks.filter(t => t.parentId === recursive)
  expect(leaves.length).toBeGreaterThan(0)
  expect(leaves.every(t => t.environmentId === a.id)).toBe(true)
  await checkText(a.id, 'leaf.txt', random)
  stage('取消活动任务并等待回收')
  await button(page, '新会话').click()
  const waiting = await submit('VM WAIT')
  await expect.poll(async () => (await snapshot()).codexProcesses.find(p => p.taskId === waiting)?.status, { timeout: 30_000 }).toBe('running')
  await click(button(page, '取消任务'), 'cancel')
  await expect.poll(async () => (await snapshot()).codexProcesses.find(p => p.taskId === waiting)?.endedAt, { timeout: 60_000 }).not.toBeNull()
  if (process.platform === 'linux') {
    // Only terminate the VM proven to be this fixture's own unique machine.
    stage('模拟客机异常退出并恢复')
    const pid = restarted.pid!
    expect(realpathSync('/proc/' + pid + '/cwd')).toBe(realpathSync(join(data, 'environments-v1', a.id)))
    process.kill(pid, 'SIGKILL')
    await expect.poll(async () => (await env(a.id)).state).toBe('error')
    await refused({ ...send, environmentId: a.id })
    await open('甲潭')
    await start()
    await ready(a.id)
    await checkText(a.id, filename, random)
  }
  await open('甲潭')
  await stop()
  stage('删除甲潭，检查历史会话、乙潭和宿主测试文件')
  await deleteGuest(page, a.id, click)
  if (await button(page, '另开会话').count() === 0) {
    await choose(combo(page, '选择会话'), /历史 · 专属环境 .*VM WAIT/)
  }
  await expect(page.locator('.compose')).toContainText('执行环境已变更')
  await refused({ ...send, sessionId: task.sessionId })
  await refused({ ...read, path: filename })
  expect(readFileSync(sentinel, 'utf8')).toBe('host:' + random)
  await checkText(b.id, 'owner.txt', 'second-' + random)
  await open('乙潭')
  await stop()
  await deleteGuest(page, b.id, click)
  const last = await snapshot()
  expect(last.environments).toEqual([])
  expect(last.trustedProjects).toEqual([])
  expect(JSON.stringify(last)).not.toContain('web-fixture-only-credential')
  expect(JSON.stringify(last)).not.toContain('vm-host-canary-only')
  stage('已核验双机并清理')
}
