// T3 (codex app-server) transport, T2 exec routing, pool lifecycle and the shared helper modules.
// Offline: a fake app-server child is the binary and mock relays bind 127.0.0.1 only.
// Run: node --test test/plugin.test.mjs test/t3.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import zlib from "node:zlib"
import http from "node:http"
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { CodexXingchiPlugin } from "../index.mjs"
import { createBridge, normalizeTools, snakeUsage, semverAtLeast, wireToolNameFor, T3_MIN } from "../lib/appserver.mjs"
import { writeAppServerHome, childEnv, nativeBaseInstructionsFromCatalog, BRIDGE_BASE_INSTRUCTIONS, appServerThreadConfig, appServerRootConfigExtra } from "../lib/codex-home.mjs"
import { normalizeMessages, textOf } from "../lib/normalize.mjs"
import { buildPrompt } from "../lib/flatten.mjs"
import { buildReplayPlan } from "../lib/replay.mjs"
import { splitAudioForCodex, isNativeAudioMime } from "../lib/input-parts.mjs"
import { audioPartsOf, normalizeAudioMime, filePartToText } from "../lib/media.mjs"
import { isPrivateOrLocalIp, assertPublicHttpsUrl, fetchRemoteImages, imageNotAttachedNotice } from "../lib/images.mjs"
import { stripHarnessIdentity } from "../lib/client-identity.mjs"
import { pickRequestedEffort, resolveEffort, toResponsesToolChoice, samplingOverrides } from "../lib/request-policy.mjs"
import {
  catalogForBinary, catalogSlugs, rowInputModalities, effortsFromCatalogRow, isNonChatModelRow,
  resolveSpec, modelShape,
} from "../lib/catalog.mjs"
import { listBinaryCandidates, managedBinaryPath, platformTag, tripleFor, installCodexBinary, CODEX_NPM_VERSION } from "../lib/install.mjs"
import { startLoopProxy, applyOverrides, appendExtraInputParts } from "../lib/loopproxy.mjs"
import { findContinuationIn } from "../lib/continuation.mjs"
import { httpStatusOfError } from "../lib/failure.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const isWin = process.platform === "win32"
const FAKE_AS = path.join(here, isWin ? "fake-app-server.cmd" : "fake-app-server.mjs")
const FAKE_AS_SEMVER = path.join(here, isWin ? "fake-app-server-semver.cmd" : "fake-app-server-semver.mjs")
const FAKE_AS_LOW = path.join(here, isWin ? "fake-app-server-low.cmd" : "fake-app-server-low.mjs")
const FIXTURE = path.join(here, "data", "model-catalog.fixture.json")
const ID = "xingchi-codex"
const VIRTUAL_API = "codexxingchi://local/v1"
const RELAY = "http://127.0.0.1:9/v1" // closed loopback port: the fake's model ping fails fast
const KEY = "sk-fake-relay-key"
const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather", description: "Get the weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
}
const LOOKUP_TOOL = {
  type: "function",
  function: { name: "lookup", description: "Look something up", parameters: { type: "object", properties: { q: { type: "string" } } } },
}

// 1x1 transparent PNG built in code (no literal base64 blobs in the test source).
function makePng() {
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, "latin1"), data])
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6
  const idat = zlib.deflateSync(Buffer.from([0, 0, 0, 0, 0]))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))])
}
// Minimal 8-bit mono PCM WAV (44-byte header + 8 silent samples) and a fake FLAC payload.
function makeWav() {
  const data = Buffer.alloc(8, 128)
  const h = Buffer.alloc(44)
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8)
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(8000, 24); h.writeUInt32LE(8000, 28); h.writeUInt16LE(1, 32); h.writeUInt16LE(8, 34)
  h.write("data", 36); h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}
const PNG_B64 = makePng().toString("base64")
const WAV_B64 = makeWav().toString("base64")
const FLAC_B64 = Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(16)]).toString("base64")

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeoutMs = 8000, stepMs = 40) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > timeoutMs) throw new Error("until: timeout after " + timeoutMs + "ms")
    await sleep(stepMs)
  }
}
const acctOf = (key) => createHash("sha256").update(String(key)).digest("hex").slice(0, 16)

// Plugin data root is `<directory>/data/magpie-codex-xingchi`; the disk-cached binary catalog
// lives in its catalog/ dir named after the binary's reported version.
function writeCatalog(directory, version) {
  const d = path.join(directory, "data", "magpie-codex-xingchi", "catalog")
  mkdirSync(d, { recursive: true })
  copyFileSync(FIXTURE, path.join(d, `model-catalog-${version}.json`))
}

// Harness: options arrive as the plugin's 2nd argument (plugins.json `options`), fetch is injected.
async function makePlugin(t, {
  maxConcurrent = 4, gateMs = 4000, timeoutSeconds = 60, t3 = "true",
  contTtlSeconds, processIdleSeconds, maxRelayTurns, replayTurns, streamMaxRetries,
  key = KEY, binary = FAKE_AS, relay = RELAY, fetchImpl, directory = null, maxQueueMs,
  reasoningSummary, verbosity, identityStrip, identityStripPatterns, catalog = false,
} = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-t3-"))
  const dirOpt = directory || path.join(dir, "plugin-dir")
  if (catalog) writeCatalog(dirOpt, "0.180.0")
  const opts = { binary, gateMs, maxConcurrent, timeoutSeconds, t3, autoInstallCodex: "false" }
  if (contTtlSeconds != null) opts.contTtlSeconds = contTtlSeconds
  if (processIdleSeconds != null) opts.processIdleSeconds = processIdleSeconds
  if (maxRelayTurns != null) opts.maxRelayTurns = maxRelayTurns
  if (replayTurns != null) opts.replayTurns = replayTurns
  if (streamMaxRetries != null) opts.streamMaxRetries = streamMaxRetries
  if (maxQueueMs !== undefined) opts.maxQueueMs = maxQueueMs
  if (reasoningSummary != null) opts.reasoningSummary = reasoningSummary
  if (verbosity != null) opts.verbosity = verbosity
  if (identityStrip != null) opts.identityStrip = identityStrip
  if (identityStripPatterns != null) opts.identityStripPatterns = identityStripPatterns
  const netFetch = fetchImpl || ((u) => { throw new Error("network guard: unexpected fetch " + u) })
  const p = await CodexXingchiPlugin({ directory: dirOpt }, { ...opts, fetch: netFetch })
  if (t?.after) t.after(async () => {
    try { p.close() } catch {}
    await sleep(80)
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  })
  const loader = await p.auth.loader(async () => ({ type: "api", key, metadata: { baseUrl: relay } }))
  const baseDir = path.join(dirOpt, "data", "magpie-codex-xingchi")
  return { p, loader, dir, baseDir, acct: acctOf(key) }
}

// Lifecycle trace written by the fake app-server into its home (cwd): spawn/init/thread/inject/
// turn/park/answer/steer/interrupt/unsub/complete/exit.
function eventsOf(baseDir, acct) {
  try { return readFileSync(path.join(baseDir, `as-${acct}`, "fake-events.log"), "utf8").split("\n").filter(Boolean) } catch { return [] }
}
const spawnCount = (evs) => evs.filter((e) => e.startsWith("spawn:")).length

// Loopback relay stand-in: records every POST the fake's modelCall sends through the loopproxy.
async function mockRelay(t, { respond } = {}) {
  const got = []
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      let body = null
      try { body = JSON.parse(raw) } catch {}
      got.push({ url: req.url, headers: req.headers, body, raw })
      if (respond) return respond(req, res, body)
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ id: "resp_" + got.length, object: "response", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }))
    })
  })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  t.after(async () => { try { srv.closeAllConnections?.() } catch {}; await new Promise((r) => srv.close(r)) })
  return { url: `http://127.0.0.1:${srv.address().port}/v1`, got }
}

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
const ask = (loader, messages, extra = {}) => {
  const { signal, headers, ...bodyExtra } = extra // AbortSignal / headers ride init, never the JSON body
  return loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST",
    ...(signal ? { signal } : {}),
    ...(headers ? { headers } : {}),
    body: JSON.stringify({ model: "gpt-6-sol", messages, ...bodyExtra }),
  })
}
const isDone = (e) => e === "[DONE]"
const contentOf = (evs) => evs.filter((e) => !isDone(e) && e.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content).join("")
const reasoningOf = (evs) => evs.filter((e) => !isDone(e) && e.choices?.[0]?.delta?.reasoning_content).map((e) => e.choices[0].delta.reasoning_content).join("")
const toolCallsOf = (evs) => evs.filter((e) => !isDone(e) && e.choices?.[0]?.delta?.tool_calls).flatMap((e) => e.choices[0].delta.tool_calls)
const finishOf = (evs) => evs.find((e) => !isDone(e) && e.choices?.[0]?.finish_reason)

// Feed a conversation until the model stops calling tools (answering every parked call each round).
async function driveToStop(loader, messages, tools, maxSteps = 12) {
  let msgs = [...messages]
  for (let i = 0; i < maxSteps; i++) {
    const res = await ask(loader, msgs, { stream: true, tools })
    assert.equal(res.status, 200)
    const evs = await readSse(res)
    const fin = finishOf(evs)
    if (fin?.choices[0]?.finish_reason === "stop") return { evs, msgs, steps: i + 1, cid: evs[0].id }
    const tcs = toolCallsOf(evs)
    assert.ok(tcs.length, "expected tool_calls before stop: " + JSON.stringify(evs).slice(0, 300))
    msgs = [
      ...msgs,
      { role: "assistant", content: null, tool_calls: tcs.map((c) => ({ id: c.id, type: "function", function: { name: c.function.name, arguments: c.function.arguments } })) },
      ...tcs.map((c) => ({ role: "tool", tool_call_id: c.id, content: "ANSWER:" + c.function.name })),
    ]
  }
  throw new Error("driveToStop: exceeded maxSteps")
}

// ---------------------------------------------------------------------------------------------

test("1. T3 stream: live deltas, stop finish, snake usage from .last", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:deltas hi" }], { stream: true })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const evs = await readSse(res)
  assert.equal(evs[0].choices[0].delta.role, "assistant")
  const chunks = evs.filter((e) => !isDone(e) && e.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content)
  assert.ok(chunks.length >= 2, `expected >=2 live content chunks, got ${chunks.length}`)
  assert.equal(chunks.join(""), "HELLO FROM FAKE")
  const fin = finishOf(evs)
  assert.equal(fin.choices[0].finish_reason, "stop")
  assert.equal(fin.usage.prompt_tokens, 11)
  assert.equal(fin.usage.completion_tokens, 4)
  assert.equal(fin.usage.total_tokens, 15)
  assert.equal(fin.usage.prompt_tokens_details.cached_tokens, 2)
  assert.equal(fin.usage.completion_tokens_details.reasoning_tokens, 1)
  assert.equal(evs.at(-1), "[DONE]")
})

test("2. T3 non-stream: chat.completion JSON content", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:deltas hi" }])
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /application\/json/)
  const j = await res.json()
  assert.equal(j.object, "chat.completion")
  assert.equal(j.choices[0].message.content, "HELLO FROM FAKE")
  assert.equal(j.choices[0].finish_reason, "stop")
  assert.equal(j.usage.prompt_tokens, 11)
  assert.equal(j.usage.total_tokens, 15)
})

test("3. registration: dynamicTools reach thread/start (echo scenario)", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:echo hi" }], { tools: [WEATHER_TOOL] })
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.match(j.choices[0].message.content, /TOOLS:get_weather\|eph:true/)
})

test("4. tool round-trip stream: park -> tool_calls -> continuation -> TOOLRESULT", async (t) => {
  const { loader } = await makePlugin(t)
  const req1 = [{ role: "user", content: "SCENARIO:tool weather in Paris?" }]
  const res1 = await ask(loader, req1, { stream: true, tools: [WEATHER_TOOL] })
  assert.equal(res1.status, 200)
  const evs1 = await readSse(res1)
  assert.equal(evs1[0].choices[0].delta.role, "assistant")
  assert.equal(contentOf(evs1), "checking ")
  const tcs1 = toolCallsOf(evs1)
  assert.equal(tcs1.length, 1)
  assert.match(tcs1[0].id, /^call_/)
  assert.equal(tcs1[0].function.name, "get_weather")
  assert.deepEqual(JSON.parse(tcs1[0].function.arguments), { city: "Paris" })
  assert.equal(finishOf(evs1).choices[0].finish_reason, "tool_calls")
  assert.equal(evs1.at(-1), "[DONE]")
  const tcId = tcs1[0].id

  const req2 = [
    ...req1,
    { role: "assistant", content: null, tool_calls: [{ id: tcId, type: "function", function: { name: "get_weather", arguments: tcs1[0].function.arguments } }] },
    { role: "tool", tool_call_id: tcId, content: "21C" },
  ]
  const res2 = await ask(loader, req2, { stream: true, tools: [WEATHER_TOOL] })
  assert.equal(res2.status, 200)
  const evs2 = await readSse(res2)
  const text2 = contentOf(evs2)
  assert.match(text2, /^TOOLRESULT<21C>/, "continuation leg starts with its own clean text (no leak from leg 1)")
  const fin2 = finishOf(evs2)
  assert.equal(fin2.choices[0].finish_reason, "stop")
  assert.ok(fin2.usage, "usage present on the continuation leg")
  assert.equal(fin2.usage.total_tokens, 15)
  assert.equal(evs2.at(-1), "[DONE]")
})

test("5. parked turns release concurrency slots; actively running turns still respect maxConcurrent", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t, { maxConcurrent: 1, maxQueueMs: 0 })
  const evs = () => eventsOf(baseDir, acct)
  const req1 = [{ role: "user", content: "SCENARIO:tool x" }]
  const res1 = await ask(loader, req1, { stream: true, tools: [WEATHER_TOOL] })
  assert.equal(res1.status, 200)
  const evs1 = await readSse(res1)
  const tc = toolCallsOf(evs1)[0]
  assert.ok(tc?.id)
  await until(() => evs().includes("park:cc_relay1:get_weather"))

  // Parked turn holds NO running slot: another conversation runs even at maxConcurrent=1.
  const other = await ask(loader, [{ role: "user", content: "SCENARIO:deltas other" }], { stream: true })
  assert.equal(other.status, 200)
  assert.equal(contentOf(await readSse(other)), "HELLO FROM FAKE")

  // A turn that is ACTIVELY running (slow scenario, still generating) DOES hold the single slot.
  const runSlow = ask(loader, [{ role: "user", content: "SCENARIO:slow running" }], { stream: true })
  await sleep(350)
  const busy = await ask(loader, [{ role: "user", content: "SCENARIO:deltas other" }], { stream: true })
  assert.equal(busy.status, 429)
  assert.equal(busy.headers.get("retry-after"), "5")
  await busy.text()
  const slowRes = await runSlow
  assert.equal(slowRes.status, 200)
  await readSse(slowRes)

  const req2 = [
    ...req1,
    { role: "assistant", content: null, tool_calls: [{ id: tc.id, type: "function", function: { name: "get_weather", arguments: tc.function.arguments } }] },
    { role: "tool", tool_call_id: tc.id, content: "21C" },
  ]
  const res2 = await ask(loader, req2, { stream: true, tools: [WEATHER_TOOL] })
  assert.equal(res2.status, 200)
  await readSse(res2)
  await until(() => evs().includes("unsub:th-1"))
  await sleep(50)
  const res3 = await ask(loader, [{ role: "user", content: "SCENARIO:deltas after" }], { stream: true })
  assert.equal(res3.status, 200)
  await readSse(res3)
  assert.equal(spawnCount(evs()), 1, "all turns shared one pooled app-server")
})

test("6. TTL: unanswered parked call expires, slot frees, registry purges", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t, { contTtlSeconds: 1, maxConcurrent: 1 })
  const evs = () => eventsOf(baseDir, acct)
  const t0 = Date.now()
  const res1 = await ask(loader, [{ role: "user", content: "SCENARIO:tool x" }], { stream: true, tools: [WEATHER_TOOL] })
  assert.equal(res1.status, 200)
  const evs1 = await readSse(res1)
  assert.equal(finishOf(evs1).choices[0].finish_reason, "tool_calls")
  assert.equal(evs1.at(-1), "[DONE]")

  await until(() => evs().includes("toolcall-fail:continuation expired"), 8000)
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 5000, `TTL expiry should free within ~1s (took ${elapsed}ms)`)
  await until(() => evs().includes("unsub:th-1"), 3000)
  assert.ok(evs().includes("interrupt:th-1"), "expired turn was interrupted on the app-server")
  assert.equal(spawnCount(evs()), 1, "app-server process stays pooled after turn expiry")

  const res3 = await ask(loader, [{ role: "user", content: "SCENARIO:deltas third" }], { stream: true })
  assert.equal(res3.status, 200)
  const evs3 = await readSse(res3)
  assert.equal(contentOf(evs3), "HELLO FROM FAKE")
  assert.equal(evs3.at(-1), "[DONE]")
})

