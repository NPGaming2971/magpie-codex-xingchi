// Chat Completions response synthesis shared by both transports: the leg protocol (pre-200
// gate, honest failure, abort, stream pump or JSON wait, in-band fail), the SSE frame writer
// and the non-streaming JSON completion.
import { errType, errorResponse, cancelled, appServerFailure } from "./failure.mjs"

export function mapUsage(u) {
  if (!u) return undefined
  // Responses-API semantics: output_tokens ALREADY INCLUDES reasoning_output_tokens.
  const p = u.input_tokens | 0, c = u.cached_input_tokens | 0, o = u.output_tokens | 0
  return {
    prompt_tokens: p, completion_tokens: o, total_tokens: p + o,
    prompt_tokens_details: { cached_tokens: c },
    completion_tokens_details: { reasoning_tokens: u.reasoning_output_tokens | 0 },
  }
}

export function chunkText(text, n = 4000) {
  if (!text) return [""]
  const out = []
  for (let i = 0; i < text.length; i += n) out.push(text.slice(i, i + n))
  return out
}

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`

// One-shot gate: the first open() wins; with ms > 0 a timeout opens it as { kind: "timeout" }.
export function createGate(ms) {
  let settle
  let done = false
  let timer = null
  const promise = new Promise((r) => { settle = r })
  const open = (v) => {
    if (done) return
    done = true
    if (timer) { clearTimeout(timer); timer = null }
    settle(v)
  }
  if (ms > 0) {
    timer = setTimeout(() => open({ kind: "timeout" }), ms)
    timer.unref?.()
  }
  return { promise, open }
}

// Queued SSE writer: frames may be produced before the stream is subscribed; they queue in `out`
// until start() runs. `null` in the queue is the close sentinel.
export function createSseWriter({ id, model }) {
  const enc = new TextEncoder()
  const out = []
  let ctrl = null, keepalive = null, closed = false
  const meta = (o) => ({ id, object: "chat.completion.chunk", model, created: Math.floor(Date.now() / 1000), ...o })
  const flush = () => {
    while (ctrl && out.length) {
      const s = out.shift()
      if (s === null) { try { ctrl.close() } catch {}; ctrl = null; break }
      try { ctrl.enqueue(enc.encode(s)) } catch {}
    }
  }
  const push = (line) => { out.push(line); flush() }
  const stream = new ReadableStream({
    start(c) {
      ctrl = c; flush()
      keepalive = setInterval(() => { try { c.enqueue(enc.encode(": keepalive\n\n")) } catch { clearInterval(keepalive) } }, 5000)
      keepalive.unref?.()
    },
    cancel() { if (keepalive) clearInterval(keepalive); closed = true },
  })
  return {
    response: new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-magpie-sign-in": "kept" } }),
    role() { push(sse(meta({ choices: [{ index: 0, delta: { role: "assistant" } }] }))) },
    reasoning(text) { if (text) push(sse(meta({ choices: [{ index: 0, delta: { reasoning_content: text } }] }))) },
    content(text) { if (text) push(sse(meta({ choices: [{ index: 0, delta: { content: text } }] }))) },
    toolCalls(snapshot, usage) {
      snapshot.forEach((pc, i) => push(sse(meta({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: pc.tcId, type: "function", function: { name: pc.name, arguments: pc.argumentsJson } }] } }] }))))
      push(sse(meta({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], ...(usage ? { usage } : {}) })))
    },
    stop(usage) { push(sse(meta({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], ...(usage ? { usage } : {}) }))) },
    // In-band failure = standalone `data: {"error":…}` frame with NO choices, then [DONE]
    // (OpenAI stream-error shape; @ai-sdk/openai-compatible reads chunk.error).
    fail(f) { push(sse({ error: { message: f.message, type: errType(f.status, f.signIn), code: String(f.status) } })) },
    done() { push("data: [DONE]\n\n"); if (keepalive) clearInterval(keepalive); out.push(null); flush(); closed = true },
    get isClosed() { return closed },
  }
}

// Non-streaming chat.completion. `toolCalls` (Chat shape [{id,type,function:{name,arguments}}])
// switches the finish reason to tool_calls; `reasoning` becomes message.reasoning_content.
export function jsonCompletion({ id, model, content, reasoning = "", toolCalls = null, usage = null }) {
  const msg = { role: "assistant", content: toolCalls ? (content || null) : (content ?? "") }
  if (reasoning.trim()) msg.reasoning_content = reasoning
  if (toolCalls) msg.tool_calls = toolCalls
  const u = mapUsage(usage)
  return new Response(JSON.stringify({
    object: "chat.completion",
    id,
    model,
    created: Math.floor(Date.now() / 1000),
    choices: [{ index: 0, message: msg, finish_reason: toolCalls ? "tool_calls" : "stop" }],
    ...(u ? { usage: u } : {}),
  }), { status: 200, headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" } })
}

export function newCompletionId() {
  return `chatcmpl-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`
}

// Leg protocol: one leg -> one Chat Completions response. The transport supplies a leg source:
//   subscribe(onItem) -> unsubscribe   delivers normalized items:
//     { t: "content", text }               assistant text delta (opens the pre-200 gate)
//     { t: "reasoning", text }             reasoning delta (never opens the gate)
//     { t: "toolCalls", snapshot, usage }  parked calls the leg waits on (the turn stays open)
//     { t: "terminal", kind: "completed", usage }
//     { t: "terminal", kind: "failed", failure }   failure already classified by the adapter
//     { t: "terminal", kind: "aborted" }
//   abort()                            client abort (T3: interrupt the turn; T2: the signal already did)
// The gate opens on the first decisive item (or after gateMs). A failure before any content
// keeps an honest HTTP status; after commit everything is in-band (stream error frame or JSON).
export async function respondLeg({ source, id, model, wantStream, gateMs = 0, signal }) {
  let accText = ""
  let accReasoning = ""
  let parked = null
  let terminal = null
  let aborted = false
  const gate = createGate(gateMs)
  const listeners = new Set()
  const notify = (it) => { for (const l of [...listeners]) { try { l(it) } catch {} } }
  const onItem = (it) => {
    if (it.t === "content") { if (it.text) accText += it.text; gate.open({ kind: "content" }) }
    else if (it.t === "reasoning") { if (it.text) accReasoning += it.text }
    else if (it.t === "toolCalls") { parked = it; gate.open({ kind: "toolCalls" }) }
    else if (it.t === "terminal") { terminal = it; gate.open({ kind: "terminal" }) }
    notify(it)
  }
  const onAbort = () => { aborted = true; gate.open({ kind: "aborted" }); notify({ t: "aborted" }) }
  let off = () => {}
  const cleanup = () => { try { off() } catch {}; listeners.clear(); if (signal) { try { signal.removeEventListener("abort", onAbort) } catch {} } }
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true }) }
  // subscribe drains whatever the source buffered synchronously, which can open the gate here;
  // the gate timer (when armed) must survive until then — gate.open clears it.
  off = source.subscribe(onItem) ?? (() => {})

  let first = await gate.promise
  // A burst is delivered synchronously: a decisive item can land right behind the gate opener
  // before this await resumes. Normalize from the latest observed state so it is not lost.
  if (first.kind === "content" || first.kind === "timeout") {
    if (terminal) first = { kind: "terminal" }
    else if (aborted) first = { kind: "aborted" }
    else if (parked) first = { kind: "toolCalls" }
  }
  // Honest pre-200 failure: a leg that failed before any content keeps its real HTTP status.
  if (first.kind === "terminal" && terminal.kind === "failed" && !accText) {
    cleanup()
    return errorResponse(terminal.failure)
  }
  if (first.kind === "aborted" || (first.kind === "terminal" && terminal.kind === "aborted")) {
    cleanup()
    source.abort()
    return cancelled()
  }

  if (!wantStream) {
    const legState = () => terminal ? { kind: "terminal" } : aborted ? { kind: "aborted" } : parked ? { kind: "toolCalls" } : null
    // Register-then-check: an item emitted between the previous check and the registration can
    // never be missed (no lost-wakeup hang).
    const waitLeg = () => new Promise((resolve) => {
      const cb = () => { const s = legState(); if (s) { listeners.delete(cb); resolve(s) } }
      listeners.add(cb)
      const s = legState()
      if (s) { listeners.delete(cb); resolve(s) }
    })
    let guard = 0
    while (first.kind === "content" || first.kind === "timeout") {
      first = await waitLeg()
      if (++guard > 100000) { terminal = { t: "terminal", kind: "failed", failure: appServerFailure({ kind: "timeout" }) }; first = { kind: "terminal" }; break }
    }
    if (first.kind === "toolCalls") {
      cleanup()
      return jsonCompletion({
        id, model, content: accText || null, reasoning: accReasoning,
        toolCalls: parked.snapshot.map((pc) => ({ id: pc.tcId, type: "function", function: { name: pc.name, arguments: pc.argumentsJson } })),
        usage: parked.usage ?? null,
      })
    }
    cleanup()
    if (first.kind === "aborted" || terminal?.kind === "aborted") { source.abort(); return cancelled() }
    if (terminal.kind === "failed") return errorResponse(terminal.failure)
    return jsonCompletion({ id, model, content: accText, reasoning: accReasoning, usage: terminal.usage ?? null })
  }

  // ---- stream ----
  const w = createSseWriter({ id, model })
  w.role()
  if (accReasoning) w.reasoning(accReasoning) // pre-gate reasoning bursted once; the pump emits only NEW deltas
  if (accText) w.content(accText) // events that fired before/at gate-open are replayed once; the pump emits only NEW deltas
  const pump = (it) => {
    if (w.isClosed) return
    if (it.t === "content") { for (const piece of chunkText(it.text)) w.content(piece) }
    else if (it.t === "reasoning") { if (it.text) w.reasoning(it.text) }
    else if (it.t === "toolCalls") { w.toolCalls(it.snapshot, mapUsage(it.usage)); w.done(); cleanup() }
    else if (it.t === "terminal") {
      if (it.kind === "completed") w.stop(mapUsage(it.usage) ?? null)
      else if (it.kind === "failed") w.fail(it.failure)
      w.done(); cleanup()
    } else if (it.t === "aborted") { source.abort(); w.done(); cleanup() }
  }
  if (first.kind === "toolCalls") { w.toolCalls(parked.snapshot, mapUsage(parked.usage)); w.done(); cleanup(); return w.response }
  if (first.kind === "terminal") {
    if (terminal.kind === "completed") w.stop(mapUsage(terminal.usage) ?? null)
    else if (terminal.kind === "failed") w.fail(terminal.failure)
    w.done(); cleanup(); return w.response
  }
  listeners.add(pump)
  return w.response
}
