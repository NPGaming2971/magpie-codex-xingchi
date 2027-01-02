// Node transport for the relay hop: run the outbound `fetch` inside a short-lived Node child
// process so the relay sees Node's native TLS fingerprint (OpenSSL) instead of Bun's.
// Background (2027-01-01, live A/B): xingchi's edge rejects POST /v1/responses from Bun 1.5.0's
// fetch with 403 `client_tls_fingerprint_mismatch`; the identical request through Node 24's
// fetch is answered 200. Magpie's plugin host runs on Bun, so the loopback proxy's upstream
// fetch is delegated here when enabled.
//
// Protocol (one child per request, child program lib/node-fetch-child.mjs):
//   parent -> child stdin : one JSON metadata line + "\n" + raw request body bytes
//     {"url","method","headers":[[name,value],...],"hasBody":bool,"bodyLength":n,"redirect"?:string}
//     stdin then stays open as a liveness channel: when the parent goes away the pipe closes and
//     the child aborts the in-flight upstream request instead of lingering as an orphan.
//   child -> parent stdout: one JSON header line + "\n" + raw response body bytes
//     {"status","statusText","headers":[[name,value],...],"decoded":bool}
//   child stderr           : error text (capped); child exits non-zero on failure.
// The parent wraps child stdout in a web ReadableStream<Uint8Array> and returns a Response, so
// the loopback proxy streams SSE chunks through unchanged. Codex's identity headers
// (authorization, user-agent, originator, session-id, x-client-request-id,
// x-codex-turn-metadata, content-type, accept, ...) are forwarded verbatim; only transport-level
// request headers the child's fetch owns (host, content-length, expect, hop-by-hop) are dropped,
// and no request data travels in argv or env.
import { spawn, spawnSync } from "node:child_process"
import { statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { trackChild, reapOnExit } from "./runner.mjs"

const STDERR_MAX = 16384
const META_LINE_MAX = 1024 * 1024
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade"])
// Request headers the child's fetch sets itself: undici rejects a stale content-length, a host
// override, `expect`, and hop-by-hop headers, and Connection-named tokens are hop-by-hop too.
const REQUEST_STRIP = new Set([...HOP_BY_HOP, "host", "content-length", "expect"])
const REDIRECT_MODES = new Set(["follow", "error", "manual"])
// Written by the child to stderr once the response body source is exhausted (must match
// DONE_MARKER in lib/node-fetch-child.mjs). A clean exit 0 without it is treated as truncation.
export const CHILD_DONE_MARKER = "\x1e" + "node-fetch-child:done" + "\x1e"
export const DEFAULT_CHILD_SCRIPT = fileURLToPath(new URL("./node-fetch-child.mjs", import.meta.url))
export const MIN_NODE_MAJOR = 22

const isFile = (p) => { try { return statSync(p).isFile() } catch { return false } }

function pathDirs(env) {
  const pathVar = String(env?.PATH ?? env?.Path ?? "")
  return pathVar.split(path.delimiter).map((raw) => raw.trim().replace(/^"|"$/g, "")).filter(Boolean)
}

// Resolve a command name the way a shell would: Bun.which on the Bun host first, then a PATH
// scan. Windows accepts only real .exe files (.cmd shims need a shell); PATH entries may be quoted.
function which(name, env) {
  try {
    const bunWhich = globalThis.Bun?.which
    if (typeof bunWhich === "function") {
      const pathEnv = env?.PATH ?? env?.Path
      const p = pathEnv !== undefined ? bunWhich(name, { PATH: String(pathEnv) }) : bunWhich(name)
      // Windows: Bun.which resolves PATHEXT shims (.cmd/.bat), which Node cannot spawn without a
      // shell; only a real .exe is usable, otherwise fall through to the PATH scan below.
      if (p && (process.platform !== "win32" || /\.exe$/i.test(String(p)))) return String(p)
    }
  } catch {}
  const exts = process.platform === "win32" && !/\.exe$/i.test(name) ? [".exe"] : [""]
  for (const dir of pathDirs(env)) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext)
      if (isFile(candidate)) return candidate
    }
  }
  return ""
}