test("7. partial parallel: subset answer re-emits the still-parked call", async (t) => {
  const { loader } = await makePlugin(t)
  const tools = [WEATHER_TOOL, LOOKUP_TOOL]
  const req1 = [{ role: "user", content: "SCENARIO:parallel two things" }]
  const res1 = await ask(loader, req1, { stream: true, tools })
  assert.equal(res1.status, 200)
  const evs1 = await readSse(res1)
  const tcs = toolCallsOf(evs1)
  assert.deepEqual(tcs.map((c) => c.function.name), ["get_weather", "lookup"])
  assert.equal(finishOf(evs1).choices[0].finish_reason, "tool_calls")
  const [tc1, tc2] = tcs
  const asst = {
    role: "assistant", content: null,
    tool_calls: tcs.map((c) => ({ id: c.id, type: "function", function: { name: c.function.name, arguments: c.function.arguments } })),
  }

  const req2 = [...req1, asst, { role: "tool", tool_call_id: tc1.id, content: "21C" }]
  const res2 = await ask(loader, req2, { stream: true, tools })
  assert.equal(res2.status, 200)
  const evs2 = await readSse(res2)
  const tcs2 = toolCallsOf(evs2)
  assert.ok(tcs2.some((c) => c.function.name === "lookup"), "still-parked call re-emitted")
  assert.ok(!tcs2.some((c) => c.id === tc1.id), "answered call must not be re-emitted")
  assert.equal(finishOf(evs2).choices[0].finish_reason, "tool_calls")
  assert.equal(evs2.at(-1), "[DONE]")

  const req3 = [...req2, { role: "tool", tool_call_id: tc2.id, content: "found" }]
  const res3 = await ask(loader, req3, { stream: true, tools })
  assert.equal(res3.status, 200)
  const evs3 = await readSse(res3)
  const text3 = contentOf(evs3)
  assert.match(text3, /TOOLRESULT<21C>/)
  assert.match(text3, /TOOLRESULT<found>/)
  assert.equal(finishOf(evs3).choices[0].finish_reason, "stop")
})

test("8. err401 pre-200: HTTP 401 + x-magpie-sign-in expired", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:err401 x" }], { stream: true })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  const j = await res.json()
  assert.match(j.error.message, /Xingchi refused/)
})

test("9. errsoft/retrymid: transient error notification does not fail the request; a mid-stream retry resumes after the partial item", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:errsoft x" }], { stream: true })
  assert.equal(res.status, 200)
  const evs = await readSse(res)
  assert.equal(contentOf(evs), "RECOVERED")
  assert.equal(finishOf(evs).choices[0].finish_reason, "stop")

  // Relay interrupted the stream mid-item; codex emitted a willRetry error notification and
  // regenerated the answer as a new item. The already-streamed partial text cannot be retracted,
  // so the retried item follows it after a newline and the turn completes cleanly.
  const res2 = await ask(loader, [{ role: "user", content: "SCENARIO:retrymid x" }], { stream: true })
  assert.equal(res2.status, 200)
  const evs2 = await readSse(res2)
  assert.ok(!evs2.some((e) => e && typeof e === "object" && e.error), "no in-band error frame")
  assert.equal(contentOf(evs2), "PARTIAL \nFULL ANSWER")
  assert.equal(finishOf(evs2).choices[0].finish_reason, "stop")
  assert.equal(evs2.at(-1), "[DONE]")
})

test("10. slow: gate timeout commits 200, content arrives later, stop closes", async (t) => {
  const { loader } = await makePlugin(t, { gateMs: 300 })
  const t0 = Date.now()
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:slow x" }], { stream: true })
  assert.equal(res.status, 200)
  const evs = await readSse(res)
  assert.equal(contentOf(evs), "SLOW-DELTA")
  assert.equal(finishOf(evs).choices[0].finish_reason, "stop")
  assert.ok(Date.now() - t0 >= 2000, "slow scenario must complete ~2.2s after turn/start")
})

test("11. crash parked: app-server dies mid-leg -> response 1 tool_calls, req2 fresh turn", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t)
  const evs = () => eventsOf(baseDir, acct)
  const req1 = [{ role: "user", content: "SCENARIO:exitmid x" }]
  const res1 = await ask(loader, req1, { stream: true, tools: [WEATHER_TOOL] })
  assert.equal(res1.status, 200)
  const evs1 = await readSse(res1)
  const tc = toolCallsOf(evs1)[0]
  assert.ok(tc?.id)
  assert.equal(finishOf(evs1).choices[0].finish_reason, "tool_calls")
  assert.equal(evs1.at(-1), "[DONE]")
  // the fake exits(1) 600ms after parking; the bridge reaps it
  await until(() => evs().some((e) => e.startsWith("exit:")), 6000)
  await sleep(150)

  const req2 = [
    { role: "user", content: "SCENARIO:ok first" },
    { role: "assistant", content: null, tool_calls: [{ id: tc.id, type: "function", function: { name: "get_weather", arguments: tc.function.arguments } }] },
    { role: "tool", tool_call_id: tc.id, content: "21C" },
    { role: "user", content: "continue please" },
  ]
  const res2 = await ask(loader, req2, { tools: [WEATHER_TOOL] })
  assert.equal(res2.status, 200)
  const j = await res2.json()
  assert.equal(j.choices[0].message.content, "HELLO FROM FAKE")
  await until(() => spawnCount(evs()) === 2, 4000)
})

test("12. badinit: sticky-unviable -> tool-less falls back to T2, tools -> 400", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t, { key: "sk-badinit" })
  const res = await ask(loader, [{ role: "user", content: "hello" }])
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.choices[0].message.content, "T2-FALLBACK-OK")
  assert.ok(eventsOf(baseDir, acct).includes("init-fail"), "app-server handshake failed once")
  const res2 = await ask(loader, [{ role: "user", content: "hi" }], { tools: [WEATHER_TOOL] })
  assert.equal(res2.status, 400)
  assert.equal(res2.headers.get("x-magpie-no-retry"), "true")
  assert.match((await res2.json()).error.message, /does not support tool calls/)
  assert.equal(spawnCount(eventsOf(baseDir, acct)), 1, "the handshake failure rested the account on T2 without respawning")
})

test("13. continuation keeps the chatcmpl id", async (t) => {
  const { loader } = await makePlugin(t)
  const req1 = [{ role: "user", content: "SCENARIO:tool x" }]
  const evs1 = await readSse(await ask(loader, req1, { stream: true, tools: [WEATHER_TOOL] }))
  const tc = toolCallsOf(evs1)[0]
  const id1 = evs1[0].id
  assert.match(id1, /^chatcmpl-/)
  const req2 = [
    ...req1,
    { role: "assistant", content: null, tool_calls: [{ id: tc.id, type: "function", function: { name: "get_weather", arguments: tc.function.arguments } }] },
    { role: "tool", tool_call_id: tc.id, content: "21C" },
  ]
  const evs2 = await readSse(await ask(loader, req2, { stream: true, tools: [WEATHER_TOOL] }))
  assert.equal(evs2[0].id, id1)
  assert.equal(evs2.at(-1), "[DONE]")
})

test("14. tools + stream=false: JSON tool_calls, then JSON TOOLRESULT", async (t) => {
  const { loader } = await makePlugin(t)
  const req1 = [{ role: "user", content: "SCENARIO:tool x" }]
  const res1 = await ask(loader, req1, { tools: [WEATHER_TOOL] })
  assert.equal(res1.status, 200)
  const j1 = await res1.json()
  assert.equal(j1.choices[0].finish_reason, "tool_calls")
  const tc = j1.choices[0].message.tool_calls?.[0]
  assert.ok(tc?.id)
  assert.equal(tc.function.name, "get_weather")
  const req2 = [
    ...req1,
    { role: "assistant", content: null, tool_calls: [tc] },
    { role: "tool", tool_call_id: tc.id, content: "21C" },
  ]
  const res2 = await ask(loader, req2, { tools: [WEATHER_TOOL] })
  assert.equal(res2.status, 200)
  const j2 = await res2.json()
  assert.equal(j2.choices[0].finish_reason, "stop")
  assert.match(j2.choices[0].message.content, /TOOLRESULT<21C>/)
})

test("15. images: data URL reaches the turn as a localImage file, work dir removed", async (t) => {
  const { loader, baseDir } = await makePlugin(t)
  const messages = [{
    role: "user",
    content: [
      { type: "text", text: "SCENARIO:images look" },
      { type: "image_url", image_url: { url: "data:image/png;base64," + PNG_B64 } },
    ],
  }]
  const res = await ask(loader, messages, { stream: true })
  assert.equal(res.status, 200)
  const evs = await readSse(res)
  assert.match(contentOf(evs), /IMG:(?:img-0|turn-img-[a-f0-9]+)\.png/)
  assert.doesNotMatch(contentOf(evs), /ABS-FAIL/)
  const leftovers = readdirSync(baseDir).filter((n) => n.startsWith("t-"))
  assert.deepEqual(leftovers, [], "turn work dirs are removed on settle")
})

test("16. version gate: codex < 0.180.0 -> tools 400, no app-server spawned; tool-less request runs on T2", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t, { binary: FAKE_AS_LOW })
  const res = await ask(loader, [{ role: "user", content: "hi" }], { tools: [WEATHER_TOOL] })
  assert.equal(res.status, 400)
  assert.match((await res.json()).error.message, /does not support tool calls/)
  assert.equal(existsSync(path.join(baseDir, "as-" + acct)), false, "no app-server child may be spawned below the floor")
  const t2 = await ask(loader, [{ role: "user", content: "hello" }])
  assert.equal(t2.status, 200)
  assert.equal((await t2.json()).choices[0].message.content, "T2-FALLBACK-OK")
})

test("17. pure helpers: normalizeTools, snakeUsage, httpStatusOfError, semverAtLeast, findContinuationIn", () => {
  const nt = normalizeTools([
    { type: "function", function: { name: "get_weather", description: "w", parameters: { type: "object" } } },
    { type: "function", function: { name: "mcp__srv__tool", description: "m" } },
    { type: "function", function: { name: "mcp", description: "reserved" } },
    { type: "function", function: { name: "bad name!", description: "x" } },
    { type: "function", function: { name: "" } },
    { type: "function", function: { name: "plain", inputSchema: { type: "object", properties: { a: { type: "string" } } } } },
  ])
  assert.equal(nt.dropped, 1)
  assert.equal(nt.tools.length, 5)
  assert.equal(nt.tools[0].name, "get_weather")
  assert.equal(nt.tools[0].type, "function")
  assert.deepEqual(nt.tools[0].inputSchema, { type: "object" })
  assert.deepEqual(nt.tools[1].inputSchema, { type: "object", properties: {} })
  for (const t of nt.tools) assert.match(t.name, /^[a-zA-Z0-9_-]{1,128}$/)
  assert.notEqual(nt.tools[2].name, "mcp")
  assert.ok(!nt.tools[2].name.startsWith("mcp__"))
  assert.equal(nt.wireToName[nt.tools[1].name], "mcp__srv__tool")
  assert.equal(nt.origToWire["mcp__srv__tool"], nt.tools[1].name)
  assert.equal(nt.wireToName[nt.tools[2].name], "mcp")
  assert.equal(nt.wireToName[nt.tools[3].name], "bad name!")
  assert.equal(nt.tools[4].name, "plain")
  assert.deepEqual(nt.tools[4].inputSchema, { type: "object", properties: { a: { type: "string" } } })
  assert.equal(wireToolNameFor("get_weather"), "get_weather")
  assert.equal(wireToolNameFor("mcp__srv__tool"), nt.tools[1].name)
  assert.equal(wireToolNameFor("mcp__srv__tool"), wireToolNameFor("mcp__srv__tool"), "alias is deterministic")
  assert.equal(normalizeTools(undefined).tools.length, 0)

  assert.deepEqual(
    snakeUsage({ inputTokens: 10, cachedInputTokens: 3, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 2 }),
    { input_tokens: 10, cached_input_tokens: 3, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 2 },
  )
  assert.equal(snakeUsage(null), null)

  assert.deepEqual(httpStatusOfError({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }), { status: 429, signIn: "kept" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }), { status: 401, signIn: "expired" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } } }), { status: 502, signIn: "kept" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: "unauthorized" }), { status: 401, signIn: "expired" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: "badRequest" }), { status: 400, signIn: "kept" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: "modelNotFound" }), { status: 404, signIn: "kept" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: "usageLimitExceeded" }), { status: 429, signIn: "kept" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: "rateLimitExceeded" }), { status: 429, signIn: "kept" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: "contextWindowExceeded" }), { status: 400, signIn: "kept" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: "serverOverloaded" }), { status: 503, signIn: "kept" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: "internalServerError" }), { status: 500, signIn: "kept" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: "tooManyDenials" }), { status: 403, signIn: "kept" })
  assert.equal(httpStatusOfError({ codexErrorInfo: "other" }), null)
  assert.equal(httpStatusOfError(null), null)

  assert.equal(semverAtLeast("0.180.0", T3_MIN), true)
  assert.equal(semverAtLeast("0.180.0-fake", T3_MIN), true)
  assert.equal(semverAtLeast("0.181.2", T3_MIN), true)
  assert.equal(semverAtLeast("1.0.0", T3_MIN), true)
  assert.equal(semverAtLeast("0.179.9", T3_MIN), false)
  assert.equal(semverAtLeast("0.99.99", T3_MIN), false)
  assert.equal(semverAtLeast("nonsense", T3_MIN), false)

  // findContinuationIn: only LIVE parked calls match; trailing user content is captured for steering
  const parked = { tcId: "call_live", name: "get_weather", argumentsJson: "{}", seq: 1 }
  const turnHandle = { id: "chatcmpl-x", state: "parked", parked: () => [parked], pendingPark: [parked] }
  const reg = { findPending: (id) => (id === "call_live" ? turnHandle : null) }
  const msgs = [
    { role: "user", content: "q" },
    { role: "assistant", content: null, tool_calls: [
      { id: "call_dead", type: "function", function: { name: "old", arguments: "{}" } },
      { id: "call_live", type: "function", function: { name: "get_weather", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "call_dead", content: "old" },
    { role: "tool", tool_call_id: "call_live", content: [{ type: "text", text: "21C" }, { type: "image_url", image_url: { url: "data:image/png;base64," + PNG_B64 } }] },
    { role: "user", content: [{ type: "text", text: "follow up" }, { type: "input_audio", input_audio: { data: WAV_B64, format: "wav" } }] },
  ]
  const cont = findContinuationIn(reg, msgs)
  assert.equal(cont.length, 1)
  assert.equal(cont[0].id, "call_live")
  assert.equal(cont[0].turn, turnHandle)
  assert.equal(cont[0].contentText, "21C\n[image]")
  assert.equal(cont[0].imageUrls.length, 1)
  assert.ok(cont[0].imageUrls[0].startsWith("data:image/png;base64,"))
  assert.deepEqual(cont[0].audioUrls, [])
  assert.deepEqual(cont[0].passthroughAudioParts, [])
  assert.equal(cont[0].trailingUserParts.text, "follow up")
  assert.equal(cont[0].trailingUserParts.audioUrls[0], "data:audio/wav;base64," + WAV_B64)
  assert.deepEqual(findContinuationIn(null, msgs), [])
  assert.deepEqual(findContinuationIn(reg, [{ role: "tool", tool_call_id: "call_dead", content: "x" }]), [])
})

test("18. child env carries no MAGPIE_* or key on argv; config.toml has no key; diagnostics log no key", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t)
  const j = await (await ask(loader, [{ role: "user", content: "SCENARIO:echo env check" }], { tools: [WEATHER_TOOL] })).json()
  assert.match(j.choices[0].message.content, /\|env:clean\|argv:clean\|/)
  const toml = readFileSync(path.join(baseDir, "as-" + acct, "config.toml"), "utf8")
  assert.ok(toml.includes('model_provider = "xingchi"'))
  assert.ok(!toml.includes(KEY), "relay key never written to config.toml")
  assert.match(toml, /request_max_retries = 0/)
  assert.match(toml, /stream_max_retries = 0/, "stream retries off by default (no 5x amplification)")

  const lines = []
  const origErr = console.error
  console.error = (...a) => { lines.push(a.map(String).join(" ")) }
  try {
    const p2 = await makePlugin(t, { key: "sk-badinit" })
    const r = await ask(p2.loader, [{ role: "user", content: "hello" }])
    assert.equal(r.status, 200)
    await r.json()
  } finally {
    console.error = origErr
  }
  assert.ok(lines.some((l) => l.startsWith("[t3]")), "t3 diagnostics are logged: " + JSON.stringify(lines.slice(0, 3)))
  assert.ok(!lines.some((l) => l.includes("sk-badinit")), "diagnostics never contain the relay key")
})

test("18b. streamMaxRetries option reaches the app-server config.toml", async (t) => {
  const p2 = await makePlugin(t, { streamMaxRetries: 3, key: "sk-retries" })
  const r = await ask(p2.loader, [{ role: "user", content: "SCENARIO:ok hi" }])
  assert.equal(r.status, 200)
  await r.json()
  const toml = readFileSync(path.join(p2.baseDir, "as-" + p2.acct, "config.toml"), "utf8")
  assert.match(toml, /request_max_retries = 0/)
  assert.match(toml, /stream_max_retries = 3/)
})

test("19. abort before any content -> 499, turn interrupted on the app-server", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t, { gateMs: 10000 })
  const ac = new AbortController()
  const p = ask(loader, [{ role: "user", content: "SCENARIO:slow abort me" }], { stream: true, signal: ac.signal })
  await until(() => eventsOf(baseDir, acct).some((e) => e.startsWith("turn:")), 6000)
  ac.abort()
  const res = await p
  assert.equal(res.status, 499)
  assert.match((await res.json()).error.message, /Cancelled/)
  await until(() => eventsOf(baseDir, acct).includes("unsub:th-1"), 4000)
  assert.ok(eventsOf(baseDir, acct).includes("interrupt:th-1"))
})

