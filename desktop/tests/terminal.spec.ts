import { test, expect, type Page } from '@playwright/test'
import type { Command, Snapshot } from '../src/ipc'

// Real Chromium and xterm.js, simulated HTTP replies. No project, credential,
// model service, terminal process or native picker is accessed by these tests.
async function fixture(page: Page, supported = true, headless = false, installed = false) {
  const path = '/临时项目/项目一'
  const output = Buffer.from('\x1b[32m等待审批\x1b[0m\r\n允许修改示例文件？\r\n1. 允许   2. 拒绝\r\n' +
    '\x1b]8;;https://example.invalid\x07链接文字\x1b]8;;\x07\x1b]52;c;SGVsbG8=\x07')
  const snapshot: Snapshot = {
    codexSource: installed ? 'local' : 'bundled', codexProcesses: [], trustedProjects: [], providers: [], assistants: [],
    services: [], sessions: [], tasks: [], memories: [], events: [], workerRunning: true,
    autostart: null, keychainSupported: false, cliTextSupported: false,
    webFeatures: { installed, nativeTerminal: installed, terminal: supported, fullAccess: !headless, projectPicker: !headless },
  }
  const calls: Command[] = []
  const errors: string[] = []
  const control = { failRead: false, loseInput: false, truncate: false, ended: false, trusted: false, consoleFull: false }
  const input = () => calls.flatMap(c => c.op === 'terminal_write' ? [Buffer.from(c.data, 'base64').toString()] : []).join('')
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', msg => {
    if (/content security policy/i.test(msg.text())) errors.push(msg.text())
  })
  await page.route('**/', async (route) => {
    const response = await route.fetch()
    const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'nonce-abcdef123456'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'"
    await route.fulfill({
      response,
      headers: { ...response.headers(), 'content-security-policy': csp },
      body: (await response.text()).replace('<script ', '<script nonce="abcdef123456" '),
    })
  })
  await page.route('**/api/v1/session', route => route.fulfill({ json: { token: 'synthetic' } }))
  await page.route('**/api/v1/commands', async (route) => {
    const command: Command = route.request().postDataJSON()
    expect(route.request().headers().authorization).toBe('Bearer synthetic')
    const success = (value: object) => route.fulfill({ json: { ok: true, ...value } })
    if (command.op === 'snapshot') return success({ snapshot })
    calls.push(command)
    switch (command.op) {
      case 'pick_project': {
        const paths = command.previousProjectId ? [path, '/临时项目/项目二'] : [path]
        return success({ project: {
          id: command.previousProjectId ? 'combined' : 'picked', path, paths, pendingTrust: control.trusted ? [] : [path],
          terminalFullAccess: control.consoleFull,
          directoryAccess: paths.map(path => ({ path, enter: true, list: null, create: false })),
        } })
      }
      case 'confirm_project_trust':
        control.trusted = true
        return success({ id: 'picked' })
      case 'terminal_open':
        return success({ sessionId: 'active' })
      case 'terminal_read': {
        if (control.failRead) return route.abort()
        const cursor = command.cursor === 0 ? 6 : output.length // Split inside the first Chinese character.
        const data = output.subarray(command.cursor, cursor).toString('base64')
        const truncated = control.truncate
        control.truncate = false
        return success({ nextCursor: cursor, data, truncated, exited: control.ended })
      }
      case 'terminal_write':
        if (control.loseInput) return route.abort()
        return success({})
      case 'terminal_resize':
        return success({})
      case 'terminal_close':
        return success({})
      default:
        return route.fulfill({ status: 403, json: { ok: false, error: '不支持此操作。' } })
    }
  })
  await page.goto('/#ticket=fixture')
  await page.getByRole('button', { name: '交互式 CLI' }).click()
  return { calls, errors, control, input }
}

test('网页终端按能力开放，旧版不将网页操作降级为系统命令', async ({ page }) => {
  const { calls } = await fixture(page, false)
  await expect(page.getByRole('dialog')).toContainText('当前执行端不支持交互式 CLI')
  await expect(page.getByRole('radio')).toHaveCount(0)
  expect(calls).toEqual([])
})

