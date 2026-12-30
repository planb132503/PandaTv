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
  status: 'queued' | 'downloading' | 'paused' | 'completed' | 'failed' | 'cancelled'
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
  poster?: string
  hasThumb?: boolean
  duration?: number
  position?: number
}

interface ProxyConfig { token: string; origin: string }
type TabKind = 'active' | 'done'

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
  } catch { return null }
}

async function offlineApi<T>(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<T> {
  const cfg = await getProxyConfig()
  if (!cfg) throw new Error('離線服務未就緒')
  const res = await fetch(`${cfg.origin}${path}`, {
    method,
    headers: { 'X-Panda-Token': cfg.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return (await res.json()) as T
}

async function fetchOfflineList(): Promise<OfflineTask[]> {
  try {
    const data = await offlineApi<{ items?: OfflineTask[] }>('/__panda/offline/list')
    return [...(data.items || [])].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  } catch { return [] }
}

const episodeTaskId = (showId: string, ep: number) =>
  `show_${showId}_ep_${ep}`.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.\./g, '_').slice(0, 80)

function parseLegacyTaskId(taskId: string): { showId: string; episode: number } | null {
  const m = taskId.match(/^show_([^_]+)_ep_(\d+)$/)
  if (!m) return null
  const ep = Number(m[2])
  return Number.isFinite(ep) && ep > 0 ? { showId: m[1], episode: ep } : null
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  const mb = bytes / (1024 * 1024)
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`
}

function formatSpeed(bps: number): string {
  if (!bps || bps <= 0) return ''
  const mb = bps / (1024 * 1024)
  return mb >= 1 ? `${mb.toFixed(2)} MB/S` : `${Math.max(1, Math.round(bps / 1024))} kB/S`
}

function formatDuration(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return ''
  const total = Math.floor(sec)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const p = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`
}

function getWatchPercent(task: OfflineTask): number {
  const d = task.duration ?? 0
  const p = task.position ?? 0
  if (!Number.isFinite(d) || d <= 0 || !Number.isFinite(p) || p <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((p / d) * 100)))
}

function encodeBase64Url(input: string): string {
  try {
    const bytes = new TextEncoder().encode(input)
    let bin = ''
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  } catch { return '' }
}

function resolveThumbUrl(task: OfflineTask, cfg: ProxyConfig | null): string {
  if (!cfg) return ''
  if (task.hasThumb) return `${cfg.origin}/__panda/offline/file/${cfg.token}/${encodeURIComponent(task.taskId)}/thumb.jpg`
  if (task.poster && /^https?:\/\//i.test(task.poster)) {
    const enc = encodeBase64Url(task.poster)
    if (enc) return `${cfg.origin}/__panda/img/${cfg.token}?u=${enc}`
  }
  return ''
}

const DownloadGlyph = ({ size = 16 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M5 20h14" />
  </svg>
)

const DownArrowBarGlyph = ({ size = 21 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M10.5 3h3v9.5h4L12 18l-5.5-5.5h4V3z" />
    <rect x="4.5" y="19.5" width="15" height="2" rx="1" />
  </svg>
)

const PauseGlyph = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <rect x="6.5" y="4.5" width="4" height="15" rx="1.2" />
    <rect x="13.5" y="4.5" width="4" height="15" rx="1.2" />
  </svg>
)

const ClockGlyph = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3.2 2" />
  </svg>
)

const ReloadGlyph = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
  </svg>
)

const CloseGlyph = ({ size = 18 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
    <path d="M6 6l12 12" /><path d="M18 6L6 18" />
  </svg>
)

const DotsGlyph = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="12" cy="5" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="12" cy="19" r="2" />
  </svg>
)

const ClapperGlyph = ({ size = 26 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M3 10h18v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-9z" />
    <path d="M3.2 8.2 4.3 4.8a1.5 1.5 0 0 1 1.85-1l14.2 3.8-.6 2.2-16.55-1.6zM7 4.7l2 3.1m2.5-1.9 2 3.1m2.5-1.9 2 3.1" />
  </svg>
)

function ensureStyles() {
  if (document.getElementById('panda-offline-styles')) return
  const s = document.createElement('style')
  s.id = 'panda-offline-styles'
  s.textContent = `
    .po-trigger{display:inline-flex;align-items:center;gap:5px;height:34px;padding:0 12px;border-radius:999px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.08);color:#f8fafc;font-size:13px;font-weight:500;white-space:nowrap;flex-shrink:0}
    .po-backdrop{position:fixed;inset:0;z-index:9990;background:rgba(0,0,0,.64);display:flex;align-items:flex-end;justify-content:center}
    .po-sheet{width:100%;max-width:560px;max-height:78vh;background:#141821;color:#f8fafc;border-radius:18px 18px 0 0;padding:16px 16px calc(20px + var(--android-sab,0px));display:flex;flex-direction:column;gap:12px;overflow:hidden}
    .po-sheet-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
    .po-ep-grid{overflow-y:auto;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;padding:2px 0}
    .po-ep-btn{position:relative;height:46px;border-radius:10px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.07);color:#f8fafc;font-size:14px;font-weight:600;display:flex;align-items:center;justify-content:center}
    .po-ep-btn.active{border-color:rgba(110,231,183,.55)}
    .po-ep-btn.done{background:rgba(16,185,129,.18);border-color:rgba(52,211,153,.55)}
    .po-ep-btn.busy{background:rgba(37,99,235,.22);border-color:rgba(96,165,250,.6)}
    .po-ep-btn.paused{background:rgba(245,158,11,.18);border-color:rgba(251,191,36,.5)}
    .po-ep-btn.failed{background:rgba(220,38,38,.18);border-color:rgba(248,113,113,.55)}
    .po-ep-badge{position:absolute;right:3px;bottom:2px;min-width:14px;height:14px;padding:0 3px;border-radius:999px;font-size:9px;font-weight:700;display:flex;align-items:center;justify-content:center;color:#fff}
    .po-ep-badge.done{background:#10b981}.po-ep-badge.busy{background:#2563eb}.po-ep-badge.paused{background:#d97706}.po-ep-badge.failed{background:#dc2626}
    .po-btn{border:none;border-radius:8px;padding:7px 11px;font-size:12px;font-weight:600;background:#2563eb;color:#fff;white-space:nowrap;flex-shrink:0}
    .po-btn:disabled{opacity:.4}.po-btn.sec{background:rgba(255,255,255,.14)}.po-btn.danger{background:#dc2626}
    .po-page{padding:calc(14px + var(--android-sat,0px)) 14px calc(92px + var(--android-sab,0px));display:flex;flex-direction:column;gap:12px}
    .po-tabs{display:flex;gap:8px;background:rgba(255,255,255,.06);padding:4px;border-radius:12px}
    .po-tab{flex:1;position:relative;height:36px;border:none;border-radius:9px;background:transparent;color:#94a3b8;font-size:14px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:6px}
    .po-tab.on{background:#1f2937;color:#38bdf8}
    .po-badge{min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:#ef4444;color:#fff;font-size:11px;font-weight:700;display:inline-flex;align-items:center;justify-content:center}
    .po-cfg{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:10px}
    .po-cfg-row{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px}
    .po-chips{display:flex;gap:6px;flex-wrap:wrap}
    .po-chip{min-width:34px;height:30px;padding:0 9px;border-radius:8px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.06);color:#e2e8f0;font-size:12px;font-weight:600}
    .po-chip.on{background:#2563eb;border-color:#3b82f6;color:#fff}
    .po-batch{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:10px;background:rgba(37,99,235,.22);border:1px solid rgba(96,165,250,.4);font-size:12px}
    .po-card{display:flex;align-items:center;gap:12px;padding:10px;border-radius:14px;background:rgba(255,255,255,.06);border:1px solid transparent;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
    .po-card.sel{background:rgba(37,99,235,.22);border-color:rgba(96,165,250,.7)}
    .po-check{width:20px;height:20px;border-radius:999px;border:2px solid rgba(255,255,255,.4);flex-shrink:0;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#fff}
    .po-card.sel .po-check{background:#2563eb;border-color:#2563eb}
    .po-thumb{position:relative;width:110px;height:66px;border-radius:10px;overflow:hidden;flex-shrink:0;background:linear-gradient(135deg,#60a5fa,#3b82f6);display:flex;align-items:center;justify-content:center;color:#fff}
    .po-thumb img{width:100%;height:100%;object-fit:cover;display:block}
    .po-dur{position:absolute;right:5px;bottom:4px;padding:1px 5px;border-radius:4px;background:rgba(0,0,0,.76);color:#fff;font-size:10.5px;font-weight:600;line-height:1.3;font-variant-numeric:tabular-nums}
    .po-top{display:flex;align-items:flex-start;justify-content:space-between;gap:6px}
    .po-title{font-size:14px;font-weight:600;line-height:1.32;color:#f8fafc;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;flex:1;min-width:0}
    .po-x{border:none;background:transparent;color:#94a3b8;padding:2px;margin:-2px -2px 0 0;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
    .po-bar{width:100%;height:4px;border-radius:999px;background:rgba(255,255,255,.16);overflow:hidden;margin:6px 0 5px}
    .po-bar-fill{height:100%;background:#3b82f6;border-radius:999px}
    .po-bar-fill.dl{background:#ec4899}.po-bar-fill.paused{background:#38bdf8}
    .po-dl-foot{display:flex;align-items:center;justify-content:space-between;gap:8px}
    .po-dl-meta{min-width:0;flex:1;font-size:11.5px;color:#94a3b8;line-height:1.35;font-variant-numeric:tabular-nums}
    .po-speed{color:#f472b6;font-weight:700}
    .po-slot-btn{border:none;background:transparent;width:36px;height:36px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;padding:0}
    .po-slot-btn.blue{color:#38bdf8}.po-slot-btn.muted{color:#cbd5e1}.po-slot-btn.retry{color:#60a5fa}
    .po-done-meta{margin-top:8px;display:flex;align-items:center;gap:7px;font-size:12px;color:#94a3b8;font-variant-numeric:tabular-nums}
    .po-done-bar{width:64px;height:4px;border-radius:999px;background:rgba(255,255,255,.18);overflow:hidden;flex-shrink:0}
    .po-dots{border:none;background:transparent;color:#94a3b8;width:34px;height:44px;margin-right:-6px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
    .po-modal{position:fixed;inset:0;z-index:10020;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center;padding:20px}
    .po-modal-box{width:100%;max-width:340px;background:#1e2433;color:#f8fafc;border-radius:14px;padding:16px;display:flex;flex-direction:column;gap:12px}
    .po-menu-btn{width:100%;text-align:left;border:none;border-radius:10px;padding:12px 14px;background:rgba(255,255,255,.07);color:#f8fafc;font-size:14px;font-weight:600}
    .po-menu-btn.danger{color:#f87171}
    .po-input{padding:9px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.22);background:#0f172a;color:#fff;font-size:14px}
    .po-player{position:fixed;inset:0;z-index:10010;background:#000;display:flex;flex-direction:column}
    .po-player-bar{padding:calc(10px + var(--android-sat,0px)) 14px 10px;display:flex;align-items:center;justify-content:space-between;gap:10px;color:#fff;background:rgba(0,0,0,.78)}
    .po-video{width:100%;flex:1;background:#000}
  `
  document.head.appendChild(s)
}

export function OfflineDownloadButton({ item, activeEpisode, quality }: { item: Detail; activeEpisode: number; quality: Quality }) {
  const isAndroid = window.panda?.app.platform === 'android'
  const notify = useNotify()
  const [open, setOpen] = useState(false)
  const [tasks, setTasks] = useState<OfflineTask[]>([])
  const [resolving, setResolving] = useState<Record<number, boolean>>({})

  useEffect(() => { if (isAndroid) ensureStyles() }, [isAndroid])
  const loadTasks = useCallback(async () => { setTasks(await fetchOfflineList()) }, [])
  useEffect(() => {
    if (!open || !isAndroid) return
    void loadTasks()
    const timer = window.setInterval(() => void loadTasks(), 1500)
    return () => window.clearInterval(timer)
  }, [open, isAndroid, loadTasks])
  useBackHandler(open, () => setOpen(false))

  const taskById = useMemo(() => {
    const m = new Map<string, OfflineTask>()
    tasks.forEach(t => m.set(t.taskId, t))
    return m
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
    if (existing?.status === 'completed') { notify(isMovie ? '已下載，請到底部「下载」頁觀看' : `第 ${ep} 集已下載，請到底部「下载」頁觀看`); return }
    if (existing?.status === 'downloading' || existing?.status === 'queued' || resolving[ep]) {
      notify(existing?.status === 'queued' ? `第 ${ep} 集等待下載中` : isMovie ? '正在下載中' : `第 ${ep} 集正在下載中`); return
    }
    setResolving(p => ({ ...p, [ep]: true }))
    try {
      const epKey = item.episodeKeys?.[ep - 1]
      const isResume = existing?.status === 'paused' && Boolean(existing.sourceUrl)
      let absUrl = isResume ? existing!.sourceUrl! : ''
      let type: 'hls' | 'mp4' = isResume ? existing!.type : 'hls'
      if (!isResume) {
        const pb = await window.panda.data.playback(item.id, ep, quality, epKey)
        if (!pb?.url) throw new Error('未能取得播放網址')
        absUrl = new URL(pb.url, window.location.origin).toString()
        type = pb.format === 'mp4' ? 'mp4' : 'hls'
      }
      const res = await offlineApi<{ ok: boolean; error?: string }>('/__panda/offline/start', 'POST', {
        taskId: tid, title: existing?.title || (isMovie ? item.title : `${item.title} ${ep}`),
        url: absUrl, type, showId: item.id, episode: ep, episodeKey: epKey ?? '',
        poster: item.backdrop ?? item.poster ?? '', resume: isResume,
      })
      if (!res.ok) throw new Error(res.error || '加入下載失敗')
      notify(isResume ? `已繼續下載第 ${ep} 集` : isMovie ? `已加入下載「${item.title}」` : `已加入下載第 ${ep} 集`)
      await loadTasks()
    } catch (e) { notify(e instanceof Error ? e.message : '下載失敗') }
    finally { setResolving(p => { const n = { ...p }; delete n[ep]; return n }) }
  }

  return <>
    <button type="button" className="po-trigger" onClick={() => setOpen(true)} aria-label="下载"><DownloadGlyph size={15} /><span>下载</span></button>
    {open && <div className="po-backdrop" onClick={e => { if (e.target === e.currentTarget) setOpen(false) }}>
      <div className="po-sheet" role="dialog" aria-label="选择下载集数">
        <div className="po-sheet-head">
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 16, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.title}</div>
            <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 2 }}>{isMovie ? '點擊下載離線觀看' : `共 ${episodeList.length} 集 · 已下載 ${doneCount} 集`}</div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            <a className="po-btn sec" href="#/downloads" onClick={() => setOpen(false)} style={{ textDecoration: 'none' }}>查看下载</a>
            <button type="button" className="po-btn sec" onClick={() => setOpen(false)}>关闭</button>
          </div>
        </div>
        {isMovie ? (() => {
          const t = taskById.get(episodeTaskId(item.id, 1))
          const busy = Boolean(resolving[1]) || t?.status === 'downloading' || t?.status === 'queued'
          const pct = t && t.total > 0 ? Math.round((t.done / t.total) * 100) : 0
          const label = t?.status === 'completed' ? '已下載 ✓' : resolving[1] ? '解析中...' : t?.status === 'queued' ? '等待中' : t?.status === 'paused' ? '繼續下載' : busy ? `下載中 ${pct}%` : t?.status === 'failed' ? '重試下載' : '下載影片'
          return <button type="button" className="po-btn" style={{ height: 44, fontSize: 14 }} disabled={busy} onClick={() => void startEpisode(1)}>{label}</button>
        })() : <div className="po-ep-grid">{episodeList.map(ep => {
          const t = taskById.get(episodeTaskId(item.id, ep))
          const r = Boolean(resolving[ep])
          const isDone = t?.status === 'completed', isQ = t?.status === 'queued', isP = t?.status === 'paused', isF = t?.status === 'failed'
          const isB = r || t?.status === 'downloading' || isQ
          const pct = t && t.total > 0 ? Math.round((t.done / t.total) * 100) : 0
          const cls = ['po-ep-btn', ep === activeEpisode ? 'active' : '', isDone ? 'done' : isP ? 'paused' : isB ? 'busy' : isF ? 'failed' : ''].filter(Boolean).join(' ')
          return <button key={ep} type="button" className={cls} onClick={() => void startEpisode(ep)} title={item.episodeTitles?.[ep - 1]}>
            <span>{ep}</span>
            {isDone && <span className="po-ep-badge done">✓</span>}
            {isP && <span className="po-ep-badge paused">↓</span>}
            {isB && <span className="po-ep-badge busy">{r ? '…' : isQ ? '等' : `${pct}%`}</span>}
            {isF && <span className="po-ep-badge failed">!</span>}
          </button>
        })}</div>}
      </div>
    </div>}
  </>
}

