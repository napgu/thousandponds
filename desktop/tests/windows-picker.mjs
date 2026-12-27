// Disposable GitHub Windows VM. The installed test has a loopback-only CLI fixture.
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { expect } from '@playwright/test'
import { openBrowser, selectFolder } from './windows-browser.mjs'
import { exerciseTerminal } from './native-pty.mjs'

if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    existsSync(join(process.env.LOCALAPPDATA, 'com.water555.thousandponds', 'local-v1'))) {
  throw Error('Expected a disposable Windows runner with an empty application profile')
}

const run = promisify(execFile)
const installed = process.argv[2] === '--installed'
if (process.argv.length !== (installed ? 3 : 2)) throw Error('Unexpected picker test arguments')
const name = basename(process.env.USERPROFILE)
if (installed && (!/^PondWeb[0-9a-f]{10}$/.test(name) ||
    join(import.meta.dirname, '../..') !== join(process.env.SystemDrive + '\\', name) ||
    process.env.LOCALAPPDATA !== join(process.env.USERPROFILE, 'AppData/Local'))) {
  throw Error('Expected the staged picker in a disposable standard user profile')
}
const exe = installed
  ? join(process.env.LOCALAPPDATA, '千潭阁/thousandponds.exe')
  : join(import.meta.dirname, '../../target/debug/thousandponds.exe')
if (!existsSync(exe)) throw Error('Missing test launcher')
const docs = join(process.env.USERPROFILE, 'Documents')
await mkdir(docs, { recursive: true })
const fixture = installed ? JSON.parse(readFileSync(0, 'utf8')) : null
const root = installed ? null : await mkdtemp(join(docs, 'ponds-picker-'))
const plain = installed ? fixture.first : join(root, '普通 目录')
const repo = installed ? fixture.second : join(root, 'Git 项目')
const child = join(plain, '历史 子目录')
let app, browser, page

async function launch() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  app = spawn(exe, [], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
    },
    stdio: 'inherit',
  })
  await once(app, 'spawn')
  // Use the launcher's actual copy action with an isolated Chrome/Edge profile.
  const session = await openBrowser(port, installed)
  browser = session.browser
  page = session.page
}
async function stop() {
  await browser?.close().catch(() => {})
  // Closing the window just hides the app. Stop only this test's process.
  if (!app?.pid) return
  if (app.exitCode === null && app.signalCode === null && app.kill()) await once(app, 'exit')
  // The child owns no database. It exits on stdin EOF after its host stops.
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
      $web = Get-CimInstance Win32_Process -Filter "Name='thousandponds.exe' AND ParentProcessId=${app.pid}"
      if (!$web) { exit 0 }
      Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Orphaned web child after launcher exit'
  `], { timeout: 15_000 })
  app = undefined
}

try {
  // Reproduce the inherited Users Modify rule that blocked the .13 picker.
  if (!installed) await run('icacls.exe', [root, '/grant', '*S-1-5-32-545:(OI)(CI)(M)'])
  await mkdir(child, { recursive: true })
  await run('git', ['init', '--quiet', repo])
  await launch()
  const button = name => page.getByRole('button', { name, exact: true })
  const setupDialog = page.getByRole('dialog')
  await button('全局设置').click()
  await button('供应商设置').click()
  await button('添加供应商').click()
  await setupDialog.getByLabel('供应商名称').fill('本机验收')
  await setupDialog.getByLabel('服务 URL').fill('https://example.invalid/v1')
  await setupDialog.getByLabel('API Key').fill('only-a-test-credential-42')
  await setupDialog.getByLabel('自定义模型').fill('test-model')
  await button('保存供应商').click()
  await setupDialog.waitFor({ state: 'hidden' })
  await button('添加水系').click()
  await setupDialog.getByLabel('助手名称').fill('选择验收')
  await button('创建助手').click()
  await setupDialog.waitFor({ state: 'hidden' })

  async function pick(action, folder, decision, expected = folder) {
    await button(action).click()
    await selectFolder(app.pid, folder)
    const trust = page.getByRole('dialog', { name: '信任项目目录？', exact: true })
    if (decision) {
      await expect(trust.getByRole('list', { name: '待信任的实际目录' }).locator('bdi')).toHaveText([folder], { timeout: 10_000 })
      await trust.getByRole('button', { name: decision, exact: true }).click()
      await trust.waitFor({ state: 'hidden' })
    }
    if (decision === '取消') {
      await expect(button('选择项目')).toBeEnabled()
      await expect(page.locator('.project-path')).toHaveCount(0)
    } else {
      await expect(page.locator('.project-path bdi')).toHaveText(expected, { timeout: 10_000 })
      await expect(trust).toHaveCount(0)
    }
    console.log('PASS  Native Windows picker', action, decision ?? 'already trusted')
  }
  await pick('选择项目', plain, '取消')
  await pick('选择项目', plain, '信任目录')
  await pick('更换项目', repo, '信任目录')
  await pick('添加目录', plain, null, `@1  ${repo}\n@2  ${plain}`)
  await button('移除项目').click()
  await expect(button('选择项目')).toBeEnabled()

  await stop()
  await launch()
  await page.getByRole('region', { name: '我的水系' }).getByRole('button', { name: '选择验收' }).click()
  await pick('选择项目', child)
  await pick('添加目录', repo, null, `@1  ${child}\n@2  ${repo}`)
  await button('移除项目').click()
  if (installed) {
    // Use the real native picker again. The same trusted roots must be
    // accepted after restart without creating any new trust records.
    await page.setViewportSize({ width: 1460, height: 980 })
    const dialog = page.getByRole('dialog')
    const opening = page.waitForRequest(r => r.method() === 'POST' &&
      r.url() === new URL('/api/v1/commands', page.url()).href && r.postDataJSON().op === 'terminal_open',
    { timeout: 60_000 })
    opening.catch(() => {})
    await exerciseTerminal(page, fixture, {
      async pick(action, path) {
        await dialog.getByRole('button', { name: action, exact: true }).click()
        await selectFolder(app.pid, path)
        await expect(dialog.getByLabel('系统权限预检').locator('code'))
          .toHaveText(path === plain ? [plain] : [plain, repo], { timeout: 10_000 })
      },
      async confirm() {
        expect((await opening).postDataJSON()).toEqual({
          op: 'terminal_open', authorized: true, backend: 'codex', source: 'bundled', mode: 'login',
          projectId: expect.any(String), codexMode: 'auto_review', cols: 80, rows: 24,
        })
        await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
          join(import.meta.dirname, '../../scripts/windows_api_confirmation.ps1'),
          String(app.pid), '千潭阁', '千潭阁 · 本机确认'], { timeout: 25_000 })
      },
    })
  }
  await button('全局设置').click()
  const trusted = page.getByRole('region', { name: '已信任的项目目录' })
  await expect(trusted.locator('bdi')).toHaveCount(2)
  const row = trusted.getByRole('listitem').filter({ has: page.getByText(plain, { exact: true }) })
  await row.getByRole('button', { name: '撤销信任', exact: true }).click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await pick('选择项目', child, '取消')
  console.log('PASS  Launcher, system browser, inherited trust and revocation')
  if (installed) {
    const { exerciseInstalledEnvironment } = await import('./installed-environment.mjs')
    await exerciseInstalledEnvironment(page)
    if (fixture.prepareVm) {
      // Same authenticated launcher, after the failed environment was explicitly removed.
      await exerciseInstalledEnvironment(page, { prepare: true, version: fixture.version })
    }
  }
} finally {
  await stop()
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 })
}
