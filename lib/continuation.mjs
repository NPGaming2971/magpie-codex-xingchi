// Continuation detection for tool-call legs: match role:"tool" rows to live parked RPCs in the
// app-server transport, plus the trailing user text/media Magpie appends after tool results.
import { textOf } from "./normalize.mjs"
import { imageUrlsOf } from "./images.mjs"
import { audioPartsOf } from "./media.mjs"
import { splitAudioForCodex } from "./input-parts.mjs"

// role:tool rows whose tool_call_id matches a LIVE parked call. Also returns image data URLs
// embedded in the tool content AND extra user-role text/media Magpie places AFTER the tool
// results (Magpie's `seeLater` appends tool-returned images as a trailing role:"user" message
// with "[The tool returned an image; it follows in the next message.]" notes in the tool rows).
// Without steering that trailing user content into the turn, tool images are LOST on continuation.
export function findContinuationIn(reg, messages) {
  const out = []
  if (!reg || typeof reg.findPending !== "function") return out
  const rows = Array.isArray(messages) ? messages : []
  let lastToolIdx = -1
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i]?.role === "tool") { lastToolIdx = i; break }
  for (let idx = 0; idx < rows.length; idx++) {
    const m = rows[idx]
    if (!m || m.role !== "tool") continue
    const id = String(m.tool_call_id ?? m.toolCallId ?? "")
    if (!id) continue
    const turn = reg.findPending(id)
    const dataUrls = imageUrlsOf(m.content).filter((u) => u.startsWith("data:image/"))
    const { nativeUrls, extraInputParts } = splitAudioForCodex(audioPartsOf(m.content))
    if (turn && !out.some((o) => o.id === id)) {
      out.push({
        id, turn, contentText: textOf(m.content), imageUrls: dataUrls,
        audioUrls: nativeUrls, passthroughAudioParts: extraInputParts,
        trailingUserParts: idx === lastToolIdx ? trailingUserAfterTools(rows, lastToolIdx) : null,
      })
    }
  }
  return out
}

// Content of user messages AFTER the last tool message (only contiguous tail user rows belonging
// to this tool response, never earlier conversation turns).
export function trailingUserAfterTools(rows, lastToolIdx) {
  const tail = rows.slice(lastToolIdx + 1)
  if (!tail.length || tail.some((m) => m?.role !== "user")) return { text: "", imageUrls: [], audioUrls: [], passthroughAudioParts: [] }
  const textParts = [], imageUrls = [], audioUrls = [], passthroughAudioParts = []
  for (const m of tail) {
    const t = textOf(m.content)
    if (t && t.trim()) textParts.push(t)
    for (const u of imageUrlsOf(m.content)) imageUrls.push(u)
    const { nativeUrls, extraInputParts } = splitAudioForCodex(audioPartsOf(m.content))
    audioUrls.push(...nativeUrls)
    passthroughAudioParts.push(...extraInputParts)
  }
  return { text: textParts.join("\n"), imageUrls, audioUrls, passthroughAudioParts }
}

// Non-live tool results: role:"tool" rows that do NOT belong to a currently parked RPC in the
// bridge (e.g. Magpie restarted, the codex process crashed, TTL expired, or Magpie routed this
// leg to a different relay key's account). Enables stateless native thread reconstruction.
export function findNonLiveToolResults(messages, reg) {
  const out = []
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.role !== "tool") continue
    const id = String(m.tool_call_id ?? m.toolCallId ?? "")
    if (!id || out.some((o) => o.id === id)) continue
    const live = reg && typeof reg.findPending === "function" ? reg.findPending(id) : null
    if (!live) out.push({ id, contentText: textOf(m.content) })
  }
  return out
}
