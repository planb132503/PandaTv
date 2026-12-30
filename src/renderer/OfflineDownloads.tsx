import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type Hls from 'hls.js'
import type { Quality } from '../contract/types'
import type { Detail } from '../shared/api'
import { playbackPreferences } from './playback-preferences'
import { useBackHandler } from './router'
import { useNotify, useUser } from './state'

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
  sourceUrl?: string
  showId?: string
  episode?: number
  episodeKey?: string
}

interface ProxyConfig {
  token: string
  origin: string
}

let cachedCfg: ProxyConfig | null = null

async function getProxyConfig(): Promise<ProxyConfig | null> {
  if (cachedCfg) return cachedCfg
  try {
    const res = await fetch('/__panda/config.json')
    if (!res.ok) return null
    const data = (await res.json()) as { token?: string; platform?: string; origin?: string }
    if (data.platform !== 'android' || !data.token) return null
    cachedCfg = { token: data.token, origin: data.origin || window.location.origin }
    return cachedCfg
  } catch {
    return null
  }
}

async function offlineApi<T>(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<T> {
  const cfg = await getProxyConfig()
  if (!cfg) throw new Error('離線服務未就緒')
  const res = await fetch(`${cfg.origin}${path}`, {
    method,
    headers: {
      'X-Panda-Token': cfg.token,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return (await res.json()) as T
}

async function fetchOfflineList(): Promise<OfflineTask[]> {
  try {
    const data = await offlineApi<{ items?: OfflineTask[] }>('/__panda/offline/list')
    return [...(data.items || [])].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  } catch {
    return []
  }
}

function episodeTaskId(showId: string, ep: number): string {
  return `show_${showId}_ep_${ep}`.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.\./g, '_').slice(0, 80)
}

function parseLegacyTaskId(taskId: string): { showId: string; episode: number } | null {
  const m = taskId.match(/^show_([^_]+)_ep_(\d+)$/)
  if (!m) return null
  const ep = Number(m[2])
  if (!Number.isFinite(ep) || ep <= 0) return null
  return { showId: m[1], episode: ep }
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 MB'
  const mb = bytes / (1024 * 1024)
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`
}

function DownloadGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 20h14" />
    </svg>
  )
}

function ReloadGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  )
}

function ensureStyles() {
  if (document.getElementById('panda-offline-styles')) return
  const style = document.createElement('style')
  style.id = 'panda-offline-styles'
  style.textContent = `
    .po-trigger {
      display: inline-flex; align-items: center; gap: 5px;
      height: 34px; padding: 0 12px; border-radius: 999px;
      border: 1px solid rgba(255,255,255,.16);
      background: rgba(255,255,255,.08);
      color: #f8fafc; font-size: 13px; font-weight: 500;
      white-space: nowrap; flex-shrink: 0;
    }
    .po-backdrop {
      position: fixed; inset: 0; z-index: 9990;
      background: rgba(0,0,0,.64); display: flex;
      align-items: flex-end; justify-content: center;
    }
    .po-sheet {
      width: 100%; max-width: 560px; max-height: 78vh;
      background: #141821; color: #f8fafc;
      border-radius: 18px 18px 0 0;
      padding: 16px 16px calc(20px + var(--android-sab, 0px));
      display: flex; flex-direction: column; gap: 12px; overflow: hidden;
    }
    .po-sheet-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .po-ep-grid {
      overflow-y: auto; display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; padding: 2px 0;
    }
    .po-ep-btn {
      position: relative; height: 46px; border-radius: 10px;
      border: 1px solid rgba(255,255,255,.12);
      background: rgba(255,255,255,.07);
      color: #f8fafc; font-size: 14px; font-weight: 600;
      display: flex; align-items: center; justify-content: center;
    }
    .po-ep-btn.active { border-color: rgba(110,231,183,.55); }
    .po-ep-btn.done { background: rgba(16,185,129,.18); border-color: rgba(52,211,153,.55); }
    .po-ep-btn.busy { background: rgba(37,99,235,.22); border-color: rgba(96,165,250,.6); }
    .po-ep-btn.failed { background: rgba(220,38,38,.18); border-color: rgba(248,113,113,.55); }
    .po-ep-badge {
      position: absolute; right: 3px; bottom: 2px;
      min-width: 14px; height: 14px; padding: 0 3px;
      border-radius: 999px; font-size: 9px; font-weight: 700;
      display: flex; align-items: center; justify-content: center; color: #fff;
    }
    .po-ep-badge.done { background: #10b981; }
    .po-ep-badge.busy { background: #2563eb; }
    .po-ep-badge.failed { background: #dc2626; }
    .po-btn {
      border: none; border-radius: 8px; padding: 7px 11px;
      font-size: 12px; font-weight: 600; background: #2563eb; color: #fff;
      white-space: nowrap; flex-shrink: 0;
    }
    .po-icon-btn {
      display: inline-flex; align-items: center; justify-content: center;
      width: 32px; height: 30px; padding: 0;
    }
    .po-btn:disabled { opacity: .4; }
    .po-btn.sec { background: rgba(255,255,255,.14); }
    .po-btn.danger { background: #dc2626; }
    .po-page {
      padding: calc(14px + var(--android-sat, 0px)) 16px calc(92px + var(--android-sab, 0px));
      display: flex; flex-direction: column; gap: 12px;
    }
    .po-batch {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 8px 10px; border-radius: 10px;
      background: rgba(37,99,235,.22); border: 1px solid rgba(96,165,250,.4);
      font-size: 12px;
    }
    .po-row {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding: 11px 12px; border-radius: 12px;
      background: rgba(255,255,255,.06); border: 1px solid transparent;
      user-select: none; -webkit-user-select: none; -webkit-touch-callout: none;
    }
    .po-row.sel { background: rgba(37,99,235,.22); border-color: rgba(96,165,250,.7); }
    .po-check {
      width: 20px; height: 20px; border-radius: 999px;
      border: 2px solid rgba(255,255,255,.4); flex-shrink: 0;
      display: flex; align-items: center; justify-content: center;
      font-size: 12px; font-weight: 700; color: #fff;
    }
    .po-row.sel .po-check { background: #2563eb; border-color: #2563eb; }
    .po-modal {
      position: fixed; inset: 0; z-index: 10020;
      background: rgba(0,0,0,.72); display: flex;
      align-items: center; justify-content: center; padding: 20px;
    }
    .po-modal-box {
      width: 100%; max-width: 340px; background: #1e2433; color: #f8fafc;
      border-radius: 14px; padding: 16px; display: flex; flex-direction: column; gap: 12px;
    }
    .po-input {
      padding: 9px 10px; border-radius: 8px;
      border: 1px solid rgba(255,255,255,.22); background: #0f172a;
      color: #fff; font-size: 14px;
    }
    .po-player {
      position: fixed; inset: 0; z-index: 10010;
      background: #000; display: flex; flex-direction: column;
    }
    .po-player-bar {
      padding: calc(10px + var(--android-sat, 0px)) 14px 10px;
      display: flex; align-items: center; justify-content: space-between;
      gap: 10px; color: #fff; background: rgba(0,0,0,.78);
    }
    .po-video { width: 100%; flex: 1; background: #000; }
    .po-cfg {
      background: rgba(255,255,255,.06);
      border: 1px solid rgba(255,255,255,.1);
      border-radius: 12px; padding: 12px;
      display: flex; flex-direction: column; gap: 10px;
    }
    .po-cfg-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 13px; }
    .po-chips { display: flex; gap: 6px; flex-wrap: wrap; }
    .po-chip {
      min-width: 34px; height: 30px; padding: 0 9px;
      border-radius: 8px; border: 1px solid rgba(255,255,255,.18);
      background: rgba(255,255,255,.06); color: #e2e8f0;
      font-size: 12px; font-weight: 600;
    }
    .po-chip.on { background: #2563eb; border-color: #3b82f6; color: #fff; }
  `
  document.head.appendChild(style)
}

export function OfflineDownloadButton({
  item,
  activeEpisode,
  quality,
}: {
  item: Detail
  activeEpisode: number
  quality: Quality
}) {
  const isAndroid = window.panda?.app.platform === 'android'
  const notify = useNotify()
  const [open, setOpen] = useState(false)
  const [tasks, setTasks] = useState<OfflineTask[]>([])
  const [resolving, setResolving] = useState<Record<number, boolean>>({})

  useEffect(() => {
    if (isAndroid) ensureStyles()
  }, [isAndroid])

  const loadTasks = useCallback(async () => {
    setTasks(await fetchOfflineList())
  }, [])

  useEffect(() => {
    if (!open || !isAndroid) return
    void loadTasks()
    const timer = window.setInterval(() => void loadTasks(), 1500)
    return () => window.clearInterval(timer)
  }, [open, isAndroid, loadTasks])

  useBackHandler(open, () => setOpen(false))

  const taskById = useMemo(() => {
    const map = new Map<string, OfflineTask>()
    for (const task of tasks) map.set(task.taskId, task)
    return map
  }, [tasks])

  const episodeList = useMemo(() => {
    if (item.episodeNumbers?.length) return item.episodeNumbers
    if (item.episodes && item.episodes > 0) return Array.from({ length: item.episodes }, (_, i) => i + 1)
    return [1]
  }, [item.episodeNumbers, item.episodes])

  const isMovie = !item.episodes || item.episodes <= 1

  if (!isAndroid) return null

  const doneCount = episodeList.filter(ep => taskById.get(episodeTaskId(item.id, ep))?.status === 'completed').length

  const startEpisode = async (ep: number) => {
    const tid = episodeTaskId(item.id, ep)
    const existing = taskById.get(tid)
    if (existing?.status === 'completed') {
      notify(isMovie ? '已下載，請到底部「下载」頁觀看' : `第 ${ep} 集已下載，請到底部「下载」頁觀看`)
      return
    }
    if (existing?.status === 'downloading' || resolving[ep]) {
      notify(isMovie ? '正在下載中' : `第 ${ep} 集正在下載中`)
      return
    }
    setResolving(prev => ({ ...prev, [ep]: true }))
    try {
      const epKey = item.episodeKeys?.[ep - 1]
      const pb = await window.panda.data.playback(item.id, ep, quality, epKey)
      if (!pb?.url) throw new Error('未能取得播放網址')
      const absUrl = new URL(pb.url, window.location.origin).toString()
      const type: 'hls' | 'mp4' = pb.format === 'mp4' ? 'mp4' : 'hls'
      const title = isMovie ? item.title : `${item.title} ${ep}`
      const res = await offlineApi<{ ok: boolean; error?: string }>('/__panda/offline/start', 'POST', {
        taskId: tid,
        title,
        url: absUrl,
        type,
        showId: item.id,
        episode: ep,
        episodeKey: epKey ?? '',
      })
      if (!res.ok) throw new Error(res.error || '加入下載失敗')
      notify(isMovie ? `已開始下載「${item.title}」` : `已開始下載第 ${ep} 集`)
      await loadTasks()
    } catch (error) {
      notify(error instanceof Error ? error.message : '下載失敗')
    } finally {
      setResolving(prev => {
        const next = { ...prev }
        delete next[ep]
        return next
      })
    }
  }

  return (
    <>
      <button type="button" className="po-trigger" onClick={() => setOpen(true)} aria-label="下载">
        <DownloadGlyph size={15} />
        <span>下载</span>
      </button>
      {open && (
        <div className="po-backdrop" onClick={e => { if (e.target === e.currentTarget) setOpen(false) }}>
          <div className="po-sheet" role="dialog" aria-label="选择下载集数">
            <div className="po-sheet-head">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 16, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.title}</div>
                <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 2 }}>
                  {isMovie ? '點擊下載離線觀看' : `共 ${episodeList.length} 集 · 已下載 ${doneCount} 集`}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                <a className="po-btn sec" href="#/downloads" onClick={() => setOpen(false)} style={{ textDecoration: 'none' }}>查看下载</a>
                <button type="button" className="po-btn sec" onClick={() => setOpen(false)}>关闭</button>
              </div>
            </div>
            {isMovie ? (() => {
              const t = taskById.get(episodeTaskId(item.id, 1))
              const busy = Boolean(resolving[1]) || t?.status === 'downloading'
              const pct = t && t.total > 0 ? Math.round((t.done / t.total) * 100) : 0
              const label = t?.status === 'completed' ? '已下載 ✓' : resolving[1] ? '解析中...' : busy ? `下載中 ${pct}%` : t?.status === 'failed' ? '重試下載' : '下載影片'
              return (
                <button type="button" className="po-btn" style={{ height: 44, fontSize: 14 }} disabled={busy} onClick={() => void startEpisode(1)}>
                  {label}
                </button>
              )
            })() : (
              <div className="po-ep-grid">
                {episodeList.map(ep => {
                  const task = taskById.get(episodeTaskId(item.id, ep))
                  const isResolving = Boolean(resolving[ep])
                  const isDone = task?.status === 'completed'
                  const isBusy = isResolving || task?.status === 'downloading'
                  const isFailed = task?.status === 'failed'
                  const pct = task && task.total > 0 ? Math.round((task.done / task.total) * 100) : 0
                  const cls = [
                    'po-ep-btn',
                    ep === activeEpisode ? 'active' : '',
                    isDone ? 'done' : isBusy ? 'busy' : isFailed ? 'failed' : '',
                  ].filter(Boolean).join(' ')
                  return (
                    <button key={ep} type="button" className={cls} onClick={() => void startEpisode(ep)} title={item.episodeTitles?.[ep - 1]}>
                      <span>{ep}</span>
                      {isDone && <span className="po-ep-badge done">✓</span>}
                      {isBusy && <span className="po-ep-badge busy">{isResolving ? '…' : `${pct}%`}</span>}
                      {isFailed && <span className="po-ep-badge failed">!</span>}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}

export function OfflineDownloadsPage() {
  const { state } = useUser()
  const notify = useNotify()
  const [tasks, setTasks] = useState<OfflineTask[]>([])
  const [retrying, setRetrying] = useState<Record<string, boolean>>({})
  const [showSettings, setShowSettings] = useState(false)
  const [dlConfig, setDlConfig] = useState({ maxTasks: 2, maxSegments: 4 })
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [confirmState, setConfirmState] = useState<{ ids: string[]; message: string } | null>(null)
  const [renameState, setRenameState] = useState<{ taskId: string; value: string } | null>(null)
  const [playing, setPlaying] = useState<{ task: OfflineTask; url: string } | null>(null)
  const pressingRef = useRef(false)
  const holdTimerRef = useRef<number | null>(null)
  const holdFiredRef = useRef(false)
  const startPosRef = useRef({ x: 0, y: 0 })
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const hlsRef = useRef<Hls | null>(null)

  useEffect(() => {
    ensureStyles()
    void offlineApi<{ maxTasks?: number; maxSegments?: number }>('/__panda/offline/config')
      .then(res => {
        if (typeof res.maxTasks === 'number' && typeof res.maxSegments === 'number') {
          setDlConfig({ maxTasks: res.maxTasks, maxSegments: res.maxSegments })
        }
      })
      .catch(() => {})
  }, [])

  const loadTasks = useCallback(async () => {
    const items = await fetchOfflineList()
    setTasks(items)
    setSelectedIds(prev => prev.filter(id => items.some(t => t.taskId === id)))
    if (items.length === 0) setSelectMode(false)
  }, [])

  useEffect(() => {
    void loadTasks()
    const timer = window.setInterval(() => {
      if (!pressingRef.current && !confirmState && !renameState) void loadTasks()
    }, 1500)
    return () => window.clearInterval(timer)
  }, [loadTasks, confirmState, renameState])

  const stopPlayer = useCallback(() => {
    if (hlsRef.current) {
      hlsRef.current.destroy()
      hlsRef.current = null
    }
    const video = videoRef.current
    if (video) {
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
    setPlaying(null)
  }, [])

  useEffect(() => {
    if (!playing || !videoRef.current) return
    const video = videoRef.current
    if (playing.task.type === 'hls') {
      let cancelled = false
      void import('hls.js')
        .then(({ default: HlsLib }) => {
          if (cancelled || !videoRef.current) return
          if (HlsLib.isSupported()) {
            const hls = new HlsLib()
            hlsRef.current = hls
            hls.loadSource(playing.url)
            hls.attachMedia(video)
            hls.on(HlsLib.Events.MANIFEST_PARSED, () => { void video.play().catch(() => {}) })
          } else {
            video.src = playing.url
            void video.play().catch(() => {})
          }
        })
        .catch(() => {
          video.src = playing.url
          void video.play().catch(() => {})
        })
      return () => {
        cancelled = true
        if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null }
      }
    }
    video.src = playing.url
    void video.play().catch(() => {})
    return undefined
  }, [playing])

  const exitSelect = useCallback(() => {
    setSelectMode(false)
    setSelectedIds([])
  }, [])

  useBackHandler(Boolean(confirmState), () => setConfirmState(null))
  useBackHandler(Boolean(renameState), () => setRenameState(null))
  useBackHandler(Boolean(playing), stopPlayer)
  useBackHandler(selectMode && !confirmState && !renameState && !playing, exitSelect)

  const openPlay = async (task: OfflineTask) => {
    const cfg = await getProxyConfig()
    if (!cfg) return
    const url = `${cfg.origin}/__panda/offline/file/${cfg.token}/${encodeURIComponent(task.taskId)}/${encodeURIComponent(task.localEntry)}`
    setPlaying({ task, url })
  }

  const retryTask = async (task: OfflineTask) => {
    if (retrying[task.taskId]) return
    setRetrying(prev => ({ ...prev, [task.taskId]: true }))
    try {
      const legacy = parseLegacyTaskId(task.taskId)
      const showId = task.showId || legacy?.showId || ''
      const episode = task.episode && task.episode > 0 ? task.episode : (legacy?.episode || 0)
      const epKey = task.episodeKey || undefined

      let targetUrl = ''
      let targetType: 'hls' | 'mp4' = task.type

      if (showId && episode > 0) {
        try {
          const wanted = playbackPreferences.wantedQuality({ quality: state.settings.quality })
          const pb = await window.panda.data.playback(showId, episode, wanted, epKey)
          if (pb?.url) {
            targetUrl = new URL(pb.url, window.location.origin).toString()
            targetType = pb.format === 'mp4' ? 'mp4' : 'hls'
          }
        } catch {
          // 若重新解析暫時失敗，改用原本記低嘅網址再試
        }
      }

      if (!targetUrl && task.sourceUrl) targetUrl = task.sourceUrl
      if (!targetUrl) {
        notify('呢條舊任務未記低影片資料，請返詳情頁重新下載一次')
        return
      }

      const res = await offlineApi<{ ok: boolean; error?: string }>('/__panda/offline/start', 'POST', {
        taskId: task.taskId,
        title: task.title,
        url: targetUrl,
        type: targetType,
        showId,
        episode,
        episodeKey: task.episodeKey ?? '',
      })
      if (!res.ok) throw new Error(res.error || '重新下載失敗')
      notify(`已重新開始下載「${task.title}」`)
      await loadTasks()
    } catch (error) {
      notify(error instanceof Error ? error.message : '重新下載失敗')
    } finally {
      setRetrying(prev => {
        const next = { ...prev }
        delete next[task.taskId]
        return next
      })
    }
  }

  const toggleSelect = (taskId: string) => {
    setSelectedIds(prev => prev.includes(taskId) ? prev.filter(id => id !== taskId) : [...prev, taskId])
  }

  const clearHold = () => {
    pressingRef.current = false
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
  }

  const confirmDeleteIds = (ids: string[]) => {
    if (ids.length === 0) return
    const single = ids.length === 1 ? tasks.find(t => t.taskId === ids[0]) : undefined
    const message = single
      ? `確定要刪除「${single.title}」？刪除後無法復原。`
      : `確定要刪除已選嘅 ${ids.length} 條影片？刪除後無法復原。`
    setConfirmState({ ids, message })
  }

  const executeDelete = async () => {
    if (!confirmState) return
    const ids = confirmState.ids
    setConfirmState(null)
    await Promise.all(ids.map(id => offlineApi('/__panda/offline/remove', 'POST', { taskId: id })))
    exitSelect()
    await loadTasks()
  }

  const executeRename = async () => {
    if (!renameState) return
    const clean = renameState.value.trim()
    if (!clean) return
    const tid = renameState.taskId
    setRenameState(null)
    await offlineApi('/__panda/offline/rename', 'POST', { taskId: tid, title: clean })
    exitSelect()
    await loadTasks()
  }
const saveConfig = async (patch: { maxTasks?: number; maxSegments?: number }) => {
    try {
      const res = await offlineApi<{ ok?: boolean; maxTasks?: number; maxSegments?: number }>('/__panda/offline/config', 'POST', patch)
      if (typeof res.maxTasks === 'number' && typeof res.maxSegments === 'number') {
        setDlConfig({ maxTasks: res.maxTasks, maxSegments: res.maxSegments })
        notify(`已儲存：同時 ${res.maxTasks} 集 × 每集 ${res.maxSegments} 線`)
      }
    } catch {
      notify('儲存設定失敗')
    }
}
  const allSelected = tasks.length > 0 && selectedIds.length === tasks.length

  return (
    <main className="page po-page">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
          <h1 style={{ fontSize: 22, fontWeight: 700, margin: 0 }}>下载</h1>
          <span style={{ fontSize: 12, color: '#94a3b8' }}>共 {tasks.length} 條</span>
        </div>
        <button type="button" className="po-btn sec" onClick={() => setShowSettings(v => !v)}>
          {showSettings ? '收起設定' : `${dlConfig.maxTasks}集×${dlConfig.maxSegments}線 ⚙`}
        </button>
      </div>

      {showSettings && (
        <div className="po-cfg">
          <div className="po-cfg-row">
            <span>同時下載集數</span>
            <div className="po-chips">
              {[1, 2, 3, 4].map(n => (
                <button key={n} type="button" className={dlConfig.maxTasks === n ? 'po-chip on' : 'po-chip'} onClick={() => void saveConfig({ maxTasks: n })}>{n}</button>
              ))}
            </div>
          </div>
          <div className="po-cfg-row">
            <span>每集連線數</span>
            <div className="po-chips">
              {[1, 2, 4, 6, 8].map(n => (
                <button key={n} type="button" className={dlConfig.maxSegments === n ? 'po-chip on' : 'po-chip'} onClick={() => void saveConfig({ maxSegments: n })}>{n}</button>
              ))}
            </div>
          </div>
          <div style={{ fontSize: 11, color: '#94a3b8' }}>
            如果常遇到 HTTP 502，建議揀「1 集 × 2 線」；改完即時生效，新下載或重試會用新設定。
          </div>
        </div>
      )}

      {selectMode && (
        <div className="po-batch">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontWeight: 600 }}>已選 {selectedIds.length} 條</span>
            <button type="button" className="po-btn sec" onClick={() => setSelectedIds(allSelected ? [] : tasks.map(t => t.taskId))}>
              {allSelected ? '全不選' : '全選'}
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="po-btn"
              disabled={selectedIds.length !== 1}
              onClick={() => {
                const target = tasks.find(t => t.taskId === selectedIds[0])
                if (target) setRenameState({ taskId: target.taskId, value: target.title })
              }}
            >
              改名
            </button>
            <button type="button" className="po-btn danger" disabled={selectedIds.length === 0} onClick={() => confirmDeleteIds(selectedIds)}>
              刪除
            </button>
            <button type="button" className="po-btn sec" onClick={exitSelect}>取消</button>
          </div>
        </div>
      )}

      {!selectMode && tasks.length > 0 && (
        <div style={{ fontSize: 11, color: '#64748b' }}>提示：長按任何一條片可以改名或多選刪除</div>
      )}

      {tasks.length === 0 ? (
        <div style={{ textAlign: 'center', color: '#94a3b8', padding: '56px 16px', fontSize: 14 }}>
          暫時未有離線影片
          <div style={{ fontSize: 12, color: '#64748b', marginTop: 8 }}>去影片詳情頁撳「收藏」左邊嘅「下载」掣就可以揀集數下載</div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {tasks.map(task => {
            const isSel = selectedIds.includes(task.taskId)
            const pct = task.total > 0 ? Math.round((task.done / task.total) * 100) : 0
            return (
              <div
                key={task.taskId}
                className={isSel ? 'po-row sel' : 'po-row'}
                onContextMenu={e => e.preventDefault()}
                onPointerDown={e => {
                  if ((e.target as HTMLElement).closest('button')) return
                  holdFiredRef.current = false
                  pressingRef.current = true
                  startPosRef.current = { x: e.clientX, y: e.clientY }
                  holdTimerRef.current = window.setTimeout(() => {
                    holdTimerRef.current = null
                    pressingRef.current = false
                    holdFiredRef.current = true
                    if (typeof navigator.vibrate === 'function') navigator.vibrate(25)
                    if (!selectMode) {
                      setSelectMode(true)
                      setSelectedIds([task.taskId])
                    } else {
                      toggleSelect(task.taskId)
                    }
                  }, 480)
                }}
                onPointerMove={e => {
                  if (holdTimerRef.current !== null && Math.hypot(e.clientX - startPosRef.current.x, e.clientY - startPosRef.current.y) > 10) {
                    clearHold()
                  }
                }}
                onPointerUp={clearHold}
                onPointerCancel={clearHold}
                onClick={e => {
                  if (holdFiredRef.current) { holdFiredRef.current = false; return }
                  if ((e.target as HTMLElement).closest('button')) return
                  if (selectMode) toggleSelect(task.taskId)
                }}
              >
                {selectMode && <div className="po-check">{isSel ? '✓' : ''}</div>}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.title}</div>
                  <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 3 }}>
                    {task.status === 'downloading'
                      ? `下載中 ${pct}%（${task.done}/${task.total}）· ${formatBytes(task.bytes)}`
                      : task.status === 'completed'
                        ? `已完成 · ${formatBytes(task.bytes)} · ${task.type.toUpperCase()}`
                        : `${task.status === 'cancelled' ? '已取消' : '失敗'}：${task.error || ''}`}
                  </div>
                </div>
                {!selectMode && (
                  <div style={{ display: 'flex', gap: 6, flexShrink: 0, alignItems: 'center' }}>
                    {task.status === 'completed' && (
                      <button type="button" className="po-btn" onClick={() => void openPlay(task)}>播放</button>
                    )}
                    {task.status === 'downloading' && (
                      <button type="button" className="po-btn sec" onClick={() => void offlineApi('/__panda/offline/cancel', 'POST', { taskId: task.taskId }).then(loadTasks)}>取消</button>
                    )}
                    {(task.status === 'failed' || task.status === 'cancelled') && (
                      <button
                        type="button"
                        className="po-btn po-icon-btn"
                        aria-label="重新下載"
                        title="重新下載"
                        disabled={Boolean(retrying[task.taskId])}
                        onClick={() => void retryTask(task)}
                      >
                        <ReloadGlyph size={15} />
                      </button>
                    )}
                    <button type="button" className="po-btn danger" onClick={() => confirmDeleteIds([task.taskId])}>刪除</button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {confirmState && (
        <div className="po-modal" onClick={e => { if (e.target === e.currentTarget) setConfirmState(null) }}>
          <div className="po-modal-box">
            <div style={{ fontSize: 15, fontWeight: 700 }}>確認刪除</div>
            <div style={{ fontSize: 13, color: '#cbd5e1', lineHeight: 1.45 }}>{confirmState.message}</div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="po-btn sec" onClick={() => setConfirmState(null)}>取消</button>
              <button type="button" className="po-btn danger" onClick={() => void executeDelete()}>確定刪除</button>
            </div>
          </div>
        </div>
      )}

      {renameState && (
        <div className="po-modal" onClick={e => { if (e.target === e.currentTarget) setRenameState(null) }}>
          <div className="po-modal-box">
            <div style={{ fontSize: 15, fontWeight: 700 }}>重新命名</div>
            <input
              className="po-input"
              autoFocus
              value={renameState.value}
              onChange={e => setRenameState({ ...renameState, value: e.target.value })}
              onKeyDown={e => { if (e.key === 'Enter') void executeRename() }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="po-btn sec" onClick={() => setRenameState(null)}>取消</button>
              <button type="button" className="po-btn" onClick={() => void executeRename()}>儲存</button>
            </div>
          </div>
        </div>
      )}

      {playing && (
        <div className="po-player">
          <div className="po-player-bar">
            <div style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{playing.task.title}</div>
            <button type="button" className="po-btn sec" onClick={stopPlayer}>返回</button>
          </div>
          <video ref={videoRef} className="po-video" controls playsInline />
        </div>
      )}
    </main>
  )
}