// Locate the Node binary for the relay hop: explicit XINGCHI_NODE first (a path — absolute or
// relative to cwd — is authoritative: when it is not a file the result is "" and PATH is never
// consulted; a bare command name is looked up like "node"), then `node` via Bun.which / PATH.
// Returns "" when no Node binary is found.
export function findNode(env = process.env) {
  const configured = String(env?.XINGCHI_NODE || "").trim()
  if (configured) {
    if (/[\\/]/.test(configured) || path.isAbsolute(configured)) {
      const abs = path.resolve(configured)
      return isFile(abs) ? abs : ""
    }
    return which(configured, env)
  }
  return which("node", env)
}

// Verify a candidate really is a usable Node: runs `node --version` once at enablement time.
// The probe runs under the same allowlisted env as the request child (no NODE_OPTIONS, keys or
// proxy vars), so a host NODE_OPTIONS flag Node rejects cannot fail the probe.
// Returns { major, minor, patch, text } or null when the binary cannot run.
export function probeNodeVersion(nodePath, { spawnSyncImpl = spawnSync, env = process.env } = {}) {
  try {
    const r = spawnSyncImpl(nodePath, ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: nodeChildEnv(env) })
    if (!r || r.error || r.status !== 0) return null
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(r.stdout || "").trim())
    if (!m) return null
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), text: `v${m[1]}.${m[2]}.${m[3]}` }
  } catch { return null }
}

// Pure enablement decision. option: the plugin `nodeTransport` option (""/undefined = use the
// default); default: "auto" for the xingchi plugin. "auto" only turns
// on when the plugin host really is Bun (under Node the host fetch already is Node's) and a
// working Node >= 22 binary resolves; "on" forces it for any runtime; "off" always disables.
// Returns { mode, enabled, nodePath, reason, warn }.
export function resolveNodeTransport({ option, siteDefault = "off", versions = process.versions, env = process.env, findNodeImpl = findNode, probeVersionImpl = probeNodeVersion } = {}) {
  const norm = (v) => {
    if (v === true) return "on"
    if (v === false) return "off"
    const s = String(v ?? "").trim().toLowerCase()
    if (s === "auto") return "auto"
    if (["on", "true", "1", "yes"].includes(s)) return "on"
    if (["off", "false", "0", "no"].includes(s)) return "off"
    return ""
  }
  const mode = norm(option) || (norm(siteDefault) === "auto" ? "auto" : "off")
  if (mode === "off") return { mode, enabled: false, nodePath: "", reason: "disabled", warn: false }
  const onBun = typeof versions?.bun === "string" && versions.bun.length > 0
  if (mode === "auto" && !onBun) return { mode, enabled: false, nodePath: "", reason: "host runtime is not Bun (the host fetch is already Node)", warn: false }
  const nodePath = findNodeImpl(env)
  if (!nodePath) {
    const why = String(env?.XINGCHI_NODE || "").trim()
      ? `XINGCHI_NODE is not a Node executable: ${env.XINGCHI_NODE}`
      : "no node executable found (install Node or set XINGCHI_NODE)"
    return { mode, enabled: false, nodePath: "", reason: why, warn: true }
  }
  const version = probeVersionImpl(nodePath, { env: nodeChildEnv(env) })
  if (!version || !Number.isFinite(version.major)) {
    return { mode, enabled: false, nodePath: "", reason: `node at ${nodePath} is not usable (node --version failed)`, warn: true }
  }
  if (version.major < MIN_NODE_MAJOR) {
    return { mode, enabled: false, nodePath: "", reason: `node ${version.text} at ${nodePath} is too old (need >= ${MIN_NODE_MAJOR})`, warn: true }
  }
  return { mode, enabled: true, nodePath, reason: mode === "on" ? "forced on" : `Bun host with node ${version.text} available`, warn: false }
}

// Child environment allowlist: Node needs PATH/HOME/temp/CA settings; everything else from the
// plugin host (MAGPIE_* keys, relay credentials, proxy vars) stays out of the child process.
const CHILD_ENV_ALLOW = new Set([
  "PATH", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "SYSTEMROOT", "SYSTEMDRIVE", "COMSPEC", "WINDIR",
  "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LANGUAGE", "TZ",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
])
export function nodeChildEnv(env = process.env) {
  const out = {}
  for (const key of Object.keys(env || {})) {
    if (CHILD_ENV_ALLOW.has(key.toUpperCase())) out[key] = env[key]
  }
  return out
}

