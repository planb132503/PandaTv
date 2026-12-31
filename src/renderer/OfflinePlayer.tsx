import { useEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import type Hls from 'hls.js'
import type { Speed } from '../contract/types'
import { OSD_MS, PLAYER_IDLE_MS, SEEK_STEP_SECONDS, SPEEDS } from '../contract/constants'
import { clock, speedButtonLabel, speedLabel } from '../contract/rules'
import { fmt, t } from '../contract/copy'
import { extra } from '../copy.extra'
import type { IconName } from './icons/names'
import type { WindowState } from '../shared/api'
import { dataAttr, Icon, IconButton, SelectMenu } from './components'
import { FullscreenClock } from './FullscreenClock'
import { MobilePlayerPicker } from './MobilePlayerPicker'
import { isDoubleTap, usePlayerGestures, type SwipePreview } from './player-gestures'
import { isPlayerRotated, playerPointerRatio } from './player-coordinates'
import { subscribeWindowState, useFullscreenLayout } from './fullscreen-layout'
import { coverZoomFor, MIN_VIDEO_ZOOM, videoFrameStyle, type PinchTarget, type VideoFitMode } from './video-frame'
import { bufferedRanges } from './player-model'
import { playbackPreferences } from './playback-preferences'
import { errorText, useNotify, useUser } from './state'
import { useBackHandler } from './router'
import { isAppleMobile, isMobilePlatform } from './device'

const SPEED_ITEMS = SPEEDS.map(value => ({ value, label: speedLabel(value) }))
const PICTURE_ITEMS: { value: VideoFitMode; label: string }[] = [
  { value: 'contain', label: extra.pictureContain },
  { value: 'cover', label: extra.pictureCover },
  { value: 'fill', label: extra.pictureFill },
]
const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value))

