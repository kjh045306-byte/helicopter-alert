// ============================================================
//  이벤트 전송 큐 (localStorage)
//
//  이벤트 발생 즉시 큐에 기록하고(전송 전에 저장), 모든 채널 전송이 끝나면 제거한다.
//  항목별로 채널 상태를 따로 기록해 실패한 채널만 다시 보낸다.
//    tg: 텔레그램   'pending' | 'done' | 'skipped' | 'failed'
//    fs: Firestore  'pending' | 'done' | 'failed'
// ============================================================

const QUEUE_KEY = 'heli_offline_queue'

export function getQueue() {
  try {
    const q = JSON.parse(localStorage.getItem(QUEUE_KEY) ?? '[]')
    return Array.isArray(q) ? q : []
  } catch {
    return []
  }
}

function saveQueue(queue) {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue))
  } catch (e) {
    console.warn('[OfflineQueue] 저장 실패:', e.message)
  }
}

// id가 같은 항목이 있으면 교체, 없으면 뒤에 추가
export function upsertItem(item) {
  const queue = getQueue()
  const i = queue.findIndex((q) => q.id === item.id)
  if (i >= 0) queue[i] = item
  else queue.push(item)
  saveQueue(queue)
}

export function removeItem(id) {
  saveQueue(getQueue().filter((q) => q.id !== id))
}

// 모든 채널의 처리가 끝났는지 (더 이상 재시도할 것이 없는지)
export function isItemFinished(item) {
  const tgDone = item.tg === 'done' || item.tg === 'skipped' || item.tg === 'failed'
  const fsDone = item.fs === 'done' || item.fs === 'failed'
  return tgDone && fsDone
}
