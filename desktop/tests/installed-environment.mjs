// Called only with the real packaged launcher's authenticated browser.
// Neither the installer nor the test passes in an image or a model credential.
import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })

async function prepareImage(panel) {
  const region = panel.getByRole('region', { name: '镜像准备' })
  const status = region.getByRole('status')
  await expect(status).toContainText('尚未准备镜像')
  const download = button(region, '下载并准备镜像')
  await expect(download).toBeDisabled()
  await region.getByRole('checkbox', { name: /我同意下载并核验/ }).check()
  await download.click()
  await expect(status).toContainText(/镜像已就绪|准备失败/, { timeout: 240_000 })
  await expect(region).toContainText('镜像已就绪')
  console.log('PASS  Installed launcher prepared its verified guest image with explicit consent')
}

async function exerciseGuest(page, version, id, accelerator, marker) {
  const dialog = page.getByRole('dialog')
  const state = dialog.getByRole('region', { name: '环境状态' })
  const first = accelerator === 'TCG'
  await expect(state).toContainText('已停止')
  await expect(state).toContainText(accelerator)
  await expect(state.locator('code')).toHaveText(id)
  console.log(`Checking installed ${accelerator} boot through the launcher`)
  await button(dialog, '启动环境').click()
  await expect(state).toContainText(/运行中|启动异常/, { timeout: first ? 320_000 : 200_000 })
  if ((await state.innerText()).includes('启动异常')) {
    throw Error(`Installed ${accelerator} boot failed. ${await dialog.getByRole('alert').innerText()}`)
  }
  await expect(state.getByRole('status')).toHaveText('运行中')
  await expect(state.locator('code')).toHaveText(id)
  await expect(state).toContainText(accelerator)
  await expect(state).toContainText('QEMU PID')
  await button(dialog, '打开环境终端').click()
  await expect(dialog).toContainText(id)
  await expect(dialog.getByRole('radio', { name: 'Shell', exact: true })).toBeChecked()
  const open = button(dialog, '打开网页终端')
  await expect(open).toBeDisabled()
  await dialog.getByRole('checkbox', { name: /授权本次在专属环境/ }).check()
  await open.click()
  await expect(dialog.getByRole('status').filter({ hasText: '已连接' })).toBeVisible({ timeout: 20_000 })
  const rows = dialog.locator('.xterm-rows')
  await dialog.getByLabel('原版终端输入').focus()
  // The hardware boot never receives the original marker in its command.
  // A fresh workspace, command echo or stale TCG output cannot satisfy readback.
  const probe = first
    ? `test ! -e probe && printf 'guest-%s\\n' ${marker} >probe && cat probe`
    : `test -f probe && printf 'persisted-%s\\n' "$(cat probe)"`
  await page.keyboard.insertText(`test "$PWD" = /workspace && test "$(id -u)" = 1000 && test "$(ls /sys/class/net)" = lo && ${probe} && codex --version`)
  await page.keyboard.press('Enter')
  await expect(rows).toContainText((first ? 'guest-' : 'persisted-guest-') + marker, { timeout: 30_000 })
  await expect(rows).toContainText('codex-cli ' + version, { timeout: 120_000 })
  await button(dialog, '结束终端').click()
  await button(dialog, '确认结束').click()
  await expect(dialog).toBeHidden({ timeout: 20_000 })
  await button(page, '管理专属环境').click()
  await expect(dialog).toContainText(id)
  await button(dialog, '停止环境').click()
  await expect(state).toContainText('已停止', { timeout: 45_000 })
  await expect(state).not.toContainText('QEMU PID')
  console.log(`PASS  Installed launcher booted ${accelerator}, ${first ? 'wrote the probe' : 'read the TCG probe'} in the offline guest, ran pinned Linux Codex and stopped`)
}

