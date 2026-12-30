import type Hls from 'hls.js'

interface OfflineTask {
  taskId: string
  title: string
  type: 'hls' | 'mp4'
  status: 'downloading' | 'completed' | 'failed' | 'cancelled'
  done: number
  total: number
  bytes: number
  localEntry: string
  error: string
  updatedAt: number
}

interface DetectedMedia {
  url: string
  type: 'hls' | 'mp4'
  title: string
  at: number
}

let token = ''
let origin = window.location.origin
let lastMedia: DetectedMedia | null = null
let activeHls: Hls | null = null
let pollTimer: number | null = null

function guessTitle(): string {
  const heading = document.querySelector('h1, h2, [class*="title"]')
  const raw = (heading?.textContent || document.title || '離線影片').replace(/\s+/g, ' ').trim()
  return raw.slice(0, 60) || '離線影片'
}

function toAbsoluteUrl(raw: string): string {
  try {
    return new URL(raw, window.location.href).toString()
  } catch {
    return raw
  }
}

function decodeBase64Url(input: string): string {
  let b64 = input.replace(/-/g, '+').replace(/_/g, '/')
  const pad = b64.length % 4
  if (pad) b64 += '='.repeat(4 - pad)
  return atob(b64)
}

function recordCandidate(rawUrl: string) {
  const url = toAbsoluteUrl(rawUrl)
  if (!url.startsWith('http://') && !url.startsWith('https://')) return
  if (url.includes('/__panda/offline/')) return

  if (url.includes('/__panda/playlist/') && url.includes('.m3u8')) {
    lastMedia = { url, type: 'hls', title: guessTitle(), at: Date.now() }
    return
  }
  if (/\.m3u8(\?|$)/i.test(url) && !url.includes('/__panda/seg/')) {
    lastMedia = { url, type: 'hls', title: guessTitle(), at: Date.now() }
    return
  }
  if (url.includes('/__panda/seg/')) {
    if (/\.mp4(\?|$)/i.test(url) || !lastMedia || Date.now() - lastMedia.at > 15_000) {
      try {
        const parsed = new URL(url)
        const enc = parsed.searchParams.get('u')
        if (enc && /\.mp4(\?|$)/i.test(decodeBase64Url(enc))) {
          lastMedia = { url, type: 'mp4', title: guessTitle(), at: Date.now() }
        }
      } catch {
        // ignore
      }
    }
    return
  }
  if (/\.mp4(\?|$)/i.test(url) || url.includes('/__panda/spider/media/')) {
    lastMedia = { url, type: 'mp4', title: guessTitle(), at: Date.now() }
  }
}

