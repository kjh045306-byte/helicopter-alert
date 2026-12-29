import { useEffect } from 'react'
import { flightMachine, FlightState } from '../services/stateMachine.js'
import { handleFlightEvent } from '../services/notificationService.js'
import { saveFlightState, clearFlightState } from '../services/flightStateStore.js'
import { useStore } from '../store.js'

// 비행 중 상태를 서버/로컬에 갱신하는 주기
const FLIGHT_SAVE_INTERVAL_MS = 30_000

export function useFlightState() {
  const setFlightState = useStore((s) => s.setFlightState)
  const addEvent       = useStore((s) => s.addEvent)

  const setFlightStartAt = useStore((s) => s.setFlightStartAt)

  useEffect(() => {
    const unsub = flightMachine.subscribe((event) => {
      if (event.type === 'stateChange') {
        setFlightState(event.state)
        const uid = useStore.getState().myUid
        if (event.state === FlightState.AIRBORNE) {
          if (!useStore.getState().flightStartAt) {
            setFlightStartAt(Date.now())
          }
          saveFlightState(uid).catch(console.error)          // 상태가 바뀌면 즉시 저장
        } else if (event.state === FlightState.LANDING) {
          saveFlightState(uid).catch(console.error)
        } else if (event.state === FlightState.IDLE) {
          setFlightStartAt(null)
          clearFlightState(uid).catch(console.error)         // 착륙 확정 등으로 지상 복귀
        }
        return
      }

      // 이착륙 이벤트 발생
      const entry = {
        ...event,
        id:        crypto.randomUUID(),
        timestamp: event.timestamp ?? Date.now(),
      }
      addEvent(entry)
      handleFlightEvent(entry).catch(console.error)
    })

    // 비행 중에는 30초마다 갱신 (GPS 감지가 켜져 있을 때만)
    const timer = setInterval(() => {
      const { gpsActive, myUid } = useStore.getState()
      if (gpsActive && myUid) saveFlightState(myUid).catch(console.error)
    }, FLIGHT_SAVE_INTERVAL_MS)

    return () => {
      unsub()
      clearInterval(timer)
    }
  }, [setFlightState, addEvent, setFlightStartAt])
}
