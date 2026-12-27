// Leg protocol (pass 3 interface): respondLeg over a scripted leg source, the T3 turn-handle
// adapter (turnLegSource) and the T2 exec-events adapter (execLegSource). Offline: in-process
// scripted sources, a fake turn handle, and the fake codex binary.
import { test } from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { mkdtempSync, rmSync } from "node:fs"
import { respondLeg, newCompletionId } from "../lib/responder.mjs"
import { turnLegSource } from "../lib/t3-transport.mjs"
import { execLegSource } from "../lib/exec-transport.mjs"
import { childEnv } from "../lib/codex-home.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const FAKE = path.join(here, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex.mjs")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function readSse(res) {
  const text = await res.text()
  const events = []
  for (const line of text.split("\n")) {
    const t = line.trim()
    if (!t || t.startsWith(":")) continue
    if (t === "data: [DONE]") { events.push("[DONE]"); continue }
    if (t.startsWith("data: ")) { try { events.push(JSON.parse(t.slice(6))) } catch {} }
  }
  return events
}
const isDone = (e) => e === "[DONE]"
const contentOf = (evs) => evs.filter((e) => !isDone(e) && e.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content).join("")
const reasoningOf = (evs) => evs.filter((e) => !isDone(e) && e.choices?.[0]?.delta?.reasoning_content).map((e) => e.choices[0].delta.reasoning_content).join("")
const toolCallsOf = (evs) => evs.filter((e) => !isDone(e) && e.choices?.[0]?.delta?.tool_calls).flatMap((e) => e.choices[0].delta.tool_calls)
const finishOf = (evs) => evs.find((e) => !isDone(e) && e.choices?.[0]?.finish_reason)
const errorOf = (evs) => evs.find((e) => !isDone(e) && e.error)?.error

// Scripted leg source: items passed to the constructor are delivered as a synchronous burst at
// subscribe; push() delivers later items. Records abort()/unsubscribe calls.
function scriptedSource(initial = []) {
  let sink = null
  const calls = { aborts: 0, unsubs: 0 }
  return {
    calls,
    push(it) { sink?.(it) },
    subscribe(cb) {
      sink = cb
      for (const it of initial) cb(it)
      return () => { calls.unsubs++; if (sink === cb) sink = null }
    },
    abort() { calls.aborts++ },
  }
}

// ---------------------------------------------------------------------------------------------
// respondLeg: one leg -> one Chat Completions response.

test("respondLeg: stream — content opens the gate; a terminal in the same burst is not lost", async () => {
  const usage = { input_tokens: 5, cached_input_tokens: 1, output_tokens: 2, reasoning_output_tokens: 0 }
  const src = scriptedSource([
    { t: "content", text: "Hel" },
    { t: "content", text: "lo" },
    { t: "terminal", kind: "completed", usage },
  ])
  const res = await respondLeg({ source: src, id: "chatcmpl-t1", model: "m", wantStream: true, gateMs: 5000 })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const evs = await readSse(res)
  assert.equal(evs[0].choices[0].delta.role, "assistant")
  assert.equal(contentOf(evs), "Hello")
  const fin = finishOf(evs)
  assert.equal(fin.choices[0].finish_reason, "stop")
  assert.deepEqual(fin.usage, {
    prompt_tokens: 5, completion_tokens: 2, total_tokens: 7,
    prompt_tokens_details: { cached_tokens: 1 }, completion_tokens_details: { reasoning_tokens: 0 },
  })
  assert.equal(isDone(evs.at(-1)), true)
  assert.equal(src.calls.unsubs, 1)
})

