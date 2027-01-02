#!/usr/bin/env node
// Fake `codex app-server --stdio` for the T3 unit tests.
// Speaks JSONL-RPC on stdin/stdout, replays deterministic scenarios keyed by a SCENARIO:<name>
// token in the turn/start input text. Also answers `--version` and emulates a minimal
// `codex exec --json` run (T2 fallback routing proof).
//
// Lifetime: like the real app-server, it NEVER exits after turn/completed — it dies with stdin
// (end) or SIGTERM, so the bridge pool can reuse it across the two POSTs of one conversation leg.
import { appendFileSync, readFileSync } from "node:fs"
import path from "node:path"

const argv = process.argv.slice(2)

if (argv.includes("--version")) {
  process.stdout.write("codex-cli 0.180.0-fake\n")
  process.exit(0)
}
if (argv[0] === "exec") {
  // T2 shape: thread.started -> item.completed(agent_message) -> turn.completed, then exit 0.
  const out = [
    { type: "thread.started", thread_id: "th_fake_t2" },
    { type: "item.completed", item: { id: "i1", type: "agent_message", text: "T2-FALLBACK-OK" } },
    { type: "turn.completed", usage: { input_tokens: 9, cached_input_tokens: 0, output_tokens: 3, reasoning_output_tokens: 0 } },
  ]
  for (const e of out) process.stdout.write(JSON.stringify(e) + "\n")
  await new Promise((r) => setTimeout(r, 30)) // let the pipe flush before exit
  process.exit(0)
}

// Lifecycle trace for tests: the fake's cwd is its app-server home, so the bridge (and tests)
// can observe spawns, threads, parks, answers, interrupts and exits without poking internals.
const eventsFile = path.join(process.cwd(), "fake-events.log")
function logEvent(s) { try { appendFileSync(eventsFile, s + "\n") } catch {} }
logEvent("spawn:" + process.pid)
process.on("exit", () => logEvent("exit:" + process.pid))

let carry = ""
let turnN = 0
const threads = new Map() // threadId -> { dynamicTools, ephemeral, scenario, turnId, answered: Map<rpcId, ok> }
const pendingCalls = new Map() // client reply id (to our item/tool/call) -> { threadId, tool }
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n")
const notify = (threadId, method, params) => out({ jsonrpc: "2.0", method, params: { threadId, ...(params ?? {}) } })

function scenarioOf(input) {
  let found = null
  for (const it of Array.isArray(input) ? input : []) {
    const m = /SCENARIO:(\w+)/.exec(String(it?.text ?? ""))
    if (m) found = m[1]
  }
  return found
}
function itemText(it) {
  if (!it || typeof it !== "object") return ""
  const parts = []
  if (typeof it.text === "string") parts.push(it.text)
  if (Array.isArray(it.content)) for (const c of it.content) if (c?.type === "input_text" && typeof c.text === "string") parts.push(c.text)
  if (typeof it.output === "string") parts.push(it.output)
  else if (Array.isArray(it.output)) for (const c of it.output) if (c?.type === "input_text" && typeof c.text === "string") parts.push(c.text)
  return parts.join("\n")
}
function scenarioFromItems(items) {
  let found = null
  for (const it of Array.isArray(items) ? items : []) {
    const m = /SCENARIO:(\w+)/.exec(itemText(it))
    if (m) found = m[1]
  }
  return found
}
const textOfInput = (input) => (Array.isArray(input) ? input : []).filter((i) => i?.type === "text").map((i) => String(i.text ?? "")).join("\n")
const imagesOfInput = (input) => (Array.isArray(input) ? input : []).filter((i) => i?.type === "localImage").map((i) => String(i.path ?? ""))

