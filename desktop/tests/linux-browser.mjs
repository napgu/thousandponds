// Isolated Xvfb and synthetic SQLite profile set up by test_appimage_ime.sh.
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { chromium, expect } from '@playwright/test'

const [, , win, engine] = process.argv
const { HOME, DB, CHROMIUM_PATH, XDG_DATA_HOME } = process.env
if (process.platform !== 'linux' || !/^\d+$/.test(win) || !['fcitx','ibus','none','explicit'].includes(engine)
  || XDG_DATA_HOME !== join(HOME, 'data') || DB !== join(XDG_DATA_HOME, 'com.water555.thousandponds/local-v1/thousandponds.sqlite3')) {
  throw Error('Expected the isolated AppImage IME harness')
}
const run = (cmd, ...args) => execFileSync(cmd, args, { timeout: 5_000, encoding: 'utf8' }).trim()
const xdo = (...args) => run('xdotool', ...args)
const key = (...args) => xdo('key', '--delay', '120', ...args)
const db = new DatabaseSync(DB, { readOnly: true })
const tasks = () => db.prepare('SELECT prompt FROM tasks').all().map(row => row.prompt)
const readClipboard = () => run('python3', '-IB', '-c', `
import ctypes as c
gtk = c.CDLL("libgtk-3.so.0")
gtk.gtk_init(None, None)
gtk.gtk_clipboard_get.restype = gtk.gdk_atom_intern_static_string.restype = c.c_void_p
gtk.gtk_clipboard_wait_for_text.restype = c.c_char_p
atom = gtk.gdk_atom_intern_static_string(b"CLIPBOARD")
clip = gtk.gtk_clipboard_get(c.c_void_p(atom))
print((gtk.gtk_clipboard_wait_for_text(c.c_void_p(clip)) or b"").decode())
`)
let link
// WebKit can paint after the window is first visible.
for (let attempt = 0; attempt < 12; attempt++) {
  xdo('windowfocus', '--sync', win)
  key('ctrl+c')
  await delay(800)
  link = readClipboard()
  if (/^http:\/\/127\.0\.0\.1:\d+\/#ticket=[a-f0-9]{64}$/.test(link)) break
  link = undefined
}
if (!link) throw Error('The launcher did not copy a loopback link')
const browser = await chromium.launch({
  executablePath: CHROMIUM_PATH, headless: false, args: ['--ozone-platform=x11', '--gtk-version=3'],
})
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 820 } })
  await page.goto(link).catch(() => { throw Error('Could not open the local application') })
  await page.getByRole('button', { name: '输入测试', exact: true }).click()
  const draft = page.getByLabel('任务文本')
  await draft.click()
  await page.bringToFront()
  const chrome = xdo('search', '--onlyvisible', '--name', 'Thousand Ponds').split('\n').at(-1)
  xdo('windowfocus', '--sync', chrome)
  await expect(draft).toBeFocused()
  if (engine === 'fcitx') {
    run('fcitx5-remote', '-o')
    run('fcitx5-remote', '-s', 'pinyin')
    await expect.poll(() => run('fcitx5-remote')).toBe('2')
  } else if (engine === 'ibus') {
    try { run('ibus', 'engine', 'libpinyin') } catch { /* verify below */ }
    await expect.poll(() => run('ibus', 'engine')).toBe('libpinyin')
  }
  key('n', 'i', 'h', 'a', 'o')
  if (engine === 'fcitx' || engine === 'ibus') {
    await delay(400)
    key('Return')
    await expect(draft).toHaveValue('nihao')
    expect(tasks()).toEqual([])
    key('n', 'i', 'h', 'a', 'o')
    await delay(400)
    key('space')
    await expect(draft).toHaveValue('nihao你好')
    expect(tasks()).toEqual([])
  }
  key('Return')
  await expect.poll(tasks).toEqual([['fcitx', 'ibus'].includes(engine) ? 'nihao你好' : 'nihao'])
  console.log('PASS launcher → browser → keyboard → executor → SQLite', engine)
} finally {
  await browser.close()
  db.close()
}
