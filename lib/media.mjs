// Media extraction for Chat Completions content: audio, and generic notices for file/document/video parts.
//
// Design rule (user directive): NOTHING is silently dropped. Audio is extracted as entries the
// caller can attach natively or verbatim via the loopback /responses rewriter (see input-parts).
// The bridge does not parse file contents (PDF, text, …): every other attachment becomes a short
// notice naming it, and the model inspects it with its tools.

// Audio mime aliases collapse onto the canonical name (codex drops some aliases, e.g. audio/x-m4a,
// unless normalized). Formats without a canonical alias keep their own mime.
const AUDIO_MIME_ALIASES = {
  "audio/wav": "audio/wav", "audio/wave": "audio/wav", "audio/x-wav": "audio/wav", "audio/vnd.wave": "audio/wav",
  "audio/mp3": "audio/mpeg", "audio/mpeg": "audio/mpeg", "audio/x-mpeg": "audio/mpeg", "audio/mpga": "audio/mpeg",
  "audio/mp4": "audio/mp4", "audio/m4a": "audio/mp4", "audio/x-m4a": "audio/mp4",
  "audio/ogg": "audio/ogg", "application/ogg": "audio/ogg",
  "audio/webm": "audio/webm",
}
const AUDIO_FMT_TO_MIME = {
  wav: "audio/wav", wave: "audio/wav", mp3: "audio/mpeg", mpeg: "audio/mpeg",
  m4a: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", oga: "audio/ogg",
  opus: "audio/opus", webm: "audio/webm", flac: "audio/flac",
}

export function normalizeAudioMime(rawMime, fmtHint = "") {
  const clean = String(rawMime || "").split(";")[0].trim().toLowerCase()
  if (clean && AUDIO_MIME_ALIASES[clean]) return { mime: AUDIO_MIME_ALIASES[clean] }
  if (clean && clean.startsWith("audio/")) return { mime: clean }
  const fh = String(fmtHint || "").split(";")[0].trim().toLowerCase().replace(/^audio\//, "")
  if (fh && AUDIO_FMT_TO_MIME[fh]) return { mime: AUDIO_FMT_TO_MIME[fh] }
  if (clean && clean.includes("flac")) return { mime: "audio/flac" }
  return { mime: "audio/wav" }
}

function toAudioEntry({ rawData, mime, fmt, url, source }) {
  let mimeFromData = null, b64 = null
  if (typeof rawData === "string" && rawData) {
    const m = /^data:([^;,]*)(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(rawData)
    if (m) { mimeFromData = m[1] || null; b64 = m[2].replace(/\s+/g, "") }
    else if (/^data:/i.test(rawData)) return null // non-base64 data URL: not raw audio bytes
    else if (/^[A-Za-z0-9+/=\s]+$/.test(rawData) && rawData.replace(/\s+/g, "").length >= 16) b64 = rawData.replace(/\s+/g, "")
  }
  if (b64) {
    const n = normalizeAudioMime(mimeFromData || mime || (/;base64,/i.test(String(rawData)) ? String(rawData).slice(5).split(";")[0] : ""), fmt)
    const dataUrl = `data:${n.mime};base64,${b64}`
    return { kind: "data", mime: n.mime, dataUrl, url: dataUrl, source: source || "user" }
  }
  if (typeof url === "string" && url) {
    const n = normalizeAudioMime(mime || (url.startsWith("data:") ? url.slice(5).split(";")[0] : ""), fmt)
    if (url.startsWith("data:")) {
      // parse embedded base64 to normalize mime
      const r = toAudioEntry({ rawData: url, mime, fmt, source })
      return r
    }
    return { kind: "url", mime: n.mime, url, dataUrl: null, source: source || "user" }
  }
  return null
}

// Extract every audio part shape used by OpenAI Chat, Codex Responses, Anthropic, MCP and Gemini.
export function audioPartsOf(content, { maxItems = 32, source = "user" } = {}) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const p of content) {
    if (!p || typeof p !== "object" || out.length >= maxItems) continue
    const t = String(p.type || "")
    let e = null
    if (t === "input_audio") {
      const ia = p.input_audio
      if (ia && typeof ia === "object") {
        e = toAudioEntry({ rawData: ia.data, mime: ia.mime || ia.format, fmt: ia.format || p.format, url: ia.audio_url || p.audio_url || null, source })
        if (!e && ia.url) e = toAudioEntry({ url: ia.url, source })
      } else if (typeof ia === "string") {
        e = toAudioEntry({ rawData: ia, fmt: p.format, source })
      }
      if (!e && p.audio_url) e = toAudioEntry({ rawData: p.audio_url, url: p.audio_url, fmt: p.format, source })
      if (!e && p.url) e = toAudioEntry({ url: p.url, fmt: p.format, source })
      if (!e && p.data) e = toAudioEntry({ rawData: p.data, mime: p.mimeType || p.media_type || p.format, fmt: p.format, source })
    } else if (t === "audio_url" || t === "input_audio_url") {
      const au = p.audio_url ?? p.input_audio
      e = toAudioEntry({ url: typeof au === "string" ? au : au?.url, rawData: typeof au === "object" ? au?.url : null, source })
    } else if (t === "audio") {
      if (p.source && typeof p.source === "object") {
        if (p.source.type === "url" || p.source.url) e = toAudioEntry({ url: p.source.url, mime: p.source.media_type, source })
        else e = toAudioEntry({ rawData: p.source.data, mime: p.source.media_type, source })
      } else {
        e = toAudioEntry({ rawData: p.data, mime: p.mimeType || p.media_type || p.mime, fmt: p.format, url: typeof p.url === "string" ? p.url : (p.audio_url || null), source })
      }
    } else if (t === "file" && p.file && typeof p.file === "object" && typeof p.file.file_data === "string") {
      if (/^data:audio\//i.test(p.file.file_data) || /^data:application\/(ogg|octet-stream)/i.test(p.file.file_data)) {
        e = toAudioEntry({ rawData: p.file.file_data, fmt: p.filename || p.file.filename, source })
      }
    }
    if (e) out.push(e)
  }
  return out
}

