// Build native Responses `input` items (for `thread/inject_items`) from a normalized request.
// All behaviors here were measured on real codex 0.180.0 (loopback):
// - `thread/inject_items` works on threads WITH `dynamicTools` and puts raw `function_call` /
//   `function_call_output` items verbatim into model-visible history (`thread/resume` drops
//   dynamicTools on 0.180.0, so we never use it).
// - `turn/start` with `input: []` after replaying tool outputs adds no synthetic user message.
// - `function_call_output.output` may be a string or an array of `{type:"input_text"}` /
//   `{type:"input_image", image_url:"data:..."}` parts — tool screenshot results survive natively.
// - Xingchi caps a session at >=100 prior model replies in `input`. Folding older history into
//   `role:"user"` summary text contributes ZERO assistant replies, and replaying only the most
//   recent K tool rounds keeps `input` reply count bounded (<= K + calls made on this thread).
import { wireToolNameFor } from "./appserver.mjs"
import { MAX_AUDIO_PARTS, splitAudioForCodex, responsesContent, injectMessageContent, turnInputParts } from "./input-parts.mjs"
import { createHash } from "node:crypto"

const DEFAULT_CHAR_BUDGET = 860000

function stableCallId(rawId) {
  const s = String(rawId || "").trim()
  if (/^call_[A-Za-z0-9_-]{1,60}$/.test(s)) return s
  return "call_" + createHash("sha256").update(s || "empty").digest("hex").slice(0, 20)
}
function stableFcId(callId) {
  return "fc_" + createHash("sha256").update("fc:" + String(callId)).digest("hex").slice(0, 16)
}

function unitToRows(u) {
  if (u.kind === "plain") return [{ role: "user", text: u.text, images: u.dataUrls?.length ? u.dataUrls : u.images, audios: u.audios || [] }]
  if (u.kind === "plainAssistant") return [{ role: "assistant", text: u.text, calls: [] }]
  if (u.kind === "round") {
    const rows = [{ role: "assistant", text: u.assistantText, calls: u.entries.map((e) => e.call) }]
    for (const e of u.entries) if (e.result) rows.push({ role: "tool", text: e.result.text, dataUrls: e.result.dataUrls, audios: e.result.audios || [] })
    return rows
  }
  return []
}

function summarizeRows(olderRows, charLimit) {
  const lines = []
  for (const r of olderRows) {
    if (r.role === "user") {
      const mediaNote = [r.images?.length ? `[+${r.images.length} image(s)]` : "", r.audios?.length ? `[+${r.audios.length} audio clip(s)]` : ""].filter(Boolean).join(" ")
      if (r.text || mediaNote) lines.push(`User: ${(r.text || "").slice(0, 24000)}${mediaNote ? " " + mediaNote : ""}`.trim())
    } else if (r.role === "assistant") {
      const callTxt = r.calls?.length ? ` [called tools: ${r.calls.map((c) => `${c.name}(${c.arguments.slice(0, 400)})`).join(", ")}]` : ""
      if (r.text || callTxt) lines.push(`Assistant: ${r.text || ""}${callTxt}`.trim())
    } else if (r.role === "tool") {
      lines.push(`Tool result: ${(r.text || "").slice(0, 8000)}${r.audios?.length ? ` [+${r.audios.length} audio clip(s)]` : ""}`.trim())
    }
  }
  // Keep the MOST RECENT lines when trimming to charLimit.
  let text = lines.join("\n\n")
  if (text.length > charLimit) text = "…[earlier turns omitted]\n\n" + text.slice(text.length - charLimit).replace(/^[^\n]*\n/, "")
  return text ? "Earlier conversation context (reference summary):\n" + text : ""
}

