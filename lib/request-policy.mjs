// Request policy: one pure mapping from a Chat Completions request and its context (header
// effort, model efforts, plugin options, tool-name map) to every knob the transports apply.
// - effort: the x-magpie-effort header wins over body aliases (reasoning_effort, reasoningEffort,
//   reasoning.effort, effort); off/none/disabled -> minimal; persistent runs codex at max and puts
//   reasoning.effort="persistent" on the wire only when the model lists it.
// - reasoning summary: body aliases override the plugin option, then "auto"; "none" means no
//   thread config value, and an explicit per-request value also rides the wire override.
// - verbosity: body.verbosity overrides the plugin option, whitelisted low/medium/high.
// - sampling: temperature, top_p, max_output_tokens, tool_choice (name mapped), parallel_tool_calls.
// - service tier: body.service_tier, ignoring "default".

export function normalizeEffortWord(raw) {
  if (typeof raw !== "string") return null
  const e = raw.trim().toLowerCase()
  if (!e) return null
  if (e === "off" || e === "none" || e === "disabled") return "minimal"
  return ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"].includes(e) ? e : null
}

export function pickRequestedEffort(headerEffort, body) {
  const h = normalizeEffortWord(headerEffort)
  if (h) return h
  for (const c of [
    body?.reasoning_effort,
    body?.reasoningEffort,
    typeof body?.reasoning === "string" ? body.reasoning : body?.reasoning?.effort,
    body?.effort,
  ]) {
    const e = normalizeEffortWord(c)
    if (e) return e
  }
  return null
}

// modelEfforts: effort words the model supports (from the binary catalog or a live /models row).
export function resolveEffort(requested, modelEfforts = []) {
  const req = normalizeEffortWord(requested)
  if (!req) return { codexEffort: null, wireReasoningEffort: null }
  if (req === "persistent") {
    const permitsPersistent = Array.isArray(modelEfforts) && modelEfforts.includes("persistent")
    return { codexEffort: "max", wireReasoningEffort: permitsPersistent ? "persistent" : null }
  }
  return { codexEffort: req, wireReasoningEffort: null }
}

function normReasoningSummary(v) {
  const s = String(v ?? "").trim().toLowerCase()
  return ["auto", "concise", "detailed", "none"].includes(s) ? s : null
}

function bodyReasoningSummary(body) {
  if (!body || typeof body !== "object") return null
  for (const c of [body.reasoning_summary, body.reasoningSummary, body.reasoning?.summary]) {
    const v = normReasoningSummary(c)
    if (v) return v
  }
  return null
}

function verbosityOf(body, option) {
  const bv = typeof body?.verbosity === "string" ? body.verbosity.trim().toLowerCase() : ""
  const ov = String(option ?? "").trim().toLowerCase()
  const v = bv || ov
  return ["low", "medium", "high"].includes(v) ? v : null
}

export function toResponsesToolChoice(tc, toolNameMap = null) {
  if (tc == null) return undefined
  if (typeof tc === "string") return ["auto", "none", "required"].includes(tc) ? tc : undefined
  if (typeof tc === "object") {
    if (tc.type === "function" && typeof (tc.name ?? tc.function?.name) === "string") {
      const rawName = String(tc.name ?? tc.function.name)
      const mapped = toolNameMap && typeof toolNameMap === "object" ? toolNameMap[rawName] : undefined
      return { type: "function", name: mapped != null ? String(mapped) : rawName }
    }
    if (typeof tc.type === "string") return { type: tc.type }
  }
  return undefined
}

export function samplingOverrides(body = {}, toolNameMap = null) {
  const out = {}
  if (Number.isFinite(Number(body.temperature)) && body.temperature !== null && body.temperature !== "") out.temperature = Number(body.temperature)
  if (Number.isFinite(Number(body.top_p)) && body.top_p !== null && body.top_p !== "") out.top_p = Number(body.top_p)
  const mt = body.max_completion_tokens ?? body.max_tokens
  if (Number.isFinite(Number(mt)) && Number(mt) > 0 && mt !== null) out.max_output_tokens = Math.round(Number(mt))
  const tc = toResponsesToolChoice(body.tool_choice, toolNameMap)
  if (tc !== undefined) out.tool_choice = tc
  if (typeof body.parallel_tool_calls === "boolean") out.parallel_tool_calls = body.parallel_tool_calls
  return Object.keys(out).length ? out : null
}

export function requestPolicy({ body = {}, headerEffort = null, modelEfforts = [], options = {}, toolNameMap = null } = {}) {
  const effortPlan = resolveEffort(pickRequestedEffort(headerEffort, body), modelEfforts)
  const rawTier = typeof body.service_tier === "string" ? body.service_tier.trim() : ""
  const serviceTier = rawTier && rawTier !== "default" ? rawTier : null
  const explicitSummary = bodyReasoningSummary(body)
  const summary = explicitSummary ?? normReasoningSummary(options.reasoningSummary ?? "auto") ?? "auto"
  const verbosity = verbosityOf(body, options.verbosity)
  const overrides = { ...(samplingOverrides(body, toolNameMap) || {}) }
  if (verbosity) overrides.verbosity = verbosity
  if (explicitSummary) overrides.reasoning_summary = explicitSummary
  if (effortPlan.wireReasoningEffort) overrides.reasoning_effort = effortPlan.wireReasoningEffort
  return {
    effort: effortPlan.codexEffort,
    wireEffort: effortPlan.wireReasoningEffort,
    serviceTier,
    reasoningSummary: summary === "none" ? null : summary,
    verbosity,
    overrides: Object.keys(overrides).length ? overrides : null,
  }
}