// Generic metadata for an inline payload: mime (data URL header or hint) and decoded byte size.
function payloadInfo(raw, mimeHint) {
  let mime = String(mimeHint || "").split(";")[0].trim().toLowerCase()
  let bytes = 0
  if (typeof raw === "string" && raw) {
    const comma = raw.startsWith("data:") ? raw.indexOf(",") : -1
    if (comma >= 0) {
      const head = raw.slice(5, comma)
      const m = head.split(";")[0].trim().toLowerCase()
      if (m) mime = m
      const body = raw.slice(comma + 1)
      if (/;base64/i.test(head)) {
        const b64 = body.replace(/\s+/g, "")
        const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0
        bytes = Math.max(0, Math.floor((b64.length * 3) / 4) - pad)
      } else bytes = Buffer.byteLength(body, "utf8")
    } else if (/^[A-Za-z0-9+/=\s]+$/.test(raw)) {
      const b64 = raw.replace(/\s+/g, "")
      const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0
      bytes = Math.max(0, Math.floor((b64.length * 3) / 4) - pad)
    } else bytes = Buffer.byteLength(raw, "utf8")
  }
  return { mime, bytes }
}

function attachmentNotice(label, mime, bytes) {
  const meta = [mime, bytes > 0 ? `${bytes} bytes` : ""].filter(Boolean).join(", ")
  return `[Attachment: ${label}${meta ? ` (${meta})` : ""} — not inlined; use your tools to inspect it.]`
}

// Return a short notice for a non-audio, non-image file/document/video part (null if not such a part).
// The bridge never parses file contents: images pass natively as image parts ("[image]"), audio is
// collected by audioPartsOf, and everything else is named here so the model can inspect it itself.
export function filePartToText(p) {
  if (!p || typeof p !== "object") return null
  const t = String(p.type || "")
  if (t === "video_url" || t === "video" || t === "input_video") {
    const vu = typeof p.video_url === "string" ? p.video_url : (p.video_url?.url || p.url || p.video?.url || (p.source?.url ?? ""))
    return attachmentNotice(vu || "video", String(p.mimeType || p.mime_type || p.source?.media_type || "").toLowerCase(), 0)
  }
  if (t === "file" || t === "input_file") {
    const f = p.file && typeof p.file === "object" ? p.file : p
    const label = f.filename || f.name || p.filename || p.name || f.file_id || p.file_id || f.file_uri || f.fileUrl || f.url || f.file_url || "file"
    const raw = typeof f.file_data === "string" ? f.file_data : typeof f.data === "string" ? f.data : ""
    const { mime, bytes } = payloadInfo(raw, f.mimeType || f.mime_type || f.media_type || "")
    if (mime.startsWith("image/")) return "[image]"
    if (mime.startsWith("audio/")) return null
    return attachmentNotice(label, mime, bytes)
  }
  if (t === "document") {
    const s = p.source || {}
    const raw = typeof s.data === "string" ? s.data : ""
    const { mime, bytes } = payloadInfo(raw, s.media_type || "")
    if (mime.startsWith("image/")) return "[image]"
    if (mime.startsWith("audio/")) return null
    const label = p.title || p.name || p.context || s.url || s.file_id || p.file_id || "document"
    return attachmentNotice(label, mime, bytes)
  }
  return null
}