test("respondLeg: stream pump emits late deltas and chunks long text", async () => {
  const src = scriptedSource()
  const p = respondLeg({ source: src, id: "chatcmpl-t2", model: "m", wantStream: true, gateMs: 5000 })
  src.push({ t: "content", text: "Hel" })
  const res = await p
  src.push({ t: "content", text: "lo" })
  src.push({ t: "content", text: "Z".repeat(9000) })
  src.push({ t: "terminal", kind: "completed", usage: null })
  const evs = await readSse(res)
  assert.equal(contentOf(evs), "Hello" + "Z".repeat(9000))
  const zChunks = evs.filter((e) => !isDone(e) && e.choices?.[0]?.delta?.content?.startsWith("Z")).map((e) => e.choices[0].delta.content.length)
  assert.deepEqual(zChunks, [4000, 4000, 1000])
  const fin = finishOf(evs)
  assert.equal(fin.choices[0].finish_reason, "stop")
  assert.equal("usage" in fin, false)
  assert.equal(isDone(evs.at(-1)), true)
})

test("respondLeg: JSON waits for the terminal and returns content, reasoning and usage", async () => {
  const src = scriptedSource([
    { t: "reasoning", text: "plan" },
    { t: "content", text: "Hi" },
    { t: "terminal", kind: "completed", usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } },
  ])
  const res = await respondLeg({ source: src, id: "chatcmpl-t3", model: "m", wantStream: false, gateMs: 5000 })
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.object, "chat.completion")
  assert.equal(j.id, "chatcmpl-t3")
  assert.equal(j.model, "m")
  assert.equal(j.choices[0].message.content, "Hi")
  assert.equal(j.choices[0].message.reasoning_content, "plan")
  assert.equal(j.choices[0].finish_reason, "stop")
  assert.equal(j.usage.prompt_tokens, 3)
  assert.equal(j.usage.completion_tokens, 4)
  assert.equal(j.usage.total_tokens, 7)
})

test("respondLeg: JSON waits for the terminal after content (register-then-check)", async () => {
  const src = scriptedSource()
  const p = respondLeg({ source: src, id: "chatcmpl-t4", model: "m", wantStream: false, gateMs: 0 })
  src.push({ t: "content", text: "Hel" })
  await sleep(20)
  src.push({ t: "content", text: "lo" })
  await sleep(20)
  src.push({ t: "terminal", kind: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } })
  const j = await (await p).json()
  assert.equal(j.choices[0].message.content, "Hello")
  assert.equal(j.usage.total_tokens, 2)
})

test("respondLeg: reasoning never opens the gate; pre-gate reasoning is replayed once", async () => {
  const src = scriptedSource()
  const p = respondLeg({ source: src, id: "chatcmpl-t5", model: "m", wantStream: true, gateMs: 0 })
  let settled = false
  p.then(() => { settled = true })
  src.push({ t: "reasoning", text: "think " })
  await sleep(30)
  assert.equal(settled, false, "reasoning alone never opens the gate")
  src.push({ t: "reasoning", text: "more" })
  src.push({ t: "content", text: "answer" })
  const res = await p
  assert.equal(res.status, 200)
  src.push({ t: "terminal", kind: "completed", usage: null })
  const evs = await readSse(res)
  assert.equal(reasoningOf(evs), "think more")
  assert.equal(contentOf(evs), "answer")
  assert.equal(finishOf(evs).choices[0].finish_reason, "stop")
  assert.equal(isDone(evs.at(-1)), true)
})