function LockedScreen({ onUnlock }: { onUnlock: () => void }) {
  const [visible, setVisible] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const lastTap = useRef<{ time: number; x: number; y: number }>(undefined)
  const reveal = (event?: MouseEvent) => {
    lastTap.current = event ? { time: Date.now(), x: event.clientX, y: event.clientY } : undefined
    clearTimeout(timer.current)
    setVisible(true)
    timer.current = setTimeout(() => setVisible(false), PLAYER_IDLE_MS)
  }
  const unlock = (event: MouseEvent) => {
    if (lastTap.current && event.detail && isDoubleTap(lastTap.current, event.clientX, event.clientY, Date.now())) return
    onUnlock()
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  useBackHandler(true, reveal)

  return <>
    <button type="button" className="player__lock-shield" aria-label={extra.showUnlock}
      onClick={reveal} onContextMenu={event => event.preventDefault()} />
    {visible && <button type="button" className="player__unlock" aria-label={extra.unlockScreen} onClick={unlock}>
      <Icon name="lock" size="lg" />
    </button>}
  </>
}

export interface OfflinePlayerProps {
  title: string
  url: string
  type: 'hls' | 'mp4'
  initialPosition?: number
  initialDuration?: number
  onSaveProgress: (position: number, duration: number) => void
  onClose: () => void
}
async function setOfflineSensor(enabled: boolean) {
  try {
    const res = await fetch('/__panda/config.json')
    if (!res.ok) return
    const cfg = (await res.json()) as { token?: string; platform?: string; origin?: string }
    if (cfg.platform !== 'android' || !cfg.token) return
    await fetch(`${cfg.origin || window.location.origin}/__panda/native/offline-sensor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Panda-Token': cfg.token },
      body: JSON.stringify({ enabled }),
    })
  } catch { /* ignore */ }
}
export function OfflinePlayer({
  title,
  url,
  type,
  initialPosition = 0,
  initialDuration = 0,
  onSaveProgress,
  onClose,
}: OfflinePlayerProps) {
  const { state } = useUser()
  const notify = useNotify()
  const platform = window.panda?.app.platform ?? 'android'
  const mobile = isMobilePlatform(platform)
  const appleMobile = isAppleMobile(platform)
  const rotatePlayer = Boolean(mobile && window.panda?.window.rotatePlayerInPage)

  const [windowState, setWindowState] = useState<WindowState>({ maximized: false, fullscreen: false })
  useEffect(() => {
    let initial = true
    const unsubscribe = subscribeWindowState(next => {
      initial = false
      setWindowState(next)
    })
    void window.panda?.window.getState().then(next => {
      if (initial) setWindowState(next)
    }).catch(() => {})
    return () => { initial = false; unsubscribe() }
  }, [])

  const fullscreen = windowState.fullscreen
  const locked = Boolean(fullscreen && windowState.fullscreenLocked)
  const fullscreenView = useFullscreenLayout(fullscreen, fullscreen)
  const showClock = fullscreenView && state.settings.fullscreenClock !== 'off'

  const root = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const seekBar = useRef<HTMLDivElement>(null)
  const seekFill = useRef<HTMLElement>(null)
  const seekCursor = useRef<HTMLSpanElement>(null)
  const currentTimeLabel = useRef<HTMLTimeElement>(null)
  const hlsRef = useRef<Hls | null>(null)
  const idleTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const osdTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const seekDragging = useRef(false)
  const seekDragFrame = useRef(0)
  const seekDragPending = useRef<{ x: number; y: number } | null>(null)
  const lastSavedAt = useRef(0)
  const mounted = useRef(true)
  const onSaveRef = useRef(onSaveProgress)
  onSaveRef.current = onSaveProgress

  const [speed, setSpeed] = useState<Speed>(playbackPreferences.activeSpeed ?? playbackPreferences.speed ?? state.settings.speed)
  const [fitMode, setFitMode] = useState<VideoFitMode>(playbackPreferences.videoFitMode ?? 'contain')
  const [zoom, setZoom] = useState(MIN_VIDEO_ZOOM)
  const [paused, setPaused] = useState(false)
  const [waiting, setWaiting] = useState(true)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [idle, setIdle] = useState(false)
  const [osd, setOsd] = useState<{ name: IconName; text: string } | null>(null)
  const [time, setTime] = useState<{ position: number; duration: number; buffered: { start: number; end: number }[] }>({
    position: 0,
    duration: initialDuration,
    buffered: [],
  })
  const [timelineDrag, setTimelineDrag] = useState<number | null>(null)
  const [swipePreview, setSwipePreview] = useState<SwipePreview>()
  const [hover, setHover] = useState(0)

  const dragPosition = swipePreview?.position ?? timelineDrag
  const hideControls = locked || (idle && !error && !waiting)
  const suspendTimeline = hideControls || dragPosition !== null
  const latest = useRef({ locked, error, waiting, dragPosition, suspendTimeline })
  latest.current = { locked, error, waiting, dragPosition, suspendTimeline }

  const wake = () => {
    clearTimeout(idleTimer.current)
    if (!mounted.current || latest.current.locked) return
    setIdle(false)
    idleTimer.current = setTimeout(() => {
      const cur = latest.current
      if (video.current?.paused || video.current?.seeking || cur.dragPosition !== null || cur.error || document.querySelector('.menu, .line-sheet')) {
        wake()
      } else {
        setIdle(true)
      }
    }, PLAYER_IDLE_MS)
  }

  const hide = () => {
    clearTimeout(idleTimer.current)
    setIdle(true)
  }

  const showOsd = (name: IconName, text: string) => {
    setOsd({ name, text })
    clearTimeout(osdTimer.current)
    osdTimer.current = setTimeout(() => setOsd(null), OSD_MS)
  }

  const flushProgress = (v = video.current) => {
    if (!v) return
    const pos = Number.isFinite(v.currentTime) ? v.currentTime : 0
    const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : initialDuration
    onSaveRef.current(pos, dur)
  }

  const seekTo = (seconds: number) => {
    const v = video.current
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return
    const target = clamp(seconds, 0, v.duration)
    v.currentTime = target
    setTime(prev => ({ ...prev, position: target }))
    flushProgress(v)
    wake()
  }

  const togglePlay = () => {
    const v = video.current
    if (!v || error || !ready) return
    if (v.ended) v.currentTime = 0
    if (v.paused) void v.play().catch(() => {})
    else v.pause()
    wake()
  }

  const changeSpeed = (value: Speed) => {
    playbackPreferences.speed = value
    playbackPreferences.activeSpeed = value
    setSpeed(value)
    if (video.current) {
      video.current.defaultPlaybackRate = value
      video.current.playbackRate = value
    }
    wake()
  }

  const changeFitMode = (mode: VideoFitMode) => {
    playbackPreferences.videoFitMode = mode
    setFitMode(mode)
    setZoom(MIN_VIDEO_ZOOM)
    showOsd('fullscreen', mode === 'contain' ? extra.pictureContain : mode === 'cover' ? extra.pictureCover : extra.pictureFill)
    wake()
  }

  const toggleFullscreen = () => {
    void window.panda?.window.fullscreen(!fullscreen).catch(err => notify(errorText(err)))
  }

  const setLocked = (value: boolean) => {
    void window.panda?.window.setFullscreenLocked?.(value).catch(err => notify(errorText(err)))
  }

  const leave = () => {
    flushProgress()
    if (fullscreen) {
      void window.panda?.window.setFullscreenLocked?.(false).catch(() => {})
      void window.panda?.window.fullscreen(false).catch(() => {})
    }
    onClose()
  }

  // 返回鍵：先解鎖 -> 再退全螢幕 -> 最後關閉播放器
  useBackHandler(true, leave)
  useBackHandler(fullscreen, () => {
    void window.panda?.window.fullscreen(false).catch(err => notify(errorText(err)))
  })

  useEffect(() => {
    mounted.current = true
    document.documentElement.dataset.offlinePlaying = ''
    void setOfflineSensor(true)
    wake()
    return () => {
      mounted.current = false
      delete document.documentElement.dataset.offlinePlaying
      void setOfflineSensor(false)
      clearTimeout(idleTimer.current)
      clearTimeout(osdTimer.current)
      if (seekDragFrame.current) cancelAnimationFrame(seekDragFrame.current)
      flushProgress()
      void window.panda?.window.setFullscreenLocked?.(false).catch(() => {})
      void window.panda?.window.fullscreen(false).catch(() => {})
    }
  }, [])

  // 載入離線影片（HLS 用動態 import hls.js，MP4 直接播）
  useEffect(() => {
    const v = video.current
    if (!v) return
    let cancelled = false
    let resumed = false
    setError(null)
    setWaiting(true)
    setReady(false)
    setPaused(false)
    v.defaultPlaybackRate = speed
    v.playbackRate = speed

    const refresh = () => {
      if (cancelled) return
      const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : initialDuration
      setTime({
        position: v.currentTime || 0,
        duration,
        buffered: bufferedRanges(v.buffered, duration),
      })
    }

    const onLoaded = () => {
      if (cancelled) return
      v.defaultPlaybackRate = speed
      v.playbackRate = speed
      setReady(true)
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : initialDuration
      if (!resumed && initialPosition > 5 && (dur <= 0 || initialPosition < dur - 5)) {
        resumed = true
        try { v.currentTime = initialPosition } catch { /* ignore */ }
      }
      refresh()
      void v.play().catch(() => { if (!cancelled) { setPaused(true); setWaiting(false) } })
    }
    const onPlay = () => { setPaused(false); wake() }
    const onPlaying = () => { setPaused(false); setWaiting(false); refresh() }
    const onPause = () => { setPaused(true); setWaiting(false); setIdle(false); refresh(); flushProgress(v) }
    const onWaiting = () => { if (!v.paused) setWaiting(true) }
    const onSeeked = () => { setWaiting(false); refresh(); flushProgress(v) }
    const onCanPlay = () => { setReady(true); setWaiting(false); refresh() }
    const onTime = () => {
      const now = Date.now()
      if (now - lastSavedAt.current >= 3000) {
        lastSavedAt.current = now
        flushProgress(v)
      }
      if (!latest.current.suspendTimeline) refresh()
    }
    const onEnded = () => {
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : initialDuration
      if (dur > 0) onSaveRef.current(dur, dur)
      setPaused(true)
      setIdle(false)
    }
    const onErr = () => {
      if (!cancelled && v.error) {
        setError('無法播放此離線檔案，可能已損毀')
        setWaiting(false)
      }
    }

    v.addEventListener('loadedmetadata', onLoaded)
    v.addEventListener('durationchange', refresh)
    v.addEventListener('play', onPlay)
    v.addEventListener('playing', onPlaying)
    v.addEventListener('pause', onPause)
    v.addEventListener('waiting', onWaiting)
    v.addEventListener('seeking', refresh)
    v.addEventListener('seeked', onSeeked)
    v.addEventListener('canplay', onCanPlay)
    v.addEventListener('timeupdate', onTime)
    v.addEventListener('ended', onEnded)
    v.addEventListener('error', onErr)

    const nativeHls = appleMobile && Boolean(v.canPlayType('application/vnd.apple.mpegurl'))
    if (type === 'hls' && !nativeHls) {
      void import('hls.js').then(({ default: HlsLib }) => {
        if (cancelled || !video.current) return
        if (HlsLib.isSupported()) {
          const instance = new HlsLib({ enableWorker: true })
          hlsRef.current = instance
          instance.on(HlsLib.Events.ERROR, (_e, data) => {
            if (data.fatal && !cancelled) {
              setError('離線清單讀取失敗，可能部分分片損毀')
              setWaiting(false)
            }
          })
          instance.loadSource(url)
          instance.attachMedia(v)
        } else {
          v.src = url
        }
      }).catch(() => {
        if (!cancelled) v.src = url
      })
    } else {
      v.src = url
    }

    return () => {
      cancelled = true
      v.removeEventListener('loadedmetadata', onLoaded)
      v.removeEventListener('durationchange', refresh)
      v.removeEventListener('play', onPlay)
      v.removeEventListener('playing', onPlaying)
      v.removeEventListener('pause', onPause)
      v.removeEventListener('waiting', onWaiting)
      v.removeEventListener('seeking', refresh)
      v.removeEventListener('seeked', onSeeked)
      v.removeEventListener('canplay', onCanPlay)
      v.removeEventListener('timeupdate', onTime)
      v.removeEventListener('ended', onEnded)
      v.removeEventListener('error', onErr)
      hlsRef.current?.destroy()
      hlsRef.current = null
      v.pause()
      v.removeAttribute('src')
      v.load()
    }
  }, [url, type])

  // 流暢更新進度條（同原版 Player.tsx 一致）
  useEffect(() => {
    const v = video.current
    if (!v || suspendTimeline) return
    let raf = 0
    let lastSecond = -1
    const sync = () => {
      if (latest.current.dragPosition !== null || !Number.isFinite(v.duration) || v.duration <= 0) return
      const pos = v.currentTime || 0
      const ratio = clamp(pos / v.duration, 0, 1)
      if (seekFill.current) seekFill.current.style.transform = `scaleX(${ratio})`
      if (seekCursor.current) seekCursor.current.style.transform = `translateX(${ratio * 100}%)`
      const sec = Math.floor(pos)
      if (sec !== lastSecond && currentTimeLabel.current) {
        lastSecond = sec
        currentTimeLabel.current.textContent = clock(pos)
      }
    }
    const tick = () => {
      raf = 0
      if (!v.paused && !v.ended) {
        sync()
        raf = requestAnimationFrame(tick)
      }
    }
    const onPlay = () => { if (!raf) raf = requestAnimationFrame(tick) }
    const onPause = () => { if (raf) { cancelAnimationFrame(raf); raf = 0 } sync() }
    v.addEventListener('playing', onPlay)
    v.addEventListener('pause', onPause)
    v.addEventListener('seeked', sync)
    sync()
    if (!v.paused && !v.ended) raf = requestAnimationFrame(tick)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      v.removeEventListener('playing', onPlay)
      v.removeEventListener('pause', onPause)
      v.removeEventListener('seeked', sync)
    }
  }, [suspendTimeline])

  useEffect(() => { setZoom(MIN_VIDEO_ZOOM) }, [fullscreenView])
  useEffect(() => { wake() }, [fullscreen, fullscreenView, locked])

  const currentEffectiveZoom = () => {
    if (zoom > MIN_VIDEO_ZOOM) return zoom
    if (fitMode !== 'cover') return MIN_VIDEO_ZOOM
    const el = video.current
    if (!el) return MIN_VIDEO_ZOOM
    const bounds = el.getBoundingClientRect()
    const rotated = isPlayerRotated(el)
    return coverZoomFor(rotated ? bounds.height : bounds.width, rotated ? bounds.width : bounds.height, el.videoWidth, el.videoHeight)
  }

  const applyPinch = (target: PinchTarget, commit: boolean) => {
    if (target.snapped === 'contain') {
      setZoom(MIN_VIDEO_ZOOM); setFitMode('contain')
      if (commit) { playbackPreferences.videoFitMode = 'contain'; showOsd('fullscreen-exit', extra.pictureRestored) }
      return
    }
    if (target.snapped === 'cover') {
      setZoom(MIN_VIDEO_ZOOM); setFitMode('cover')
      if (commit) { playbackPreferences.videoFitMode = 'cover'; showOsd('fullscreen', extra.pictureFilled) }
      return
    }
    setFitMode('contain'); setZoom(target.scale)
    if (commit) showOsd('fullscreen', fmt(extra.pictureZoomLabel, { percent: Math.round(target.scale * 100) }))
  }

  const gesturesEnabled = ready && !locked && !error
  const gestures = usePlayerGestures({
    video,
    idle: hideControls,
    enabled: gesturesEnabled,
    zoomEnabled: gesturesEnabled,
    currentZoom: currentEffectiveZoom,
    onToggle: togglePlay,
    onPreview: setSwipePreview,
    onSeek: seekTo,
    onReveal: wake,
    onHide: hide,
    onPinchChange: target => applyPinch(target, false),
    onPinchEnd: target => applyPinch(target, true),
  })

  const position = dragPosition ?? time.position
  const progress = time.duration > 0 ? clamp(position / time.duration, 0, 1) : 0
  const pointerRatio = (event: MouseEvent<HTMLElement>) => clamp(playerPointerRatio(event.currentTarget, event.clientX, event.clientY))
  const endDrag = () => {
    seekDragging.current = false
    if (seekDragFrame.current) cancelAnimationFrame(seekDragFrame.current)
    seekDragFrame.current = 0
    seekDragPending.current = null
    setTimelineDrag(null)
  }

  const frameStyle = videoFrameStyle(fitMode, zoom, Boolean(fullscreenView))
  const pinchText = gestures.zooming
    ? gestures.zooming.snapped === 'contain' ? extra.pictureRestored
      : gestures.zooming.snapped === 'cover' ? extra.pictureFilled
        : fmt(extra.pictureZoomLabel, { percent: Math.round(gestures.zooming.scale * 100) })
    : undefined

  const pictureLabel = zoom > MIN_VIDEO_ZOOM
    ? `${Math.round(zoom * 100)}%`
    : fitMode === 'contain' ? extra.pictureSize : fitMode === 'cover' ? extra.pictureCover : extra.pictureFill

  const speedPicker = mobile
    ? <MobilePlayerPicker compact label={t.player.speed} value={speed} items={SPEED_ITEMS} onChange={changeSpeed} onOpenChange={wake}>{speedButtonLabel(speed)}</MobilePlayerPicker>
    : <SelectMenu className="btn btn--ghost" label={t.player.speed} side="top" value={speed} items={SPEED_ITEMS} onChange={changeSpeed}>{speedButtonLabel(speed)}</SelectMenu>

  const picturePicker = mobile
    ? <MobilePlayerPicker compact label={extra.pictureSize} value={zoom > MIN_VIDEO_ZOOM ? 'contain' : fitMode} items={PICTURE_ITEMS} onChange={changeFitMode} onOpenChange={wake}>{pictureLabel}</MobilePlayerPicker>
    : null

  const host = (document.querySelector('.app') as HTMLElement | null) ?? document.body
  return createPortal(
    <div
      className="mobile-watch"
      style={{ position: 'fixed', inset: 0, zIndex: 50, background: '#000' }}
      data-fullscreen={dataAttr(fullscreen)}
      data-fullscreen-view={dataAttr(fullscreenView)}
      data-rotate-player={dataAttr(rotatePlayer)}
      data-animate-rotation={dataAttr(Boolean(window.panda?.window.animatePlayerRotation))}
    >
      <div
        className="mobile-watch__stage"
        style={fullscreenView ? undefined : { height: '100%', maxHeight: 'none', aspectRatio: 'auto', flex: '1 1 auto' }}
      >
        <div className="mobile-watch__player" style={{ height: '100%' }}>
          <div
            className="player"
            ref={root}
            data-embedded=""
            data-paused={dataAttr(paused)}
            data-waiting={dataAttr(waiting && !error)}
            data-error={dataAttr(error)}
            data-idle={dataAttr(hideControls)}
            data-locked={dataAttr(locked)}
            data-gesturing={dataAttr(mobile && (gestures.boosting || gestures.zooming || dragPosition !== null))}
          >
            <video
              className="player__video"
              ref={video}
              style={frameStyle}
              playsInline
              preload="auto"
              crossOrigin="anonymous"
              {...(gesturesEnabled ? gestures.handlers : {})}
              onContextMenu={event => event.preventDefault()}
            />
            <div className="player__shade" />

            <header className="player__top" data-clock={dataAttr(showClock)} inert={hideControls} onPointerDown={wake}>
              <IconButton name="arrow-left" className="icon-btn--lg" label={fullscreen ? t.player.exitFullscreen : t.action.back} onClick={leave} />
              <div className="player__heading">
                <span className="player__title" role="heading" aria-level={1} title={title}>{title}</span>
              </div>
            </header>

            {showClock && (!hideControls || state.settings.fullscreenClock === 'always') && <FullscreenClock />}

            {!swipePreview && !gestures.zooming && (
              <div className="player__center" inert={locked}>
                <button className="player__bigplay" aria-label={t.player.play} tabIndex={-1} onClick={togglePlay} disabled={!ready}>
                  <Icon name="play" />
                </button>
                {waiting && !error && <span className="spinner" role="status" aria-label={extra.loading} />}
                {error && (
                  <div className="player__error empty" role="alert">
                    <p className="empty__text"><Icon name="alert" />{error}</p>
                  </div>
                )}
              </div>
            )}

            {gestures.boosting || swipePreview || gestures.zooming ? (
              <div className="player__gesture" data-speed={dataAttr(gestures.boosting)} role="status">
                {gestures.zooming ? (
                  <><Icon name={gestures.zooming.snapped === 'contain' ? 'fullscreen-exit' : 'fullscreen'} /><span>{pinchText}</span></>
                ) : swipePreview ? (
                  <><Icon name={swipePreview.delta < 0 ? 'rewind' : 'forward'} /><time>{clock(position)}</time><span>{swipePreview.delta > 0 ? '+' : ''}{fmt(t.player.seconds, { n: swipePreview.delta })}</span></>
                ) : (
                  <><Icon name="forward" /><span>{fmt(extra.holdSpeed, { speed: gestures.holdRate })}</span></>
                )}
              </div>
            ) : (
              <div className="osd" role="status" data-open={dataAttr(osd)}>{osd && <><Icon name={osd.name} /><span>{osd.text}</span></>}</div>
            )}

            <div className="player__bottom" inert={hideControls || Boolean(error)} onPointerDown={wake}>
              <div
                className="seek"
                ref={seekBar}
                role="slider"
                tabIndex={ready ? 0 : -1}
                aria-label={t.player.seek}
                aria-disabled={!ready}
                aria-valuemin={0}
                aria-valuemax={time.duration}
                aria-valuenow={Math.floor(position)}
                aria-valuetext={clock(position)}
                data-dragging={dataAttr(timelineDrag !== null)}
                style={{ '--h': hover * 100 + '%' } as CSSProperties}
                onPointerDown={event => {
                  if (!ready || !event.isPrimary || event.button !== 0) return
                  event.currentTarget.setPointerCapture(event.pointerId)
                  seekDragging.current = true
                  const p = pointerRatio(event)
                  setHover(p)
                  setTimelineDrag(p * time.duration)
                }}
                onPointerMove={event => {
                  if (!event.isPrimary || !seekDragging.current) return
                  seekDragPending.current = { x: event.clientX, y: event.clientY }
                  if (seekDragFrame.current) return
                  seekDragFrame.current = requestAnimationFrame(() => {
                    seekDragFrame.current = 0
                    const pending = seekDragPending.current
                    seekDragPending.current = null
                    if (!pending || !seekBar.current) return
                    const p = clamp(playerPointerRatio(seekBar.current, pending.x, pending.y))
                    setHover(p)
                    if (seekDragging.current) setTimelineDrag(p * time.duration)
                  })
                }}
                onPointerUp={event => {
                  if (!event.isPrimary || !event.currentTarget.hasPointerCapture(event.pointerId)) return
                  endDrag()
                  if (ready) seekTo(pointerRatio(event) * time.duration)
                }}
                onPointerCancel={endDrag}
                onLostPointerCapture={endDrag}
                onKeyDown={event => {
                  if (!ready) return
                  const step = event.key === 'ArrowRight' ? SEEK_STEP_SECONDS : event.key === 'ArrowLeft' ? -SEEK_STEP_SECONDS : 0
                  if (!step) return
                  event.preventDefault()
                  seekTo((video.current?.currentTime ?? time.position) + step)
                }}
              >
                <div className="seek__track">
                  {time.buffered.map((range, i) => (
                    <i className="seek__buffer" key={i} style={{ left: (range.start / Math.max(1, time.duration)) * 100 + '%', width: ((range.end - range.start) / Math.max(1, time.duration)) * 100 + '%' }} />
                  ))}
                  <i className="seek__played" ref={seekFill} style={{ transform: `scaleX(${progress})` }} />
                </div>
                <span className="seek__cursor" ref={seekCursor} style={{ transform: `translateX(${progress * 100}%)` }}>
                  <i className="seek__thumb" />
                </span>
                <span className="seek__tip">{clock(hover * time.duration)}</span>
              </div>

              <div className="player__bar">
                <div className="player__group">
                  <IconButton name={paused ? 'play' : 'pause'} className="player__play" label={paused ? t.player.play : t.player.pause} onClick={togglePlay} disabled={Boolean(error)} side="top" />
                  <div className="player__time">
                    <time ref={currentTimeLabel}>{clock(position)}</time>
                    {time.duration > 0 && <span><span className="player__time-divider"> / </span><time>{clock(time.duration)}</time></span>}
                  </div>
                </div>
                <div className="player__group">
                  {speedPicker}
                  {picturePicker}
                  <IconButton className="player__fullscreen" name={fullscreen ? 'fullscreen-exit' : 'fullscreen'} label={fullscreen ? t.player.exitFullscreen : t.player.fullscreen} onClick={toggleFullscreen} side="top" />
                </div>
              </div>
            </div>

            {gesturesEnabled && fullscreen && !hideControls && dragPosition === null && (
              <button type="button" className="player__lock" aria-label={extra.lockScreen} onPointerDown={wake} onClick={() => setLocked(true)}>
                <Icon name="unlock" size="lg" />
              </button>
            )}
            {locked && <LockedScreen onUnlock={() => setLocked(false)} />}
          </div>
        </div>
      </div>
    </div>,
    host,
  )
}
