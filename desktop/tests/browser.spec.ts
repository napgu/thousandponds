import { expect, test as base, type Page } from '@playwright/test'
import { choose, combo, expectOptions } from './choices'
import { start } from './fixture'
import type { Command } from '../src/ipc'

// Exercise the browser transport against the isolated Rust example. The
// session, OS capability probes and connection failures below are simulated.
function scenario() {
  return {
    preferences: { ctrlToSend: false, defaultDelegation: true },
    installed: false, fullAccess: false, offline: false, loseReply: false,
    actions: [] as string[],
  }
}

const test = base.extend<{ bridge: ReturnType<typeof scenario> }>({
  bridge: async ({ page, baseURL }, use) => {
    const bridge = scenario()
    const runtime = start()
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== baseURL) {
        errors.push('检测到外部请求')
        return route.abort()
      }
      if (url.pathname === '/api/v1/session') return route.fulfill({ json: { token: 'synthetic' } })
      if (url.pathname !== '/api/v1/commands') return route.continue()
      expect(request.headers().authorization).toBe('Bearer synthetic')
      const command: Command = request.postDataJSON()
      if (command.op !== 'snapshot') bridge.actions.push(command.op)
      if (bridge.offline) return route.abort()
      if (command.op === 'set_web_preferences') {
        bridge.preferences = { ctrlToSend: command.ctrlToSend, defaultDelegation: command.defaultDelegation }
        if (bridge.loseReply) return route.abort()
        return route.fulfill({ json: { ok: true, id: null } })
      }
      if (command.op === 'update_status') {
        return route.fulfill({ json: { ok: true, update: {
          currentVersion: '1.0.0', channel: 'stable', availability: 'ready',
          phase: 'idle', candidate: null, downloaded: 0, message: null,
        } } })
      }
      const json = await runtime.dispatch(command)
      if (json.ok && 'snapshot' in json) {
        json.snapshot.autostart = bridge.installed ? false : null
        json.snapshot.linuxCredentials = bridge.installed
        json.snapshot.webFeatures = {
          installed: bridge.installed, fullAccess: bridge.fullAccess, projectPicker: true,
          terminal: false, nativeTerminal: false,
        }
        json.snapshot.webPreferences = bridge.preferences
      }
      if (json.ok && 'project' in json && json.project) {
        json.project.directoryAccess = json.project.paths.map(path => ({ path, enter: true, list: null, create: false }))
      }
      return route.fulfill({ json })
    })
    try {
      await page.goto('/#ticket=isolated')
      await expect(page.getByRole('heading', { name: '建立第一条水系' })).toBeVisible()
      await use(bridge)
      expect(errors).toEqual([])
    } finally {
      await page.close()
      await runtime.close()
    }
  },
})

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const dialog = (page: Page) => page.getByRole('dialog')

test('窄屏导航、浏览器历史和模型长列表可用键盘操作，选词不提交表单', async ({ page, bridge }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const menu = button(page, '打开导航')
  await menu.press('Enter')
  await expect(button(page, '交互式 CLI')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toBeFocused()
  await menu.press('Enter')
  await button(page, '全局设置').press('Enter')
  await expect(combo(dialog(page), '发送快捷键')).toBeFocused()
  await expect(dialog(page).getByRole('link', { name: '发布页' })).toBeVisible()
  await button(page, '供应商设置').click()
  await expect(button(page, '一键接入百川阁')).toBeEnabled()
  await button(page, '添加供应商').click()
  const last = '中文长模型名称'.repeat(16) + '-Lite'
  const names = Array.from({ length: 256 }, (_, i) => 'test-' + i).concat(last)
  await dialog(page).getByLabel('自定义模型').fill(names.join('\n'))
  const model = combo(dialog(page), '默认模型')
  await model.click()
  const search = page.getByRole('searchbox', { name: '筛选默认模型' })
  await expect(search).toBeFocused()
  const list = page.getByRole('listbox')
  const rows = list.getByRole('option')
  await expect(rows).toHaveCount(names.length)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 })
  await search.press('Enter')
  await expect(search).toBeFocused()
  await cdp.send('Input.insertText', { text: '中文' })
  await expect(rows).toHaveText([last])
  await button(page, '清空筛选').click()
  await search.press('ArrowDown')
  await search.press('End')
  await expect(rows.last()).toBeInViewport({ ratio: 0.99 })
  await expect(search).toBeInViewport({ ratio: 0.99 })
  await search.press('Home')
  await expect(rows.first()).toBeInViewport({ ratio: 0.99 })
  await search.press('End')
  await search.press('Enter')
  await expect(model).toHaveText(last)
  await model.press('Enter')
  await expect(list.getByRole('option', { selected: true })).toBeInViewport({ ratio: 0.99 })
  await page.keyboard.press('Escape')
  await expect(model).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(button(page, '添加供应商')).toBeFocused()
  await page.goBack()
  await expect(page.getByRole('heading', { name: '建立第一条水系' })).toBeVisible()
  await page.goForward()
  await page.reload()
  await expect(button(page, '添加供应商')).toBeVisible()
  expect(await page.evaluate(() => history.state)).toEqual({ name: 'providers' })
  expect(bridge.actions).toEqual([])
})