test("respondLeg: a failure before any content keeps its honest HTTP status", async () => {
  const failure = { status: 429, signIn: "kept", message: "rate limited" }
  for (const wantStream of [true, false]) {
    const src = scriptedSource([{ t: "terminal", kind: "failed", failure }])
    const res = await respondLeg({ source: src, id: "chatcmpl-t6", model: "m", wantStream, gateMs: 5000 })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("retry-after"), "30")
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    const j = await res.json()
    assert.equal(j.error.message, "rate limited")
    assert.equal(j.error.type, "rate_limit_error")
    assert.equal(j.error.code, "429")
  }
  const r503 = await respondLeg({ source: scriptedSource([{ t: "terminal", kind: "failed", failure: { status: 503, signIn: "kept", message: "boom" } }]), id: "x", model: "m", wantStream: true, gateMs: 5000 })
  assert.equal(r503.status, 503)
  assert.equal(r503.headers.get("x-should-retry"), "false")
  const r400 = await respondLeg({ source: scriptedSource([{ t: "terminal", kind: "failed", failure: { status: 400, signIn: "kept", message: "bad" } }]), id: "x", model: "m", wantStream: false, gateMs: 5000 })
  assert.equal(r400.status, 400)
  assert.equal(r400.headers.get("x-magpie-no-retry"), "true")
  const r401 = await respondLeg({ source: scriptedSource([{ t: "terminal", kind: "failed", failure: { status: 401, signIn: "expired", message: "expired" } }]), id: "x", model: "m", wantStream: false, gateMs: 5000 })
  assert.equal(r401.status, 401)
  assert.equal(r401.headers.get("x-magpie-sign-in"), "expired")
  assert.equal((await r401.json()).error.type, "authentication_error")
})

test("respondLeg: a failure after content is in-band in a stream; JSON keeps the honest status", async () => {
  const failure = { status: 429, signIn: "kept", message: "quota exceeded" }
  const src = scriptedSource([
    { t: "content", text: "PARTIAL " },
    { t: "terminal", kind: "failed", failure },
  ])
  const res = await respondLeg({ source: src, id: "chatcmpl-t7", model: "m", wantStream: true, gateMs: 5000 })
  assert.equal(res.status, 200)
  const evs = await readSse(res)
  assert.equal(contentOf(evs), "PARTIAL ")
  assert.equal(finishOf(evs), undefined, "no finish_reason on an in-band failure")
  assert.deepEqual(errorOf(evs), { message: "quota exceeded", type: "rate_limit_error", code: "429" })
  assert.equal(isDone(evs.at(-1)), true)

  const jres = await respondLeg({ source: scriptedSource([{ t: "content", text: "PARTIAL " }, { t: "terminal", kind: "failed", failure }]), id: "chatcmpl-t7b", model: "m", wantStream: false, gateMs: 5000 })
  assert.equal(jres.status, 429)
  assert.equal((await jres.json()).error.message, "quota exceeded")
})

test("respondLeg: gate timeout commits 200; a late failure arrives in-band", async () => {
  const src = scriptedSource()
  const res = await respondLeg({ source: src, id: "chatcmpl-t8", model: "m", wantStream: true, gateMs: 30 })
  assert.equal(res.status, 200)
  src.push({ t: "terminal", kind: "failed", failure: { status: 503, signIn: "kept", message: "late boom" } })
  const evs = await readSse(res)
  assert.equal(evs[0].choices[0].delta.role, "assistant")
  assert.deepEqual(errorOf(evs), { message: "late boom", type: "provider_error", code: "503" })
  assert.equal(isDone(evs.at(-1)), true)

  // Non-stream never commits early: it waits for the terminal and reports the honest status.
  const src2 = scriptedSource()
  const p2 = respondLeg({ source: src2, id: "chatcmpl-t8b", model: "m", wantStream: false, gateMs: 30 })
  await sleep(60)
  src2.push({ t: "terminal", kind: "failed", failure: { status: 503, signIn: "kept", message: "late boom" } })
  assert.equal((await p2).status, 503)
})

