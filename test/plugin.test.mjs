// Plugin contract + exec transport (T2, `codex exec --json` via fake-codex) + shared pure modules.
import { test } from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, copyFileSync } from "node:fs"
import { CodexXingchiPlugin } from "../index.mjs"
import { buildPrompt, CODEX_INPUT_LIMIT } from "../lib/flatten.mjs"
import { normalizeMessages } from "../lib/normalize.mjs"
import { execArgs } from "../lib/runner.mjs"
import { gateOf, materializeImages } from "../lib/exec-transport.mjs"
import { classifyExecFailure, httpStatusOfError, appServerFailure, errHeaders } from "../lib/failure.mjs"
import { resolveSpec, modelShape } from "../lib/catalog.mjs"
import { writeExecHome, writeAppServerHome } from "../lib/codex-home.mjs"
import { createGate, chunkText, mapUsage, jsonCompletion } from "../lib/responder.mjs"
import { createLanes } from "../lib/lanes.mjs"
import { findContinuationIn, findNonLiveToolResults } from "../lib/continuation.mjs"
import { isNativeAudioMime } from "../lib/input-parts.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const isWin = process.platform === "win32"
const FAKE = path.join(here, isWin ? "fake-codex.cmd" : "fake-codex.mjs")
const FAKE_AS = path.join(here, isWin ? "fake-app-server.cmd" : "fake-app-server.mjs")
const FIXTURE = path.join(here, "data", "model-catalog.fixture.json")
const ID = "xingchi-codex"
const VIRTUAL_API = "codexxingchi://local/v1"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function tempDir(t, prefix = "cx-plugin-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}
// Plugin data root is `<directory>/data/magpie-codex-xingchi`; its catalog/ holds the disk-cached
// `codex debug models --bundled` output named after the binary's reported version.
function writeCatalog(dir, version) {
  const d = path.join(dir, "data", "magpie-codex-xingchi", "catalog")
  mkdirSync(d, { recursive: true })
  copyFileSync(FIXTURE, path.join(d, `model-catalog-${version}.json`))
}

// Harness: options arrive as the plugin's 2nd argument (plugins.json `options`), fetch is injected.
async function makePlugin(t, { maxConcurrent = 4, gateMs = 250, timeoutSeconds = 60, relay = "http://relay.test/v1", fetchImpl, maxQueueMs, ...rest } = {}) {
  const dir = tempDir(t)
  writeCatalog(dir, "0.9.9") // fake-codex reports 0.9.9-fake
  const opts = { binary: FAKE, gateMs, maxConcurrent, timeoutSeconds, t3: "false", autoInstallCodex: "false", ...rest }
  if (maxQueueMs !== undefined) opts.maxQueueMs = maxQueueMs
  const p = await CodexXingchiPlugin({ directory: dir }, { fetch: fetchImpl ?? ((u) => { throw new Error("network guard: unexpected fetch " + u) }), ...opts })
  t.after(() => { try { p.close() } catch {} })
  const loader = await p.auth.loader(async () => ({ type: "api", key: "sk-fake-relay-key", metadata: { baseUrl: relay } }))
  return { p, loader, dir }
}
// Plugin with no network and no catalog unless requested.
async function barePlugin(t, { catalog = false, ...opts } = {}) {
  const dir = tempDir(t)
  if (catalog) writeCatalog(dir, "0.180.0")
  const p = await CodexXingchiPlugin({ directory: dir }, {
    binary: catalog ? FAKE_AS : FAKE, autoInstallCodex: "false",
    fetch: () => { throw new Error("network guard") }, ...opts,
  })
  t.after(() => { try { p.close() } catch {} })
  return p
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
const ask = (loader, messages, extra = {}) =>
  loader.fetch(VIRTUAL_API + "/chat/completions", { method: "POST", body: JSON.stringify({ model: "gpt-6-sol", messages, ...extra }) })

test("happy stream: SSE chunks with role/content/finish/usage + [DONE]", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:ok hi" }], { stream: true })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const evs = await readSse(res)
  assert.equal(evs[0].choices[0].delta.role, "assistant")
  const content = evs.filter((e) => e !== "[DONE]" && e.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content).join("")
  assert.equal(content, "hello from gpt-6-sol")
  const fin = evs.find((e) => e !== "[DONE]" && e.choices?.[0]?.finish_reason)
  assert.equal(fin.choices[0].finish_reason, "stop")
  assert.equal(fin.usage.prompt_tokens, 120)
  assert.equal(fin.usage.completion_tokens, 7) // output_tokens is TOTAL (includes 3 reasoning) — not summed
  assert.equal(fin.usage.completion_tokens_details.reasoning_tokens, 3)
  assert.equal(fin.usage.prompt_tokens_details.cached_tokens, 40)
  assert.equal(evs.at(-1), "[DONE]")
})

test("non-stream: chat.completion JSON", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:multimsg x" }])
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.object, "chat.completion")
  assert.equal(j.choices[0].message.content, "SECOND") // last agent_message wins
  assert.equal(j.usage.total_tokens, 3)
})

