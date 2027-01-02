// Magpie provider plugin: xingchi models served through a real OpenAI Codex CLI process.
// Two transports behind one request router, one shared Chat Completions responder:
// - app-server (default): one pooled `codex app-server --stdio` per relay key, ephemeral threads,
//   relay-side tools via dynamicTools, live deltas, parked tool-call continuation across requests.
// - exec (fallback): one `codex exec --json` per request, used when app-server is off, the binary
//   is older than the app-server floor, or a tool-less request fails the app-server handshake.
// Entry exports ONLY the plugin function (every exported function is treated as a plugin).
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { catalogForBinary, catalogSlugs, isNonChatModelRow, modelShape, resolveSpec } from "./lib/catalog.mjs"
import { requestPolicy } from "./lib/request-policy.mjs"
import { brief, errHeaders, jsonError } from "./lib/failure.mjs"
import { installCodexBinary, installHint, resolveBinary, CODEX_NPM_VERSION } from "./lib/install.mjs"
import { createLanes } from "./lib/lanes.mjs"
import { normalizeTools } from "./lib/appserver.mjs"
import { createExecTransport } from "./lib/exec-transport.mjs"
import { createT3Transport } from "./lib/t3-transport.mjs"
import { createNodeFetch, resolveNodeTransport } from "./lib/node-transport.mjs"
import { findContinuationIn, findNonLiveToolResults } from "./lib/continuation.mjs"

const pkg = createRequire(import.meta.url)("./package.json")
const DEFAULTS = pkg.magpie?.options ?? {}
const NAME = pkg.magpie?.name || "Xingchi via Codex CLI"
const ID = "xingchi-codex"
const NPM = "@ai-sdk/openai-compatible" // => Chat Completions wire
const VIRTUAL_API = "codexxingchi://local/v1"
const DEFAULT_RELAY = "https://api.xingchiapi.com/v1"
const UA_FALLBACK = `codex_cli_rs/${CODEX_NPM_VERSION}`

function errWith(msg, signIn) {
  const e = new Error(msg)
  if (signIn) e.signIn = signIn
  return e
}

function relayBase(raw) {
  const s = String(raw || DEFAULT_RELAY).trim().replace(/\/+$/, "")
  return s || DEFAULT_RELAY
}
function panelBase(relay) {
  try {
    const u = new URL(relay)
    return `${u.protocol}//${u.hostname.replace(/^api\./, "")}`
  } catch { return "https://xingchiapi.com" }
}

