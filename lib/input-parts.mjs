// Codex wire input parts: one translation from Chat text and attachments (images, audio) to the
// shapes codex accepts — turn/steer input items, dynamic-tool result content, and the native
// Responses content injected or appended on the /responses wire.
//
// Audio rule (measured on codex 0.180.0 loopback): codex passes wav, mpeg, mp4, ogg and webm
// through untouched; anything else (flac, aac, opus, wma) it replaces with a "format is not
// supported" note, so those bypass codex's filter and ride the loopback /responses body as native
// `input_audio` items instead, behind one label.
import { randomBytes } from "node:crypto"
import { writeFileSync } from "node:fs"
import path from "node:path"

// Per-message attachment caps, shared by both transports.
export const MAX_IMAGE_PARTS = 16
export const MAX_AUDIO_PARTS = 16
// Decoded image bytes accepted when a data URL is materialized to a file for codex.
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024
// Data-URL string length accepted for inline tool-result media.
const MAX_IMAGE_URL_CHARS = 12 * 1024 * 1024
const MAX_AUDIO_URL_CHARS = 32 * 1024 * 1024

const NATIVE_AUDIO_MIMES = new Set(["audio/wav", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/webm"])

export function isNativeAudioMime(mime) {
  return NATIVE_AUDIO_MIMES.has(String(mime || "").split(";")[0].trim().toLowerCase())
}

export function isNativeAudioUrl(url) {
  const m = /^data:([^;,]+);base64,/i.exec(String(url || ""))
  return !!m && isNativeAudioMime(m[1])
}

function passthroughAudioLabel(mime = "") {
  const sub = String(mime || "").split("/")[1] || ""
  return { type: "input_text", text: `[Original${sub ? " " + sub.toUpperCase() : ""} audio clip attached as native input_audio below]` }
}

function passthroughAudioParts(url, mimeHint = "") {
  const mime = mimeHint || (/^data:([^;,]+)/i.exec(String(url || "")) || [])[1] || ""
  return [passthroughAudioLabel(mime), { type: "input_audio", audio_url: url }]
}

// Split audio entries (media.audioPartsOf) into codex-native URLs (passed as native audio input)
// and passthrough Responses content items (attached verbatim on the /responses body).
export function splitAudioForCodex(audios, { allowRemoteNative = false } = {}) {
  const nativeUrls = [], extraInputParts = []
  for (const a of Array.isArray(audios) ? audios : []) {
    if (!a) continue
    if (isNativeAudioMime(a.mime) && a.dataUrl) nativeUrls.push(a.dataUrl)
    else if (isNativeAudioMime(a.mime) && a.url && /^data:audio\//i.test(a.url)) nativeUrls.push(a.url)
    else if (isNativeAudioMime(a.mime) && a.url && allowRemoteNative && /^https:\/\//i.test(a.url)) nativeUrls.push(a.url)
    else if (a.dataUrl || a.url) extraInputParts.push(...passthroughAudioParts(a.dataUrl || a.url, a.mime))
  }
  return { nativeUrls, extraInputParts }
}

// Every audio entry as a verbatim Responses input_audio item (T2: exec stdin is plain text, so
// all audio rides the /responses body).
export function passthroughAudioItems(audios) {
  const items = []
  for (const a of (Array.isArray(audios) ? audios : []).slice(0, MAX_AUDIO_PARTS)) {
    const u = a?.dataUrl || a?.url
    if (u) items.push({ type: "input_audio", audio_url: u })
  }
  return items
}

// Responses user-message content from text, image data URLs and native audio, capped per message.
export function responsesContent({ text = "", imageUrls = [], audioUrls = [] } = {}) {
  const content = []
  if (text) content.push({ type: "input_text", text: String(text) })
  for (const u of (imageUrls || []).slice(0, MAX_IMAGE_PARTS)) content.push({ type: "input_image", image_url: u })
  for (const u of (audioUrls || []).slice(0, MAX_AUDIO_PARTS)) content.push({ type: "input_audio", audio_url: u })
  return content
}

// Replayed history message content: text (or a placeholder naming the attachment), image data
// URLs and native audio. Passthrough audio only makes the message non-empty; it is not attached.
export function injectMessageContent({ text, dataUrls = [], audios = [] } = {}) {
  const { nativeUrls, extraInputParts } = splitAudioForCodex(audios || [])
  const label = text || (dataUrls?.length ? "[image]" : "") || (nativeUrls.length || extraInputParts.length ? "[audio]" : "")
  if (!label) return null
  return responsesContent({ text: label, imageUrls: dataUrls, audioUrls: nativeUrls })
}

// Normalized plain user content -> turn/start input parts (the intermediate shape codexInput
// consumes): text, image_url parts (data URLs first, then unfetched remote refs), native audio.
export function turnInputParts({ text, images = [], dataUrls = [], audios = [] } = {}) {
  const parts = [], passthrough = []
  if (text && text.trim()) parts.push({ type: "text", text })
  for (const d of (dataUrls || []).slice(0, MAX_IMAGE_PARTS)) parts.push({ type: "image_url", url: d })
  for (const raw of (images || []).slice(0, MAX_IMAGE_PARTS)) {
    if (!String(raw).startsWith("data:") && !(dataUrls || []).includes(raw)) parts.push({ type: "image_url", url: raw })
  }
  const { nativeUrls, extraInputParts } = splitAudioForCodex(audios || [], { allowRemoteNative: true })
  for (const au of nativeUrls.slice(0, MAX_AUDIO_PARTS)) parts.push({ type: "audio", url: au })
  passthrough.push(...extraInputParts)
  return { parts, passthrough }
}

// data: URL image -> file under dir, for turn input that needs file-backed images.
function writeImageDataUrl(url, dir) {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(String(url || ""))
  if (!m || !dir) return null
  try {
    const buf = Buffer.from(m[2], "base64")
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) return null
    const ext = String(m[1]).split("/")[1].replace(/[^a-z0-9]/g, "") || "png"
    const fp = path.join(dir, `turn-img-${randomBytes(5).toString("hex")}.${ext}`)
    writeFileSync(fp, buf)
    return fp
  } catch { return null }
}

// Turn input: a string or a part list -> codex UserInput items. `image_url` data URLs are
// materialized to localImage files under dir; `image` parts are already-resolved data URLs passed
// inline; non-native audio is returned as passthrough parts for the loopback proxy.
export function codexInput(prompt, { dir } = {}) {
  const input = [], passthrough = []
  if (typeof prompt === "string") {
    if (prompt.length) input.push({ type: "text", text: prompt })
    return { input, passthrough }
  }
  for (const p of Array.isArray(prompt) ? prompt : []) {
    if (!p || typeof p !== "object") continue
    if (p.type === "text" && p.text) input.push({ type: "text", text: String(p.text) })
    else if (p.type === "image" && p.url) input.push({ type: "image", url: String(p.url) })
    else if (p.type === "image_url" && p.url) {
      const file = writeImageDataUrl(p.url, dir)
      if (file) input.push({ type: "localImage", path: file })
    } else if (p.type === "localImage" && p.path) input.push({ type: "localImage", path: String(p.path) })
    else if (p.type === "audio" && p.url) {
      const raw = String(p.url)
      if (isNativeAudioUrl(raw)) input.push({ type: "audio", url: raw })
      else passthrough.push(...passthroughAudioParts(raw))
    } else if (p.type === "localAudio" && p.path) input.push({ type: "localAudio", path: String(p.path) })
  }
  return { input, passthrough }
}

// Trailing user content Magpie appends after tool results -> turn/steer input.
export function steerInput({ text, imageUrls = [], audioUrls = [], notices = [] } = {}, { dir } = {}) {
  const parts = []
  if (text) parts.push({ type: "text", text: String(text) })
  for (const u of (imageUrls || []).slice(0, MAX_IMAGE_PARTS)) parts.push({ type: "image", url: String(u) })
  const note = (Array.isArray(notices) ? notices : []).filter(Boolean).join("\n")
  if (note) parts.push({ type: "text", text: note })
  for (const u of (audioUrls || []).slice(0, MAX_AUDIO_PARTS)) parts.push({ type: "audio", url: String(u) })
  return codexInput(parts, { dir })
}

// Dynamic-tool result content items (item/tool/call answer) from text and resolved media.
export function toolResultContent({ text, imageUrls = [], audioUrls = [] } = {}) {
  const items = [{ type: "inputText", text: String(text ?? "") }]
  for (const u of (imageUrls || []).slice(0, MAX_IMAGE_PARTS)) {
    if (typeof u === "string" && /^data:image\/[a-z0-9.+-]+;base64,/i.test(u) && u.length <= MAX_IMAGE_URL_CHARS) items.push({ type: "inputImage", imageUrl: u })
  }
  for (const u of (audioUrls || []).slice(0, MAX_AUDIO_PARTS)) {
    if (typeof u === "string" && isNativeAudioUrl(u) && u.length <= MAX_AUDIO_URL_CHARS) items.push({ type: "inputAudio", audioUrl: u })
  }
  return items
}
