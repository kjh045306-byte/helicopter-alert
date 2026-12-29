// Rejects with a 'timeout' error if the promise does not settle in time.
// The underlying operation is not cancelled (Firestore writes keep their own queue).
export function withTimeout(promise, ms, label = 'operation') {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timeout (${ms}ms)`)
      err.code = 'timeout'
      reject(err)
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