// ---------- plugin ----------
export async function CodexXingchiPlugin(input = {}, options = {}) {
  const magpie = input.magpie
  const fetchImpl = (typeof input?.fetch === "function" ? input.fetch : typeof options?.fetch === "function" ? options.fetch : globalThis.fetch).bind(globalThis)
  // Magpie's host calls fn(input, p.options): `magpie plugin options <spec> <json>` values land in
  // plugins.json `options` and arrive here in the SECOND argument (p.options). That is the canonical
  // option store (supports strings and numbers, not just booleans).
  // input.magpie.option() is a boolean-only UI switch reader: it returns `false` for undeclared keys,
  // and magpie.options() coerces non-boolean values to the switch's `default` (false) — so it must
  // never mask plugins.json options. Only use magpie.option as a fallback when options[key] is unset.
  const opt = (key) => {
    const hasExplicit = options && Object.prototype.hasOwnProperty.call(options, key)
    const explicit = hasExplicit ? options[key] : undefined
    if (explicit !== undefined && explicit !== null && explicit !== "") return explicit
    try {
      if (typeof magpie?.options === "function") {
        const all = magpie.options(ID)
        // Only `true` is authoritative: the host coerces every non-boolean value to the switch
        // default (false), so a `false` here is indistinguishable from "unset" and must not mask
        // the default when the saved option is an empty string such as nodeTransport: "".
        if (all && Object.prototype.hasOwnProperty.call(all, key) && all[key] === true) return true
      }
      const v = magpie?.option?.(ID, key)
      if (typeof v === "string" && v !== "") return v
      if (typeof v === "number") return v
      if (typeof v === "boolean" && v === true) return true // never accept false (undeclared-key sentinel)
    } catch {}
    return hasExplicit ? explicit : undefined
  }
  // Numeric options default from package.json `magpie.options` (single source of truth).
  const optNum = (key, lo, hi, { allowZero = false } = {}) => {
    const raw = opt(key)
    const v = Number(raw)
    const dflt = Number(DEFAULTS[key])
    const fallback = Number.isFinite(dflt) ? Math.min(hi, Math.max(lo, Math.round(dflt))) : lo
    const ok = raw !== undefined && raw !== null && raw !== "" && Number.isFinite(v) && (allowZero ? v >= 0 : v > 0)
    return ok ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback
  }
  const homeOverride = () => String(opt("codexHome") || "").trim()
  // Self-contained data root inside Magpie's own config directory (`input.directory`) so nothing
  // depends on container-specific paths or touches the OS temp root for installs.
  const baseDir = homeOverride()
    || (input.directory ? path.join(input.directory, "data", "magpie-codex-xingchi") : path.join(os.homedir?.() || os.tmpdir(), ".magpie-codex-xingchi"))
  const homeDir = path.join(baseDir, "home")
  const codexHomeDir = path.join(baseDir, "codex-home")
  const catalogDir = path.join(baseDir, "catalog")

  const optBool = (v) => v === true || ["1", "true", "yes", "on"].includes(String(v ?? "").trim().toLowerCase())
  const t3Enabled = () => { const v = opt("t3"); return v === undefined || v === null || v === "" ? true : optBool(v) }
  const timeoutMs = optNum("timeoutSeconds", 30, 3600) * 1000
  const gateMs = optNum("gateMs", 1, 180000)
  const maxConcurrent = optNum("maxConcurrent", 1, 10)
  const maxQueueMs = optNum("maxQueueMs", 0, 180000, { allowZero: true })
  const contTtlMs = optNum("contTtlSeconds", 1, 3600) * 1000
  const processIdleMs = optNum("processIdleSeconds", 30, 86400) * 1000
  const replayTurns = optNum("replayTurns", 1, 40)
  const maxReplayFc = optNum("maxReplayFc", 1, 80)
  const maxRelayTurns = optNum("maxRelayTurns", 1, 95)
  // Outer codex sampling-loop retry budget (0 = off, the default): one budget covers both
  // pre-stream status errors and mid-stream drops, so 0 keeps every rejected request at exactly
  // one upstream request (see lib/codex-home.mjs and docs/architecture.md).
  const streamMaxRetries = optNum("streamMaxRetries", 0, 100, { allowZero: true })
  const extraArgs = String(opt("extraArgs") || "").trim() ? String(opt("extraArgs")).trim().split(/\s+/) : []

  // Harness identity scrubber options for SYSTEM/DEVELOPER text (see lib/client-identity.mjs).
  // identityStrip: "strip" (default, remove identity sentences + keep instructions) |
  //                "skip" (drop the harness system prompt entirely) | "keep" (no stripping).
  const identityStripMode = () => {
    const raw = String(opt("identityStrip") ?? "strip").trim().toLowerCase()
    return ["strip", "skip", "keep"].includes(raw) ? raw : "strip"
  }
  const identityPatterns = () => {
    const raw = opt("identityStripPatterns")
    if (raw === undefined || raw === null || raw === "") return []
    if (Array.isArray(raw)) return raw.filter((x) => typeof x === "string" && x.trim())
    const s = String(raw).trim()
    if (s.startsWith("[")) {
      try { const a = JSON.parse(s); if (Array.isArray(a)) return a.filter((x) => typeof x === "string" && x.trim()) } catch {}
    }
    return s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
  }
  const identityLogged = new Set()
  const identityOpts = () => ({
    mode: identityStripMode(),
    patterns: identityPatterns(),
    log: (label) => {
      const k = String(label || "")
      if (!k || identityLogged.has(k)) return
      identityLogged.add(k)
      try { console.error("[codex-xingchi] identity strip:", k) } catch {}
    },
  })

  // Concurrency is tracked per relay key as running model legs. A lane is owned by an opaque
  // token (the running leg's owner); parked turns hold no lane, so one conversation waiting for a
  // slow tool never blocks other conversations on the same key.
  const lanes = createLanes({ cap: () => maxConcurrent, maxQueueMs: () => maxQueueMs })

  // Resolved binary cache: { ck, at, r }. One request consults binary() several times (ua, catalog,
  // version gate, cfg hash, spawn), and each uncached call spawns `codex --version` synchronously.
  // An explicit path that does not resolve is never cached.
  let binCache = null
  const binary = () => {
    const force = String(opt("binary") || "").trim()
    if (binCache && binCache.ck === force && Date.now() - binCache.at < 3600000) return binCache.r
    const r = resolveBinary({ option: force, baseDir })
    if (!force || (r && r.binary)) binCache = { ck: force, at: Date.now(), r }
    return r
  }

  // The binary's bundled model catalog (disk-cached under baseDir/catalog); null without a real
  // X.Y.Z codex binary. Never spawns codex for a model listing once cached on disk.
  const catalogFileNow = () => {
    try {
      const b = binary()
      if (!b?.binary) return null
      if (!/^\d+\.\d+\.\d+$/.test(String(b.version || ""))) return null
      return catalogForBinary({ binary: b.binary, version: b.version, baseDir: catalogDir })
    } catch { return null }
  }
  // Live relay /models rows learned from provider.models, keyed by model id. Row fields override
  // the binary catalog; unknown ids fall back to generic defaults (128k context / 32768 output).
  const learnedRows = new Map()
  const specForModel = (model) => {
    const id = String(model || "")
    return resolveSpec(id, { row: learnedRows.get(id) ?? null, catalogFile: catalogFileNow() })
  }
  const contextWindowFor = (model) => specForModel(model).context

  // Self-contained codex auto-install from official @openai/codex npm platform tarballs.
  let installPromise = null
  let installFailedAt = 0
  const autoInstallEnabled = () => {
    const raw = opt("autoInstallCodex")
    if (raw === undefined || raw === null || raw === "") return process.env.CODEX_PLUGIN_NO_AUTO_INSTALL !== "1"
    return optBool(raw)
  }
  async function ensureBinaryInstalled({ forceInstall = false } = {}) {
    const b = binary()
    if (b.binary && !forceInstall) return b
    if (!autoInstallEnabled() && !forceInstall) return b
    if (installPromise) return installPromise
    if (!forceInstall && Date.now() - installFailedAt < 10 * 60 * 1000) return b
    installPromise = (async () => {
      try {
        mkdirSync(path.join(baseDir, "install"), { recursive: true })
        const exe = await installCodexBinary({ baseDir, version: CODEX_NPM_VERSION, fetchImpl })
        const r = resolveBinary({ option: exe, baseDir })
        binCache = { ck: String(opt("binary") || "").trim(), at: Date.now(), r }
        return r
      } catch (e) {
        installFailedAt = Date.now()
        try { console.error("[codex-xingchi] codex auto-install failed:", brief(e?.message || e)) } catch {}
        return { binary: null, version: null, installError: brief(e?.message || e) }
      } finally {
        installPromise = null
      }
    })()
    return installPromise
  }
  const uaFor = () => {
    const b = binary()
    return b.version ? `codex_cli_rs/${b.version}` : UA_FALLBACK
  }
  async function relayFetch(url, init = {}, signal) {
    return await fetchImpl(url, {
      ...init,
      headers: { Accept: "application/json", "User-Agent": uaFor(), ...(init.headers || {}) },
      signal: signal ?? AbortSignal.timeout(15000),
    })
  }

  // Relay hop (codex -> loopback proxy -> relay) fetch. When enabled, a Node child performs the
  // upstream request so the relay sees Node's TLS fingerprint instead of Bun's (xingchi 403
  // client_tls_fingerprint_mismatch). Everything else (images, /models, /usage, codex install)
  // keeps the host fetchImpl.
  const nodeTransport = resolveNodeTransport({ option: opt("nodeTransport"), siteDefault: "auto" })
  if (nodeTransport.warn) {
    try { console.error(`[codex-xingchi] node relay transport unavailable (${nodeTransport.reason}); relay requests use the host fetch`) } catch {}
  }
  const relayFetchImpl = nodeTransport.enabled
    ? createNodeFetch(nodeTransport.nodePath, nodeTransport.mode === "auto" ? { fallbackFetch: fetchImpl } : {})
    : fetchImpl

  const t3 = createT3Transport({
    baseDir, homeDir, lanes, fetchImpl, relayFetchImpl, binary, uaFor, identityOpts, contextWindowFor, t3Enabled,
    maxConcurrent, timeoutMs, gateMs, contTtlMs, processIdleMs, replayTurns, maxReplayFc, maxRelayTurns, streamMaxRetries,
  })
  const exec = createExecTransport({
    baseDir, homeDir, codexHomeDir, lanes, fetchImpl, relayFetchImpl, binary, uaFor, identityOpts, contextWindowFor,
    extraArgs, timeoutMs, gateMs, maxConcurrent, streamMaxRetries,
  })

  // ---------- request handler (loader.fetch seam) ----------
  async function handleRequest({ key, relay, reqUrl, init = {} }) {
    // Host may pass a string, URL or Request.
    const url = typeof reqUrl === "string" ? reqUrl : reqUrl instanceof URL ? reqUrl.href : String(reqUrl?.url ?? "")
    const method = String(init.method || (typeof Request !== "undefined" && reqUrl instanceof Request ? reqUrl.method : "GET") || "GET").toUpperCase()
    if (method === "GET" && /\/models\b/.test(url)) {
      const data = [...new Set([...catalogSlugs(catalogFileNow()), ...learnedRows.keys()])].map((id) => ({
        id, object: "model", owned_by: ID, ...modelShape(id, specForModel(id), { toolCall: false }).modalities,
      }))
      return new Response(JSON.stringify({ object: "list", data }), {
        status: 200, headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" },
      })
    }
    if (!/\/chat\/completions\b/.test(url)) {
      return jsonError(404, `xingchi-codex serves /chat/completions only (got ${brief(url)})`)
    }
    if (!key) return jsonError(401, "No relay key on this account.", { signIn: "expired" })

    let body
    try {
      const raw = init.body
      if (typeof raw === "string") body = JSON.parse(raw)
      else if (raw instanceof Uint8Array || ArrayBuffer.isView(raw)) body = JSON.parse(new TextDecoder().decode(raw))
      else if (raw instanceof ArrayBuffer) body = JSON.parse(new TextDecoder().decode(new Uint8Array(raw)))
      else if (raw && typeof raw === "object") body = raw
      else if (typeof Request !== "undefined" && reqUrl instanceof Request) body = await reqUrl.json()
      else body = {}
    } catch { return jsonError(400, "Request body is not valid JSON.") }
    const model = String(body.model || "").trim()
    if (!model) return jsonError(400, "Missing model.")
    const wantStream = body.stream === true

    const acct = createHash("sha256").update(String(key)).digest("hex").slice(0, 16)
    const cont = findContinuationIn(t3, body.messages ?? [])
    const signal = init.signal ?? (typeof Request !== "undefined" && reqUrl instanceof Request ? reqUrl.signal : null) ?? null
    let headerEffort = null
    try {
      const h = new Headers(typeof reqUrl === "object" && reqUrl?.headers ? reqUrl.headers : undefined)
      if (init.headers) for (const [k, v] of new Headers(init.headers)) h.set(k, v)
      headerEffort = h.get("x-magpie-effort")
    } catch {}
    const tools = normalizeTools(body.tools ?? [])
    const policy = requestPolicy({
      body, headerEffort, modelEfforts: specForModel(model).efforts,
      options: { reasoningSummary: opt("reasoningSummary"), verbosity: opt("verbosity") },
      toolNameMap: tools.origToWire,
    })

    let b = binary()
    if (!b.binary) b = await ensureBinaryInstalled()
    if (!b.binary) {
      const extra = b.installError ? ` Auto-install failed: ${b.installError}` : ""
      return jsonError(503, `Codex CLI not found on this host. ${installHint()}${extra}`, { headers: { ...errHeaders(503), "x-magpie-no-retry": "true" } })
    }

    const t3Usable = t3.usable(acct)
    const req = { key, acct, relay, body, model, tools: tools.tools, wireToName: tools.wireToName, origToWire: tools.origToWire, policy, wantStream, signal }

    if (cont.length) {
      const turns = [...new Set(cont.map((c) => c.turn))]
      if (turns.length === 1 && t3Usable) return await t3.serveContinuation(cont, req)
      return await t3.recover({ ...req, cid: cont[0].turn.id })
    }
    // Stateless native replay recovery: tool results with NO live parked RPC on THIS key
    // (crash / TTL / Magpie restart / cross-key failover / replayed history).
    if (t3Usable && findNonLiveToolResults(body.messages ?? [], t3).length) {
      return await t3.recover(req)
    }
    if (tools.tools.length && !t3Usable) {
      return jsonError(400, `Model "${model}" does not support tool calls on this bridge (one-shot text transport; declare the tool-capable xingchi provider for tools).`, { headers: { "x-magpie-no-retry": "true" } })
    }
    // ---- T3 path: tools and text requests use app-server when t3=true ----
    if (t3Usable && (tools.tools.length || t3Enabled())) {
      // null = app-server handshake failed and the request has no tools -> fall through to exec.
      const r3 = await t3.serveFresh(req)
      if (r3) return r3
    }
    return await exec.serve(req)
  }

  return {
    async config(cfg) {
      cfg.provider ??= {}
      const prev = cfg.provider[ID] ?? {}
      // With t3 on, harnesses may send tools (dispatch rides dynamicTools); the version floor is
      // enforced per-request (400 pre-200 when versionOk fails), not in the shape.
      const toolCallNow = t3Enabled()
      const cf = catalogFileNow()
      const shapeFor = (id) => ({ ...modelShape(id, specForModel(id), { toolCall: toolCallNow }), api: { npm: NPM, url: VIRTUAL_API } })
      const allIds = [...new Set([...catalogSlugs(cf), ...Object.keys(prev.models || {}), ...learnedRows.keys()])]
      const models = Object.fromEntries(allIds.map((id) => [id, shapeFor(id)]))
      // Preserve user edits on pre-existing model entries (name/limit/etc.), but never serve a
      // stale tool_call/modalities/capabilities/variants cached before a catalog refresh or a t3 toggle.
      const mergedModels = Object.keys(prev.models ?? {}).length
        ? Object.fromEntries(Object.entries(prev.models).map(([id, m]) => {
          const { tool_call: _tc, modalities: _mo, capabilities: _ca, variants: _va, ...userRest } = m ?? {}
          const s = modelShape(id, specForModel(id), { toolCall: toolCallNow })
          return [id, { ...s, ...userRest, api: { npm: NPM, url: VIRTUAL_API }, tool_call: toolCallNow, modalities: s.modalities, capabilities: s.capabilities }]
        }))
        : models
      cfg.provider[ID] = {
        ...prev,
        name: prev.name || NAME,
        npm: prev.npm || NPM,
        api: prev.api || VIRTUAL_API,
        models: mergedModels,
      }
    },

    auth: {
      provider: ID,
      maxConcurrency: maxConcurrent,
      methods: [{
        type: "api",
        label: "Xingchi relay API key (sk-…)",
        placeholder: "sk-…",
        prompts: [
          { type: "password", key: "apiKey", message: "Xingchi relay API key", placeholder: "sk-…" },
          { type: "text", key: "baseUrl", message: "Relay base URL (optional)", placeholder: DEFAULT_RELAY },
        ],
        async authorize(inputs = {}) {
          const key = String(inputs.apiKey ?? "").trim()
          if (!key) return { type: "failed", error: "Relay API key is required." }
          const relay = relayBase(inputs.baseUrl || opt("baseUrl"))
          let status = 0
          try {
            const res = await relayFetch(`${relay}/models`, { method: "GET", headers: { Authorization: `Bearer ${key}` } }, AbortSignal.timeout(15000))
            status = res.status
          } catch (e) {
            return { type: "failed", error: `Cannot reach ${relay}: ${brief(e?.message || e)}` }
          }
          if (status === 401 || status === 403) return { type: "failed", error: `The xingchi relay refused this key (HTTP ${status}).` }
          // Stable accountId = key fingerprint. Without it Magpie cannot hold several sign-ins
          // side by side (deployed convention: accountId=email; relay keys have no email).
          return { type: "success", key, accountId: `key-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`, metadata: { baseUrl: relay, validatedWith: `models:${status}` } }
        },
      }],

      async loader(getAuth) {
        const auth = await getAuth()
        const key = String(auth?.key || "").trim()
        const relay = relayBase(auth?.metadata?.baseUrl || opt("baseUrl"))
        return {
          baseURL: VIRTUAL_API,
          apiKey: key || "codex-xingchi-unused",
          fetch: (reqUrl, init = {}) => handleRequest({ key, relay, reqUrl, init }),
        }
      },

      // New API wallet readout — direct HTTP, never spawns codex.
      async usage(getAuth) {
        const auth = await getAuth()
        const key = String(auth?.key || "").trim()
        if (!key) return { error: "Not signed in.", windows: [] }
        const relay = relayBase(auth?.metadata?.baseUrl || opt("baseUrl"))
        // Primary: the xingchi gateway /usage:
        // { balance, remaining, unit, mode, planName, quota{limit,used,remaining,unit}, usage{today,total}, daily_usage[] }.
        // Only needs the relay key we already hold. Falls back to New-API /api/usage/token/ (quota units).
        try {
          const res = await relayFetch(`${relay}/usage`, { method: "GET", headers: { Authorization: `Bearer ${key}`, "user-agent": uaFor() } }, AbortSignal.timeout(12000))
          if (res.status === 401) return { error: "Relay key rejected.", signIn: "expired", windows: [] }
          if (res.ok) {
            const u = await res.json().catch(() => null)
            if (u && (u.balance != null || u.quota || u.usage)) {
              const unit = typeof u.unit === "string" ? u.unit : typeof u.quota?.unit === "string" ? u.quota.unit : "USD"
              const balance = Number(u.balance ?? u.quota?.remaining)
              const quota = u.quota ?? {}
              const limit = Number(quota.limit), usedQ = Number(quota.used)
              let spent = Number(u.usage?.total?.actual_cost ?? u.usage?.total?.cost)
              if (!Number.isFinite(spent) && Array.isArray(u.daily_usage)) spent = u.daily_usage.reduce((a, d) => a + (Number(d?.actual_cost ?? d?.cost) || 0), 0)
              const out = { user: "Xingchi relay", plan: u.planName ?? u.mode ?? null, windows: [] }
              if (Number.isFinite(limit) && limit > 0 && Number.isFinite(usedQ)) {
                const pct = (usedQ / limit) * 100
                out.windows.push({ name: "额度", used: pct, amount: usedQ, limit, unit, display: `${usedQ.toFixed(2)} / ${limit.toFixed(2)} ${unit} · 剩余 ${(100 - pct).toFixed(1)}%` })
              } else if (Number.isFinite(spent) && Number.isFinite(balance) && spent + balance > 0) {
                // Wallet mode: granted = balance + spent, so the window's 剩余 equals the balance curve.
                const granted = balance + spent, pct = (spent / granted) * 100
                out.windows.push({ name: "额度", used: pct, amount: spent, limit: granted, unit, display: `${spent.toFixed(2)} / ${granted.toFixed(2)} ${unit} · 剩余 ${(100 - pct).toFixed(1)}%` })
              }
              const today = u.usage?.today ?? {}
              const todayCost = Number(today.actual_cost ?? today.cost)
              if (Number.isFinite(todayCost) && todayCost > 0) {
                const bits = [`${todayCost.toFixed(2)} ${unit}`]
                if (Number.isFinite(Number(today.requests)) && Number(today.requests) > 0) bits.push(`${Number(today.requests)} 次请求`)
                if (Number.isFinite(Number(today.total_tokens)) && Number(today.total_tokens) > 0) bits.push(`${Number(today.total_tokens)} tokens`)
                out.windows.push({ name: "今日消费", display: bits.join(" · "), aside: true })
              }
              const shown = Number.isFinite(balance) ? balance : Number(u.remaining)
              if (Number.isFinite(shown)) out.balance = `${shown.toFixed(2)} ${unit}`
              if (out.balance || out.windows.length) return out
            }
          }
        } catch {}
        // Fallback: New-API style console (older/other deployments), quota in µunits.
        try {
          const res = await relayFetch(`${relay}/api/usage/token/`, { method: "GET", headers: { Authorization: `Bearer ${key}` } }, AbortSignal.timeout(12000))
          if (res.status === 401) return { error: "Relay key rejected.", signIn: "expired", windows: [] }
          if (!res.ok) return { error: `Usage lookup failed (HTTP ${res.status}).`, windows: [] }
          const j = await res.json().catch(() => null)
          const data = j?.data ?? j
          let perUnit = 500000
          try {
            const st = await relayFetch(`${panelBase(relay)}/api/status`, {}, AbortSignal.timeout(8000))
            const sj = st.ok ? await st.json().catch(() => null) : null
            const q = Number(sj?.data?.quota_per_unit)
            if (Number.isFinite(q) && q > 0) perUnit = q
          } catch {}
          const out = { user: "Xingchi relay", windows: [] }
          const avail = Number(data?.total_available)
          if (Number.isFinite(avail)) out.balance = `$${(avail / perUnit).toFixed(2)}`
          const used = Number(data?.used_quota)
          if (Number.isFinite(used)) out.windows.push({ name: "Total spent", display: `$${(used / perUnit).toFixed(2)}`, aside: true })
          if (!out.balance && !out.windows.length) out.error = "Usage response was unexpected."
          return out
        } catch (e) {
          return { error: `Usage lookup failed: ${brief(e?.message || e)}`, windows: [] }
        }
      },
    },

    // Contract: provider.models(provider, { auth, signal }) — once per account, in its scope.
    // Direct relay GET (no codex spawn — read-only hooks must not launch the heavy backend).
    provider: {
      id: ID,
      models: async (provider, ctx = {}) => {
        const auth = ctx.auth
        const key = String(auth?.key || "").trim()
        const relay = relayBase(auth?.metadata?.baseUrl || opt("baseUrl"))
        const toolCallNow = t3Enabled()
        const cf = catalogFileNow()
        const shapeForRow = (id, row) => {
          if (row && typeof row === "object") learnedRows.set(id, row)
          const base = modelShape(id, resolveSpec(id, { row, catalogFile: cf }), { toolCall: toolCallNow })
          const { tool_call: _staleTc, modalities: _staleMod, capabilities: _staleCap, variants: _staleVa, ...userRest } = provider?.models?.[id] ?? {}
          return { ...base, ...userRest }
        }
        const declaredIds = [...new Set([...catalogSlugs(cf), ...Object.keys(provider?.models || {})])]
        const declared = Object.fromEntries(declaredIds.map((id) => [id, shapeForRow(id, null)]))
        if (!key) return { ...declared }
        try {
          const res = await relayFetch(`${relay}/models`, { method: "GET", headers: { Authorization: `Bearer ${key}` } }, ctx.signal ?? AbortSignal.timeout(15000))
          if (res.status === 401) throw errWith("Relay key rejected.", "expired")
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const j = await res.json().catch(() => null)
          const rows = Array.isArray(j?.data) ? j.data : []
          // Filter non-chat models and Claude subscription models (Claude is refused by xingchi on
          // this wire); modality gating itself is metadata-driven, no slug regexes.
          const byId = new Map(rows.map((r) => [String(r?.id || ""), r]))
          const ids = rows.map((r) => r?.id).filter((x) => typeof x === "string" && x && !isNonChatModelRow(x, byId.get(x)))
          if (!ids.length) throw new Error("empty catalog")
          return Object.fromEntries(ids.map((id) => [id, shapeForRow(id, byId.get(id))]))
        } catch (e) {
          const list = { ...declared }
          list[Symbol.for("magpie.fellBack")] = true
          list[Symbol.for("magpie.fellBackWhy")] = `Live xingchi catalog unavailable (${brief(e?.message || e)}); showing the local model list.`
          return list
        }
      },
    },

    close() { try { t3.close() } catch {} },
  }
}
