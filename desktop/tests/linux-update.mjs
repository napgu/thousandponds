// Only the app's own launcher opens the browser. No page hooks, API calls,
// service credentials or production services are used by this test.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { expect } from '@playwright/test'
import { launch, reopen } from './linux-launcher.mjs'

const [, , previous, next] = process.argv
const { HOME, XDG_DATA_HOME, APPIMAGE_EXTRACT_AND_RUN } = process.env
if (process.platform !== 'linux' || process.getuid() === 0 || APPIMAGE_EXTRACT_AND_RUN !== '1' ||
    !/\/ponds-upd-[\w-]+\/session$/.test(HOME) || XDG_DATA_HOME !== join(HOME, 'data') ||
    previous !== '0.1.0' || !/^0\.1\.1-preview\.[1-9]\d*$/.test(next)) throw Error('Isolated update test required')
const work = dirname(HOME)
const image = join(work, 'ThousandPonds.AppImage')
const notes = await readFile(new URL('../../release-notes/' + next + '.md', import.meta.url), 'utf8')
const assistant = '升级验收 Linux'
const button = (page, name) => page.getByRole('button', { name, exact: true })
const panel = page => page.getByRole('region', { name: '软件更新' })
const backups = async () => (await readdir(work)).filter(file => file.startsWith('.ThousandPonds-backup-'))

async function digest() {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(image)) hash.update(chunk)
  return hash.digest('hex')
}

function checkProfile(channel) {
  const db = new DatabaseSync(join(XDG_DATA_HOME, 'com.water555.thousandponds/local-v1/thousandponds.sqlite3'),
    { readOnly: true })
  try {
    expect(db.prepare('PRAGMA integrity_check').get().integrity_check).toBe('ok')
    expect(db.prepare('PRAGMA user_version').get().user_version).toBe(5)
    expect(db.prepare('SELECT count(*) AS n FROM services').get().n).toBe(0)
    expect(db.prepare('SELECT count(*) AS n FROM tasks').get().n).toBe(0)
    const rows = db.prepare('SELECT id, name FROM assistants').all()
    expect(rows).toHaveLength(1)
    expect(rows[0].name).toBe(assistant)
    expect(rows[0].id).toMatch(/^[a-f0-9-]{36}$/)
    expect(db.prepare('SELECT channel FROM desktop_updates WHERE id=1').get()?.channel ?? 'stable').toBe(channel)
    return rows[0].id
  } finally { db.close() }
}

async function settings(page, version) {
  await button(page, '全局设置').click()
  const updates = panel(page)
  await updates.getByText('当前版本 ' + version, { exact: true }).waitFor()
  await expect(button(page, '检查更新')).toBeEnabled()
  return updates
}

async function check(page, mode) {
  await writeFile(join(work, 'mode.tmp'), mode)
  await rename(join(work, 'mode.tmp'), join(work, 'mode'))
  await button(page, '检查更新').click()
}

async function approve(page, version) {
  const updates = panel(page)
  await updates.getByText('可用版本 ' + version, { exact: true }).waitFor()
  const note = updates.getByRole('note', { name: '更新说明' })
  expect(await note.textContent()).toBe(notes.replaceAll('\r\n', '\n'))
  const consent = updates.getByRole('checkbox', { name: '确认退出千潭阁并安装此版本' })
  await expect(consent).not.toBeChecked()
  await expect(button(page, '下载并安装')).toBeDisabled()
  await consent.check()
  await button(page, '下载并安装').click()
}

async function reject(page, reason, original) {
  await expect(panel(page).getByRole('alert')).toContainText(reason, { timeout: 30_000 })
  await expect(button(page, '下载并安装')).toHaveCount(0)
  expect(await digest()).toBe(original)
  expect(await backups()).toHaveLength(0)
  await expect(button(page, '检查更新')).toBeEnabled()
  console.log('PASS rejected', reason.source, 'and left the running AppImage unchanged')
}

async function lockedImage(page, original) {
  // Keep a separate reader on the real file. Acknowledgement from cat only
  // arrives after flock acquired its lock. No package should be fetched.
  const reader = spawn('flock', ['-s', '-n', image, 'cat'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exit = once(reader, 'exit')
  try {
    reader.stdin.write('ready\n')
    const [marker] = await Promise.race([once(reader.stdout, 'data'), exit])
    if (marker?.toString().trim() !== 'ready') throw Error('Cannot acquire the isolated AppImage lock')
    await check(page, 'valid')
    await approve(page, next)
    await reject(page, /请先结束前台终端/, original)
  } finally {
    reader.stdin.end()
    expect((await exit)[0]).toBe(0)
  }
}

const original = await digest()
const session = await launch(image)
let page = session.page
try {
  page.setDefaultTimeout(15_000)
  await button(page, '添加水系').click()
  await page.getByLabel('助手名称', { exact: true }).fill(assistant)
  await button(page, '创建助手').click()
  await page.getByRole('heading', { name: assistant, exact: true }).waitFor()
  const identity = checkProfile('stable')
  const updates = await settings(page, previous)
  await expect(updates.getByRole('radio', { name: '正式版' })).toBeChecked()
  await check(page, 'valid')
  await reject(page, /签名|通道/, original)
  const preview = updates.getByRole('radio', { name: '预览版' })
  await preview.click()
  await expect(preview).toBeChecked()
  await check(page, 'missing')
  await reject(page, /尚未提供当前平台/, original)
  await check(page, 'tampered')
  await reject(page, /签名/, original)
  for (const [mode, reason] of [['bad-signature', /签名/], ['altered', /安装包校验/]]) {
    await check(page, mode)
    await approve(page, next)
    await reject(page, reason, original)
  }
  await lockedImage(page, original)
  expect(checkProfile('preview')).toBe(identity)
  await check(page, 'valid')
  await approve(page, next)
  await expect(updates.getByRole('progressbar', { name: '下载进度' })).toBeVisible({ timeout: 10_000 })
  await expect.poll(backups, { timeout: 45_000 }).toHaveLength(1)
  await expect.poll(digest, { timeout: 15_000 }).not.toBe(original)
  await delay(500)
  page = await reopen(page)
  page.setDefaultTimeout(15_000)
  await button(page, assistant).waitFor()
  const current = await settings(page, next)
  await expect(current.getByRole('radio', { name: '预览版' })).toBeChecked()
  await check(page, 'valid')
  await current.getByText('已是当前渠道的最新版本。', { exact: true }).waitFor()
  await expect(button(page, '下载并安装')).toHaveCount(0)
  expect(checkProfile('preview')).toBe(identity)
  console.log('PASS AppImage Web upgrade', previous, '→', next, 'restart, retained SQLite profile and channel')
} catch (error) {
  const visible = await panel(page).textContent({ timeout: 1000 }).catch(() => '')
  console.error('Update panel:', visible?.slice(0, 220) ?? 'Unavailable')
  throw error
} finally {
  await session.close()
}
