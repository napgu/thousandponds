// Only the disposable Windows smoke harness enables the launcher endpoint.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect } from '@playwright/test'
import { openBrowser, selectFolder } from './windows-browser.mjs'

const [, , port, action, appId] = process.argv
if (!['consent', 'enable', 'disable', 'restored'].includes(action) || !/^[1-9]\d*$/.test(appId))
  throw Error('Expected a known Windows smoke action and launcher PID')

const run = promisify(execFile)
const { browser, page, origin } = await openBrowser(port, action === 'restored')
const button = name => page.getByRole('button', { name, exact: true })
const cli = button('交互式 CLI')
const dialog = page.getByRole('dialog', { name: '交互式 CLI', exact: true })
const consent = dialog.getByRole('checkbox', { name: /有权使用/ })
const start = dialog.getByRole('button', { name: '打开网页终端' })

// Exercise only the installed app's independently displayed API confirmation.
// Never send global keys, approve a login or Full Access, or enter a credential.
async function confirmIndependentApi() {
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
    using namespace System.Windows.Automation
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $proc = Get-Process -Id ${appId}
    if ($proc.Path -ne (Join-Path $env:LOCALAPPDATA '千潭阁\thousandponds.exe')) { throw 'Unexpected owner' }
    $owner = [PropertyCondition]::new([AutomationElement]::ProcessIdProperty, $proc.Id)
    $until = [DateTime]::UtcNow.AddSeconds(12)
    do {
      $windows = [AutomationElement]::RootElement.FindAll([TreeScope]::Children, $owner)
      foreach ($w in $windows) {
        if ($w.Current.Name -ne '千潭阁 · 本机确认') { continue }
        $controls = $w.FindAll([TreeScope]::Descendants, [Condition]::TrueCondition)
        if (!($controls | Where-Object { $_.Current.Name -like '网页请求操作独立 API 终端。*' })) { continue }
        $ok = @($controls | Where-Object { $_.Current.Name -eq '允许本次使用' -and
          $_.Current.ControlType -eq [ControlType]::Button -and $_.Current.IsEnabled })
        if ($ok.Count -eq 1) {
          $ok[0].GetCurrentPattern([InvokePattern]::Pattern).Invoke()
          exit 0
        }
      }
      Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $until)
    throw 'Independent API confirmation not found on installed launcher'
  `], { timeout: 20_000 })
}

async function exerciseTerminal() {
  // windows_picker.ps1 checks this inherited ACL and the real dialog's owner.
  const docs = join(process.env.USERPROFILE, 'Documents')
  await mkdir(docs, { recursive: true })
  const root = await mkdtemp(join(docs, 'ponds-cli-'))
  const folder = join(root, 'Terminal project')
  try {
    await run('icacls.exe', [root, '/grant', '*S-1-5-32-545:(OI)(CI)(M)'])
    await mkdir(folder)
    await dialog.getByRole('radio', { name: '当前网页' }).check()
    await expect(dialog.getByRole('radio', { name: '独立 API' })).toBeChecked()
    await expect(dialog.getByRole('combobox', { name: '终端 Codex 来源' })).toHaveText('内置 Codex')
    await button('选择项目目录').click()
    await selectFolder(appId, folder)
    const trust = page.getByRole('dialog', { name: '信任项目目录？', exact: true })
    await expect(trust.getByRole('list', { name: '待信任的实际目录' }).locator('bdi')).toHaveText([folder])
    await trust.getByRole('button', { name: '信任目录' }).click()
    const access = dialog.getByLabel('系统权限预检')
    await expect(access.locator('code')).toHaveText([folder])
    await expect(access).toContainText('进入 允许 · 列出 允许 · 创建 允许')
    await consent.check()
    await dialog.getByRole('combobox', { name: '终端审批模式' }).click()
    await page.getByRole('option', { name: '手动审批' }).click()
    await expect(consent).not.toBeChecked()
    await expect(start).toBeDisabled()
    await consent.check()
    await start.click()
    await confirmIndependentApi()
    const terminal = page.getByRole('dialog', { name: 'Codex · 独立 API', exact: true })
    const output = terminal.locator('.xterm-rows')
    await expect(output).toContainText('推理 URL', { timeout: 30_000 })
    await expect(output).toContainText(/Codex 来源\s*内置/)
    await expect(output).toContainText('由本人审批额外权限')
    // Verify PTY echo without Enter. No URL, credential or CLI is submitted.
    await terminal.getByLabel('原版终端输入').focus()
    await page.keyboard.type('offline')
    await expect(output).toContainText('offline', { timeout: 10_000 })
    await button('结束终端').click()
    await button('确认结束').click()
    await terminal.waitFor({ state: 'hidden', timeout: 25_000 })
    await button('全局设置').click()
    const trusted = page.getByRole('region', { name: '已信任的项目目录' })
    await expect(trusted.locator('bdi')).toHaveText([folder])
    await trusted.getByRole('button', { name: '撤销信任' }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    console.log('PASS  Installed native picker, permissions, API approval and --native-tui prompt')
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}

try {
  await cli.waitFor()
  if (action === 'consent') {
    await cli.click()
    await expect(dialog.getByRole('radio', { name: '保留登录' })).toBeChecked()
    const system = dialog.getByRole('radio', { name: '系统终端' })
    // On a checkout with the PTY runtime, a missing location switch is a
    // regression. Prior runtimes offer only the original system terminal.
    if (existsSync(join(import.meta.dirname, '../../crates/runtime/src/interactive/pty.rs')))
      await expect(system).toBeVisible()
    const web = await system.isVisible()
    if (web) {
      await expect(dialog.getByRole('radio', { name: '当前网页' })).toBeChecked()
      await expect(dialog.getByRole('radio', { name: 'Codex', exact: true })).toBeChecked()
      await expect(start).toBeDisabled()
      await expect(consent).toBeDisabled()
      await expect(button('选择项目目录')).toBeEnabled()
      await system.check()
    }
    await expect(consent).not.toBeChecked()
    await expect(button('选择项目目录')).toBeDisabled()
    await expect(dialog.getByRole('radio', { name: '保留登录' })).toBeChecked()
    await consent.check()
    await expect(button('选择项目目录')).toBeEnabled()
    await dialog.getByRole('radio', { name: '独立 API' }).check()
    await expect(consent).not.toBeChecked()
    await expect(button('选择项目目录')).toBeDisabled()
    if (web && process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted') {
      await exerciseTerminal()
    } else {
      await button('取消').click()
    }
  } else if (action === 'enable' || action === 'disable') {
    await button('全局设置').click()
    await expect(page.getByText('此版本尚未配置更新签名。', { exact: true })).toBeVisible()
    await expect(button('检查更新')).toBeDisabled()
    await expect(button('打开发布页')).toBeEnabled()
    console.log('PASS  Unconfigured build blocks online updates and offers the release page')
    await button(action === 'enable' ? '开启登录时启动' : '关闭登录时启动').click()
  }
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await cli.waitFor()
  if (page.url() !== origin + '/') throw Error('Expected the authenticated browser application throughout')
  console.log('PASS  Installed launcher and system browser', action)
} finally {
  await browser.close()
}
