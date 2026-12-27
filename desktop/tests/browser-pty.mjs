// Run from the integrated repo root on a disposable Linux or Windows host:
// CHROMIUM_PATH=/path/to/chrome node desktop/tests/browser-pty.mjs <distribution>
// The browser, both packaged executables, PTY and bundled Codex are real.
// Only the Responses provider is synthetic. Never pass an existing profile.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, expect } from '@playwright/test'

const win = process.platform === 'win32'
assert(win || process.platform === 'linux')
assert(process.argv.length === 3, 'Expected the unpacked distribution directory')
const { version, platforms } = JSON.parse(readFileSync('scripts/codex.json', 'utf8'))
const dist = realpathSync(process.argv[2])
const suffix = win ? '.exe' : ''
const binary = join(dist, 'codex-agent', 'codex' + suffix)
const pin = platforms[process.platform + '-x64']
assert.equal(statSync(binary).size, pin.size)
const digest = createHash('sha256')
for await (const chunk of createReadStream(binary)) digest.update(chunk)
assert.equal(digest.digest('hex'), pin.sha256)

const tag = () => randomBytes(6).toString('hex')
const key = 'synthetic-' + tag() + tag()
const prompt = '检查目录' + tag()
const interrupt = '取消测试' + tag()
const reason = 'Verify temporary directory ' + tag()
const answer = 'Verified' + tag()
const model = 'fixture'
// The Windows launcher restores the OS Temp folder for login mode. Codex
// refuses to create helper aliases in a CODEX_HOME beneath that folder.
// Keep the entire fixture in a fresh sibling of Temp on disposable runners.
const base = win ? process.env.LOCALAPPDATA : tmpdir()
assert(base, 'Expected a local profile on the disposable Windows runner')
const home = realpathSync(mkdtempSync(join(base, 'ponds-pty-')))
const config = join(home, 'config')
const data = join(home, 'private')
const project = join(home, '甲 folder')
const extra = join(home, '乙 folder')
const env = { HOME: home, CODEX_HOME: config, LANG: 'C.UTF-8', TMPDIR: join(home, 'tmp'), PATH: '/usr/bin:/bin' }
if (win) {
  for (const name of ['SystemRoot', 'SystemDrive', 'WINDIR', 'ProgramFiles', 'ProgramData', 'PATH']) {
    env[name] = process.env[name]
  }
  Object.assign(env, { USERPROFILE: home, APPDATA: config, LOCALAPPDATA: home, TEMP: env.TMPDIR, TMP: env.TMPDIR })
}

let calls = 0
let interrupted = false
let providerError
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/responses')
    assert(!req.headers.authorization)
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) {
      body += chunk
      assert(body.length < 2 ** 20)
    }
    assert(!body.includes(key))
    const payload = JSON.parse(body)
    assert(payload.stream && payload.model === model)
    const id = tag()
    let item = {
      id: 'msg_' + id, type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: payload.tools?.length ? answer : '{"title":"Terminal fixture"}', annotations: [] }],
    }
    if (payload.tools?.length) {
      assert(JSON.stringify(payload.input).includes(prompt))
      if (calls === 2) {
        assert(JSON.stringify(payload.input).includes(interrupt))
        assert(JSON.stringify(payload.input).includes(answer), 'Missing previous CLI turn')
        calls++
        // Keep the second turn open. Ctrl+C must abort its real HTTP stream
        // without sending another command or closing the whole terminal.
        res.once('close', () => { interrupted = true })
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(': waiting for interruption\n\n')
        return
      }
      assert(calls < 2)
      if (calls++ === 0) {
        assert(payload.tools.some(tool => tool.name === 'exec_command'))
        // This fixed, read-only command requests an explicit one-time approval.
        // Do not use a command from the web page, the CLI or fixture inputs.
        item = {
          id: 'fc_' + id, type: 'function_call', call_id: 'call_check', name: 'exec_command', status: 'completed',
          arguments: JSON.stringify({
            cmd: win ? '(Get-Location).Path' : 'pwd', login: false,
            sandbox_permissions: 'require_escalated', justification: reason,
          }),
        }
      } else {
        const reply = payload.input.find(event => event.type === 'function_call_output' && event.call_id === 'call_check')
        assert(reply && String(reply.output).includes(project), 'Unexpected CLI working directory')
      }
    }
    const base = { id: 'resp_' + id, object: 'response', created_at: Math.floor(Date.now() / 1000), model }
    const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
    const events = [
      { type: 'response.created', response: { ...base, output: [], status: 'in_progress' } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { ...base, output: [item], status: 'completed', usage } },
    ]
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const event of events) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
    res.end()
  } catch (error) {
    providerError ??= error
    res.writeHead(400).end()
  }
})

