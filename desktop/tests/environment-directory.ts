import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { expect, type Locator, type Page, type Request } from '@playwright/test'
import type { Command } from '../src/ipc'

// Even a guest error may contain a path, file data or credentials. Print
// only fixed diagnostic phrases, never the raw reply or a request object.
function safeReason(value: unknown) {
  const reasons = [
    '目标项目已存在', '请先结束专属环境的任务和终端', '专属环境繁忙', '环境标识、配额或确认不正确',
    '专属环境已停止或连接已断开', '专属环境未运行或已中断', '专属环境未在限时内响应',
    '专属环境通信协议不匹配', '未能确认目录导入结果', '客机项目传输失败', '请核对路径、权限和磁盘空间',
    '请检查项目是否存在、文件类型、访问权限和磁盘空间', '请使用安全的相对路径', '项目清单无效',
    '仅支持 UTF-8 文本', '重复路径', '路径过长', '项目目录项过多', '拒绝导出链接',
    '未收到执行端的有效回执', '未收到操作回执', '无法核对目录内容', '无法连接本机后台',
    'Permission denied', 'No space left on device', 'timed out', 'Read-only file system',
  ]
  return reasons.filter(reason => typeof value === 'string' && value.includes(reason)).join('，') || '错误信息已隐藏'
}

async function submitDirectory(
  page: Page, button: Locator, op: 'import_environment_project' | 'export_environment_project',
  checkRendered: () => Promise<void>,
) {
  const receipt = page.waitForResponse(response => response.url().endsWith('/api/v1/commands') &&
    response.request().postDataJSON().op === op, { timeout: 60_000 }).then(async response => {
    const reply = await response.json().catch(() => null)
    return { status: response.status(), ok: reply?.ok === true, reason: safeReason(reply?.error) }
  }).catch(() => null)
  await button.click()
  const result = await receipt
  if (result?.ok) {
    try {
      await checkRendered()
      return
    } catch { /* Report the sanitized UI error below. */ }
  }
  const alerts = await page.locator('dialog[open] [role=alert]').allTextContents().catch(() => [])
  const status = !result ? '未收到回执' : 'HTTP ' + result.status + ' · ' + (result.ok ? '成功但页面未更新' : result.reason)
  throw Error(op + ' · ' + status + (alerts.length ? ' · ' + safeReason(alerts.join('\n')) : ''))
}

// Exercise Chromium's native directory selection and ZIP download from a
// disposable project. No real user directory is enumerated.
export async function transferProject(page: Page, host: string, environmentId: string, marker: string) {
  const folder = join(host, 'demo')
  const file = 'lib/检查.py'
  const body = '# ' + marker + '\n'
  for (const dir of ['lib', 'dist', 'node_modules', '.private']) mkdirSync(join(folder, dir), { recursive: true })
  writeFileSync(join(folder, 'README.md'), 'Demo')
  writeFileSync(join(folder, file), body)
  for (const name of ['dist/a.txt', 'node_modules/b.txt', '.private/c.txt', 'id_rsa', 'secrets.json', 'ordinary.pem'])
    writeFileSync(join(folder, name), 'excluded-canary-' + marker)
  const dialog = page.getByRole('dialog')
  const button = (name: string) => dialog.getByRole('button', { name, exact: true })
  const sent: Command[] = []
  const listener = (request: Request) => {
    if (!request.url().endsWith('/api/v1/commands')) return
    const data = request.postDataJSON()
    if (data.op === 'import_environment_project' || data.op === 'export_environment_project') sent.push(data)
  }
  page.on('request', listener)
  try {
    await dialog.getByText('导入或导出项目目录', { exact: true }).click()
    const picker = dialog.getByLabel('选择本机项目目录')
    const destination = dialog.getByLabel('环境内项目目录名')
    const confirm = dialog.getByRole('checkbox', { name: /我已核对清单/ })
    const send = button('确认导入项目')
    await expect(send).toBeDisabled()
    await picker.setInputFiles(folder)
    const list = dialog.getByRole('region', { name: '项目文件清单' })
    await expect(list).toContainText('2 个文件')
    await expect(list).toContainText('已跳过')
    await expect(list).not.toContainText('secrets.json')
    await list.getByRole('button', { name: /检查\.py/ }).click()
    await expect(list.getByLabel(/文件预览/)).toHaveValue(body)
    await confirm.check()
    await destination.fill('../blocked')
    await expect(confirm).not.toBeChecked()
    await expect(send).toBeDisabled()
    await destination.fill('project')
    await confirm.check()
    expect(sent.length).toBe(0)
    await submitDirectory(page, send, 'import_environment_project', () =>
      expect(dialog.getByText('已导入 /workspace/project，共 2 个文件。')).toBeVisible({ timeout: 60_000 }))
    const imported = sent[0]
    expect(sent.length).toBe(1)
    expect(imported.op === 'import_environment_project' && isDeepStrictEqual({
      ...imported, files: [...imported.files].sort((a, b) => a.path < b.path ? -1 : 1),
    }, { op: 'import_environment_project', environmentId, authorized: true, path: 'project',
      files: [{ path: 'README.md', content: 'Demo' }, { path: file, content: body }] })).toBe(true)
    expect(JSON.stringify(sent).includes('excluded-canary-')).toBe(false)
    await dialog.getByRole('radio', { name: '导出目录' }).check()
    const read = button('读取并预览项目')
    await expect(read).toBeDisabled()
    await dialog.getByRole('checkbox', { name: /我授权将此目录/ }).check()
    await submitDirectory(page, read, 'export_environment_project', () =>
      expect(list).toContainText('2 个文件', { timeout: 60_000 }))
    expect(isDeepStrictEqual(sent[1], { op: 'export_environment_project', environmentId, authorized: true, path: 'project' })).toBe(true)
    await list.getByRole('button', { name: /检查\.py/ }).click()
    await expect(list.getByLabel(/文件预览/)).toHaveValue(body)
    const saving = page.waitForEvent('download')
    await button('下载 pond-project.zip').click()
    const saved = await saving
    expect(saved.suggestedFilename()).toBe('pond-project.zip')
    // Verify the stored ZIP and UTF-8 names without extracting any files.
    execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-IB', '-c', [
      'import sys, zipfile',
      'with zipfile.ZipFile(sys.argv[1]) as z:',
      "    assert sorted(z.namelist()) == ['project/README.md', sys.argv[2]]",
      '    assert all(f.compress_type == zipfile.ZIP_STORED for f in z.infolist())',
      "    assert z.read('project/README.md') == b'Demo'",
      '    assert z.read(sys.argv[2]) == sys.argv[3].encode()',
    ].join('\n'), await saved.path(), 'project/' + file, body])
    expect(sent.length).toBe(2)
  } finally {
    page.off('request', listener)
  }
}