async function createAssistant(page: Page) {
  await button(page, '全局设置').click()
  await button(page, '供应商设置').click()
  await button(page, '添加供应商').click()
  await dialog(page).getByLabel('供应商名称').fill('离线服务')
  await dialog(page).getByLabel('服务 URL').fill('https://example.invalid/v1')
  await dialog(page).getByLabel('API Key').fill('only-a-synthetic-key')
  await dialog(page).getByLabel('自定义模型').fill('example-model')
  await button(page, '保存供应商').click()
  await button(page, '添加水系').click()
  await dialog(page).getByLabel('助手名称').fill('网页助手')
  await button(page, '创建助手').click()
}

test('网页内配置供应商并选择项目，窄屏可查看系统权限、输入任务并核对授权', async ({ page, bridge }) => {
  await createAssistant(page)
  const draft = page.getByLabel('任务文本')
  await draft.fill('临时任务')
  await expectOptions(combo(page, 'Codex 审批模式'), ['自动审核', '手动审批'])
  for (const [width, height] of [[800, 480], [641, 480], [640, 480], [320, 568]]) {
    await page.setViewportSize({ width, height })
    await expect(draft).toHaveValue('临时任务')
    await expect(button(page, '发送')).toBeInViewport({ ratio: 0.99 })
    await expect(page.locator('.history')).toBeInViewport({ ratio: 0.99 })
  }
  await button(page, '选择项目').click()
  const access = dialog(page).getByRole('region', { name: '系统权限预检' })
  await expect(access).toContainText('进入 允许 · 列出 未知 · 创建 拒绝')
  await button(page, '信任目录').click()
  await expect(button(page, '添加目录')).toBeEnabled()
  bridge.fullAccess = true
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await page.getByTitle('审批与交互选项').click()
  await choose(combo(page, 'Codex 审批模式'), 'Full Access')
  await button(page, '发送').click()
  await expect(access).toContainText('创建 拒绝')
  await expect(dialog(page)).toContainText('发送后还需在本机确认')
  await expect(button(page, '授权并发送')).toBeDisabled()
  await page.keyboard.press('Escape')
  expect(bridge.actions).toEqual(['save_provider', 'create_assistant', 'pick_project', 'confirm_project_trust'])
  expect(JSON.stringify(await page.evaluate(() => history.state))).not.toMatch(/临时任务|synthetic|demo/)
  await button(page, '移除项目').click()
  await expect(combo(page, 'Codex 审批模式')).toHaveText('自动审核')
  await page.getByTitle('审批与交互选项').click()
  await button(page, '发送').click()
  await expect(page.locator('.history article')).toContainText('已完成')
  await button(page, '打开导航').click()
  await button(page, '任务记录').click()
  const detail = page.locator('.task-info')
  await expect(detail).toContainText('临时任务')
  expect(await detail.evaluate(el => el.clientWidth)).toBeGreaterThan(260)
  expect(await page.locator('.content').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('偏好保存后等待快照时仍可关闭设置，不重发也不重新打开', async ({ page, bridge }) => {
  await button(page, '全局设置').click()
  const shortcut = combo(dialog(page), '发送快捷键')
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  // Delay only the refresh following the acknowledged write. A slow local
  // executor must never cause the first click on Close to be discarded.
  await page.route('**/api/v1/commands', async route => {
    if (bridge.actions.includes('set_web_preferences') && route.request().postDataJSON().op === 'snapshot')
      await hold
    await route.fallback()
  })
  const saved = page.waitForResponse(r => r.url().endsWith('/api/v1/commands') &&
    r.request().postDataJSON().op === 'set_web_preferences')
  await choose(shortcut, /^Ctrl \+ Enter 发送/)
  expect((await saved).ok()).toBe(true)
  await expect(dialog(page)).toContainText('正在保存偏好设置')
  await expect(button(page, '供应商设置')).toBeDisabled()
  const refreshed = page.waitForResponse(r => r.url().endsWith('/api/v1/commands') &&
    r.request().postDataJSON().op === 'snapshot')
  try {
    await button(page, '关闭').click()
    await expect(dialog(page)).toHaveCount(0, { timeout: 2000 })
  } finally {
    release()
  }
  await (await refreshed).finished()
  await expect(button(page, '全局设置')).toBeFocused()
  await expect(dialog(page)).toHaveCount(0)
  await button(page, '全局设置').click()
  await expect(shortcut).toHaveText(/^Ctrl \+ Enter 发送/)
  expect(bridge.actions).toEqual(['set_web_preferences'])
})

test('设置从执行端读取，断开后重连不补发写操作且保留设置窗口', async ({ page, bridge }) => {
  await button(page, '全局设置').click()
  const shortcut = combo(dialog(page), '发送快捷键')
  await choose(shortcut, /^Ctrl \+ Enter 发送/)
  await expect(shortcut).toHaveText(/^Ctrl \+ Enter 发送/)
  bridge.loseReply = true
  const delegation = dialog(page).getByLabel(/新建助手时默认授权/)
  await delegation.uncheck()
  await expect(dialog(page).getByRole('alert')).toContainText('未收到操作回执')
  await expect(delegation).not.toBeChecked()
  bridge.offline = true
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(dialog(page).getByRole('alert')).toContainText('无法连接本机后台')
  // Keep the bridge offline through the click. A background poll could
  // otherwise reconnect and correctly remove the button before activation.
  await dialog(page).getByRole('button', { name: '重新连接' }).click()
  await expect(shortcut).toBeDisabled()
  bridge.offline = false
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(shortcut).toBeEnabled()
  await page.reload()
  await button(page, '全局设置').click()
  await expect(shortcut).toHaveText(/^Ctrl \+ Enter 发送/)
  await expect(delegation).not.toBeChecked()
  expect(await page.evaluate(() => localStorage.length)).toBe(0)
  expect(bridge.actions).toEqual(['set_web_preferences', 'set_web_preferences'])
})

test('安装包网页按执行端能力展示启动、凭证与更新，打开设置不触发安装', async ({ page, bridge }) => {
  await button(page, '全局设置').click()
  await expect(button(page, '开启登录时启动')).toHaveCount(0)
  await expect(button(page, '检查更新')).toHaveCount(0)
  bridge.installed = true
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(button(page, '开启登录时启动')).toBeEnabled()
  await expect(button(page, '检查凭证库')).toBeEnabled()
  await expect(button(page, '检查更新')).toBeEnabled()
  expect(bridge.actions).toEqual(['update_status'])
})

test('刷新保留所选会话和新会话状态，草稿不写入历史也不重发', async ({ page, bridge }) => {
  await createAssistant(page)
  const draft = page.getByLabel('任务文本')
  const session = combo(page, '选择会话')
  const articles = page.locator('.history article')
  for (const prompt of ['第一条会话', '第二条会话']) {
    await button(page, '新会话').click()
    await draft.fill(prompt)
    await draft.press('Enter')
    await expect(articles).toContainText('本地测试应答：' + prompt)
  }
  await choose(session, /^第一条会话/)
  await expect(articles).toContainText('第一条会话')
  await draft.fill('尚未发送')
  await button(page, '全局设置').click()
  await page.goBack()
  await expect(dialog(page)).toBeHidden()
  expect(await page.evaluate(() => history.state)).toEqual({
    name: 'assistant', id: expect.any(String), session: await session.getAttribute('data-value'),
  })
  await page.reload()
  await expect(session).toContainText('第一条会话')
  await expect(draft).toBeEmpty()
  await expect(articles).toContainText('第一条会话')
  await button(page, '新会话').click()
  await page.reload()
  await expect(session).toHaveText('新会话')
  expect(bridge.actions.filter(op => op === 'submit')).toHaveLength(2)
})
