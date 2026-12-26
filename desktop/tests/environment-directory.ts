import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page, type Request } from '@playwright/test'
import type { Command } from '../src/ipc'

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
    expect(sent).toEqual([])
    await send.click()
    await expect(dialog.getByText('已导入 /workspace/project，共 2 个文件。')).toBeVisible({ timeout: 60_000 })
    expect(sent).toEqual([{ op: 'import_environment_project', environmentId, authorized: true, path: 'project', files:
      expect.arrayContaining([{ path: 'README.md', content: 'Demo' }, { path: file, content: body }]) }])
    expect(sent[0].op === 'import_environment_project' && sent[0].files.length).toBe(2)
    expect(JSON.stringify(sent)).not.toContain('excluded-canary-')
    await dialog.getByRole('radio', { name: '导出目录' }).check()
    const read = button('读取并预览项目')
    await expect(read).toBeDisabled()
    await dialog.getByRole('checkbox', { name: /我授权将此目录/ }).check()
    await read.click()
    await expect(list).toContainText('2 个文件', { timeout: 60_000 })
    expect(sent[1]).toEqual({ op: 'export_environment_project', environmentId, authorized: true, path: 'project' })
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
    expect(sent).toHaveLength(2)
  } finally {
    page.off('request', listener)
  }
}
