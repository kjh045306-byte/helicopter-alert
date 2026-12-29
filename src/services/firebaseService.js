import { initializeApp, getApps } from 'firebase/app'
import {
  getFirestore,
  collection,
  addDoc,
  doc,
  setDoc,
  getDoc,
  getDocFromServer,
  deleteDoc,
  getDocs,
  query,
  orderBy,
  limit,
  where,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore'
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  updatePassword as fbUpdatePassword,
  reauthenticateWithCredential,
  EmailAuthProvider,
  onAuthStateChanged,
} from 'firebase/auth'
import { getMessaging, getToken, onMessage } from 'firebase/messaging'
import { firebaseConfig, FCM_VAPID_KEY } from '../config/firebase.js'

let app
let db
let auth
let messaging

export function initFirebase() {
  if (!firebaseConfig.apiKey) {
    console.warn('[Firebase] config/firebase.js 값이 비어있습니다.')
    return false
  }
  try {
    app  = getApps().length === 0 ? initializeApp(firebaseConfig) : getApps()[0]
    db   = getFirestore(app)
    auth = getAuth(app)
    return true
  } catch (e) {
    console.error('[Firebase] 초기화 실패:', e)
    return false
  }
}

export function getDeviceId() {
  return auth?.currentUser?.uid ?? null
}

function eventsCol() {
  return collection(db, 'flight_events')
}

// 이벤트 id를 문서 id로 사용한다. 같은 이벤트를 재전송해도 문서가 중복 생성되지 않는다.
// (이미 저장된 문서에 다시 쓰면 규칙상 update 거부 → 문서가 있으면 성공으로 처리)
export async function saveEvent(eventData) {
  const uid   = auth?.currentUser?.uid
  const email = auth?.currentUser?.email
  if (!db || !uid) throw new Error('Firestore 미초기화 또는 미인증')
  const { id, ...rest } = eventData
  if (!id) throw new Error('이벤트 id가 없습니다')
  const expireAt = Timestamp.fromDate(
    new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
  )
  // Firestore는 undefined 값을 허용하지 않는다
  const body = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined))
  const ref  = doc(db, 'flight_events', id)
  try {
    await setDoc(ref, {
      ...body,
      uid,
      email,
      createdAt: serverTimestamp(),
      expireAt,
    })
  } catch (e) {
    if (e?.code === 'permission-denied') {
      const exists = await getDocFromServer(ref).then((s) => s.exists()).catch(() => false)
      if (exists) return
    }
    throw e
  }
}

export async function deleteExpiredEvents() {
  if (!db || !auth?.currentUser) return
  const now  = Timestamp.now()
  const snap = await getDocs(
    query(eventsCol(), where('expireAt', '<', now))
  )
  await Promise.all(
    snap.docs.map((d) => deleteDoc(doc(db, 'flight_events', d.id)))
  )
  if (snap.size > 0) console.log(`[Cleanup] 만료 이벤트 ${snap.size}건 삭제`)
}

export function subscribeRecentEvents(callback, count = 50) {
  if (!db || !auth?.currentUser) return () => {}
  const q = query(
    eventsCol(),
    orderBy('createdAt', 'desc'),
    limit(count)
  )
  return onSnapshot(q, (snap) =>
    callback(snap.docs.map((d) => ({ id: d.id, ...d.data() })))
  )
}

// ── 실시간 위치 추적 ──────────────────────────────────────────

export async function saveCurrentPosition(position) {
  const uid = auth?.currentUser?.uid
  if (!db || !uid) return
  try {
    await setDoc(doc(db, 'tracking', 'position'), {
      lat:       position.lat,
      lon:       position.lon,
      speedKmh:  position.speedKmh,
      accuracy:  position.accuracy,
      uid,
      updatedAt: serverTimestamp(),
    })
  } catch (e) {
    console.warn('[Tracking] 위치 저장 실패:', e.message)
  }
}

export async function saveTrackingPoint(position) {
  const uid = auth?.currentUser?.uid
  if (!db || !uid) return
  try {
    const expireAt = Timestamp.fromDate(
      new Date(Date.now() + 24 * 60 * 60 * 1000)
    )
    await addDoc(collection(db, 'tracking', 'current', 'path'), {
      lat:       position.lat,
      lon:       position.lon,
      speedKmh:  position.speedKmh,
      uid,
      createdAt: serverTimestamp(),
      expireAt,
    })
  } catch (e) {
    console.warn('[Tracking] 경로 저장 실패:', e.message)
  }
}

export async function clearTrackingPath() {
  if (!db) return
  try {
    const snap = await getDocs(collection(db, 'tracking', 'current', 'path'))
    await Promise.all(snap.docs.map((d) => deleteDoc(d.ref)))
    console.log(`[Tracking] 이전 경로 ${snap.size}건 삭제`)
  } catch (e) {
    console.warn('[Tracking] 경로 삭제 실패:', e.message)
  }
}

export function subscribePosition(callback) {
  if (!db) return () => {}
  return onSnapshot(doc(db, 'tracking', 'position'), (snap) => {
    if (snap.exists()) callback(snap.data())
    else callback(null)
  })
}

export function subscribePath(callback) {
  if (!db) return () => {}
  const q = query(
    collection(db, 'tracking', 'current', 'path'),
    where('expireAt', '>', Timestamp.now()),
    orderBy('expireAt', 'asc')
  )
  return onSnapshot(q, (snap) =>
    callback(snap.docs.map((d) => d.data()))
  )
}

