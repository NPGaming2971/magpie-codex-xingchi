// Loopback pass-through proxy for one pooled `codex app-server` process (T3).
//
// Why it exists: codex's config has NO keys for temperature, max_output_tokens or tool_choice
// (verified on 0.180.0 via `codex -c <k>=... debug models --bundled`), so those OpenAI Chat
// parameters can only reach the relay if something adjusts the /responses JSON body codex
// builds. codex's `session-id` header and `prompt_cache_key` body field both equal the thread
// id, so per-thread overrides are exact even with concurrent turns on one process.
//
// Identity discipline (xingchi crackdown: never spoof or drop genuine codex fields):
// - It NEVER touches, renames or synthesizes identity headers: user-agent, originator,
//   session-id, x-client-request-id, x-codex-turn-metadata, client_metadata, authorization
//   all pass straight through from codex to the relay.
// - It NEVER removes or rewrites codex's own `input` items, `tools`, `instructions` or
//   `prompt_cache_key`. The ONLY input change permitted is additive `extraInputParts`
//   (native Responses `input_audio` items for audio formats codex's client-side format filter
//   would otherwise replace with "audio content omitted"), appended to the last user message.
// - It ONLY rewrites whitelisted sampling/tool-choice fields (temperature, top_p,
//   max_output_tokens, tool_choice, parallel_tool_calls, verbosity -> text.verbosity,
//   reasoning_summary -> reasoning.summary, reasoning_effort -> reasoning.effort,
//   extraInputParts) on /responses POSTs when an override is registered for that threadId,
//   and re-serializes the JSON body.
// - Binds 127.0.0.1 only (ephemeral port), forwards to the pre-configured relay URL from cfg,
//   never to an arbitrary target.
// - Upstream requests go through the fetchImpl handed to startLoopProxy. The transports pass
//   the plugin's relay hop fetch: the host fetchImpl (Magpie's patched global fetch, so the host
//   applies the provider's proxy) or, when the Node transport is enabled, a Node child that
//   performs the same request with Node's TLS stack (xingchi rejects Bun's TLS fingerprint).
//   Either way request headers pass through verbatim and only the response body is streamed back.
import http from "node:http"

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade"])

function writeChunk(res, chunk) {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false)
  if (res.write(chunk)) return Promise.resolve(true)
  return new Promise((resolve) => {
    const done = (ok) => { res.off("drain", onDrain); res.off("close", onClose); resolve(ok) }
    const onDrain = () => done(true)
    const onClose = () => done(false)
    res.on("drain", onDrain)
    res.on("close", onClose)
  })
}

export function applyOverrides(payload, ov) {
  const next = { ...payload }
  if (!ov) return next
  if (ov.temperature !== undefined) next.temperature = ov.temperature
  if (ov.top_p !== undefined) next.top_p = ov.top_p
  if (ov.max_output_tokens !== undefined) next.max_output_tokens = ov.max_output_tokens
  if (ov.tool_choice !== undefined) next.tool_choice = ov.tool_choice
  if (ov.parallel_tool_calls !== undefined) next.parallel_tool_calls = ov.parallel_tool_calls
  if (ov.reasoning_effort !== undefined && ov.reasoning_effort !== null) {
    const cur = next.reasoning && typeof next.reasoning === "object" ? next.reasoning : {}
    next.reasoning = { ...cur, effort: ov.reasoning_effort }
  }
  if (ov.reasoning_summary !== undefined && ov.reasoning_summary !== null) {
    const cur = { ...(next.reasoning && typeof next.reasoning === "object" ? next.reasoning : {}) }
    // Responses wire accepts summary: "auto"|"concise"|"detailed"; codex omits the field for "none".
    const rs = String(ov.reasoning_summary).toLowerCase()
    if (!rs || rs === "none") delete cur.summary
    else cur.summary = rs
    if (Object.keys(cur).length) next.reasoning = cur
    else delete next.reasoning
  }
  if (ov.verbosity !== undefined && ov.verbosity !== null && ov.verbosity !== "") {
    // Measured on codex 0.180.0: verbosity lives at body.text.verbosity (Responses `text` object).
    const cur = next.text && typeof next.text === "object" ? next.text : {}
    next.text = { ...cur, verbosity: String(ov.verbosity) }
  }
  return next
}