test("respondLeg: abort before the gate returns 499 and aborts the source; after commit it closes the stream", async () => {
  const ac = new AbortController()
  const src = scriptedSource()
  const p = respondLeg({ source: src, id: "chatcmpl-t9", model: "m", wantStream: true, gateMs: 5000, signal: ac.signal })
  ac.abort()
  const res = await p
  assert.equal(res.status, 499)
  assert.equal((await res.json()).error.message, "Cancelled.")
  assert.equal(src.calls.aborts, 1)
  assert.equal(src.calls.unsubs, 1)

  const src2 = scriptedSource()
  const res2 = await respondLeg({ source: src2, id: "x", model: "m", wantStream: false, gateMs: 5000, signal: AbortSignal.abort() })
  assert.equal(res2.status, 499)
  assert.equal(src2.calls.aborts, 1)

  const src3 = scriptedSource([{ t: "terminal", kind: "aborted" }])
  const res3 = await respondLeg({ source: src3, id: "x", model: "m", wantStream: true, gateMs: 5000 })
  assert.equal(res3.status, 499)
  assert.equal(src3.calls.aborts, 1)

  const ac4 = new AbortController()
  const src4 = scriptedSource()
  const p4 = respondLeg({ source: src4, id: "chatcmpl-t9d", model: "m", wantStream: true, gateMs: 5000, signal: ac4.signal })
  src4.push({ t: "content", text: "partial" })
  const res4 = await p4
  ac4.abort()
  const evs = await readSse(res4)
  assert.equal(contentOf(evs), "partial")
  assert.equal(errorOf(evs), undefined)
  assert.equal(isDone(evs.at(-1)), true)
  assert.equal(src4.calls.aborts, 1)
})

test("respondLeg: parked tool calls end the leg with tool_calls and usage", async () => {
  const snapshot = [
    { tcId: "call_1", name: "get_weather", argumentsJson: "{\"city\":\"Paris\"}" },
    { tcId: "call_2", name: "lookup", argumentsJson: "{}" },
  ]
  const usage = { input_tokens: 11, cached_input_tokens: 4, output_tokens: 0, reasoning_output_tokens: 0 }
  const src = scriptedSource([{ t: "content", text: "checking " }, { t: "toolCalls", snapshot, usage }])
  const res = await respondLeg({ source: src, id: "chatcmpl-t10", model: "m", wantStream: true, gateMs: 5000 })
  const evs = await readSse(res)
  assert.equal(contentOf(evs), "checking ")
  assert.deepEqual(toolCallsOf(evs).map((c) => [c.index, c.id, c.function.name, c.function.arguments]), [
    [0, "call_1", "get_weather", "{\"city\":\"Paris\"}"],
    [1, "call_2", "lookup", "{}"],
  ])
  const fin = finishOf(evs)
  assert.equal(fin.choices[0].finish_reason, "tool_calls")
  assert.equal(fin.usage.prompt_tokens, 11)
  assert.equal(fin.usage.prompt_tokens_details.cached_tokens, 4)
  assert.equal(isDone(evs.at(-1)), true)

  const jres = await respondLeg({ source: scriptedSource([{ t: "content", text: "checking " }, { t: "toolCalls", snapshot, usage }]), id: "chatcmpl-t10b", model: "m", wantStream: false, gateMs: 5000 })
  const j = await jres.json()
  assert.equal(j.choices[0].finish_reason, "tool_calls")
  assert.equal(j.choices[0].message.content, "checking ")
  assert.deepEqual(j.choices[0].message.tool_calls, [
    { id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Paris\"}" } },
    { id: "call_2", type: "function", function: { name: "lookup", arguments: "{}" } },
  ])
  assert.equal(j.usage.prompt_tokens, 11)

  // A toolCalls item that arrives after the gate opened ends the stream through the pump.
  const late = scriptedSource()
  const p = respondLeg({ source: late, id: "chatcmpl-t10c", model: "m", wantStream: true, gateMs: 5000 })
  late.push({ t: "content", text: "checking " })
  const res2 = await p
  late.push({ t: "toolCalls", snapshot, usage })
  const evs2 = await readSse(res2)
  assert.equal(toolCallsOf(evs2).length, 2)
  assert.equal(finishOf(evs2).choices[0].finish_reason, "tool_calls")
  assert.equal(isDone(evs2.at(-1)), true)
})

test("newCompletionId: chatcmpl-<base36 time>-<random>", () => {
  const a = newCompletionId()
  const b = newCompletionId()
  assert.match(a, /^chatcmpl-[0-9a-z]+-[0-9a-z]+$/)
  assert.notEqual(a, b)
})

