// Codex home: the private CODEX_HOME layout, child process environment, config.toml text,
// per-thread config and base instructions for both transports.
// NOTE: no --ignore-user-config — the generated config.toml IS the routing definition.
import { mkdirSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { catalogRecord } from "./catalog.mjs"

export const PROVIDER_KEY_ENV = "XINGCHI_RELAY_KEY"

export function childEnv({ homeDir, codexHome, key }) {
  // Real temp dir: `codex app-server` runs sqlite migrations that need a writable temp path
  // (a bogus "/tmp" on Windows => SQLITE_CANTOPEN, state DB migration 23 fails, exit 1).
  const t = process.env.TMPDIR || process.env.TEMP || process.env.TMP || (process.platform === "win32" ? os.tmpdir() : "/tmp")
  const e = {
    PATH: process.env.PATH,
    HOME: homeDir,
    CODEX_HOME: codexHome,
    [PROVIDER_KEY_ENV]: key,
    LANG: "C.UTF-8",
    TMPDIR: t, TMP: t, TEMP: t,
    // The host adds HTTPS_PROXY/HTTP_PROXY to child processes when a proxy is configured; codex
    // must reach the loopback proxy directly instead of sending that hop to the proxy.
    NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
  }
  if (process.platform === "win32") {
    e.USERPROFILE = homeDir
    if (process.env.SystemRoot) e.SystemRoot = process.env.SystemRoot
    if (process.env.ComSpec) e.ComSpec = process.env.ComSpec
  }
  return e // MAGPIE_* and gateway keys deliberately absent
}

// Per-run CODEX_HOME for `codex exec`: custom provider pinned to the Responses wire with env_key
// auth and codex_cli_rs headers (no codex login needed; relay sees Bearer + our UA).
// T2 runs `codex exec`, whose default originator is `codex_exec` — xingchi blocks `codex_exec`
// with 403 client_not_allowed, so the codex_cli_rs UA/originator headers stay on the exec path.
// request_max_retries = 0: no HTTP-layer retry inside one sampling request (measured on 0.180.0:
// request_max_retries = 1 hit the relay twice for every 5xx); a pre-200 status goes straight back
// to Magpie, which owns failover.
// stream_max_retries (streamMaxRetries option, default 0): codex 0.180.0 has ONE outer sampling
// loop retry budget that covers both pre-stream status errors (401/403/404/5xx UnexpectedStatus)
// and mid-stream errors (relay response.failed, SSE EOF, idle timeout); it cannot retry 4xx
// alone. At 0 every rejected request costs exactly 1 upstream request and a pre-200 failure
// reaches Magpie's failover immediately. Raise it (1–4) only if mid-stream drops are common:
// Magpie cannot retry once HTTP 200 is committed, so codex is the only recovery there.
// contextWindow: align codex's client-side model_context_window with what the catalog advertises
// (the bundled per-slug number is 272k–500k and would auto-compact long prompts mid-turn).
export const DEFAULT_STREAM_MAX_RETRIES = 0
function streamRetries(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return DEFAULT_STREAM_MAX_RETRIES
  return Math.min(100, Math.max(0, Math.round(n)))
}
export function writeExecHome(homeDir, { relay, ua, contextWindow, streamMaxRetries } = {}) {
  mkdirSync(homeDir, { recursive: true })
  const tbl = `model_providers.xingchi = { name = "Xingchi", base_url = ${JSON.stringify(relay)}, env_key = ${JSON.stringify(PROVIDER_KEY_ENV)}, wire_api = "responses", http_headers = { "user-agent" = ${JSON.stringify(ua)}, "originator" = "codex_cli_rs" }, request_max_retries = 0, stream_max_retries = ${streamRetries(streamMaxRetries)}, stream_idle_timeout_ms = 300000 }`
  const cw = Number.isFinite(contextWindow) && contextWindow > 0 ? `model_context_window = ${Math.round(contextWindow)}\n` : ""
  writeFileSync(path.join(homeDir, "config.toml"),
    `model_provider = "xingchi"\napproval_policy = "never"\nsandbox_mode = "read-only"\nshell_environment_policy.inherit = "none"\n${cw}${tbl}\n`, "utf8")
  return homeDir
}

// Persistent CODEX_HOME for the pooled app-server (one per relay key, written once per process).
// No per-model model_context_window line: one long-lived process serves every model — the window
// goes on thread/start config instead. auth.json not needed (env_key auth).
export function writeAppServerHome(homeDir, { relay, ua, rootExtra = "", streamMaxRetries } = {}) {
  mkdirSync(path.join(homeDir, "sessions"), { recursive: true })
  // TOML: all root keys (including model_providers.xingchi) must be written ABOVE any [section]
  // header, otherwise they are parsed inside that section and codex fails to find the provider.
  const header = [
    `model_provider = "xingchi"`,
    `model_providers.xingchi = { name = "Xingchi", base_url = ${JSON.stringify(relay)}, env_key = ${JSON.stringify(PROVIDER_KEY_ENV)}, wire_api = "responses", request_max_retries = 0, stream_max_retries = ${streamRetries(streamMaxRetries)}, stream_idle_timeout_ms = 300000 }`,
    `approval_policy = "never"`,
    `sandbox_mode = "read-only"`,
    `shell_environment_policy.inherit = "none"`,
    `suppress_unstable_features_warning = true`,
    ``,
  ].join("\n")
  writeFileSync(path.join(homeDir, "config.toml"), header + String(rootExtra || "") + "\n", "utf8")
  return homeDir
}

// Root config.toml feature flags for the app-server process (verified accepted on 0.180.0).
// Root keys stay ABOVE every [section] header (TOML: after [features] every key belongs to it).
// plugins = false / remote_plugin = false: on 0.180.0 both are stable and default true, and
// app-server startup runs maybe_start_plugin_startup_tasks_for_config -> curated repo sync, which
// clones github.com/openai/plugins (~92 MB) into $CODEX_HOME/.tmp/plugins for every account home.
// This bridge exposes no codex plugins, so plugin loading and that sync are pure disk/network waste.
// (codex exec, the T2 path, never starts the sync, so writeExecHome needs no flags.)
export function appServerRootConfigExtra({ catalogFile = null } = {}) {
  return [
    ...(catalogFile ? [`model_catalog_json = ${JSON.stringify(String(catalogFile).replace(/\\/g, "/"))}`] : []),
    'web_search = "disabled"',
    "project_doc_max_bytes = 0",
    "[features]",
    "shell_tool = false",
    "tool_search = false",
    "tool_suggest = false",
    "view_image = false",
    "goals = false",
    "unified_exec = false",
    "plugins = false",
    "remote_plugin = false",
    "[agents]",
    "enabled = false",
    "[skills]",
    "include_instructions = false",
    "[skills.bundled]",
    "enabled = false",
  ].join("\n") + "\n"
}

// Per-thread `config` map sent on thread/start: keeps AGENTS.md and host skills out of the prompt.
export function appServerThreadConfig({ contextWindow, modelReasoningSummary, modelVerbosity } = {}) {
  const cfg = {
    project_doc_max_bytes: 0,
    features: { multi_agent: false, shell_tool: false },
    agents: { enabled: false },
    skills: { bundled: { enabled: false }, include_instructions: false },
  }
  if (Number.isFinite(contextWindow) && contextWindow > 0) cfg.model_context_window = Math.round(contextWindow)
  // Measured on 0.180.0: thread/start `config` (not turn/start) drives wire reasoning.summary and
  // text.verbosity, and enables item/reasoning/summaryTextDelta.
  if (modelReasoningSummary) cfg.model_reasoning_summary = String(modelReasoningSummary)
  if (modelVerbosity) cfg.model_verbosity = String(modelVerbosity)
  return cfg
}

export const BRIDGE_BASE_INSTRUCTIONS = "You are a helpful AI assistant responding through an API. Follow the user's instructions exactly. Use only the tools provided to you; never attempt to execute shell commands or edit files yourself."

// Codex's genuine per-model base prompt ("You are Codex, an agent based on GPT-6…") from the
// catalog, so isolated threads keep native base instructions instead of bridge text.
export function nativeBaseInstructionsFromCatalog(catalogFile, model) {
  return catalogRecord(catalogFile, model)?.baseInstructions || ""
}
