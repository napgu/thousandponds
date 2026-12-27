// Only for disposable Linux and Windows tests. The Python harness supplies
// the loopback model and two temporary projects. The renderer, PTY and CLI are real.
import { chromium, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'

// Installed callers own their browser, native picker and confirmation window.
export async function exerciseTerminal(page, { prompts, replies, version, first, second, ticket }, installed) {
  const errors = []
  const onError = () => errors.push('page')
  const onResponse = response => {
    const path = new URL(response.url()).pathname
    if (response.status() >= 400 && path !== '/favicon.ico') errors.push(String(response.status()))
  }
  page.on('pageerror', onError)
  page.on('response', onResponse)
  try {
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
    for (const value of ['自动审核', basename(first ?? '甲 folder'), basename(second ?? '乙 folder')]) await visible(value)
    await expect(dialog.getByLabel('原版终端输入')).toBeFocused()
    await page.keyboard.type('yes', { delay: 70 })
    await page.keyboard.press('Enter')
    await visible('Ask Codex')
    await visible(version)
    await visible('fixture')
    await expect(dialog.getByLabel('原版终端输入')).toBeFocused()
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
    page.off('pageerror', onError)
    page.off('response', onResponse)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const request = JSON.parse(readFileSync(0, 'utf8'))
  const installed = request.program && await (await import('./linux-launcher.mjs')).launch(request.program)
  const browser = installed?.browser ?? await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  try {
    const page = installed?.page ?? await browser.newPage({ viewport: { width: 1460, height: 980 }, locale: 'zh-CN' })
    await exerciseTerminal(page, request, installed)
    if (installed && request.prepareVm) {
      const { exerciseInstalledEnvironment } = await import('./installed-environment.mjs')
      await exerciseInstalledEnvironment(page, { prepare: true, version: request.version })
    }
  } finally {
    if (installed) await installed.close()
    await browser.close()
  }
}
