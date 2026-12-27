// Bridge turn lifecycle (pass 4 interface): lane leases owned by the bridge, the handle's leg
// seam, and per-thread loop-proxy cleanup at settle. Offline: fake app-server child + a
// 127.0.0.1 mock relay.
import { test } from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { mkdtempSync, rmSync } from "node:fs"
import { createBridge, normalizeTools } from "../lib/appserver.mjs"
import { createLanes } from "../lib/lanes.mjs"
import { writeAppServerHome, childEnv } from "../lib/codex-home.mjs"
import { startLoopProxy } from "../lib/loopproxy.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const FAKE_AS = path.join(here, process.platform === "win32" ? "fake-app-server.cmd" : "fake-app-server.mjs")
const RELAY = "http://127.0.0.1:9/v1" // closed loopback port: the fake's model ping fails fast
const KEY = "sk-bridge-direct"
const acctOf = (key) => createHash("sha256").update(String(key)).digest("hex").slice(0, 16)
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeoutMs = 8000, stepMs = 25) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > timeoutMs) throw new Error("until: timeout after " + timeoutMs + "ms")
    await sleep(stepMs)
  }
}

// Loopback relay stand-in: records every /responses POST forwarded through a loop proxy.
// With hold:true the first response waits for release(), so a test can observe the in-flight
// call before the fake app-server completes the turn and the bridge drops the thread's proxy state.
async function mockRelay(t, usage = { input_tokens: 30, output_tokens: 7, total_tokens: 37 }, { hold = false } = {}) {
  const got = []
  const held = []
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      let body = null
      try { body = JSON.parse(raw) } catch {}
      got.push({ url: req.url, headers: req.headers, body })
      const send = () => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ id: "resp_" + got.length, object: "response", output: [], usage }))
      }
      if (hold && got.length === 1) held.push(send)
      else send()
    })
  })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  t.after(async () => { try { srv.closeAllConnections?.() } catch {}; await new Promise((r) => srv.close(r)) })
  return { url: `http://127.0.0.1:${srv.address().port}/v1`, got, release() { while (held.length) held.shift()() } }
}

