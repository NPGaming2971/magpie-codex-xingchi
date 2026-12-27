// Per-account concurrency lanes: a lane is one running model leg on a relay key. Parked turns
// hold no lane, so a conversation waiting for a slow tool never blocks other conversations.
// Owners are opaque tokens (a turn's slot token); every acquire/reserve is paired with a release
// that is idempotent, so a turn can never be counted or freed twice.

export function createLanes({ cap, maxQueueMs }) {
  const capNow = typeof cap === "function" ? cap : () => cap
  const queueMsNow = typeof maxQueueMs === "function" ? maxQueueMs : () => maxQueueMs
  const heldBy = new Map() // owner -> acct
  const counts = new Map() // acct -> lanes held
  const waiters = new Map() // acct -> Set<check>

  const count = (acct) => counts.get(acct) || 0
  const holds = (owner) => heldBy.has(owner)

  function reserve(acct, owner) {
    if (heldBy.has(owner)) return false
    heldBy.set(owner, acct)
    counts.set(acct, count(acct) + 1)
    return true
  }

  function release(owner) {
    const acct = heldBy.get(owner)
    if (acct === undefined) return false
    heldBy.delete(owner)
    const n = count(acct) - 1
    if (n <= 0) counts.delete(acct)
    else counts.set(acct, n)
    const set = waiters.get(acct)
    if (set) for (const check of [...set]) { try { check() } catch {} }
    return true
  }

  // Resolves true with the lane reserved for `owner`; false on timeout or abort (no lane held).
  function acquire(acct, owner, { signal } = {}) {
    if (heldBy.has(owner)) return Promise.resolve(true)
    if (signal?.aborted) return Promise.resolve(false)
    if (count(acct) < capNow()) return Promise.resolve(reserve(acct, owner))
    const ms = Number(queueMsNow()) || 0
    if (ms <= 0 || signal?.aborted) return Promise.resolve(false)
    const deadline = Date.now() + ms
    return new Promise((resolve) => {
      let done = false
      let timer = null
      let set = waiters.get(acct)
      if (!set) { set = new Set(); waiters.set(acct, set) }
      const finish = (ok) => {
        if (done) return
        done = true
        if (timer) clearInterval(timer)
        set.delete(check)
        if (!set.size && waiters.get(acct) === set) waiters.delete(acct)
        if (signal) { try { signal.removeEventListener("abort", onAbort) } catch {} }
        resolve(ok && reserve(acct, owner))
      }
      const check = () => {
        if (done) return
        if (signal?.aborted || Date.now() >= deadline) { finish(false); return }
        if (count(acct) < capNow()) finish(true)
      }
      const onAbort = () => finish(false)
      set.add(check)
      timer = setInterval(check, 200)
      timer.unref?.()
      if (signal) signal.addEventListener("abort", onAbort, { once: true })
      check()
    })
  }

  return { count, holds, reserve, release, acquire }
}