test("20. abort mid-stream after the gate opened -> role + [DONE], no content, turn interrupted", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t, { gateMs: 300 })
  const ac = new AbortController()
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:slow x" }], { stream: true, signal: ac.signal })
  assert.equal(res.status, 200)
  await sleep(500)
  ac.abort()
  const evs = await readSse(res)
  assert.equal(evs[0].choices[0].delta.role, "assistant")
  assert.equal(contentOf(evs), "")
  assert.equal(evs.at(-1), "[DONE]")
  await until(() => eventsOf(baseDir, acct).includes("unsub:th-1"), 4000)
  assert.ok(eventsOf(baseDir, acct).includes("interrupt:th-1"))
})

test("21. two conversations share one pooled app-server; each thread unsubscribes on its own settle", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t, { maxConcurrent: 4 })
  const evs = () => eventsOf(baseDir, acct)
  const reqA = [{ role: "user", content: "SCENARIO:tool A question" }]
  const resA1 = await ask(loader, reqA, { stream: true, tools: [WEATHER_TOOL] })
  assert.equal(resA1.status, 200)
  const evsA1 = await readSse(resA1)
  const tcA = toolCallsOf(evsA1)[0]
  assert.ok(tcA?.id)
  await sleep(150)
  const resB = await ask(loader, [{ role: "user", content: "SCENARIO:deltas B question" }], { stream: true })
  assert.equal(resB.status, 200)
  const evsB = await readSse(resB)
  assert.equal(contentOf(evsB), "HELLO FROM FAKE")
  assert.equal(finishOf(evsB).choices[0].finish_reason, "stop")
  assert.equal(contentOf(evsA1), "checking ")
  await until(() => evs().includes("unsub:th-3"), 4000)
  assert.ok(!evs().includes("unsub:th-1"), "A's thread is still parked and subscribed")
  const reqA2 = [...reqA, { role: "assistant", content: null, tool_calls: [{ id: tcA.id, type: "function", function: { name: "get_weather", arguments: tcA.function.arguments } }] }, { role: "tool", tool_call_id: tcA.id, content: "sunny" }]
  const resA2 = await ask(loader, reqA2, { stream: true, tools: [WEATHER_TOOL] })
  assert.equal(resA2.status, 200)
  const evsA2 = await readSse(resA2)
  assert.match(contentOf(evsA2), /^TOOLRESULT<sunny>/)
  assert.equal(finishOf(evsA2).choices[0].finish_reason, "stop")
  await until(() => evs().includes("unsub:th-1"), 4000)
  assert.equal(spawnCount(evs()), 1, "one app-server process served both conversations")
})

test("22. continuation TTL re-arms on every parked leg", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t, { contTtlSeconds: 1, maxConcurrent: 1 })
  const tools = [WEATHER_TOOL, LOOKUP_TOOL]
  const req1 = [{ role: "user", content: "SCENARIO:chain x" }]
  const res1 = await ask(loader, req1, { tools })
  assert.equal(res1.status, 200)
  const j1 = await res1.json()
  assert.equal(j1.choices[0].finish_reason, "tool_calls")
  assert.equal(j1.choices[0].message.content, "step1 ")
  const tc1 = j1.choices[0].message.tool_calls[0]
  assert.equal(tc1.function.name, "get_weather")
  await sleep(450)
  const req2 = [...req1, { role: "assistant", content: null, tool_calls: [tc1] }, { role: "tool", tool_call_id: tc1.id, content: "21C" }]
  const res2 = await ask(loader, req2, { tools })
  assert.equal(res2.status, 200)
  const j2 = await res2.json()
  assert.equal(j2.choices[0].finish_reason, "tool_calls")
  assert.equal(j2.choices[0].message.content, "TOOLRESULT<21C>\n step2 ")
  const tc2 = j2.choices[0].message.tool_calls[0]
  assert.equal(tc2.function.name, "lookup")
  await sleep(450) // >1s since the FIRST park, <1s since the second: the per-leg TTL must have re-armed
  const req3 = [...req2, { role: "assistant", content: null, tool_calls: [tc2] }, { role: "tool", tool_call_id: tc2.id, content: "Paris" }]
  const res3 = await ask(loader, req3, { tools })
  assert.equal(res3.status, 200)
  const j3 = await res3.json()
  assert.equal(j3.choices[0].finish_reason, "stop")
  assert.match(j3.choices[0].message.content, /TOOLRESULT<Paris>/)
  const evs = eventsOf(baseDir, acct)
  assert.ok(evs.includes("answer:cc_chain1:ok") && evs.includes("answer:cc_chain2:ok"))
  assert.ok(!evs.some((e) => e.startsWith("toolcall-fail:")))
})

test("23. re-anchor at maxRelayTurns: fresh thread with native replay, same chat id, old thread closed", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t, { maxRelayTurns: 1, maxConcurrent: 1, contTtlSeconds: 5 })
  const tools = [WEATHER_TOOL]
  const req1 = [{ role: "user", content: "SCENARIO:tool weather" }]
  const res1 = await ask(loader, req1, { stream: true, tools })
  assert.equal(res1.status, 200)
  const evs1 = await readSse(res1)
  const id1 = evs1[0].id
  const tc = toolCallsOf(evs1)[0]
  assert.ok(tc?.id)
  assert.equal(finishOf(evs1).choices[0].finish_reason, "tool_calls")
  const req2 = [...req1, { role: "assistant", content: null, tool_calls: [{ id: tc.id, type: "function", function: { name: "get_weather", arguments: tc.function.arguments } }] }, { role: "tool", tool_call_id: tc.id, content: "21C SCENARIO:deltas" }]
  const res2 = await ask(loader, req2, { stream: true, tools })
  assert.equal(res2.status, 200)
  const evs2 = await readSse(res2)
  assert.equal(evs2[0].id, id1, "re-anchored thread keeps the chatcmpl id")
  assert.equal(contentOf(evs2), "HELLO FROM FAKE")
  assert.equal(finishOf(evs2).choices[0].finish_reason, "stop")
  const evs = eventsOf(baseDir, acct)
  await until(() => evs.includes("unsub:th-1"), 4000)
  assert.ok(evs.includes("thread:th-3"))
  assert.ok(evs.includes("inject:th-3:3"), "folded summary + replayed function_call + function_call_output: " + JSON.stringify(evs))
  assert.ok(evs.includes("interrupt:th-1"), "old parked thread interrupted on re-anchor")
  assert.equal(spawnCount(evs), 1)
  const res3 = await ask(loader, [{ role: "user", content: "SCENARIO:deltas third" }], { stream: true })
  assert.equal(res3.status, 200)
  assert.equal(contentOf(await readSse(res3)), "HELLO FROM FAKE")
})