function makeBridge(t, { lanes = null, relay = RELAY, key = KEY } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-bridge-"))
  const baseDir = path.join(dir, "data")
  const acct = acctOf(key)
  const bridge = createBridge({
    baseDir,
    homeFor: (a) => path.join(baseDir, `as-${a}`),
    writeHome: (home, cfg) => writeAppServerHome(home, { relay: cfg.relay, ua: cfg.ua, rootExtra: cfg.rootExtra }),
    envFor: (home) => childEnv({ homeDir: dir, codexHome: home, key }),
    binary: () => ({ binary: FAKE_AS, version: "0.180.0-fake" }),
    timeoutMs: 30000,
    contTtlMs: 5000,
    processIdleMs: 600000,
    ...(lanes ? { lanes } : {}),
  })
  t.after(async () => { try { bridge.killAll() } catch {}; await sleep(80); try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  const cfg = { relay, ua: "codex_cli_rs/0.180.0-fake", key }
  return { bridge, dir, cfg, acct, baseDir }
}

function specOf(cfg, dir, promptText, extra = {}) {
  const workDir = mkdtempSync(path.join(dir, "w-"))
  return { cfg, model: "gpt-6-sol", promptText, cwd: workDir, workDir, ...extra }
}

// Begin a turn holding a lane lease, with the given tools registered.
async function beginToolTurn(bridge, acct, cfg, dir, promptText, toolDefs, extra = {}) {
  const tools = normalizeTools(toolDefs)
  const lease = await bridge.acquireLane(acct, {})
  assert.ok(lease)
  const turn = await bridge.beginTurn(acct, {
    ...specOf(cfg, dir, promptText),
    dynamicTools: tools.tools, wireToName: tools.wireToName, origToWire: tools.origToWire,
    lease, ...extra,
  })
  return { turn, tools }
}

// The debounced park snapshot (null until parallel tool calls stopped arriving).
const parked = (turn) => until(() => turn.pendingPark, 8000)

test("1. bridge lane lease: cap, a running turn holds its lane, park gives it back, answer re-acquires, settle releases", async (t) => {
  const lanes = createLanes({ cap: () => 1, maxQueueMs: () => 0 })
  const { bridge, acct, cfg, dir } = makeBridge(t, { lanes })

  // Without a lanes dependency a lease is a no-op token.
  const noLanes = makeBridge(t, { key: "sk-bridge-nolanes" })
  const free = await noLanes.bridge.acquireLane(noLanes.acct, {})
  assert.equal(free.owner, null)
  free.release()

  // Lease: carries the account, holds one lane, releases idempotently, honors abort.
  const lease = await bridge.acquireLane(acct, {})
  assert.equal(lease.acct, acct)
  assert.equal(lanes.count(acct), 1)
  assert.equal(await bridge.acquireLane(acct, {}), null, "cap reached: no lease")
  assert.equal(await bridge.acquireLane(acct, { signal: AbortSignal.abort() }), null, "aborted: no lease")
  lease.release()
  lease.release()
  assert.equal(lanes.count(acct), 0)

  // A running turn holds its lane until it settles.
  const slow = await bridge.beginTurn(acct, { ...specOf(cfg, dir, "SCENARIO:slow x"), lease: await bridge.acquireLane(acct, {}) })
  assert.equal(lanes.count(acct), 1, "running turn holds its lane")
  assert.equal((await slow.outcome).kind, "completed")
  assert.equal(lanes.count(acct), 0, "settled turn released its lane")

  // A parked turn holds no lane; another conversation takes it; answer reports busy back.
  const { turn } = await beginToolTurn(bridge, acct, cfg, dir, "SCENARIO:tool x", [WEATHER_TOOL])
  const snap = await parked(turn)
  assert.equal(snap.length, 1)
  assert.equal(lanes.count(acct), 0, "parked turn holds no lane")
  const other = await bridge.acquireLane(acct, {})
  assert.ok(other, "another conversation takes the lane while the turn is parked")
  assert.deepEqual(await turn.answer({ answers: [{ tcId: snap[0].tcId, answer: { text: "21C" } }] }), { busy: "lane" })
  assert.equal(turn.state, "parked", "a refused answer leaves the turn parked")
  other.release()

  // An aborted answer never takes the lane.
  assert.deepEqual(await turn.answer({ signal: AbortSignal.abort(), answers: [{ tcId: snap[0].tcId, answer: { text: "21C" } }] }), { aborted: true })
  assert.equal(turn.state, "parked")
  assert.equal(lanes.count(acct), 0)

  // With the lane free, answer re-acquires it and the turn runs to completion.
  assert.deepEqual(await turn.answer({ answers: [{ tcId: snap[0].tcId, answer: { text: "21C" } }] }), { ok: true })
  const out = await turn.outcome
  assert.equal(out.kind, "completed")
  assert.match(out.text, /TOOLRESULT<21C>/)
  assert.equal(lanes.count(acct), 0, "settled turn holds no lane")
})

test("2. bridge answer: a partial answer leaves the turn parked and gives the lane back; the rest resumes it", async (t) => {
  const lanes = createLanes({ cap: () => 1, maxQueueMs: () => 0 })
  const { bridge, acct, cfg, dir } = makeBridge(t, { lanes })
  const { turn } = await beginToolTurn(bridge, acct, cfg, dir, "SCENARIO:parallel x", [WEATHER_TOOL, LOOKUP_TOOL])
  const snap = await parked(turn)
  assert.deepEqual(snap.map((p) => p.name), ["get_weather", "lookup"])

  assert.deepEqual(await turn.answer({ answers: [{ tcId: snap[0].tcId, answer: { text: "21C" } }] }), { ok: true })
  assert.equal(turn.state, "parked", "one of two answers: still parked")
  assert.equal(lanes.count(acct), 0, "partial answer gives the lane back")

  // The still-parked call is re-emitted once the answer's output settled; answering it finishes the turn.
  const rest = await until(() => { const p = turn.pendingPark; return p && p.length === 1 ? p : null })
  assert.equal(rest[0].tcId, snap[1].tcId)
  assert.deepEqual(await turn.answer({ answers: [{ tcId: rest[0].tcId, answer: { text: "found" } }] }), { ok: true })
  const out = await turn.outcome
  assert.equal(out.kind, "completed")
  assert.match(out.text, /TOOLRESULT<found>/)
  assert.equal(lanes.count(acct), 0, "settled turn holds no lane")
})

test("3. bridge answer: concurrent answers are refused as busy; a queued answer aborts cleanly and runs when the lane frees", async (t) => {
  const lanes = createLanes({ cap: () => 1, maxQueueMs: () => 4000 })
  const { bridge, acct, cfg, dir } = makeBridge(t, { lanes })
  const { turn } = await beginToolTurn(bridge, acct, cfg, dir, "SCENARIO:tool x", [WEATHER_TOOL])
  const snap = await parked(turn)
  const blocker = await bridge.acquireLane(acct, {})
  assert.ok(blocker, "blocker takes the only lane")

  // Abort while queued for the lane: no lane taken, turn stays parked, no answer delivered.
  const ac = new AbortController()
  const pa = turn.answer({ signal: ac.signal, answers: [{ tcId: snap[0].tcId, answer: { text: "21C" } }] })
  assert.deepEqual(await turn.answer({ answers: [{ tcId: snap[0].tcId, answer: { text: "21C" } }] }), { busy: "answering" })
  ac.abort()
  assert.deepEqual(await pa, { aborted: true })
  assert.equal(turn.state, "parked")
  assert.equal(lanes.count(acct), 1, "the blocker still holds the only lane")

  // A queued answer resumes as soon as the lane frees.
  const p1 = turn.answer({ answers: [{ tcId: snap[0].tcId, answer: { text: "21C" } }] })
  await sleep(30)
  assert.deepEqual(await turn.answer({ answers: [{ tcId: snap[0].tcId, answer: { text: "21C" } }] }), { busy: "answering" })
  blocker.release()
  assert.deepEqual(await p1, { ok: true })
  const out = await turn.outcome
  assert.equal(out.kind, "completed")
  assert.match(out.text, /TOOLRESULT<21C>/)
  assert.equal(lanes.count(acct), 0, "settled turn holds no lane")
})

test("4. bridge handle: leg seam only; tools view is origToWire, fcCount (incl. replayed), modelCalls", async (t) => {
  const { bridge, acct, cfg, dir } = makeBridge(t)
  const { turn, tools } = await beginToolTurn(bridge, acct, cfg, dir, "SCENARIO:tool x", [WEATHER_TOOL, LOOKUP_TOOL], { replayedFcCount: 2 })
  assert.deepEqual(Object.keys(turn).sort(), [
    "acct", "answer", "configure", "id", "interrupt", "onEvent", "outcome", "pendingPark", "state", "steer", "tools", "usage",
  ])
  for (const gone of ["slot", "parked", "tryAnswer", "endAnswer", "addTools"]) assert.equal(gone in turn, false, gone)

  // fcCount starts at the replayed function_call count and grows with each parked call.
  assert.deepEqual(turn.tools(), { origToWire: tools.origToWire, fcCount: 2, modelCalls: 0 })
  const snap = await parked(turn)
  assert.equal(snap.length, 1)
  assert.deepEqual(turn.tools(), { origToWire: tools.origToWire, fcCount: 3, modelCalls: 0 })
  assert.equal(turn.usage(), null)

  // modelCalls mirrors the loop proxy's forwarded /responses count for this thread.
  const proc = bridge._pool.get(acct)
  const threadId = [...proc.threads.keys()][0]
  const r = await fetch(`${proc.loopProxy.url}/responses`, {
    method: "POST", headers: { "content-type": "application/json", "session-id": threadId },
    body: JSON.stringify({ model: "gpt-6-sol", stream: false, input: [] }),
  })
  await r.text() // closed relay port: the proxy answers 502, but the call is counted
  assert.equal(turn.tools().modelCalls, 1)
  assert.equal(turn.tools().fcCount, 3)
})

test("5. bridge settle: reads usage from the loop proxy, then drops every trace of the thread", async (t) => {
  const relay = await mockRelay(t, undefined, { hold: true })
  const { bridge, acct, cfg, dir } = makeBridge(t, { relay: relay.url })
  const { turn } = await beginToolTurn(bridge, acct, cfg, dir, "SCENARIO:tool x", [WEATHER_TOOL])
  const snap = await parked(turn)
  const proc = bridge._pool.get(acct)
  const threadId = [...proc.threads.keys()][0]
  const lp = proc.loopProxy
  assert.ok(lp, "pooled process runs a loop proxy")
  turn.configure({ overrides: { temperature: 0.2 } })
  assert.deepEqual(lp.getOverride(threadId), { temperature: 0.2 })
  assert.equal(lp.modelCallsFor(threadId), 0)

  assert.deepEqual(await turn.answer({ answers: [{ tcId: snap[0].tcId, answer: { text: "21C" } }] }), { ok: true })
  // The answer's model call goes through the proxy to the mock relay: counted while in flight.
  await until(() => lp.modelCallsFor(threadId) === 1 && relay.got.length === 1)
  relay.release()
  const out = await turn.outcome
  assert.equal(out.kind, "completed")
  assert.deepEqual(out.usage, { input_tokens: 30, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 0 })
  assert.equal(relay.got.length, 1)

  // Usage was read from the proxy first; after settle the thread left nothing on it.
  assert.equal(lp.getOverride(threadId), undefined)
  assert.equal(lp.modelCallsFor(threadId), 0)
  assert.deepEqual(lp.callUsagesFor(threadId), [])
  assert.equal(proc.threads.has(threadId), false)

  // A later /responses for the same thread id is forwarded with no leftover rewrite.
  const r = await fetch(`${lp.url}/responses`, {
    method: "POST", headers: { "content-type": "application/json", "session-id": threadId },
    body: JSON.stringify({ model: "gpt-6-sol", stream: false, input: [{ role: "user", content: [{ type: "input_text", text: "after" }] }] }),
  })
  assert.equal(r.status, 200)
  await r.text()
  const last = relay.got.at(-1).body
  assert.equal("temperature" in last, false)
  assert.equal(last.input[0].content.length, 1)
})

test("6. loopproxy dropThread: forgets one thread's override, queued extra parts, call count and usages", async (t) => {
  const relay = await mockRelay(t, { input_tokens: 3, output_tokens: 2, total_tokens: 5 })
  const lp = await startLoopProxy({ relayUrl: relay.url })
  t.after(() => { try { lp.close() } catch {} })
  const audio = { type: "input_audio", input_audio: { data: "AAAA", format: "flac" } }
  const input = [{ role: "user", content: [{ type: "input_text", text: "hi" }] }]
  const post = (thread) => fetch(`${lp.url}/responses`, {
    method: "POST", headers: { "content-type": "application/json", "session-id": thread },
    body: JSON.stringify({ model: "gpt-6-sol", prompt_cache_key: thread, stream: false, input }),
  })

  lp.setOverride("th-A", { temperature: 0.1 })
  lp.setOverride("th-B", { temperature: 0.9 })
  lp.queueExtraInputParts("th-A", [audio])
  lp.queueExtraInputParts("th-B", [audio])
  await (await post("th-A")).text()
  let b = relay.got[0].body
  assert.equal(b.temperature, 0.1)
  assert.equal(b.input[0].content.length, 2, "queued audio part appended to the last user message")
  assert.equal(lp.modelCallsFor("th-A"), 1)
  assert.equal(lp.callUsagesFor("th-A").length, 1)

  // Queue more parts for th-A, then drop the thread.
  lp.queueExtraInputParts("th-A", [audio])
  lp.dropThread("th-A")
  assert.equal(lp.getOverride("th-A"), undefined)
  assert.equal(lp.modelCallsFor("th-A"), 0)
  assert.deepEqual(lp.callUsagesFor("th-A"), [])

  // The next request on th-A is forwarded untouched: no override, no appended parts.
  await (await post("th-A")).text()
  b = relay.got[1].body
  assert.equal("temperature" in b, false)
  assert.equal(b.input[0].content.length, 1)
  assert.equal(lp.modelCallsFor("th-A"), 1, "counting restarts for the dropped thread")
  assert.equal(lp.callUsagesFor("th-A").length, 1)

  // Other threads keep their state: th-B still gets its override and its queued part.
  await (await post("th-B")).text()
  b = relay.got[2].body
  assert.equal(b.temperature, 0.9)
  assert.equal(b.input[0].content.length, 2)
  assert.deepEqual(lp.getOverride("th-B"), { temperature: 0.9 })
  assert.equal(lp.modelCallsFor("th-B"), 1)
  assert.equal(lp.callUsagesFor("th-B").length, 1)
})
