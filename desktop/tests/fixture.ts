import { execFileSync, spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test as base, expect, type Page } from '@playwright/test'
import type { Command, Reply } from '../src/ipc'

// Keep the browser bridge test-only. The Rust example uses the desktop dispatcher
// with a temporary file database and offline model, CLI, login and vault fixtures.
export function start(gateway?: { port: number; open: (authorization: string) => void }) {
  const meta = execFileSync(
    'cargo',
    [
      'metadata',
      '--no-deps',
      '--format-version=1',
      '--locked',
      '--manifest-path',
      '../crates/runtime/Cargo.toml',
    ],
    { encoding: 'utf8' },
  )
  const bin = join(
    JSON.parse(meta).target_directory,
    'debug',
    'examples',
    process.platform === 'win32' ? 'desktop_fixture.exe' : 'desktop_fixture',
  )
  const proc = spawn(bin, [], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, THOUSANDPONDS_CONNECT_FIXTURE_PORT: gateway?.port.toString() },
  })
  const exited = new Promise((resolve) => proc.once('exit', resolve))
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  let chain = Promise.resolve()
  function dispatch(request: Command) {
    const result = chain.then(async () => {
      proc.stdin.write(JSON.stringify(request) + '\n')
      const line = await lines.next()
      if (line.done) throw new Error('桌面测试进程提前退出')
      // Only the test's simulated OS browser receives the authorization URL.
      const { fixtureAuthorization, ...reply } = JSON.parse(line.value) as Reply & { fixtureAuthorization?: string }
      if (fixtureAuthorization) gateway?.open(fixtureAuthorization)
      return reply
    })
    chain = result.then(
      () => {},
      () => {},
    )
    return result
  }
  return {
    dispatch,
    async close() {
      await chain
      proc.stdin.end()
      expect(await exited).toBe(0)
    },
  }
}

const session = 'test-session'

export async function expectOnlySession(page: Page) {
  const storage = await page.evaluate(() => ({ local: { ...localStorage }, tab: { ...sessionStorage } }))
  expect(storage).toEqual({ local: {}, tab: { 'thousandponds.web.session.v1': session } })
}

// Simulate the installed host's capabilities over the actual Web transport.
// No desktop globals, private page bindings or bypass of ticket exchange.
export async function connect(page: Page, send: (request: Command) => Promise<Reply>) {
  await page.route('**/api/v1/session', async route => {
    expect(route.request().postDataJSON()).toEqual({ ticket: 'isolated' })
    await route.fulfill({ json: { token: session } })
  })
  await page.route('**/api/v1/commands', async route => {
    const request = route.request()
    expect(request.headers().authorization).toBe('Bearer ' + session)
    let reply: Reply
    try {
      reply = await send(request.postDataJSON())
    } catch {
      return route.abort()
    }
    if (reply.ok && 'snapshot' in reply && !reply.snapshot.webFeatures) {
      reply = { ...reply, snapshot: { ...reply.snapshot, webFeatures: {
        installed: true, nativeTerminal: true, terminal: false, fullAccess: true, projectPicker: true,
      } } }
    }
    await route.fulfill({ json: reply })
  })
  await page.goto('/#ticket=isolated')
}

export const test = base.extend<{ app: Page }>({
  app: async ({ page, baseURL }, use) => {
    const runtime = start()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('request', (r) => {
      if (new URL(r.url()).origin !== baseURL) errors.push('检测到外发请求')
    })
    try {
      await connect(page, runtime.dispatch)
      await use(page)
      expect(errors).toEqual([])
    } finally {
      await page.close()
      await runtime.close()
    }
  },
})
export { expect }