export async function registerFCMToken(role) {
  const uid = auth?.currentUser?.uid
  if (!app) return null
  try {
    messaging = getMessaging(app)
    const token = await getToken(messaging, { vapidKey: FCM_VAPID_KEY })
    if (token) {
      await addDoc(collection(db, 'fcm_tokens'), {
        token,
        role,
        uid,
        createdAt: serverTimestamp(),
      })
    }
    return token
  } catch (e) {
    console.warn('[FCM] 토큰 등록 실패:', e.message)
    return null
  }
}

export function onForegroundMessage(callback) {
  if (!messaging) return () => {}
  return onMessage(messaging, callback)
}

// ── 비행 상태 (앱 재시작 후 복원용) ───────────────────────────

const flightRef = () => doc(db, 'heli_status', 'flight')

export async function saveFlightDoc(record) {
  if (!db || !auth?.currentUser) return
  await setDoc(flightRef(), { ...record, updatedAt: serverTimestamp() })
}

// 서버에서 직접 읽는다. 없으면 null, 읽기 실패 시 오류를 던진다.
export async function getFlightDocFromServer() {
  if (!db) throw new Error('Firestore 미초기화')
  const snap = await getDocFromServer(flightRef())
  return snap.exists() ? snap.data() : null
}

// 내 uid의 기록일 때만 삭제한다 (다른 조종사의 비행 기록은 건드리지 않음)
export async function deleteFlightDoc(uid) {
  if (!db) return
  const snap = await getDocFromServer(flightRef())
  if (snap.exists() && snap.data().uid === uid) await deleteDoc(flightRef())
}

// 다른 사용자의 하트비트가 이 시간 이내면 잠금이 유효한 것으로 본다
export const GPS_SESSION_STALE_MS = 2 * 60 * 1000

// 잠금 획득. 다른 사용자가 유효한 잠금을 가지고 있으면 'locked-by-other' 오류를 던진다.
// 트랜잭션으로 처리해 동시에 시작을 눌러도 한 명만 획득한다.
export async function setGpsSession(uid, email) {
  if (!db) return
  const ref = doc(db, 'heli_status', 'gps_session')
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref)
    if (snap.exists()) {
      const s = snap.data()
      const last = s.lastActiveAt?.toMillis?.() ?? 0
      if (s.active && s.uid !== uid && Date.now() - last < GPS_SESSION_STALE_MS) {
        const err = new Error('다른 사용자가 GPS 감지 중입니다.')
        err.code = 'locked-by-other'
        throw err
      }
    }
    tx.set(ref, {
      uid,
      email,
      active:       true,
      startedAt:    serverTimestamp(),
      lastActiveAt: serverTimestamp(),
    })
  })
}

// 서버에서 직접 잠금 문서를 읽는다 (캐시/지연된 스냅샷 방지). 읽기 실패 시 오류를 던진다.
export async function getGpsSessionFromServer() {
  if (!db) throw new Error('Firestore 미초기화')
  const snap = await getDocFromServer(doc(db, 'heli_status', 'gps_session'))
  return snap.exists() ? snap.data() : null
}

export async function refreshGpsSession(uid) {
  if (!db) return
  const ref  = doc(db, 'heli_status', 'gps_session')
  const snap = await getDoc(ref)
  if (snap.exists() && snap.data().uid === uid) {
    await setDoc(ref, { lastActiveAt: serverTimestamp() }, { merge: true })
  }
}

export async function clearGpsSession(uid) {
  if (!db) return
  const ref  = doc(db, 'heli_status', 'gps_session')
  const snap = await getDoc(ref)
  if (snap.exists() && snap.data().uid === uid) {
    await deleteDoc(ref)
  }
}

export function subscribeGpsSession(callback) {
  if (!db) return () => {}
  return onSnapshot(
    doc(db, 'heli_status', 'gps_session'),
    (snap) => callback(snap.exists() ? snap.data() : null),
  )
}

// ── 인증 ──────────────────────────────────────────────────────

const VALID_ROLES = ['admin', 'pilot', 'crew']

// TODO: claims 전환 완료 후 제거 (PILOT_EMAILS / getRoleByEmail 폴백)
const PILOT_EMAILS = new Set([
  'cds0440@sk.com',
  'jjk@sk.com',
  'juhwan_kim@sk.com',
])

// TODO: claims 전환 완료 후 제거. 폴백은 admin을 반환하지 않는다.
export function getRoleByEmail(email) {
  return PILOT_EMAILS.has(email?.toLowerCase()) ? 'pilot' : 'crew'
}

// 서버 claims의 role을 읽는다. 토큰을 강제 갱신해 역할 변경을 즉시 반영한다.
// claims.role이 없거나 토큰 갱신에 실패하면 이메일 기반 폴백을 사용한다.
export async function resolveRole(fbUser) {
  try {
    const result = await fbUser.getIdTokenResult(true)
    const role = result.claims?.role
    if (VALID_ROLES.includes(role)) return role
  } catch (e) {
    console.warn('[Auth] 토큰 갱신 실패, 폴백 역할 사용:', e.message)
  }
  return getRoleByEmail(fbUser.email)
}

export function getFirebaseApp() {
  return app
}

export async function signInWithEmail(email, password) {
  return signInWithEmailAndPassword(auth, email, password)
}

export async function signOutUser() {
  return signOut(auth)
}

export async function changePassword(currentPassword, newPassword) {
  const user = auth.currentUser
  if (!user) throw new Error('로그인 상태가 아닙니다.')
  const credential = EmailAuthProvider.credential(user.email, currentPassword)
  await reauthenticateWithCredential(user, credential)
  await fbUpdatePassword(user, newPassword)
}

export function onAuthStateChange(callback) {
  if (!auth) return () => {}
  return onAuthStateChanged(auth, callback)
}

export function getCurrentUser() {
  return auth?.currentUser ?? null
}
