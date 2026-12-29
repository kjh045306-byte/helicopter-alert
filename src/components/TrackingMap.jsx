import { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { useStore } from '../store.js'
import { subscribePosition, subscribePath } from '../services/firebaseService.js'

const GOOGLE_MAPS_KEY = 'AIzaSyDUZbBFwxDGhv0eJG0r2rnweKhfX_xerPk'

const KMH_TO_KTS = 0.539957

const MIN_MAP_HEIGHT = 300 // px, 아주 작은 화면에서도 유지할 최소 높이
const MAP_BOTTOM_GAP = 16  // px, 하단 탭 바와의 간격 (main의 pb-4)

// 예: 22.8 → "12KTS(23km/h)"
function formatSpeed(kmh) {
  if (kmh == null) return '--'   // 속도를 알 수 없음
  const v = Number(kmh)
  return `${Math.round(v * KMH_TO_KTS)}KTS(${Math.round(v)}km/h)`
}

function useGoogleMaps() {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    if (window.google?.maps) { setReady(true); return }
    const script = document.createElement('script')
    script.src = `https://maps.googleapis.com/maps/api/js?key=${GOOGLE_MAPS_KEY}&language=ko`
    script.async = true
    script.onload = () => setReady(true)
    document.head.appendChild(script)
  }, [])
  return ready
}

export default function TrackingMap() {
  const mapRef          = useRef(null)
  const googleRef       = useRef(null)
  const markerRef       = useRef(null)
  const polylineRef     = useRef(null)
  const prevPositionRef = useRef(null)
  const facingRightRef  = useRef(true)
  const googleReady = useGoogleMaps()

  const markerColor = useStore((s) => s.markerColor)

  // 지도 높이: 지도 위쪽부터 하단 탭 바 바로 위까지 남은 공간을 채움
  const [mapHeight, setMapHeight] = useState(null)
  useLayoutEffect(() => {
    function fit() {
      const el = mapRef.current
      if (!el) return
      const top  = el.getBoundingClientRect().top + window.scrollY
      const navH = document.querySelector('nav')?.offsetHeight ?? 0
      const h    = Math.max(MIN_MAP_HEIGHT, Math.floor(window.innerHeight - top - navH - MAP_BOTTOM_GAP))
      setMapHeight((prev) => (prev === h ? prev : h))
    }
    fit()
    window.addEventListener('resize', fit)
    // 상단 안내 줄(GPS 상태, 경고 등)이 생기거나 사라질 때 다시 계산
    const ro = new ResizeObserver(fit)
    ro.observe(document.body)
    // 안내 줄이 사라지면 body 크기는 그대로이고 main만 늘어나므로 함께 감시
    const main = mapRef.current?.closest('main')
    if (main) ro.observe(main)
    return () => {
      window.removeEventListener('resize', fit)
      ro.disconnect()
    }
  }, [])

  const [position,    setPosition]    = useState(null)
  const [path,        setPath]        = useState([])
  const [lastUpdated, setLastUpdated] = useState(null)

  // Firestore 실시간 구독
  useEffect(() => {
    const unsubPos  = subscribePosition((pos) => {
      setPosition(pos)
      if (pos) setLastUpdated(new Date())
    })
    const unsubPath = subscribePath((pts) => setPath(pts))
    return () => { unsubPos(); unsubPath() }
  }, [])

  if (position && prevPositionRef.current) {
    const dLon = position.lon - prevPositionRef.current.lon
    if (Math.abs(dLon) > 0.00001) {
      facingRightRef.current = dLon > 0
    }
  }

  const facingRight = facingRightRef.current
  const heliIcon = googleReady ? {
    url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(`
      <svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">
        <circle cx="24" cy="24" r="22" fill="${markerColor}" stroke="${markerColor}" stroke-width="2"/>
        <circle cx="24" cy="24" r="14" fill="#ffffff"/>
        <text x="24" y="32" text-anchor="middle" font-size="20" transform="${facingRight ? '' : 'scale(-1,1) translate(-48,0)'}">🚁</text>
      </svg>
    `),
    scaledSize: new window.google.maps.Size(29, 29),
    anchor:     new window.google.maps.Point(14, 14),
  } : null

  // 지도 초기화
  useEffect(() => {
    if (!googleReady || !mapRef.current || googleRef.current) return

    const map = new window.google.maps.Map(mapRef.current, {
      center:            { lat: 37.4563, lng: 126.7052 },
      zoom:              10,
      mapTypeId:         'hybrid',
      mapTypeControl:    false,
      streetViewControl: false,
      fullscreenControl: false,
      styles: [
        { featureType: 'poi',            elementType: 'all',    stylers: [{ visibility: 'off' }] },
        { featureType: 'poi.park',       elementType: 'labels', stylers: [{ visibility: 'off' }] },
        { featureType: 'transit',        elementType: 'all',    stylers: [{ visibility: 'off' }] },
        { featureType: 'road',           elementType: 'labels', stylers: [{ visibility: 'on'  }] },
        { featureType: 'administrative', elementType: 'labels', stylers: [{ visibility: 'on'  }] },
        { featureType: 'water', elementType: 'labels', stylers: [{ visibility: 'off' }] },
      ],
    })

    // 헬기 마커
    markerRef.current = new window.google.maps.Marker({
      map,
      visible: false,
      title:   '헬기 현재 위치',
      icon:    heliIcon,
    })

    // 경로 선
    polylineRef.current = new window.google.maps.Polyline({
      map,
      strokeColor:   markerColor,
      strokeOpacity: 0.8,
      strokeWeight:  3,
    })

    googleRef.current = map
  }, [googleReady])

  // 위치 업데이트 → 마커 이동
  useEffect(() => {
    if (!googleRef.current || !markerRef.current || !position) return
    const latlng = { lat: position.lat, lng: position.lon }
    prevPositionRef.current = position
    markerRef.current.setPosition(latlng)
    markerRef.current.setVisible(true)
    markerRef.current.setIcon(heliIcon)
    polylineRef.current?.setOptions({ strokeColor: markerColor })
    googleRef.current.panTo(latlng)
  }, [position, markerColor])

  // 경로 업데이트 → 폴리라인 갱신
  useEffect(() => {
    if (!polylineRef.current) return
    const coords = path.map((p) => ({ lat: p.lat, lng: p.lon }))
    polylineRef.current.setPath(coords)
  }, [path])

  // 마지막 수신 시간 표시
  function timeAgo() {
    if (!lastUpdated) return null
    const sec = Math.floor((Date.now() - lastUpdated) / 1000)
    if (sec < 10)  return '방금 전'
    if (sec < 60)  return `${sec}초 전`
    return `${Math.floor(sec / 60)}분 전`
  }

  return (
    <div className="space-y-3">
      {/* 상태 바 */}
      <div className="card py-3">
        {position ? (
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-blue-400 animate-pulse inline-block" />
              <span className="text-sm text-blue-300 font-semibold">비행 중</span>
              <span className="text-xs text-slate-400 tabular-nums">{formatSpeed(position.speedKmh)}</span>
            </div>
            <span className="text-xs text-slate-500">수신 {timeAgo()}</span>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-slate-600 inline-block" />
            <span className="text-sm text-slate-500">대기 중 — 조종사 감지 시작 후 표시됩니다</span>
          </div>
        )}
      </div>

      {/* 지도 */}
      <div
        ref={mapRef}
        style={{
          height:       mapHeight ?? '60vh',
          borderRadius: 12,
          overflow:     'hidden',
          border:       '1px solid #334155',
        }}
      />
    </div>
  )
}
