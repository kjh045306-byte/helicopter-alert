import { useEffect, useRef } from 'react'
import { gpsService } from '../services/gpsService.js'
import { flightMachine } from '../services/stateMachine.js'
import { saveCurrentPosition, saveTrackingPoint, clearTrackingPath } from '../services/firebaseService.js'
import { useStore } from '../store.js'
import { createRecoveryRunner, isRecent } from '../utils/recovery.js'

const GPS_SIGNAL_TIMEOUT_MS = 10_000
const TRACKING_INTERVAL_MS  = 7_000

export function useGPS() {
  const setGpsPosition   = useStore((s) => s.setGpsPosition)
  const setGpsError      = useStore((s) => s.setGpsError)
  const setGpsActive     = useStore((s) => s.setGpsActive)
  const setGpsSignalLost = useStore((s) => s.setGpsSignalLost)
  const rafRef           = useRef(null)
  const wakeLockRef      = useRef(null)
  const lastGpsRef       = useRef(null)
  const isActiveRef      = useRef(false)
  const trackingTimerRef = useRef(null)

  useEffect(() => {
    const unsubGPS = gpsService.subscribe((pos) => {
      if (pos) {
        lastGpsRef.current = Date.now()
        setGpsPosition(pos)
        flightMachine.update(pos)
      } else {
        setGpsError('GPS 신호 소실')
      }
    })

    const signalCheckInterval = setInterval(() => {
      if (!isActiveRef.current || lastGpsRef.current === null) return
      const elapsed = Date.now() - lastGpsRef.current
      if (elapsed >= GPS_SIGNAL_TIMEOUT_MS) {
        setGpsSignalLost(true)
        setGpsError('GPS 신호 끊김')
        flightMachine.notifyGpsLost()
      }
    }, 1_000)

    const setHoldProgress = useStore.getState().setHoldProgress
    function animLoop() {
      setHoldProgress(flightMachine.holdProgress)
      rafRef.current = requestAnimationFrame(animLoop)
    }
    rafRef.current = requestAnimationFrame(animLoop)

    // 화면 복귀 복구 — visibilitychange / pageshow / focus 가 연달아 와도 한 번만 실행한다
    const recover = createRecoveryRunner(async () => {
      if (document.visibilityState !== 'visible' || !isActiveRef.current) return

      // 마지막 위치가 5초 이내면 감시가 살아 있으므로 재시작하지 않는다
      if (!isRecent(lastGpsRef.current)) {
        gpsService.stop()
        gpsService.start()
      }
      if (lastGpsRef.current !== null && Date.now() - lastGpsRef.current >= GPS_SIGNAL_TIMEOUT_MS) {
        setGpsSignalLost(true)
        setGpsError('GPS 신호 끊김')
        flightMachine.notifyGpsLost()
      }
      // Wake Lock 재요청 (백그라운드 복귀 시 자동 해제되므로)
      if (!wakeLockRef.current) {
        await requestWakeLock(wakeLockRef)
      }
    })
    const onVisibility = () => { if (document.visibilityState === 'visible') recover('visibilitychange') }
    const onPageShow   = () => recover('pageshow')
    const onFocus      = () => recover('focus')
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pageshow', onPageShow)
    window.addEventListener('focus', onFocus)

    return () => {
      unsubGPS()
      clearInterval(signalCheckInterval)
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pageshow', onPageShow)
      window.removeEventListener('focus', onFocus)
    }
  }, [setGpsPosition, setGpsError, setGpsActive, setGpsSignalLost])

  async function requestWakeLock(wakeLockRef) {
    if (!('wakeLock' in navigator)) return
    try {
      wakeLockRef.current = await navigator.wakeLock.request('screen')
      wakeLockRef.current.addEventListener('release', () => {
        wakeLockRef.current = null
      })
    } catch (e) {
      console.warn('[WakeLock] 획득 실패:', e.message)
    }
  }

  // keepPath: true면 이전 경로를 지우지 않는다 (자동 재개 / 비행 복원 시).
  // 사용자가 새로 시작할 때만 경로를 삭제한다.
  async function startGPS({ keepPath = false } = {}) {
    const ok = gpsService.start()
    setGpsActive(ok)
    isActiveRef.current = ok
    if (!ok) {
      setGpsError('Geolocation API를 사용할 수 없습니다')
      return
    }

    // 새로 시작할 때만 이전 경로 삭제
    if (!keepPath) await clearTrackingPath()

    // 7초마다 위치 저장
    trackingTimerRef.current = setInterval(() => {
      const pos = gpsService.lastPosition
      if (pos && isActiveRef.current) {
        saveCurrentPosition(pos)
        saveTrackingPoint(pos)
      }
    }, TRACKING_INTERVAL_MS)

    await requestWakeLock(wakeLockRef)
  }

  function stopGPS() {
    gpsService.stop()
    setGpsActive(false)
    isActiveRef.current = false
    lastGpsRef.current  = null

    // 추적 타이머 중지
    if (trackingTimerRef.current) {
      clearInterval(trackingTimerRef.current)
      trackingTimerRef.current = null
    }

    if (wakeLockRef.current) {
      wakeLockRef.current.release().catch(() => {})
      wakeLockRef.current = null
    }
  }

  return { startGPS, stopGPS }
}