function headerPairs(headers) {
  const pairs = []
  if (!headers) return pairs
  if (Array.isArray(headers)) {
    for (const pair of headers) if (pair && pair.length >= 2) pairs.push([String(pair[0]), String(pair[1])])
    return pairs
  }
  if (typeof headers.entries === "function" && typeof headers.get === "function") {
    for (const [k, v] of headers) pairs.push([String(k), String(v)])
    return pairs
  }
  if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || v === null) continue
      if (Array.isArray(v)) for (const x of v) pairs.push([k, String(x)])
      else pairs.push([k, String(v)])
    }
  }
  return pairs
}

// Request headers for the child: codex's headers pass through verbatim; only transport-level
// headers the child's fetch owns (REQUEST_STRIP) and Connection-named tokens are removed.
function requestHeaderPairs(headers) {
  const pairs = headerPairs(headers)
  const connTokens = new Set()
  for (const [name, value] of pairs) {
    if (name.toLowerCase() !== "connection") continue
    for (const token of value.split(",")) {
      const t = token.trim().toLowerCase()
      if (t) connTokens.add(t)
    }
  }
  return pairs.filter(([name]) => {
    const lower = name.toLowerCase()
    return !REQUEST_STRIP.has(lower) && !connTokens.has(lower)
  })
}

// Request bodies the loopback proxy can hand over: none, text, or raw bytes. Streams, Blobs,
// FormData and URLSearchParams are rejected before spawning (URLSearchParams would also need
// fetch's implicit content-type, which a pre-serialized body would lose).
function toBodyBuffer(body) {
  if (body == null) return null
  if (typeof body === "string") return Buffer.from(body, "utf8")
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body))
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  return undefined
}

function abortReason(signal) {
  if (signal && signal.reason !== undefined) return signal.reason
  try { return new DOMException("The operation was aborted.", "AbortError") } catch {}
  const e = new Error("The operation was aborted.")
  e.name = "AbortError"
  return e
}

// Wait for `promise`, but let an abort end the wait immediately (a stalled Request body must not
// keep an aborted fetch pending). The original promise stays handled, so no unhandled rejection.
function raceAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => { cleanup(); reject(abortReason(signal)) }
    const cleanup = () => { try { signal.removeEventListener("abort", onAbort) } catch {} }
    if (signal.aborted) { onAbort(); return }
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then((v) => { cleanup(); resolve(v) }, (e) => { cleanup(); reject(e) })
  })
}

const exitInfo = (exit) => (exit.signal ? `signal ${exit.signal}` : `exit ${exit.code}`)
const cleanStderr = (stderr) => stderr.split(CHILD_DONE_MARKER).join("").trim()
const stderrSuffix = (stderr) => { const t = cleanStderr(stderr); return t ? `: ${t}` : "" }