// Append native Responses input parts to the last user message's content (or a new trailing user
// message when none exists). Pure function, exported for tests and one-shot queues.
export function appendExtraInputParts(payload, extraParts) {
  if (!Array.isArray(extraParts) || !extraParts.length) return payload
  const parts = extraParts.filter((x) => x && typeof x === "object" && typeof x.type === "string")
  if (!parts.length) return payload
  const next = { ...payload }
  const input = Array.isArray(next.input) ? next.input.slice() : []
  const normItem = (x) => { try { return JSON.stringify(x) } catch { return "" } }
  // Prefer appending into the last user message, UNLESS the request ends on tool outputs
  // (function_call_output): then place the parts in a trailing user message right after the tool
  // results so ordering matches the tool leg the model is answering.
  const lastItem = input[input.length - 1]
  const endsOnToolOut = lastItem && (lastItem.type === "function_call_output" || lastItem.type === "custom_tool_call_output")
  let lastUserIdx = -1
  if (!endsOnToolOut) {
    for (let i = input.length - 1; i >= 0; i--) {
      const it = input[i]
      if (it && (it.role === "user" || it.type === "user")) { lastUserIdx = i; break }
    }
  }
  if (lastUserIdx >= 0) {
    const msg = { ...input[lastUserIdx] }
    const curContent = Array.isArray(msg.content) ? msg.content.slice() : (typeof msg.content === "string" && msg.content ? [{ type: "input_text", text: msg.content }] : [])
    for (const p of parts) if (!curContent.some((c) => normItem(c) === normItem(p))) curContent.push(p)
    msg.content = curContent
    input[lastUserIdx] = msg
  } else {
    input.push({ role: "user", content: parts.slice() })
  }
  next.input = input
  return next
}

