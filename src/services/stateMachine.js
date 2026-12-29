// ============================================================
//  이착륙 상태 머신
//
//  상태:   IDLE → TAKING_OFF → AIRBORNE → LANDING → IDLE
//
//  확정 세팅값:
//    이륙 감지  : 25 km/h 이상 5 s 유지
//    착륙 감지  : 15 km/h 미만 20 s 유지
//    이벤트 간격: 90 s
//    확정 직전 재확인: 최근 5 s 이내 위치 + 현재 속도
// ============================================================

export const FlightState = Object.freeze({
  IDLE:       'IDLE',
  TAKING_OFF: 'TAKING_OFF',
  AIRBORNE:   'AIRBORNE',
  LANDING:    'LANDING',
})

const TAKEOFF_SPEED_KMH  = 25
const TAKEOFF_HOLD_MS    = 5_000
const LANDING_SPEED_KMH  = 15
const LANDING_HOLD_MS    = 20_000
const MIN_EVENT_INTERVAL = 90_000
const FRESH_POSITION_MS  = 5_000   // 확정 직전 위치가 이 시간 이내여야 함

export class FlightStateMachine {
  #state         = FlightState.IDLE
  #holdTimer     = null
  #holdStart     = null
  #holdTimestamp = null   // 조건(속도)이 처음 충족된 시각 — 이벤트 발생 시각으로 사용
  #holdPausedAt  = null   // GPS 끊김 시 일시정지 시각
  #holdElapsed   = 0      // 일시정지 전까지 경과한 시간(ms)
  #lastEventAt   = 0
  #listeners     = new Set()
  #gpsLost       = false  // GPS 끊김 여부
  #lastKnownPos  = null   // 유효한 위치를 받을 때마다 갱신 (수신 시각 receivedAt 포함)
  #takeoffAt     = null   // 이륙 시각(ms) — 비행시간 계산과 복원에 사용
  #takeoffPos    = null   // 이륙 위치 {lat, lon}

