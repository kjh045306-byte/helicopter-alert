import { saveEvent, getDeviceId } from './firebaseService.js'
import { sendTelegramWithRetry, buildTelegramMessage } from './telegramService.js'
import { findNearestZone } from '../utils/geoUtils.js'
import { reverseGeocode } from '../utils/geocode.js'
import { getQueue, upsertItem, removeItem, isItemFinished } from '../utils/offlineQueue.js'
import { withTimeout } from '../utils/async.js'
import { useStore } from '../store.js'
import { AIRCRAFT_ID } from '../config/firebase.js'

export const LANDING_ZONES = [
  { id: 'lz1', name: '서울 헬기장 A', lat: 37.5665, lon: 126.978  },
  { id: 'lz2', name: '인천 헬기장',   lat: 37.4563, lon: 126.7052 },
  { id: 'lz3', name: '수원 헬기장',   lat: 37.2636, lon: 127.0286 },
]

const FIRESTORE_TIMEOUT_MS = 10_000
const RETRY_INTERVAL_MS    = 60_000              // 미전송 항목이 남아 있으면 이 간격으로 재시도
const QUEUE_MAX_AGE_MS     = 24 * 60 * 60 * 1000 // 24시간이 지난 항목은 포기

async function showBrowserNotification(event) {
  if (typeof window === 'undefined' || !('Notification' in window)) return
  if (Notification.permission !== 'granted') return

  const isTakeoff = event.type === 'takeoff'
  const title     = isTakeoff
    ? `🚁 [${AIRCRAFT_ID}] 이륙`
    : `🛬 [${AIRCRAFT_ID}] 착륙`

  const d     = new Date(event.timestamp ?? Date.now())
  const time  = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const speed = Number(event.speedKmh ?? 0).toFixed(1)
  const body  = [time, event.placeName, `${speed} km/h`].filter(Boolean).join(' | ')

  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.ready
      await reg.showNotification(title, {
        body,
        icon:    '/helicopter.svg',
        badge:   '/helicopter.svg',
        tag:     'heli-alert',
        vibrate: [200, 100, 200],
      })
    } else {
      new Notification(title, { body, icon: '/helicopter.svg' })
    }
  } catch (e) {
    console.warn('[Notify] 브라우저 알림 실패:', e.message)
  }
}

// 큐 항목에서 전송용 데이터를 만든다. 비행시간은 이륙 시각(takeoffAt) 기준으로 계산한다.
function enrich(item) {
  const zone = findNearestZone(item.lat, item.lon, LANDING_ZONES)
  let flightMinutes = null
  if (item.type === 'landing' && item.takeoffAt != null && item.timestamp != null) {
    flightMinutes = Math.max(0, Math.round((item.timestamp - item.takeoffAt) / 60_000))
  }
  return {
    ...item,
    landingZone:   zone?.name ?? null,
    landingZoneId: zone?.id   ?? null,
    flightMinutes,
  }
}

// Firestore에 저장할 필드만 골라낸다 (큐 상태값 tg/fs 등은 저장하지 않음)
function toEventDoc(enriched) {
  const {
    id, type, timestamp, lat, lon, accuracy, speedKmh, takeoffAt,
    landingZone, landingZoneId, placeName, flightMinutes,
  } = enriched
  return {
    id, type, timestamp, lat, lon, accuracy, speedKmh, takeoffAt,
    landingZone, landingZoneId, placeName, flightMinutes,
  }
}

async function sendTelegramChannel(enriched) {
  if (!useStore.getState().notifyTelegram) return 'skipped'
  return sendTelegramWithRetry(buildTelegramMessage(enriched, Date.now()))
}

async function saveFirestoreChannel(enriched) {
  try {
    await withTimeout(saveEvent(toEventDoc(enriched)), FIRESTORE_TIMEOUT_MS, 'Firestore 저장')
    return 'done'
  } catch (e) {
    if (e?.code === 'permission-denied') {
      console.warn('[Notify] Firestore 저장 권한 없음 — 재시도하지 않음')
      return 'failed'
    }
    console.warn('[Notify] Firestore 저장 실패, 큐에 유지:', e.message)
    return 'pending'
  }
}

