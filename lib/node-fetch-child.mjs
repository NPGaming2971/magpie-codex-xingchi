// Child program for the Node relay transport (lib/node-transport.mjs). Performs ONE request
// with Node's native fetch (undici + OpenSSL TLS) and streams the response back over stdout.
//   stdin : JSON metadata line + "\n" + exactly bodyLength raw request body bytes
//           {"url","method","headers":[[name,value],...],"hasBody":bool,"bodyLength":n,"redirect"?:string}
//           stdin then stays open as a liveness channel: EOF/close (the parent died) aborts the
//           in-flight request, so a killed plugin host never leaves an orphan request running.
//   stdout: JSON header line + "\n" + raw response body bytes
//           {"status","statusText","headers":[[name,value],...],"decoded":bool}
//   stderr: error text only (a one-line summary + cause chain first, then the stack); exit code 1
//           on failure, 0 after the complete body was written to stdout. On success the child
//           also writes a completion marker to stderr; the parent closes the response stream
//           cleanly only on exit 0 + that marker, so a child that exits 0 with a half-written
//           body still surfaces as an error. EPIPE on stdout (the parent closed its read end)
//           exits 0 quietly. Headers and bodies are never logged.
import { writeSync } from "node:fs"
import { Readable } from "node:stream"
import zlib from "node:zlib"

// undici decodes gzip/deflate/br(/zstd) bodies but leaves the original content-encoding header
// and the compressed content-length on the Response; report `decoded` so the parent drops both.
const DECODED = new Set(["gzip", "x-gzip", "deflate", "br"])
if (typeof zlib.createZstdDecompress === "function") DECODED.add("zstd")
const NULL_BODY_STATUS = new Set([101, 204, 205, 304])
const META_LINE_MAX = 65536
// Must match CHILD_DONE_MARKER in lib/node-transport.mjs.
const DONE_MARKER = "\x1e" + "node-fetch-child:done" + "\x1e"

// EPIPE on stdout means the parent closed its read end (the parent is gone): stop quietly.
// Any other stdout failure is a truncation risk and must surface as a non-zero exit.
process.stdout.on("error", (e) => process.exit(e && e.code === "EPIPE" ? 0 : 1))
process.stderr.on("error", () => process.exit(1))

// One-line summary and cause chain first (the parent surfaces the head of stderr, so a
// "fetch failed" cause such as ECONNREFUSED must not hide behind stack frames), then the stack.
function describe(error) {
  const parts = []
  let e = error
  for (let i = 0; i < 4 && e; i++) {
    const name = e.name || "Error"
    const msg = e.message || String(e)
    parts.push(`${name}: ${msg}${e.code ? ` [${e.code}]` : ""}`)
    e = e.cause
  }
  const stack = error && error.stack ? `\n${error.stack}` : ""
  return parts.join("\ncaused by: ") + stack
}

function exitWith(error) {
  const text = describe(error)
  try { writeSync(2, text) } catch { try { process.stderr.write(text) } catch {} }
  process.exit(1)
}

// Read the metadata line and exactly bodyLength body bytes. Deliberately does NOT wait for
// stdin EOF: the parent keeps stdin open until the response is finished (liveness channel).
// Body bytes are collected as chunks and concatenated once (no repeated re-concatenation).
function readRequest(stdin) {
  return new Promise((resolve, reject) => {
    let head = Buffer.alloc(0) // accumulates only until the metadata newline is found
    let meta = null
    let need = 0
    const bodyChunks = []
    let bodyLen = 0
    const cleanup = () => { stdin.off("data", onData); stdin.off("end", onEnd); stdin.off("error", onError) }
    const fail = (error) => { cleanup(); reject(error) }
    const onEnd = () => fail(new Error("node transport: stdin closed before the request body completed"))
    const onError = (e) => fail(e)
    const onData = (chunk) => {
      if (!meta) {
        head = head.length ? Buffer.concat([head, chunk]) : chunk
        const nl = head.indexOf(10)
        if (nl < 0) {
          if (head.length > META_LINE_MAX) fail(new Error("node transport: request metadata line too large"))
          return
        }
        if (nl > META_LINE_MAX) { fail(new Error("node transport: request metadata line too large")); return }
        try { meta = JSON.parse(head.subarray(0, nl).toString("utf8")) } catch (e) { fail(e); return }
        if (!meta || typeof meta !== "object") { fail(new Error("node transport: invalid request metadata")); return }
        need = Number.isInteger(meta.bodyLength) && meta.bodyLength >= 0 ? meta.bodyLength : 0
        const rest = head.subarray(nl + 1)
        head = null
        if (rest.length) { bodyChunks.push(rest); bodyLen += rest.length }
      } else {
        bodyChunks.push(chunk)
        bodyLen += chunk.length
      }
      if (meta && bodyLen >= need) {
        cleanup()
        const all = bodyChunks.length === 1 ? bodyChunks[0] : Buffer.concat(bodyChunks)
        resolve({ meta, body: all.subarray(0, need) })
      }
    }
    stdin.on("data", onData)
    stdin.on("end", onEnd)
    stdin.on("error", onError)
  })
}