  get state() { return this.#state }

  // 저장/복원용 현재 비행 정보
  get snapshot() {
    const p = this.#lastKnownPos
    return {
      flightState: this.#state,
      takeoffAt:   this.#takeoffAt,
      takeoffPos:  this.#takeoffPos,
      lastPos:     p ? { lat: p.lat, lon: p.lon, speedKmh: p.speedKmh, timestamp: p.timestamp } : null,
      lastEventAt: this.#lastEventAt,
    }
  }

  // 앱 재시작 후 비행 중 상태를 복원한다. 이륙 이벤트는 발생시키지 않는다.
  // IDLE일 때만 동작하며 복원했으면 true를 반환한다.
  restore(rec) {
    if (!rec || this.#state !== FlightState.IDLE) return false
    if (rec.flightState !== FlightState.AIRBORNE && rec.flightState !== FlightState.LANDING) return false

    this.#clearHold()
    this.#holdElapsed  = 0
    this.#holdPausedAt = null
    this.#gpsLost      = false
    this.#takeoffAt    = rec.takeoffAt ?? rec.updatedAtMs ?? Date.now()
    this.#takeoffPos   = rec.takeoffPos ?? null
    this.#lastEventAt  = Math.max(this.#lastEventAt, rec.lastEventAt ?? 0)
    // 복원한 위치는 receivedAt=0 이라 확정 직전 재확인에서 '오래된 위치'로 취급된다
    this.#lastKnownPos = rec.lastPos ? { ...rec.lastPos, receivedAt: 0 } : null
    // LANDING 진행 중이었더라도 착륙 홀드는 새로 시작한다
    this.#transition(FlightState.AIRBORNE)
    return true
  }

  update(position) {
    if (!position) return

    const { speedKmh, lat, lon, accuracy, timestamp } = position
    this.#lastKnownPos = { lat, lon, accuracy, speedKmh, timestamp, receivedAt: Date.now() }

    // GPS 복구 감지 — AIRBORNE 중 끊겼다가 돌아온 경우
    if (this.#gpsLost) {
      this.#gpsLost = false
      if (this.#state === FlightState.AIRBORNE || this.#state === FlightState.LANDING) {
        this.#resumeLandingTimer()
      }
    }

    // 속도를 알 수 없으면 판정을 보류한다 (0으로 보지 않음)
    if (speedKmh === null || speedKmh === undefined || Number.isNaN(speedKmh)) return

    switch (this.#state) {
      case FlightState.IDLE:
        if (speedKmh >= TAKEOFF_SPEED_KMH) {
          this.#startHold(timestamp)
        } else {
          this.#clearHold()
        }
        break

      case FlightState.TAKING_OFF:
        if (speedKmh < TAKEOFF_SPEED_KMH) {
          this.#clearHold()
          this.#transition(FlightState.IDLE)
        }
        break

      case FlightState.AIRBORNE:
        if (speedKmh < LANDING_SPEED_KMH) {
          this.#startHold(timestamp)
        } else {
          this.#clearHold()
        }
        break

      case FlightState.LANDING:
        if (speedKmh >= LANDING_SPEED_KMH) {
          this.#clearHold()
          this.#transition(FlightState.AIRBORNE)
        }
        break
    }
  }

  subscribe(cb) {
    this.#listeners.add(cb)
    return () => this.#listeners.delete(cb)
  }

  // GPS 끊김 알림 — useGPS.js에서 호출
  notifyGpsLost() {
    if (this.#gpsLost) return
    this.#gpsLost = true

    // 비행 중일 때만 타이머 일시정지
    if (
      this.#state === FlightState.AIRBORNE ||
      this.#state === FlightState.LANDING
    ) {
      this.#pauseLandingTimer()
      console.log('[StateMachine] GPS 끊김 — 착륙 타이머 일시정지')
    } else {
      // 지상(IDLE/TAKING_OFF)에서 끊기면 기존대로 리셋
      this.reset()
    }
  }

  reset() {
    this.#clearHold()
    this.#holdElapsed  = 0
    this.#holdPausedAt = null
    this.#gpsLost      = false
    this.#transition(FlightState.IDLE)
  }

  // ── 내부 ──────────────────────────────────────────────────

  #pauseLandingTimer() {
    if (this.#holdTimer === null) return
    clearTimeout(this.#holdTimer)
    this.#holdTimer    = null
    this.#holdPausedAt = Date.now()
    // 지금까지 경과한 시간 누적
    if (this.#holdStart !== null) {
      this.#holdElapsed += Date.now() - this.#holdStart
    }
    this.#holdStart = null
  }

  #resumeLandingTimer() {
    // 일시정지 상태가 아니면 무시
    if (this.#holdPausedAt === null) return

    const remaining = Math.max(LANDING_HOLD_MS - this.#holdElapsed, 0)
    this.#holdPausedAt = null
    this.#holdStart    = Date.now()

    console.log(`[StateMachine] GPS 복구 — 착륙 타이머 재개 (잔여 ${remaining}ms)`)

    // 이미 충분히 기다렸으면 즉시(다음 틱) 확정 절차로 진행
    this.#holdTimer = setTimeout(() => {
      this.#holdTimer = null
      this.#confirmHold(false)
    }, remaining)
  }

  #startHold(timestamp) {
    if (this.#holdTimer !== null) return
    const isTakeoff = this.#state === FlightState.IDLE
    const duration  = isTakeoff ? TAKEOFF_HOLD_MS : LANDING_HOLD_MS

    if (isTakeoff) {
      this.#transition(FlightState.TAKING_OFF)
    } else if (this.#state === FlightState.AIRBORNE) {
      this.#holdElapsed = 0   // 새 착륙 감지 시작 시 초기화
      this.#transition(FlightState.LANDING)
    }

    this.#holdTimestamp = timestamp ?? Date.now()
    this.#holdStart     = Date.now()
    this.#holdTimer = setTimeout(() => {
      this.#holdTimer = null
      this.#confirmHold(isTakeoff)
    }, duration)
  }

  // 홀드 시간이 끝난 뒤 확정 직전 재확인 → 이벤트 발생
  #confirmHold(isTakeoff) {
    const fallback = isTakeoff ? FlightState.IDLE : FlightState.AIRBORNE

    // 최근 5초 이내 위치와 현재 속도를 다시 확인 (백그라운드에서 타이머만 늦게 실행된 경우 등)
    if (!this.#verifyFresh(isTakeoff)) {
      console.warn('[StateMachine] 확정 직전 재확인 실패 — 판정 취소')
      this.#holdElapsed = 0
      this.#holdStart   = null
      this.#transition(fallback)
      return
    }

    const now = Date.now()
    if (now - this.#lastEventAt < MIN_EVENT_INTERVAL) {
      console.warn('[StateMachine] 이벤트 최소 간격 미달 — 무시')
      this.#holdElapsed = 0
      this.#holdStart   = null
      this.#transition(fallback)
      return
    }

    this.#lastEventAt = now
    this.#holdElapsed = 0
    this.#holdStart   = null
    if (isTakeoff) this.#doTakeoff()
    else           this.#doLanding()
  }

