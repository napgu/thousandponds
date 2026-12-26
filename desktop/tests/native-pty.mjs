// Invoked only by test_native_pty.py --browser or test_linux_launcher.py on disposable hosts.
// Production renderer, single-use URL, real executor, PTY and CLI. The Python
// harness supplies only the loopback upstream and two temporary directories.
import { chromium, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'

const { ticket, prompts, replies, version, program, first, second } = JSON.parse(readFileSync(0, 'utf8'))
const installed = program && await (await import('./linux-launcher.mjs')).launch(program)
const browser = installed?.browser ?? await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
try {
  const page = installed?.page ?? await browser.newPage({ viewport: { width: 1460, height: 980 }, locale: 'zh-CN' })
  const errors = []
  page.on('pageerror', () => errors.push('page'))
  page.on('response', response => {
    const path = new URL(response.url()).pathname
    if (response.status() >= 400 && path !== '/favicon.ico') errors.push(String(response.status()))
  })
  // Never print Playwright's URL-bearing navigation diagnostic.
  if (!installed) await page.goto(ticket).catch(() => { throw Error('Could not open the temporary local Web session') })
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('交互式 CLI').click()
  const dialog = page.getByRole('dialog')
  if (installed) {
    await installed.pick('选择项目目录', first)
    await installed.pick('添加目录', second)
  } else {
    await dialog.getByRole('button', { name: '选择项目目录', exact: true }).click()
    await button('信任目录').click()
  }
  await dialog.getByRole('checkbox', { name: /有权使用/ }).check()
  await button('打开网页终端').click()
  if (installed) await installed.confirm()
  const rows = dialog.locator('.xterm-rows')
  const visible = async (value) => expect(rows).toContainText(value, { timeout: 45_000 })
  await visible('其他输入取消')
  for (const value of ['自动审核', '甲 folder', '乙 folder']) await visible(value)
  await expect(dialog.getByLabel('原版终端输入')).toBeFocused()
  await page.keyboard.type('yes', { delay: 70 })
  await page.keyboard.press('Enter')
  await visible('Ask Codex')
  await visible(version)
  for (const [index, prompt] of prompts.entries()) {
    await page.keyboard.type(prompt, { delay: 65 })
    await visible(prompt)
    await page.keyboard.press('Enter')
    await visible(replies[index])
  }
  await button('结束终端').click()
  await button('确认结束').click()
  await expect(dialog).toHaveCount(0, { timeout: 20_000 })
  expect(errors).toEqual([])
} finally {
  if (installed) await installed.close()
  await browser.close()
}