// ---------------------------------------------------------------------------------------------
// turnLegSource: bridge turn handle -> normalized leg items.

function fakeTurn({ state = "open", pendingPark = null, outcome = null, usage = null } = {}) {
  const listeners = new Set()
  const buffer = []
  const outcomeP = outcome ? Promise.resolve(outcome) : new Promise(() => {})
  const turn = {
    state,
    pendingPark,
    usage: () => usage,
    interrupts: [],
    interrupt(reason) { turn.interrupts.push(reason) },
    outcome: outcomeP,
    onEvent(cb) {
      listeners.add(cb)
      for (const ev of buffer.splice(0)) cb(ev)
      if (turn.pendingPark) cb({ t: "parked", snapshot: turn.pendingPark })
      return () => listeners.delete(cb)
    },
    emit(ev) { for (const l of [...listeners]) l(ev) },
    listenerCount: () => listeners.size,
  }
  return turn
}

test("turnLegSource: maps bridge events to normalized leg items", () => {
  const snap = [{ tcId: "call_1", name: "get_weather", argumentsJson: "{}" }]
  const usage = { input_tokens: 2, output_tokens: 1, total_tokens: 3 }
  const turn = fakeTurn({ usage })
  const src = turnLegSource(turn)
  const items = []
  const off = src.subscribe((it) => items.push(it))
  turn.emit({ t: "delta", itemId: "i1", text: "Hel" })
  turn.emit({ t: "delta", itemId: "i1", text: "" })
  turn.emit({ t: "reasoning", itemId: "r1", text: "think" })
  turn.emit({ t: "reasoning", itemId: "r1", text: "" })
  turn.emit({ t: "parked", snapshot: snap }) // debounce still running: pendingPark is null -> ignored
  assert.deepEqual(items, [
    { t: "content", text: "Hel" },
    { t: "content", text: "" },
    { t: "reasoning", text: "think" },
  ])
  turn.pendingPark = snap
  turn.emit({ t: "parked", snapshot: snap })
  assert.deepEqual(items.at(-1), { t: "toolCalls", snapshot: snap, usage })
  turn.emit({ t: "terminal", outcome: { kind: "completed", usage } })
  assert.deepEqual(items.at(-1), { t: "terminal", kind: "completed", usage })
  off()
  assert.equal(turn.listenerCount(), 0)
})

test("turnLegSource: classifies bridge outcomes through appServerFailure", () => {
  const cases = [
    [{ kind: "expired" }, 408],
    [{ kind: "aborted" }, 499],
    [{ kind: "timeout" }, 504],
    [{ kind: "crashed", error: { message: "boom" } }, 502],
    [{ kind: "interrupted" }, 502],
    [{ kind: "failed", error: { message: "rate limited", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } } }, 429],
    [{ kind: "failed", error: { message: "unexpected status 503 Service Unavailable" } }, 503],
  ]
  for (const [outcome, status] of cases) {
    const turn = fakeTurn()
    const items = []
    turnLegSource(turn).subscribe((it) => items.push(it))
    turn.emit({ t: "terminal", outcome })
    assert.equal(items.length, 1)
    assert.equal(items[0].t, "terminal")
    assert.equal(items[0].kind, "failed")
    assert.equal(items[0].failure.status, status, JSON.stringify(outcome))
  }
})

test("turnLegSource: resolves a turn that already reached terminal or parked at subscribe; abort interrupts", async () => {
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
  const done = fakeTurn({ state: "terminal", outcome: { kind: "completed", usage } })
  const items1 = []
  turnLegSource(done).subscribe((it) => items1.push(it))
  await sleep(0)
  assert.deepEqual(items1, [{ t: "terminal", kind: "completed", usage }])

  const snap = [{ tcId: "c1", name: "t", argumentsJson: "{}" }]
  const parkedTurn = fakeTurn({ state: "parked", pendingPark: snap, usage: null })
  const items2 = []
  turnLegSource(parkedTurn).subscribe((it) => items2.push(it))
  assert.ok(items2.length >= 1)
  assert.ok(items2.every((it) => it.t === "toolCalls" && it.snapshot === snap && it.usage === null))

  const turn = fakeTurn()
  turnLegSource(turn).abort()
  assert.deepEqual(turn.interrupts, ["client-abort"])
})

