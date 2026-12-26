// The disposable Windows harness attaches to the *launcher* only to exercise
// its real copy action. The product runs in a separate, clean system browser.
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { chromium, expect } from '@playwright/test'

const run = promisify(execFile)
const launcher = /^http:\/\/tauri\.localhost\/(?:index\.html)?$/

export async function selectFolder(appId, folder) {
  const picker = join(import.meta.dirname, '../../scripts/windows_picker.ps1')
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', picker,
    String(appId), '为本次助手任务选择项目目录（可多选）', folder], { timeout: 25_000 })
}

async function copyLink(port, keyboard) {
  if (process.platform !== 'win32' || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535)
    throw Error('Expected a Windows launcher debugging port')
  const deadline = Date.now() + 30_000
  let client
  try {
    let window
    while (!window && Date.now() < deadline) {
      if (!client?.isConnected()) {
        client = await chromium.connectOverCDP('http://127.0.0.1:' + port, {
          noDefaults: true, timeout: 3000,
        }).catch(() => undefined)
      }
      const pages = client?.contexts().flatMap(c => c.pages()).filter(p => launcher.test(p.url())) ?? []
      if (pages.length > 1) throw Error('Multiple packaged launcher windows')
      window = pages[0]
      if (!window) await delay(250)
    }
    if (!window) throw Error('WebView2 launcher did not start')
    const open = window.getByRole('button', { name: '打开网页', exact: true })
    await open.waitFor({ timeout: 10_000 })
    await expect(window.getByRole('button')).toHaveCount(1)
    if (keyboard) await open.press('Control+c')
    else await open.click({ button: 'right' })
    const status = window.getByRole('status')
    await expect(status).toHaveText(/^(已复制|请手动复制)/, { timeout: 15_000 })
    await expect(open).toBeEnabled()
    if (!launcher.test(window.url())) throw Error('Launcher unexpectedly navigated')
    const fallback = window.getByLabel('一次性链接', { exact: true })
    if (await fallback.isVisible()) return await fallback.inputValue()
    // Only read the clipboard after a confirmed copy on this disposable VM.
    // Never forward unrelated contents or print any link in test output.
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command',
      String.raw`
        $ErrorActionPreference = 'Stop'
        Add-Type -AssemblyName System.Windows.Forms
        $text = [Windows.Forms.Clipboard]::GetText()
        if ($text -cnotmatch '^http://127\.0\.0\.1:[1-9][0-9]{0,4}/#ticket=[a-f0-9]{64}\z') { exit 1 }
        [Console]::Write($text)
        if ([Windows.Forms.Clipboard]::GetText() -ceq $text) { [Windows.Forms.Clipboard]::Clear() }
      `], { timeout: 10_000 }).catch(() => { throw Error('Could not read copied launcher ticket') })
    return stdout
  } finally {
    // Disconnect the diagnostic client without closing the installed app.
    await client?.close()
  }
}

export async function openBrowser(port, keyboard = false) {
  const link = await copyLink(port, keyboard)
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/#ticket=[a-f0-9]{64}$/.exec(link)
  if (!match || Number(match[1]) > 65535) throw Error('Unexpected launcher link format')
  const origin = new URL(link).origin
  const browser = await chromium.launch({ channel: 'chrome' })
    .catch(() => chromium.launch({ channel: 'msedge' }))
  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 820 }, locale: 'zh-CN', serviceWorkers: 'block',
    })
    page.setDefaultTimeout(15_000)
    const [session] = await Promise.all([
      page.waitForResponse(origin + '/api/v1/session'),
      page.goto(link),
    ])
    if (!session.ok() || page.url() !== origin + '/') throw Error()
    await page.getByRole('button', { name: '退出网页会话', exact: true }).waitFor()
    return { page, browser, origin }
  } catch {
    await browser.close()
    // Playwright navigation errors include the URL fragment. Do not log them.
    throw Error('Could not open the authenticated application from the launcher')
  }
}