test("24. loopproxy: pure rewrite helpers and a direct loopback proxy", async (t) => {
  assert.equal(toResponsesToolChoice(null), undefined)
  assert.equal(toResponsesToolChoice("auto"), "auto")
  assert.equal(toResponsesToolChoice("none"), "none")
  assert.equal(toResponsesToolChoice("required"), "required")
  assert.equal(toResponsesToolChoice("bogus"), undefined)
  assert.deepEqual(toResponsesToolChoice({ type: "function", function: { name: "get_weather" } }), { type: "function", name: "get_weather" })
  assert.deepEqual(toResponsesToolChoice({ type: "function", name: "lookup" }, { lookup: "w_lookup" }), { type: "function", name: "w_lookup" })
  assert.deepEqual(toResponsesToolChoice({ type: "web_search" }), { type: "web_search" })

  assert.equal(samplingOverrides({}), null)
  assert.equal(samplingOverrides({ temperature: null, max_tokens: 0, tool_choice: "bogus" }), null)
  assert.deepEqual(
    samplingOverrides({ temperature: "0.3", max_tokens: 5.4, tool_choice: { type: "function", function: { name: "get_weather" } }, parallel_tool_calls: true }, { get_weather: "w_get_weather" }),
    { temperature: 0.3, max_output_tokens: 5, tool_choice: { type: "function", name: "w_get_weather" }, parallel_tool_calls: true },
  )
  assert.deepEqual(samplingOverrides({ max_completion_tokens: 300, max_tokens: 100, top_p: 0.9 }), { top_p: 0.9, max_output_tokens: 300 })

  const base = { model: "m", input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }], reasoning: { effort: "high", summary: "auto" }, text: { format: { type: "text" } } }
  const next = applyOverrides(base, { temperature: 0.2, top_p: 0.9, max_output_tokens: 256, tool_choice: "auto", parallel_tool_calls: false, reasoning_effort: "persistent", reasoning_summary: "concise", verbosity: "low" })
  assert.equal(next.temperature, 0.2)
  assert.equal(next.top_p, 0.9)
  assert.equal(next.max_output_tokens, 256)
  assert.equal(next.tool_choice, "auto")
  assert.equal(next.parallel_tool_calls, false)
  assert.deepEqual(next.reasoning, { effort: "persistent", summary: "concise" })
  assert.deepEqual(next.text, { format: { type: "text" }, verbosity: "low" })
  assert.deepEqual(base.reasoning, { effort: "high", summary: "auto" }, "input payload is not mutated")
  assert.deepEqual(applyOverrides({ reasoning: { effort: "low" } }, { reasoning_summary: "none" }).reasoning, { effort: "low" })
  assert.equal("reasoning" in applyOverrides({ reasoning: { summary: "auto" } }, { reasoning_summary: "" }), false)
  assert.deepEqual(applyOverrides(base, null), base)

  // direct loopback proxy: forwards to the target, rewrites only the overridden fields per thread
  const hits = []
  const target = http.createServer((req, res) => {
    const ch = []
    req.on("data", (c) => ch.push(c))
    req.on("end", () => {
      hits.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(ch).toString("utf8") })
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ id: "resp", object: "response", output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } }))
    })
  })
  await new Promise((r) => target.listen(0, "127.0.0.1", r))
  t.after(async () => { try { target.closeAllConnections?.() } catch {}; await new Promise((r) => target.close(r)) })
  const lp = await startLoopProxy({ relayUrl: `http://127.0.0.1:${target.address().port}/v1` })
  t.after(() => { try { lp.close() } catch {} })
  assert.match(lp.url, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  lp.setOverride("th-A", { temperature: 0.1, reasoning_effort: "persistent" })
  lp.setOverride("th-B", { top_p: 0.5 })
  const post = (thread, body = {}) => fetch(`${lp.url}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", "session-id": thread, authorization: "Bearer relay-key", "user-agent": "codex_cli_rs/0.180.0", originator: "codex_cli_rs" },
    body: JSON.stringify({ model: "gpt-6-sol", prompt_cache_key: thread, stream: false, input: [], ...body }),
  })
  for (const th of ["th-A", "th-B", "th-C"]) { const r = await post(th); assert.equal(r.status, 200); await r.json() }
  assert.equal(hits.length, 3)
  const [hA, hB, hC] = hits
  assert.equal(hA.url, "/v1/responses")
  assert.equal(hA.headers.authorization, "Bearer relay-key")
  assert.equal(hA.headers["user-agent"], "codex_cli_rs/0.180.0")
  assert.equal(hA.headers.originator, "codex_cli_rs")
  const bA = JSON.parse(hA.body)
  assert.equal(bA.temperature, 0.1)
  assert.deepEqual(bA.reasoning, { effort: "persistent" })
  assert.equal("top_p" in bA, false)
  const bB = JSON.parse(hB.body)
  assert.equal(bB.top_p, 0.5)
  assert.equal("temperature" in bB, false)
  assert.equal("reasoning" in bB, false)
  const bC = JSON.parse(hC.body)
  assert.equal("temperature" in bC, false)
  assert.equal("top_p" in bC, false)
  await sleep(20)
  assert.equal(lp.modelCallsFor("th-A"), 1)
  assert.equal(lp.modelCallsFor("th-B"), 1)
  assert.equal(lp.callUsagesFor("th-A").length, 1)
  assert.equal(lp.callUsagesFor("th-A")[0].inputTokens, 3)
  assert.deepEqual(lp.getOverride("th-A"), { temperature: 0.1, reasoning_effort: "persistent" })
  lp.setOverride("th-A", null)
  await (await post("th-A")).json()
  const bA2 = JSON.parse(hits[3].body)
  assert.equal("temperature" in bA2, false)
  assert.equal("reasoning" in bA2, false)
  assert.equal(lp.modelCallsFor("th-A"), 2)
})

test("24b. loopproxy: upstream requests go through the plugin fetch (provider proxy)", async (t) => {
  // Target relay + a local forward proxy on 127.0.0.1. The fake host fetch routes through the
  // proxy only when the AsyncLocalStorage context (Magpie's per-provider proxy) is set.
  const hits = []
  const target = http.createServer((req, res) => {
    const ch = []
    req.on("data", (c) => ch.push(c))
    req.on("end", () => {
      hits.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(ch).toString("utf8") })
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ id: "resp", object: "response", output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } }))
    })
  })
  await new Promise((r) => target.listen(0, "127.0.0.1", r))
  t.after(async () => { try { target.closeAllConnections?.() } catch {}; await new Promise((r) => target.close(r)) })
  const proxied = []
  const proxy = http.createServer((req, res) => {
    proxied.push({ method: req.method, url: req.url })
    const u = new URL(req.url)
    const up = http.request({ hostname: u.hostname, port: u.port, method: req.method, path: u.pathname + u.search, headers: req.headers }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers)
      upRes.pipe(res)
    })
    up.on("error", () => { res.writeHead(502); res.end() })
    req.pipe(up)
  })
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r))
  t.after(async () => { try { proxy.closeAllConnections?.() } catch {}; await new Promise((r) => proxy.close(r)) })
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
  const via = new AsyncLocalStorage()
  const hostFetch = (url, init = {}) => new Promise((resolve, reject) => {
    const p = via.getStore()
    if (!p) { fetch(url, init).then(resolve, reject); return }
    const pu = new URL(p)
    const headers = { ...(init.headers || {}) }
    const body = init.body ? Buffer.from(init.body) : null
    if (body) headers["content-length"] = String(body.length)
    const req = http.request({ hostname: pu.hostname, port: pu.port, method: init.method || "GET", path: String(url), headers }, (res) => {
      const ch = []
      res.on("data", (c) => ch.push(c))
      res.on("end", () => resolve(new Response(Buffer.concat(ch), { status: res.statusCode, headers: res.headers })))
    })
    req.on("error", reject)
    if (init.signal) init.signal.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true })
    if (body) req.write(body)
    req.end()
  })
  let lp
  await via.run(proxyUrl, async () => { lp = await startLoopProxy({ relayUrl: `http://127.0.0.1:${target.address().port}/v1`, fetchImpl: hostFetch }) })
  t.after(() => { try { lp.close() } catch {} })
  lp.setOverride("th-P", { temperature: 0.4 })
  const r = await fetch(`${lp.url}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", "session-id": "th-P", authorization: "Bearer relay-key", "user-agent": "codex_cli_rs/0.180.0", originator: "codex_cli_rs" },
    body: JSON.stringify({ model: "gpt-6-sol", prompt_cache_key: "th-P", stream: false, input: [] }),
  })
  assert.equal(r.status, 200)
  assert.equal((await r.json()).id, "resp")
  assert.equal(proxied.length, 1, "upstream request went through the proxy")
  assert.equal(proxied[0].method, "POST")
  assert.equal(proxied[0].url, `http://127.0.0.1:${target.address().port}/v1/responses`)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].url, "/v1/responses")
  assert.equal(hits[0].headers.authorization, "Bearer relay-key")
  assert.equal(hits[0].headers["user-agent"], "codex_cli_rs/0.180.0")
  assert.equal(hits[0].headers.originator, "codex_cli_rs")
  assert.equal(JSON.parse(hits[0].body).temperature, 0.4)
  await sleep(20)
  assert.equal(lp.modelCallsFor("th-P"), 1)
  assert.equal(lp.callUsagesFor("th-P")[0].inputTokens, 3)
})

test("25. usage is reported per leg: two model calls in one leg sum; each chain leg reports its own", async (t) => {
  const { loader } = await makePlugin(t)
  const jb = await (await ask(loader, [{ role: "user", content: "SCENARIO:burst x" }])).json()
  assert.equal(jb.choices[0].message.content, "BURST-DONE")
  assert.equal(jb.usage.prompt_tokens, 22)
  assert.equal(jb.usage.completion_tokens, 8)
  assert.equal(jb.usage.total_tokens, 30)
  assert.equal(jb.usage.prompt_tokens_details.cached_tokens, 4)
  assert.equal(jb.usage.completion_tokens_details.reasoning_tokens, 2)

  const tools = [WEATHER_TOOL, LOOKUP_TOOL]
  const req1 = [{ role: "user", content: "SCENARIO:chain x" }]
  const j1 = await (await ask(loader, req1, { tools })).json()
  assert.equal(j1.choices[0].finish_reason, "tool_calls")
  assert.deepEqual([j1.usage.prompt_tokens, j1.usage.completion_tokens, j1.usage.total_tokens], [11, 4, 15])
  const tc1 = j1.choices[0].message.tool_calls[0]
  const req2 = [...req1, { role: "assistant", content: null, tool_calls: [tc1] }, { role: "tool", tool_call_id: tc1.id, content: "21C" }]
  const j2 = await (await ask(loader, req2, { tools })).json()
  assert.equal(j2.choices[0].finish_reason, "tool_calls")
  assert.equal(j2.choices[0].message.content, "TOOLRESULT<21C>\n step2 ")
  assert.deepEqual([j2.usage.prompt_tokens, j2.usage.completion_tokens, j2.usage.total_tokens], [11, 4, 15])
  const tc2 = j2.choices[0].message.tool_calls[0]
  const req3 = [...req2, { role: "assistant", content: null, tool_calls: [tc2] }, { role: "tool", tool_call_id: tc2.id, content: "Paris" }]
  const j3 = await (await ask(loader, req3, { tools })).json()
  assert.equal(j3.choices[0].finish_reason, "stop")
  assert.match(j3.choices[0].message.content, /TOOLRESULT<Paris>/)
  assert.deepEqual([j3.usage.prompt_tokens, j3.usage.completion_tokens, j3.usage.total_tokens], [11, 4, 15])
})

test("26. failed continuation leg after partial text: content then in-band 429 error frame then [DONE]", async (t) => {
  const { loader } = await makePlugin(t)
  const req1 = [{ role: "user", content: "SCENARIO:parkfail x" }]
  const evs1 = await readSse(await ask(loader, req1, { stream: true, tools: [WEATHER_TOOL] }))
  const tc = toolCallsOf(evs1)[0]
  assert.ok(tc?.id)
  assert.equal(finishOf(evs1).choices[0].finish_reason, "tool_calls")
  const req2 = [...req1, { role: "assistant", content: null, tool_calls: [{ id: tc.id, type: "function", function: { name: "get_weather", arguments: tc.function.arguments } }] }, { role: "tool", tool_call_id: tc.id, content: "21C" }]
  const res2 = await ask(loader, req2, { stream: true, tools: [WEATHER_TOOL] })
  assert.equal(res2.status, 200)
  const evs2 = await readSse(res2)
  assert.equal(contentOf(evs2), "PARTIAL2 ")
  const errFrame = evs2.find((e) => !isDone(e) && e.error)
  assert.ok(errFrame, "in-band error frame expected: " + JSON.stringify(evs2).slice(0, 300))
  assert.equal(errFrame.error.code, "429")
  assert.equal(errFrame.error.type, "rate_limit_error")
  assert.match(errFrame.error.message, /Xingchi refused the request/)
  assert.equal(evs2.at(-1), "[DONE]")
  assert.equal(finishOf(evs2), undefined, "a failed leg never reports finish_reason stop")
})

test("27. concurrent turns keep separate loopproxy overrides (per-thread) on one app-server", async (t) => {
  const mr = await mockRelay(t)
  const { loader, baseDir, acct } = await makePlugin(t, { relay: mr.url, fetchImpl: (u, init) => fetch(u, init) })
  const tools = [WEATHER_TOOL, LOOKUP_TOOL]
  const msgA = [{ role: "user", content: "SCENARIO:burstpark A" }]
  const msgB = [{ role: "user", content: "SCENARIO:burstpark B" }]
  const [resA, resB] = await Promise.all([
    ask(loader, msgA, { stream: true, tools, temperature: 0.15, max_tokens: 111, tool_choice: "required" }),
    ask(loader, msgB, { stream: true, tools, temperature: 0.85, max_tokens: 222, tool_choice: { type: "function", function: { name: "get_weather" } } }),
  ])
  assert.equal(resA.status, 200)
  assert.equal(resB.status, 200)
  const evsA = await readSse(resA)
  const evsB = await readSse(resB)
  const tcA = toolCallsOf(evsA)[0]
  const tcB = toolCallsOf(evsB)[0]
  assert.ok(tcA?.id && tcB?.id)
  assert.equal(finishOf(evsA).choices[0].finish_reason, "tool_calls")
  assert.equal(finishOf(evsB).choices[0].finish_reason, "tool_calls")
  const group = () => {
    const m = new Map()
    for (const g of mr.got) {
      const k = g.headers["session-id"]
      if (!m.has(k)) m.set(k, [])
      m.get(k).push(g)
    }
    return m
  }
  const byThread = group()
  const thA = [...byThread.keys()].find((k) => byThread.get(k).some((g) => g.body?.temperature === 0.15))
  const thB = [...byThread.keys()].find((k) => byThread.get(k).some((g) => g.body?.temperature === 0.85))
  assert.ok(thA && thB && thA !== thB, "each turn's POSTs carry its own thread id: " + JSON.stringify([...byThread.keys()]))
  assert.equal(byThread.get(thA).length, 2)
  assert.equal(byThread.get(thB).length, 2)
  for (const g of byThread.get(thA)) {
    assert.equal(g.body.temperature, 0.15)
    assert.equal(g.body.max_output_tokens, 111)
    assert.equal(g.body.tool_choice, "required")
  }
  for (const g of byThread.get(thB)) {
    assert.equal(g.body.temperature, 0.85)
    assert.equal(g.body.max_output_tokens, 222)
    assert.deepEqual(g.body.tool_choice, { type: "function", name: "get_weather" })
  }
  assert.equal(spawnCount(eventsOf(baseDir, acct)), 1)

  // continuation A keeps its overrides
  const reqA2 = [...msgA, { role: "assistant", content: null, tool_calls: [{ id: tcA.id, type: "function", function: { name: "get_weather", arguments: tcA.function.arguments } }] }, { role: "tool", tool_call_id: tcA.id, content: "21C" }]
  const resA2 = await ask(loader, reqA2, { stream: true, tools, temperature: 0.15, max_tokens: 111, tool_choice: "required" })
  assert.equal(resA2.status, 200)
  const evsA2 = await readSse(resA2)
  assert.match(contentOf(evsA2), /^TOOLRESULT<21C>/)
  assert.equal(finishOf(evsA2).choices[0].finish_reason, "stop")
  assert.equal(group().get(thA).length, 3)
  for (const g of group().get(thA)) {
    assert.equal(g.body.temperature, 0.15)
    assert.equal(g.body.max_output_tokens, 111)
    assert.equal(g.body.tool_choice, "required")
  }
  const evs = eventsOf(baseDir, acct)
  await until(() => evs.includes("unsub:" + thA), 4000)
  assert.ok(!evs.some((e) => e.startsWith("interrupt:")), "no turn was interrupted while another conversation ran")
  assert.ok(!evs.includes("unsub:" + thB), "B is still parked")

  // continuation B without overrides: configure() replaces them, the wire body carries none
  const reqB2 = [...msgB, { role: "assistant", content: null, tool_calls: [{ id: tcB.id, type: "function", function: { name: "get_weather", arguments: tcB.function.arguments } }] }, { role: "tool", tool_call_id: tcB.id, content: "21C" }]
  const resB2 = await ask(loader, reqB2, { stream: true, tools })
  assert.equal(resB2.status, 200)
  const evsB2 = await readSse(resB2)
  assert.match(contentOf(evsB2), /^TOOLRESULT<21C>/)
  assert.equal(finishOf(evsB2).choices[0].finish_reason, "stop")
  const postsB = group().get(thB)
  assert.equal(postsB.length, 3)
  assert.equal(postsB[2].body.temperature, undefined)
  assert.equal(postsB[2].body.max_output_tokens, undefined)
  assert.equal(postsB[2].body.tool_choice, undefined)

  // a fresh conversation C on the same process inherits nothing
  const resC = await ask(loader, [{ role: "user", content: "SCENARIO:deltas C" }])
  assert.equal(resC.status, 200)
  assert.equal((await resC.json()).choices[0].message.content, "HELLO FROM FAKE")
  const postC = mr.got.find((g) => g.headers["session-id"] !== thA && g.headers["session-id"] !== thB)
  assert.ok(postC, "C made a model call")
  assert.equal(postC.body.temperature, undefined)
  assert.equal(postC.body.tool_choice, undefined)
  assert.equal(spawnCount(eventsOf(baseDir, acct)), 1)
})

test("28. host contract: options from 2nd arg win, no auth.options, models/config merge, real T3 request", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-t3-host-"))
  const input = { directory: dir, magpie: { option: () => false, options: () => ({ t3: false }) } }
  const p = await CodexXingchiPlugin(input, { binary: FAKE_AS, t3: "true", gateMs: 4000, maxConcurrent: 3, autoInstallCodex: "false", fetch: () => { throw new Error("net guard") } })
  t.after(async () => { try { p.close() } catch {}; await sleep(80); try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  assert.equal(p.auth.provider, ID)
  assert.equal(p.auth.maxConcurrency, 3)
  assert.equal("options" in p.auth, false)
  assert.equal(p.auth.methods[0].type, "api")
  assert.ok(p.auth.methods[0].prompts.some((x) => x.key === "apiKey" && x.type === "password"))
  assert.ok(p.auth.methods[0].prompts.some((x) => x.key === "baseUrl" && x.type === "text"))

  const auth = { key: KEY, metadata: { baseUrl: RELAY } }
  const listed = await p.provider.models({ id: ID, models: { "gpt-6-sol": { name: "Custom", tool_call: false } } }, { auth })
  assert.deepEqual(Object.keys(listed), ["gpt-6-sol"])
  assert.equal(listed["gpt-6-sol"].name, "Custom")
  assert.equal(listed["gpt-6-sol"].tool_call, true, "stale tool_call:false is replaced")
  assert.equal(listed[Symbol.for("magpie.fellBack")], true, "unreachable relay -> fallback list flag")

  const cfg = { provider: { [ID]: { name: "My Xingchi", models: { "gpt-6-sol": { name: "Custom", tool_call: false, modalities: { input: ["text"], output: ["text"] }, note: "mine" } } } } }
  await p.config(cfg)
  const prov = cfg.provider[ID]
  assert.equal(prov.name, "My Xingchi")
  assert.equal(prov.npm, "@ai-sdk/openai-compatible")
  assert.equal(prov.api, VIRTUAL_API)
  assert.deepEqual(Object.keys(prov.models), ["gpt-6-sol"])
  assert.equal(prov.models["gpt-6-sol"].name, "Custom")
  assert.equal(prov.models["gpt-6-sol"].tool_call, true)
  assert.deepEqual(prov.models["gpt-6-sol"].modalities.input, ["text", "image"])
  assert.equal(prov.models["gpt-6-sol"].note, "mine")

  const loader = await p.auth.loader(async () => ({ type: "api", key: KEY, metadata: { baseUrl: RELAY } }))
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", { method: "POST", body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "SCENARIO:ok host check" }], stream: true }) })
  assert.equal(res.status, 200)
  const evs = await readSse(res)
  assert.equal(contentOf(evs), "HELLO FROM FAKE")
  assert.equal(finishOf(evs).choices[0].finish_reason, "stop")
})

test("29. multi-call re-anchor loop keeps one chat id across 5 tool rounds", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t, { maxRelayTurns: 1, maxConcurrent: 1, contTtlSeconds: 5 })
  const tools = [WEATHER_TOOL]
  let msgs = [{ role: "user", content: "SCENARIO:counter run 5 tool steps" }]
  let firstId = null
  let final = null
  for (let step = 0; step < 8; step++) {
    const res = await ask(loader, msgs, { stream: true, tools })
    assert.equal(res.status, 200, "step " + step)
    const evs = await readSse(res)
    if (firstId === null) firstId = evs[0].id
    assert.equal(evs[0].id, firstId, "same chatcmpl id across re-anchors (step " + step + ")")
    if (finishOf(evs)?.choices[0]?.finish_reason === "stop") { final = { evs, step }; break }
    const tcs = toolCallsOf(evs)
    assert.equal(tcs.length, 1, "step " + step + " parks exactly one call")
    msgs = [
      ...msgs,
      { role: "assistant", content: null, tool_calls: [{ id: tcs[0].id, type: "function", function: { name: tcs[0].function.name, arguments: tcs[0].function.arguments } }] },
      { role: "tool", tool_call_id: tcs[0].id, content: "ANSWER:get_weather" },
    ]
  }
  assert.ok(final, "loop reached the stop")
  assert.equal(final.step, 5)
  assert.equal(contentOf(final.evs), "ALL5DONE:5")
  const evs = eventsOf(baseDir, acct)
  const threads = evs.filter((e) => e.startsWith("thread:")).map((e) => e.slice(7))
  assert.deepEqual(threads, ["th-1", "th-3", "th-5", "th-7", "th-9", "th-11"])
  assert.deepEqual(evs.filter((e) => e.startsWith("inject:")), ["inject:th-3:3", "inject:th-5:5", "inject:th-7:7", "inject:th-9:9", "inject:th-11:11"])
  assert.ok(evs.includes("interrupt:th-1") && evs.includes("unsub:th-1"))
  assert.equal(spawnCount(evs), 1)
  for (let i = 0; i < 3; i++) {
    const r = await ask(loader, [{ role: "user", content: "SCENARIO:deltas after " + i }], { stream: true })
    assert.equal(r.status, 200)
    assert.equal(contentOf(await readSse(r)), "HELLO FROM FAKE")
  }
})

test("30. mcp tool names are aliased on the wire and mapped back; local thread/start rejection is a 400", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t)
  const mcpTool = { type: "function", function: { name: "mcp__demo__lookup", description: "demo", parameters: { type: "object", properties: { title: { type: "string" } } } } }
  const mcpName = wireToolNameFor("mcp__demo__lookup")
  assert.notEqual(mcpName, "mcp__demo__lookup")
  const req1 = [{ role: "user", content: "SCENARIO:mcptool go" }]
  const res1 = await ask(loader, req1, { tools: [mcpTool] })
  assert.equal(res1.status, 200)
  const j1 = await res1.json()
  assert.equal(j1.choices[0].finish_reason, "tool_calls")
  const tc = j1.choices[0].message.tool_calls[0]
  assert.equal(tc.function.name, "mcp__demo__lookup", "caller sees the original tool name")
  assert.deepEqual(JSON.parse(tc.function.arguments), { title: "demo" })
  const req2 = [...req1, { role: "assistant", content: null, tool_calls: [{ id: tc.id, type: "function", function: { name: tc.function.name, arguments: tc.function.arguments } }] }, { role: "tool", tool_call_id: tc.id, content: "ok" }]
  const res2 = await ask(loader, req2, { tools: [mcpTool] })
  assert.equal(res2.status, 200)
  const j2 = await res2.json()
  assert.equal(j2.choices[0].finish_reason, "stop")
  assert.equal(j2.choices[0].message.content, "MCPOK:" + mcpName, "the wire alias reached codex's dynamicTools")

  const badTool = { type: "function", function: { name: "broken_tool", description: "REJECT_SCHEMA", parameters: { type: "object" } } }
  const res3 = await ask(loader, [{ role: "user", content: "hi" }], { tools: [badTool] })
  assert.equal(res3.status, 400)
  assert.equal(res3.headers.get("x-magpie-no-retry"), "true")
  assert.match((await res3.json()).error.message, /dynamic tool input schema/)
  assert.ok(eventsOf(baseDir, acct).some((e) => e.startsWith("thread-reject:dynamic tool input schema is not supported: broken_tool")))
})

test("31. codex built-in message_user calls are refused locally, never surfaced as tool_calls", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t)
  const bashTool = { type: "function", function: { name: "Bash", description: "run a command", parameters: { type: "object", properties: { command: { type: "string" } } } } }
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:msguser x" }], { tools: [bashTool] })
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.choices[0].finish_reason, "stop")
  assert.ok(j.choices[0].message.content.startsWith("MSGUSER_REFUSED:"), j.choices[0].message.content)
  assert.equal(j.choices[0].message.tool_calls, undefined)
  const evs = eventsOf(baseDir, acct)
  assert.ok(evs.includes("answer:cc_mu1:fail"), "the built-in call is answered with a failure: " + JSON.stringify(evs))
})

test("32. isolated threads: developerInstructions carry the stripped system prompt, native base instructions stay", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [
    { role: "system", content: "You are Claude Code, Anthropic's CLI for Claude.\nKeep answers concise." },
    { role: "user", content: "SCENARIO:echo hi" },
  ], { tools: [WEATHER_TOOL] })
  assert.equal(res.status, 200)
  const content = (await res.json()).choices[0].message.content
  assert.match(content, /TOOLS:get_weather\|eph:true\|iso:true\|envs:0\|injfc:none\|env:clean\|argv:clean\|/)
  const m = /\|dev=([^|]*)\|base=([^|]*)\|effort=/.exec(content)
  assert.ok(m, "dev/base segments present: " + content)
  assert.equal(decodeURIComponent(m[1]), "Keep answers concise.")
  assert.equal(decodeURIComponent(m[2]), BRIDGE_BASE_INSTRUCTIONS)
})

test("33. stateless recovery: a tool result with no live parked turn replays the round natively", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t)
  const msgs = [
    { role: "user", content: "SCENARIO:replayinfo start" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_a1", type: "function", function: { name: "get_weather", arguments: '{"city":"A"}' } }] },
    { role: "tool", tool_call_id: "call_a1", content: "done A" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_b1", type: "function", function: { name: "lookup", arguments: '{"q":"B"}' } }] },
    { role: "tool", tool_call_id: "call_b1", content: "done B" },
  ]
  const res = await ask(loader, msgs, { stream: true, tools: [WEATHER_TOOL, LOOKUP_TOOL] })
  assert.equal(res.status, 200)
  const evs = await readSse(res)
  assert.equal(contentOf(evs), "REPLAY:fc=2,fco=2,imgOuts=0,roles=user,lastout=done B,turnParts=0")
  assert.equal(finishOf(evs).choices[0].finish_reason, "stop")
  assert.ok(eventsOf(baseDir, acct).includes("inject:th-1:5"))
})

