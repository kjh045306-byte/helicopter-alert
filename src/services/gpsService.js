// ============================================================
//  GPS 서비스 — Geolocation API 래퍼
//  확정 세팅값:
//    안정화 대기    : 3 s
//    GPS 만료 기준  : 10 s
//    GPS 정확도 한계: 100 m
//    정확도 미달 시 강제 진행: 15 s
// ============================================================

import { distanceKm } from '../utils/geoUtils.js'

const GPS_STABILIZE_MS  = 3_000
const GPS_MAX_AGE_MS    = 10_000
const GPS_MAX_ACCURACY  = 100      // metres
const GPS_FALLBACK_MS   = 15_000   // 정확도 기준 미달이어도 이 시간 넘으면 강제 진행

// speed가 null일 때 좌표 이동으로 속도를 계산하는 기준 (2초 ~ 15초 이전 좌표 사용)
const SPEED_CALC_MIN_DT_MS = 2_000
const SPEED_CALC_MAX_DT_MS = 15_000

export class GPSService {
  #watchId        = null
  #listeners      = new Set()
  #lastPosition   = null
  #stabilizeTimer = null
  #isStabilized   = false
  #startTime      = null
  #bestFallback   = null
  #history        = []     // 속도 계산용 최근 좌표 (정확도 기준을 통과한 것만)

  subscribe(cb) {
    this.#listeners.add(cb)
    return () => this.#listeners.delete(cb)
  }

  start() {
    if (!('geolocation' in navigator)) {
      console.error('[GPS] Geolocation API 미지원')
      return false
    }
    if (this.#watchId !== null) return true

    this.#startTime = Date.now()

    this.#watchId = navigator.geolocation.watchPosition(
      (pos) => this.#handlePosition(pos),
      (err) => this.#handleError(err),
      {
        enableHighAccuracy: true,
        timeout:            GPS_MAX_AGE_MS,
        maximumAge:         1_000,
      }
    )
    return true
  }

  stop() {
    if (this.#watchId !== null) {
      navigator.geolocation.clearWatch(this.#watchId)
      this.#watchId = null
    }
    clearTimeout(this.#stabilizeTimer)
    this.#stabilizeTimer = null
    this.#isStabilized   = false
    this.#lastPosition   = null
    this.#startTime      = null
    this.#bestFallback   = null
    this.#history        = []
  }

  get lastPosition() {
    return this.#lastPosition
  }

  // ── 내부 ────────────────────────────────────────────────────
  #handlePosition(pos) {
    const { latitude, longitude, accuracy, speed } = pos.coords
    const ageMs = Date.now() - pos.timestamp

    if (ageMs > GPS_MAX_AGE_MS) return   // 오래된 좌표

    // 속도를 알 수 없으면 null (0으로 보지 않는다 — 상태 머신이 판정을 보류함)
    const speedMs = this.#resolveSpeed(speed, latitude, longitude, pos.timestamp, accuracy)

    const normalized = {
      lat:       latitude,
      lon:       longitude,
      accuracy,
      speedMs,
      speedKmh:  speedMs === null ? null : speedMs * 3.6,
      timestamp: pos.timestamp,
      ageMs,
    }

    if (accuracy > GPS_MAX_ACCURACY) {
      // 정확도 기준 미달 — 그래도 폴백용으로 최선의 좌표는 보관
      if (!this.#bestFallback || accuracy < this.#bestFallback.accuracy) {
        this.#bestFallback = normalized
      }
      // 15초 넘게 기준 미달이 지속되면 폴백 좌표로 강제 진행 (무한 대기 방지)
      if (
        !this.#isStabilized &&
        this.#startTime &&
        Date.now() - this.#startTime >= GPS_FALLBACK_MS
      ) {
        this.#isStabilized = true
        this.#lastPosition = this.#bestFallback
        this.#emit(this.#bestFallback)
      }
      return
    }

    if (!this.#isStabilized) {
      if (!this.#stabilizeTimer) {
        this.#stabilizeTimer = setTimeout(() => {
          this.#isStabilized = true
          this.#lastPosition = normalized
          this.#emit(normalized)
        }, GPS_STABILIZE_MS)
      }
      return
    }

    this.#lastPosition = normalized
    this.#emit(normalized)
  }

  // 장치가 준 속도가 유효하면 그대로 쓰고, null/음수/NaN이면 직전 좌표와의 거리/시간으로
  // 계산한다. 비교할 좌표가 없으면 null(알 수 없음)을 반환한다.
  #resolveSpeed(speed, lat, lon, timestamp, accuracy) {
    let result = null
    if (typeof speed === 'number' && Number.isFinite(speed) && speed >= 0) {
      result = speed
    } else {
      for (let i = this.#history.length - 1; i >= 0; i--) {
        const ref = this.#history[i]
        const dt  = timestamp - ref.timestamp
        if (dt < SPEED_CALC_MIN_DT_MS) continue
        if (dt <= SPEED_CALC_MAX_DT_MS) {
          result = (distanceKm(ref.lat, ref.lon, lat, lon) * 1000) / (dt / 1000)
        }
        break
      }
    }

    if (accuracy <= GPS_MAX_ACCURACY) {
      this.#history.push({ lat, lon, timestamp })
      const cutoff = timestamp - SPEED_CALC_MAX_DT_MS
      this.#history = this.#history.filter((h) => h.timestamp >= cutoff)
    }
    return result
  }

  #handleError(err) {
    console.warn('[GPS] 오류:', err.message)
    this.#emit(null)
  }

  #emit(data) {
    this.#listeners.forEach((cb) => cb(data))
  }
}

export const gpsService = new GPSService()
