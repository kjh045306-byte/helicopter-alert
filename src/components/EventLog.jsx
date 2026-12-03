import { useStore } from '../store.js'
import { format, isToday, isYesterday } from 'date-fns'
import { ko } from 'date-fns/locale'

const TYPE_STYLE = {
  takeoff: {
    label: '이륙',
    emoji: '🚁',
    bg:    'bg-amber-900/40 border-amber-700',
    dot:   'bg-amber-400',
  },
  landing: {
    label: '착륙',
    emoji: '🛬',
    bg:    'bg-green-900/40 border-green-700',
    dot:   'bg-green-400',
  },
}

function getTs(ev) {
  if (ev.createdAt?.toMillis) return ev.createdAt.toMillis()
  return ev.timestamp ?? Date.now()
}

// 지명 변환 실패 시 저장되는 '위도 … 경도 …' 문자열은 지명으로 보지 않음
function getPlaceName(ev) {
  const name = ev.placeName?.trim()
  if (!name || name.startsWith('위도 ')) return null
  return name
}

function groupByDate(events) {
  const map = new Map()
  for (const ev of events) {
    const d   = new Date(getTs(ev))
    const key = format(d, 'yyyy-MM-dd')
    let label
    if (isToday(d))          label = '오늘'
    else if (isYesterday(d)) label = '어제'
    else                     label = format(d, 'M월 d일 (EEE)', { locale: ko })

    if (!map.has(key)) map.set(key, { label, events: [] })
    map.get(key).events.push(ev)
  }
  return [...map.values()]
}

export default function EventLog() {
  const eventLog = useStore((s) => s.eventLog)
  const flight   = eventLog.filter((e) => e.type === 'takeoff' || e.type === 'landing')

  if (flight.length === 0) {
    return (
      <div className="card text-center py-10 text-slate-500">
        <div className="text-3xl mb-2">📭</div>
        <div className="text-sm">저장된 이벤트가 없습니다</div>
        <div className="text-xs mt-1 text-slate-600">이착륙 감지 시 자동 기록됩니다</div>
      </div>
    )
  }

  const groups = groupByDate(flight)

  return (
    <div className="space-y-5">
      {groups.map(({ label, events }) => (
        <section key={label}>
          {/* 날짜 헤더 */}
          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs font-semibold text-slate-400">{label}</span>
            <div className="flex-1 h-px bg-slate-800" />
            <span className="text-xs text-slate-600">{events.length}건</span>
          </div>

          <div className="space-y-2">
            {events.map((ev) => {
              const cfg = TYPE_STYLE[ev.type]
              if (!cfg) return null
              const ts  = getTs(ev)
              const place     = getPlaceName(ev)
              const hasCoords = ev.lat !== undefined && ev.lon !== undefined

              return (
                <div key={ev.id ?? ts} className={`border rounded-xl px-3 py-2.5 ${cfg.bg}`}>
                  {/* 타입 + 시각 */}
                  <div className="flex items-center justify-between mb-1">
                    <span className="flex items-center gap-1.5 text-sm font-semibold">
                      <span className={`w-1.5 h-1.5 rounded-full ${cfg.dot}`} />
                      {cfg.emoji} {cfg.label}
                    </span>
                    <span className="text-xs text-slate-400 tabular-nums">
                      {format(new Date(ts), 'HH:mm:ss')}
                    </span>
                  </div>

                  {/* 지명 */}
                  {place && (
                    <div className="text-sm text-slate-200">📍 {place}</div>
                  )}

                  {/* 속도 · 헬기장 · 좌표 */}
                  <div className="flex items-center justify-between gap-2 text-xs mt-1">
                    <span className="text-slate-300 tabular-nums font-medium">
                      {ev.speedKmh !== undefined && `${Number(ev.speedKmh).toFixed(1)} km/h`}
                      {ev.landingZone && (
                        <span className="text-slate-500">
                          {ev.speedKmh !== undefined && ' · '}{ev.landingZone}
                        </span>
                      )}
                    </span>
                    {hasCoords && (
                      <span className="text-slate-500 tabular-nums shrink-0">
                        {Number(ev.lat).toFixed(4)}, {Number(ev.lon).toFixed(4)}
                      </span>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}
