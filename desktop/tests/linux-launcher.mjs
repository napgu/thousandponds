// Only run inside test_linux_launcher.py's fresh Xvfb, D-Bus and XDG home.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, expect } from '@playwright/test'

const xdo = (...args) => execFileSync('xdotool', args, { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const keys = (...args) => xdo('key', '--delay', '110', ...args)

async function focus(title, pid) {
  let id
  await expect.poll(() => {
    try {
      id = xdo('search', '--onlyvisible', '--all', ...(pid ? ['--pid', pid] : []), '--name', '^' + title + '$')
      if (!/^\d+$/.test(id)) return false
      xdo('windowfocus', '--sync', id)
      return true
    } catch { return false }
  }, { message: 'Expected one isolated GTK window for ' + title, timeout: 30_000 }).toBe(true)
  return id
}

// WebKit may still be painting when the window becomes visible. A successful
// copy in this private X server proves the button is interactive. Discard
// the copied link and click Open once, even if GTK lost keyboard focus.
async function activateLauncher() {
  const win = await focus('千潭阁')
  const check = `
import ctypes as c, re
gtk = c.CDLL("libgtk-3.so.0")
gtk.gtk_init(None, None)
gtk.gtk_clipboard_get.restype = gtk.gdk_atom_intern_static_string.restype = c.c_void_p
gtk.gtk_clipboard_wait_for_text.restype = c.c_char_p
atom = gtk.gdk_atom_intern_static_string(b"CLIPBOARD")
clip = gtk.gtk_clipboard_get(c.c_void_p(atom))
text = gtk.gtk_clipboard_wait_for_text(c.c_void_p(clip)) or b""
if not re.fullmatch(rb"http://127[.]0[.]0[.]1:[1-9][0-9]{0,4}/#ticket=[a-f0-9]{64}", text):
    raise SystemExit(1)
`
  await expect.poll(async () => {
    xdo('windowfocus', '--sync', win)
    keys('ctrl+c')
    await delay(800)
    try {
      execFileSync('python3', ['-IB', '-c', check], { timeout: 5000, stdio: 'ignore' })
      return true
    } catch { return false }
  }, { message: 'The launcher did not copy a local link', timeout: 30_000 }).toBe(true)
  const size = xdo('getwindowgeometry', '--shell', win)
  const width = Number(size.match(/^WIDTH=(\d+)$/m)?.[1])
  const height = Number(size.match(/^HEIGHT=(\d+)$/m)?.[1])
  if (width < 340 || height < 240 || !width || !height) throw Error('Unexpected launcher geometry')
  xdo('windowraise', win)
  xdo('windowfocus', '--sync', win)
  xdo('mousemove', '--window', win, String(Math.floor(width / 2)), '109', 'click', '1')
  return xdo('getwindowpid', win)
}

export async function launch(program) {
  if (process.platform !== 'linux' || process.env.PONDS_LAUNCHER_TEST !== '1' ||
      process.env.XDG_DATA_HOME !== join(process.env.HOME, 'data')) throw Error('Disposable desktop required')
  const app = spawn(program, [], { stdio: 'ignore' })
  app.unref()
  const pid = await activateLauncher()
  const profile = join(process.env.HOME, 'browser/DevToolsActivePort')
  await expect.poll(() => existsSync(join(process.env.HOME, 'handler-invoked')),
    { message: 'Default browser handler was not invoked', timeout: 15_000 }).toBe(true)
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
    const chooser = await focus('选择本次使用的项目目录（可多选）', pid)
    // Recent has no selected folder. Start in the isolated home instead.
    keys('alt+Home')
    await delay(500)
    keys('ctrl+l')
    await delay(350)
    keys('ctrl+v')
    await delay(600)
    keys('Return')
    // GTK may first complete the typed path with a trailing slash. Only
    // finish navigating while the same chooser still owns keyboard focus.
    await delay(700)
    if (xdo('getwindowfocus', '-f') === chooser) keys('Return')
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
  await activateLauncher()
  let fresh
  await expect.poll(() => {
    fresh = context.pages().find(tab => !previous.has(tab) && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(tab.url()))
    return Boolean(fresh)
  }, { message: 'Restarted launcher did not open a fresh browser session', timeout: 30_000 }).toBe(true)
  await fresh.setViewportSize({ width: 1460, height: 980 })
  return fresh
}