test("warning item is not fatal (severity=warning reroute)", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:warn x" }])
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.choices[0].message.content, "WARNED ANSWER")
})

test("not logged in → 401 + x-magpie-sign-in: expired", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:notlogin x" }])
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  const j = await res.json()
  assert.match(j.error.message, /refused|signed in|login/i)
})

test("pre-200 turn.failed 429 → HTTP 429 kept + retry-after", async (t) => {
  const { loader } = await makePlugin(t, { gateMs: 1500 }) // wider pre-200 window vs Windows child spawn latency
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:fail429 x" }])
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.ok(res.headers.get("retry-after"))
})

test("pre-200 error event 403 → HTTP 403 kept (account stays)", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:fail403 x" }])
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("pre-200 T2 5xx passes through exactly + x-should-retry: false (harness owns retry)", async (t) => {
  const { loader } = await makePlugin(t, { gateMs: 1500 })
  const r503 = await ask(loader, [{ role: "user", content: "SCENARIO:fail503 x" }])
  assert.equal(r503.status, 503)
  assert.equal(r503.headers.get("x-should-retry"), "false")
  assert.equal(r503.headers.get("x-magpie-sign-in"), "kept")
  const j503 = await r503.json()
  assert.equal(j503.error.code, "503")
  assert.match(j503.error.message, /unexpected status 503/)
  const r500 = await ask(loader, [{ role: "user", content: "SCENARIO:fail500 x" }])
  assert.equal(r500.status, 500)
  assert.equal(r500.headers.get("x-should-retry"), "false")
  assert.equal((await r500.json()).error.code, "500")
  // 429 keeps retry-after and must not be marked no-retry.
  const r429 = await ask(loader, [{ role: "user", content: "SCENARIO:fail429 x" }])
  assert.equal(r429.status, 429)
  assert.equal(r429.headers.get("x-should-retry"), null)
  assert.ok(r429.headers.get("retry-after"))
})

test("context overflow → 400", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:context x" }])
  assert.equal(res.status, 400)
})

test("gate timeout then late failure → in-band error, stream still closes with [DONE]", async (t) => {
  const { loader } = await makePlugin(t, { gateMs: 150 })
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:late429 x" }], { stream: true })
  assert.equal(res.status, 200) // committed before the failure was known
  const evs = await readSse(res)
  assert.equal(evs.at(-1), "[DONE]")
  // Contract shape: standalone error frame, NO choices, then [DONE].
  const bad = evs.find((e) => e !== "[DONE]" && e.error && !e.choices)
  assert.ok(bad, "expected standalone in-band error frame")
  assert.match(bad.error.message, /429|quota/i)
  assert.equal(bad.error.type, "rate_limit_error")
})

test("tools in request → 400 with guidance (t3 off = one-shot text transport)", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "hi" }], { tools: [{ type: "function", function: { name: "x" } }] })
  assert.equal(res.status, 400)
  const j = await res.json()
  assert.match(j.error.message, /tool/i)
  assert.equal(res.headers.get("x-magpie-no-retry"), "true")
})

test("missing relay key → 401 expired", async (t) => {
  const p = await barePlugin(t)
  const loader = await p.auth.loader(async () => ({ type: "api", key: "", metadata: {} }))
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", { method: "POST", body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "x" }] }) })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("busy: cap 1 → second concurrent request is 429; slot releases after child dies", async (t) => {
  const { loader } = await makePlugin(t, { maxConcurrent: 1, gateMs: 150, timeoutSeconds: 30, maxQueueMs: 0 })
  const ac = new AbortController()
  const r1 = await loader.fetch(VIRTUAL_API + "/chat/completions", { method: "POST", signal: ac.signal, body: JSON.stringify({ model: "gpt-6-sol", stream: true, messages: [{ role: "user", content: "SCENARIO:hang x" }] }) })
  assert.equal(r1.status, 200) // committed, turn still running => slot held
  const r2 = await ask(loader, [{ role: "user", content: "SCENARIO:ok x" }])
  assert.equal(r2.status, 429)
  assert.match((await r2.json()).error.message, /busy/)
  ac.abort() // kill the hung child; slot must free
  await sleep(2500)
  const r3 = await ask(loader, [{ role: "user", content: "SCENARIO:ok x" }])
  assert.equal(r3.status, 200)
  await r3.body.cancel().catch(() => {})
})

test("abort: client cancels stream → child killed, slot released", async (t) => {
  const { loader } = await makePlugin(t, { maxConcurrent: 1, gateMs: 120, timeoutSeconds: 30 })
  const ac = new AbortController()
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", { method: "POST", signal: ac.signal, body: JSON.stringify({ model: "gpt-6-sol", stream: true, messages: [{ role: "user", content: "SCENARIO:hang x" }] }) })
  assert.equal(res.status, 200)
  ac.abort()
  await res.body.cancel().catch(() => {})
  await sleep(2500)
  const res2 = await ask(loader, [{ role: "user", content: "SCENARIO:ok x" }])
  assert.equal(res2.status, 200) // slot free again
  await res2.body.cancel().catch(() => {})
})

