// 화면 복귀 복구 로직 보조 함수 (visibilitychange / pageshow / focus 공용)

// 마지막 위치가 이 시간 이내면 GPS 감시가 살아 있는 것으로 보고 재시작하지 않는다
export const GPS_RECENT_MS = 5_000

export function isRecent(lastAt, now = Date.now(), withinMs = GPS_RECENT_MS) {
  return lastAt != null && now - lastAt < withinMs
}

// 여러 이벤트가 연달아 와도 복구 작업은 한 번만 실행한다.
// 실행 중이거나 직전 실행 후 minGapMs 이내면 건너뛴다.
export function createRecoveryRunner(task, { minGapMs = 3_000 } = {}) {
  let running = false
  let lastAt  = 0
  return async function run(reason) {
    const now = Date.now()
    if (running || now - lastAt < minGapMs) return false
    running = true
    lastAt  = now
    try {
      await task(reason)
    } finally {
      running = false
    }
    return true
  }
}