test('网页终端核对目录，呈现审批样例，支持中文按键、调整大小和会话清理', async ({ page }) => {
  const { calls, input, errors, control } = await fixture(page)
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('radio', { name: 'Claude Code' }).check()
  await dialog.getByRole('radio', { name: '独立 API' }).check()
  await expect(dialog.getByRole('checkbox')).toBeDisabled()
  await dialog.getByRole('button', { name: '选择项目目录' }).click()
  await dialog.getByRole('button', { name: '信任目录' }).click()
  await expect(dialog.getByRole('radio', { name: 'Claude Code' })).toBeChecked()
  await expect(dialog.getByLabel('本次项目目录')).toBeFocused()
  await expect(dialog.getByLabel('系统权限预检')).toContainText('进入 允许 · 列出 未知 · 创建 拒绝')
  await expect(dialog.getByRole('radio', { name: '独立 API' })).toBeChecked()
  await expect(dialog.getByRole('checkbox')).not.toBeChecked()
  await dialog.getByRole('checkbox').check()
  await dialog.getByRole('button', { name: '打开网页终端' }).click()
  await expect(dialog.locator('.xterm-rows')).toContainText('等待审批')
  await expect(dialog.locator('.xterm-rows')).toContainText('允许修改示例文件？')
  await expect(dialog.locator('a')).toHaveCount(0)
  expect(calls.slice(0, 3)).toEqual([
    { op: 'pick_project' }, { op: 'confirm_project_trust', projectId: 'picked' },
    { op: 'terminal_open', backend: 'claude', mode: 'api', source: 'local', projectId: 'picked', authorized: true, cols: 80, rows: 24 },
  ])
  expect(input()).toBe('')
  const box = page.getByLabel('原版终端输入')
  await expect(box).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect.poll(input).toBe('\x1b[B\r')
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: 'jiancha', selectionStart: 7, selectionEnd: 7 })
  await expect(dialog.locator('.composition-view')).toContainText('jiancha')
  expect(input()).toBe('\x1b[B\r')
  await cdp.send('Input.insertText', { text: '检查项目' })
  await cdp.detach()
  await expect.poll(input).toBe('\x1b[B\r检查项目')
  await page.keyboard.press('Escape')
  await expect.poll(input).toBe('\x1b[B\r检查项目\x1b')
  await box.evaluate(node => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', 'yes\n')
    node.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  })
  await expect(dialog.getByRole('alert')).toContainText('已拦截')
  expect(input()).toBe('\x1b[B\r检查项目\x1b')
  await dialog.getByRole('button', { name: '知道了' }).click()
  await box.focus()
  await page.keyboard.press('F6')
  await expect(dialog.getByLabel('读屏模式')).toBeFocused()
  await page.setViewportSize({ width: 375, height: 667 })
  await expect.poll(() => calls.filter(c => c.op === 'terminal_resize').length).toBeGreaterThan(1)
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await page.setViewportSize({ width: 640, height: 360 })
  await expect(dialog.getByRole('button', { name: '结束终端' })).toBeInViewport({ ratio: 1 })
  expect(calls.filter(c => c.op === 'terminal_open')).toHaveLength(1)
  expect(calls.filter(c => c.op === 'terminal_close')).toHaveLength(0)
  control.ended = true
  await expect(dialog.getByRole('status')).toContainText('已结束')
  await expect(box).toHaveAttribute('readonly')
  await dialog.getByRole('button', { name: '完成' }).click()
  await expect.poll(() => calls.filter(c => c.op === 'terminal_close')).toEqual([{ op: 'terminal_close', sessionId: 'active' }])
  expect(errors).toEqual([])
})

test('网页终端只重试读取，丢失写回执需恢复输入，结束需明确确认', async ({ page }) => {
  const { calls, errors, input, control } = await fixture(page)
  control.trusted = true
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '选择项目目录' }).click()
  await dialog.getByRole('checkbox').check()
  await dialog.getByRole('button', { name: '打开网页终端' }).click()
  await expect(dialog.locator('.xterm-rows')).toContainText('等待审批')
  const box = page.getByLabel('原版终端输入')
  expect(calls.find(c => c.op === 'terminal_open')).toMatchObject({
    backend: 'codex', source: 'bundled', mode: 'login', codexMode: 'auto_review',
  })
  control.failRead = true
  await expect(dialog.getByRole('status')).toContainText('连接中断')
  await expect(box).toHaveAttribute('readonly')
  control.failRead = false
  await expect(dialog.getByRole('status')).toContainText('已连接')
  control.loseInput = true
  await box.press('Enter')
  await expect(dialog.getByRole('alert')).toContainText('停止发送')
  expect(input()).toBe('\r')
  control.loseInput = false
  await box.press('Enter')
  await dialog.getByRole('button', { name: '恢复输入' }).click()
  await box.press('n')
  await expect.poll(input).toBe('\rn')
  control.truncate = true
  await expect(dialog.getByRole('alert')).toContainText('超出缓存')
  await dialog.getByRole('button', { name: '结束终端' }).click()
  expect(calls.filter(c => c.op === 'terminal_close')).toHaveLength(0)
  await dialog.getByRole('button', { name: '确认结束' }).click()
  await expect(dialog).toHaveCount(0)
  expect(calls.filter(c => c.op === 'terminal_close')).toEqual([{ op: 'terminal_close', sessionId: 'active' }])
  expect(errors).toEqual([])
})