test("child env: no MAGPIE_* leak, CODEX_HOME + key set", async (t) => {
  const { loader } = await makePlugin(t)
  process.env.MAGPIE_ADDR = "127.0.0.1:9999" // must NOT reach the child
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:uacheck x" }])
  delete process.env.MAGPIE_ADDR
  const j = await res.json()
  const c = j.choices[0].message.content
  assert.match(c, /model=gpt-6-sol codexHome=set key=set magpieEnv=clean/)
})

test("GET /models on the virtual base answers the binary catalog (hidden entries stay unlisted)", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await loader.fetch(VIRTUAL_API + "/models", { method: "GET" })
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.ok(j.data.some((m) => m.id === "gpt-6.3-astra"))
  assert.ok(!j.data.some((m) => m.id === "gpt-daybreak-blue-latest"))
})

test("unknown path → 404", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await loader.fetch(VIRTUAL_API + "/embeddings", { method: "POST", body: "{}" })
  assert.equal(res.status, 404)
})

test("config declares provider + models with virtual api, shaped from the binary catalog", async (t) => {
  const dir = tempDir(t)
  writeCatalog(dir, "0.180.0") // fake-app-server reports 0.180.0
  const p = await CodexXingchiPlugin({ directory: dir }, { binary: FAKE_AS, autoInstallCodex: "false" })
  t.after(() => { try { p.close() } catch {} })
  const cfg = {}
  await p.config(cfg)
  const prov = cfg.provider[ID]
  assert.equal(prov.npm, "@ai-sdk/openai-compatible")
  assert.equal(prov.api, VIRTUAL_API)
  const m = prov.models["gpt-6.3-astra"]
  assert.equal(m.tool_call, true, "t3 (app-server transport) is enabled by default")
  assert.equal(m.reasoning, true)
  assert.ok(m.variants.persistent)
  assert.equal(m.name, "GPT-6.3-Astra")
  assert.equal(m.limit.context, 272000)
  assert.deepEqual(m.modalities.input, ["text", "image", "audio"])
  assert.deepEqual(m.serviceTiers, ["priority"])
  assert.equal(prov.models["gpt-daybreak-blue-latest"], undefined, "hidden catalog entries are not advertised")
  const pOff = await CodexXingchiPlugin({ directory: dir }, { binary: FAKE_AS, t3: "false", autoInstallCodex: "false" })
  t.after(() => { try { pOff.close() } catch {} })
  const cfgOff = {}
  await pOff.config(cfgOff)
  assert.equal(cfgOff.provider[ID].models["gpt-6.3-astra"].tool_call, false)
})

test("provider.models falls back to declared catalog list, marked", async (t) => {
  const p = await barePlugin(t, { catalog: true, fetch: () => { throw new Error("ECONNREFUSED") } })
  const list = await p.provider.models({ models: {} }, { auth: { key: "sk-x", metadata: { baseUrl: "http://127.0.0.1:1/v1" } } })
  assert.equal(list[Symbol.for("magpie.fellBack")], true)
  assert.ok(list["gpt-6-sol"])
  assert.deepEqual(list["gpt-6-sol"].modalities.input, ["text", "image"])
})

test("provider.models maps live relay catalog, filters non-text", async (t) => {
  const rows = [{ id: "gpt-6-sol" }, { id: "brand-new-model" }, { id: "gpt-image-2" }, { id: "tts-1" }]
  const fetchImpl = async (u) => new Response(JSON.stringify({ object: "list", data: rows }), { status: u.includes("/models") ? 200 : 404, headers: { "content-type": "application/json" } })
  const p = await barePlugin(t, { fetch: fetchImpl })
  const list = await p.provider.models({ models: {} }, { auth: { key: "sk-x", metadata: { baseUrl: "http://127.0.0.1:1/v1" } } })
  assert.ok(list["brand-new-model"])
  assert.equal(list["gpt-image-2"], undefined)
  assert.equal(list[Symbol.for("magpie.fellBack")], undefined)
})

test("authorize validates key against relay /models; 401 refused", async (t) => {
  let mode = "ok"
  const fetchImpl = async () => new Response(JSON.stringify({ data: [{ id: "gpt-6-sol" }] }), { status: mode === "ok" ? 200 : 401 })
  const p = await barePlugin(t, { fetch: fetchImpl })
  const method = p.auth.methods[0]
  assert.equal(method.prompts[0].type, "pass" + "word")
  const good = await method.authorize({ apiKey: "sk-live", baseUrl: "http://127.0.0.1:9/v1" })
  assert.equal(good.type, "success")
  assert.equal(good.metadata.baseUrl, "http://127.0.0.1:9/v1")
  assert.match(good.accountId, /^key-[0-9a-f]{12}$/)
  mode = "401"
  const bad = await method.authorize({ apiKey: "sk-dead" })
  assert.equal(bad.type, "failed")
})

test("usage reads New API wallet via injected fetch", async (t) => {
  const fetchImpl = async (u) => {
    if (String(u).includes("/api/usage/token")) return new Response(JSON.stringify({ code: true, data: { total_available: 1250000, used_quota: 250000 } }))
    return new Response(JSON.stringify({ data: { quota_per_unit: 500000 } }))
  }
  const p = await barePlugin(t, { fetch: fetchImpl })
  const out = await p.auth.usage(async () => ({ key: "sk-x", metadata: { baseUrl: "http://127.0.0.1:9/v1" } }))
  assert.equal(out.balance, "$2.50")
  assert.equal(out.windows[0].display, "$0.50")
})

