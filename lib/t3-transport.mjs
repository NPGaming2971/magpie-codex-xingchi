// app-server transport (T3) request synthesis: fresh threads, tool-call continuation legs,
// stateless recovery / re-anchoring, and the turn-handle leg source for the shared leg protocol.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import { createBridge } from "./appserver.mjs"
import { writeAppServerHome, childEnv } from "./codex-home.mjs"
import { collectRemoteImages, fetchRemoteImages, imageNotAttachedNotice } from "./images.mjs"
import { normalizeMessages } from "./normalize.mjs"
import { buildReplayPlan } from "./replay.mjs"
import { buildPrompt, CODEX_INPUT_LIMIT } from "./flatten.mjs"
import { MAX_IMAGE_PARTS } from "./input-parts.mjs"
import { appServerFailure, errorResponse, jsonError, cancelled } from "./failure.mjs"
import { respondLeg, newCompletionId } from "./responder.mjs"

// Turn handle -> normalized leg source for the responder's leg protocol. Bridge outcomes are
// classified here (appServerFailure); the protocol sees completed / failed / aborted.
export function turnLegSource(turn) {
  const terminalOf = (o) => o?.kind === "completed"
    ? { t: "terminal", kind: "completed", usage: o.usage ?? null }
    : { t: "terminal", kind: "failed", failure: appServerFailure(o) }
  const parkedOf = () => ({ t: "toolCalls", snapshot: turn.pendingPark, usage: turn.usage() })
  return {
    subscribe(onItem) {
      const onEv = (ev) => {
        if (ev.t === "delta") onItem({ t: "content", text: ev.text ?? "" })
        else if (ev.t === "reasoning") { if (ev.text) onItem({ t: "reasoning", text: ev.text }) }
        // Leg settle debounce still running => parallel tool calls are still arriving; ignore
        // interim snapshots and let the debounced emit deliver the full batch.
        else if (ev.t === "parked") { if (turn.pendingPark) onItem(parkedOf()) }
        else if (ev.t === "terminal") onItem(terminalOf(ev.outcome))
      }
      // onEvent drains the turn's buffered events synchronously, which can decide the leg here.
      const off = turn.onEvent(onEv)
      // Safety net: the turn reached terminal/parked after the buffer drained (the sink was live
      // at that instant) — no event arrives for this leg, so resolve from the turn itself.
      if (turn.state === "terminal") {
        turn.outcome.then((o) => onItem(terminalOf(o)), () => onItem(terminalOf({ kind: "crashed", error: null })))
      } else if (turn.pendingPark) {
        onItem(parkedOf())
      }
      return off
    },
    abort() { turn.interrupt("client-abort") },
  }
}

function outputSchemaOf(body) {
  const rf = body?.response_format
  if (!rf || rf.type === "text") return null
  if (rf.type === "json_schema") {
    const s = rf.json_schema?.schema ?? rf.json_schema
    return s && typeof s === "object" ? s : null
  }
  return null
}