test('终端 Full Access 要二次确认，切换 CLI 重置授权，页面离开时仅关闭一次', async ({ page }) => {
  const { calls, control, errors } = await fixture(page)
  control.trusted = true
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '选择项目目录' }).click()
  await dialog.getByRole('button', { name: '添加目录' }).click()
  await expect(dialog.getByLabel('系统权限预检')).toContainText('项目二')
  await expect(dialog.getByRole('checkbox')).toBeEnabled()
  const confirm = dialog.getByRole('checkbox', { name: /有权使用/ })
  await confirm.check()
  await dialog.getByRole('combobox', { name: '终端审批模式' }).click()
  await page.getByRole('option', { name: 'Full Access' }).click()
  await expect(confirm).not.toBeChecked()
  await expect(confirm).toBeDisabled()
  const full = dialog.getByRole('checkbox', { name: /我确认使用 Full Access/ })
  await full.check()
  await confirm.check()
  await dialog.getByRole('radio', { name: 'Claude Code' }).check()
  await expect(confirm).not.toBeChecked()
  await expect(confirm).toBeDisabled()
  await expect(dialog.getByRole('alert')).toContainText('只能打开一个项目')
  await dialog.getByRole('radio', { name: 'Codex', exact: true }).check()
  await expect(full).not.toBeChecked()
  await full.check()
  await confirm.check()
  await dialog.getByRole('button', { name: '打开网页终端' }).click()
  await expect(dialog.locator('.xterm-rows')).toContainText('等待审批')
  expect(calls.find(c => c.op === 'terminal_open')).toMatchObject({
    backend: 'codex', source: 'bundled', projectId: 'combined', codexMode: 'full_access', fullAccessConfirmed: true,
  })
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')))
  await expect.poll(() => calls.filter(c => c.op === 'terminal_close').length).toBe(1)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused()
  await dialog.getByRole('button', { name: '确认结束' }).click()
  await expect(dialog).toHaveCount(0)
  expect(calls.filter(c => c.op === 'terminal_close')).toHaveLength(1)
  expect(errors).toEqual([])
})

test('无头 Full Access 只用于本机单独授权的内置 Codex 终端', async ({ page }) => {
  const { control } = await fixture(page, true, true)
  const dialog = page.getByRole('dialog')
  const help = dialog.getByText('没有本机目录选择器，如何授权？')
  await help.click()
  await expect(dialog.getByText('terminal-project 目录绝对路径')).toBeVisible()
  await help.click()
  const options = dialog.getByRole('combobox', { name: '终端审批模式' })
  const full = page.getByRole('option', { name: 'Full Access' })
  await options.click()
  await expect(full).toHaveCount(0)
  await page.getByRole('option', { name: '手动审批' }).click()
  control.consoleFull = true
  await dialog.getByRole('button', { name: '选择项目目录' }).click()
  await dialog.getByRole('button', { name: '信任目录' }).click()
  await expect(dialog.getByRole('button', { name: '添加目录' })).toHaveCount(0)
  await expect(dialog.getByRole('checkbox', { name: /有权使用/ })).toBeDisabled()
  await expect(dialog.getByRole('status')).toContainText('本机仅授权 Full Access')
  await options.click()
  await expect(full).toBeVisible()
  await full.click()
  await expect(dialog.getByRole('checkbox', { name: /我确认使用 Full Access/ })).not.toBeChecked()
  await dialog.getByRole('combobox', { name: '终端 Codex 来源' }).click()
  await page.getByRole('option', { name: '本机 Codex' }).click()
  await expect(options).toHaveText('请重选审批模式')
  await page.setViewportSize({ width: 320, height: 568 })
  expect(await options.locator('.cut').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await expect(dialog.getByRole('checkbox', { name: /我确认使用 Full Access/ })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '打开网页终端' })).toBeDisabled()
  await options.click()
  await expect(full).toHaveCount(0)
  await page.getByRole('option', { name: '手动审批' }).click()
  control.consoleFull = false
  await dialog.getByRole('button', { name: '重新选择项目' }).click()
  await dialog.getByRole('combobox', { name: '终端 Codex 来源' }).click()
  await page.getByRole('option', { name: '内置 Codex' }).click()
  await options.click()
  await expect(full).toHaveCount(0)
})

test('系统终端显示全局来源，网页终端独立选择且切换位置后撤销授权', async ({ page }) => {
  const { calls } = await fixture(page, true, false, true)
  const dialog = page.getByRole('dialog')
  const source = dialog.getByRole('combobox', { name: '终端 Codex 来源' })
  await expect(source).toContainText('内置 Codex')
  await dialog.getByRole('radio', { name: '系统终端' }).check()
  await expect(source).toHaveCount(0)
  await expect(dialog).toContainText('系统终端使用本机 Codex 0.180.0')
  await dialog.getByRole('checkbox').check()
  await dialog.getByRole('radio', { name: '当前网页' }).check()
  await expect(source).toContainText('内置 Codex')
  await expect(dialog.getByRole('checkbox')).not.toBeChecked()
  await expect(dialog.getByRole('button', { name: '打开网页终端' })).toBeDisabled()
  expect(calls.filter(c => ['open_interactive', 'terminal_open'].includes(c.op))).toEqual([])
})