const services = []
function launch(name, ...args) {
  const exe = join(dist, 'thousandponds-' + name + suffix)
  assert(existsSync(exe), 'Missing ' + name)
  const child = spawn(exe, ['--data-dir', data, ...args], { cwd: home, env, windowsHide: true })
  const service = { child, out: '', err: '' }
  services.push(service)
  child.stdout.setEncoding('utf8').on('data', bytes => { service.out += bytes })
  child.stderr.setEncoding('utf8').on('data', bytes => { service.err += bytes })
  return service
}
async function stop(service) {
  const { child } = service
  if (child.exitCode === null && !child.signalCode) {
    const done = once(child, 'exit')
    const timer = setTimeout(() => child.kill('SIGKILL'), 25_000)
    child.stdin.end('quit\n')
    try { await done } finally { clearTimeout(timer) }
  }
  assert.equal(child.exitCode, 0)
  assert(!service.out.includes(key) && !service.err.includes(key), 'Test key in service output')
}

let browser
async function run() {
  for (const dir of [config, env.TMPDIR, project, extra]) mkdirSync(dir)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const daily = join(config, 'config.toml')
  const settings = `model_provider = "offline"
model = "${model}"
check_for_update_on_startup = false
cli_auth_credentials_store = "ephemeral"
[model_providers.offline]
name = "Offline fixture"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
[features]
hooks = false
plugins = false
shell_snapshot = false
api_key_model_discovery = false
`
  writeFileSync(daily, settings)
  const executor = launch('executor', '--terminal-project', project, '--terminal-project', extra)
  await expect.poll(() => existsSync(join(data, 'executor-v1.endpoint')), { timeout: 20_000 }).toBe(true)
  const web = launch('web')
  const link = () => web.out.match(/^http:\/\/127\.0\.0\.1:\d+\/#ticket=[a-f0-9]{64}$/m)?.[0]
  await expect.poll(() => !!link(), { timeout: 20_000 }).toBe(true)
  // Playwright creates its own temporary user-data-dir. Windows Chrome also
  // needs the runner's normal system paths to recognize that distinct profile.
  // Only the two service children receive the synthetic Codex environment.
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1400, height: 960 } })
  page.setDefaultTimeout(25_000)
  const dialog = page.getByRole('dialog')
  const button = name => dialog.getByRole('button', { name, exact: true })
  const input = page.getByLabel('原版终端输入')
  const rows = dialog.locator('.xterm-rows')
  const errors = []
  const reads = []
  page.on('pageerror', () => errors.push('browser error'))
  page.on('console', msg => {
    if (/content security policy/i.test(msg.text()) || msg.text().includes(key)) errors.push('unsafe console output')
  })
  const command = response => response.url().endsWith('/api/v1/commands') && response.request().postDataJSON().op
  const closing = new Set()
  page.on('request', request => {
    if (!request.url().endsWith('/api/v1/commands')) return
    const message = request.postDataJSON()
    if (message.op === 'terminal_close') closing.add(message.sessionId)
  })
  page.on('response', response => {
    if (command(response) === 'terminal_read') {
      reads.push(response.json().then(reply => {
        // A read can cross the explicit close. The executor removes the
        // session before it finishes waiting for the vendor child to exit.
        if (!reply.ok && closing.has(response.request().postDataJSON().sessionId)
          && reply.error === '本机终端已关闭或已失效。') return Buffer.alloc(0)
        assert(reply.ok && !reply.truncated)
        return Buffer.from(reply.data, 'base64')
      }).catch(() => { errors.push('invalid terminal frame') }))
    }
  })
  const waitFor = op => page.waitForResponse(response => command(response) === op, { timeout: 45_000 })
  const initial = waitFor('snapshot')
  await page.goto(link()).catch(() => { throw Error('Failed to open the owner web page') })
  const { snapshot } = await (await initial).json()
  assert(snapshot.webFeatures.terminal && !snapshot.webFeatures.installed)
  if (!win) assert(!snapshot.webFeatures.fullAccess)
  const see = text => expect(rows).toContainText(text, { timeout: 45_000 })
  async function type(value) {
    await expect(input).toBeFocused()
    await page.keyboard.insertText(value)
    await page.keyboard.press('Enter')
  }
  async function open(api) {
    await page.getByRole('button', { name: '交互式 CLI' }).click()
    if (api) await dialog.getByRole('radio', { name: '独立 API' }).check()
    await dialog.getByRole('combobox', { name: '终端审批模式' }).click()
    if (!snapshot.webFeatures.fullAccess) await expect(page.getByRole('option', { name: 'Full Access' })).toHaveCount(0)
    await page.getByRole('option', { name: '手动审批' }).click()
    await button('选择项目目录').click()
    if (!api) {
      const preview = dialog.getByLabel('系统权限预检')
      await expect(preview).toContainText('甲 folder')
      await expect(preview).toContainText('乙 folder')
      await expect(preview).toContainText('进入 允许 · 列出 允许 · 创建 允许')
      await button('信任目录').click()
    }
    await expect(button('打开网页终端')).toBeDisabled()
    await dialog.getByRole('checkbox', { name: /有权使用/ }).check()
    const opening = waitFor('terminal_open')
    await button('打开网页终端').click()
    const response = await opening
    const request = response.request().postDataJSON()
    assert(request.source === 'bundled' && request.codexMode === 'manual' && request.mode === (api ? 'api' : 'login'))
    assert((await response.json()).ok, 'Terminal failed to open')
    await see('由本人审批额外权限')
    await see(api ? '乙 folder' : '甲 folder')
  }

  await open(false)
  await see('附加工作目录')
  await see('其他输入取消')
  // The disposable Windows host must offer the native sandbox choice.
  if (win) await see('输入 native')
  await type('yes')
  await see('Ask Codex')
  await see(version)
  await see(model)
  const resized = waitFor('terminal_resize')
  await page.setViewportSize({ width: 1170, height: 830 })
  assert((await (await resized).json()).ok)
  await delay(650)
  await page.keyboard.insertText(prompt)
  await see(prompt)
  await delay(400)
  await page.keyboard.press('Enter')
  await see(reason)
  await see(win ? '(Get-Location).Path' : 'pwd')
  await see('Yes, proceed')
  assert.equal(calls, 1)
  // Drop only the browser's connectivity. The real pending approval must
  // survive a read failure without a duplicate prompt or automatic answer.
  await page.context().setOffline(true)
  await expect(dialog.getByRole('status')).toContainText('连接中断', { timeout: 20_000 })
  await expect(input).toHaveAttribute('readonly')
  await page.context().setOffline(false)
  await expect(dialog.getByRole('status')).toContainText('已连接', { timeout: 20_000 })
  await expect(input).not.toHaveAttribute('readonly')
  await see(reason)
  assert.equal(calls, 1)
  if (process.env.PONDS_PTY_SCREENSHOT) {
    // Disposable prompt only, before the independent API test starts.
    await page.screenshot({ path: process.env.PONDS_PTY_SCREENSHOT })
  }
  await page.keyboard.press('y')
  await see(answer)
  assert.equal(calls, 2)
  console.log('PASS Chromium → packaged Web → executor → Codex', version, 'reconnect, manual approval and cwd')
  await delay(650)
  await page.keyboard.insertText(interrupt)
  await see(interrupt)
  await delay(400)
  await page.keyboard.press('Enter')
  await expect.poll(() => calls, { timeout: 20_000 }).toBe(3)
  await page.keyboard.press('Control+c')
  await expect.poll(() => interrupted, { timeout: 20_000 }).toBe(true)
  console.log('PASS Ctrl+C interrupted the second CLI request')
  await delay(500)
  await page.keyboard.type('/quit')
  await delay(350)
  const closed = waitFor('terminal_close')
  await page.keyboard.press('Enter')
  await expect(dialog.getByRole('status')).toContainText('已结束', { timeout: 30_000 })
  assert((await (await closed).json()).ok)
  await button('完成').click()

  await stop(executor)
  const loginSettings = readFileSync(daily, 'utf8')
  const restarted = launch('executor')
  restarted.child.stdin.write('terminal-project ' + extra + '\n')
  await expect.poll(() => restarted.err.includes('请在网页核对'), { timeout: 20_000 }).toBe(true)
  await expect.poll(() => existsSync(join(data, 'executor-v1.endpoint')), { timeout: 20_000 }).toBe(true)
  await page.reload()
  await expect(page.getByRole('button', { name: '交互式 CLI' })).toBeVisible({ timeout: 30_000 })
  await open(true)
  await see('推理 URL')
  await type('https://ponds.invalid/v1/responses')
  await see('准确的模型 ID')
  await type('fixture-api')
  await see('其他输入取消')
  // The disposable Windows host must offer the native sandbox choice.
  if (win) await see('输入 native')
  await type('yes')
  await see('隐藏输入')
  await type(key)
  await see('Ask Codex')
  await see('fixture-api')
  const leaked = await page.evaluate(testKey =>
    [document.body.innerText, JSON.stringify(localStorage), JSON.stringify(sessionStorage)]
      .some(value => value.includes(testKey)), key)
  assert(!leaked, 'Synthetic API key visible or retained by the browser')
  // Never submit a prompt to the isolated API profile.
  await button('结束终端').click()
  const stopped = waitFor('terminal_close')
  await button('确认结束').click()
  assert((await (await stopped).json()).ok)
  await expect(dialog).toHaveCount(0)
  const output = await Promise.all(reads)
  assert.deepEqual(errors, [])
  assert(!Buffer.concat(output).includes(key), 'The synthetic API key was echoed by the terminal')
  assert.equal(calls, 3)
  const preserved = readFileSync(daily, 'utf8')
  assert(!preserved.includes(key))
  assert.equal(preserved, loginSettings, 'Disposable login settings changed in API mode')
  assert(!existsSync(join(config, 'auth.json')))
  const fresh = waitFor('snapshot')
  await page.reload()
  const state = (await (await fresh).json()).snapshot
  assert(!state.tasks.length && !state.memories.length && !state.providers.length)
  assert.deepEqual(state.trustedProjects.map(entry => entry.path).sort(), [project, extra].sort())
  assert(!JSON.stringify(state).includes(key))
  console.log('PASS trust after restart, isolated API launch, hidden input, explicit close and clean snapshot')
}

try {
  await run()
} finally {
  await browser?.close()
  const stopped = await Promise.allSettled(services.map(stop))
  server.closeAllConnections()
  server.close()
  rmSync(home, { recursive: true, force: true, maxRetries: 4 })
  if (providerError) throw providerError
  for (const result of stopped) if (result.status === 'rejected') throw result.reason
}
