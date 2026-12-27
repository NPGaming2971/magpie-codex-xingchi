// Chat Completions prompt flattening for the one-shot `codex exec` transport (T2):
// system first, labeled transcript, last user message verbatim-last. Images are NOT flattened
// into prose — buildPrompt returns them for the caller to
// pass as `codex exec -i` files; audio entries are returned for native/passthrough attachment.
// Measured on codex 0.180.0: input text up to 1,048,576 chars reaches the relay unchanged; above
// that codex rejects locally with input_too_large before any HTTP call. Keep per-message and total
// caps high enough not to amputate real history, and safely below codex's hard ceiling.
const PER_MSG_CAP = 980000
const TOTAL_CAP = 1000000
export const CODEX_INPUT_LIMIT = 1048576

function clip(s, n) {
  if (s.length <= n) return s
  return s.slice(0, n) + "\n…[truncated]"
}

// normalized ({system, rows} from normalizeMessages) -> one transcript string. Single-user-message
// requests pass through verbatim. Also returns the image parts found (in row order) for the caller
// to materialize as files passed to `codex exec -i`, and audio entries for native/passthrough attachment.
export function buildPrompt({ system = [], rows = [] } = {}, { maxImages = 16 } = {}) {
  const sys = []
  const convo = []
  const images = []
  const audios = []
  let hasTool = false
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r) continue
    for (const u of r.images || []) {
      if (images.length < maxImages) images.push({ url: u, detail: null })
    }
    for (const a of r.audios || []) audios.push(a)
    const text = clip(r.text || "", PER_MSG_CAP)
    if (r.role === "assistant" && Array.isArray(r.calls) && r.calls.length) {
      // Preserve tool calls in history (used when re-anchoring a fresh thread to avoid xingchi's
      // 100-model-turn cap on long tool chains): an assistant turn with empty content + tool_calls
      // must not vanish, leaving orphan "Tool result:" lines.
      const calls = r.calls.map((c) => `${c.name}(${c.arguments})`).join(", ")
      const line = text ? `${text}\n[assistant called tools: ${calls}]` : `[assistant called tools: ${calls}]`
      convo.push({ role: "assistant", text: clip(line, PER_MSG_CAP) })
    } else if (r.role === "user" || r.role === "assistant") {
      if (text.length) convo.push({ role: r.role, text })
    } else if (r.role === "tool") {
      hasTool = true
      if (text.trim()) convo.push({ role: "tool", text })
    }
  }
  for (const s of Array.isArray(system) ? system : []) {
    const t = clip(String(s ?? ""), PER_MSG_CAP)
    if (t.trim()) sys.push(t)
  }
  // Fast path: exactly one user message, no system, no tool rows => verbatim (already clipped to
  // PER_MSG_CAP, so it can never exceed CODEX_INPUT_LIMIT).
  if (convo.length === 1 && convo[0].role === "user" && !sys.length && !hasTool) {
    return { prompt: convo[0].text, dropped: 0, images, audios }
  }
  const lines = []
  if (sys.length) lines.push("# Instructions from the system\n" + sys.join("\n\n"))
  // Last user turn is the live request; everything before it is transcript context.
  let lastIdx = -1
  for (let i = convo.length - 1; i >= 0; i--) if (convo[i].role === "user") { lastIdx = i; break }
  const history = lastIdx > 0 ? convo.slice(0, lastIdx) : []
  const finalAsk = lastIdx >= 0 ? convo[lastIdx] : null
  const tail = lastIdx >= 0 ? convo.slice(lastIdx + 1) : convo.slice()
  const histLine = (h) => `${h.role === "user" ? "User" : h.role === "assistant" ? "Assistant" : "Tool result"}: ${h.text}`
  const tailLine = (t) => t.role === "tool" ? `Tool result: ${t.text}` : t.role === "user" ? `User: ${t.text}` : `(previous assistant turn continued) ${t.text}`
  if (history.length) lines.push("# Conversation so far\n" + history.map(histLine).join("\n\n"))
  if (finalAsk) lines.push(history.length ? "# Current request\n" + finalAsk.text : finalAsk.text)
  for (const t of tail) lines.push(tailLine(t))
  let out = lines.filter(Boolean).join("\n\n")
  let dropped = 0
  if (out.length > TOTAL_CAP) {
    // Preserve system instructions (head), current request, and the MOST RECENT history/tail —
    // dropping oldest turns first, never the newest turns the model is actively reasoning about.
    const askText = finalAsk ? (history.length ? "# Current request\n" + finalAsk.text : finalAsk.text) : ""
    const tailText = tail.map(tailLine).join("\n\n")
    const sysText = sys.length ? "# Instructions from the system\n" + sys.join("\n\n").slice(0, 150000) : ""
    const fixedLen = sysText.length + askText.length + tailText.length + 120
    const roomForHistory = Math.max(0, TOTAL_CAP - fixedLen)
    const histText = history.length ? "# Conversation so far (oldest turns elided)\n" + history.map(histLine).join("\n\n") : ""
    const histKept = histText.length > roomForHistory ? histText.slice(histText.length - roomForHistory) : histText
    out = [sysText, histKept, tail.length ? tailText : askText].filter((s) => s && s.trim()).join("\n\n")
    if (tail.length && askText) out = out ? out + "\n\n" + askText : askText
    if (out.length > TOTAL_CAP) out = out.slice(out.length - TOTAL_CAP)
    dropped = 1
  }
  if (!out.trim()) out = audios.length ? "Please respond to the attached audio." : "Please respond."
  return { prompt: out, dropped, images, audios }
}
