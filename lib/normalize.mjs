// Chat Completions messages -> one normalized request: identity-stripped system/developer
// prompts and role rows carrying text, image URLs, resolved image data URLs, audio entries and
// tool calls. Identity strip, remote-image resolution and "not attached" notices happen here once
// per request; both renderers (buildPrompt for exec, buildReplayPlan for app-server) consume it.
import { stripHarnessIdentity } from "./client-identity.mjs"
import { imageUrlsOf, imageNotAttachedNotice } from "./images.mjs"
import { filePartToText, audioPartsOf } from "./media.mjs"

// textOf extracts readable text + generic attachment notices for file/document/video parts.
// Audio parts are NOT dropped here into lossy prose: callers collect them natively via audioPartsOf.
export function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return content == null ? "" : String(content)
  const parts = []
  for (const p of content) {
    if (!p || typeof p !== "object") { if (p) parts.push(String(p)); continue }
    if (p.type === "text" && typeof p.text === "string") parts.push(p.text)
    else if (p.type === "text_part" && typeof p.text === "string") parts.push(p.text)
    else if (p.type === "input_text" && typeof p.text === "string") parts.push(p.text)
    else if (p.type === "output_text" && typeof p.text === "string") parts.push(p.text)
    else if (p.type === "refusal") parts.push(typeof p.refusal === "string" ? p.refusal : "")
    else if (p.type === "image_url" || p.type === "image" || p.type === "input_image") parts.push("[image]")
    else if (p.type === "file" || p.type === "input_file" || p.type === "document" || p.type === "video" || p.type === "video_url" || p.type === "input_video") {
      const ft = filePartToText(p)
      if (ft) parts.push(ft)
    }
  }
  return parts.filter(Boolean).join("\n")
}

export function normalizeMessages(messages, { identity = null, remoteDataUrls = null, remoteFailures = null } = {}) {
  const system = []
  const rows = []
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role || "user")
    if (role === "system" || role === "developer") {
      const text = stripHarnessIdentity(textOf(m.content), identity || {})
      if (text) system.push(text)
      continue
    }
    if (role !== "user" && role !== "assistant" && role !== "tool" && role !== "function") continue
    const images = imageUrlsOf(m.content)
    const dataUrls = []
    const notices = []
    const seen = new Set()
    for (const u of images) {
      if (u.startsWith("data:")) { dataUrls.push(u); continue }
      if (remoteDataUrls instanceof Map && remoteDataUrls.has(u)) { dataUrls.push(remoteDataUrls.get(u)); continue }
      // Remote images that were not fetched: say so explicitly instead of leaving a bare "[image]".
      if (seen.has(u)) continue
      seen.add(u)
      notices.push(imageNotAttachedNotice(u, remoteFailures instanceof Map ? remoteFailures.get(u) : null))
    }
    const baseText = textOf(m.content)
    const text = notices.length ? [baseText, ...notices].filter(Boolean).join("\n") : baseText
    const audios = audioPartsOf(m.content)
    if (role === "user") { rows.push({ role: "user", text, images, dataUrls, audios }); continue }
    if (role === "assistant") {
      const calls = []
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        if (!tc || typeof tc !== "object") continue
        const id = String(tc.id ?? tc.tool_call_id ?? "").trim()
        const name = String(tc.function?.name ?? tc.name ?? "").trim()
        if (!id || !name) continue
        let args = tc.function?.arguments ?? tc.arguments ?? "{}"
        if (typeof args !== "string") { try { args = JSON.stringify(args ?? {}) } catch { args = "{}" } }
        if (!args.trim()) args = "{}"
        calls.push({ id, name, arguments: args })
      }
      rows.push({ role: "assistant", text, images, dataUrls, audios, calls })
      continue
    }
    rows.push({
      role: "tool",
      callId: String(m.tool_call_id ?? m.toolCallId ?? "").trim(),
      text: text || (dataUrls.length ? "[image result]" : "") || (audios.length ? "[audio result]" : ""),
      images, dataUrls, audios,
    })
  }
  return { system, rows }
}