test("34. buildReplayPlan: native replay of recent rounds, folded summary, orphan notes, fc and char budgets", () => {
  const msgs = [{ role: "system", content: "SYS RULES" }]
  for (let r = 0; r < 6; r++) {
    msgs.push({ role: "user", content: "u" + r })
    msgs.push({ role: "assistant", content: r === 2 ? "note two" : null, tool_calls: [{ id: "call_r" + r, type: "function", function: { name: r === 5 ? "mcp__srv__alias" : "tool" + r, arguments: JSON.stringify({ n: r }) } }] })
    msgs.push({ role: "tool", tool_call_id: "call_r" + r, content: "res-" + r })
  }
  msgs.push({ role: "user", content: "u-trailing" })
  const plan = buildReplayPlan({ normalized: normalizeMessages(msgs), origToWire: { mcp__srv__alias: "alias_wire_5" }, maxReplayTurns: 3 })
  assert.equal(plan.systemPrompt, "SYS RULES")
  assert.equal(plan.replayedRounds, 3)
  assert.equal(plan.replayedFcCount, 3)
  const fcs = plan.injectItems.filter((i) => i.type === "function_call")
  const fcos = plan.injectItems.filter((i) => i.type === "function_call_output")
  assert.deepEqual(fcs.map((f) => f.name), ["tool3", "tool4", "alias_wire_5"])
  assert.equal(fcs[2].arguments, '{"n":5}')
  assert.equal(fcs[2].call_id, "call_r5")
  assert.match(fcs[0].id, /^fc_[a-f0-9]{16}$/)
  assert.deepEqual(fcos.map((f) => f.output), ["res-3", "res-4", "res-5"])
  assert.equal(plan.injectItems.filter((i) => i.type === "message" && i.role === "assistant").length, 0)
  const folded = plan.injectItems[0]
  assert.equal(folded.type, "message")
  assert.equal(folded.role, "user")
  const foldedText = folded.content[0].text
  assert.ok(foldedText.startsWith("Earlier conversation context (reference summary):\n"))
  assert.ok(foldedText.includes("res-0") && foldedText.includes("res-2") && foldedText.includes("note two"))
  assert.ok(!foldedText.includes("res-3"))
  assert.deepEqual(plan.turnInput, [{ type: "text", text: "u-trailing" }])

  const planNoTail = buildReplayPlan({ normalized: normalizeMessages(msgs.slice(0, -1)), maxReplayTurns: 3 })
  assert.deepEqual(planNoTail.turnInput, [])

  // orphan tool row -> folded as a user note, never as an unmatched function_call_output
  const orphan = normalizeMessages([
    { role: "user", content: "hi" },
    { role: "tool", tool_call_id: "call_x", content: "orphan-data" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_y", type: "function", function: { name: "t", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_y", content: "ok" },
    { role: "user", content: "again" },
  ])
  const pOrphan = buildReplayPlan({ normalized: orphan })
  assert.ok(pOrphan.injectItems[0].content[0].text.includes("Tool result: orphan-data"))
  assert.equal(pOrphan.injectItems.filter((i) => i.type === "function_call_output").length, 1)
  assert.equal(pOrphan.replayedFcCount, 1)
  assert.deepEqual(pOrphan.turnInput, [{ type: "text", text: "again" }])

  // parallel calls multiply function_call items: maxReplayFc caps the total
  const par = []
  for (let r = 0; r < 12; r++) {
    par.push({ role: "assistant", content: null, tool_calls: [
      { id: "call_p" + r + "a", type: "function", function: { name: "w", arguments: "{}" } },
      { id: "call_p" + r + "b", type: "function", function: { name: "w", arguments: "{}" } },
    ] })
    par.push({ role: "tool", tool_call_id: "call_p" + r + "a", content: "a" + r })
    par.push({ role: "tool", tool_call_id: "call_p" + r + "b", content: "b" + r })
  }
  const pPar = buildReplayPlan({ normalized: normalizeMessages(par), maxReplayTurns: 20, maxReplayFc: 25 })
  assert.equal(pPar.replayedFcCount, 24)
  assert.ok(pPar.replayedFcCount <= 25 && pPar.replayedFcCount >= 10)

  // char budget drops the oldest injected pairs after the folded summary, never leaving an orphan fco
  const big = "x".repeat(30000)
  const heavy = [{ role: "user", content: "start" }]
  for (let r = 0; r < 4; r++) {
    heavy.push({ role: "assistant", content: null, tool_calls: [{ id: "call_c" + r, type: "function", function: { name: "t", arguments: "{}" } }] })
    heavy.push({ role: "tool", tool_call_id: "call_c" + r, content: big + r })
  }
  const pHeavy = buildReplayPlan({ normalized: normalizeMessages(heavy), maxReplayTurns: 4, charBudget: 40000 })
  assert.deepEqual(pHeavy.injectItems.map((i) => i.type), ["message", "function_call", "function_call_output"])
  assert.equal(pHeavy.replayedFcCount, 1)
  assert.equal(pHeavy.injectItems[2].output, big + "3")
})

test("35. tool results with images survive natively: live continuation and stateless replay", async (t) => {
  const { loader } = await makePlugin(t)
  const pngUrl = "data:image/png;base64," + PNG_B64
  const req1 = [{ role: "user", content: "SCENARIO:imagecheck look" }]
  const evs1 = await readSse(await ask(loader, req1, { stream: true, tools: [WEATHER_TOOL] }))
  const tc = toolCallsOf(evs1)[0]
  assert.ok(tc?.id)
  const req2 = [...req1, { role: "assistant", content: null, tool_calls: [{ id: tc.id, type: "function", function: { name: "get_weather", arguments: tc.function.arguments } }] }, { role: "tool", tool_call_id: tc.id, content: [{ type: "text", text: "21C" }, { type: "image_url", image_url: { url: pngUrl } }] }]
  const evs2 = await readSse(await ask(loader, req2, { stream: true, tools: [WEATHER_TOOL] }))
  assert.equal(contentOf(evs2), "IMGCHECK:lastImgs=1:turnImgs=0:turnAuds=0:lastAuds=0:steerImg=0:steerAud=0:steerTxt=")
  assert.equal(finishOf(evs2).choices[0].finish_reason, "stop")

  const msgs = [
    { role: "user", content: "SCENARIO:replayinfo start" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_a1", type: "function", function: { name: "get_weather", arguments: '{"city":"A"}' } }] },
    { role: "tool", tool_call_id: "call_a1", content: [{ type: "text", text: "took" }, { type: "image_url", image_url: { url: pngUrl } }] },
  ]
  const evs3 = await readSse(await ask(loader, msgs, { stream: true, tools: [WEATHER_TOOL] }))
  assert.match(contentOf(evs3), /^REPLAY:fc=1,fco=1,imgOuts=1,roles=user,lastout=\[/)
})

test("36. remote image SSRF guards and fetch behavior", async (t) => {
  const priv = ["127.0.0.1", "10.1.2.3", "172.16.5.4", "172.31.255.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fc00::1", "fd12::1", "ff02::1", "[::1]", "::ffff:127.0.0.1", ""]
  for (const ip of priv) assert.equal(isPrivateOrLocalIp(ip), true, ip + " must be private/local")
  const pub = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111"]
  for (const ip of pub) assert.equal(isPrivateOrLocalIp(ip), false, ip + " must be public")

  const pubDns = async () => [{ address: "93.184.216.34", family: 4 }]
  const privDns = async () => [{ address: "10.0.0.5", family: 4 }]
  assert.deepEqual(await assertPublicHttpsUrl("not a url", pubDns), { ok: false, reason: "invalid URL" })
  assert.deepEqual(await assertPublicHttpsUrl("http://example.com/a.png", pubDns), { ok: false, reason: "only https image URLs allowed" })
  assert.deepEqual(await assertPublicHttpsUrl("https://user:pass@example.com/a.png", pubDns), { ok: false, reason: "URL credentials not allowed" })
  assert.deepEqual(await assertPublicHttpsUrl("https://localhost/a.png", pubDns), { ok: false, reason: "local hostname blocked" })
  assert.deepEqual(await assertPublicHttpsUrl("https://svc.internal/a.png", pubDns), { ok: false, reason: "local hostname blocked" })
  assert.deepEqual(await assertPublicHttpsUrl("https://127.0.0.1/a.png", pubDns), { ok: false, reason: "private/local IP blocked" })
  assert.deepEqual(await assertPublicHttpsUrl("https://[::1]/a.png", pubDns), { ok: false, reason: "private/local IP blocked" })
  assert.deepEqual(await assertPublicHttpsUrl("https://example.com/a.png", privDns), { ok: false, reason: "hostname resolves to private/local IP" })
  assert.deepEqual(await assertPublicHttpsUrl("https://example.com/a.png", async () => []), { ok: false, reason: "DNS returned no addresses" })
  assert.deepEqual(await assertPublicHttpsUrl("https://example.com/a.png", async () => { throw new Error("ENOTFOUND") }), { ok: false, reason: "DNS lookup failed" })
  const okRes = await assertPublicHttpsUrl("https://example.com/a.png", pubDns)
  assert.equal(okRes.ok, true)
  assert.equal(okRes.url.href, "https://example.com/a.png")

  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-t3-img-"))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (String(url).endsWith("ok.png")) return new Response(makePng(), { status: 200, headers: { "content-type": "image/png" } })
    if (String(url).endsWith("redir.png")) throw new TypeError("redirect")
    return new Response("nope", { status: 404 })
  }
  const out = await fetchRemoteImages(["https://example.com/ok.png", "https://example.com/redir.png"], dir, { fetchImpl, dnsLookup: pubDns })
  assert.equal(out.length, 1)
  assert.equal(out[0].url, "https://example.com/ok.png")
  assert.ok(out[0].dataUrl.startsWith("data:image/png;base64,"))
  assert.ok(existsSync(out[0].file))
  assert.equal(calls[0].init.redirect, "error")
  assert.equal("authorization" in calls[0].init.headers, false)
})

test("37. parked state is per account: a different relay key starts a fresh thread", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-t3-xkey-"))
  const dirOpt = path.join(dir, "plugin-dir")
  const mk = async (key) => {
    const p = await CodexXingchiPlugin({ directory: dirOpt }, { binary: FAKE_AS, gateMs: 4000, maxConcurrent: 4, timeoutSeconds: 60, t3: "true", autoInstallCodex: "false", fetch: () => { throw new Error("net guard") } })
    return { p, loader: await p.auth.loader(async () => ({ type: "api", key, metadata: { baseUrl: RELAY } })) }
  }
  const A = await mk("sk-key-alpha")
  const B = await mk("sk-key-beta")
  t.after(async () => { try { A.p.close() } catch {}; try { B.p.close() } catch {}; await sleep(80); try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  const req1 = [{ role: "user", content: "SCENARIO:tool x" }]
  const evsA = await readSse(await ask(A.loader, req1, { stream: true, tools: [WEATHER_TOOL] }))
  const tc = toolCallsOf(evsA)[0]
  assert.ok(tc?.id)
  const req2 = [...req1, { role: "assistant", content: null, tool_calls: [{ id: tc.id, type: "function", function: { name: "get_weather", arguments: tc.function.arguments } }] }, { role: "tool", tool_call_id: tc.id, content: "21C" }]
  const resB = await ask(B.loader, req2, { tools: [WEATHER_TOOL] })
  assert.equal(resB.status, 200)
  const jB = await resB.json()
  assert.equal(jB.choices[0].finish_reason, "tool_calls")
  const tcB = jB.choices[0].message.tool_calls[0]
  assert.notEqual(tcB.id, tc.id)
  const evsA2 = eventsOf(path.join(dirOpt, "data", "magpie-codex-xingchi"), acctOf("sk-key-alpha"))
  assert.ok(!evsA2.some((e) => e.startsWith("interrupt:")), "B never touches A's parked turn")
  assert.ok(evsA2.includes("thread:th-1"))
})

test("38. binary candidate order and platform/arch tables", () => {
  const home = path.join(os.tmpdir(), "xc-home-fake")
  const binDir = path.join(os.tmpdir(), "xc-bin-fake")
  const baseDir = path.join(os.tmpdir(), "xc-base-fake")
  const win = listBinaryCandidates({ option: "C:/opt/codex.exe", env: { CODEX_BIN: "C:/env/codex.exe", PATH: binDir }, baseDir, platform: "win32", arch: "x64", homedir: home })
  assert.equal(win[0], "C:/opt/codex.exe")
  assert.equal(win[1], "C:/env/codex.exe")
  assert.equal(win[2], managedBinaryPath(baseDir, { platform: "win32", arch: "x64" }))
  assert.ok(win.includes(path.join(home, ".local", "bin", "codex.exe")))
  assert.ok(win.includes(path.join(binDir, "codex.exe")))
  assert.ok(win.includes(path.join(binDir, "codex.cmd")))

  const lin = listBinaryCandidates({ env: { PATH: "/usr/bin" }, baseDir, platform: "linux", arch: "arm64", homedir: home })
  assert.equal(lin[0], managedBinaryPath(baseDir, { platform: "linux", arch: "arm64" }))
  assert.ok(lin[0].includes(path.join("install", "0.180.0", "vendor", "aarch64-unknown-linux-musl", "bin", "codex")))
  assert.ok(lin.includes("/usr/local/bin/codex"))
  assert.ok(lin.includes(path.join(home, ".local", "bin", "codex")))
  assert.ok(lin.includes(path.join("/usr/bin", "codex")))

  assert.equal(platformTag("darwin", "arm64"), "darwin-arm64")
  assert.equal(platformTag("linux", "x64"), "linux-x64")
  assert.equal(tripleFor("win32", "x64"), "x86_64-pc-windows-msvc")
  assert.equal(tripleFor("win32", "arm64"), "aarch64-pc-windows-msvc")
  assert.equal(tripleFor("linux", "x64"), "x86_64-unknown-linux-musl")
  assert.equal(tripleFor("darwin", "x64"), "x86_64-apple-darwin")
  assert.equal(tripleFor("freebsd", "x64"), "x86_64-unknown-linux-musl", "unknown platforms fall back to the linux tag")
  assert.equal(managedBinaryPath(null, { platform: "linux", arch: "x64" }), null)
})

test("39. installCodexBinary: extracts the platform tarball into the managed cache, idempotent", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-t3-install-"))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  const platform = process.platform, arch = process.arch
  const triple = tripleFor(platform, arch)
  const exeName = platform === "win32" ? "codex.exe" : "codex"
  const src = path.join(dir, "src")
  const vendorBin = path.join(src, "package", "vendor", triple, "bin")
  mkdirSync(vendorBin, { recursive: true })
  writeFileSync(path.join(vendorBin, exeName), "#!/bin/sh\necho fake\n")
  writeFileSync(path.join(src, "package", "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.180.0" }))
  execFileSync("tar", ["-czf", "codex.tgz", "-C", "src", "package"], { cwd: dir })
  const tgzBytes = readFileSync(path.join(dir, "codex.tgz"))
  const baseDir = path.join(dir, "base")
  const urls = []
  const fetchImpl = async (url) => { urls.push(url); return new Response(tgzBytes, { status: 200, headers: { "content-type": "application/octet-stream" } }) }
  const target = await installCodexBinary({ baseDir, version: "0.180.0", fetchImpl })
  assert.equal(urls.length, 1)
  assert.equal(urls[0], `https://registry.npmjs.org/@openai/codex/-/codex-0.180.0-${platformTag(platform, arch)}.tgz`)
  assert.equal(target, managedBinaryPath(baseDir, { platform, arch, version: "0.180.0" }))
  assert.ok(existsSync(target))
  assert.equal(readFileSync(target, "utf8"), "#!/bin/sh\necho fake\n")
  assert.ok(!readdirSync(path.join(baseDir, "install")).some((n) => n.startsWith(".dl-")))
  const again = await installCodexBinary({ baseDir, version: "0.180.0", fetchImpl })
  assert.equal(again, target)
  assert.equal(urls.length, 1, "second call short-circuits without fetching")

  const src2 = path.join(dir, "src2")
  mkdirSync(path.join(src2, "package"), { recursive: true })
  writeFileSync(path.join(src2, "package", "package.json"), "{}")
  execFileSync("tar", ["-czf", "codex2.tgz", "-C", "src2", "package"], { cwd: dir })
  const tgz2Bytes = readFileSync(path.join(dir, "codex2.tgz"))
  await assert.rejects(() => installCodexBinary({ baseDir: path.join(dir, "base2"), version: "0.180.0", fetchImpl: async () => new Response(tgz2Bytes, { status: 200 }) }), /no vendor\//)
})

test("40. fcCount re-anchor: parallel calls count toward maxRelayTurns", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t, { maxRelayTurns: 2, maxConcurrent: 1 })
  const tools = [WEATHER_TOOL, LOOKUP_TOOL]
  const req1 = [{ role: "user", content: "SCENARIO:parallel parallel calls" }]
  const evs1 = await readSse(await ask(loader, req1, { stream: true, tools }))
  const id1 = evs1[0].id
  const tcs = toolCallsOf(evs1)
  assert.deepEqual(tcs.map((c) => c.function.name), ["get_weather", "lookup"])
  const req2 = [
    ...req1,
    { role: "assistant", content: null, tool_calls: tcs.map((c) => ({ id: c.id, type: "function", function: { name: c.function.name, arguments: c.function.arguments } })) },
    { role: "tool", tool_call_id: tcs[0].id, content: "ok1" },
    { role: "tool", tool_call_id: tcs[1].id, content: "ok2 SCENARIO:deltas" },
  ]
  const res2 = await ask(loader, req2, { stream: true, tools })
  assert.equal(res2.status, 200)
  const evs2 = await readSse(res2)
  assert.equal(evs2[0].id, id1)
  assert.equal(contentOf(evs2), "HELLO FROM FAKE")
  assert.equal(finishOf(evs2).choices[0].finish_reason, "stop")
  const evs = eventsOf(baseDir, acct)
  await until(() => evs.includes("unsub:th-1"), 4000)
  assert.ok(evs.includes("thread:th-3"))
  assert.ok(evs.includes("inject:th-3:5"), "summary + 2 function_call + 2 function_call_output: " + JSON.stringify(evs))
  assert.ok(evs.includes("interrupt:th-1"))
  assert.equal(spawnCount(evs), 1)
})

