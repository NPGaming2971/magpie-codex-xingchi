// codex app-server transport (T3): one long-lived `codex app-server --stdio` per relay key,
// ephemeral thread per Magpie request, relay-side tools via dynamicTools + item/tool/call,
// live token deltas, and tool-call continuation parked ACROSS the two Magpie HTTP requests.
// This module never touches HTTP/SSE — the T3 transport owns response synthesis.
// A turn is handed out as an opaque handle of operations and views; callers never see the
// internal turn record.
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { rmSync } from "node:fs"
import { killTree, toSpawnInvocation, trackChild, reapOnExit } from "./runner.mjs"
import { startLoopProxy } from "./loopproxy.mjs"
import { catalogForBinary } from "./catalog.mjs"
import { appServerRootConfigExtra, appServerThreadConfig, BRIDGE_BASE_INSTRUCTIONS, nativeBaseInstructionsFromCatalog } from "./codex-home.mjs"
import { codexInput, steerInput, toolResultContent } from "./input-parts.mjs"

export const T3_MIN = [0, 180, 0]        // measured floor (0.180.0; dynamicTools needs experimentalApi gate)
export const LEG_SETTLE_MS = 250         // leg-boundary debounce: park signal after this much turn silence
const OPT_OUT_NOTIFICATIONS = [          // all names verified against the app-server schema's ServerNotification
  "remoteControl/status/changed", "thread/started", "thread/status/changed", "thread/readState/changed",
  "thread/archived", "thread/unarchived", "thread/closed", "thread/reverted", "thread/name/updated",
  "thread/section/changed", "thread/attachment/updated", "thread/goal/updated", "thread/goal/cleared",
  "thread/queue/changed", "thread/project/updated", "thread/prediction/updated", "turn/started",
  "turn/diff/updated", "turn/plan/updated", "hook/started", "hook/completed", "process/outputDelta",
  "command/exec/outputDelta", "thread/sample/textDelta", "item/plan/delta", "item/reasoning/textDelta",
  "account/updated",
  "account/rateLimits/updated", "account/login/completed",
]
const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval", "item/fileChange/requestApproval",
  "item/permissions/requestApproval", "applyPatchApproval", "execCommandApproval",
])
const REJECT_METHODS = new Set([
  "item/tool/requestUserInput", "mcpServer/elicitation/request",
  "account/chatgptAuthTokens/refresh", "attestation/generate",
])

// ---------- pure helpers ----------

export function semverAtLeast(version, min) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ""))
  if (!m) return false
  const v = [+m[1], +m[2], +m[3]]
  for (let i = 0; i < 3; i++) {
    if (v[i] > min[i]) return true
    if (v[i] < min[i]) return false
  }
  return true
}

// ThreadTokenUsage.last (camelCase) -> Responses-shape snake object for the responder's mapUsage.
export function snakeUsage(last) {
  if (!last || typeof last !== "object") return null
  return {
    input_tokens: last.inputTokens | 0,
    cached_input_tokens: last.cachedInputTokens | 0,
    cache_write_input_tokens: last.cacheWriteInputTokens | 0,
    output_tokens: last.outputTokens | 0,
    reasoning_output_tokens: last.reasoningOutputTokens | 0,
  }
}

// Measured on codex 0.180.0 (thread/start local validation, before any HTTP request):
//   - reserved iff name === "mcp" or name.startsWith("mcp__") (case-sensitive)
//   - must match ^[a-zA-Z0-9_-]+$ and be at most 128 characters
// Callers like Claude Code name MCP tools `mcp__<server>__<tool>`. Passing those verbatim makes
// codex reject `thread/start` locally, so rewrite ONLY non-conforming names to deterministic flat
// aliases and map the model's `item/tool/call` back to the caller's exact original name.
const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,128}$/
function isCodexToolNameOk(name) {
  return TOOL_NAME_RE.test(name) && name !== "mcp" && !name.startsWith("mcp__")
}
export function wireToolNameFor(origName) {
  const name = String(origName ?? "")
  if (isCodexToolNameOk(name)) return name
  const h = createHash("sha256").update(name).digest("hex").slice(0, 8)
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "")
  let stem = "cx_" + cleaned
  while (stem === "cx_mcp" || stem.startsWith("cx_mcp__")) stem = "cx_tool_" + stem.slice(3)
  if (stem.length < 3 || !isCodexToolNameOk(stem)) stem = "cx_tool"
  stem = stem.slice(0, 119).replace(/_+$/, "") || "cx_tool"
  const out = `${stem}_${h}`.slice(0, 128)
  return isCodexToolNameOk(out) ? out : `cx_tool_${h}`
}

// Chat body.tools -> dynamicTools [{name,description,inputSchema,type:"function"}] (+ dropped count
// and wire<->original name maps). `wireToName` maps codex wire tool names back to caller names;
// `origToWire` maps caller names to wire names (for tool_choice overrides).
export function normalizeTools(tools) {
  const out = []
  const wireToName = {}
  const origToWire = {}
  const usedWire = new Set()
  let dropped = 0
  for (const t of Array.isArray(tools) ? tools : []) {
    const f = t && typeof t === "object" ? t.function ?? t : null
    const origName = f && typeof f.name === "string" ? f.name.trim() : ""
    if (!origName) { dropped++; continue }
    let wireName = isCodexToolNameOk(origName) ? origName : wireToolNameFor(origName)
    if (usedWire.has(wireName) && origToWire[origName] !== wireName) {
      // Collision with a different original name that already claimed this wire name.
      const h = createHash("sha256").update(origName).digest("hex").slice(0, 16)
      wireName = `${wireName.slice(0, 111).replace(/_+$/, "")}_${h}`.slice(0, 128)
    }
    usedWire.add(wireName)
    wireToName[wireName] = origName
    origToWire[origName] = wireName
    out.push({
      name: wireName,
      description: String(f.description ?? ""),
      inputSchema: f.parameters ?? f.inputSchema ?? { type: "object", properties: {} },
      type: "function",
    })
  }
  return { tools: out, dropped, wireToName, origToWire }
}

function sha16(s) { return createHash("sha256").update(String(s)).digest("hex").slice(0, 16) }
function mintTcId() {
  const b = randomBytes(14)
  let s = ""
  for (const x of b) s += (x % 36).toString(36)
  return "call_" + s.slice(0, 20)
}

export class T3Error extends Error {
  constructor(phase, message, raw) { super(message); this.name = "T3Error"; this.phase = phase; this.raw = raw ?? null }
}