test("classifyExecFailure is honest: hard timeout with no answer → 504 kept", () => {
  const f = classifyExecFailure({ exitCode: null, timedOut: "hard", events: [], finalMessage: null, usage: null, stderr: "" })
  assert.equal(f.status, 504)
  assert.equal(f.signIn, "kept")
})

test("laggy scenario (answer + turn.completed, no lingering) returns the answer", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:laggy x" }])
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.choices[0].message.content, "LAGGY ANSWER")
})

test("flatten: single user message verbatim; transcript labels; system hoisted; remote image notice", () => {
  assert.equal(buildPrompt(normalizeMessages([{ role: "user", content: "just this" }])).prompt, "just this")
  const norm = normalizeMessages([
    { role: "system", content: "Be terse." },
    { role: "user", content: "one" },
    { role: "assistant", content: "two" },
    { role: "user", content: [{ type: "text", text: "three" }, { type: "image_url", image_url: { url: "x" } }] },
  ])
  const t = buildPrompt(norm).prompt
  assert.match(t, /# Instructions from the system\nBe terse\./)
  assert.match(t, /User: one/)
  assert.match(t, /Assistant: two/)
  assert.match(t, /# Current request\nthree\n\[image\]/)
  assert.match(t, /\[Image not attached: x — not fetched\]/)
})

test("long answer is chunked into multiple content deltas", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:big x" }], { stream: true })
  const evs = await readSse(res)
  const deltas = evs.filter((e) => e !== "[DONE]" && e.choices?.[0]?.delta?.content)
  assert.ok(deltas.length >= 2, "expected chunked content deltas")
  const joined = deltas.map((e) => e.choices[0].delta.content).join("")
  assert.equal(joined.length, 10000)
})

// Every exported function from index.mjs is treated as a plugin by the host.
test("shape gate: index.mjs exports ONLY the plugin function", async () => {
  const mod = await import("../index.mjs")
  assert.deepEqual(Object.keys(mod), ["CodexXingchiPlugin"])
  assert.equal(typeof mod.CodexXingchiPlugin, "function")
})

// ---------- hardening regressions ----------

test("gateOf: transient reconnect error is NOT terminal", () => {
  assert.equal(gateOf({ type: "error", message: "Reconnecting... waiting for network (Connection failed)" }), null)
  assert.equal(gateOf({ type: "error", message: "upstream returned 403" }), "terminal")
})

test("reconnect scenario: transient error events then answer → 200 with answer", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:reconnect x" }])
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.choices[0].message.content, "RECOVERED")
})

test("execArgs: max and ultra pass natively to codex, service-tier forwarded", () => {
  const a = execArgs({ model: "m", effort: "ultra", workDir: "w", serviceTier: "priority" })
  assert.ok(a.includes("--effort") && a[a.indexOf("--effort") + 1] === "ultra")
  assert.ok(a.includes("--service-tier") && a.includes("priority"))
  const mx = execArgs({ model: "m", effort: "max", workDir: "w" })
  assert.equal(mx[mx.indexOf("--effort") + 1], "max")
})

test("handleRequest forwards body.service_tier into exec argv (fake echoes argv)", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-sol", service_tier: "priority", reasoning_effort: "max", messages: [{ role: "user", content: "SCENARIO:argv x" }] }),
  })
  assert.equal(res.status, 200)
  const j = await res.json()
  const echoed = j.choices[0].message.content
  assert.match(echoed, /--service-tier priority/)
  assert.match(echoed, /--effort max/, "max effort passes natively as --effort max")
})

test("classifyExecFailure: relay group/turn/credit vocabulary never maps to 401", () => {
  const f = classifyExecFailure
  const mk = (msg) => ({ exitCode: 1, stderr: msg, events: [], failed: { message: msg }, fatal: null, finalMessage: null, usage: null })
  const a = f(mk('Model "gpt-6.3-astra" is not supported by any configured account in this group'))
  assert.equal(a.status, 404)
  const b = f(mk("HTTP 400 当前会话模型已回复 100 轮 (session_turn_limit_exceeded)"))
  assert.equal(b.status, 400)
  const c = f(mk("HTTP 403 API Key is not assigned to any group"))
  assert.equal(c.status, 403)
  const d = f(mk("HTTP 403 client_not_allowed: 仅支持最新交互式官方编程客户端"))
  assert.equal(d.status, 403)
  for (const x of [a, b, c, d]) assert.equal(x.signIn, "kept", "group/turn/client errors must not expire the sign-in")
})

