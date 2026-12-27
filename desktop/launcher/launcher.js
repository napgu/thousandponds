const button = document.querySelector('button')
const statusLine = document.querySelector('[role=status]')
const fallback = document.querySelector('input')
let expire

function clearLink() {
  fallback.value = ''
  fallback.hidden = true
}

async function launch(copy) {
  if (button.disabled) return
  clearTimeout(expire)
  clearLink()
  button.disabled = true
  statusLine.textContent = '正在连接本机服务…'
  try {
    const result = await window.__TAURI__.core.invoke('launch', { request: copy ? 'copy' : 'open' })
    if (!result.ok) {
      statusLine.textContent = result.error
    } else if (result.link) {
      try {
        await navigator.clipboard.writeText(result.link)
        statusLine.textContent = '已复制。链接 2 分钟内有效一次，请勿分享。'
      } catch {
        fallback.value = result.link
        fallback.hidden = false
        fallback.select()
        statusLine.textContent = '请手动复制，链接 2 分钟内有效一次。'
        expire = setTimeout(clearLink, 120000)
      }
    } else {
      statusLine.textContent = '已请求打开浏览器。若未打开，请右键复制链接。'
    }
  } catch {
    statusLine.textContent = '无法打开网页，请检查本机后台并重试。'
  } finally {
    button.disabled = false
    if (fallback.hidden) button.focus()
  }
}
button.addEventListener('click', event => launch(event.shiftKey))
button.addEventListener('contextmenu', event => {
  event.preventDefault()
  launch(true)
})
document.addEventListener('keydown', event => {
  if (event.ctrlKey && event.key.toLowerCase() === 'c' && event.target !== fallback) {
    event.preventDefault()
    if (!event.repeat) launch(true)
  }
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearLink()
})