export function startLoopProxy({ relayUrl, fetchImpl = globalThis.fetch }) {
  const target = new URL(String(relayUrl))
  if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("loopproxy: unsupported relay protocol " + target.protocol)
  if (typeof fetchImpl !== "function") throw new Error("loopproxy: fetchImpl is not a function")
  const overrides = new Map() // threadId -> override object | null
  let defaultOverride = null
  // One-shot extra native parts per thread (drained on the NEXT /responses POST for that thread).
  const pendingExtraParts = new Map() // threadId -> native Responses content items[]
  let defaultExtraParts = []
  const callsByThread = new Map() // threadId -> number of forwarded /responses POSTs (model turns sent)
  const usageByThread = new Map() // threadId -> [{input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, ...}] per completed model call
  const pushUsage = (threadKey, u) => {
    if (!threadKey || !u || typeof u !== "object") return
    const arr = usageByThread.get(threadKey) || []
    arr.push({
      inputTokens: Number(u.input_tokens) || 0,
      cachedInputTokens: Number(u.input_tokens_details?.cached_tokens ?? u.cached_input_tokens) || 0,
      cacheWriteInputTokens: Number(u.cache_write_input_tokens ?? u.cache_creation_input_tokens) || 0,
      outputTokens: Number(u.output_tokens) || 0,
      reasoningOutputTokens: Number(u.output_tokens_details?.reasoning_tokens ?? u.reasoning_output_tokens) || 0,
      totalTokens: Number(u.total_tokens) || 0,
    })
    usageByThread.set(threadKey, arr)
  }
  // Incrementally scan an SSE or JSON response body without buffering the stream for the client.
  function makeUsageScanner(threadKey, isSse) {
    let carry = "", raw = ""
    const scanJson = (txt) => {
      try {
        const j = JSON.parse(txt)
        if (j?.type === "response.completed" && j.response?.usage) pushUsage(threadKey, j.response.usage)
        else if (j?.object === "response" && j?.usage) pushUsage(threadKey, j.usage)
        else if (j?.response?.usage) pushUsage(threadKey, j.response.usage)
      } catch {}
    }
    return {
      feed(chunk) {
        const s = chunk.toString("utf8")
        if (isSse) {
          carry += s
          if (carry.length > 8 * 1024 * 1024) carry = carry.slice(-1024 * 1024)
          let nl
          while ((nl = carry.indexOf("\n")) >= 0) {
            const line = carry.slice(0, nl).trim()
            carry = carry.slice(nl + 1)
            if (!line.startsWith("data:")) continue
            const d = line.slice(5).trim()
            if (!d || d === "[DONE]" || d.length > 4 * 1024 * 1024) continue
            // Cheap pre-filter: usage events are rare compared to delta spam.
            if (d.includes("response.completed") || d.includes('"usage"')) scanJson(d)
          }
        } else {
          raw += s
          if (raw.length > 8 * 1024 * 1024) raw = raw.slice(-4 * 1024 * 1024)
        }
      },
      end() { if (!isSse && raw) scanJson(raw); else if (carry.trim().startsWith("data:")) scanJson(carry.trim().slice(5).trim()) },
    }
  }
  let closed = false
  const sockets = new Set()

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("error", () => {})
    req.on("end", async () => {
      if (closed) { res.writeHead(503); res.end(); return }
      let bodyBuf = Buffer.concat(chunks)
      const headers = {}
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase()
        if (!HOP_BY_HOP.has(lk) && lk !== "host" && lk !== "content-length") headers[k] = v
      }
      let threadKey = ""
      // Apply per-thread overrides only on JSON /responses POSTs.
      if (req.method === "POST" && /\/responses\b/.test(req.url || "") && bodyBuf.length) {
        try {
          const text = bodyBuf.toString("utf8")
          const json = JSON.parse(text)
          threadKey = String(req.headers["session-id"] || json.prompt_cache_key || json.client_metadata?.thread_id || "")
          if (threadKey) callsByThread.set(threadKey, (callsByThread.get(threadKey) || 0) + 1)
          const ov = (threadKey ? overrides.get(threadKey) : undefined) || defaultOverride
          let jsonOut = json
          if (ov && Object.keys(ov).length) jsonOut = applyOverrides(jsonOut, ov)
          const extras = threadKey && pendingExtraParts.get(threadKey)
          if (extras && extras.length) {
            jsonOut = appendExtraInputParts(jsonOut, extras)
            pendingExtraParts.delete(threadKey)
          } else if (defaultExtraParts.length) {
            jsonOut = appendExtraInputParts(jsonOut, defaultExtraParts)
            defaultExtraParts = []
          }
          if (jsonOut !== json) bodyBuf = Buffer.from(JSON.stringify(jsonOut), "utf8")
          else bodyBuf = Buffer.from(text, "utf8") // exact bytes
        } catch { /* non-JSON body: forward unchanged */ }
      }
      // The URL handed to codex as base_url is `http://127.0.0.1:<port><target.pathname>`,
      // so codex's request path (e.g. /v1/responses) is already the upstream path.
      const basePrefix = target.pathname.replace(/\/+$/, "")
      let path = req.url || "/"
      if (!basePrefix) path = path
      else if (!path.startsWith(basePrefix)) path = basePrefix + (path.startsWith("/") ? path : "/" + path)
      const ctrl = new AbortController()
      res.on("close", () => { if (!res.writableEnded) ctrl.abort() })
      const hasBody = req.method !== "GET" && req.method !== "HEAD" && bodyBuf.length > 0
      let upRes
      try {
        upRes = await fetchImpl(target.origin + path, {
          method: req.method, headers, body: hasBody ? bodyBuf : undefined, redirect: "manual", signal: ctrl.signal,
        })
      } catch (e) {
        if (ctrl.signal.aborted) return
        if (!res.headersSent) { res.writeHead(502, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: `loop proxy upstream error: ${String(e?.message || e).slice(0, 200)}`, type: "provider_error" } })) }
        else { try { res.destroy() } catch {} }
        return
      }
      if (res.writableEnded || res.destroyed) { try { await upRes.body?.cancel() } catch {} ; return }
      const rh = {}
      for (const [k, v] of upRes.headers) { if (!HOP_BY_HOP.has(k.toLowerCase())) rh[k] = v }
      res.writeHead(upRes.status || 502, rh)
      const isSse = String(upRes.headers.get("content-type") || "").includes("text/event-stream")
      const scanner = threadKey && upRes.status === 200 ? makeUsageScanner(threadKey, isSse) : null
      try {
        const reader = upRes.body?.getReader()
        if (reader) {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value || !value.length) continue
            if (scanner) { try { scanner.feed(Buffer.from(value)) } catch {} }
            if (!(await writeChunk(res, value))) { try { await reader.cancel() } catch {} ; break }
          }
        }
        if (scanner) { try { scanner.end() } catch {} }
        if (!res.destroyed) res.end()
      } catch {
        try { res.destroy() } catch {}
      }
    })
  })
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)) })
  server.on("clientError", (_e, sock) => { try { sock.destroy() } catch {} })

  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      // codex appends "/responses" to base_url, which must therefore include "/v1".
      const basePath = (target.pathname.replace(/\/+$/, "")) || "/v1"
      resolve({
        url: `http://127.0.0.1:${port}${basePath}`,
        setOverride(threadId, ov) { if (threadId) { if (ov && Object.keys(ov).length) overrides.set(threadId, ov); else overrides.delete(threadId) } },
        setDefaultOverride(ov) { defaultOverride = ov && Object.keys(ov).length ? ov : null },
        queueExtraInputParts(threadId, parts) {
          const arr = Array.isArray(parts) ? parts.filter(Boolean) : []
          if (!arr.length) return
          if (!threadId) { defaultExtraParts = defaultExtraParts.concat(arr); return }
          pendingExtraParts.set(threadId, (pendingExtraParts.get(threadId) || []).concat(arr))
        },
        // End-of-turn cleanup: forget every per-thread trace (override, queued extra parts,
        // forwarded call count, recorded call usages) so a pooled process accumulates nothing.
        dropThread(threadId) {
          if (!threadId) return
          overrides.delete(threadId)
          pendingExtraParts.delete(threadId)
          callsByThread.delete(threadId)
          usageByThread.delete(threadId)
        },
        getOverride: (threadId) => overrides.get(threadId),
        modelCallsFor: (threadId) => callsByThread.get(threadId) || 0,
        callUsagesFor: (threadId) => (usageByThread.get(threadId) || []).slice(),
        close() {
          if (closed) return
          closed = true
          overrides.clear()
          pendingExtraParts.clear()
          callsByThread.clear()
          usageByThread.clear()
          try { server.close() } catch {}
          try { server.closeAllConnections?.() } catch {}
          for (const s of sockets) { try { s.destroy() } catch {} }
          sockets.clear()
        },
      })
    })
  })
}