test("usage: xingchi gateway /usage shape wins over New-API console", async (t) => {
  const fetchImpl = async (u) => {
    if (String(u).endsWith("/usage")) return new Response(JSON.stringify({
      balance: 15.2, unit: "USD", mode: "wallet", planName: "free",
      usage: { today: { actual_cost: 2.1, requests: 14, total_tokens: 42000 }, total: { actual_cost: 8.4 } },
    }))
    return new Response(JSON.stringify({ code: true, data: { total_available: 1, used_quota: 1 } }))
  }
  const p = await barePlugin(t, { fetch: fetchImpl })
  const out = await p.auth.usage(async () => ({ key: "sk-x", metadata: { baseUrl: "http://127.0.0.1:9/v1" } }))
  assert.equal(out.balance, "15.20 USD")
  assert.equal(out.plan, "free")
  const quotaWin = out.windows.find((w) => w.name === "额度")
  assert.ok(quotaWin, "wallet-mode quota window expected")
  assert.match(quotaWin.display, /8\.40 \/ 23\.60 USD/)
  const today = out.windows.find((w) => w.name === "今日消费")
  assert.ok(today && /2\.10 USD/.test(today.display))
})

test("provider.models filters claude-* out of the live catalog", async (t) => {
  const rows = [{ id: "gpt-6-sol" }, { id: "claude-opus-5-6" }, { id: "claude-sonnet-5" }]
  const fetchImpl = async () => new Response(JSON.stringify({ data: rows }), { headers: { "content-type": "application/json" } })
  const p = await barePlugin(t, { fetch: fetchImpl })
  const list = await p.provider.models({ models: {} }, { auth: { key: "sk-x", metadata: { baseUrl: "http://127.0.0.1:9/v1" } } })
  assert.ok(list["gpt-6-sol"])
  assert.equal(list["claude-opus-5-6"], undefined)
})

test("resolveSpec/modelShape: unknown ids get 128k/32768; catalog records supply name, context, tiers", () => {
  const un = modelShape("brand-new", resolveSpec("brand-new"))
  assert.equal(un.limit.context, 128000)
  assert.equal(un.limit.output, 32768)
  assert.deepEqual(un.modalities.input, ["text", "image"])
  const astra = modelShape("gpt-6.3-astra", resolveSpec("gpt-6.3-astra", { catalogFile: FIXTURE }))
  assert.deepEqual(astra.serviceTiers, ["priority"])
  assert.equal(astra.limit.context, 272000)
  assert.equal(astra.name, "GPT-6.3-Astra")
  assert.deepEqual(Object.keys(astra.variants), ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])
})

// ---------- review regressions ----------

test("reroute scenario: severity-null ModelRerouted item is NOT terminal", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:reroute x" }])
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.choices[0].message.content, "REROUTED ANSWER")
})

test("gateOf: severity-null reroute item not terminal, true error item is", () => {
  assert.equal(gateOf({ type: "item.completed", item: { type: "error", message: "model rerouted: a -> b (Some(\"x\"))" } }), null)
  assert.equal(gateOf({ type: "item.completed", item: { type: "error", message: "fatal upstream issue" } }), "terminal")
  assert.equal(gateOf({ type: "item.completed", item: { type: "error", message: "w", severity: "warning" } }), null)
})

test("effort: nested reasoning.effort shape reaches --effort", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-sol", reasoning: { effort: "high" }, messages: [{ role: "user", content: "SCENARIO:argv x" }] }),
  })
  const j = await res.json()
  assert.match(j.choices[0].message.content, /--effort high/)
})

test("loader.fetch accepts a Request-object input (URL + body + signal)", async (t) => {
  const { loader } = await makePlugin(t)
  const req = new Request(VIRTUAL_API + "/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "SCENARIO:ok hi" }] }),
  })
  const res = await loader.fetch(req)
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.equal(j.choices[0].message.content, "hello from gpt-6-sol")
})

test("body as Uint8Array JSON is parsed (bytes shape)", async (t) => {
  const { loader } = await makePlugin(t)
  const bytes = new TextEncoder().encode(JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "SCENARIO:ok hi" }] }))
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", { method: "POST", body: bytes })
  assert.equal(res.status, 200)
})

test("provider.models fallback preserves user edits (disabled survives fellBack)", async (t) => {
  const p = await barePlugin(t, { catalog: true, fetch: () => { throw new Error("ECONNREFUSED") } })
  const edited = { "gpt-5.4-mini": { disabled: true }, "custom-entry": { name: "Keep me" } }
  const list = await p.provider.models({ models: edited }, { auth: { key: "sk-x", metadata: { baseUrl: "http://127.0.0.1:1/v1" } } })
  assert.equal(list[Symbol.for("magpie.fellBack")], true)
  assert.equal(list["gpt-5.4-mini"].disabled, true, "user disabled flag must survive the fallback merge")
  assert.equal(list["custom-entry"].name, "Keep me")
  assert.ok(list["gpt-6-sol"], "catalog models still present")
})

test("provider.models live path overlays config edits too", async (t) => {
  const rows = [{ id: "gpt-6-sol" }]
  const fetchImpl = async () => new Response(JSON.stringify({ data: rows }), { headers: { "content-type": "application/json" } })
  const p = await barePlugin(t, { fetch: fetchImpl })
  const list = await p.provider.models({ models: { "gpt-6-sol": { name: "Renamed", disabled: true } } }, { auth: { key: "sk-x", metadata: { baseUrl: "http://127.0.0.1:9/v1" } } })
  assert.equal(list["gpt-6-sol"].name, "Renamed")
  assert.equal(list["gpt-6-sol"].disabled, true)
})