test("41. effort: pure resolution, and the wire effort reaches codex + loopproxy", async (t) => {
  assert.deepEqual(resolveEffort("max", ["low", "medium", "high"]), { codexEffort: "max", wireReasoningEffort: null })
  assert.deepEqual(resolveEffort("ultra", []), { codexEffort: "ultra", wireReasoningEffort: null })
  assert.deepEqual(resolveEffort("persistent", []), { codexEffort: "max", wireReasoningEffort: null })
  assert.deepEqual(resolveEffort("persistent", ["low", "persistent"]), { codexEffort: "max", wireReasoningEffort: "persistent" })
  assert.deepEqual(resolveEffort("bogus", ["low"]), { codexEffort: null, wireReasoningEffort: null })
  assert.deepEqual(resolveEffort(null, ["low"]), { codexEffort: null, wireReasoningEffort: null })
  assert.equal(pickRequestedEffort("high", { reasoning_effort: "low" }), "high")
  assert.equal(pickRequestedEffort(null, { reasoning_effort: "low", reasoningEffort: "high" }), "low")
  assert.equal(pickRequestedEffort("", { reasoningEffort: "high", reasoning: { effort: "medium" } }), "high")
  assert.equal(pickRequestedEffort(null, { reasoning: { effort: "medium" }, effort: "low" }), "medium")
  assert.equal(pickRequestedEffort(null, { reasoning: "xhigh" }), "xhigh")
  assert.equal(pickRequestedEffort(null, { effort: "low" }), "low")
  assert.equal(pickRequestedEffort(null, { reasoning_effort: "off" }), "minimal")
  assert.equal(pickRequestedEffort(null, { reasoning_effort: "bogus" }), null)
  assert.equal(pickRequestedEffort(null, { reasoning_effort: "persistent" }), "persistent")

  const mr = await mockRelay(t)
  const { loader } = await makePlugin(t, { binary: FAKE_AS_SEMVER, relay: mr.url, catalog: true, fetchImpl: (u, init) => fetch(u, init) })
  const echo = async (extra, model = "gpt-6-sol") => {
    const r = await ask(loader, [{ role: "user", content: "SCENARIO:echo effort" }], { model, ...extra })
    assert.equal(r.status, 200)
    return (await r.json()).choices[0].message.content
  }
  assert.match(await echo({ reasoning_effort: "max" }), /\|effort=max\|tier=unset$/)
  assert.match(await echo({ reasoning_effort: "ultra" }), /\|effort=ultra\|/)
  assert.match(await echo({ reasoning_effort: "persistent" }), /\|effort=max\|/)
  assert.equal(mr.got.at(-1).body.reasoning?.effort, undefined, "gpt-6-sol does not list persistent")
  const hdr = await echo({ headers: { "x-magpie-effort": "persistent" }, service_tier: "priority" }, "gpt-6.3-astra")
  assert.match(hdr, /\|effort=max\|tier=priority$/)
  assert.equal(mr.got.at(-1).body.reasoning.effort, "persistent")
  assert.equal(mr.got.at(-1).body.model, "gpt-6.3-astra")
})

test("42. identity stripping is structural (no harness names) and only touches system prompts", async (t) => {
  const CC_ID = "You are Claude Code, Anthropic's official CLI for Claude."
  assert.equal(stripHarnessIdentity(CC_ID, {}), "")
  assert.equal(stripHarnessIdentity("You are a Claude agent, built on Anthropic's Claude Agent SDK.\nRules", {}), "Rules")
  assert.equal(stripHarnessIdentity("You are a helpful assistant with access to tools.", {}), "You are a helpful assistant with access to tools.")
  assert.equal(stripHarnessIdentity("You are Cline, a coding agent.", {}), "")

  const { loader } = await makePlugin(t)
  const r1 = await ask(loader, [
    { role: "system", content: CC_ID + "\nFollow the rules below." },
    { role: "user", content: "SCENARIO:echo identity" },
  ], { tools: [WEATHER_TOOL] })
  assert.equal(r1.status, 200)
  const c1 = (await r1.json()).choices[0].message.content
  const m = /\|dev=([^|]*)\|base=/.exec(c1)
  assert.ok(m, c1)
  assert.equal(decodeURIComponent(m[1]), "Follow the rules below.")

  const r2 = await ask(loader, [
    { role: "system", content: CC_ID + "\nFollow the rules below." },
    { role: "user", content: "SCENARIO:promptcheck User asks about " + CC_ID },
  ], { tools: [WEATHER_TOOL] })
  assert.equal(r2.status, 200)
  const c2 = (await r2.json()).choices[0].message.content
  assert.ok(c2.includes("User asks about " + CC_ID), "user text mentioning a harness stays verbatim: " + c2)

  const t2 = buildPrompt(normalizeMessages([
    { role: "system", content: CC_ID + "\nFollow the rules below." },
    { role: "user", content: "User asks about " + CC_ID },
  ])).prompt
  const sysSection = t2.split("User asks about")[0]
  assert.ok(!sysSection.includes("Anthropic's official CLI"), "the system section is stripped")
  assert.ok(t2.includes("# Instructions from the system\nFollow the rules below."))
  assert.ok(t2.includes("User asks about " + CC_ID))
})

test("43. maxConcurrent defaults/clamp and the account lane queue", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-t3-conc-"))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  const guard = () => { throw new Error("net guard") }
  const bare = (extra = {}) => CodexXingchiPlugin({ directory: path.join(dir, "d" + Math.random().toString(36).slice(2)), magpie: { option: () => false, options: () => ({}) } }, { binary: FAKE_AS, autoInstallCodex: "false", fetch: guard, ...extra })
  for (const [extra, want] of [[{}, 10], [{ maxConcurrent: 50 }, 10], [{ maxConcurrent: 3 }, 3], [{ maxConcurrent: 0 }, 10]]) {
    const p = await bare(extra)
    assert.equal(p.auth.maxConcurrency, want, JSON.stringify(extra))
    try { p.close() } catch {}
  }

  const { loader } = await makePlugin(t, { maxConcurrent: 1, maxQueueMs: 4000 })
  const p1 = ask(loader, [{ role: "user", content: "SCENARIO:slow queued" }], { stream: true })
  await sleep(250)
  const p2 = ask(loader, [{ role: "user", content: "SCENARIO:deltas queued" }], { stream: true })
  const [r1, r2] = [await p1, await p2]
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  assert.equal(contentOf(await readSse(r1)), "SLOW-DELTA")
  assert.equal(contentOf(await readSse(r2)), "HELLO FROM FAKE")

  const q = await makePlugin(t, { maxConcurrent: 1, maxQueueMs: 100 })
  const s1 = ask(q.loader, [{ role: "user", content: "SCENARIO:slow busy" }], { stream: true })
  await sleep(250)
  const s2 = await ask(q.loader, [{ role: "user", content: "SCENARIO:deltas busy" }], { stream: true })
  assert.equal(s2.status, 429)
  assert.equal(s2.headers.get("retry-after"), "5")
  assert.match((await s2.json()).error.message, /xingchi-codex busy \(1\/1/)
  const r1b = await s1
  assert.equal(r1b.status, 200)
  assert.equal(contentOf(await readSse(r1b)), "SLOW-DELTA")
})

test("44. capabilities are metadata-driven: catalog, live relay rows, and fallback", async (t) => {
  const omni = modelShape("omni", resolveSpec("omni", { row: { input_modalities: ["text", "image", "audio"] } }), { toolCall: true })
  assert.deepEqual(omni.modalities.input, ["text", "image", "audio"])
  assert.deepEqual(omni.capabilities.input, { text: true, image: true, audio: true, video: false })
  assert.equal(omni.tool_call, true)
  assert.deepEqual(omni.limit, { context: 128000, output: 32768 })
  const cap = modelShape("capm", resolveSpec("capm", { row: { capabilities: { input: { text: true, audio: true, image: false } } } }), { toolCall: true })
  assert.deepEqual(cap.modalities.input, ["text", "audio"])
  assert.equal(cap.capabilities.input.audio, true)
  assert.equal(cap.capabilities.input.image, false)
  const noMeta = modelShape("noMeta", resolveSpec("noMeta", {}), { toolCall: false })
  assert.deepEqual(noMeta.modalities.input, ["text", "image"])
  assert.equal(noMeta.capabilities.input.audio, false)
  assert.equal("serviceTiers" in noMeta, false)
  assert.equal("variants" in noMeta, false)
  assert.equal(noMeta.tool_call, false)

  assert.deepEqual(rowInputModalities({ modalities: { input: ["text", "audio"] } }), ["text", "audio"])
  assert.deepEqual(rowInputModalities({ capabilities: { input: { text: true, image: true, video: true } } }), ["text", "image", "video"])
  assert.equal(rowInputModalities({}), null)
  assert.equal(rowInputModalities(null), null)
  assert.deepEqual(effortsFromCatalogRow({ supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, "high", "off", { effort: "bogus" }] }), ["low", "high", "minimal"])
  assert.equal(effortsFromCatalogRow({}), null)

  for (const id of ["claude-sonnet-4-5", "gpt-image-1", "dall-e-3", "tts-1", "whisper-1", "text-embedding-3-small", "omni-moderation-latest", "rerank-v3", "acme-embed-v2", "acme-tts-1"]) {
    assert.equal(isNonChatModelRow(id, {}), true, id)
  }
  assert.equal(isNonChatModelRow("acme-eyes", { input_modalities: ["image"] }), true)
  assert.equal(isNonChatModelRow("acme-image", { type: "image" }), true)
  assert.equal(isNonChatModelRow("gpt-6-sol", { input_modalities: ["text", "image"] }), false)
  assert.equal(isNonChatModelRow("acme-voice-1", { input_modalities: ["text", "audio"] }), false)

  assert.deepEqual(catalogSlugs(FIXTURE), ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-sol", "gpt-5.5"])
  assert.equal(nativeBaseInstructionsFromCatalog(FIXTURE, "gpt-6.3-astra"), "You are Codex, an agent based on GPT-6.3.")
  assert.equal(nativeBaseInstructionsFromCatalog(FIXTURE, "no-such-model"), "")
  assert.equal(nativeBaseInstructionsFromCatalog(null, "gpt-6.3-astra"), "")

  const mr = await mockRelay(t, {
    respond: (req, res) => {
      const rows = [
        { id: "acme-voice-1", name: "Acme Voice", context_window: 64000, input_modalities: ["text", "audio"], supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
        { id: "gpt-6-sol", input_modalities: ["text"] },
        { id: "claude-sonnet-4-5", input_modalities: ["text"] },
        { id: "gpt-image-1" },
        { id: "acme-embed-v2" },
        { id: "acme-eyes", input_modalities: ["image"] },
        { id: "acme-tts-1" },
      ]
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ object: "list", data: rows }))
    },
  })
  const { p } = await makePlugin(t, { binary: FAKE_AS_SEMVER, relay: mr.url, catalog: true, fetchImpl: (u, init) => fetch(u, init) })
  const cfg = {}
  await p.config(cfg)
  const models = cfg.provider[ID].models
  assert.deepEqual(Object.keys(models), ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-sol", "gpt-5.5"])
  const astra = models["gpt-6.3-astra"]
  assert.equal(astra.name, "GPT-6.3-Astra")
  assert.equal(astra.limit.context, 272000)
  assert.deepEqual(astra.modalities.input, ["text", "image", "audio"])
  assert.equal(astra.capabilities.input.audio, true)
  assert.equal(astra.tool_call, true)
  assert.deepEqual(astra.serviceTiers, ["priority"])
  assert.deepEqual(Object.keys(astra.variants), ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])
  assert.deepEqual(astra.api, { npm: "@ai-sdk/openai-compatible", url: VIRTUAL_API })
  assert.deepEqual(models["gpt-6-sol"].modalities.input, ["text", "image"])
  assert.equal("serviceTiers" in models["gpt-6-sol"], false)
  assert.deepEqual(Object.keys(models["gpt-5.5"].variants), ["low", "medium", "high", "xhigh"])

  const listed = await p.provider.models({ id: ID, models: {} }, { auth: { key: KEY, metadata: { baseUrl: mr.url } } })
  assert.deepEqual(Object.keys(listed), ["acme-voice-1", "gpt-6-sol"])
  assert.equal(listed["acme-voice-1"].name, "Acme Voice")
  assert.equal(listed["acme-voice-1"].limit.context, 64000)
  assert.deepEqual(listed["acme-voice-1"].modalities.input, ["text", "audio"])
  assert.equal(listed["acme-voice-1"].capabilities.input.audio, true)
  assert.deepEqual(Object.keys(listed["acme-voice-1"].variants), ["low", "high"])
  assert.equal(listed["acme-voice-1"].tool_call, true)
  assert.equal(listed["gpt-6-sol"].capabilities.input.audio, false)
  assert.deepEqual(listed["gpt-6-sol"].modalities.input, ["text"])
  assert.equal(listed["gpt-6-sol"].name, "GPT-6-Sol")

  const cfg2 = {}
  await p.config(cfg2)
  assert.deepEqual(cfg2.provider[ID].models["acme-voice-1"].modalities.input, ["text", "audio"])
  assert.deepEqual(cfg2.provider[ID].models["gpt-6-sol"].modalities.input, ["text"])

  const listedNoKey = await p.provider.models({ id: ID, models: {} }, { auth: { key: "", metadata: { baseUrl: mr.url } } })
  assert.deepEqual(Object.keys(listedNoKey), ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-sol", "gpt-5.5"])

  const fb = await makePlugin(t, { binary: FAKE_AS_SEMVER, catalog: true, fetchImpl: () => { throw new Error("network down") } })
  const fbList = await fb.p.provider.models({ id: ID, models: { "gpt-6-sol": { name: "Custom" } } }, { auth: { key: KEY, metadata: { baseUrl: RELAY } } })
  assert.equal(fbList[Symbol.for("magpie.fellBack")], true)
  assert.match(fbList[Symbol.for("magpie.fellBackWhy")], /network down/)
  assert.equal(fbList["gpt-6.3-astra"].capabilities.input.audio, true)
  assert.equal(fbList["gpt-6-sol"].capabilities.input.audio, false)
  assert.equal(fbList["acme-voice-1"], undefined)
})

