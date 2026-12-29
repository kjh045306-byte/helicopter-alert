// ============================================================
//  비행 상태 저장/복원
//
//  비행 중(AIRBORNE/LANDING)의 상태 머신 정보를 localStorage와 서버(heli_status/flight)에
//  함께 저장하고, 앱이 재시작된 뒤 GPS가 재개될 때 복원한다.
//   - 갱신 시각(updatedAtMs)이 더 최신인 쪽을 사용한다. 서버를 읽지 못하면 localStorage만 사용한다.
//   - 마지막 갱신이 30분을 넘었으면 사용자 확인 후에만 복원한다.
// ============================================================

import { flightMachine, FlightState } from './stateMachine.js'
import {
  saveFlightDoc,
  getFlightDocFromServer,
  deleteFlightDoc,
} from './firebaseService.js'
import { useStore } from '../store.js'
import { withTimeout } from '../utils/async.js'

const LS_KEY            = 'heli_flight_state'
export const FLIGHT_RESUME_CONFIRM_MS = 30 * 60 * 1000
const SERVER_TIMEOUT_MS = 4_000

function isFlying(state) {
  return state === FlightState.AIRBORNE || state === FlightState.LANDING
}

function readLocal() {
  try {
    const raw = localStorage.getItem(LS_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function writeLocal(rec) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(rec))
  } catch (e) {
    console.warn('[Flight] 로컬 저장 실패:', e.message)
  }
}

// 현재 상태 머신 정보를 저장한다. 비행 중이 아니면 아무것도 하지 않는다.
// localStorage는 즉시, 서버는 실패해도 오류를 던지지 않는다.
export async function saveFlightState(uid, machine = flightMachine) {
  if (!uid) return
  const snap = machine.snapshot
  if (!isFlying(snap.flightState)) return
  const rec = { uid, ...snap, updatedAtMs: Date.now() }
  writeLocal(rec)
  try {
    await saveFlightDoc(rec)
  } catch (e) {
    console.warn('[Flight] 서버 저장 실패 (로컬에는 저장됨):', e.message)
  }
}

// 저장된 비행 상태 정리 (착륙 확정, 사용자가 GPS 중지, 로그아웃)
export async function clearFlightState(uid) {
  if (!uid) return
  const local = readLocal()
  if (!local || local.uid === uid) {
    try { localStorage.removeItem(LS_KEY) } catch { /* ignore */ }
  }
  try {
    await withTimeout(deleteFlightDoc(uid), SERVER_TIMEOUT_MS, 'flight doc delete')
  } catch (e) {
    console.warn('[Flight] 서버 기록 삭제 실패:', e.message)
  }
}

// 내 uid의 비행 중 기록 중 가장 최신인 것을 반환한다.
export async function loadFlightRecord(uid) {
  const candidates = []
  const local = readLocal()
  if (local) candidates.push(local)
  try {
    const server = await withTimeout(getFlightDocFromServer(), SERVER_TIMEOUT_MS, 'flight doc read')
    if (server) candidates.push(server)
  } catch (e) {
    console.warn('[Flight] 서버 기록을 읽지 못해 로컬 기록만 사용:', e.message)
  }
  const mine = candidates.filter(
    (r) => r && r.uid === uid && isFlying(r.flightState) && Number.isFinite(r.updatedAtMs)
  )
  if (mine.length === 0) return null
  return mine.reduce((a, b) => (b.updatedAtMs > a.updatedAtMs ? b : a))
}

// GPS 재개 시 호출. 복원했으면 true.
// 기록이 30분보다 오래됐으면 confirmFn()의 결과가 true일 때만 복원하고, 아니면 기록을 정리한다.
export async function tryRestoreFlight(uid, confirmFn, machine = flightMachine) {
  if (!uid || machine.state !== FlightState.IDLE) return false
  const rec = await loadFlightRecord(uid)
  if (!rec) return false

  if (Date.now() - rec.updatedAtMs > FLIGHT_RESUME_CONFIRM_MS) {
    if (!confirmFn()) {
      await clearFlightState(uid)
      return false
    }
  }

  const ok = machine.restore(rec)
  if (ok) {
    // 비행 시작 시각 표시는 복원한 이륙 시각 기준
    useStore.getState().setFlightStartAt(rec.takeoffAt ?? rec.updatedAtMs)
    console.log('[Flight] 비행 상태 복원:', rec.flightState, 'takeoffAt', rec.takeoffAt)
  }
  return ok
}