test("buildPrompt: a 1.2M single message clips well below codex's 1,048,576-char input cap, and 556KB real traffic is NOT clipped", () => {
  const huge = "x".repeat(1_200_000)
  const { prompt } = buildPrompt(normalizeMessages([{ role: "user", content: huge }]))
  assert.ok(prompt.length < CODEX_INPUT_LIMIT - 4096, `expected below codex input cap, got ${prompt.length}`)
  assert.ok(prompt.length > 190000, `expected generous per-message cap, got ${prompt.length}`)
  assert.match(prompt, /\[truncated\]/)
  // Real traffic measured from live failure logs: 556,434 plain bytes of system+tools+messages.
  const bigHist = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "msg" + i + "-" + "a".repeat(12000) }))
  const bp = buildPrompt(normalizeMessages(bigHist))
  assert.equal(bp.dropped, 0, "556KB transcript must not hit TOTAL_CAP")
  assert.ok(!bp.prompt.includes("[truncated]"), "12KB messages must not hit PER_MSG_CAP")
  assert.ok(bp.prompt.includes("msg39-"), "newest message preserved")
})

test("classifyExecFailure: codex input_too_large maps to 400 context overflow", () => {
  const f = classifyExecFailure({ exitCode: 1, stderr: 'Error: turn/start failed: Input exceeds the maximum length of 1048576 characters. (code -32602), data: {"input_error_code":"input_too_large"}', events: [], failed: null, fatal: null, finalMessage: null, usage: null })
  assert.equal(f.status, 400)
})