test("45. audio: shape extraction, mime normalization, native vs passthrough split, replay plan", () => {
  const wavPart = { type: "input_audio", input_audio: { data: WAV_B64, format: "wav" } }
  const flacPart = { type: "input_audio", input_audio: { data: FLAC_B64, format: "flac" } }
  const wavUrl = "data:audio/wav;base64," + WAV_B64
  const flacUrl = "data:audio/flac;base64," + FLAC_B64

  const a1 = audioPartsOf([wavPart])
  assert.equal(a1.length, 1)
  assert.equal(a1[0].kind, "data")
  assert.equal(isNativeAudioMime(a1[0].mime), true)
  assert.equal(a1[0].mime, "audio/wav")
  assert.equal(a1[0].dataUrl, wavUrl)
  const a2 = audioPartsOf([flacPart])
  assert.equal(isNativeAudioMime(a2[0].mime), false)
  assert.equal(a2[0].mime, "audio/flac")
  const a3 = audioPartsOf([{ type: "audio_url", audio_url: { url: "data:audio/mp3;base64," + WAV_B64 } }])
  assert.equal(a3[0].mime, "audio/mpeg")
  assert.equal(isNativeAudioMime(a3[0].mime), true)
  assert.equal(a3[0].dataUrl, "data:audio/mpeg;base64," + WAV_B64)
  const a4 = audioPartsOf([{ type: "audio_url", audio_url: "https://example.com/a.wav" }])
  assert.equal(a4[0].kind, "url")
  assert.equal(a4[0].url, "https://example.com/a.wav")
  assert.equal(a4[0].dataUrl, null)
  const a5 = audioPartsOf([{ type: "audio", source: { type: "base64", media_type: "audio/ogg", data: WAV_B64 } }])
  assert.equal(a5[0].mime, "audio/ogg")
  assert.equal(isNativeAudioMime(a5[0].mime), true)
  const a6 = audioPartsOf([{ type: "file", file: { file_data: wavUrl } }])
  assert.equal(a6.length, 1)
  assert.equal(audioPartsOf([{ type: "text", text: "hi" }]).length, 0)
  assert.equal(audioPartsOf("not an array").length, 0)

  assert.deepEqual(normalizeAudioMime("audio/x-m4a"), { mime: "audio/mp4" })
  assert.deepEqual(normalizeAudioMime("audio/mp3"), { mime: "audio/mpeg" })
  assert.deepEqual(normalizeAudioMime("audio/flac"), { mime: "audio/flac" })
  assert.deepEqual(normalizeAudioMime("", "mp3"), { mime: "audio/mpeg" })
  assert.deepEqual(normalizeAudioMime("", "flac"), { mime: "audio/flac" })
  assert.deepEqual(normalizeAudioMime("audio/opus"), { mime: "audio/opus" })
  assert.deepEqual(normalizeAudioMime("", ""), { mime: "audio/wav" })
  assert.equal(isNativeAudioMime("audio/mp4"), true)
  assert.equal(isNativeAudioMime("audio/flac"), false)
  assert.equal(isNativeAudioMime("audio/opus"), false)

  const sp = splitAudioForCodex([...a1, ...a2])
  assert.deepEqual(sp.nativeUrls, [wavUrl])
  assert.equal(sp.extraInputParts.length, 2)
  assert.match(sp.extraInputParts[0].text, /FLAC audio clip attached as native input_audio below/)
  assert.deepEqual(sp.extraInputParts[1], { type: "input_audio", audio_url: flacUrl })
  assert.deepEqual(splitAudioForCodex(a4).nativeUrls, [])
  assert.equal(splitAudioForCodex(a4).extraInputParts.length, 2)
  assert.deepEqual(splitAudioForCodex(a4, { allowRemoteNative: true }).nativeUrls, ["https://example.com/a.wav"])

  const plan = buildReplayPlan({
    normalized: normalizeMessages([
      { role: "user", content: [{ type: "text", text: "check this" }, wavPart] },
      { role: "assistant", content: null, tool_calls: [{ id: "call_a1", type: "function", function: { name: "listen", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_a1", content: [wavPart] },
      { role: "user", content: [{ type: "text", text: "and this" }, flacPart] },
    ]),
  })
  assert.equal(plan.replayedFcCount, 1)
  const fco = plan.injectItems.find((i) => i.type === "function_call_output")
  assert.ok(Array.isArray(fco.output), "tool audio output is an array of native parts")
  assert.ok(fco.output.some((p) => p.type === "input_audio" && p.audio_url === wavUrl))
  assert.equal(plan.extraAudioParts.length, 2)
  assert.equal(plan.extraAudioParts[1].audio_url, flacUrl)
  assert.deepEqual(plan.turnInput.filter((p) => p.type === "text").map((p) => p.text), ["and this"])
  assert.deepEqual(plan.turnInput.filter((p) => p.type === "audio"), [])

  const payload = { model: "m", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }
  const p1 = appendExtraInputParts(payload, plan.extraAudioParts)
  assert.equal(p1.input[0].content.length, 3)
  assert.equal(p1.input[0].content[2].audio_url, flacUrl)
  const p2 = appendExtraInputParts(p1, plan.extraAudioParts)
  assert.equal(p2.input[0].content.length, 3, "append is idempotent")
})

test("46. T3 audio: native wav reaches the turn, trailing steer carries text/image/audio, flac goes through loopproxy", async (t) => {
  const pngUrl = "data:image/png;base64," + PNG_B64
  const wavPart = { type: "input_audio", input_audio: { data: WAV_B64, format: "wav" } }
  const flacPart = { type: "input_audio", input_audio: { data: FLAC_B64, format: "flac" } }
  const { loader, baseDir, acct } = await makePlugin(t)
  const req1 = [{ role: "user", content: [{ type: "text", text: "SCENARIO:imagecheck listen" }, wavPart] }]
  const evs1 = await readSse(await ask(loader, req1, { stream: true, tools: [WEATHER_TOOL] }))
  const tc = toolCallsOf(evs1)[0]
  assert.ok(tc?.id)
  const req2 = [
    ...req1,
    { role: "assistant", content: null, tool_calls: [{ id: tc.id, type: "function", function: { name: "get_weather", arguments: tc.function.arguments } }] },
    { role: "tool", tool_call_id: tc.id, content: [{ type: "text", text: "21C" }, wavPart, { type: "image_url", image_url: { url: pngUrl } }] },
    { role: "user", content: [{ type: "text", text: "trailing note" }, { type: "image_url", image_url: { url: pngUrl } }, wavPart] },
  ]
  const res2 = await ask(loader, req2, { stream: true, tools: [WEATHER_TOOL] })
  assert.equal(res2.status, 200)
  const evs2 = await readSse(res2)
  assert.equal(contentOf(evs2), "IMGCHECK:lastImgs=1:turnImgs=0:turnAuds=1:lastAuds=1:steerImg=1:steerAud=1:steerTxt=trailing note\n[image]")
  assert.equal(finishOf(evs2).choices[0].finish_reason, "stop")
  assert.ok(eventsOf(baseDir, acct).includes("steer:th-1"))

  const mr = await mockRelay(t)
  const { loader: l2 } = await makePlugin(t, { relay: mr.url, fetchImpl: (u, init) => fetch(u, init) })
  const res = await ask(l2, [{ role: "user", content: [{ type: "text", text: "SCENARIO:deltas flac" }, flacPart] }])
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "HELLO FROM FAKE")
  assert.ok(mr.got.length >= 1)
  const content = mr.got[0].body.input[0].content
  assert.ok(content.some((p) => p.type === "input_audio" && /^data:audio\/flac;base64,/.test(String(p.audio_url))), JSON.stringify(content).slice(0, 300))
  assert.ok(content.some((p) => p.type === "input_text" && /FLAC audio clip attached as native input_audio below/.test(String(p.text))))
})

test("47. reasoning_content: summary deltas, non-stream reasoning_content, commentary vs final answer", async (t) => {
  const { loader } = await makePlugin(t)
  const rs = await readSse(await ask(loader, [{ role: "user", content: "SCENARIO:reasonsum x" }], { stream: true }))
  assert.equal(reasoningOf(rs), "Plan: answer clearly.")
  assert.equal(contentOf(rs), "DONE-OK")
  assert.equal(finishOf(rs).choices[0].finish_reason, "stop")
  const rsj = await (await ask(loader, [{ role: "user", content: "SCENARIO:reasonsum x" }])).json()
  assert.equal(rsj.choices[0].message.reasoning_content, "Plan: answer clearly.")
  assert.equal(rsj.choices[0].message.content, "DONE-OK")

  const cm = await readSse(await ask(loader, [{ role: "user", content: "SCENARIO:commentary x" }], { stream: true }))
  assert.equal(contentOf(cm), "Final answer text.")
  assert.equal(reasoningOf(cm), "Let me check the files first.")

  const cn = await readSse(await ask(loader, [{ role: "user", content: "SCENARIO:commentarynot x" }], { stream: true }))
  assert.equal(contentOf(cn), "Clean answer.")
  assert.equal(reasoningOf(cn), "Checking things…\n\nLate-tagged progress note.")
})

test("48. thread config: reasoning summary / verbosity options, per-request overrides, root config text", async (t) => {
  assert.deepEqual(appServerThreadConfig({}), {
    project_doc_max_bytes: 0,
    features: { multi_agent: false, shell_tool: false },
    agents: { enabled: false },
    skills: { bundled: { enabled: false }, include_instructions: false },
  })
  assert.deepEqual(appServerThreadConfig({ contextWindow: 272000.4, modelReasoningSummary: "auto", modelVerbosity: "low" }), {
    project_doc_max_bytes: 0,
    features: { multi_agent: false, shell_tool: false },
    agents: { enabled: false },
    skills: { bundled: { enabled: false }, include_instructions: false },
    model_context_window: 272000,
    model_reasoning_summary: "auto",
    model_verbosity: "low",
  })
  const rootTxt = appServerRootConfigExtra({ catalogFile: "C:\\data\\model-catalog-0.180.0.json" })
  assert.ok(rootTxt.includes('model_catalog_json = "C:/data/model-catalog-0.180.0.json"'))
  assert.ok(rootTxt.indexOf('web_search = "disabled"') < rootTxt.indexOf("[features]"))
  assert.ok(rootTxt.includes("project_doc_max_bytes = 0"))
  assert.ok(!appServerRootConfigExtra({}).includes("model_catalog_json"))

  const check = async (loader, body, model = "gpt-6-sol") => {
    const r = await ask(loader, [{ role: "user", content: "SCENARIO:configcheck x" }], { model, ...body })
    assert.equal(r.status, 200)
    return (await r.json()).choices[0].message.content
  }
  const d = await makePlugin(t)
  assert.equal(await check(d.loader, {}), "CFG:summary=auto:verbosity=unset")
  const v = await makePlugin(t, { verbosity: "low" })
  assert.equal(await check(v.loader, {}), "CFG:summary=auto:verbosity=low")
  const c = await makePlugin(t, { reasoningSummary: "concise" })
  assert.equal(await check(c.loader, {}), "CFG:summary=concise:verbosity=unset")
  const n = await makePlugin(t, { reasoningSummary: "none" })
  assert.equal(await check(n.loader, {}), "CFG:summary=unset:verbosity=unset")
  assert.equal(await check(d.loader, { reasoning: { summary: "detailed" } }), "CFG:summary=detailed:verbosity=unset")
  assert.equal(await check(d.loader, { verbosity: "high" }), "CFG:summary=auto:verbosity=high")
})

test("49. attachments: every non-audio/non-image file part becomes a generic notice, never inlined", () => {
  const pdfBytes = Buffer.from("%PDF-1.4\nsecret-pdf-payload\n")
  const pdfNotice = `[Attachment: doc.pdf (application/pdf, ${pdfBytes.length} bytes) — not inlined; use your tools to inspect it.]`
  const pdf = filePartToText({ type: "file", file: { filename: "doc.pdf", file_data: "data:application/pdf;base64," + pdfBytes.toString("base64") } })
  assert.equal(pdf, pdfNotice)
  assert.ok(!pdf.includes("secret-pdf-payload") && !pdf.includes(pdfBytes.toString("base64").slice(0, 8)))

  const txtBytes = Buffer.from("plain text notes")
  const txt = filePartToText({ type: "file", file: { filename: "notes.txt", file_data: "data:text/plain;base64," + txtBytes.toString("base64") } })
  assert.equal(txt, `[Attachment: notes.txt (text/plain, ${txtBytes.length} bytes) — not inlined; use your tools to inspect it.]`)
  assert.ok(!txt.includes("plain text notes"))

  const blob = filePartToText({ type: "input_file", filename: "blob.bin", file_data: Buffer.from([1, 2, 3]).toString("base64"), mime_type: "application/octet-stream" })
  assert.equal(blob, "[Attachment: blob.bin (application/octet-stream, 3 bytes) — not inlined; use your tools to inspect it.]")

  const vid = filePartToText({ type: "video_url", video_url: "https://example.com/clip.mp4", mimeType: "video/mp4" })
  assert.equal(vid, "[Attachment: https://example.com/clip.mp4 (video/mp4) — not inlined; use your tools to inspect it.]")

  assert.equal(filePartToText({ type: "file", file: { file_id: "file-abc" } }), "[Attachment: file-abc — not inlined; use your tools to inspect it.]")
  assert.equal(
    filePartToText({ type: "document", source: { type: "url", url: "https://example.com/report.pdf", media_type: "application/pdf" } }),
    "[Attachment: https://example.com/report.pdf (application/pdf) — not inlined; use your tools to inspect it.]",
  )
  assert.equal(
    filePartToText({ type: "document", title: "report.docx", source: { type: "base64", media_type: "application/msword", data: Buffer.from("docdata").toString("base64") } }),
    "[Attachment: report.docx (application/msword, 7 bytes) — not inlined; use your tools to inspect it.]",
  )
  assert.equal(filePartToText({ type: "file", file: { filename: "x.png", file_data: "data:image/png;base64," + PNG_B64 } }), "[image]")
  assert.equal(filePartToText({ type: "document", source: { media_type: "image/png", data: PNG_B64 } }), "[image]")
  assert.equal(filePartToText({ type: "file", file: { filename: "a.wav", file_data: "data:audio/wav;base64," + WAV_B64 } }), null)
  assert.equal(filePartToText({ type: "text", text: "x" }), null)
  assert.equal(filePartToText(null), null)

  assert.equal(textOf([{ type: "text", text: "see attached" }, { type: "file", file: { filename: "doc.pdf", file_data: "data:application/pdf;base64," + pdfBytes.toString("base64") } }]), "see attached\n" + pdfNotice)
})

test("50. settling a turn unsubscribes its thread on the app-server", async (t) => {
  const { loader, baseDir, acct } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:deltas unsub" }])
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "HELLO FROM FAKE")
  await until(() => eventsOf(baseDir, acct).includes("unsub:th-1"), 4000)
  assert.ok(eventsOf(baseDir, acct).some((e) => e.startsWith("spawn:")))
})

test("51. identity scrubber matrix: structural rule, custom patterns, modes, whole-message scan", async (t) => {
  const CC_ID = "You are Claude Code, Anthropic's official CLI for Claude."
  assert.equal(stripHarnessIdentity(CC_ID, {}), "")
  assert.equal(stripHarnessIdentity(CC_ID + " Keep responses concise.", {}), "Keep responses concise.")
  assert.equal(stripHarnessIdentity("You are OpenCode, the best coding agent on the planet.", {}), "")
  assert.equal(stripHarnessIdentity("You are pi, a coding agent made by some company.\nUse the following tools carefully.", {}), "Use the following tools carefully.")
  assert.equal(stripHarnessIdentity("You are an interactive agent that helps users with software engineering tasks.", {}), "You are an interactive agent that helps users with software engineering tasks.")
  assert.equal(stripHarnessIdentity("You are AcmeBot, an assistant built by Acme.", {}), "")
  assert.equal(stripHarnessIdentity("You're Cursor, the AI code editor.", {}), "")
  assert.equal(stripHarnessIdentity("You are expected to follow the rules below.", {}), "You are expected to follow the rules below.")
  assert.equal(stripHarnessIdentity("Rules first.\nYou are Cline, a coding agent.\nKeep answers short.", {}), "Rules first.\n\nKeep answers short.")
  assert.equal(stripHarnessIdentity("SECRET-LINE\nalpha\nbeta", { patterns: "SECRET-LINE" }), "alpha\nbeta")
  assert.equal(stripHarnessIdentity("A-line-longer\nB-line\nkeep", { patterns: ["B-line", "A-line-longer"] }), "keep")
  assert.equal(stripHarnessIdentity("PREFIX hello there", { patterns: ["PREFIX"] }), "hello there")
  const keepText = "You are Cline, a coding agent.\nKeep it."
  assert.equal(stripHarnessIdentity(keepText, { mode: "keep" }), keepText)
  const logs = []
  stripHarnessIdentity("Rules.\nYou are Cline, a coding agent.\nKeep answers short.", { log: (l) => logs.push(l) })
  stripHarnessIdentity("SECRET-LINE\nkeep", { patterns: "SECRET-LINE", log: (l) => logs.push(l) })
  stripHarnessIdentity(CC_ID, { mode: "skip", log: (l) => logs.push(l) })
  assert.ok(logs.includes("identity-sentence"))
  assert.ok(logs.includes("custom-pattern"))
  assert.ok(logs.includes("skip: harness system prompt dropped"))
  // Whole-message scan: no 4000-char window. An identity sentence far into the prompt is still
  // removed; a generic "You are …" instruction is kept wherever it appears.
  const late = "a".repeat(4001) + "\nYou are Late, a thing."
  assert.equal(stripHarnessIdentity(late, {}), "a".repeat(4001))
  const lateGeneric = "a".repeat(4001) + "\nYou are a helpful assistant that writes tests."
  assert.equal(stripHarnessIdentity(lateGeneric, {}), lateGeneric)
  assert.equal(stripHarnessIdentity("a".repeat(100) + "\nYou are Early, a thing.\nkeep", {}), "a".repeat(100) + "\n\nkeep")
  // No-comma identity lines: a proper name right after "You are" is enough; article-led generic
  // instructions (with or without a comma) survive.
  assert.equal(stripHarnessIdentity("You are Qoder.", {}), "")
  assert.equal(stripHarnessIdentity("You are Z.ai Code.", {}), "")
  assert.equal(stripHarnessIdentity("You are Claude Code.", {}), "")
  const genericComma = "You are an agent working with the user toward their goals, using your own judgment along the way."
  assert.equal(stripHarnessIdentity(genericComma, {}), genericComma)
  const genericNoComma = "You are a helpful assistant that writes tests."
  assert.equal(stripHarnessIdentity(genericNoComma, {}), genericNoComma)
  // The rest of the line after the identity sentence is kept.
  assert.equal(
    stripHarnessIdentity("You are a coding agent running in the Codex CLI, a terminal-based coding assistant. Codex CLI is an open source project led by OpenAI.", {}),
    "Codex CLI is an open source project led by OpenAI.",
  )

  const { loader } = await makePlugin(t)
  const echoDev = async (l, system) => {
    const r = await ask(l, [{ role: "system", content: system }, { role: "user", content: "SCENARIO:echo id" }], { tools: [WEATHER_TOOL] })
    assert.equal(r.status, 200)
    const c = (await r.json()).choices[0].message.content
    const m = /\|dev=([^|]*)\|base=/.exec(c)
    assert.ok(m, c)
    return decodeURIComponent(m[1])
  }
  assert.equal(await echoDev(loader, "You are OpenCode, the best coding agent on the planet.\nUse the following tools carefully."), "Use the following tools carefully.")
  const skipP = await makePlugin(t, { identityStrip: "skip" })
  const rSkip = await ask(skipP.loader, [{ role: "system", content: CC_ID + "\nSee CLAUDE.md for conventions." }, { role: "user", content: "SCENARIO:echo id" }], { tools: [WEATHER_TOOL] })
  assert.equal(rSkip.status, 200)
  assert.match((await rSkip.json()).choices[0].message.content, /\|dev=\|base=/)
  const patP = await makePlugin(t, { identityStripPatterns: "Task rules." })
  assert.equal(await echoDev(patP.loader, "Task rules.\nKeep it short."), "Keep it short.")

  const t2Skip = buildPrompt(normalizeMessages([
    { role: "system", content: CC_ID + "\nSee CLAUDE.md for conventions." },
    { role: "user", content: "hello" },
  ], { identity: { mode: "skip" } })).prompt
  assert.equal(t2Skip, "hello")
  const t2Strip = buildPrompt(normalizeMessages([
    { role: "system", content: "You are OpenCode, the best coding agent on the planet.\nUse the following tools carefully." },
    { role: "user", content: "hello" },
  ], { identity: { mode: "strip" } })).prompt
  assert.ok(!/opencode/i.test(t2Strip), t2Strip)
  assert.ok(t2Strip.includes("Use the following tools carefully."))
})

test("52. remote images: skip reasons, not-attached notices in prompts, T3 fetch failure notice", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-t3-rimg-"))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  const pubDns = async () => [{ address: "93.184.216.34", family: 4 }]
  const reasons = new Map()
  const fetchImpl = async (url) => {
    if (String(url).endsWith("good.png")) return new Response(makePng(), { status: 200, headers: { "content-type": "image/png" } })
    if (String(url).endsWith("404.png")) return new Response("no", { status: 404 })
    if (String(url).endsWith("notimg.txt")) return new Response("hello", { status: 200, headers: { "content-type": "text/plain" } })
    throw new Error("unexpected fetch " + url)
  }
  const urls = [
    "http://example.com/a.png", "https://localhost/a.png", "https://127.0.0.1/a.png", "https://[::1]/a.png",
    "https://example.com/404.png", "https://example.com/notimg.txt", "https://example.com/good.png",
  ]
  const out = await fetchRemoteImages(urls, dir, { fetchImpl, dnsLookup: pubDns, onSkip: (u, r) => reasons.set(u, r) })
  assert.equal(out.length, 1)
  assert.equal(out[0].url, "https://example.com/good.png")
  assert.equal(reasons.get(urls[0]), "only https image URLs are fetched")
  assert.equal(reasons.get(urls[1]), "local hostname blocked")
  assert.equal(reasons.get(urls[2]), "private/local IP blocked")
  assert.equal(reasons.get(urls[3]), "private/local IP blocked")
  assert.equal(reasons.get(urls[4]), "HTTP 404")
  assert.equal(reasons.get(urls[5]), "unsupported image type (text/plain)")
  assert.equal(reasons.has(urls[6]), false)

  const pngUrl = "data:image/png;base64," + PNG_B64
  const missUrl = "https://example.com/missing.png"
  const norm = normalizeMessages(
    [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: missUrl } }, { type: "image_url", image_url: { url: pngUrl } }] }],
    { remoteDataUrls: new Map(), remoteFailures: new Map([[missUrl, "HTTP 404"]]) },
  )
  assert.ok(norm.rows[0].text.includes(imageNotAttachedNotice(missUrl, "HTTP 404")))
  const plan = buildReplayPlan({ normalized: norm })
  assert.equal(plan.turnInput[0].type, "text")
  assert.ok(plan.turnInput[0].text.includes("look") && plan.turnInput[0].text.includes(imageNotAttachedNotice(missUrl, "HTTP 404")))
  assert.ok(plan.turnInput.some((p) => p.type === "image_url" && p.url === pngUrl))
  assert.ok(buildPrompt(norm).prompt.includes(imageNotAttachedNotice(missUrl, "HTTP 404")))

  const { loader } = await makePlugin(t)
  const r = await ask(loader, [{ role: "user", content: [{ type: "text", text: "SCENARIO:promptcheck look" }, { type: "image_url", image_url: { url: "https://127.0.0.1/secret.png" } }] }], { stream: true })
  assert.equal(r.status, 200)
  const c = contentOf(await readSse(r))
  assert.match(c, /\[Image not attached: https:\/\/127\.0\.0\.1\/secret\.png — private\/local IP blocked\]/)

  assert.equal(imageNotAttachedNotice("https://x/a.png"), "[Image not attached: https://x/a.png — not fetched]")
  assert.equal(imageNotAttachedNotice("https://x/a.png", "HTTP 404"), "[Image not attached: https://x/a.png — HTTP 404]")
  const longUrl = "https://example.com/" + "a".repeat(300)
  assert.equal(imageNotAttachedNotice(longUrl), `[Image not attached: ${longUrl.slice(0, 197)}... — not fetched]`)
})