// deps: { baseDir, homeDir, lanes, fetchImpl, relayFetchImpl, binary, uaFor, identityOpts,
//         contextWindowFor, t3Enabled, maxConcurrent, timeoutMs, gateMs, contTtlMs,
//         processIdleMs, replayTurns, maxReplayFc, maxRelayTurns, streamMaxRetries }
// relayFetchImpl is the relay-hop fetch (host fetch or the Node transport); fetchImpl stays the
// host fetch for remote image downloads.
export function createT3Transport(deps) {
  let bridge = null
  const bridgeFor = () => {
    if (!deps.t3Enabled()) return null
    if (!bridge) {
      bridge = createBridge({
        baseDir: path.join(deps.baseDir, "catalog"),
        homeFor: (acct) => path.join(deps.baseDir, `as-${acct}`),
        writeHome: (home, cfg) => writeAppServerHome(home, { ...cfg, streamMaxRetries: deps.streamMaxRetries }),
        envFor: (home, cfg) => childEnv({ homeDir: deps.homeDir, codexHome: home, key: cfg.key }),
        binary: () => deps.binary(),
        timeoutMs: deps.timeoutMs,
        contTtlMs: deps.contTtlMs,
        processIdleMs: deps.processIdleMs,
        lanes: deps.lanes,
        fetchImpl: deps.relayFetchImpl ?? deps.fetchImpl,
        log: (...a) => { try { console.error("[t3]", ...a) } catch {} },
      })
    }
    return bridge
  }

  const usable = (acct) => {
    const b = bridgeFor()
    return !!(b && b.versionOk && !b.isUnviable(acct))
  }
  const findPending = (tcId) => { const b = bridgeFor(); return b ? b.findPending(tcId) : null }
  const busy = (acct) => jsonError(429, `xingchi-codex busy (${deps.lanes.count(acct)}/${deps.maxConcurrent} codex turns running for this account).`, { headers: { "retry-after": "5" } })

  async function prepareReplayBody(messages, workDir, origToWire, signal) {
    const { map: remoteDataUrls, failures: remoteFailures } = await collectRemoteImages(messages, workDir, { fetchImpl: deps.fetchImpl, signal })
    const normalized = normalizeMessages(messages, { identity: deps.identityOpts(), remoteDataUrls, remoteFailures })
    const plan = buildReplayPlan({ normalized, origToWire, maxReplayTurns: deps.replayTurns, maxReplayFc: deps.maxReplayFc })
    const { prompt } = buildPrompt(normalized)
    const fallbackPromptText = prompt.length > CODEX_INPUT_LIMIT - 4096
      ? prompt.slice(0, CODEX_INPUT_LIMIT - 4096) + "\n[prompt truncated to bridge input limit]" : prompt
    return { plan, fallbackPromptText }
  }

  // Starts a fresh codex thread with native history replay. Used for:
  // - every new request (serveFresh: pre-200 gate armed),
  // - maxRelayTurns re-anchoring (resets xingchi's model-reply count while keeping recent tool rounds native),
  // - recovery when parked RPCs are gone (process crash, TTL expiry, cross-key failover),
  // - mixed multi-chain requests.
  async function freshThreadServe({ key, acct, relay, body, model, tools, origToWire = {}, policy, signal, cid = null, oldTurnToClose = null, gateMs = 0, allowT2Fallback = false }) {
    const bridge = bridgeFor()
    const lease = await bridge.acquireLane(acct, { signal })
    if (!lease) return signal?.aborted ? cancelled() : busy(acct)
    // Close old parked threads AFTER reserving our new lane so we never double-count.
    if (oldTurnToClose) {
      const siblings = [...new Set((Array.isArray(body.messages) ? body.messages : [])
        .map((m) => (m?.role === "tool" ? bridge.findPending(String(m.tool_call_id ?? "")) : null))
        .filter(Boolean))]
      for (const t of siblings) { try { t.interrupt("re-anchor") } catch {} }
      try { oldTurnToClose.interrupt("re-anchor") } catch {}
    }
    let workDir = null
    const cleanup = () => {
      if (workDir) { try { rmSync(workDir, { recursive: true, force: true }) } catch {} }
    }
    let plan, fallbackPromptText, mergedOrigToWire, allWireToName
    try {
      mkdirSync(deps.baseDir, { recursive: true })
      mkdirSync(deps.homeDir, { recursive: true })
      try { workDir = mkdtempSync(path.join(deps.baseDir, "t-")) } catch { workDir = deps.homeDir }
      const oldOrigToWire = oldTurnToClose ? oldTurnToClose.tools().origToWire : null
      mergedOrigToWire = { ...(oldOrigToWire || {}), ...origToWire }
      allWireToName = {}
      for (const [orig, w] of Object.entries(mergedOrigToWire)) allWireToName[w] = orig
      ;({ plan, fallbackPromptText } = await prepareReplayBody(body.messages ?? [], workDir, mergedOrigToWire, signal))
    } catch (e) {
      lease.release()
      cleanup()
      throw e
    }
    if (signal?.aborted) { lease.release(); cleanup(); return cancelled() }
    let turn
    try {
      turn = await bridge.beginTurn(acct, {
        cfg: { relay, ua: deps.uaFor(), key },
        model, effort: policy.effort, serviceTier: policy.serviceTier,
        systemPrompt: plan.systemPrompt,
        injectItems: plan.injectItems,
        replayedFcCount: plan.replayedFcCount || 0,
        promptText: plan.turnInput,
        fallbackPromptText,
        extraAudioParts: plan.extraAudioParts || [],
        modelReasoningSummary: policy.reasoningSummary,
        modelVerbosity: policy.verbosity,
        dynamicTools: tools, wireToName: allWireToName, origToWire: mergedOrigToWire,
        contextWindow: deps.contextWindowFor(model),
        overrides: policy.overrides,
        outputSchema: outputSchemaOf(body),
        cwd: workDir, workDir, cid: cid || newCompletionId(), lease,
      })
    } catch (e) {
      // beginTurn gave the lease back on failure.
      cleanup()
      if (allowT2Fallback && e?.phase === "initialize") {
        // Short TTL: a transient handshake failure rests the account on the exec transport for
        // 60 s, then T3 is retried — never a 1-hour lockout that would 400 every tool request.
        if (!bridge.isUnviable(acct)) bridge.markUnviable(acct, "handshake", 60000)
        if (!tools.length) return null // tool-less request: exec fallback transparently
      }
      return errorResponse(appServerFailure(e))
    }
    return await respondLeg({ source: turnLegSource(turn), id: turn.id, model, wantStream: body.stream === true, gateMs, signal })
  }

  async function serveFresh(req) {
    return await freshThreadServe({ ...req, gateMs: deps.gateMs, allowT2Fallback: true })
  }

  async function recover(req) {
    return await freshThreadServe({ ...req, gateMs: 0 })
  }

  async function serveContinuation(cont, { key, acct, relay, body, model, tools, wireToName = {}, origToWire = {}, policy, signal = null }) {
    const turn = cont[0].turn
    const { modelCalls, fcCount } = turn.tools()
    // Xingchi's 100-reply session cap on Codex counts function_call items in input. Re-anchor before
    // that ceiling (parallel calls counted via fcCount): older history folds into user text (0
    // function_calls) and <=replayTurns recent rounds replay natively (bounded, never cumulative).
    if (modelCalls >= deps.maxRelayTurns || fcCount >= deps.maxRelayTurns) {
      return await freshThreadServe({
        key, acct, relay, body, model, tools, origToWire,
        policy, signal, cid: turn.id, oldTurnToClose: turn, gateMs: 0,
      })
    }
    // Deliver extra trailing user text/images/audio (e.g. Magpie's "[The tool returned an
    // image; it follows in the next message.]" user message) via turn/steer BEFORE answering
    // the parked RPCs. Verified on real codex 0.180.0: lands right after function_call_output
    // in the very next /responses request.
    const tail = cont.find((c) => c.trailingUserParts && (c.trailingUserParts.text || c.trailingUserParts.imageUrls?.length || c.trailingUserParts.audioUrls?.length || c.trailingUserParts.passthroughAudioParts?.length))?.trailingUserParts
    let steer = null
    if (tail) {
      let tmpDir = null
      try {
        const imageUrls = []
        const notices = []
        const httpsImgs = []
        for (const u of tail.imageUrls || []) { if (String(u).startsWith("data:")) imageUrls.push(u); else httpsImgs.push(u) }
        if (httpsImgs.length) {
          tmpDir = mkdtempSync(path.join(deps.baseDir, "steer-img-"))
          const steerFailures = new Map()
          const fetched = await fetchRemoteImages(httpsImgs, tmpDir, {
            fetchImpl: deps.fetchImpl, maxFiles: MAX_IMAGE_PARTS, isCancelled: () => !!signal?.aborted,
            onSkip: (u, reason) => { if (!steerFailures.has(u)) steerFailures.set(u, reason) },
          })
          for (const f of fetched) imageUrls.push(f.dataUrl)
          for (const [u, reason] of steerFailures) notices.push(imageNotAttachedNotice(u, reason))
        }
        steer = { text: tail.text, imageUrls, audioUrls: tail.audioUrls || [], notices, passthroughAudioParts: tail.passthroughAudioParts || [] }
      } catch {} finally {
        if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }) } catch {} }
      }
    }
    // The bridge owns the lane: answer re-acquires it (abort-aware), refreshes the per-leg
    // overrides, steers the trailing parts, then answers the parked calls.
    const r = await turn.answer({
      overrides: policy.overrides, signal, wireToName, origToWire, steer,
      answers: cont.map((c) => ({
        tcId: c.id,
        answer: { text: c.contentText, imageUrls: c.imageUrls || [], audioUrls: c.audioUrls || [], passthroughAudioParts: c.passthroughAudioParts || [] },
      })),
    })
    if (r.busy === "answering") return jsonError(429, "xingchi-codex continuation already in progress for this turn.", { headers: { "retry-after": "2" } })
    if (r.busy === "lane") return busy(turn.acct || acct)
    if (r.aborted) return cancelled()
    return await respondLeg({ source: turnLegSource(turn), id: turn.id, model, wantStream: body.stream === true, gateMs: 0, signal })
  }

  return {
    usable,
    findPending,
    serveFresh,
    serveContinuation,
    recover,
    close() { try { bridge?.killAll() } catch {} },
  }
}