// ---------------------------------------------------------------------------------------------
// execLegSource: codex exec events -> normalized leg items (fake codex binary).

function runExec(t, scenario, { signal, model = "gpt-6-sol" } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-leg-"))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  const src = execLegSource({
    binary: FAKE,
    args: ["exec", "--json", "-m", model, "--", "-"],
    prompt: `SCENARIO:${scenario} hi`,
    env: childEnv({ homeDir: dir, codexHome: dir, key: "sk-leg-test" }),
    workDir: dir,
    timeoutMs: 15000,
    signal,
  })
  const items = []
  const off = src.subscribe((it) => items.push(it))
  return { src, items, off }
}

test("execLegSource: ok — commit on the agent_message event, then the whole message and usage", async (t) => {
  const { src, items } = runExec(t, "ok")
  const r = await src.done
  await sleep(0)
  assert.equal(r.finalMessage, "hello from gpt-6-sol")
  assert.deepEqual(items.filter((i) => i.t === "content"), [
    { t: "content", text: "" },
    { t: "content", text: "hello from gpt-6-sol" },
  ])
  const term = items.at(-1)
  assert.equal(term.t, "terminal")
  assert.equal(term.kind, "completed")
  assert.equal(term.usage.input_tokens, 120)
  assert.equal(term.usage.output_tokens, 7)
})

test("execLegSource: reconnect and reroute noise is ignored; the answer survives", async (t) => {
  const rec = runExec(t, "reconnect")
  await rec.src.done
  await sleep(0)
  assert.deepEqual(rec.items.filter((i) => i.t === "content").at(-1), { t: "content", text: "RECOVERED" })
  assert.equal(rec.items.at(-1).kind, "completed")

  const rr = runExec(t, "reroute")
  await rr.src.done
  await sleep(0)
  assert.deepEqual(rr.items.filter((i) => i.t === "content").at(-1), { t: "content", text: "REROUTED ANSWER" })
  assert.equal(rr.items.at(-1).kind, "completed")
})

test("execLegSource: multimsg — the last agent_message wins", async (t) => {
  const { src, items } = runExec(t, "multimsg")
  await src.done
  await sleep(0)
  assert.deepEqual(items.filter((i) => i.t === "content").at(-1), { t: "content", text: "SECOND" })
  assert.equal(items.at(-1).kind, "completed")
})

test("execLegSource: a completed turn with no message emits only the terminal", async (t) => {
  const { src, items } = runExec(t, "noanswer")
  await src.done
  await sleep(0)
  assert.deepEqual(items, [{
    t: "terminal", kind: "completed",
    usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
  }])
})

test("execLegSource: failures are classified by the adapter, with no content before them", async (t) => {
  for (const [scenario, status] of [["fail429", 429], ["fail503", 503], ["fail500", 500], ["notlogin", 401], ["context", 400], ["fail403", 403], ["late429", 429]]) {
    const { src, items } = runExec(t, scenario)
    await src.done
    await sleep(0)
    const term = items.at(-1)
    assert.equal(term.t, "terminal", scenario)
    assert.equal(term.kind, "failed", scenario)
    assert.equal(term.failure.status, status, scenario)
    assert.equal(items.some((i) => i.t === "content"), false, scenario + ": no content before the failure")
  }
})

test("execLegSource: an aborted run emits terminal aborted", async (t) => {
  const ac = new AbortController()
  const { src, items } = runExec(t, "hang", { signal: ac.signal })
  await sleep(200)
  ac.abort()
  await src.done
  await sleep(0)
  assert.deepEqual(items, [{ t: "terminal", kind: "aborted" }])
})
