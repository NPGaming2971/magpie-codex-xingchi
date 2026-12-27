// Harness-identity scrubber for SYSTEM/DEVELOPER prompts.
//
// Why: xingchi (and Codex-whitelisting relays on the same fork) reject requests whose system /
// instructions / developer block carries another harness's self-identification sentence, even when
// the User-Agent and originator are genuine codex. The identity sentence only names the calling
// harness, not the task.
//
// Rule (structural, no harness names):
// - Applied ONLY to role:"system" / role:"developer" text (never user prompts, assistant text or
//   tool outputs — code/discussions mentioning a harness stay verbatim).
// - Inside the first HEAD chars, a line starting with "You are …" / "You're …" whose first sentence
//   contains a comma is treated as an identity sentence ("You are <name>, <appositive>.") and
//   removed. Instructions after the sentence on the same line are kept. Sentences without a comma
//   ("You are an interactive agent that helps …") are left alone.
// - opts.patterns: extra literal sentences/lines to remove (array or newline-separated string).
// - Modes: "strip" (default) removes identity sentences and keeps the remaining instructions;
//   "skip" drops the whole system/developer prompt (returns ""); "keep" passes through untouched.
// - opts.log(label) is called once per removal kind (callers dedupe).

const HEAD = 4000
const MAX_SENTENCE = 300

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function removeLiteral(out, s) {
  // Whole line when the literal stands alone; otherwise strip the leading phrase.
  const fullLineRe = new RegExp("(^|\\n)[ \\t]*" + escapeRe(s) + "(?=[ \\t]*(?:\\n|$))", "g")
  let next = out.replace(fullLineRe, "$1")
  if (next.startsWith(s)) {
    next = next.slice(s.length).replace(/^[ \t]*(?:\r?\n)+/, "").replace(/^[ \t]+/, "")
  }
  return next
}

function normalizePatterns(patterns) {
  const out = []
  if (Array.isArray(patterns)) {
    for (const p of patterns) if (typeof p === "string" && p.trim()) out.push(p.trim())
  } else if (typeof patterns === "string") {
    for (const line of patterns.split(/\r?\n/)) if (line.trim()) out.push(line.trim())
  }
  return out.sort((a, b) => b.length - a.length)
}

function stripLeadingIdentity(line, log) {
  let rest = line
  for (let i = 0; i < 8; i++) {
    const m = /^[ \t]*(?:You are|You're)\b[^\n]*?(?:\.(?=\s|$)|\n|$)/.exec(rest)
    if (!m) break
    const sentence = m[0].trim()
    if (sentence.length > MAX_SENTENCE || !sentence.includes(",")) break
    log?.("identity-sentence")
    rest = rest.slice(m[0].length).replace(/^[ \t]+/, "")
    if (!rest) return ""
  }
  return rest
}

export function stripHarnessIdentity(text, opts = {}) {
  if (typeof text !== "string" || !text) return text
  const mode = String(opts?.mode || "strip").trim().toLowerCase()
  if (mode === "keep") return text
  const log = typeof opts?.log === "function" ? opts.log : null
  if (mode === "skip") {
    if (text.trim()) log?.("skip: harness system prompt dropped")
    return ""
  }
  let out = text
  for (const s of normalizePatterns(opts?.patterns)) {
    const next = removeLiteral(out, s)
    if (next !== out) { out = next; log?.("custom-pattern") }
  }
  const lines = out.split("\n")
  let offset = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (offset < HEAD) lines[i] = stripLeadingIdentity(line, log)
    offset += line.length + 1
  }
  return lines.join("\n").trim()
}