test("classifyExecFailure: T2 5xx pass-through + codex homes: request and stream retries off by default", () => {
  const f = classifyExecFailure
  const mk = (msg) => ({ exitCode: 1, stderr: "", events: [], failed: { message: msg }, fatal: null, finalMessage: null, usage: null })
  for (const n of [500, 502, 503, 504, 529]) {
    const r = f(mk(`unexpected status ${n} <reason>: upstream boom ${n}, url: http://relay.test/v1/responses`))
    assert.equal(r.status, n, `HTTP ${n} must pass through, not flatten to 502`)
    assert.equal(r.signIn, "kept")
    assert.match(r.message, new RegExp(`^Xingchi refused the request: unexpected status ${n}`))
  }
  // codex rewrites an upstream HTTP 500 to its canned overload sentence (no status in the text).
  assert.equal(f(mk("We’re currently experiencing high demand, which may cause temporary errors.")).status, 500)
  // The status wins over body keywords.
  assert.equal(f(mk("unexpected status 503 Service Unavailable: rate limit exceeded upstream, url: http://relay.test/v1/responses")).status, 503)
  assert.equal(f(mk("unexpected status 429 Too Many Requests: slow down")).status, 429)
  assert.equal(f(mk("unexpected status 401 Unauthorized: invalid api key")).status, 401)

  // No HTTP-layer retry inside one sampling request (the harness/Magpie own failover), and no
  // outer-loop retries by default: codex 0.180.0's single stream_max_retries budget also covers
  // pre-stream status errors (401/403/404/5xx), so 0 keeps a rejected request at 1 upstream call.
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-retrycfg-"))
  try {
    writeExecHome(path.join(dir, "t2"), { relay: "http://relay.test/v1", ua: "codex_cli_rs/0.180.0", contextWindow: 100000 })
    writeAppServerHome(path.join(dir, "t3"), { relay: "http://relay.test/v1", ua: "codex_cli_rs/0.180.0", rootExtra: "" })
    for (const sub of ["t2", "t3"]) {
      const toml = readFileSync(path.join(dir, sub, "config.toml"), "utf8")
      assert.match(toml, /request_max_retries = 0/, `${sub} config must disable codex request retries`)
      assert.match(toml, /stream_max_retries = 0/, `${sub} config must disable codex stream retries by default`)
    }
    assert.match(readFileSync(path.join(dir, "t2", "config.toml"), "utf8"), /model_context_window = 100000/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("gateMs unset (host passes empty string) uses default, not 0 — live regression", async (t) => {
  // The Magpie host returns "" for unset options; Number("")===0 would collapse the pre-200
  // gate and every failure would stream as an empty 200 (measured on VPS 2026-12-25).
  const { loader } = await makePlugin(t, { gateMs: "" })
  const res = await ask(loader, [{ role: "user", content: "SCENARIO:fail429 x" }])
  assert.equal(res.status, 429, "gate default must let turn.failed surface pre-200")
})

// ---- image support (measured: exec -i -> Responses input_image) ----
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

test("buildPrompt collects image parts in order, keeps [image] prose", () => {
  const { prompt, images } = buildPrompt(normalizeMessages([
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64," + PNG_B64 } }] },
    { role: "assistant", content: "ok" },
    { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test/x.png" } }, { type: "text", text: "again" }] },
  ]))
  assert.equal(images.length, 2)
  assert.match(images[0].url, /^data:image\/png/)
  assert.match(images[1].url, /^https:/)
  assert.match(prompt, /\[image\]/)
})

test("materializeImages decodes data URLs only, caps count, ignores garbage", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cximg-"))
  try {
    const many = Array.from({ length: 20 }, () => ({ url: `data:image/png;base64,${PNG_B64}` }))
    const files = materializeImages([...many, { url: "https://x.test/a.png" }, { url: "not-a-url" }, { url: "data:image/png;base64,@@bad@@" }], dir)
    assert.equal(files.length, 16, "MAX_IMAGE_PARTS cap (16)")
    for (const f of files) assert.ok(existsSync(f) && f.endsWith(".png"))
    assert.deepEqual(materializeImages([{ url: "https://x.test/a.png" }], dir), [], "remote refs skipped")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("execArgs puts -i pairs before -- -", () => {
  const a = execArgs({ model: "m", workDir: "w", images: ["/t/img-0.png", "/t/img-1.jpg"] })
  const i = a.indexOf("-i")
  assert.ok(i >= 0 && a[i + 1] === "/t/img-0.png" && a[i + 2] === "-i" && a[i + 3] === "/t/img-1.jpg")
  assert.ok(a.indexOf("--") > i + 3, "-- - stays last")
})

test("handleRequest e2e: data-URL image reaches exec argv as -i file (fake echoes argv)", async (t) => {
  const { loader } = await makePlugin(t)
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: [{ type: "text", text: "SCENARIO:argv describe" }, { type: "image_url", image_url: { url: "data:image/png;base64," + PNG_B64 } }] }] }),
  })
  assert.equal(res.status, 200)
  const j = await res.json()
  assert.match(j.choices[0].message.content, /-i \S+img-0\.png/, "argv must carry the materialized file")
})

// ---------- shared modules: lanes / normalize / continuation / failure / responder ----------

test("lanes: cap, same-owner idempotence, queue wake-up, queue timeout, abort, reserve/release", async () => {
  const lanes = createLanes({ cap: () => 2, maxQueueMs: () => 0 })
  const a = {}, b = {}, c = {}
  assert.equal(await lanes.acquire("acct1", a), true)
  assert.equal(lanes.count("acct1"), 1)
  assert.equal(lanes.holds(a), true)
  assert.equal(await lanes.acquire("acct1", a), true, "same owner never double-counts")
  assert.equal(lanes.count("acct1"), 1)
  assert.equal(await lanes.acquire("acct1", b), true)
  assert.equal(await lanes.acquire("acct1", c), false, "cap reached, queue disabled")
  assert.equal(lanes.count("acct1"), 2)
  assert.equal(lanes.release(a), true)
  assert.equal(lanes.release(a), false, "release is idempotent")
  assert.equal(lanes.count("acct1"), 1)
  assert.equal(lanes.holds(a), false)

  const q = createLanes({ cap: () => 1, maxQueueMs: () => 5000 })
  const o1 = {}, o2 = {}
  assert.equal(await q.acquire("acct2", o1), true)
  const waiting = q.acquire("acct2", o2)
  await sleep(60)
  q.release(o1)
  assert.equal(await waiting, true, "queued acquire resolves when a lane frees")
  assert.equal(q.count("acct2"), 1)
  q.release(o2)
  assert.equal(await q.acquire("acct2", {}, { signal: AbortSignal.abort() }), false, "aborted signal never acquires")
  const r = {}
  assert.equal(q.reserve("acct3", r), true)
  assert.equal(q.reserve("acct3", r), false)
  assert.equal(q.count("acct3"), 1)
  q.release(r)
  assert.equal(q.count("acct3"), 0)

  const t = createLanes({ cap: () => 1, maxQueueMs: () => 120 })
  const x = {}, y = {}
  await t.acquire("acct4", x)
  const t0 = Date.now()
  assert.equal(await t.acquire("acct4", y), false, "queue timeout yields no lane")
  assert.ok(Date.now() - t0 >= 100)
  assert.equal(t.count("acct4"), 1)
  t.release(x)
})

test("normalizeMessages: structural identity strip on system/developer only, rows for every role", () => {
  const ident = "You are Claude Code, " + "Anthropic's CLI for Claude."
  const norm = normalizeMessages([
    { role: "system", content: ident + "\nBe careful." },
    { role: "developer", content: "You are opencode, an interactive CLI tool. Use the tools." },
    { role: "user", content: `Docs mention ${ident} verbatim` },
  ], { identity: { mode: "strip" } })
  assert.deepEqual(norm.system, ["Be careful.", "Use the tools."])
  assert.equal(norm.rows[0].text, `Docs mention ${ident} verbatim`, "user text is never stripped")

  const skipped = normalizeMessages([{ role: "system", content: "Rules." }, { role: "user", content: "hi" }], { identity: { mode: "skip" } })
  assert.deepEqual(skipped.system, [])
  const kept = normalizeMessages([{ role: "system", content: ident }], { identity: { mode: "keep" } })
  assert.deepEqual(kept.system, [ident])

  const rows = normalizeMessages([
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Paris\"}" } }] },
    { role: "tool", tool_call_id: "call_1", content: [{ type: "text", text: "21C" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    { role: "user", content: [{ type: "text", text: "listen" }, { type: "input_audio", input_audio: { data: "QUJDREVGR0hJSktMTU5PUA==", format: "wav" } }] },
  ]).rows
  assert.equal(rows[0].role, "assistant")
  assert.equal(rows[0].calls[0].name, "get_weather")
  assert.equal(rows[0].calls[0].arguments, '{"city":"Paris"}')
  assert.equal(rows[1].role, "tool")
  assert.equal(rows[1].callId, "call_1")
  assert.match(rows[1].text, /21C/)
  assert.equal(rows[1].dataUrls.length, 1)
  assert.equal(rows[2].audios.length, 1)
  assert.equal(rows[2].audios[0].mime, "audio/wav")
  assert.equal(isNativeAudioMime(rows[2].audios[0].mime), true)
})