  #verifyFresh(isTakeoff) {
    const p = this.#lastKnownPos
    if (!p || Date.now() - p.receivedAt > FRESH_POSITION_MS) return false
    if (p.speedKmh === null || p.speedKmh === undefined || Number.isNaN(p.speedKmh)) return false
    return isTakeoff ? p.speedKmh >= TAKEOFF_SPEED_KMH : p.speedKmh < LANDING_SPEED_KMH
  }

  #clearHold() {
    if (this.#holdTimer !== null) {
      clearTimeout(this.#holdTimer)
      this.#holdTimer    = null
      this.#holdStart    = null
      this.#holdElapsed  = 0
      this.#holdPausedAt = null
    }
  }

  #doTakeoff() {
    const p  = this.#lastKnownPos
    const ts = this.#holdTimestamp ?? p.timestamp ?? Date.now()
    this.#takeoffAt  = ts
    this.#takeoffPos = { lat: p.lat, lon: p.lon }
    this.#transition(FlightState.AIRBORNE)
    this.#emit({
      type: 'takeoff', lat: p.lat, lon: p.lon, accuracy: p.accuracy,
      speedKmh: p.speedKmh, timestamp: ts, takeoffAt: ts,
    })
  }

  // 착륙 위치는 항상 마지막으로 받은 유효 위치다 (이륙 지점이 아님)
  #doLanding() {
    const p  = this.#lastKnownPos
    const ts = this.#holdTimestamp ?? p.timestamp ?? Date.now()
    const takeoffAt = this.#takeoffAt
    this.#transition(FlightState.IDLE)
    this.#takeoffAt  = null
    this.#takeoffPos = null
    this.#emit({
      type: 'landing', lat: p.lat, lon: p.lon, accuracy: p.accuracy,
      speedKmh: p.speedKmh, timestamp: ts, takeoffAt,
    })
  }

  #transition(next) {
    if (this.#state === next) return
    this.#state = next
    this.#emit({ type: 'stateChange', state: next })
  }

  #emit(event) {
    this.#listeners.forEach((cb) => cb(event))
  }

  // 현재 홀드 진행률 (0~1), UI 프로그레스바용
  get holdProgress() {
    if (this.#holdPausedAt !== null) {
      // 일시정지 중 — 멈춘 시점의 진행률 유지
      return Math.min(this.#holdElapsed / LANDING_HOLD_MS, 1)
    }
    if (this.#holdTimer === null || this.#holdStart === null) return 0
    const duration = this.#state === FlightState.TAKING_OFF ? TAKEOFF_HOLD_MS : LANDING_HOLD_MS
    const elapsed  = this.#holdElapsed + (Date.now() - this.#holdStart)
    return Math.min(elapsed / duration, 1)
  }
}

export const flightMachine = new FlightStateMachine()
