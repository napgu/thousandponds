// Installed updater-fixture on a disposable runner. Only the real launcher
// supplies the URL. No injected IPC, credentials or public release requests.
import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { openBrowser } from './windows-browser.mjs'

const [, , port, action] = process.argv
if (process.platform !== 'win32' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535 ||
    !['cross', 'manifest', 'signature', 'installer', 'busy', 'upgrade', 'reopened'].includes(action)) {
  throw Error('Expected a disposable Windows runner, local WebView2 port and known action')
}

const previous = '0.1.0'
const next = '0.1.1-preview.15'
const assistant = '升级验收 Windows'
async function exercise(page) {
  page.setDefaultTimeout(15_000)
  const button = name => page.getByRole('button', { name, exact: true })
  if (action === 'cross') {
    await button('添加水系').click()
    await page.getByLabel('助手名称', { exact: true }).fill(assistant)
    await button('创建助手').click()
    await page.getByRole('heading', { name: assistant, exact: true }).waitFor()
    await button('助手设置').click()
    const row = page.getByRole('dialog').locator('dt').filter({ hasText: /^编号$/ })
    const id = await row.locator('+ dd').textContent()
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Expected synthetic assistant ID')
    console.log('TEST-ID=' + id)
    await button('关闭').click()
  }
  if (action === 'reopened') await button(assistant).waitFor()
  const updates = page.getByRole('region', { name: '软件更新' })
  if (!(await updates.isVisible())) await button('全局设置').click()
  await updates.getByText('当前版本 ' + (action === 'reopened' ? next : previous), { exact: true }).waitFor()
  const installed = button('下载并安装')
  const preview = updates.getByRole('radio', { name: '预览版' })
  const error = updates.getByRole('alert')
  if (action === 'cross') {
    await expect(updates.getByRole('radio', { name: '正式版' })).toBeChecked()
  } else if (action === 'manifest') {
    // The controlled input changes only after Rust has persisted the channel.
    await preview.click()
    await expect(preview).toBeChecked()
  } else {
    await expect(preview).toBeChecked()
  }
  await button('检查更新').click()
  if (action === 'cross' || action === 'manifest') {
    await expect(error).toContainText(action === 'cross' ? /通道|签名/ : /签名/)
    await expect(installed).toHaveCount(0)
    return
  }
  if (action === 'reopened') {
    await updates.getByText('已是当前渠道的最新版本。', { exact: true }).waitFor()
    await expect(installed).toHaveCount(0)
    return
  }
  await updates.getByText('可用版本 ' + next, { exact: true }).waitFor()
  const note = updates.getByRole('note', { name: '更新说明' })
  const source = await readFile(new URL('../../release-notes/' + next + '.md', import.meta.url), 'utf8')
  if ((await note.textContent()) !== source.replaceAll('\r\n', '\n')) {
    throw Error('Installed UI did not display the exact signed release text')
  }
  const approve = updates.getByRole('checkbox', { name: '确认退出千潭阁并安装此版本' })
  await expect(approve).not.toBeChecked()
  await expect(installed).toBeDisabled()
  await approve.check()
  await expect(installed).toBeEnabled()
  // The installed host can exit during a successful handoff. Wait for
  // the browser's request to settle before closing our separate browser.
  // PowerShell checks actual replacement, relaunch and data retention.
  const [request] = await Promise.all([
    page.waitForRequest(r => r.url() === session.origin + '/api/v1/commands' &&
      r.method() === 'POST' && r.postDataJSON().op === 'install_update'),
    installed.click(),
  ])
  const response = await request.response()
  if (action !== 'upgrade') {
    if (!response?.ok()) throw Error('Expected an update rejection from the installed host')
    const rejection = { busy: /终端/, installer: /校验/, signature: /签名/ }
    await expect(error).toContainText(rejection[action], { timeout: 15_000 })
    await expect(installed).toHaveCount(0)
  }
}

const session = await openBrowser(port)
try {
  await exercise(session.page)
  console.log('Installed updater UI step completed', action)
} catch (error) {
  // Only the dedicated, locally generated fixture contains synthetic content.
  const settings = session.page.getByRole('region', { name: '软件更新' })
  const state = await settings?.textContent({ timeout: 1000 }).catch(() => '')
  console.error('Installed update step', action, state?.slice(0, 240) ?? 'No settings panel')
  throw error
} finally {
  await session.browser.close()
}