export function OfflineDownloadsPage() {
  const { state } = useUser()
  const notify = useNotify()
  const [proxyCfg, setProxyCfg] = useState<ProxyConfig | null>(null)
  const [tasks, setTasks] = useState<OfflineTask[]>([])
  const [tab, setTab] = useState<TabKind>('done')
  const tabInitRef = useRef(false)
  const [speeds, setSpeeds] = useState<Record<string, number>>({})
  const speedRef = useRef<Map<string, { bytes: number; at: number }>>(new Map())
  const [busyMap, setBusyMap] = useState<Record<string, boolean>>({})
  const [showSettings, setShowSettings] = useState(false)
  const [dlConfig, setDlConfig] = useState({ maxTasks: 2, maxSegments: 4 })
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [menuTask, setMenuTask] = useState<OfflineTask | null>(null)
  const [confirmState, setConfirmState] = useState<{ ids: string[]; message: string } | null>(null)
  const [renameState, setRenameState] = useState<{ taskId: string; value: string } | null>(null)
  const [playing, setPlaying] = useState<{ task: OfflineTask; url: string } | null>(null)
  const pressingRef = useRef(false)
  const holdTimerRef = useRef<number | null>(null)
  const holdFiredRef = useRef(false)
  const startPosRef = useRef({ x: 0, y: 0 })
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const hlsRef = useRef<Hls | null>(null)
  const lastSavedRef = useRef(0)
  const playingTaskRef = useRef<OfflineTask | null>(null)

  useEffect(() => {
    ensureStyles()
    void getProxyConfig().then(setProxyCfg)
    void offlineApi<{ maxTasks?: number; maxSegments?: number }>('/__panda/offline/config')
      .then(res => { if (typeof res.maxTasks === 'number' && typeof res.maxSegments === 'number') setDlConfig({ maxTasks: res.maxTasks, maxSegments: res.maxSegments }) })
      .catch(() => {})
  }, [])

  const loadTasks = useCallback(async () => {
    const items = await fetchOfflineList()
    const now = Date.now()
    const nextSpeeds: Record<string, number> = {}
    for (const item of items) {
      if (item.status === 'downloading') {
        const prev = speedRef.current.get(item.taskId)
        if (prev && now > prev.at && item.bytes >= prev.bytes) {
          const bps = ((item.bytes - prev.bytes) * 1000) / (now - prev.at)
          if (bps > 0) nextSpeeds[item.taskId] = bps
        }
        speedRef.current.set(item.taskId, { bytes: item.bytes, at: now })
      } else {
        speedRef.current.delete(item.taskId)
      }
    }
    setSpeeds(nextSpeeds)
    setTasks(items)
    if (!tabInitRef.current && items.length > 0) {
      tabInitRef.current = true
      setTab(items.some(t => t.status !== 'completed') ? 'active' : 'done')
    }
    setSelectedIds(prev => prev.filter(id => items.some(t => t.taskId === id)))
    if (items.length === 0) setSelectMode(false)
  }, [])

  useEffect(() => {
    void loadTasks()
    const timer = window.setInterval(() => {
      if (!pressingRef.current && !confirmState && !renameState && !menuTask && !playing) void loadTasks()
    }, 1500)
    const onVisible = () => { if (document.visibilityState === 'visible') void loadTasks() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisible) }
  }, [loadTasks, confirmState, renameState, menuTask, playing])

  const activeTasks = useMemo(() => tasks.filter(t => t.status !== 'completed'), [tasks])
  const doneTasks = useMemo(() => tasks.filter(t => t.status === 'completed'), [tasks])
  const visibleTasks = tab === 'active' ? activeTasks : doneTasks

  const saveProgress = useCallback((taskId: string, position: number, duration: number) => {
    if (!Number.isFinite(position) || position < 0) return
    void offlineApi('/__panda/offline/progress', 'POST', { taskId, position, duration: Number.isFinite(duration) && duration > 0 ? duration : 0 }).catch(() => {})
  }, [])

  const stopPlayer = useCallback(() => {
    const v = videoRef.current
    const cur = playingTaskRef.current
    if (v && cur) saveProgress(cur.taskId, v.currentTime, v.duration)
    playingTaskRef.current = null
    if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null }
    if (v) { v.pause(); v.removeAttribute('src'); v.load() }
    setPlaying(null)
    void loadTasks()
  }, [saveProgress, loadTasks])

  useEffect(() => {
    if (!playing || !videoRef.current) return
    const v = videoRef.current
    const task = playing.task
    playingTaskRef.current = task
    lastSavedRef.current = 0
    const onLoaded = () => {
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : (task.duration ?? 0)
      const pos = task.position ?? 0
      if (pos > 5 && (dur <= 0 || pos < dur - 5)) { try { v.currentTime = pos } catch { /* ignore */ } }
      if (dur > 0) saveProgress(task.taskId, v.currentTime, dur)
    }
    const onTime = () => { const now = Date.now(); if (now - lastSavedRef.current < 3000) return; lastSavedRef.current = now; saveProgress(task.taskId, v.currentTime, v.duration) }
    const onPause = () => saveProgress(task.taskId, v.currentTime, v.duration)
    const onEnded = () => { const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : (task.duration ?? 0); if (dur > 0) saveProgress(task.taskId, dur, dur) }
    v.addEventListener('loadedmetadata', onLoaded); v.addEventListener('timeupdate', onTime); v.addEventListener('pause', onPause); v.addEventListener('ended', onEnded)
    let cancelled = false
    if (task.type === 'hls') {
      void import('hls.js').then(({ default: HlsLib }) => {
        if (cancelled || !videoRef.current) return
        if (HlsLib.isSupported()) {
          const hls = new HlsLib()
          hlsRef.current = hls
          hls.loadSource(playing.url); hls.attachMedia(v)
          hls.on(HlsLib.Events.MANIFEST_PARSED, () => { void v.play().catch(() => {}) })
        } else { v.src = playing.url; void v.play().catch(() => {}) }
      }).catch(() => { v.src = playing.url; void v.play().catch(() => {}) })
    } else { v.src = playing.url; void v.play().catch(() => {}) }
    return () => {
      cancelled = true
      v.removeEventListener('loadedmetadata', onLoaded); v.removeEventListener('timeupdate', onTime); v.removeEventListener('pause', onPause); v.removeEventListener('ended', onEnded)
      if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null }
    }
  }, [playing, saveProgress])

  const exitSelect = useCallback(() => { setSelectMode(false); setSelectedIds([]) }, [])
  useBackHandler(Boolean(menuTask), () => setMenuTask(null))
  useBackHandler(Boolean(confirmState), () => setConfirmState(null))
  useBackHandler(Boolean(renameState), () => setRenameState(null))
  useBackHandler(Boolean(playing), stopPlayer)
  useBackHandler(selectMode && !confirmState && !renameState && !menuTask && !playing, exitSelect)

  const openPlay = async (task: OfflineTask) => {
    const cfg = proxyCfg ?? await getProxyConfig()
    if (!cfg) return
    setPlaying({ task, url: `${cfg.origin}/__panda/offline/file/${cfg.token}/${encodeURIComponent(task.taskId)}/${encodeURIComponent(task.localEntry)}` })
  }

  const pauseTask = async (task: OfflineTask) => {
    if (busyMap[task.taskId]) return
    setBusyMap(p => ({ ...p, [task.taskId]: true }))
    try { await offlineApi('/__panda/offline/pause', 'POST', { taskId: task.taskId }); await loadTasks() }
    finally { setBusyMap(p => { const n = { ...p }; delete n[task.taskId]; return n }) }
  }

  const resumeOrRetry = async (task: OfflineTask, isResume: boolean) => {
    if (busyMap[task.taskId]) return
    setBusyMap(p => ({ ...p, [task.taskId]: true }))
    try {
      const legacy = parseLegacyTaskId(task.taskId)
      const showId = task.showId || legacy?.showId || ''
      const episode = task.episode && task.episode > 0 ? task.episode : (legacy?.episode || 0)
      let url = isResume ? (task.sourceUrl || '') : ''
      let type: 'hls' | 'mp4' = task.type
      if (!url && showId && episode > 0) {
        try {
          const pb = await window.panda.data.playback(showId, episode, playbackPreferences.wantedQuality({ quality: state.settings.quality }), task.episodeKey || undefined)
          if (pb?.url) { url = new URL(pb.url, window.location.origin).toString(); type = pb.format === 'mp4' ? 'mp4' : 'hls' }
        } catch { /* fallback below */ }
      }
      if (!url && task.sourceUrl) url = task.sourceUrl
      if (!url) { notify('舊任務未記低影片資料，請返詳情頁重新下載'); return }
      const res = await offlineApi<{ ok: boolean; error?: string }>('/__panda/offline/start', 'POST', {
        taskId: task.taskId, title: task.title, url, type, showId, episode, episodeKey: task.episodeKey ?? '', poster: task.poster ?? '', resume: isResume,
      })
      if (!res.ok) throw new Error(res.error || '操作失敗')
      notify(isResume ? `已繼續下載「${task.title}」` : `已重新下載「${task.title}」`)
      await loadTasks()
    } catch (e) { notify(e instanceof Error ? e.message : '操作失敗') }
    finally { setBusyMap(p => { const n = { ...p }; delete n[task.taskId]; return n }) }
  }

  const toggleSelect = (id: string) => setSelectedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
  const clearHold = () => { pressingRef.current = false; if (holdTimerRef.current !== null) { window.clearTimeout(holdTimerRef.current); holdTimerRef.current = null } }

  const confirmDelete = (ids: string[]) => {
    if (!ids.length) return
    const single = ids.length === 1 ? tasks.find(t => t.taskId === ids[0]) : undefined
    setConfirmState({ ids, message: single ? `確定要刪除「${single.title}」？刪除後無法復原。` : `確定要刪除已選嘅 ${ids.length} 條影片？刪除後無法復原。` })
  }

  const executeDelete = async () => {
    if (!confirmState) return
    const ids = confirmState.ids
    setConfirmState(null)
    await Promise.all(ids.map(id => offlineApi('/__panda/offline/remove', 'POST', { taskId: id })))
    exitSelect(); await loadTasks()
  }

  const executeRename = async () => {
    if (!renameState) return
    const clean = renameState.value.trim()
    if (!clean) return
    const tid = renameState.taskId
    setRenameState(null)
    await offlineApi('/__panda/offline/rename', 'POST', { taskId: tid, title: clean })
    exitSelect(); await loadTasks()
  }

  const saveConfig = async (patch: { maxTasks?: number; maxSegments?: number }) => {
    try {
      const res = await offlineApi<{ maxTasks?: number; maxSegments?: number }>('/__panda/offline/config', 'POST', patch)
      if (typeof res.maxTasks === 'number' && typeof res.maxSegments === 'number') {
        setDlConfig({ maxTasks: res.maxTasks, maxSegments: res.maxSegments })
        notify(`已儲存：同時 ${res.maxTasks} 集 × 每集 ${res.maxSegments} 線`)
      }
    } catch { notify('儲存設定失敗') }
  }

  const allSelected = visibleTasks.length > 0 && visibleTasks.every(t => selectedIds.includes(t.taskId))

  return (
    <main className="page po-page">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <h1 style={{ fontSize: 22, fontWeight: 700, margin: 0 }}>{tab === 'active' ? '下載中' : '已下載'}</h1>
        <button type="button" className="po-btn sec" onClick={() => setShowSettings(v => !v)}>
          {showSettings ? '收起設定' : `${dlConfig.maxTasks}集×${dlConfig.maxSegments}線 ⚙`}
        </button>
      </div>

      <div className="po-tabs">
        <button type="button" className={tab === 'active' ? 'po-tab on' : 'po-tab'} onClick={() => { exitSelect(); setTab('active') }}>
          <span>下載中</span>{activeTasks.length > 0 && <span className="po-badge">{activeTasks.length}</span>}
        </button>
        <button type="button" className={tab === 'done' ? 'po-tab on' : 'po-tab'} onClick={() => { exitSelect(); setTab('done') }}>
          <span>已下載</span>{doneTasks.length > 0 && <span style={{ fontSize: 12, opacity: .75 }}>({doneTasks.length})</span>}
        </button>
      </div>

      {showSettings && <div className="po-cfg">
        <div className="po-cfg-row"><span>同時下載集數</span><div className="po-chips">{[1, 2, 3, 4].map(n => <button key={n} type="button" className={dlConfig.maxTasks === n ? 'po-chip on' : 'po-chip'} onClick={() => void saveConfig({ maxTasks: n })}>{n}</button>)}</div></div>
        <div className="po-cfg-row"><span>每集連線數</span><div className="po-chips">{[1, 2, 4, 6, 8].map(n => <button key={n} type="button" className={dlConfig.maxSegments === n ? 'po-chip on' : 'po-chip'} onClick={() => void saveConfig({ maxSegments: n })}>{n}</button>)}</div></div>
        <div style={{ fontSize: 11, color: '#94a3b8' }}>如果常遇到 HTTP 502，建議揀「1 集 × 2 線」或「2 集 × 4 線」；改完即時生效。</div>
      </div>}

      {selectMode && <div className="po-batch">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontWeight: 600 }}>已選 {selectedIds.length} 條</span>
          <button type="button" className="po-btn sec" onClick={() => setSelectedIds(allSelected ? [] : visibleTasks.map(t => t.taskId))}>{allSelected ? '全不選' : '全選'}</button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button type="button" className="po-btn" disabled={selectedIds.length !== 1} onClick={() => { const t = tasks.find(x => x.taskId === selectedIds[0]); if (t) setRenameState({ taskId: t.taskId, value: t.title }) }}>改名</button>
          <button type="button" className="po-btn danger" disabled={selectedIds.length === 0} onClick={() => confirmDelete(selectedIds)}>刪除</button>
          <button type="button" className="po-btn sec" onClick={exitSelect}>取消</button>
        </div>
      </div>}

      {visibleTasks.length === 0 ? (
        <div style={{ textAlign: 'center', color: '#94a3b8', padding: '56px 16px', fontSize: 14 }}>
          {tab === 'active' ? '暫時冇下載中任務' : '暫時未有已下載影片'}
          <div style={{ fontSize: 12, color: '#64748b', marginTop: 8 }}>去影片詳情頁撳「收藏」左邊嘅「下载」掣就可以揀集數下載</div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {visibleTasks.map(task => {
            const isSel = selectedIds.includes(task.taskId)
            const dlPct = task.total > 0 ? Math.round((task.done / task.total) * 100) : 0
            const watchPct = getWatchPercent(task)
            const durText = formatDuration(task.duration)
            const thumbUrl = resolveThumbUrl(task, proxyCfg)
            const spd = formatSpeed(speeds[task.taskId] ?? 0)
            const busy = Boolean(busyMap[task.taskId])
            const isDone = task.status === 'completed'
            return (
              <div
                key={task.taskId}
                className={isSel ? 'po-card sel' : 'po-card'}
                onContextMenu={e => e.preventDefault()}
                onPointerDown={e => {
                  if ((e.target as HTMLElement).closest('button')) return
                  holdFiredRef.current = false
                  pressingRef.current = true
                  startPosRef.current = { x: e.clientX, y: e.clientY }
                  holdTimerRef.current = window.setTimeout(() => {
                    holdTimerRef.current = null; pressingRef.current = false; holdFiredRef.current = true
                    if (typeof navigator.vibrate === 'function') navigator.vibrate(25)
                    if (!selectMode) { setSelectMode(true); setSelectedIds([task.taskId]) } else toggleSelect(task.taskId)
                  }, 480)
                }}
                onPointerMove={e => { if (holdTimerRef.current !== null && Math.hypot(e.clientX - startPosRef.current.x, e.clientY - startPosRef.current.y) > 10) clearHold() }}
                onPointerUp={clearHold}
                onPointerCancel={clearHold}
                onClick={e => {
                  if (holdFiredRef.current) { holdFiredRef.current = false; return }
                  if ((e.target as HTMLElement).closest('button')) return
                  if (selectMode) toggleSelect(task.taskId)
                  else if (isDone) void openPlay(task)
                }}
              >
                {selectMode && <div className="po-check">{isSel ? '✓' : ''}</div>}
                <div className="po-thumb">
                  {thumbUrl ? <img src={thumbUrl} alt="" loading="lazy" /> : <ClapperGlyph />}
                  {isDone && durText && <span className="po-dur">{durText}</span>}
                </div>
                {isDone ? (
                  <>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="po-title">{task.title}</div>
                      <div className="po-done-meta">
                        <div className="po-done-bar"><div className="po-bar-fill" style={{ width: `${watchPct}%` }} /></div>
                        <span>{watchPct}%</span>
                        <ClapperGlyph size={13} />
                        <span>{formatBytes(task.bytes)}</span>
                      </div>
                    </div>
                    {!selectMode && (
                      <button type="button" className="po-dots" aria-label="更多操作" onClick={e => { e.stopPropagation(); setMenuTask(task) }}>
                        <DotsGlyph />
                      </button>
                    )}
                  </>
                ) : (
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="po-top">
                      <div className="po-title" style={{ WebkitLineClamp: 1 }}>{task.title}</div>
                      {!selectMode && <button type="button" className="po-x" aria-label="刪除" onClick={e => { e.stopPropagation(); confirmDelete([task.taskId]) }}><CloseGlyph /></button>}
                    </div>
                    <div className="po-bar">
                      <div className={task.status === 'downloading' ? 'po-bar-fill dl' : task.status === 'paused' ? 'po-bar-fill paused' : 'po-bar-fill'} style={{ width: `${dlPct}%` }} />
                    </div>
                    <div className="po-dl-foot">
                      <div className="po-dl-meta">
                        <div>{formatBytes(task.bytes)}{task.total > 0 ? ` · ${task.done}/${task.total}` : ''}</div>
                        {task.status === 'downloading' && <div className="po-speed">{spd || '下載中...'}</div>}
                        {task.status === 'queued' && <div>等待中</div>}
                        {task.status === 'paused' && <div>下載暫停</div>}
                        {(task.status === 'failed' || task.status === 'cancelled') && <div style={{ color: '#f87171', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.error || '下載失敗'}</div>}
                      </div>
                      {!selectMode && <>
                        {task.status === 'downloading' && <button type="button" className="po-slot-btn muted" aria-label="暫停下載" disabled={busy} onClick={e => { e.stopPropagation(); void pauseTask(task) }}><PauseGlyph /></button>}
                        {task.status === 'queued' && <button type="button" className="po-slot-btn blue" aria-label="等待中（點擊暫停）" disabled={busy} onClick={e => { e.stopPropagation(); void pauseTask(task) }}><ClockGlyph /></button>}
                        {task.status === 'paused' && <button type="button" className="po-slot-btn blue" aria-label="繼續下載" disabled={busy} onClick={e => { e.stopPropagation(); void resumeOrRetry(task, true) }}><DownArrowBarGlyph /></button>}
                        {(task.status === 'failed' || task.status === 'cancelled') && <button type="button" className="po-slot-btn retry" aria-label="重新下載" disabled={busy} onClick={e => { e.stopPropagation(); void resumeOrRetry(task, false) }}><ReloadGlyph /></button>}
                      </>}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {menuTask && <div className="po-modal" onClick={e => { if (e.target === e.currentTarget) setMenuTask(null) }}>
        <div className="po-modal-box">
          <div style={{ fontSize: 14, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{menuTask.title}</div>
          <button type="button" className="po-menu-btn" onClick={() => { const t = menuTask; setMenuTask(null); setRenameState({ taskId: t.taskId, value: t.title }) }}>重新命名</button>
          <button type="button" className="po-menu-btn danger" onClick={() => { const t = menuTask; setMenuTask(null); confirmDelete([t.taskId]) }}>刪除</button>
          <button type="button" className="po-btn sec" style={{ width: '100%', padding: '10px 0' }} onClick={() => setMenuTask(null)}>取消</button>
        </div>
      </div>}

      {confirmState && <div className="po-modal" onClick={e => { if (e.target === e.currentTarget) setConfirmState(null) }}>
        <div className="po-modal-box">
          <div style={{ fontSize: 15, fontWeight: 700 }}>確認刪除</div>
          <div style={{ fontSize: 13, color: '#cbd5e1', lineHeight: 1.45 }}>{confirmState.message}</div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="po-btn sec" onClick={() => setConfirmState(null)}>取消</button>
            <button type="button" className="po-btn danger" onClick={() => void executeDelete()}>確定刪除</button>
          </div>
        </div>
      </div>}

      {renameState && <div className="po-modal" onClick={e => { if (e.target === e.currentTarget) setRenameState(null) }}>
        <div className="po-modal-box">
          <div style={{ fontSize: 15, fontWeight: 700 }}>重新命名</div>
          <input className="po-input" autoFocus value={renameState.value} onChange={e => setRenameState({ ...renameState, value: e.target.value })} onKeyDown={e => { if (e.key === 'Enter') void executeRename() }} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="po-btn sec" onClick={() => setRenameState(null)}>取消</button>
            <button type="button" className="po-btn" onClick={() => void executeRename()}>儲存</button>
          </div>
        </div>
      </div>}

      {playing && <div className="po-player">
        <div className="po-player-bar">
          <div style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{playing.task.title}</div>
          <button type="button" className="po-btn sec" onClick={stopPlayer}>返回</button>
        </div>
        <video ref={videoRef} className="po-video" controls playsInline />
      </div>}
    </main>
  )
}
