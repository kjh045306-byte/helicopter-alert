import { TELEGRAM_CONFIG } from '../config/firebase.js'

const BASE_URL = `https://api.telegram.org/bot${TELEGRAM_CONFIG.botToken}`

const REQUEST_TIMEOUT_MS = 6_000
const RETRY_DELAYS_MS    = [1_000, 2_000, 4_000]   // 최초 시도 실패 시 최대 3회 재시도
const LATE_SEND_MS       = 60_000                   // 발생 후 이 시간이 지나 보내면 '지연 전송' 표시

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 한 번 전송한다. { ok, permanent } — permanent=true면 재시도해도 소용없는 오류(4xx, 429 제외)
async function postOnce(text) {
  const ctrl  = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetch(`${BASE_URL}/sendMessage`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        chat_id:    TELEGRAM_CONFIG.chatId,
        text,
        parse_mode: 'HTML',
      }),
      signal: ctrl.signal,
    })
    if (res.ok) return { ok: true, permanent: false }
    const err = await res.json().catch(() => ({}))
    console.warn('[Telegram] API 오류:', res.status, err.description)
    return { ok: false, permanent: res.status >= 400 && res.status < 500 && res.status !== 429 }
  } catch (e) {
    console.warn('[Telegram] 전송 실패:', e.name === 'AbortError' ? '타임아웃' : e.message)
    return { ok: false, permanent: false }
  } finally {
    clearTimeout(timer)
  }
}

// 결과: 'done' 전송 성공 | 'skipped' 설정값 없음 | 'failed' 재시도해도 불가능 | 'pending' 나중에 다시 시도
// 최초 시도 후 실패하면 최대 3회 재시도한다. 모두 실패하면 'pending'을 반환해 호출 측이 큐에 남긴다.
export async function sendTelegramWithRetry(text) {
  if (!TELEGRAM_CONFIG.botToken || !TELEGRAM_CONFIG.chatId) {
    console.warn('[Telegram] 설정값 미입력')
    return 'skipped'
  }
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1])
    const r = await postOnce(text)
    if (r.ok) return 'done'
    if (r.permanent) return 'failed'
  }
  return 'pending'
}

// event 필드:
//   type, timestamp, lat, lon,
//   placeName (geocode 결과), flightMinutes (착륙 시에만)
// sentAt: 실제 전송 시각. 발생 후 오래 지나 보내는 알림에는 '지연 전송'을 표시한다.
export function buildTelegramMessage(event, sentAt = Date.now()) {
  const isTakeoff = event.type === 'takeoff'
  const emoji     = isTakeoff ? '🛫' : '🛬'
  const label     = isTakeoff ? '이륙' : '착륙'

  const d    = new Date(event.timestamp ?? Date.now())
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`

  const location = event.placeName
    ?? `위도 ${Number(event.lat).toFixed(4)} 경도 ${Number(event.lon).toFixed(4)}`

  let msg =
    `${emoji} [헬기] ${label}\n` +
    `- 시각: ${time}\n` +
    `- 위치: ${location}`

  if (!isTakeoff && event.flightMinutes != null) {
    msg += `\n- 비행시간: ${event.flightMinutes}분`
  }

  if (event.timestamp != null && sentAt - event.timestamp > LATE_SEND_MS) {
    msg += `\n- ※ 지연 전송 (위 시각은 실제 발생 시각)`
  }

  return msg
}

export function buildLocationMessage(event) {
  const d    = new Date(event.timestamp ?? Date.now())
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const location = event.placeName ?? `위도 ${Number(event.lat).toFixed(4)} 경도 ${Number(event.lon).toFixed(4)}`
  return `📍 [헬기] 위치확인\n- 시각: ${time}\n- 위치: ${location}`
}