function installSniffer() {
  const origFetch = window.fetch.bind(window)
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      recordCandidate(url)
    } catch {
      // ignore
    }
    return origFetch(input, init)
  }

  const origOpen = XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, _method: string, url: string | URL) {
    try {
      recordCandidate(typeof url === 'string' ? url : url.toString())
    } catch {
      // ignore
    }
    return (origOpen as (...args: unknown[]) => unknown).apply(this, arguments as unknown as unknown[])
  } as typeof XMLHttpRequest.prototype.open
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 MB'
  const mb = bytes / (1024 * 1024)
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`
}

async function api<T>(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      'X-Panda-Token': token,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return (await res.json()) as T
}

function makeStyle() {
  const style = document.createElement('style')
  style.textContent = `
    #panda-dl-fab {
      position: fixed;
      right: max(14px, var(--android-sar, 0px));
      bottom: calc(74px + var(--android-sab, 0px));
      z-index: 99990;
      padding: 8px 13px;
      border-radius: 999px;
      border: 1px solid rgba(255,255,255,0.22);
      background: rgba(18, 22, 30, 0.86);
      color: #fff;
      font-size: 13px;
      font-weight: 600;
      backdrop-filter: blur(8px);
      box-shadow: 0 4px 16px rgba(0,0,0,0.45);
    }
    #panda-dl-drawer {
      position: fixed;
      inset: 0;
      z-index: 99995;
      background: rgba(0,0,0,0.62);
      display: none;
      align-items: flex-end;
      justify-content: center;
    }
    #panda-dl-drawer.open { display: flex; }
    #panda-dl-sheet {
      width: 100%;
      max-width: 560px;
      max-height: 78vh;
      background: #141821;
      color: #f3f4f6;
      border-radius: 18px 18px 0 0;
      padding: 16px 16px calc(18px + var(--android-sab, 0px));
      display: flex;
      flex-direction: column;
      gap: 12px;
      overflow: hidden;
    }
    #panda-dl-list { overflow-y: auto; display: flex; flex-direction: column; gap: 10px; }
    .panda-dl-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      border-radius: 12px;
      background: rgba(255,255,255,0.06);
    }
    .panda-dl-btn {
      border: none;
      border-radius: 8px;
      padding: 6px 10px;
      font-size: 12px;
      font-weight: 600;
      background: #2563eb;
      color: #fff;
      white-space: nowrap;
    }
    .panda-dl-btn.secondary { background: rgba(255,255,255,0.14); }
    .panda-dl-btn.danger { background: #dc2626; }
    #panda-dl-player {
      position: fixed;
      inset: 0;
      z-index: 99999;
      background: #000;
      display: none;
      flex-direction: column;
    }
    #panda-dl-player.open { display: flex; }
    #panda-dl-player-bar {
      padding: calc(10px + var(--android-sat, 0px)) 14px 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      color: #fff;
      background: rgba(0,0,0,0.75);
      gap: 10px;
    }
    #panda-dl-video { width: 100%; flex: 1; background: #000; }
  `
  document.head.appendChild(style)
}

function mountUi() {
  makeStyle()

  const fab = document.createElement('button')
  fab.id = 'panda-dl-fab'
  fab.type = 'button'
  fab.textContent = '離線'
  document.body.appendChild(fab)

  const drawer = document.createElement('div')
  drawer.id = 'panda-dl-drawer'
  const sheet = document.createElement('div')
  sheet.id = 'panda-dl-sheet'

  const header = document.createElement('div')
  header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;'
  const heading = document.createElement('div')
  heading.textContent = '離線下載'
  heading.style.cssText = 'font-size:16px;font-weight:700;'
  const closeBtn = document.createElement('button')
  closeBtn.className = 'panda-dl-btn secondary'
  closeBtn.textContent = '關閉'
  header.append(heading, closeBtn)

  const currentBox = document.createElement('div')
  currentBox.style.cssText = 'display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:12px;background:rgba(37,99,235,0.14);'
  const currentInfo = document.createElement('div')
  currentInfo.style.cssText = 'font-size:12px;color:#cbd5e1;word-break:break-all;'
  const titleInput = document.createElement('input')
  titleInput.placeholder = '輸入影片名稱 / 集數'
  titleInput.style.cssText = 'padding:8px 10px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);background:#0f172a;color:#fff;font-size:13px;'
  const startBtn = document.createElement('button')
  startBtn.className = 'panda-dl-btn'
  startBtn.textContent = '下載目前播放影片'
  currentBox.append(currentInfo, titleInput, startBtn)

  const listEl = document.createElement('div')
  listEl.id = 'panda-dl-list'

  sheet.append(header, currentBox, listEl)
  drawer.appendChild(sheet)
  document.body.appendChild(drawer)

  const playerOverlay = document.createElement('div')
  playerOverlay.id = 'panda-dl-player'
  const playerBar = document.createElement('div')
  playerBar.id = 'panda-dl-player-bar'
  const playerTitle = document.createElement('div')
  playerTitle.style.cssText = 'font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
  const playerClose = document.createElement('button')
  playerClose.className = 'panda-dl-btn secondary'
  playerClose.textContent = '返回'
  playerBar.append(playerTitle, playerClose)
  const video = document.createElement('video')
  video.id = 'panda-dl-video'
  video.controls = true
  video.playsInline = true
  playerOverlay.append(playerBar, video)
  document.body.appendChild(playerOverlay)

  function stopOfflinePlayer() {
    if (activeHls) {
      activeHls.destroy()
      activeHls = null
    }
    video.pause()
    video.removeAttribute('src')
    video.load()
    playerOverlay.classList.remove('open')
  }

  function playOffline(task: OfflineTask) {
    document.querySelectorAll('video').forEach((v) => {
      if (v !== video) v.pause()
    })
    stopOfflinePlayer()
    const playUrl = `${origin}/__panda/offline/file/${token}/${encodeURIComponent(task.taskId)}/${encodeURIComponent(task.localEntry)}`
    playerTitle.textContent = task.title
    playerOverlay.classList.add('open')
    if (task.type === 'hls') {
      import('hls.js')
        .then(({ default: HlsLib }) => {
          if (!playerOverlay.classList.contains('open')) return
          if (HlsLib.isSupported()) {
            const hls = new HlsLib()
            activeHls = hls
            hls.loadSource(playUrl)
            hls.attachMedia(video)
            hls.on(HlsLib.Events.MANIFEST_PARSED, () => {
              video.play().catch(() => {})
            })
          } else {
            video.src = playUrl
            video.play().catch(() => {})
          }
        })
        .catch(() => {
          video.src = playUrl
          video.play().catch(() => {})
        })
    } else {
      video.src = playUrl
      video.play().catch(() => {})
    }
  }

  async function refreshList() {
    try {
      const data = await api<{ items: OfflineTask[] }>('/__panda/offline/list')
      const items = [...(data.items || [])].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      listEl.innerHTML = ''
      if (items.length === 0) {
        const empty = document.createElement('div')
        empty.style.cssText = 'font-size:13px;color:#94a3b8;text-align:center;padding:20px 0;'
        empty.textContent = '暫時未有離線影片'
        listEl.appendChild(empty)
        return
      }
      for (const task of items) {
        const row = document.createElement('div')
        row.className = 'panda-dl-row'
        const meta = document.createElement('div')
        meta.style.cssText = 'min-width:0;flex:1;'
        const name = document.createElement('div')
        name.textContent = task.title
        name.style.cssText = 'font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
        const sub = document.createElement('div')
        sub.style.cssText = 'font-size:11px;color:#94a3b8;margin-top:3px;'
        if (task.status === 'downloading') {
          const pct = task.total > 0 ? Math.round((task.done / task.total) * 100) : 0
          sub.textContent = `下載中 ${pct}%（${task.done}/${task.total}）· ${formatBytes(task.bytes)}`
        } else if (task.status === 'completed') {
          sub.textContent = `已完成 · ${formatBytes(task.bytes)} · ${task.type.toUpperCase()}`
        } else {
          sub.textContent = `${task.status === 'cancelled' ? '已取消' : '失敗'}：${task.error || ''}`
        }
        meta.append(name, sub)

        const actions = document.createElement('div')
        actions.style.cssText = 'display:flex;gap:6px;flex-shrink:0;'
        if (task.status === 'completed') {
          const playBtn = document.createElement('button')
          playBtn.className = 'panda-dl-btn'
          playBtn.textContent = '播放'
          playBtn.onclick = () => playOffline(task)
          actions.appendChild(playBtn)
        } else if (task.status === 'downloading') {
          const cancelBtn = document.createElement('button')
          cancelBtn.className = 'panda-dl-btn secondary'
          cancelBtn.textContent = '取消'
          cancelBtn.onclick = async () => {
            await api('/__panda/offline/cancel', 'POST', { taskId: task.taskId })
            refreshList()
          }
          actions.appendChild(cancelBtn)
        }
        const delBtn = document.createElement('button')
        delBtn.className = 'panda-dl-btn danger'
        delBtn.textContent = '刪除'
        delBtn.onclick = async () => {
          await api('/__panda/offline/remove', 'POST', { taskId: task.taskId })
          refreshList()
        }
        actions.appendChild(delBtn)
        row.append(meta, actions)
        listEl.appendChild(row)
      }
    } catch {
      // ignore
    }
  }

  function openDrawer() {
    if (lastMedia) {
      currentInfo.textContent = `已偵測：${lastMedia.type.toUpperCase()} 串流`
      if (!titleInput.value) titleInput.value = lastMedia.title
      startBtn.disabled = false
    } else {
      currentInfo.textContent = '請先播放一集影片，再返嚟撳下載'
      startBtn.disabled = true
    }
    drawer.classList.add('open')
    refreshList()
    if (pollTimer !== null) window.clearInterval(pollTimer)
    pollTimer = window.setInterval(refreshList, 1500)
  }

  function closeDrawer() {
    drawer.classList.remove('open')
    if (pollTimer !== null) {
      window.clearInterval(pollTimer)
      pollTimer = null
    }
  }

  fab.onclick = openDrawer
  closeBtn.onclick = closeDrawer
  drawer.onclick = (e) => {
    if (e.target === drawer) closeDrawer()
  }
  playerClose.onclick = stopOfflinePlayer

  startBtn.onclick = async () => {
    if (!lastMedia) return
    const title = titleInput.value.trim() || lastMedia.title || '離線影片'
    const taskId = `dl_${Date.now()}`
    startBtn.disabled = true
    try {
      const res = await api<{ ok: boolean; error?: string }>('/__panda/offline/start', 'POST', {
        taskId,
        title,
        url: lastMedia.url,
        type: lastMedia.type,
      })
      if (!res.ok) {
        currentInfo.textContent = res.error || '開始下載失敗'
      } else {
        titleInput.value = ''
        currentInfo.textContent = `已加入下載：${title}`
      }
      refreshList()
    } finally {
      startBtn.disabled = false
    }
  }

  const win = window as unknown as { __pandaHandleBack?: () => string | null }
  const prevBack = win.__pandaHandleBack
  win.__pandaHandleBack = () => {
    if (playerOverlay.classList.contains('open')) {
      stopOfflinePlayer()
      return 'handled'
    }
    if (drawer.classList.contains('open')) {
      closeDrawer()
      return 'handled'
    }
    return prevBack ? prevBack() : null
  }
}

async function init() {
  try {
    const res = await fetch('/__panda/config.json')
    if (!res.ok) return
    const cfg = (await res.json()) as { token?: string; platform?: string; origin?: string }
    if (cfg.platform !== 'android' || !cfg.token) return
    token = cfg.token
    if (cfg.origin) origin = cfg.origin
    installSniffer()
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mountUi, { once: true })
    } else {
      mountUi()
    }
  } catch {
    // 非 Android 本地代理環境唔啟用
  }
}

init()
