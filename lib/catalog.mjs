// Codex model catalog: probing `codex debug models --bundled`, per-model spec resolution and
// model shape. No model-name tables live here.
//
// Measured on codex 0.180.0: model capabilities like `tool_mode: "code_mode_only"`,
// `use_responses_lite: true` (tools nested in an `additional_tools` developer item) and
// `apply_patch_tool_type` come from codex's bundled model catalog, not from config keys. The
// catalog file shipped to app-server (`model_catalog_json`) is a cleaned copy of the binary's
// bundled catalog: tool_mode removed, use_responses_lite=false, no search / patch built-ins.
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { toSpawnInvocation } from "./runner.mjs"
import { normalizeEffortWord } from "./request-policy.mjs"

const probeCache = new Map() // binary|version|baseDir -> catalog file path | null
const catalogCache = new Map() // catalog file path -> Map<slug, record> | null

function cleanCatalogModels(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : []
  return list.map((m) => {
    const c = { ...m }
    delete c.tool_mode
    c.use_responses_lite = false
    c.apply_patch_tool_type = null
    c.supports_search_tool = false
    c.experimental_supported_tools = []
    // Do NOT set deferred_message_user_tools=false: measured on 0.180.0 that ENABLES the built-in
    // message_user tool in wire tools[]. Leaving it absent keeps message_user out of tools[].
    delete c.deferred_message_user_tools
    return c
  })
}

export function catalogForBinary({ binary, version, baseDir, timeoutMs = 20000 }) {
  if (!binary || !baseDir) return null
  // Only probe genuine `codex` binaries (version X.Y.Z). Fake fixtures report e.g. "0.180.0-fake".
  if (!/^\d+\.\d+\.\d+$/.test(String(version || ""))) return null
  const key = `${binary}|${version}|${baseDir}`
  if (probeCache.has(key)) return probeCache.get(key)
  const fp = path.join(baseDir, `model-catalog-${String(version).replace(/[^A-Za-z0-9._-]/g, "_")}.json`)
  // Reuse a catalog written by an earlier host process (re-spawning `codex debug models --bundled`
  // costs ~0.7–1.5 s on the first request). Validate before trusting; rebuild on any error.
  try {
    const have = JSON.parse(readFileSync(fp, "utf8"))
    if (Array.isArray(have?.models) && have.models.length) { probeCache.set(key, fp); return fp }
  } catch {}
  let out = null
  try {
    mkdirSync(baseDir, { recursive: true })
    const inv = toSpawnInvocation(binary, ["debug", "models", "--bundled"])
    const r = spawnSync(inv.cmd, inv.argv, {
      cwd: baseDir, encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      ...(inv.verbatim ? { windowsVerbatimArguments: true } : {}),
    })
    const models = cleanCatalogModels(JSON.parse(String(r.stdout || "")))
    if (models.length) {
      writeFileSync(fp, JSON.stringify({ models }), "utf8")
      out = fp
    }
  } catch { out = null }
  probeCache.set(key, out)
  return out
}

function effortList(raw) {
  const out = []
  for (const item of Array.isArray(raw) ? raw : []) {
    const w = normalizeEffortWord(typeof item === "string" ? item : item?.effort)
    if (w && !out.includes(w)) out.push(w)
  }
  return out.length ? out : null
}

function tierList(raw) {
  const out = []
  for (const t of Array.isArray(raw) ? raw : []) {
    const id = typeof t === "string" ? t : t?.id
    if (typeof id === "string" && id && !out.includes(id)) out.push(id)
  }
  return out.length ? out : null
}

// Parsed catalog records, cached per file path. Each record keeps only what the bridge uses.
function readCatalog(catalogFile) {
  if (!catalogFile) return null
  if (catalogCache.has(catalogFile)) return catalogCache.get(catalogFile)
  let map = null
  try {
    const parsed = JSON.parse(readFileSync(catalogFile, "utf8"))
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : []
    map = new Map()
    for (const m of list) {
      if (!m || typeof m.slug !== "string" || !m.slug) continue
      const cw = Number(m.context_window)
      map.set(m.slug, {
        id: m.slug,
        name: typeof m.display_name === "string" && m.display_name ? m.display_name : null,
        context: Number.isFinite(cw) && cw > 0 ? Math.round(cw) : null,
        inputModalities: Array.isArray(m.input_modalities) && m.input_modalities.length ? m.input_modalities.filter((x) => typeof x === "string") : null,
        efforts: effortList(m.supported_reasoning_levels),
        serviceTiers: tierList(m.service_tiers),
        visibility: typeof m.visibility === "string" ? m.visibility : null,
        baseInstructions: typeof m.base_instructions === "string" && m.base_instructions.trim() ? m.base_instructions : null,
      })
    }
  } catch { map = null }
  catalogCache.set(catalogFile, map)
  return map
}

// Slugs the binary catalog lists for users (hidden entries stay resolvable, never advertised).
export function catalogSlugs(catalogFile) {
  const map = readCatalog(catalogFile)
  if (!map) return []
  return [...map.values()].filter((r) => r.visibility !== "hide").map((r) => r.id)
}