async function main() {
  const stdin = process.stdin
  // Parent liveness: stdin EOF/close means the parent is gone -> abort the upstream request so it
  // cannot outlive the plugin host. Attach BEFORE reading the request: a parent that wrote the
  // whole request and died during child boot leaves data + EOF in the pipe, and on POSIX both
  // are read in the same turn, so listeners attached after the await would never see the 'end'.
  const ac = new AbortController()
  let finished = false
  const onParentGone = () => { if (!finished) { try { ac.abort() } catch {} } }
  stdin.on("end", onParentGone)
  stdin.on("close", onParentGone)
  stdin.on("error", onParentGone)
  const { meta, body } = await readRequest(stdin)
  // readRequest removed only its own listeners; if the pipe already ended (data + EOF buffered
  // together) the 'end' event may already have fired before the listeners could observe it.
  if (stdin.readableEnded || stdin.destroyed) onParentGone()
  stdin.resume()
  const headers = new Headers()
  for (const pair of meta.headers || []) headers.append(pair[0], pair[1])
  const method = String(meta.method || "GET").toUpperCase()
  const init = { method, headers, signal: ac.signal }
  if (meta.redirect === "follow" || meta.redirect === "error" || meta.redirect === "manual") init.redirect = meta.redirect
  if (meta.hasBody) init.body = body
  const response = await fetch(meta.url, init)
  // Mirror undici's own decode decision: it decodes only when the method is not HEAD/CONNECT,
  // the status carries a body, and EVERY raw comma segment (empty ones included) is a known
  // coding — an unknown or empty segment clears its decoder chain and the body stays raw.
  const codings = String(response.headers.get("content-encoding") || "").split(",").map((s) => s.trim().toLowerCase())
  const decoded = response.body != null && method !== "HEAD" && method !== "CONNECT" &&
    !NULL_BODY_STATUS.has(response.status) && codings.length > 0 && codings.every((c) => c !== "" && DECODED.has(c))
  const outHeaders = []
  for (const [name, value] of response.headers) outHeaders.push([name, value])
  const headerLine = JSON.stringify({ status: response.status, statusText: response.statusText, headers: outHeaders, decoded }) + "\n"
  // Once the body source is exhausted, release the liveness channel and write the completion
  // marker to stderr: the parent closes the stream cleanly only on exit 0 + this marker, so a
  // child that exits 0 with a half-written body still surfaces as an error.
  const releaseStdin = () => {
    finished = true
    stdin.off("end", onParentGone)
    stdin.off("close", onParentGone)
    stdin.off("error", onParentGone)
    try { stdin.pause(); stdin.destroy() } catch {}
  }
  const markDone = () => { try { writeSync(2, DONE_MARKER) } catch {} }
  if (response.body) {
    process.stdout.write(headerLine)
    const out = Readable.fromWeb(response.body)
    out.on("error", exitWith)
    out.on("end", () => { releaseStdin(); markDone() })
    out.pipe(process.stdout) // ends stdout; pending writes flush before the process exits
  } else {
    // No body: write the header line, then complete once it has been flushed to the pipe.
    process.stdout.write(headerLine, () => { releaseStdin(); markDone() })
  }
}

main().catch(exitWith)