// normalized ({system, rows} from normalizeMessages) -> {systemPrompt, injectItems, turnInput, ...}.
export function buildReplayPlan({ normalized, origToWire = {}, maxReplayTurns = 12, maxReplayFc = 40, charBudget = DEFAULT_CHAR_BUDGET } = {}) {
  const { system: sys = [], rows: convo = [] } = normalized ?? {}
  const mapName = (orig) => origToWire?.[orig] || wireToolNameFor(orig)

  // Partition into units.
  const units = []
  let i = 0
  while (i < convo.length) {
    const r = convo[i]
    if (r.role === "user") {
      units.push({ kind: "plain", text: r.text, images: r.images, dataUrls: r.dataUrls || [], audios: r.audios || [] })
      i++
      continue
    }
    if (r.role === "assistant") {
      if (!r.calls.length) {
        units.push({ kind: "plainAssistant", text: r.text })
        i++
        continue
      }
      const entries = r.calls.map((c) => ({ call: c, result: null }))
      let j = i + 1
      while (j < convo.length && convo[j].role === "tool") {
        const t = convo[j]
        const slot = entries.find((e) => !e.result && e.call.id === t.callId) || entries.find((e) => !e.result)
        if (slot && slot.result === null) slot.result = { text: t.text, dataUrls: t.dataUrls || [], audios: t.audios || [] }
        j++
      }
      units.push({ kind: "round", assistantText: r.text, entries, answeredAll: entries.every((e) => e.result !== null) })
      i = j
      continue
    }
    // orphan tool row: surface as user note (never as an unmatched function_call_output)
    units.push({ kind: "plain", text: "Tool result: " + (r.text || ""), images: [], dataUrls: r.dataUrls || [], audios: r.audios || [] })
    i++
  }

  // Trailing plain user turns go into turn/start input (they are the live user request).
  let firstTrailingUser = units.length
  for (let k = units.length - 1; k >= 0; k--) {
    if (units[k].kind === "plain") firstTrailingUser = k
    else break
  }
  const trailingUnits = units.slice(firstTrailingUser)
  const bodyUnits = units.slice(0, firstTrailingUser)

  // Choose up to K most-recent ANSWERED rounds (and at most maxReplayFc parallel function_call
  // items total) for native replay. Xingchi's 100-model-reply cap on Codex counts function_call
  // items in input, not role:assistant messages — parallel tool calls multiply them, so budget both.
  const answeredRounds = bodyUnits.filter((u) => u.kind === "round" && u.answeredAll)
  const keepN = Math.max(0, Math.min(Number.isFinite(maxReplayTurns) ? Math.round(maxReplayTurns) : 12, answeredRounds.length))
  const fcCap = Number.isFinite(maxReplayFc) ? Math.max(1, Math.round(maxReplayFc)) : 40
  const keepSet = new Set()
  let fcUsed = 0
  for (let idx = answeredRounds.length - 1; idx >= 0 && keepSet.size < keepN; idx--) {
    const u = answeredRounds[idx]
    const nFc = u.entries.length || 1
    if (keepSet.size > 0 && fcUsed + nFc > fcCap) break
    keepSet.add(u)
    fcUsed += nFc
  }

  // Build a contiguous tail starting at the first kept round (including plain user turns and
  // plainAssistant text in between, but never an unanswered round inside the native tail).
  let tailStart = bodyUnits.length
  for (let k = 0; k < bodyUnits.length; k++) {
    if (keepSet.has(bodyUnits[k])) { tailStart = k; break }
  }
  // keepSet was taken from the tail of answeredRounds, so any non-kept round is before tailStart.
  const nativeUnits = bodyUnits.slice(tailStart)
  const foldedRows = []
  for (const u of bodyUnits.slice(0, tailStart)) foldedRows.push(...unitToRows(u))

  const budget = Math.max(40000, Math.min(charBudget, DEFAULT_CHAR_BUDGET))
  const foldedText = summarizeRows(foldedRows, Math.floor(budget * 0.6))

  const injectItems = []
  if (foldedText) injectItems.push({ type: "message", role: "user", content: [{ type: "input_text", text: foldedText }] })

  const extraToolAudioParts = []
  let replayedRounds = 0
  for (const u of nativeUnits) {
    if (u.kind === "round" && keepSet.has(u)) {
      replayedRounds++
      const fcItems = u.entries.map(({ call }) => ({
        type: "function_call",
        id: stableFcId(call.id),
        name: mapName(call.name),
        arguments: call.arguments,
        call_id: stableCallId(call.id),
      }))
      for (const fc of fcItems) injectItems.push(fc)
      for (const e of u.entries) {
        const { value, extras } = toolOutputValue(e.result)
        extraToolAudioParts.push(...extras)
        injectItems.push({ type: "function_call_output", call_id: stableCallId(e.call.id), output: value })
      }
    } else if (u.kind === "plain") {
      const content = injectMessageContent(u)
      if (content) injectItems.push({ type: "message", role: "user", content })
    }
    // plainAssistant text between kept rounds: attach as user-context note so ordering is preserved
    else if (u.kind === "plainAssistant" && u.text) {
      injectItems.push({ type: "message", role: "user", content: [{ type: "input_text", text: "Prior assistant note: " + u.text }] })
    }
  }

  const turnInput = []
  const extraAudioParts = []
  for (const u of trailingUnits) {
    if (u.kind !== "plain") continue
    const { parts, passthrough } = turnInputParts(u)
    turnInput.push(...parts)
    extraAudioParts.push(...passthrough)
  }

  // Enforce char budget by dropping oldest injected items after the folded summary (index 0).
  let serialized = JSON.stringify(injectItems).length + JSON.stringify(turnInput).length
  let guard = 0
  while (serialized > budget && injectItems.length > 1 && guard++ < 10000) {
    injectItems.splice(1, 1)
    // Never leave a function_call_output orphaned at the head of the native tail
    while (injectItems.length > 1 && injectItems[1].type === "function_call_output") injectItems.splice(1, 1)
    serialized = JSON.stringify(injectItems).length + JSON.stringify(turnInput).length
  }

  return { systemPrompt: sys.join("\n\n"), injectItems, turnInput, extraAudioParts: [...extraToolAudioParts, ...extraAudioParts], replayedRounds, replayedFcCount: injectItems.filter((i) => i.type === "function_call").length, foldedChars: foldedText.length }
}

function toolOutputValue(result) {
  if (!result) return { value: "", extras: [] }
  const text = String(result.text ?? "")
  const imgs = (result.dataUrls || []).filter((u) => String(u).startsWith("data:"))
  const { nativeUrls, extraInputParts } = splitAudioForCodex(result.audios || [])
  const extras = extraInputParts.slice(0, MAX_AUDIO_PARTS)
  const nonStdNote = extras.length ? `\n[Note: ${extras.length} audio clip(s) from this tool result attached in the user context of this request.]` : ""
  const content = responsesContent({ text: text + nonStdNote, imageUrls: imgs, audioUrls: nativeUrls })
  if (!content.length) return { value: "", extras }
  if (content.length === 1 && content[0].type === "input_text") return { value: content[0].text, extras }
  return { value: content, extras }
}
