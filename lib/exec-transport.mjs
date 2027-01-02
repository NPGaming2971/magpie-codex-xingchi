// codex exec transport (T2): one `codex exec --json` process per request. Also the fallback when
// the app-server transport is off, the binary is older than the app-server floor, or a tool-less
// request fails the app-server handshake. Renders the normalized request with buildPrompt and
// synthesizes Chat Completions (JSON or SSE) through the shared responder.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { buildPrompt, CODEX_INPUT_LIMIT } from "./flatten.mjs"
import { normalizeMessages } from "./normalize.mjs"
import { collectRemoteImages } from "./images.mjs"
import { MAX_IMAGE_PARTS, MAX_IMAGE_BYTES, passthroughAudioItems } from "./input-parts.mjs"
import { execArgs, runTurn } from "./runner.mjs"
import { startLoopProxy } from "./loopproxy.mjs"
import { writeExecHome, childEnv } from "./codex-home.mjs"
import { classifyExecFailure, brief, jsonError, cancelled } from "./failure.mjs"
import { respondLeg, newCompletionId } from "./responder.mjs"

// Image parts -> temp files for `codex exec -i` (measured: exec -i sends a real Responses
// input_image on the wire). Only data: URLs are materialized (base64 decode); failures degrade
// to skipping the image, never to failing the turn.
const IMAGE_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }

export function materializeImages(images, dir) {
  const files = []
  for (const img of images.slice(0, MAX_IMAGE_PARTS)) {
    const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(String(img.url ?? ""))
    if (!m) continue
    const mime = m[1].toLowerCase()
    let buf
    try { buf = Buffer.from(m[2], "base64") } catch { continue }
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) continue
    const ext = IMAGE_EXT[mime] ?? "png"
    const fp = path.join(dir, `img-${files.length}.${ext}`)
    try { writeFileSync(fp, buf); files.push(fp) } catch {}
  }
  return files
}

// terminal event -> commit the stream; classifyExecFailure status set -> fail as HTTP status.
// Measured on 0.180.0: codex emits error{message:"Reconnecting... waiting for network"} while
// it retries internally — transient, NOT terminal (the turn can still complete afterwards).
const TRANSIENT_ERROR = /reconnecting|waiting for network/i
// Measured (jsonl_processor.rs:699-713): the ONLY severity-null error ITEM in 0.180.0 is the
// ModelRerouted notice ("model rerouted: x -> y", status stays Running) — informational, not fatal.
const REROUTE_ITEM = /^model rerouted:/i

export function gateOf(e) {
  if (e.type === "item.completed" && e.item?.type === "agent_message") return "content"
  if (e.type === "turn.completed") return "terminal"
  if (e.type === "turn.failed") return "terminal"
  if (e.type === "error") return TRANSIENT_ERROR.test(String(e.message ?? "")) ? null : "terminal"
  if (e.type === "item.completed" && e.item?.type === "error" && e.item.severity == null && !REROUTE_ITEM.test(String(e.item.message ?? ""))) return "terminal"
  return null
}

// codex exec --json events -> normalized leg source (responder leg protocol). The reconnect and
// reroute rules stay here: transient "Reconnecting…" noise and the ModelRerouted notice are not
// decisive; the first decisive event opens the pre-200 gate (agent_message => commit now, a hard
// failure => its message decides the failure). The run result becomes the terminal item.
function hardOf(e) {
  if (e.type === "turn.failed") return { via: "turn.failed", message: String(e.error?.message ?? "turn failed") }
  if (e.type === "error") return { via: "error", message: String(e.message ?? "stream error") }
  if (e.type === "item.completed" && e.item?.type === "error" && e.item.severity == null) return { via: "error-item", message: String(e.item.message ?? "error") }
  return null
}

function finalizeProblem(r) {
  if (!r) return null
  // A complete answer item exists if either the turn completed (usage) or the atomic
  // agent_message item arrived. `codex exec` emits agent_message whole at item.completed, so a
  // lingering process that trips the hard timeout AFTER turn.completed still has a valid answer.
  if (r.usage || r.finalMessage) return null
  // No usable answer: classify any failure signal (timeout / truncation / nonzero exit).
  if (r.failed || r.fatal || r.spawnError || r.timedOut || r.truncated || (r.exitCode != null && r.exitCode !== 0)) return classifyExecFailure(r)
  return null
}

export function execLegSource(runOpts) {
  let onItem = null
  let firstHard = null
  let gateDecided = false
  const done = runTurn({
    ...runOpts,
    onEvent: (e) => {
      if (gateDecided) return
      const g = gateOf(e)
      if (!g) return
      gateDecided = true
      if (g === "content") { onItem?.({ t: "content", text: "" }); return } // commit now; the message arrives whole at exit
      firstHard = hardOf(e) // null for turn.completed: the run result decides at exit
    },
  })
  const finish = (r) => {
    if (r.timedOut === "abort") { onItem?.({ t: "terminal", kind: "aborted" }); return }
    if (firstHard) {
      const patched = {
        ...r,
        failed: firstHard.via === "turn.failed" ? { message: firstHard.message } : r.failed,
        fatal: firstHard.via !== "turn.failed" ? firstHard.message : r.fatal,
      }
      onItem?.({ t: "terminal", kind: "failed", failure: classifyExecFailure(patched) })
      return
    }
    const bad = finalizeProblem(r)
    if (bad) { onItem?.({ t: "terminal", kind: "failed", failure: bad }); return }
    if (r.finalMessage) onItem?.({ t: "content", text: r.finalMessage })
    onItem?.({ t: "terminal", kind: "completed", usage: r.usage ?? null })
  }
  done.then(finish, (e) => finish({ events: [], stderr: brief(e?.message), exitCode: -1, spawnError: e }))
  return {
    subscribe(cb) { onItem = cb; return () => { if (onItem === cb) onItem = null } },
    abort() {}, // runTurn watches the request signal itself
    done,
  }
}