export function rowInputModalities(row) {
  if (!row || typeof row !== "object") return null
  if (Array.isArray(row.input_modalities) && row.input_modalities.length) return row.input_modalities.filter((x) => typeof x === "string")
  if (Array.isArray(row.modalities?.input) && row.modalities.input.length) return row.modalities.input.filter((x) => typeof x === "string")
  const ci = row.capabilities?.input
  if (ci && typeof ci === "object" && Object.keys(ci).length) {
    const out = []
    for (const k of ["text", "image", "audio", "video", "pdf"]) if (ci[k] === true) out.push(k)
    return out.length ? out : null
  }
  return null
}

export function effortsFromCatalogRow(row) {
  const raw = row?.supported_reasoning_levels ?? row?.supportedReasoningEfforts ?? row?.supported_reasoning_efforts ?? null
  if (!Array.isArray(raw)) return null
  const out = []
  for (const item of raw) {
    const w = normalizeEffortWord(typeof item === "string" ? item : item?.effort ?? item?.reasoningEffort ?? item?.id)
    if (w && !out.includes(w)) out.push(w)
  }
  return out.length ? out : null
}

export function isNonChatModelRow(id, row) {
  // Protocol/endpoint filters only: Anthropic-only Claude on xingchi and non-chat families.
  if (/^(claude-|gpt-image|dall-e)/i.test(id)) return true
  if (/tts|whisper|transcribe|embedding|embed-|moderation|rerank/i.test(id)) return true
  const mods = rowInputModalities(row)
  if (mods && !mods.includes("text")) return true
  const type = String(row?.type || row?.object || "").toLowerCase()
  if (type === "image" || type === "audio" || type === "embedding" || type === "video") return true
  return false
}

// Effective model spec: defaults <- binary catalog record <- live relay /models row.
export function resolveSpec(id, { row = null, catalogFile = null } = {}) {
  const key = String(id || "")
  const rec = readCatalog(catalogFile)?.get(key) ?? null
  const spec = { name: key, context: 128000, output: 32768, inputModalities: ["text", "image"], efforts: [], serviceTiers: [], capInput: null }
  if (rec) {
    if (rec.name) spec.name = rec.name
    if (rec.context) spec.context = rec.context
    if (rec.inputModalities?.length) spec.inputModalities = rec.inputModalities
    if (rec.efforts?.length) spec.efforts = rec.efforts
    if (rec.serviceTiers?.length) spec.serviceTiers = rec.serviceTiers
  }
  if (row && typeof row === "object") {
    const mods = rowInputModalities(row)
    if (mods?.length) spec.inputModalities = mods
    const levels = effortsFromCatalogRow(row)
    if (levels?.length) spec.efforts = levels
    if (typeof row.name === "string" && row.name.trim()) spec.name = row.name.trim()
    const cw = Number(row.context_window)
    if (Number.isFinite(cw) && cw > 0) spec.context = Math.round(cw)
    if (row.capabilities?.input && typeof row.capabilities.input === "object") spec.capInput = row.capabilities.input
  }
  return spec
}

// Bridge-level capabilities: image/audio follow the model's input modalities. Files (PDF, text, …)
// are not parsed by the bridge — the model gets a notice and inspects them with its own tools.
function modalitiesForSpec(spec = {}) {
  const capInput = spec.capInput && typeof spec.capInput === "object" ? spec.capInput : {}
  const mods = Array.isArray(spec.inputModalities) ? spec.inputModalities : ["text", "image"]
  const hasImage = capInput.image !== undefined ? !!capInput.image : mods.includes("image")
  const hasAudio = capInput.audio !== undefined ? !!capInput.audio : mods.includes("audio")
  const hasVideo = capInput.video !== undefined ? !!capInput.video : false
  const input = ["text"]
  if (hasImage) input.push("image")
  if (hasAudio) input.push("audio")
  if (hasVideo) input.push("video")
  return {
    modalities: { input, output: ["text"] },
    capabilities: { input: { text: true, image: hasImage, audio: hasAudio, video: hasVideo }, output: { text: true, audio: false } },
  }
}

export function modelShape(id, spec = {}, { toolCall = false } = {}) {
  const s = spec || {}
  const variants = {}
  for (const e of Array.isArray(s.efforts) ? s.efforts : []) variants[e] = {}
  return {
    id,
    name: s.name ?? id,
    limit: { context: s.context ?? 128000, output: s.output ?? 32768 },
    reasoning: true,
    tool_call: toolCall,
    ...modalitiesForSpec(s),
    attachment: true,
    ...(Array.isArray(s.serviceTiers) && s.serviceTiers.length ? { serviceTiers: s.serviceTiers } : {}),
    ...(Object.keys(variants).length ? { variants } : {}),
  }
}

// One model's parsed catalog record (null when the file or slug is absent).
export function catalogRecord(catalogFile, model) {
  return readCatalog(catalogFile)?.get(String(model || "")) ?? null
}