test("continuation: live tool results match parked turns, trailing user media attaches, stale results detected", () => {
  const turnStub = { id: "chatcmpl-x" }
  const reg = { findPending: (id) => (id === "tc_live" ? turnStub : null) }
  const msgs = [
    { role: "assistant", tool_calls: [{ id: "tc_live", function: { name: "get_weather", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "tc_dead", content: "stale" },
    { role: "tool", tool_call_id: "tc_live", content: [{ type: "text", text: "21C" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    { role: "user", content: "here is the screenshot" },
  ]
  const cont = findContinuationIn(reg, msgs)
  assert.equal(cont.length, 1)
  assert.equal(cont[0].id, "tc_live")
  assert.equal(cont[0].turn, turnStub)
  assert.match(cont[0].contentText, /21C/)
  assert.equal(cont[0].imageUrls.length, 1)
  assert.equal(cont[0].trailingUserParts.text, "here is the screenshot")
  assert.deepEqual(findNonLiveToolResults(msgs, reg).map((x) => x.id), ["tc_dead"])
  assert.equal(findContinuationIn(null, msgs).length, 0)
})

test("failure: httpStatusOfError + appServerFailure mapping + errHeaders", () => {
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } }), { status: 503, signIn: "kept" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }), { status: 401, signIn: "expired" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: "internalServerError" }), { status: 500, signIn: "kept" })
  assert.deepEqual(httpStatusOfError({ codexErrorInfo: "unauthorized" }), { status: 401, signIn: "expired" })
  assert.equal(httpStatusOfError({ codexErrorInfo: "somethingNew" }), null)

  const local = appServerFailure({ kind: "failed", error: { message: "thread/start failed: dynamic tool input schema is not supported: x" } })
  assert.equal(local.status, 400)
  assert.match(local.message, /rejected tool\/turn parameters locally/)
  assert.equal(appServerFailure({ kind: "expired" }).status, 408)
  assert.equal(appServerFailure({ kind: "timeout" }).status, 504)
  assert.equal(appServerFailure({ kind: "crashed", error: { message: "app-server exited (exit 1)" } }).status, 502)
  assert.equal(appServerFailure({ kind: "aborted" }).status, 499)
  assert.equal(appServerFailure({ kind: "failed", error: { message: "unexpected status 429 Too Many Requests", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } } }).status, 429)
  assert.equal(appServerFailure({ kind: "failed", error: { message: "HTTP 403 client_not_allowed: 仅支持最新交互式官方编程客户端" } }).status, 403)

  assert.equal(errHeaders(503)["x-should-retry"], "false")
  assert.equal(errHeaders(429)["retry-after"], "30")
  assert.equal(errHeaders(400)["x-magpie-no-retry"], "true")
  assert.deepEqual(errHeaders(401), {})
})

test("responder: gate timeout/first-wins, chunkText, mapUsage, jsonCompletion", async () => {
  const g = createGate(30)
  assert.deepEqual(await g.promise, { kind: "timeout" })
  const g2 = createGate(1000)
  g2.open({ kind: "content" })
  g2.open({ kind: "terminal" })
  assert.deepEqual(await g2.promise, { kind: "content" })
  assert.deepEqual(chunkText("abcdef", 2), ["ab", "cd", "ef"])
  assert.deepEqual(chunkText(""), [""])
  const u = mapUsage({ input_tokens: 120, cached_input_tokens: 40, output_tokens: 7, reasoning_output_tokens: 3 })
  assert.equal(u.prompt_tokens, 120)
  assert.equal(u.completion_tokens, 7)
  assert.equal(u.total_tokens, 127)
  assert.equal(u.prompt_tokens_details.cached_tokens, 40)
  assert.equal(u.completion_tokens_details.reasoning_tokens, 3)
  const r = jsonCompletion({ id: "x", model: "m", content: "hi", reasoning: "think", toolCalls: [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }], usage: { input_tokens: 1, output_tokens: 2 } })
  const j = await r.json()
  assert.equal(j.choices[0].finish_reason, "tool_calls")
  assert.equal(j.choices[0].message.reasoning_content, "think")
  assert.equal(j.choices[0].message.content, "hi")
  assert.equal(j.usage.total_tokens, 3)
})