test("53. per-request reasoning summary reaches the thread config and the continuation wire body", async (t) => {
  const { loader } = await makePlugin(t, { reasoningSummary: "concise" })
  const check = async (body) => {
    const r = await ask(loader, [{ role: "user", content: "SCENARIO:configcheck x" }], body)
    assert.equal(r.status, 200)
    return (await r.json()).choices[0].message.content
  }
  assert.equal(await check({ reasoning: { summary: "detailed" } }), "CFG:summary=detailed:verbosity=unset")
  assert.equal(await check({ reasoning_summary: "none" }), "CFG:summary=unset:verbosity=unset")
  assert.equal(await check({ reasoningSummary: "auto" }), "CFG:summary=auto:verbosity=unset")
  assert.equal(await check({ reasoning: { summary: "bogus" } }), "CFG:summary=concise:verbosity=unset")
  assert.equal(await check({}), "CFG:summary=concise:verbosity=unset")

  const mr = await mockRelay(t)
  const { loader: l2 } = await makePlugin(t, { reasoningSummary: "concise", relay: mr.url, fetchImpl: (u, init) => fetch(u, init) })
  const req1 = [{ role: "user", content: "SCENARIO:tool x" }]
  const evs1 = await readSse(await ask(l2, req1, { stream: true, tools: [WEATHER_TOOL] }))
  const tc = toolCallsOf(evs1)[0]
  assert.ok(tc?.id)
  const req2 = [...req1, { role: "assistant", content: null, tool_calls: [{ id: tc.id, type: "function", function: { name: "get_weather", arguments: tc.function.arguments } }] }, { role: "tool", tool_call_id: tc.id, content: "21C" }]
  const res2 = await ask(l2, req2, { stream: true, tools: [WEATHER_TOOL], reasoning_summary: "detailed" })
  assert.equal(res2.status, 200)
  const evs2 = await readSse(res2)
  assert.match(contentOf(evs2), /^TOOLRESULT<21C>/)
  assert.equal(finishOf(evs2).choices[0].finish_reason, "stop")
  assert.equal(mr.got.at(-1).body.reasoning.summary, "detailed")
})

test("54. attachment notice end-to-end: T3 prompt and T2 prompt carry the notice, never the payload", async (t) => {
  const pdfBytes = Buffer.from("%PDF-1.4\nsecret-pdf-payload\n")
  const notice = `[Attachment: secret.pdf (application/pdf, ${pdfBytes.length} bytes) — not inlined; use your tools to inspect it.]`
  const pdfPart = { type: "file", file: { filename: "secret.pdf", file_data: "data:application/pdf;base64," + pdfBytes.toString("base64") } }
  assert.equal(filePartToText(pdfPart), notice)
  assert.equal(textOf([{ type: "text", text: "summarize" }, pdfPart]), "summarize\n" + notice)

  const { loader } = await makePlugin(t)
  const r = await ask(loader, [{ role: "user", content: [{ type: "text", text: "SCENARIO:promptcheck summarize this" }, pdfPart] }], { stream: true })
  assert.equal(r.status, 200)
  const c = contentOf(await readSse(r))
  assert.ok(c.includes(notice), c)
  assert.ok(!c.includes("secret-pdf-payload"))

  const t2 = buildPrompt(normalizeMessages([{ role: "user", content: [{ type: "text", text: "summarize" }, pdfPart] }])).prompt
  assert.ok(t2.includes(notice), t2)
  assert.ok(!t2.includes("secret-pdf-payload"))
})

// ---- direct bridge pool lifecycle (no plugin layer) -----------------------------------------

function directBridge(t, { processIdleMs = 600000, maxCarryBytes = null, log = false, key = KEY } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-t3-pool-"))
  const baseDir = path.join(dir, "data")
  const acct = acctOf(key)
  const logs = []
  const bridge = createBridge({
    baseDir,
    homeFor: (a) => path.join(baseDir, `as-${a}`),
    writeHome: (home, cfg) => writeAppServerHome(home, { relay: cfg.relay, ua: cfg.ua, rootExtra: cfg.rootExtra }),
    envFor: (home) => childEnv({ homeDir: dir, codexHome: home, key }),
    binary: () => ({ binary: FAKE_AS, version: "0.180.0-fake" }),
    timeoutMs: 30000,
    contTtlMs: 5000,
    processIdleMs,
    ...(maxCarryBytes != null ? { maxCarryBytes } : {}),
    ...(log ? { log: (m) => logs.push(String(m)) } : {}),
  })
  t.after(async () => { try { bridge.killAll() } catch {}; await sleep(80); try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  const cfg = { relay: RELAY, ua: "codex_cli_rs/0.180.0-fake", key }
  return { bridge, dir, cfg, acct, baseDir, logs }
}

async function directTurn(bridge, acct, cfg, dir, text) {
  const workDir = mkdtempSync(path.join(dir, "w-"))
  const turn = await bridge.beginTurn(acct, { cfg, model: "gpt-6-sol", promptText: text, cwd: workDir, workDir })
  const outcome = await turn.outcome
  return { turn, outcome }
}

test("55. bridge pool: carry cap, idle eviction, slow handshake protection, crash loop, unviable TTL", async (t) => {
  // A: a small unterminated-line cap must not hurt normal multi-turn reuse of one process
  const A = directBridge(t, { maxCarryBytes: 1024 })
  for (let i = 0; i < 3; i++) {
    const { outcome } = await directTurn(A.bridge, A.acct, A.cfg, A.dir, "SCENARIO:deltas carry " + i)
    assert.equal(outcome.kind, "completed")
    assert.equal(outcome.text, "HELLO FROM FAKE")
  }
  assert.equal(spawnCount(eventsOf(A.baseDir, A.acct)), 1)
  assert.equal(A.bridge._pool.size, 1)

  // B: idle process is evicted after processIdleMs and respawned on the next turn
  const B = directBridge(t, { processIdleMs: 200 })
  const b1 = await directTurn(B.bridge, B.acct, B.cfg, B.dir, "SCENARIO:deltas idle one")
  assert.equal(b1.outcome.kind, "completed")
  await until(() => B.bridge._pool.size === 0, 4000)
  assert.equal(B.bridge.isUnviable(B.acct), false)
  const b2 = await directTurn(B.bridge, B.acct, B.cfg, B.dir, "SCENARIO:deltas idle two")
  assert.equal(b2.outcome.kind, "completed")
  assert.equal(spawnCount(eventsOf(B.baseDir, B.acct)), 2)

  // B2: a slow initialize handshake is never evicted by the idle sweeper
  const S = directBridge(t, { processIdleMs: 200, key: "sk-slowinit" })
  const s1 = await directTurn(S.bridge, S.acct, S.cfg, S.dir, "SCENARIO:deltas slowinit")
  assert.equal(s1.outcome.kind, "completed")
  assert.equal(s1.outcome.text, "HELLO FROM FAKE")
  assert.equal(S.bridge.isUnviable(S.acct), false)
  assert.equal(S.bridge._pool.size, 1)
  await until(() => S.bridge._pool.size === 0, 4000)

  // C: two unexpected exits within the crash window mark the account unviable
  const C = directBridge(t, { log: true })
  const c1 = await directTurn(C.bridge, C.acct, C.cfg, C.dir, "SCENARIO:exitmid crash one")
  assert.equal(c1.outcome.kind, "crashed")
  assert.equal(C.bridge.isUnviable(C.acct), false)
  const c2 = await directTurn(C.bridge, C.acct, C.cfg, C.dir, "SCENARIO:exitmid crash two")
  assert.equal(c2.outcome.kind, "crashed")
  assert.equal(C.bridge.isUnviable(C.acct), true)
  assert.ok(C.logs.some((l) => /crash-loop/.test(l)), "crash-loop is logged: " + JSON.stringify(C.logs))

  // D: mark/clear/TTL semantics; a successful handshake clears the mark
  const D = directBridge(t)
  assert.equal(D.bridge.isUnviable(D.acct), false)
  D.bridge.markUnviable(D.acct, "handshake", 60000)
  assert.equal(D.bridge.isUnviable(D.acct), true)
  D.bridge.clearUnviable(D.acct)
  assert.equal(D.bridge.isUnviable(D.acct), false)
  D.bridge.markUnviable(D.acct, "handshake", 60000)
  const d1 = await directTurn(D.bridge, D.acct, D.cfg, D.dir, "SCENARIO:deltas cleared")
  assert.equal(d1.outcome.kind, "completed")
  assert.equal(D.bridge.isUnviable(D.acct), false)
  D.bridge.markUnviable(D.acct, "short", 40)
  assert.equal(D.bridge.isUnviable(D.acct), true)
  await sleep(70)
  assert.equal(D.bridge.isUnviable(D.acct), false)

  // E: plugin level: after the 60s handshake rest expires, a tool request retries the handshake (502, no retry)
  const E = await makePlugin(t, { key: "sk-badinit" })
  const e1 = await ask(E.loader, [{ role: "user", content: "hello" }])
  assert.equal(e1.status, 200)
  assert.equal((await e1.json()).choices[0].message.content, "T2-FALLBACK-OK")
  assert.equal(eventsOf(E.baseDir, E.acct).filter((e) => e === "init-fail").length, 1)
  const realNow = Date.now
  Date.now = () => realNow() + 61000
  let e2
  try {
    e2 = await ask(E.loader, [{ role: "user", content: "hi" }], { tools: [WEATHER_TOOL] })
  } finally {
    Date.now = realNow
  }
  assert.equal(e2.status, 502)
  assert.equal(e2.headers.get("x-should-retry"), "false")
  assert.match((await e2.json()).error.message, /method not found/)
  assert.equal(eventsOf(E.baseDir, E.acct).filter((e) => e === "init-fail").length, 2)
})

test("56. catalogForBinary: only genuine X.Y.Z codex versions, reuses a valid disk cache", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-t3-cat-"))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  assert.equal(catalogForBinary({ binary: FAKE_AS_SEMVER, version: "0.180.0-fake", baseDir: dir }), null)
  assert.equal(catalogForBinary({ binary: path.join(dir, "no-such-binary"), version: "0.180.0", baseDir: dir }), null)
  const cache = path.join(dir, "model-catalog-9.9.9.json")
  copyFileSync(FIXTURE, cache)
  assert.equal(catalogForBinary({ binary: path.join(dir, "ghost"), version: "9.9.9", baseDir: dir }), cache)
  writeFileSync(path.join(dir, "model-catalog-8.8.8.json"), "{}")
  assert.equal(catalogForBinary({ binary: path.join(dir, "ghost2"), version: "8.8.8", baseDir: dir }), null)
  assert.equal(catalogForBinary({ binary: path.join(dir, "ghost2"), version: "8.8.8", baseDir: dir }), null)
})

test("57. upstream 5xx passes through verbatim with no-retry; 401 expires sign-in", async (t) => {
  const { loader } = await makePlugin(t)
  const r503 = await ask(loader, [{ role: "user", content: "SCENARIO:err503 x" }], { stream: true })
  assert.equal(r503.status, 503)
  assert.equal(r503.headers.get("x-should-retry"), "false")
  assert.equal(r503.headers.get("x-magpie-sign-in"), "kept")
  const j503 = await r503.json()
  assert.equal(j503.error.code, "503")
  assert.match(j503.error.message, /unexpected status 503/)

  const r500 = await ask(loader, [{ role: "user", content: "SCENARIO:err500 x" }], { stream: true })
  assert.equal(r500.status, 500)
  assert.equal(r500.headers.get("x-should-retry"), "false")
  assert.match((await r500.json()).error.message, /high demand/)

  const r401 = await ask(loader, [{ role: "user", content: "SCENARIO:err401 x" }], { stream: true })
  assert.equal(r401.status, 401)
  assert.equal(r401.headers.get("x-magpie-sign-in"), "expired")
  assert.equal(r401.headers.get("x-should-retry"), null)
})

// Real harness system prompts (captured locally and collected from public prompt-leak repos).
// Each case lists identity sentences that must be gone and instruction text that must survive.
test("58. identity scrubber against real harness system prompts", () => {
  const { cases } = JSON.parse(readFileSync(path.join(here, "data", "identity-prompts.json"), "utf8"))
  assert.ok(cases.length >= 30, `expected at least 30 real-prompt cases, got ${cases.length}`)
  assert.ok(cases.filter((c) => c.gone.length).length >= 25, "fixture must cover identity removal")
  assert.ok(cases.filter((c) => c.kept.length).length >= 25, "fixture must cover kept instructions")
  for (const c of cases) {
    const out = stripHarnessIdentity(c.prompt, {})
    for (const g of c.gone) assert.ok(!out.includes(g), `${c.harness}: identity survived: ${JSON.stringify(g.slice(0, 80))}`)
    for (const k of c.kept) assert.ok(out.includes(k), `${c.harness}: instruction lost: ${JSON.stringify(k.slice(0, 80))}`)
  }
})