// ---------- bridge ----------

// deps: { baseDir (catalog dir), homeFor, writeHome, envFor, binary, timeoutMs, contTtlMs,
//         processIdleMs, lanes, fetchImpl, log }
export function createBridge(deps) {
  const log = typeof deps.log === "function" ? deps.log : () => {}
  const pool = new Map()           // acct -> Proc
  const pendingByToolCallId = new Map() // tcId -> PendingCall
  const t3Bad = new Map()          // binaryPath + "|" + acct -> {at, why, ttlMs}
  const crashTimes = new Map()     // acct -> timestamps of unexpected app-server exits
  const HANDSHAKE_BAD_TTL_MS = 60000 // transient initialize failure: retry T3 after 1 min, not 1 h
  const CRASH_LOOP_MS = 60000
  const maxCarryBytes = Number(deps.maxCarryBytes) > 0 ? Math.floor(Number(deps.maxCarryBytes)) : 32 * 1024 * 1024
  let badTtlMs = 3600000

  const curBin = () => { try { return deps.binary() } catch { return { binary: null, version: null } } }
  const badKey = (acct) => (curBin().binary || "?") + "|" + acct

  function isUnviable(acct) {
    const k = badKey(acct)
    const hit = t3Bad.get(k)
    if (!hit) return false
    if (Date.now() - hit.at > (hit.ttlMs || badTtlMs)) { t3Bad.delete(k); return false }
    return true
  }
  function markUnviable(acct, why, ttlMs = null) {
    t3Bad.set(badKey(acct), { at: Date.now(), why, ttlMs })
    log(`t3 marked unviable for acct: ${why}`)
  }
  function clearUnviable(acct) { t3Bad.delete(badKey(acct)) }

  // ---- lane lease ----
  // A lane is the right to run one model leg on a relay key. The transport asks for a lease
  // before request prep (fail-fast 429) and hands it to beginTurn; from then on the bridge owns
  // it: released on park and settle, re-acquired (abort-aware) inside the handle's answer.
  async function acquireLane(acct, { signal } = {}) {
    if (!deps.lanes) return { acct, owner: null, release() {} }
    const owner = {}
    const got = await deps.lanes.acquire(acct, owner, { signal })
    if (!got) return null
    return { acct, owner, release() { try { deps.lanes.release(owner) } catch {} } }
  }

  // ---- Proc ----
  async function newProc(acct, cfg) {
    const home = deps.homeFor(acct)
    const catalogFile = catalogForBinary({ binary: curBin().binary, version: curBin().version, baseDir: deps.baseDir })
    // Loopback proxy per process (only active when overrides exist; identity headers pass untouched).
    let proxy = null
    if (cfg.relay) {
      try { proxy = await startLoopProxy({ relayUrl: cfg.relay, fetchImpl: deps.fetchImpl }) } catch (e) { log("loop proxy disabled: " + briefErr(e)); proxy = null }
    }
    const baseUrlForCodex = proxy ? proxy.url : cfg.relay
    const rootExtra = appServerRootConfigExtra({ catalogFile })
    deps.writeHome(home, { ...cfg, relay: baseUrlForCodex, rootExtra })
    const inv = toSpawnInvocation(curBin().binary, ["app-server", "--stdio"])
    reapOnExit()
    const child = spawn(inv.cmd, inv.argv, {
      cwd: home, env: deps.envFor(home, { ...cfg, relay: baseUrlForCodex }), stdio: ["pipe", "pipe", "pipe"],
      detached: false, windowsHide: true, shell: false,
      ...(inv.verbatim ? { windowsVerbatimArguments: true } : {}),
    })
    trackChild(child)
    const proc = {
      acct, cfgHash: sha16([curBin().binary, curBin().version, cfg.relay, cfg.ua, catalogFile || "", rootExtra].join("\n")),
      catalogFileUsed: catalogFile,
      child, home, rpcSerial: 1, pending: new Map(), threads: new Map(),
      lastActivity: Date.now(), stderrTail: "", carry: "", killedByUs: false, ready: false,
      dead: false, initDone: null, loopProxy: proxy,
    }
    wireProc(proc)
    return proc
  }
  function briefErr(e) { return String(e?.message || e).slice(0, 160) }
  function destroyProcResources(proc) {
    try { proc?.loopProxy?.close() } catch {}
    if (proc) proc.loopProxy = null
  }

  function writeRpc(proc, obj) {
    if (proc.dead) return false
    try { proc.child.stdin.write(JSON.stringify(obj) + "\n"); proc.lastActivity = Date.now(); return true } catch { return false }
  }
  function rejectPending(proc, why) {
    for (const [, res] of proc.pending) res({ __error: { code: -32000, message: why } })
    proc.pending.clear()
  }

  function request(proc, method, params, timeoutMs) {
    const id = ++proc.rpcSerial
    return new Promise((resolve) => {
      let done = false
      const wrap = (v) => { if (!done) { done = true; clearTimeout(t); proc.pending.delete(String(id)); resolve(v) } }
      const t = setTimeout(() => wrap({ __error: { code: -32001, message: `${method} timed out after ${timeoutMs}ms` } }), timeoutMs)
      t.unref?.()
      proc.pending.set(String(id), wrap)
      if (!writeRpc(proc, { jsonrpc: "2.0", id, method, params })) wrap({ __error: { code: -32002, message: "app-server stdin closed" } })
    })
  }

  function wireProc(proc) {
    const child = proc.child
    const onData = (chunk) => {
      proc.lastActivity = Date.now()
      proc.carry += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)
      let nl
      while ((nl = proc.carry.indexOf("\n")) >= 0) {
        const line = proc.carry.slice(0, nl).trim()
        proc.carry = proc.carry.slice(nl + 1)
        if (line) { try { dispatch(proc, JSON.parse(line)) } catch { /* tolerate non-JSON noise */ } }
      }
      // Bound the UNTERMINATED line buffer (a runaway single message), never cumulative stdout:
      // a pooled app-server serves many turns for hours, so a lifetime byte counter would kill
      // it mid-conversation once the process had emitted 32 MB in total.
      if (proc.carry.length > maxCarryBytes) { log("app-server output overflow"); onProcDeath(proc, "overflow"); killTree(child); return }
    }
    child.stdout.on("data", onData)
    child.stderr.on("data", (c) => { proc.stderrTail = (proc.stderrTail + (Buffer.isBuffer(c) ? c.toString("utf8") : String(c))).slice(-8000) })
    child.stdin.on("error", () => {})
    child.once("error", () => onProcDeath(proc, "spawn-error"))
    child.once("exit", () => onProcDeath(proc, `exit ${child.exitCode}`))
  }

  function dispatch(proc, m) {
    // reply to one of our requests
    if (m.id !== undefined && (m.result !== undefined || m.error) && proc.pending.has(String(m.id))) {
      proc.pending.get(String(m.id))(m.error ? { __error: m.error } : m.result)
      return
    }
    if (!m.method) return
    // server -> client REQUESTS (have an id we must answer)
    if (m.id !== undefined && m.id !== null) {
      if (m.method === "item/tool/call") { parkCall(proc, m); return }
      if (APPROVAL_METHODS.has(m.method)) { writeRpc(proc, { jsonrpc: "2.0", id: m.id, result: { decision: "deny" } }); return }
      if (REJECT_METHODS.has(m.method)) { writeRpc(proc, { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unsupported" } }); return }
      writeRpc(proc, { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unsupported" } })
      return
    }
    // notifications: route by threadId AND (when present) turnId.
    const turn = m.params?.threadId ? proc.threads.get(m.params.threadId) : null
    if (!turn) return
    const nt = m.params?.turnId ?? m.params?.turn?.id ?? null
    if (nt && turn.turnId && nt !== turn.turnId) return
    switch (m.method) {
      case "item/started": {
        const it = m.params?.item ?? {}
        if (it && (it.type === "agentMessage" || it.itemType === "agentMessage") && it.id) {
          turn.itemPhases.set(it.id, it.phase ?? null)
        }
        break
      }
      case "item/agentMessage/delta": {
        const p = m.params ?? {}
        const d = String(p.delta ?? "")
        const phase = p.itemId ? (turn.itemPhases.get(p.itemId) ?? null) : null
        if (phase === "commentary") {
          // Interim progress lines ("Let me check…") belong with the model's running thought,
          // never interleaved into assistant answer text (which would split blocks and pollute
          // outcome.text). Track per-item accumulated text for exact suffix dedupe on completion.
          const prev = turn.commentaryByItem.get(p.itemId) || ""
          turn.commentaryByItem.set(p.itemId, prev + d)
          pushReasoningText(turn, p.itemId, d, true)
        } else {
          if (turn.curItemId && p.itemId && p.itemId !== turn.curItemId && !turn.textSoFar.endsWith("\n")) {
            turn.textSoFar += "\n"
            emit(turn, { t: "delta", itemId: turn.curItemId, text: "\n" })
          }
          turn.curItemId = p.itemId ?? turn.curItemId
          turn.textSoFar += d
          if (p.itemId) turn.textByItem.set(p.itemId, (turn.textByItem.get(p.itemId) || "") + d)
          emit(turn, { t: "delta", itemId: p.itemId, text: d })
        }
        if (turn.state === "parked") armLeg(turn)
        break
      }
      case "item/reasoning/summaryTextDelta": {
        const p = m.params ?? {}
        const d = String(p.delta ?? "")
        if (!d) break
        const key = `${p.itemId ?? "*"}#${p.summaryIndex ?? 0}`
        // Within one reasoning item, separate summary sections (summaryIndex) join with a newline.
        const secPrev = turn.rsSectionByItem.get(key) || ""
        turn.rsSectionByItem.set(key, secPrev + d)
        const itemTextSoFar = turn.rsByItem.get(p.itemId ?? "*") || ""
        const glue = (!itemTextSoFar ? "" : (!secPrev && !itemTextSoFar.endsWith("\n") ? (turn.rsSummaryPartBreak ? "\n" : "") : ""))
        turn.rsSummaryPartBreak = false
        pushReasoningText(turn, p.itemId ?? "*", glue + d)
        break
      }
      case "item/reasoning/summaryPartAdded": {
        // Separator between summary parts of one reasoning item: mark pending break; only applied
        // if a subsequent delta actually arrives in the same burst.
        turn.rsSummaryPartBreak = true
        break
      }
      case "item/completed": {
        const it = m.params?.item ?? {}
        turn.items.push({ type: it.type ?? it.itemType ?? "?", id: it.id ?? null, phase: it.phase ?? turn.itemPhases.get(it.id) ?? null })
        if (it.id && (it.type === "agentMessage" || it.itemType === "agentMessage")) {
          if (it.phase != null) turn.itemPhases.set(it.id, it.phase)
          else if (!turn.itemPhases.has(it.id)) turn.itemPhases.set(it.id, null)
        }
        // Whole-item text completion: emit only the suffix not already delivered via deltas,
        // so burst-only and partial-delta items both arrive complete and exactly once.
        if ((it.type === "agentMessage" || it.itemType === "agentMessage") && typeof it.text === "string" && it.text) {
          const phase = turn.itemPhases.get(it.id) ?? null
          if (phase === "commentary") {
            const already = turn.commentaryByItem.get(it.id) || ""
            const suffix = it.text.startsWith(already) ? it.text.slice(already.length) : (already ? "" : it.text)
            if (suffix) {
              turn.commentaryByItem.set(it.id, already + suffix)
              pushReasoningText(turn, it.id, suffix, true)
            }
          } else {
            const already = turn.textByItem.get(it.id) || ""
            const suffix = it.text.startsWith(already) ? it.text.slice(already.length) : (already ? "" : it.text)
            if (suffix) {
              if (turn.curItemId && it.id && it.id !== turn.curItemId && !turn.textSoFar.endsWith("\n")) {
                turn.textSoFar += "\n"
                emit(turn, { t: "delta", itemId: turn.curItemId, text: "\n" })
              }
              turn.curItemId = it.id ?? turn.curItemId
              turn.textSoFar += suffix
              turn.textByItem.set(it.id, already + suffix)
              emit(turn, { t: "delta", itemId: it.id, text: suffix, burst: already === "" })
            }
          }
        }
        if ((it.type === "reasoning" || it.itemType === "reasoning") && Array.isArray(it.summary) && it.summary.length) {
          const fullTxt = it.summary.map((s) => typeof s === "string" ? s : String(s?.text ?? "")).filter(Boolean).join("\n\n")
          const already = turn.rsByItem.get(it.id ?? "*") || ""
          const suffix = fullTxt.startsWith(already) ? fullTxt.slice(already.length) : (already ? "" : fullTxt)
          if (suffix) {
            turn.rsByItem.set(it.id ?? "*", fullTxt.startsWith(already) ? fullTxt : already + suffix)
            if (already && !already.endsWith("\n") && suffix !== fullTxt.slice(already.length)) pushReasoningText(turn, it.id ?? "*", "\n")
            pushReasoningText(turn, it.id ?? "*", suffix)
          }
        }
        emit(turn, { t: "itemCompleted", item: it })
        break
      }
      case "thread/tokenUsage/updated": {
        const total = m.params?.tokenUsage?.total
        if (total) {
          // Accumulate positive deltas of cumulative thread `total` into this leg's usage sum so
          // every model call inside the leg counts, even if a notification is batched before our
          // leg-start marker.
          if (!turn.legUsageAcc) turn.legUsageAcc = { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 }
          const prev = turn.lastTotalRaw || {}
          for (const k of USAGE_FIELDS) {
            const d = (Number(total[k]) || 0) - (Number(prev[k]) || 0)
            turn.legUsageAcc[k] += d > 0 ? d : 0
          }
          turn.lastTotalRaw = total
        }
        turn.usage = legUsage(turn) || snakeUsage(turn.legUsageAcc) || turn.usage
        turn.modelCalls = (turn.modelCalls || 0) + 1
        break
      }
      case "error": {
        const p = m.params ?? {}
        const terminal = p.willRetry === false
        emit(turn, { t: "errorNotif", willRetry: p.willRetry !== false, error: p.error ?? { message: String(p.message ?? "stream error") } })
        if (terminal) settle(turn, { kind: "failed", error: p.error ?? { message: String(p.message ?? "stream error") } })
        break
      }
      case "turn/completed": {
        const t = m.params?.turn ?? {}
        if (t.status === "failed") settle(turn, { kind: "failed", error: t.error ?? null })
        else if (t.status === "interrupted") settle(turn, { kind: turn.reasonTag ?? "interrupted", error: turn.reasonTag === "interrupted" ? t.error : null })
        else settle(turn, { kind: "completed" })
        break
      }
      default: break
    }
  }

  const USAGE_FIELDS = ["inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"]
  function markLegUsageStart(turn) {
    turn.legUsageAcc = { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 }
    // Baseline = number of model calls already completed (and usage-reported in HTTP) for this thread.
    // Codex emits thread/tokenUsage/updated for a tool-calling model call only when its tool is
    // answered — i.e. inside the NEXT HTTP leg — so event-time attribution mis-buckets usage.
    // Loopproxy sees each /responses response.completed usage when that model call actually finishes.
    const lp = turn.proc?.loopProxy
    turn.legUsageBase = lp ? lp.callUsagesFor(turn.threadId).length : null
  }
  function legUsage(turn) {
    const lp = turn.proc?.loopProxy
    if (lp && turn.legUsageBase != null) {
      const slice = lp.callUsagesFor(turn.threadId).slice(turn.legUsageBase)
      if (slice.length) {
        const sum = { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 }
        for (const u of slice) for (const k of USAGE_FIELDS) sum[k] += Number(u[k]) || 0
        return snakeUsage(sum)
      }
      if (turn.legUsageAcc && turn.legUsageAcc.totalTokens > 0) return snakeUsage(turn.legUsageAcc)
      return null
    }
    if (turn.legUsageAcc && turn.legUsageAcc.totalTokens > 0) return snakeUsage(turn.legUsageAcc)
    return null
  }

  function releaseLane(turn) {
    if (!turn.laneOwner) return
    try { deps.lanes?.release(turn.laneOwner) } catch {}
  }

  function onProcDeath(proc, why) {
    if (proc.dead) return
    proc.dead = true
    if (pool.get(proc.acct) === proc) pool.delete(proc.acct)
    rejectPending(proc, `app-server exited (${why})`)
    if (!proc.killedByUs) {
      // Crash-loop detection spans processes on the ACCOUNT (a dead proc never dies twice):
      // 2 unexpected exits within 60 s rest the account on the exec transport for 2 min.
      // Intentional kills (idle eviction, cfg-drift recycle, host shutdown) never count as crashes.
      const now = Date.now()
      const recent = (crashTimes.get(proc.acct) || []).filter((t) => now - t < CRASH_LOOP_MS)
      recent.push(now)
      crashTimes.set(proc.acct, recent)
      if (recent.length >= 2) markUnviable(proc.acct, "crash-loop", 120000)
    }
    for (const [, turn] of proc.threads) {
      for (const pc of [...turn.parkedIds]) {
        const p = pendingByToolCallId.get(pc)
        if (p && p.state === "parked") { p.state = "expired"; clearTimeout(p.legTimer) }
        pendingByToolCallId.delete(pc)
      }
      settle(turn, { kind: "crashed" })
    }
    proc.threads.clear()
    destroyProcResources(proc)
    if (proc.initReject) { proc.initReject(new T3Error("initialize", `app-server exited during handshake (${why})`, null)); proc.initReject = null }
  }

  // ---- acquire (spawn/reuse) ----
  // Serialize per acct: newProc is async (loopback proxy listen). Two concurrent turns arriving on
  // a cold pool must share ONE spawned process, never spawn-and-orphan one.
  const acquireInflight = new Map() // acct -> Promise<proc>
  function acquire(acct, cfg) {
    const inflight = acquireInflight.get(acct)
    if (inflight) return inflight
    const p = acquireInner(acct, cfg).finally(() => {
      if (acquireInflight.get(acct) === p) acquireInflight.delete(acct)
    })
    acquireInflight.set(acct, p)
    return p
  }
  async function acquireInner(acct, cfg) {
    let proc = pool.get(acct)
    const hashNow = (p) => sha16([curBin().binary, curBin().version, cfg.relay, cfg.ua, p?.catalogFileUsed ?? "", appServerRootConfigExtra({ catalogFile: p?.catalogFileUsed ?? null })].join("\n"))
    if (proc && !proc.dead && hashNow(proc) !== proc.cfgHash) {
      if (proc.initDone) await proc.initDone.catch(() => {})
      for (const [, turn] of [...proc.threads]) interruptTurn(turn, "cfg-drift")
      proc.killedByUs = true
      killTree(proc.child)
      destroyProcResources(proc)
      pool.delete(acct)
      proc = null
    }
    if (!proc || proc.dead) {
      proc = await newProc(acct, cfg)
      pool.set(acct, proc)
      proc.initDone = (async () => {
        const r = await request(proc, "initialize", {
          // clientInfo MUST identify as codex_cli_rs (it also populates client_metadata.originator
          // and the native UA segment on the wire). Never put our plugin name here.
          clientInfo: { name: "codex_cli_rs", version: String(curBin().version || "0.180.0") },
          capabilities: { experimentalApi: true, optOutNotificationMethods: OPT_OUT_NOTIFICATIONS },
        }, 10000)
        if (r?.__error || !r) {
          const msg = r?.__error?.message ?? "no initialize reply"
          markUnviable(acct, `handshake: ${msg.slice(0, 120)}`, HANDSHAKE_BAD_TTL_MS)
          proc.killedByUs = true // already handled by the handshake mark; not a crash-loop strike
          killTree(proc.child)
          destroyProcResources(proc)
          pool.delete(acct)
          proc.dead = true
          throw new T3Error("initialize", msg, r?.__error ?? null)
        }
        writeRpc(proc, { jsonrpc: "2.0", method: "initialized", params: {} })
        return true
      })()
      proc.initReject = null
    }
    await proc.initDone
    clearUnviable(acct) // a successful handshake lifts any previous transient mark
    proc.ready = true // handshake done: the idle sweeper may evict this process again
    return proc
  }

  // ---- Turn ----
  function pushReasoningText(turn, itemId, text) {
    if (!text) return
    // Keep reasoning_content contiguous: once answer text has started in this leg, hold any
    // trailing commentary until settle so thinking/text blocks never alternate mid-answer.
    if (turn.textSoFar && itemId !== turn.rsCurItemId && turn.commentaryByItem.has(itemId)) {
      turn.lateReasoning = (turn.lateReasoning || "") + (turn.lateReasoning && !turn.lateReasoning.endsWith("\n") ? "\n" : "") + text
      return
    }
    const prev = turn.rsByItem.get(itemId) || ""
    // Join separate reasoning/summary items with a blank line when starting a new item.
    let prefix = ""
    if (!prev && turn.reasoningSoFar && !turn.reasoningSoFar.endsWith("\n\n")) {
      prefix = turn.reasoningSoFar.endsWith("\n") ? "\n" : "\n\n"
    }
    turn.rsByItem.set(itemId, prev + text)
    turn.rsCurItemId = itemId ?? turn.rsCurItemId
    turn.reasoningSoFar = (turn.reasoningSoFar || "") + prefix + text
    emit(turn, { t: "reasoning", itemId, text: prefix + text })
  }

  function emit(turn, ev) {
    if (turn.state === "terminal" && ev.t !== "terminal") return
    if (turn.sink) { try { turn.sink(ev) } catch {} return }
    // parked snapshots are point-in-time; on (re-)subscribe the CURRENT set is re-emitted from
    // turn.parkedIds instead (onEvent), so a stale buffered park event must not replay.
    if (ev.t === "parked") return
    if (turn.buffer.length < 4096) turn.buffer.push(ev)
    else if (ev.t === "delta") turn.buffer.shift() // drop oldest delta, never parked/terminal
    if (turn.buffer.length >= 4096 && ev.t !== "delta") turn.buffer.shift()
  }

  function armLeg(turn) {
    if (turn.legTimer) clearTimeout(turn.legTimer)
    const t = setTimeout(() => {
      turn.legTimer = null
      if (turn.parkedIds.size) emit(turn, { t: "parked", snapshot: parkedSnapshot(turn) })
    }, LEG_SETTLE_MS)
    t.unref?.()
    turn.legTimer = t
  }

  function parkedSnapshot(turn) {
    const out = []
    for (const tcId of turn.parkedIds) {
      const p = pendingByToolCallId.get(tcId)
      if (p && p.state === "parked") out.push({ tcId, name: p.name, argumentsJson: p.argumentsJson, seq: p.seq, callId: p.callId || null })
    }
    return out.sort((a, b) => a.seq - b.seq)
  }

  function parkCall(proc, m) {
    const p = m.params ?? {}
    const turn = proc.threads.get(p.threadId)
    if (!turn) { writeRpc(proc, { jsonrpc: "2.0", id: m.id, result: { success: false, errorMessage: "no such thread on this connection" } }); return }
    const tcId = mintTcId()
    let args = p.arguments
    if (args == null) args = {}
    const argumentsJson = typeof args === "string" ? args : JSON.stringify(args)
    const wireTool = String(p.tool ?? "")
    // Codex 0.180.0 always advertises its built-in namespace message_user (request_user_input)
    // alongside caller tools. If the model calls one of those built-ins, NEVER park it or emit it
    // to the caller as a tool_call — answer locally so codex continues immediately instead of
    // blocking for contTtlMs on an unknown tool.
    if (p.namespace && !(turn.wireToName && Object.prototype.hasOwnProperty.call(turn.wireToName, wireTool))) {
      writeRpc(proc, { jsonrpc: "2.0", id: m.id, result: { success: false, errorMessage: `Tool ${p.namespace}/${wireTool} is not available in this environment; continue with the provided tools or answer directly.` } })
      return
    }
    const origName = turn.wireToName && Object.prototype.hasOwnProperty.call(turn.wireToName, wireTool)
      ? turn.wireToName[wireTool] : wireTool
    const pc = {
      turn, rpcId: m.id, threadId: p.threadId, turnId: p.turnId, name: origName,
      callId: p.callId ? String(p.callId) : null,
      argumentsJson, tcId, state: "parked", seq: ++turn.parkSeq, legTimer: null,
    }
    pendingByToolCallId.set(tcId, pc)
    turn.fcCount = (turn.fcCount || 0) + 1
    turn.parkedIds.add(tcId)
    turn.state = "parked"
    armLegTtl(turn)
    armLeg(turn)
    // Parked turns hold no concurrency lane: other conversations on the same key can run.
    releaseLane(turn)
  }

  // Continuation TTL is PER PARK (fresh timer for every unanswered leg), NOT per thread:
  // a turn with 10 tool round-trips gets contTtlMs for each tool answer, not just the first.
  function armLegTtl(turn) {
    if (turn.legTtl) { clearTimeout(turn.legTtl); turn.legTtl = null }
    if (turn.parkedIds.size && deps.contTtlMs > 0) {
      const tt = setTimeout(() => {
        turn.legTtl = null
        if (turn.parkedIds.size && turn.state !== "terminal") expireLeg(turn, "continuation expired")
      }, deps.contTtlMs)
      tt.unref?.()
      turn.legTtl = tt
    }
  }

  function armHardTimer(turn) {
    if (turn.hardTimer) { clearTimeout(turn.hardTimer); turn.hardTimer = null }
    const ht = setTimeout(() => interruptTurn(turn, "timeout"), deps.timeoutMs)
    ht.unref?.()
    turn.hardTimer = ht
  }

  function expireLeg(turn, reason) {
    if (turn.state === "terminal") return
    if (!turn.parkedIds.size) return // never interrupt an un-parked running turn on a stale TTL
    for (const tcId of [...turn.parkedIds]) {
      const p = pendingByToolCallId.get(tcId)
      if (p && p.state === "parked") {
        writeRpc(turn.proc, { jsonrpc: "2.0", id: p.rpcId, result: { success: false, errorMessage: reason } })
        p.state = "expired"
      }
      pendingByToolCallId.delete(tcId)
      turn.parkedIds.delete(tcId)
    }
    if (turn.legTtl) { clearTimeout(turn.legTtl); turn.legTtl = null }
    interruptTurn(turn, reason === "continuation expired" ? "expired" : "interrupted")
  }

  function resolvePending(tcId, textOrAnswer, imageDataUrls = null) {
    const p = pendingByToolCallId.get(tcId)
    if (!p || p.state !== "parked") return false
    p.state = "answered"
    // Text or { text, imageUrls, audioUrls, passthroughAudioParts }: native media becomes
    // inputImage/inputAudio content items, passthrough audio goes via loopproxy instead.
    let txt = textOrAnswer, imgs = Array.isArray(imageDataUrls) ? imageDataUrls : [], auds = [], passParts = []
    if (textOrAnswer && typeof textOrAnswer === "object" && !Array.isArray(textOrAnswer)) {
      txt = textOrAnswer.text
      if (Array.isArray(textOrAnswer.imageUrls)) imgs = textOrAnswer.imageUrls
      if (Array.isArray(textOrAnswer.audioUrls)) auds = textOrAnswer.audioUrls
      if (Array.isArray(textOrAnswer.passthroughAudioParts)) passParts = textOrAnswer.passthroughAudioParts
    }
    const contentItems = toolResultContent({ text: txt, imageUrls: imgs, audioUrls: auds })
    const turn = p.turn
    if (passParts.length && turn?.proc?.loopProxy) {
      try { turn.proc.loopProxy.queueExtraInputParts(turn.threadId, passParts) } catch {}
    }
    writeRpc(turn.proc, { jsonrpc: "2.0", id: p.rpcId, result: { success: true, contentItems } })
    turn.parkedIds.delete(tcId)
    pendingByToolCallId.delete(tcId)
    if (!turn.parkedIds.size && turn.state === "parked") {
      turn.state = "open"
      if (turn.legTtl) { clearTimeout(turn.legTtl); turn.legTtl = null }
      if (turn.legTimer) { clearTimeout(turn.legTimer); turn.legTimer = null }
      // A new model step begins after the answer: fresh hard-timeout budget and usage baseline.
      armHardTimer(turn)
      markLegUsageStart(turn)
      // The previous leg's assistant text already went out in the previous HTTP response.
      turn.textSoFar = ""
      turn.curItemId = null
      turn.reasoningSoFar = ""
      turn.rsCurItemId = null
      turn.lateReasoning = ""
      turn.textByItem.clear()
      turn.commentaryByItem.clear()
      turn.rsByItem.clear()
      turn.rsSectionByItem.clear()
    } else {
      armLegTtl(turn)
    }
    return true
  }

  // End-of-turn cleanup: forget every per-thread trace on the loopback proxy (override, queued
  // extra parts, forwarded call count, recorded call usages).
  function dropThread(turn) {
    const proc = turn.proc
    if (proc?.loopProxy) { try { proc.loopProxy.dropThread(turn.threadId) } catch {} }
  }

  function settle(turn, partial) {
    if (turn.state === "terminal") return
    if (turn.lateReasoning) {
      const tail = (turn.reasoningSoFar && !turn.reasoningSoFar.endsWith("\n") ? "\n\n" : "") + turn.lateReasoning
      turn.reasoningSoFar += tail
      turn.lateReasoning = ""
      emit(turn, { t: "reasoning", itemId: turn.rsCurItemId, text: tail })
    }
    turn.state = "terminal"
    releaseLane(turn)
    if (turn.legTimer) { clearTimeout(turn.legTimer); turn.legTimer = null }
    if (turn.legTtl) { clearTimeout(turn.legTtl); turn.legTtl = null }
    if (turn.hardTimer) { clearTimeout(turn.hardTimer); turn.hardTimer = null }
    for (const tcId of [...turn.parkedIds]) { pendingByToolCallId.delete(tcId); turn.parkedIds.delete(tcId) }
    const proc = turn.proc
    // Release codex's per-thread subscription (memory + event fanout) on the pooled process.
    // Verified on codex 0.180.0: thread/unsubscribe {threadId} -> { status: "unsubscribed" }.
    if (proc && !proc.dead) {
      request(proc, "thread/unsubscribe", { threadId: turn.threadId }, 3000).catch(() => {})
      proc.threads.delete(turn.threadId)
    }
    try { rmSync(turn.workDir, { recursive: true, force: true }) } catch {}
    const outcome = {
      kind: partial.kind,
      text: turn.textSoFar || null,
      usage: partial.usage ?? legUsage(turn) ?? turn.usage ?? null,
      error: partial.error ?? null,
      items: turn.items,
      turnCount: turn.modelCalls,
    }
    // Usage is read from the proxy above, so the per-thread proxy state is dropped only now.
    dropThread(turn)
    emit(turn, { t: "terminal", outcome })
    turn._settle(outcome)
  }

  function syncOverride(turn) {
    if (!turn.proc.loopProxy) return
    try { turn.proc.loopProxy.setOverride(turn.threadId, turn.overrides) } catch {}
  }

  function interruptTurn(turn, reason) {
    if (turn.state === "terminal") return
    turn.reasonTag = reason === "expired" ? "expired" : reason === "timeout" ? "timeout" : "interrupted"
    if (turn.turnId) request(turn.proc, "turn/interrupt", { threadId: turn.threadId, turnId: turn.turnId }, 5000).catch(() => {})
    const g = setTimeout(() => settle(turn, { kind: turn.reasonTag }), 5000)
    g.unref?.()
  }

  // Deliver extra user text/images/audio into the CURRENT running/parked turn right after
  // function_call_output (verified on codex 0.180.0: requires expectedTurnId === turn.turnId).
  // Used when Magpie appends tool-returned media as a trailing role:"user" message after role:"tool".
  async function steerTurn(turn, trailing, { passthroughAudioParts = null } = {}) {
    const proc = turn.proc
    const threadId = turn.threadId
    if (turn.state === "terminal" || !turn.turnId) return false
    const { input: parts, passthrough } = steerInput(trailing, { dir: turn.workDir })
    const extra = [...passthrough, ...(Array.isArray(passthroughAudioParts) ? passthroughAudioParts : [])]
    if (extra.length && proc.loopProxy) {
      try { proc.loopProxy.queueExtraInputParts(threadId, extra) } catch {}
    }
    if (parts.length) {
      try {
        const r = await request(proc, "turn/steer", { threadId, expectedTurnId: turn.turnId, input: parts }, 10000)
        if (r?.__error) log("turn/steer failed:", briefErr(r.__error.message))
      } catch {}
    }
    return true
  }

  // Continuation: re-acquire the turn's lane (abort-aware), refresh the wire overrides, deliver
  // trailing steer parts, then answer the parked calls. A partial answer leaves the turn parked
  // and gives the lane back; a turn that settled while we waited holds no lane either.
  async function resumeTurn(turn, { overrides, signal = null, wireToName = null, origToWire = null, steer = null, answers = [] } = {}) {
    if (turn.answeringNow) return { busy: "answering" }
    turn.answeringNow = true
    try {
      if (wireToName && Object.keys(wireToName).length) turn.wireToName = { ...turn.wireToName, ...wireToName }
      if (origToWire && Object.keys(origToWire).length) turn._origToWire = { ...turn._origToWire, ...origToWire }
      if (turn.laneOwner) {
        const got = await deps.lanes.acquire(turn.acct, turn.laneOwner, { signal })
        if (!got) return signal?.aborted ? { aborted: true } : { busy: "lane" }
      }
      if (overrides !== undefined) turn.overrides = overrides ? { ...overrides } : null
      syncOverride(turn)
      if (steer) await steerTurn(turn, steer, { passthroughAudioParts: steer.passthroughAudioParts || [] })
      for (const a of answers) { try { resolvePending(a.tcId, a.answer) } catch {} }
    } finally {
      turn.answeringNow = false
    }
    if (turn.state !== "open") releaseLane(turn)
    return { ok: true }
  }

  // beginTurn takes the lane lease handed over by the transport; any failure before the turn
  // exists gives it back.
  async function beginTurn(acct, spec) {
    const lease = spec.lease ?? null
    try {
      return await beginTurnInner(acct, spec, lease)
    } catch (e) {
      lease?.release()
      throw e
    }
  }

  async function beginTurnInner(acct, spec, lease) {
    const proc = await acquire(acct, spec.cfg)
    const dyn = spec.dynamicTools ?? []
    // Isolated threads remove codex's built-in namespaces (message_user) and inherited
    // permission/env boilerplate from the wire: measured on codex 0.180.0 with
    // isolatedDynamicTools:true + environments:[] + explicit base/developer instructions, wire
    // tools[] contains ONLY our dynamicTools. Falls back automatically if a binary rejects the
    // isolation parameters.
    const useIsolated = spec.isolated !== false
    const sysPrompt = String(spec.systemPrompt || "")
    // baseInstructions: codex's own bundled base_instructions ("You are Codex…") or
    // BRIDGE_BASE_INSTRUCTIONS — NEVER concatenate the caller's system prompt here (another
    // harness's system text trips xingchi's body identity gate and would drop codex's native
    // prompt). Caller system/developer text goes into developerInstructions (identity-stripped
    // by normalizeMessages before it reaches the bridge).
    const baseInstr = nativeBaseInstructionsFromCatalog(proc.catalogFileUsed, spec.model) || BRIDGE_BASE_INSTRUCTIONS
    const mkThreadParams = (isolated) => ({
      model: spec.model, cwd: spec.cwd, ephemeral: true, approvalPolicy: "never", sandbox: "read-only",
      modelProvider: "xingchi",
      baseInstructions: baseInstr,
      ...(isolated ? { developerInstructions: sysPrompt, isolatedDynamicTools: true, environments: [] } : {}),
      ...(dyn.length ? { dynamicTools: dyn } : {}),
      ...(spec.serviceTier ? { serviceTier: spec.serviceTier } : {}),
      config: appServerThreadConfig({ contextWindow: spec.contextWindow, modelReasoningSummary: spec.modelReasoningSummary, modelVerbosity: spec.modelVerbosity }),
    })
    let th = await request(proc, "thread/start", mkThreadParams(useIsolated), 15000)
    if (th?.__error && useIsolated && /isolated|isolation|environments|developerInstructions/i.test(String(th.__error.message || ""))) {
      log("thread isolation rejected by binary, retrying without isolatedDynamicTools:", briefErr(th.__error.message))
      th = await request(proc, "thread/start", mkThreadParams(false), 15000)
    }
    const threadId = th?.thread?.id
    if (!threadId) {
      const e = th?.__error ?? { message: "no thread id" }
      throw new T3Error("thread", `thread/start failed: ${e.message ?? JSON.stringify(e)}`, e)
    }
    let _settle
    const outcome = new Promise((res) => { _settle = res })
    const turn = {
      acct, threadId, turnId: null, proc, cid: spec.cid, state: "open", reasonTag: null,
      curItemId: null, textSoFar: "", usage: null, items: [],
      reasoningSoFar: "", rsCurItemId: null, rsSummaryPartBreak: false,
      itemPhases: new Map(), textByItem: new Map(), commentaryByItem: new Map(), rsByItem: new Map(), rsSectionByItem: new Map(), lateReasoning: "",
      parkedIds: new Set(), parkSeq: 0, legTimer: null, legTtl: null, hardTimer: null,
      buffer: [], sink: null, workDir: spec.workDir, _settle, outcome,
      modelCalls: 0, legUsageBase: null, legUsageAcc: null, lastTotalRaw: null,
      overrides: spec.overrides ? { ...spec.overrides } : null,
      wireToName: spec.wireToName ?? {},
      _origToWire: { ...(spec.origToWire || {}) },
      laneOwner: lease?.owner ?? null,
      answeringNow: false,
      fcCount: Number(spec.replayedFcCount || 0),
    }
    proc.threads.set(threadId, turn)
    syncOverride(turn)

    let useFallbackPrompt = false
    // Native history replay (stateless recovery, re-anchor, cross-key resume): inject recent
    // function_call / function_call_output rounds verbatim before the new turn starts.
    const injItems = Array.isArray(spec.injectItems) ? spec.injectItems.filter((i) => i && typeof i === "object") : []
    if (injItems.length) {
      // Strip remote http(s) image URLs from injected items (codex rejects them in inject_items);
      // data:image/... URLs and text are preserved. Total injected bytes capped well under limit.
      const clean = []
      for (const raw of injItems) {
        const it = cleanInjectedItem(raw)
        if (it) clean.push(it)
      }
      if (clean.length) {
        const serialized = JSON.stringify(clean)
        if (serialized.length <= 900000) {
          const inj = await request(proc, "thread/inject_items", { threadId, items: clean }, 15000)
          if (inj?.__error) {
            log("thread/inject_items failed (using folded text history):", briefErr(inj.__error.message))
            if (typeof spec.fallbackPromptText === "string" && spec.fallbackPromptText.trim()) useFallbackPrompt = true
          } else {
            turn.fcCount = clean.filter((i) => i.type === "function_call").length
          }
        }
      }
    }

    // Build turn/start input from promptText (string or parts). When injectItems ended in tool
    // outputs and promptText is empty, send input:[] so no synthetic empty user message is
    // appended (measured working on codex 0.180.0).
    const effPrompt = useFallbackPrompt ? spec.fallbackPromptText : spec.promptText
    const { input, passthrough } = codexInput(effPrompt, { dir: spec.workDir || spec.cwd })
    const extra = [...passthrough, ...(Array.isArray(spec.extraAudioParts) ? spec.extraAudioParts : [])]
    if (extra.length && proc.loopProxy) {
      try { proc.loopProxy.queueExtraInputParts(threadId, extra) } catch {}
    }
    // spec.effort is the request policy's codex effort (persistent -> max, ultra -> codex's native ultra).
    const eff = spec.effort
    const tr = await request(proc, "turn/start", {
      threadId, input,
      ...(eff ? { effort: String(eff) } : {}),
      ...(spec.serviceTier ? { serviceTier: spec.serviceTier } : {}),
      ...(spec.outputSchema ? { outputSchema: spec.outputSchema } : {}),
    }, 15000)
    const turnId = tr?.turn?.id
    if (!turnId) {
      proc.threads.delete(threadId)
      dropThread(turn)
      request(proc, "thread/unsubscribe", { threadId }, 3000).catch(() => {})
      const e = tr?.__error ?? { message: "no turn id" }
      throw new T3Error("turn", `turn/start failed: ${e.message ?? JSON.stringify(e)}`, e)
    }
    turn.turnId = turnId
    armHardTimer(turn)
    markLegUsageStart(turn)

    const handle = {
      id: turn.cid,
      acct,
      get state() { return turn.state },
      outcome,
      // Debounced park snapshot: non-null only once parallel tool calls stopped arriving.
      get pendingPark() { return turn.state === "parked" && !turn.legTimer && turn.parkedIds.size ? parkedSnapshot(turn) : null },
      onEvent(cb) {
        turn.sink = cb
        const buf = turn.buffer
        turn.buffer = []
        for (const ev of buf) { try { cb(ev) } catch {} }
        if (turn.parkedIds.size) { try { cb({ t: "parked", snapshot: parkedSnapshot(turn) }) } catch {} }
        return () => { if (turn.sink === cb) turn.sink = null }
      },
      answer: (opts) => resumeTurn(turn, opts),
      steer: (parts, opts) => steerTurn(turn, parts, opts),
      interrupt: (reason) => interruptTurn(turn, reason),
      configure({ overrides } = {}) {
        if (overrides !== undefined) turn.overrides = overrides ? { ...overrides } : null
        syncOverride(turn)
      },
      tools: () => ({
        origToWire: turn._origToWire,
        fcCount: Number(turn.fcCount || 0),
        modelCalls: proc.loopProxy ? proc.loopProxy.modelCallsFor(threadId) : (turn.modelCalls || 0),
      }),
      usage: () => legUsage(turn) || turn.usage || null,
    }
    turn.handle = handle
    return handle
  }

  function cleanInjectedItem(raw) {
    try {
      const it = JSON.parse(JSON.stringify(raw))
      if (Array.isArray(it.content)) {
        it.content = it.content.filter((c) => !(c && c.type === "input_image" && String(c.image_url || "").startsWith("http")))
        if (!it.content.length) return null
      }
      if (it.type === "function_call_output" && Array.isArray(it.output)) {
        it.output = it.output.filter((c) => !(c && c.type === "input_image" && String(c.image_url || "").startsWith("http")))
        if (!it.output.length) it.output = ""
      }
      return it
    } catch { return null }
  }

  // ---- idle eviction ----
  // Sweep at a quarter of the idle window (50 ms floor, 30 s cap) so a small processIdleMs is
  // honoured promptly; the default 600 s window keeps the original 30 s tick.
  const sweepMs = Math.max(50, Math.min(30000, Math.floor((Number(deps.processIdleMs) || 600000) / 4)))
  const sweeper = setInterval(() => {
    for (const [acct, proc] of [...pool]) {
      if (proc.dead) { pool.delete(acct); continue }
      // Never evict a process that is still in its initialize handshake: threads.size is 0 until
      // thread/start, so a slow handshake longer than processIdleMs would otherwise be killed
      // mid-acquire (the requester then got a dying process or an initialize error).
      if (!proc.ready) continue
      if (proc.threads.size === 0 && Date.now() - proc.lastActivity > deps.processIdleMs) {
        proc.killedByUs = true
        killTree(proc.child)
        destroyProcResources(proc)
        pool.delete(acct)
      }
    }
  }, sweepMs)
  sweeper.unref?.()

  function killAll() {
    clearInterval(sweeper)
    for (const [, proc] of pool) { proc.killedByUs = true; try { killTree(proc.child) } catch {} try { destroyProcResources(proc) } catch {} }
    pool.clear()
  }

  return {
    get versionOk() { const cb = curBin(); return !!(cb && cb.binary) && semverAtLeast(cb.version, T3_MIN) },
    isUnviable, markUnviable, clearUnviable, acquireLane, acquire, beginTurn,
    findPending: (tcId) => { const p = pendingByToolCallId.get(tcId); return p && p.state === "parked" ? p.turn.handle ?? null : null },
    parkedCount: () => [...pendingByToolCallId.values()].filter((p) => p.state === "parked").length,
    activeTurns: () => [...pool.values()].reduce((n, pr) => n + pr.threads.size, 0),
    killAll,
    _pool: pool, // test window
  }
}
