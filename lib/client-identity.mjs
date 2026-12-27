// Harness-identity scrubber for SYSTEM/DEVELOPER prompts.
//
// Why: xingchi (and Codex-whitelisting relays on the same fork) reject requests whose system /
// instructions / developer block carries another harness's self-identification sentence, even when
// the User-Agent and originator are genuine codex. The identity sentence only names the calling
// harness, not the task.
//
// Rule:
// - Applied ONLY to role:"system" / role:"developer" text (never user prompts, assistant text or
//   tool outputs — code/discussions mentioning a harness stay verbatim).
// - Every line is scanned (no head window). A line's leading "You are …" / "You're …" sentence
//   (≤ 300 chars) is removed when it is an identity sentence:
//     * it names a known harness/product — "You are Claude Code, Anthropic's CLI for Claude.",
//       "You are an AI agent running in OpenCode, a coding agent harness.",
//       "You are a personal assistant running inside OpenClaw."; or
//     * it starts with a proper name — "You are Qoder.", "You are Amp.", "You are Z.ai Code.",
//       "You are Claude Code, …".
//   Article-led generic instructions ("You are an agent working with the user toward their goals,
//   using your own judgment along the way.", "You are a deeply pragmatic, effective software
//   engineer.") carry no harness name and are kept.
// - Instructions after the sentence on the same line are kept.
// - opts.patterns: extra literal sentences/lines to remove (array or newline-separated string).
// - Modes: "strip" (default) removes identity sentences and keeps the remaining instructions;
//   "skip" drops the whole system/developer prompt (returns ""); "keep" passes through untouched.
// - opts.log(label) is called once per removal kind (callers dedupe).

const MAX_SENTENCE = 300

// Distinctive harness/product names. Checked only against a line's leading "You are …" sentence.
const HARNESS_NAME_RE = /\b(?:claude(?:\s+code)?|anthropic|opencode|open\s*code|omp|pi|t3\s*code|codex|cursor|cline|roo(?:\s*code)?|kilo(?:\s*code)?|windsurf|cascade|aider|gemini(?:\s+cli)?|qwen(?:\s*code)?|crush|goose|github\s+copilot|copilot|kiro|opencoder|factory\s+droid|junie|augment(?:\s+code)?|trae|antigravity|devin|emergent|grok|qoder|amp|sourcegraph|replit|z\.ai|zcode|hackerai|minimax|openclaw|hermes|mimo(?:code)?|lovable|bolt|warp|deepseek|kimi|moonshot|zed|manus|same\.dev|cognition)\b/i

const SENTENCE_RE = /^[ \t]*(?:You are|You're)\b[^\n]*?(?:\.(?=\s|$)|\n|$)/

// "You are <ProperName>…": the token after "You are" (optionally "the") is a name — a capitalized
// word with a lowercase letter (Claude, Qoder, Z.ai, HackerAI, GitHub) or a letter+digit name
// (v0). Articles ("a"/"an"), lowercase verbs ("You are expected …") and all-caps directives
// ("You are NOT …") do not qualify.
function properNameSentence(sentence) {
  const m = /^(?:You are|You're)[ \t]+(?:the[ \t]+)?([^\s,.;:!?]+)/.exec(sentence)
  if (!m) return false
  const tok = m[1]
  return (/^[A-Z]/.test(tok) && /[a-z]/.test(tok)) || /^[a-z]+\d/.test(tok)
}

function isIdentitySentence(sentence) {
  if (sentence.length > MAX_SENTENCE) return false
  return HARNESS_NAME_RE.test(sentence) || properNameSentence(sentence)
}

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
    const m = SENTENCE_RE.exec(rest)
    if (!m) break
    const sentence = m[0].trim()
    if (!isIdentitySentence(sentence)) break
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
  for (let i = 0; i < lines.length; i++) lines[i] = stripLeadingIdentity(lines[i], log)
  return lines.join("\n").trim()
}