// Create a fetch function that performs every request in a Node child process.
// opts.spawnImpl / env / childScript exist for tests; production uses node:child_process.spawn,
// process.env and lib/node-fetch-child.mjs. fallbackFetch (auto mode only) is called at most
// once when the child process could not be started at all (nothing reached the relay); any
// failure after the child spawned never falls back, so an upstream POST is never duplicated.
export function createNodeFetch(nodePath, { spawnImpl = spawn, env = process.env, childScript = DEFAULT_CHILD_SCRIPT, fallbackFetch = null } = {}) {
  if (typeof nodePath !== "string" || !nodePath) throw new TypeError("node transport: a node executable path is required")
  const childEnv = nodeChildEnv(env)

  return async function nodeFetch(input, init = {}) {
    const req = typeof Request !== "undefined" && input instanceof Request ? input : null
    // fetch/Request semantics: an explicit `signal: null` detaches from the Request's own signal;
    // only an absent init.signal inherits it.
    const signal = init.signal !== undefined ? init.signal : req?.signal ?? null
    if (signal != null && (typeof signal !== "object" || typeof signal.addEventListener !== "function")) {
      throw new TypeError("node transport: signal must be an AbortSignal")
    }
    if (signal?.aborted) throw abortReason(signal)
    // A Request carries its own redirect mode (default "follow"); init.redirect overrides it.
    // An explicit `redirect: null` is not "absent" (native fetch throws a TypeError for it).
    const redirect = init.redirect !== undefined ? init.redirect : req?.redirect
    if (redirect !== undefined && !REDIRECT_MODES.has(String(redirect))) {
      throw new TypeError(`node transport: invalid redirect mode ${JSON.stringify(String(redirect))}`)
    }

    const url = req ? req.url : input instanceof URL ? input.href : String(input)
    const method = String(init.method ?? req?.method ?? "GET").toUpperCase()
    const requestHeaders = requestHeaderPairs(init.headers ?? req?.headers)
    let sourceBody = init.body
    if (sourceBody == null && req?.body != null) {
      const reading = req.clone().arrayBuffer()
      sourceBody = signal ? await raceAbort(reading, signal) : await reading
      if (signal?.aborted) throw abortReason(signal)
    }
    if ((method === "GET" || method === "HEAD") && sourceBody != null) {
      throw new TypeError(`node transport: ${method} request cannot have a body`)
    }
    const body = toBodyBuffer(sourceBody)
    if (body === undefined) throw new TypeError("node transport: unsupported request body type")

    reapOnExit()
    const child = spawnImpl(nodePath, [childScript], {
      stdio: ["pipe", "pipe", "pipe"], env: childEnv, windowsHide: true, shell: false,
      detached: process.platform !== "win32",
    })

    let spawnError = null
    let spawnedOk = false
    let exitedNow = false
    // Track only children that really started: a spawn failure (ENOENT/EACCES/EMFILE) has no pid
    // to reap and emits no 'exit', so tracking it would leak the ChildProcess for the host's life.
    child.once("spawn", () => { spawnedOk = true; trackChild(child) })
    const exited = new Promise((resolve) => {
      let done = false
      const fin = (v) => { if (!done) { done = true; resolve(v) } }
      child.once("close", (code, sig) => fin({ code, signal: sig }))
      child.once("error", (error) => { if (!spawnError) spawnError = error; fin({ code: null, signal: null }) })
    })
    exited.then(() => { exitedNow = true })

    let stderr = ""
    let doneSeen = false
    try {
      child.stderr.setEncoding("utf8")
      child.stderr.on("data", (chunk) => {
        if (chunk.includes(CHILD_DONE_MARKER)) doneSeen = true
        if (stderr.length < STDERR_MAX) stderr = (stderr + chunk).slice(0, STDERR_MAX)
      })
      child.stderr.on("error", () => {})
      child.stdout.on("error", () => {})
      child.stdin.on("error", () => {})
    } catch {}
    const bodyComplete = () => doneSeen || stderr.includes(CHILD_DONE_MARKER)

    let controller = null
    let streamDone = false
    let cleaned = false
    let abortReject = null
    const stop = () => {
      if (exitedNow) return
      try { if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL") } catch {}
    }
    const onAbort = () => {
      if (controller && !streamDone) {
        streamDone = true
        try { controller.error(abortReason(signal)) } catch {}
      }
      if (abortReject) {
        const reject = abortReject
        abortReject = null
        reject(abortReason(signal))
      }
      cleanup()
    }
    function cleanup() {
      if (cleaned) return
      cleaned = true
      if (signal) { try { signal.removeEventListener("abort", onAbort) } catch {} }
      // Closing stdin tells a still-running child the parent is done (liveness channel); a
      // finished child has already exited, so the write error is swallowed.
      try { child.stdin.end() } catch {}
      stop()
    }

    try {
      if (signal) signal.addEventListener("abort", onAbort, { once: true })
      const metaLine = JSON.stringify({
        url, method, headers: requestHeaders, hasBody: sourceBody != null, bodyLength: body ? body.length : 0,
        ...(redirect ? { redirect: String(redirect) } : {}),
      })
      // stdin stays open after the body: the child treats its EOF as "parent gone" and aborts.
      try {
        child.stdin.write(metaLine + "\n")
        if (body && body.length) child.stdin.write(body)
      } catch {}

      const iter = child.stdout[Symbol.asyncIterator]()
      let buffer = Buffer.alloc(0)
      let meta = null
      while (!meta) {
        const next = await iter.next()
        if (signal?.aborted) throw abortReason(signal)
        if (next.done) {
          const exit = await exited
          if (spawnError) throw spawnError
          throw new Error(`node transport: exited before response headers (${exitInfo(exit)})${stderrSuffix(stderr)}`)
        }
        const chunk = Buffer.from(next.value)
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
        const nl = buffer.indexOf(10)
        if (nl >= 0) {
          if (nl > META_LINE_MAX) throw new Error("node transport: response header line too large")
          meta = JSON.parse(buffer.subarray(0, nl).toString("utf8"))
          if (!meta || typeof meta !== "object") throw new Error("node transport: invalid response metadata")
          if (!Number.isInteger(meta.status) || meta.status < 200 || meta.status > 599) {
            throw new Error(`node transport: invalid response status ${String(meta?.status)}`)
          }
          buffer = buffer.subarray(nl + 1)
        } else if (buffer.length > META_LINE_MAX) {
          throw new Error("node transport: response header line too large")
        }
      }

      const rawHeaders = Array.isArray(meta.headers) ? meta.headers : []
      const connTokens = new Set()
      for (const pair of rawHeaders) {
        if (Array.isArray(pair) && pair.length >= 2 && String(pair[0]).toLowerCase() === "connection") {
          for (const token of String(pair[1]).split(",")) {
            const t = token.trim().toLowerCase()
            if (t) connTokens.add(t)
          }
        }
      }
      const responseHeaders = new Headers()
      for (const pair of rawHeaders) {
        if (!Array.isArray(pair) || pair.length < 2) continue
        const name = String(pair[0])
        const lower = name.toLowerCase()
        if (HOP_BY_HOP.has(lower) || connTokens.has(lower)) continue
        // undici decoded the body: the original content-encoding and compressed content-length
        // no longer describe the bytes that follow.
        if (meta.decoded && (lower === "content-encoding" || lower === "content-length")) continue
        try { responseHeaders.append(name, String(pair[1])) } catch {}
      }
      const statusText = typeof meta.statusText === "string" ? meta.statusText : ""
      const nullBody = method === "HEAD" || meta.status === 204 || meta.status === 205 || meta.status === 304
      if (nullBody) {
        // A null-body response (HEAD, 204, 205, 304) is complete at the headers. Let the child
        // finish on its own and verify it really completed (exit 0 + completion marker) instead
        // of killing it. The abort listener stays armed while waiting: an abort kills the child
        // (cleanup) and rejects with the abort reason, like fetch does.
        if (signal?.aborted) throw abortReason(signal)
        const exit = await new Promise((resolve, reject) => {
          abortReject = reject
          exited.then((v) => { abortReject = null; resolve(v) })
        })
        if (spawnError) throw spawnError
        if (exit.code !== 0) throw new Error(`node transport: response ended abnormally (${exitInfo(exit)})${stderrSuffix(stderr)}`)
        if (!bodyComplete()) throw new Error("node transport: response ended abnormally (exit 0 before the child completed)")
        cleanup()
        return new Response(null, { status: meta.status, statusText, headers: responseHeaders })
      }

      const rest = buffer
      const stream = new ReadableStream({
        start(c) {
          controller = c
          if (rest.length) c.enqueue(new Uint8Array(rest))
        },
        async pull(c) {
          if (streamDone) return
          try {
            const next = await iter.next()
            if (streamDone) return
            if (signal?.aborted) throw abortReason(signal)
            if (!next.done) {
              const chunk = next.value
              if (chunk.length) c.enqueue(new Uint8Array(chunk))
              return
            }
            const exit = await exited
            if (streamDone) return
            streamDone = true
            cleanup()
            if (spawnError) c.error(spawnError)
            else if (exit.code !== 0) c.error(new Error(`node transport: response stream ended abnormally (${exitInfo(exit)})${stderrSuffix(stderr)}`))
            else if (!bodyComplete()) c.error(new Error("node transport: response stream ended before the body was complete (exit 0)"))
            else c.close()
          } catch (error) {
            if (streamDone) return
            streamDone = true
            cleanup()
            try { c.error(error) } catch {}
          }
        },
        cancel() {
          streamDone = true
          cleanup()
        },
      })
      return new Response(stream, { status: meta.status, statusText, headers: responseHeaders })
    } catch (error) {
      cleanup()
      // The child never started (ENOENT/EACCES and friends): no request reached the relay, so
      // auto mode may safely use the host fetch once. Once the child has spawned, any failure
      // is final (a duplicate upstream POST would be worse than an error).
      if (fallbackFetch && spawnError && !spawnedOk && !signal?.aborted) {
        return await fallbackFetch(input, init)
      }
      // Native fetch reports an abort over a concurrent transport error.
      if (signal?.aborted) throw abortReason(signal)
      throw spawnError || error
    }
  }
}