export function createExecTransport(deps) {
  async function serve({ key, acct, relay, body, model, policy, wantStream, signal }) {
    // A lane is one running model leg on this relay key; held until the child is gone.
    const owner = {}
    const got = await deps.lanes.acquire(acct, owner, { signal })
    if (!got) {
      if (signal?.aborted) return cancelled()
      return jsonError(429, `xingchi-codex busy (${deps.lanes.count(acct)}/${deps.maxConcurrent} codex turns running for this account).`, { headers: { "retry-after": "5" } })
    }
    let t2Proxy = null
    let runHome = null
    let workDir = null
    const cleanup = () => {
      deps.lanes.release(owner)
      if (t2Proxy) { try { t2Proxy.close() } catch {} }
      for (const d of [workDir, runHome && runHome !== deps.codexHomeDir ? runHome : null]) {
        if (d) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
      }
    }
    let args, prompt
    let b
    try {
      b = deps.binary()
      mkdirSync(deps.homeDir, { recursive: true })
      // Per-run CODEX_HOME: the routing config.toml differs per relay/UA, and concurrent
      // turns (or two accounts) must never share/clobber one config file.
      try { runHome = mkdtempSync(path.join(deps.baseDir, "cx-")) } catch { runHome = deps.codexHomeDir }
      // T2 loopproxy is always started: it carries the policy's wire overrides (wire effort,
      // verbosity, reasoning summary, sampling) and non-standard audio (`input_audio` passthrough).
      // Its upstream hop uses relayFetchImpl (host fetch or the Node transport).
      let relayForT2 = relay
      try {
        t2Proxy = await startLoopProxy({ relayUrl: relay, fetchImpl: deps.relayFetchImpl ?? deps.fetchImpl })
        t2Proxy.setDefaultOverride(policy.overrides)
        relayForT2 = t2Proxy.url
      } catch { t2Proxy = null }
      writeExecHome(runHome, { relay: relayForT2, ua: deps.uaFor(), contextWindow: deps.contextWindowFor(model), streamMaxRetries: deps.streamMaxRetries })
      try { workDir = mkdtempSync(path.join(deps.baseDir, "run-")) } catch { workDir = deps.homeDir }
      // Remote https images are fetched with strict SSRF guards first so buildPrompt can attach
      // explicit notices for any that failed.
      const messages = body.messages ?? []
      const { map: remoteDataUrls, failures: remoteFailures } = await collectRemoteImages(messages, workDir, { fetchImpl: deps.fetchImpl, signal })
      const normalized = normalizeMessages(messages, { identity: deps.identityOpts(), remoteDataUrls, remoteFailures })
      const built = buildPrompt(normalized)
      prompt = built.prompt
      // Defense in depth: codex 0.180.0 hard-rejects stdin over 1,048,576 chars BEFORE any relay
      // call (measured: input_too_large, exit 1, no retry value).
      if (prompt.length > CODEX_INPUT_LIMIT - 4096) {
        prompt = prompt.slice(0, CODEX_INPUT_LIMIT - 4096) + "\n[prompt truncated to bridge input limit]"
      }
      // data: image parts become temp files for `codex exec -i`.
      const imageFiles = built.images.length ? materializeImages(built.images, workDir) : []
      if (remoteDataUrls.size) imageFiles.push(...materializeImages([...remoteDataUrls.values()].map((url) => ({ url })), workDir))
      args = execArgs({ model, effort: policy.effort, workDir, extraArgs: deps.extraArgs, serviceTier: policy.serviceTier, images: imageFiles, reasoningSummary: t2Proxy ? policy.reasoningSummary : "none", verbosity: policy.verbosity })
      if (t2Proxy && built.audios.length) {
        // `codex exec` stdin is plain text — deliver ALL attached audio natively on the Responses
        // wire as `input_audio` items via loopproxy so nothing is dropped or re-transcribed as prose.
        const audioItems = passthroughAudioItems(built.audios)
        if (audioItems.length) t2Proxy.queueExtraInputParts(null, audioItems)
      }
    } catch (e) {
      cleanup()
      throw e
    }

    const source = execLegSource({
      binary: b.binary, args, prompt,
      env: childEnv({ homeDir: deps.homeDir, codexHome: runHome, key }),
      workDir, timeoutMs: deps.timeoutMs, signal,
    })
    // Lane + temp dirs are released when the child is truly gone, not when this handler returns
    // (the stream may still be draining after return).
    source.done.finally(cleanup).catch(() => {})
    return await respondLeg({ source, id: newCompletionId(), model, wantStream, gateMs: deps.gateMs, signal })
  }

  return { serve }
}
