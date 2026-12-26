// Only run inside test_linux_launcher.py's fresh Xvfb, D-Bus and XDG home.
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, expect } from '@playwright/test'

const xdo = (...args) => execFileSync('xdotool', args, { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const keys = (...args) => xdo('key', '--delay', '110', ...args)

async function focus(title, pid) {
  let id
  await expect.poll(() => {
    try {
      id = xdo('search', '--onlyvisible', ...(pid ? ['--pid', pid] : []), '--name', '^' + title + '$')
      if (!/^\d+$/.test(id)) return false
      xdo('windowfocus', '--sync', id)
      return true
    } catch { return false }
  }, { message: 'Expected one isolated GTK window for ' + title, timeout: 30_000 }).toBe(true)
  return id
}

export async function launch(program) {
  if (process.platform !== 'linux' || process.env.PONDS_LAUNCHER_TEST !== '1' ||
      process.env.XDG_DATA_HOME !== join(process.env.HOME, 'data')) throw Error('Disposable desktop required')
  const app = spawn(program, [], { stdio: 'ignore' })
  app.unref()
  const win = await focus('千潭阁')
  const pid = xdo('getwindowpid', win)
  const profile = join(process.env.HOME, 'browser/DevToolsActivePort')
  // Wait for WebKit to focus the only button, then activate it from the keyboard.
  await delay(1500)
  keys('Return')
  let port
  await expect.poll(() => {
    try { port = Number(readFileSync(profile, 'utf8').split('\n')[0]) } catch { return false }
    return Number.isInteger(port) && port > 0 && port <= 65535
  }, { message: 'Launcher did not open the registered browser', timeout: 30_000 }).toBe(true)
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { noDefaults: true })
  const context = browser.contexts()[0]
  let page
  await expect.poll(() => {
    page = context.pages().find(p => /^http:\/\/127\.0\.0\.1:\d+\/$/.test(p.url()))
    return Boolean(page)
  }, { timeout: 15_000 }).toBe(true)
  await page.setViewportSize({ width: 1460, height: 980 })
  await context.grantPermissions(['clipboard-write'], { origin: new URL(page.url()).origin })
  console.log('PASS installed launcher opened the registered browser and exchanged its ticket')
  async function pick(action, path) {
    await page.bringToFront()
    await page.evaluate(value => navigator.clipboard.writeText(value), path)
    await page.getByRole('button', { name: action, exact: true }).click()
    await focus('选择本次使用的项目目录（可多选）', pid)
    keys('ctrl+l')
    await delay(350)
    keys('ctrl+v')
    await delay(600)
    keys('Return')
    const trust = page.getByRole('dialog', { name: '信任项目目录？' })
    await expect(trust.getByRole('list', { name: '待信任的实际目录' }).locator('bdi')).toHaveText([path], { timeout: 15_000 })
    await trust.getByRole('button', { name: '信任目录' }).click()
    await expect(page.getByLabel('本次项目目录')).toContainText(path)
    console.log('PASS native folder selection and trust', action)
  }
  async function confirm() {
    await focus('千潭阁 · 本机确认', pid)
    keys('Return')
  }
  async function close() {
    const cdp = await browser.newBrowserCDPSession()
    await cdp.send('Browser.close').catch(() => {})
    app.kill()
  }
  return { browser, page, pick, confirm, close }
}

// AppImage replaces itself through fexecve. Wait for its new launcher rather
// than starting another copy or reusing the old page's session.
export async function reopen(page) {
  const context = page.context()
  const previous = new Set(context.pages())
  await focus('千潭阁')
  await delay(1500)
  keys('Return')
  let fresh
  await expect.poll(() => {
    fresh = context.pages().find(tab => !previous.has(tab) && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(tab.url()))
    return Boolean(fresh)
  }, { message: 'Restarted launcher did not open a fresh browser session', timeout: 30_000 }).toBe(true)
  await fresh.setViewportSize({ width: 1460, height: 980 })
  return fresh
}