export async function exerciseInstalledEnvironment(page, { prepare = false, version } = {}) {
  const windows = process.platform === 'win32'
  const disposable = windows
    ? process.argv[2] === '--installed' && process.env.GITHUB_ACTIONS === 'true' &&
      process.env.RUNNER_ENVIRONMENT === 'github-hosted' && /^PondWeb[0-9a-f]{10}$/.test(process.env.USERNAME)
    : process.env.PONDS_LAUNCHER_TEST === '1'
  if (prepare && (!disposable || !version)) {
    throw Error('Image preparation needs the disposable installed launcher test')
  }
  if (!windows) {
    await button(page, '添加水系').click()
    await page.getByLabel('助手名称').fill('安装版环境验收')
    await button(page, '创建助手').click()
  }
  // Windows reuses the standard user's picker assistant after removing the project.
  await button(page, '助手设置').click()
  await button(page, '专属环境').click()
  const dialog = page.getByRole('dialog', { name: '专属环境', exact: true })
  const prerequisites = dialog.locator('.vm-prerequisites')
  const summary = prerequisites.locator(':scope > summary')
  const platform = windows ? 'Windows' : 'Linux'
  const hardware = windows ? 'WHPX' : 'KVM'
  const detected = async () => {
    await expect(summary).toContainText(/已检测到硬件支持|请检查硬件加速/)
    return (await summary.innerText()).includes('已检测到硬件支持')
  }
  await expect(summary).toContainText(platform)
  await expect(summary).toContainText(/缺少镜像|尚未准备镜像/)
  const hasQemu = (await summary.innerText()).includes('已找到 QEMU')
  if (prepare) expect(hasQemu).toBe(true)
  const initialHardware = await detected()
  await summary.click()
  await expect(prerequisites).toContainText(hardware)
  if (prepare) await prepareImage(prerequisites)
  await summary.click()

  const create = button(dialog, '创建专属环境')
  await expect(create).toBeDisabled()
  await expect(dialog.getByRole('combobox', { name: '镜像模板' })).toContainText('Codex')
  const backend = dialog.getByRole('combobox', { name: '虚拟化后端' })
  await expect(backend).toContainText(hardware)
  await backend.click()
  await page.getByRole('option', { name: /TCG/ }).click()
  await dialog.getByLabel('虚拟 CPU').fill('1')
  await dialog.getByLabel('内存 MiB').fill('1536')
  await dialog.getByLabel('磁盘 GiB').fill('1')
  await dialog.getByRole('checkbox', { name: /我同意为此助手/ }).check()
  await expect(create).toBeDisabled()
  await dialog.getByRole('checkbox', { name: /仅做可信测试/ }).check()
  await create.click()
  const state = dialog.getByRole('region', { name: '环境状态' })
  await expect(state).toContainText('已停止', { timeout: 15_000 })
  await expect(state).toContainText('TCG')
  const id = await state.locator('code').innerText()
  expect(id).toMatch(/^[a-f0-9-]{36}$/)
  if (prepare) {
    const marker = randomUUID().slice(0, 12)
    await exerciseGuest(page, version, id, 'TCG', marker)
    if (initialHardware || await detected()) {
      await button(dialog, '编辑环境配置').click()
      await expect(backend).toContainText('TCG')
      await backend.click()
      await page.getByRole('option', { name: hardware + ' 硬件加速', exact: true }).click()
      await expect(backend).toContainText(hardware)
      await expect(dialog.getByRole('checkbox', { name: /仅做可信测试/ })).toHaveCount(0)
      const save = button(dialog, '保存环境配置')
      await expect(save).toBeDisabled()
      await dialog.getByRole('checkbox', { name: /我同意按上述配置调整此环境/ }).check()
      await save.click()
      await exerciseGuest(page, version, id, hardware, marker)
    } else {
      await summary.click()
      const detail = prerequisites.locator(':scope > p')
      await expect(detail).toContainText(hardware)
      const diagnosis = [await summary.innerText(), await detail.innerText()].join(' ').replace(/\s+/g, ' ')
      console.log(`SKIP  ${platform} ${hardware} not exercised. ${diagnosis}`)
      await summary.click()
    }
  } else {
    await button(dialog, '启动环境').click()
    await expect(state).toContainText('启动异常', { timeout: 20_000 })
    await expect(dialog.getByRole('alert')).toContainText(hasQemu ? '镜像' : 'QEMU')
    await expect(button(dialog, '打开环境终端')).toBeDisabled()
    await expect(state).not.toContainText('QEMU PID')
    console.log('PASS  Missing VM dependency surfaced in the installed UI with the guest terminal disabled')
  }
  await dialog.getByText('删除专属环境', { exact: true }).click()
  const remove = button(dialog, '确认删除环境')
  await expect(remove).toBeDisabled()
  await dialog.getByLabel(/输入完整环境编号/).fill(id)
  await expect(remove).toBeDisabled()
  await dialog.getByRole('checkbox', { name: /永久删除此环境/ }).check()
  await remove.click()
  await expect(dialog).toBeHidden({ timeout: 15_000 })
  await expect(button(page, '管理专属环境')).toHaveCount(0)
  console.log('PASS  Environment deletion required the full ID and separate confirmation')
}