// 큐 항목 하나를 처리한다. 지오코딩 → (텔레그램 ∥ Firestore) 순서이며
// 두 채널은 서로를 기다리지 않는다. 항목의 채널 상태(tg, fs)를 갱신한다.
async function processItem(item) {
  const online = navigator.onLine !== false
  item.tries = (item.tries ?? 0) + 1

  // 지명 변환은 3초까지만 기다리고(geocode.js) 실패하면 좌표 문자열을 사용한다.
  // 한 번 정한 값은 재시도에서도 그대로 쓴다.
  if (online && !item.placeName) {
    item.placeName = await reverseGeocode(item.lat, item.lon)
    upsertItem(item)
  }

  // 이 기기의 로컬 알림은 항목당 한 번만
  if (!item.notified) {
    item.notified = true
    upsertItem(item)
    if (useStore.getState().notifyFCM) {
      showBrowserNotification(enrich(item)).catch(console.warn)
    }
  }

  if (!online) return   // 오프라인: 큐에 두고 복구 시 재전송

  const enriched = enrich(item)
  const jobs = []
  if (item.tg === 'pending') {
    jobs.push(sendTelegramChannel(enriched).then((r) => { item.tg = r }))
  }
  if (item.fs === 'pending') {
    jobs.push(saveFirestoreChannel(enriched).then((r) => { item.fs = r }))
  }
  await Promise.all(jobs)
}

let flushing      = false
let flushAgain    = false
let flushPromise  = null
let retryTimer    = null

// 큐의 항목을 모두 처리한다. 동시에 한 번만 실행되며, 실행 중에 다시 호출되면
// 현재 처리가 끝난 뒤 한 번 더 확인한다.
// 반환값: 이번 처리로 (이전 실패를 딛고) 전송이 완료된 항목 수
export function flushEventQueue() {
  if (flushing) {
    flushAgain = true
    return flushPromise
  }
  flushing = true
  flushPromise = (async () => {
    let resent = 0
    try {
      do {
        flushAgain = false
        resent += await runPass()
      } while (flushAgain)
    } finally {
      flushing = false
      scheduleRetry()
    }
    return resent
  })()
  return flushPromise
}

async function runPass() {
  if (!getDeviceId()) return 0   // 로그인 전에는 처리하지 않음 (로그인 후 App에서 다시 호출)
  let resent = 0
  for (const stored of getQueue()) {
    const item = { tg: 'pending', fs: 'pending', ...stored }
    item.id ??= crypto.randomUUID()

    if (Date.now() - (item.queuedAt ?? item.timestamp ?? 0) > QUEUE_MAX_AGE_MS) {
      console.warn('[OfflineQueue] 24시간 지난 항목 삭제:', item.type, item.id)
      removeItem(stored.id ?? item.id)
      continue
    }

    try {
      await processItem(item)
    } catch (e) {
      console.warn('[Notify] 항목 처리 오류:', e.message)
    }

    if (isItemFinished(item)) {
      removeItem(item.id)
      if (item.tries > 1) resent++
    } else {
      upsertItem(item)
    }
  }
  return resent
}

function scheduleRetry() {
  clearTimeout(retryTimer)
  retryTimer = null
  if (getQueue().some((q) => !isItemFinished({ tg: 'pending', fs: 'pending', ...q }))) {
    retryTimer = setTimeout(() => {
      flushEventQueue().catch(console.error)
    }, RETRY_INTERVAL_MS)
  }
}

// 이벤트 발생: 먼저 큐에 기록한 뒤(앱이 종료돼도 남도록) 전송을 시도한다.
export async function handleFlightEvent(eventData) {
  upsertItem({
    ...eventData,
    tg: 'pending',
    fs: 'pending',
    queuedAt: Date.now(),
  })
  await flushEventQueue()
}

let recoveryInstalled = false

// 네트워크 복구, 화면 복귀, 페이지 복원 시 큐를 다시 전송한다.
export function setupOfflineRecovery() {
  if (recoveryInstalled) return
  recoveryInstalled = true

  const trigger = async () => {
    const count = await flushEventQueue()
    if (count > 0) {
      useStore.getState().addLog(`오프라인 중 저장된 ${count}건 재전송 완료`)
    }
  }

  window.addEventListener('online', () => {
    console.log('[OfflineRecovery] 네트워크 복구 — 큐 재전송')
    trigger().catch(console.error)
  })
  window.addEventListener('pageshow', () => trigger().catch(console.error))
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') trigger().catch(console.error)
  })
}