function emitDeltas(threadId, turnId, pieces, itemId, finalText) {
  let full = ""
  for (const p of pieces) {
    full += p
    notify(threadId, "item/agentMessage/delta", { turnId, itemId, delta: p })
  }
  notify(threadId, "item/completed", { turnId, item: { id: itemId, type: "agentMessage", text: finalText ?? full } })
}
// Live-delta shape: pieces land in SEPARATE stdout chunks (real codex streams over time), so a
// stream consumer can observe each delta as its own SSE frame.
async function emitDeltasSpaced(threadId, turnId, pieces, itemId, gapMs = 25) {
  let full = ""
  for (const p of pieces) {
    full += p
    notify(threadId, "item/agentMessage/delta", { turnId, itemId, delta: p })
    await delay(gapMs)
  }
  notify(threadId, "item/completed", { turnId, item: { id: itemId, type: "agentMessage", text: full } })
}
// Each model call inside a leg also posts a /responses request through the loopback proxy the
// bridge handed codex as base_url (config.toml). With a mock relay this proves per-thread wire
// overrides; with an unreachable relay it fails fast (proxy 502) and records nothing.
let cachedBaseUrl
function relayBaseUrl() {
  if (cachedBaseUrl !== undefined) return cachedBaseUrl
  cachedBaseUrl = null
  try {
    const toml = readFileSync(path.join(process.env.CODEX_HOME || "", "config.toml"), "utf8")
    const m = /base_url\s*=\s*"([^"]+)"/.exec(toml)
    if (m) cachedBaseUrl = m[1].replace(/\/+$/, "")
  } catch {}
  return cachedBaseUrl
}
async function modelCall(threadId) {
  const base = relayBaseUrl()
  if (!base) return
  const th = threads.get(threadId)
  try {
    const res = await fetch(`${base}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json",
        "session-id": threadId, "prompt_cache_key": threadId, authorization: "Bearer fake-relay",
        "user-agent": "codex_cli_rs/0.180.0", originator: "codex_cli_rs", version: "0.180.0",
        "x-client-request-id": `${threadId}-req-1`,
        "x-codex-turn-metadata": JSON.stringify({ turn_id: "fake-turn", sandbox: "read-only" }),
      },
      body: JSON.stringify({ model: th?.model || "gpt-6-sol", prompt_cache_key: threadId, stream: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "ping" }] }] }),
      // Generous: with the Node relay transport this POST pays a Node child cold start.
      signal: AbortSignal.timeout(10000),
    })
    await res.arrayBuffer().catch(() => {})
  } catch {}
}
async function emitUsage(threadId, turnId) {
  const last = { inputTokens: 11, cachedInputTokens: 2, cacheWriteInputTokens: 0, outputTokens: 4, reasoningOutputTokens: 1, totalTokens: 15 }
  const th = threads.get(threadId)
  if (th) {
    th.totalUsage ??= { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 }
    for (const k of Object.keys(th.totalUsage)) th.totalUsage[k] += last[k] ?? 0
  }
  // Real codex: `last` is per model call; `total` is cumulative across the whole thread.
  notify(threadId, "thread/tokenUsage/updated", { turnId, tokenUsage: { last, total: th ? { ...th.totalUsage } : { ...last } } })
  await modelCall(threadId)
}
function complete(threadId, turnId, status = "completed", error = null) {
  notify(threadId, "turn/completed", { turn: { id: turnId, status, ...(error ? { error } : {}) } })
  logEvent(`complete:${threadId}:${status}`)
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

let srvReqN = 0
function sendToolCall(threadId, turnId, _rpcId, tool, callId, args, namespace = null) {
  const rpcId = "srv-" + (++srvReqN) // unique per server->client request, even concurrently
  out({
    jsonrpc: "2.0", id: rpcId, method: "item/tool/call",
    params: { threadId, turnId, tool, namespace, callId, arguments: args, supportedResultFormat: "structuredContent" },
  })
  pendingCalls.set(rpcId, { threadId, turnId, tool, callId, namespace })
  logEvent(`park:${callId}:${tool}`)
}

// Scenario drivers run async after turn/start replies. The park scenarios HOLD the server->client
// request open (never answered locally) until the client answers — exactly the real contract.
async function runScenario(th, sc, turnId) {
  const { threadId } = th
  if (sc === "deltas" || sc === "ok") {
    await emitDeltasSpaced(threadId, turnId, ["HELLO ", "FROM ", "FAKE"], "i1")
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "echo") {
    const names = (th.dynamicTools ?? []).map((t) => t.name).join(",")
    const leak = Object.keys(process.env).some((k) => k.startsWith("MAGPIE_"))
    const argvLeak = process.argv.some((a) => /sk-/.test(String(a)))
    const injFc = (th.injected || []).filter((i) => i.type === "function_call").map((i) => i.name).join(",")
    const enc = (s) => encodeURIComponent(String(s ?? ""))
    emitDeltas(threadId, turnId, [`TOOLS:${names}|eph:${th.ephemeral}|iso:${th.isolatedDynamicTools === true}|envs:${Array.isArray(th.environments) ? th.environments.length : "unset"}|injfc:${injFc || "none"}|env:${leak ? "LEAK" : "clean"}|argv:${argvLeak ? "LEAK" : "clean"}|dev=${enc(th.developerInstructions)}|base=${enc(th.baseInstructions)}|effort=${th.turnEffort ?? "unset"}|tier=${th.turnServiceTier ?? "unset"}`], "i1")
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "imagecheck") {
    const imgsInTurn = imagesOfInput(th.input)
    const audsInTurn = (th.input || []).filter((i) => i?.type === "audio").length
    if (!th.imgStep) {
      th.imgStep = 1
      sendToolCall(threadId, turnId, "srv-img", "get_weather", "cc_img1", { city: "Paris" })
      return
    }
    const steerAud = (th.steered || []).filter((i) => i?.type === "audio").length
    const steerImg = (th.steered || []).filter((i) => i?.type === "image").length
    const steerTxt = (th.steered || []).filter((i) => i?.type === "text").map((i) => i.text).join("|")
    emitDeltas(threadId, turnId, [`IMGCHECK:lastImgs=${th.lastAnswerImgs || 0}:turnImgs=${imgsInTurn.length}:turnAuds=${audsInTurn}:lastAuds=${th.lastAnswerAuds || 0}:steerImg=${steerImg}:steerAud=${steerAud}:steerTxt=${steerTxt}`], "i-img")
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "reasonsum") {
    notify(threadId, "item/reasoning/summaryTextDelta", { turnId, itemId: "r1", summaryIndex: 0, delta: "Plan: " })
    notify(threadId, "item/reasoning/summaryTextDelta", { turnId, itemId: "r1", summaryIndex: 0, delta: "answer clearly." })
    notify(threadId, "item/completed", { turnId, item: { id: "r1", type: "reasoning", summary: [{ type: "summary_text", text: "Plan: answer clearly." }] } })
    await emitDeltasSpaced(threadId, turnId, ["DONE-", "OK"], "i-rs", 15)
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "commentary") {
    notify(threadId, "item/started", { turnId, item: { id: "m-comm", type: "agentMessage", phase: "commentary" } })
    emitDeltas(threadId, turnId, ["Let me check the ", "files first."], "m-comm")
    // Make item/completed report phase commentary explicitly (real codex 0.180.0)
    // (emitDeltas already sent completed without phase; also emit final_answer with partial delta + completed suffix)
    await delay(15)
    notify(threadId, "item/started", { turnId, item: { id: "m-final", type: "agentMessage", phase: "final_answer" } })
    notify(threadId, "item/agentMessage/delta", { turnId, itemId: "m-final", delta: "Final " })
    await delay(15)
    notify(threadId, "item/completed", { turnId, item: { id: "m-final", type: "agentMessage", phase: "final_answer", text: "Final answer text." } })
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "commentarynot") {
    notify(threadId, "item/started", { turnId, item: { id: "m-comm2", type: "agentMessage", phase: "commentary" } })
    emitDeltas(threadId, turnId, ["Checking things…"], "m-comm2")
    // Simulate upstream that tags commentary phase only on item/completed (late binding): clear map not possible, so use a fresh item whose started phase is null
    notify(threadId, "item/started", { turnId, item: { id: "m-latecomm", type: "agentMessage", phase: null } })
    await delay(10)
    notify(threadId, "item/completed", { turnId, item: { id: "m-latecomm", type: "agentMessage", phase: "commentary", text: "Late-tagged progress note." } })
    notify(threadId, "item/started", { turnId, item: { id: "m-ans2", type: "agentMessage", phase: null } })
    notify(threadId, "item/agentMessage/delta", { turnId, itemId: "m-ans2", delta: "Clean answer." })
    notify(threadId, "item/completed", { turnId, item: { id: "m-ans2", type: "agentMessage", phase: "final_answer", text: "Clean answer." } })
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "promptcheck") {
    const t = textOfInput(th.input).replace(/\s+/g, " ").slice(0, 600)
    emitDeltas(threadId, turnId, [t || "EMPTY"], "i-pc")
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "configcheck") {
    const cfg = th.config || {}
    emitDeltas(threadId, turnId, [`CFG:summary=${cfg.model_reasoning_summary ?? "unset"}:verbosity=${cfg.model_verbosity ?? "unset"}`], "i-cfg")
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "images") {
    const paths = imagesOfInput(th.input)
    const bad = paths.filter((p) => !p.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(p))
    const text = paths.map((p) => "IMG:" + p.split(/[\\/]/).pop()).join(" ") + (bad.length ? ` ABS-FAIL:${bad.length}` : "")
    emitDeltas(threadId, turnId, [text || "IMG:none"], "i1")
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "tool") {
    emitDeltas(threadId, turnId, ["checking "], "i1")
    sendToolCall(threadId, turnId, "srv-1", "get_weather", "cc_relay1", { city: "Paris" })
    return
  }
  if (sc === "mcptool") {
    // Call the first registered (possibly aliased) tool; on answer, echo what was called.
    const target = th.dynamicTools?.[0]?.name || "missing"
    if (!th.mcpAnswered) {
      sendToolCall(threadId, turnId, "srv-mcp", target, "cc_mcp1", { title: "demo" })
      return
    }
    emitDeltas(threadId, turnId, ["MCPOK:" + target], "i-mcp")
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "parallel") {
    emitDeltas(threadId, turnId, ["two calls "], "i1")
    sendToolCall(threadId, turnId, "srv-1", "get_weather", "cc1", { city: "Paris" })
    sendToolCall(threadId, turnId, "srv-2", "lookup", "cc2", { q: "x" })
    return
  }
  if (sc === "chain") {
    // Multi-leg tool chain: park call A, on answer emit usage (model call) + park call B, on answer finish.
    th.chainStep = 0
    await emitUsage(threadId, turnId)
    emitDeltas(threadId, turnId, ["step1 "], "i1")
    sendToolCall(threadId, turnId, "srv-1", "get_weather", "cc_chain1", { city: "Paris" })
    return
  }
  if (sc === "reanchor") {
    // Two tool rounds (one model call each) then a final text that reports what was injected into
    // this thread (used to verify native replay after a maxRelayTurns re-anchor).
    await emitUsage(threadId, turnId)
    emitDeltas(threadId, turnId, ["one "], "i1")
    sendToolCall(threadId, turnId, "srv-ra1", "get_weather", "cc_ra1", { city: "Paris" })
    return
  }
  if (sc === "burstpark") {
    // Two model calls in ONE leg before a single parked call: modelCalls=2, fcCount=1 after leg 1.
    await emitUsage(threadId, turnId)
    await emitUsage(threadId, turnId)
    emitDeltas(threadId, turnId, ["burst "], "i1")
    sendToolCall(threadId, turnId, "srv-bp1", "get_weather", "cc_burst1", { city: "Paris" })
    return
  }
  if (sc === "counter") {
    // Multi-step chain whose position survives re-anchoring: count completed tool rounds in
    // folded summary text ("Tool result:" lines) PLUS native replayed function_call_output items
    // PLUS live turn input, deduplicated by native call_id set.
    const injMsgText = (th.injected || []).filter((i) => i.type === "message").map(itemText).join("\n")
    const foldedCount = ((textOfInput(th.input).match(/Tool result:/g) || []).length) + ((injMsgText.match(/Tool result:/g) || []).length)
    const nativeIds = new Set((th.injected || []).filter((i) => i.type === "function_call_output").map((i) => String(i.call_id)))
    th.counterBase = foldedCount + nativeIds.size
    th.counterAnswers = 0
    await emitUsage(threadId, turnId)
    if (th.counterBase >= 5) {
      emitDeltas(threadId, turnId, [`ALL5DONE:${th.counterBase}`], "i-c-final")
      complete(threadId, turnId)
      return
    }
    sendToolCall(threadId, turnId, "srv-c" + th.counterBase, "get_weather", "cc_counter_" + th.counterBase, { city: "Paris" })
    return
  }
  if (sc === "replayinfo") {
    const inj = th.injected || []
    const fcs = inj.filter((i) => i.type === "function_call")
    const fcos = inj.filter((i) => i.type === "function_call_output")
    const msgRoles = inj.filter((i) => i.type === "message").map((i) => i.role).join(",")
    const lastOut = fcos.length ? String(typeof fcos.at(-1).output === "string" ? fcos.at(-1).output : JSON.stringify(fcos.at(-1).output)) : ""
    const imgOuts = fcos.filter((i) => Array.isArray(i.output) && i.output.some((c) => c?.type === "input_image")).length
    emitDeltas(threadId, turnId, [`REPLAY:fc=${fcs.length},fco=${fcos.length},imgOuts=${imgOuts},roles=${msgRoles || "none"},lastout=${lastOut.slice(0, 60)},turnParts=${th.input.length}`], "i-replay")
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "burst") {
    // Two model calls inside ONE leg: `last` of the second is still 11/4/15, cumulative total is 22/8/30.
    await emitUsage(threadId, turnId)
    await emitUsage(threadId, turnId)
    emitDeltas(threadId, turnId, ["BURST-DONE"], "i1")
    complete(threadId, turnId)
    return
  }
  if (sc === "parkfail") {
    sendToolCall(threadId, turnId, "srv-1", "get_weather", "cc_pf1", { city: "Paris" })
    return
  }
  if (sc === "msguser") {
    // Built-in namespaced tool (message_user/request_user_input) — bridge must refuse locally.
    sendToolCall(threadId, turnId, "srv-mu", "request_user_input", "cc_mu1", { questions: [] }, "message_user")
    return
  }
  if (sc === "err401") {
    const error = { message: "unexpected status 401 Unauthorized: invalid api key", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }
    notify(threadId, "error", { turnId, error, willRetry: false })
    complete(threadId, turnId, "failed", error)
    return
  }
  if (sc === "err503") {
    // Measured codex 0.180.0 shape for a relay HTTP 503: httpConnectionFailed carries the status.
    const error = { message: "unexpected status 503 Service Unavailable: upstream boom 503, url: http://relay.test/v1/responses", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } }
    notify(threadId, "error", { turnId, error, willRetry: false })
    complete(threadId, turnId, "failed", error)
    return
  }
  if (sc === "err500") {
    // Measured codex 0.180.0 shape for a relay HTTP 500: rewritten to the string enum internalServerError.
    const error = { message: "We’re currently experiencing high demand, which may cause temporary errors.", codexErrorInfo: "internalServerError" }
    notify(threadId, "error", { turnId, error, willRetry: false })
    complete(threadId, turnId, "failed", error)
    return
  }
  if (sc === "errsoft") {
    notify(threadId, "error", { turnId, error: { message: "Reconnecting... waiting for network" }, willRetry: true })
    await delay(60)
    emitDeltas(threadId, turnId, ["RECOVERED"], "i1")
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "retrymid") {
    // codex 0.180.0 shape for a relay mid-stream interruption that codex retries
    // (EventMsg::StreamError -> error notification willRetry: true, with stream_max_retries = 4):
    // partial deltas of an unfinished item, then the retried attempt regenerates the answer as a
    // new item.
    notify(threadId, "item/agentMessage/delta", { turnId, itemId: "i1", delta: "PARTIAL " })
    notify(threadId, "error", {
      turnId, willRetry: true,
      error: { message: "Reconnecting... 1/4", codexErrorInfo: "other", additionalDetails: "stream disconnected before completion: Upstream response stream was interrupted" },
    })
    await delay(30)
    emitDeltas(threadId, turnId, ["FULL ANSWER"], "i2")
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "slow") {
    await delay(1200)
    emitDeltas(threadId, turnId, ["SLOW-DELTA"], "i1")
    await delay(1000)
    await emitUsage(threadId, turnId)
    complete(threadId, turnId)
    return
  }
  if (sc === "exitmid") {
    emitDeltas(threadId, turnId, ["before crash "], "i1")
    sendToolCall(threadId, turnId, "srv-1", "get_weather", "cc_relay1", { city: "Paris" })
    await delay(600) // after the client parked + responded tool_calls
    process.exit(1)
  }
  if (sc === "nocontent") {
    // terminal failure WITHOUT any prior content, but not a relay error (crash-styled mapping test)
    complete(threadId, turnId, "failed", { message: "stream disconnected before completion" })
    return
  }
  if (sc === "partfail") {
    // emits partial text and THEN fails (429 in-band): bridge must surface the 429, not finish_reason:"stop"
    emitDeltas(threadId, turnId, ["PARTIAL-ANSWER "], "i1")
    await delay(120)
    const error = { message: "exceeded retry limit, last status: 429 Too Many Requests", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }
    notify(threadId, "error", { turnId, error, willRetry: false })
    complete(threadId, turnId, "failed", error)
    return
  }
  // default: deltas
  await emitDeltasSpaced(threadId, turnId, ["HELLO ", "FROM ", "FAKE"], "i1")
  await emitUsage(threadId, turnId)
  complete(threadId, turnId)
}

function onLine(line) {
  let m
  try { m = JSON.parse(line) } catch { return }
  const { id, method, params } = m
  if (method === "initialize") {
    // badinit trigger: the harness signs in with key "sk-badinit"; childEnv forwards it as
    // XINGCHI_RELAY_KEY (a distinct key = distinct acct = distinct proc, tests stay isolated).
    if (process.env.XINGCHI_RELAY_KEY === "sk-badinit") {
      out({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } })
      logEvent("init-fail")
      return
    }
    // slowinit trigger: handshake takes longer than a tiny idle window (pool sweeper test).
    if (process.env.XINGCHI_RELAY_KEY === "sk-slowinit") {
      setTimeout(() => { out({ jsonrpc: "2.0", id, result: { userAgent: "fake/0.180.0" } }); logEvent("init-ok") }, 450)
      return
    }
    if (params?.capabilities?.experimentalApi !== true) {
      out({ jsonrpc: "2.0", id, error: { code: -3600, message: "thread/start.dynamicTools requires experimentalApi capability" } })
      logEvent("init-fail")
      return
    }
    out({ jsonrpc: "2.0", id, result: { userAgent: "fake/0.180.0" } })
    logEvent("init-ok")
    return
  }
  if (method === "initialized") return
  if (method === "thread/start") {
    // Mirror real codex 0.180.0 local dynamicTool name validation (measured via loopback).
    const dyn = Array.isArray(params?.dynamicTools) ? params.dynamicTools : []
    const seen = new Set()
    for (const t of dyn) {
      const n = String(t?.name ?? "")
      let msg = null
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(n)) msg = "dynamic tool name must match ^[a-zA-Z0-9_-]+$ to match Responses API: " + n
      else if (n.length > 128) msg = "dynamic tool name must be at most 128 characters to match Responses API: " + n
      else if (n === "mcp" || n.startsWith("mcp__")) msg = "dynamic tool name is reserved: " + n
      else if (seen.has(n)) msg = "duplicate dynamic tool name: " + n
      else if (t?.description === "REJECT_SCHEMA") msg = "dynamic tool input schema is not supported: " + n
      if (msg) {
        out({ jsonrpc: "2.0", id, error: { code: -32600, message: msg } })
        logEvent("thread-reject:" + msg)
        return
      }
      seen.add(n)
    }
    const threadId = "th-" + (++turnN)
    logEvent("thread:" + threadId)
    threads.set(threadId, {
      threadId,
      model: params?.model ?? null,
      baseInstructions: params?.baseInstructions ?? null,
      developerInstructions: params?.developerInstructions ?? null,
      dynamicTools: params?.dynamicTools ?? [],
      ephemeral: params?.ephemeral === true,
      isolatedDynamicTools: params?.isolatedDynamicTools === true,
      environments: params?.environments,
      injected: [],
      config: params?.config ?? {},
      steered: [],
      scenario: null, turnId: null, input: [],
    })
    out({ jsonrpc: "2.0", id, result: { thread: { id: threadId } } })
    return
  }
  if (method === "thread/inject_items") {
    const th = threads.get(params?.threadId)
    if (!th) { out({ jsonrpc: "2.0", id, error: { code: -32602, message: "no such thread" } }); return }
    if (!Array.isArray(params?.items)) { out({ jsonrpc: "2.0", id, error: { code: -32600, message: "items must be array" } }); return }
    th.injected.push(...params.items)
    logEvent(`inject:${th.threadId}:${params.items.length}`)
    out({ jsonrpc: "2.0", id, result: {} })
    return
  }
  if (method === "turn/steer") {
    const th = threads.get(params?.threadId)
    if (!th) { out({ jsonrpc: "2.0", id, error: { code: -32602, message: "no such thread" } }); return }
    if (params?.expectedTurnId !== th.turnId || !th.turnId) {
      out({ jsonrpc: "2.0", id, error: { code: -32600, message: "expectedTurnId does not match active turn" } })
      return
    }
    th.steered ??= []
    th.steered.push(...(Array.isArray(params.input) ? params.input : []))
    logEvent(`steer:${th.threadId}`)
    out({ jsonrpc: "2.0", id, result: { turnId: th.turnId } })
    return
  }
  if (method === "thread/unsubscribe") {
    const th = threads.get(params?.threadId)
    if (th) th.unsubscribed = true
    process.stderr.write("UNSUB:" + String(params?.threadId || "") + "\n")
    logEvent("unsub:" + String(params?.threadId || ""))
    out({ jsonrpc: "2.0", id, result: { status: "unsubscribed" } })
    return
  }
  if (method === "turn/start") {
    const th = threads.get(params?.threadId)
    if (!th) { out({ jsonrpc: "2.0", id, error: { code: -32602, message: "no such thread" } }); return }
    th.turnId = "turn-" + (++turnN)
    th.input = params?.input ?? []
    th.turnEffort = params?.effort ?? null
    th.turnServiceTier = params?.serviceTier ?? null
    th.outputSchema = params?.outputSchema ?? null
    th.scenario = scenarioOf(th.input) || th.scenario || scenarioFromItems(th.injected) || "ok"
    logEvent(`turn:${th.threadId}:${th.turnId}:${th.scenario}`)
    out({ jsonrpc: "2.0", id, result: { turn: { id: th.turnId, status: "inProgress" } } })
    runScenario(th, th.scenario, th.turnId).catch(() => {})
    return
  }
  if (method === "turn/interrupt") {
    const th = threads.get(params?.threadId)
    logEvent("interrupt:" + String(params?.threadId || ""))
    out({ jsonrpc: "2.0", id, result: {} })
    if (th?.turnId) complete(th.threadId, th.turnId, "interrupted")
    return
  }
  if (method === "thread/delete") {
    out({ jsonrpc: "2.0", id, error: { code: -32600, message: "thread is not persisted" } })
    return
  }
  // client answer to a held item/tool/call: a JSON-RPC RESPONSE carries `result` (not `params`)
  if (id !== undefined && pendingCalls.has(String(id))) {
    const pc = pendingCalls.get(String(id))
    pendingCalls.delete(String(id))
    onAnswer(pc, m.result ?? m.params ?? {}).catch(() => {})
    return
  }
  if (id !== undefined && !method) return // reply to our own request — handled above
  if (id !== undefined) out({ jsonrpc: "2.0", id, error: { code: -32601, message: `fake: unsupported method ${method}` } })
}

async function onAnswer(pc, res) {
  const th = threads.get(pc.threadId)
  const stillOpen = [...pendingCalls.values()].some((p) => p.threadId === pc.threadId)
  logEvent(`answer:${pc.callId}:${res.success === true ? "ok" : "fail"}`)
  if (res.success === true) {
    if (th) th.lastAnswerImgs = (res.contentItems || []).filter((c) => c?.type === "inputImage" && /^data:image\//.test(String(c.imageUrl || ""))).length
    if (th) th.lastAnswerAuds = (res.contentItems || []).filter((c) => c?.type === "inputAudio" && /^data:audio\//.test(String(c.audioUrl || ""))).length
    if (th && th.scenario === "imagecheck") {
      await runScenario(th, "imagecheck", pc.turnId).catch(() => {})
      return
    }
    if (th && th.scenario === "mcptool") {
      th.mcpAnswered = true
      await runScenario(th, "mcptool", pc.turnId).catch(() => {})
      return
    }
    if (th && th.scenario === "counter") {
      th.counterAnswers = (th.counterAnswers || 0) + 1
      const doneSteps = (th.counterBase || 0) + th.counterAnswers
      await emitUsage(pc.threadId, pc.turnId)
      if (doneSteps < 5) {
        sendToolCall(pc.threadId, pc.turnId, "srv-c" + doneSteps, "get_weather", "cc_counter_" + doneSteps, { city: "Paris" })
      } else {
        emitDeltas(pc.threadId, pc.turnId, [`ALL5DONE:${doneSteps}`], "i-c-final")
        complete(pc.threadId, pc.turnId)
      }
      return
    }
    if (th && th.scenario === "parkfail") {
      emitDeltas(pc.threadId, pc.turnId, ["PARTIAL2 "], "i2-" + pc.callId)
      const error = { message: "exceeded retry limit, last status: 429 Too Many Requests", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }
      notify(pc.threadId, "error", { turnId: pc.turnId, error, willRetry: false })
      complete(pc.threadId, pc.turnId, "failed", error)
      if (th) th.turnId = null
      return
    }
    if (th && th.scenario === "reanchor" && !stillOpen && (pc.tool === "get_weather" || pc.tool === "lookup")) {
      await emitUsage(pc.threadId, pc.turnId)
      if (pc.tool === "get_weather") {
        emitDeltas(pc.threadId, pc.turnId, [" step2 "], "i3")
        sendToolCall(pc.threadId, pc.turnId, "srv-ra2", "lookup", "cc_ra2", { q: "Paris" })
      } else {
        const inj = th.injected || []
        const fcs = inj.filter((i) => i.type === "function_call")
        const fcos = inj.filter((i) => i.type === "function_call_output")
        const fcIds = new Set(fcs.map((i) => String(i.call_id)))
        const paired = fcos.length > 0 && fcos.every((i) => fcIds.has(String(i.call_id)))
        const roles = inj.filter((i) => i.type === "message").map((i) => i.role).join(",") || "none"
        const tools = (th.dynamicTools || []).map((t) => t.name).join(",") || "none"
        const lastOut = fcos.length ? String(typeof fcos.at(-1).output === "string" ? fcos.at(-1).output : JSON.stringify(fcos.at(-1).output)) : ""
        emitDeltas(pc.threadId, pc.turnId, [`RA:th=${th.threadId}|fc=${fcs.length}|fco=${fcos.length}|pair=${paired}|roles=${roles}|tools=${tools}|lastout=${lastOut.slice(0, 40)}|turnParts=${th.input.length}`], "i4")
        complete(pc.threadId, pc.turnId)
      }
      return
    }
    const text = res.contentItems?.map?.((c) => c?.text ?? "").join("") ?? ""
    emitDeltas(pc.threadId, pc.turnId, [`TOOLRESULT<${text.slice(0, 120)}>`], "i2-" + pc.callId)
    // the model resumes only after EVERY parked call of the leg is answered (real codex blocks)
    if (th && th.scenario === "chain" && !stillOpen && pc.tool === "get_weather") {
      // next model step of the SAME turn: model call -> usage + a NEW tool call to park
      await emitUsage(pc.threadId, pc.turnId)
      emitDeltas(pc.threadId, pc.turnId, [" step2 "], "i3")
      sendToolCall(pc.threadId, pc.turnId, "srv-2", "lookup", "cc_chain2", { q: "Paris" })
    } else if (!stillOpen) { await emitUsage(pc.threadId, pc.turnId); complete(pc.threadId, pc.turnId) }
  } else if (th && th.scenario === "msguser") {
    emitDeltas(pc.threadId, pc.turnId, ["MSGUSER_REFUSED:" + String(res.errorMessage || "").slice(0, 60)], "i2-mu")
    complete(pc.threadId, pc.turnId)
    return
  } else {
    const reason = String(res.errorMessage ?? "failed")
    process.stderr.write(`TOOLCALL_FAIL:${reason}\n`)
    logEvent(`toolcall-fail:${reason}`)
    emitDeltas(pc.threadId, pc.turnId, [`EXPIRED:${reason}`], "i2-" + pc.callId)
    notify(pc.threadId, "turn/completed", { turn: { id: pc.turnId, status: "interrupted" } })
    logEvent(`complete:${pc.threadId}:interrupted`)
  }
  if (th) th.turnId = null
}

process.stdin.setEncoding("utf8")
process.stdin.on("data", (c) => {
  carry += c
  let nl
  while ((nl = carry.indexOf("\n")) >= 0) {
    const line = carry.slice(0, nl).trim()
    carry = carry.slice(nl + 1)
    if (line) onLine(line)
  }
})
process.stdin.on("end", () => process.exit(0))
process.on("SIGTERM", () => process.exit(0))
process.on("SIGINT", () => process.exit(0))
