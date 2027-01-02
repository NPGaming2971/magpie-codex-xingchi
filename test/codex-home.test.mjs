import { test } from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { fileURLToPath } from "node:url"
import {
  PROVIDER_KEY_ENV, childEnv, writeExecHome, writeAppServerHome,
  appServerRootConfigExtra, appServerThreadConfig,
  BRIDGE_BASE_INSTRUCTIONS, nativeBaseInstructionsFromCatalog,
} from "../lib/codex-home.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(here, "data", "model-catalog.fixture.json")

test("codex-home: child env carries the relay key, strips host secrets and bypasses proxies for loopback", () => {
  const e = childEnv({ homeDir: "/h", codexHome: "/c", key: "sk-test" })
  assert.equal(e.HOME, "/h")
  assert.equal(e.CODEX_HOME, "/c")
  assert.equal(e[PROVIDER_KEY_ENV], "sk-test")
  for (const k of Object.keys(e)) assert.ok(!/^MAGPIE_|^(https?|all)_proxy$/i.test(k), k)
  assert.equal(e.NO_PROXY, "127.0.0.1,localhost")
  assert.equal(e.no_proxy, "127.0.0.1,localhost")
})

test("codex-home: exec and app-server config.toml pin the provider; request and stream retries off by default", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-home-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeExecHome(path.join(dir, "t2"), { relay: "http://relay.test/v1", ua: "codex_cli_rs/0.180.0", contextWindow: 100000 })
  writeAppServerHome(path.join(dir, "t3"), { relay: "http://relay.test/v1", ua: "codex_cli_rs/0.180.0", rootExtra: appServerRootConfigExtra({ catalogFile: "C:\\data\\catalog.json" }) })
  const t2 = readFileSync(path.join(dir, "t2", "config.toml"), "utf8")
  assert.match(t2, /model_provider = "xingchi"/)
  assert.match(t2, /base_url = "http:\/\/relay\.test\/v1"/)
  assert.match(t2, /model_context_window = 100000/)
  assert.match(t2, /request_max_retries = 0/)
  assert.match(t2, /stream_max_retries = 0/)
  const t3 = readFileSync(path.join(dir, "t3", "config.toml"), "utf8")
  assert.match(t3, /model_catalog_json = "C:\/data\/catalog\.json"/)
  assert.match(t3, /request_max_retries = 0/)
  assert.match(t3, /stream_max_retries = 0/)
  assert.ok(t3.indexOf("model_providers.xingchi") < t3.indexOf("[features]"), "root keys stay above sections")
  // streamMaxRetries option: integer 0..100 reaches both writers, out-of-range values clamp
  writeExecHome(path.join(dir, "t2-opt"), { relay: "http://relay.test/v1", ua: "u", contextWindow: 100000, streamMaxRetries: 3 })
  writeAppServerHome(path.join(dir, "t3-opt"), { relay: "http://relay.test/v1", ua: "u", streamMaxRetries: 3 })
  assert.match(readFileSync(path.join(dir, "t2-opt", "config.toml"), "utf8"), /stream_max_retries = 3/)
  assert.match(readFileSync(path.join(dir, "t3-opt", "config.toml"), "utf8"), /stream_max_retries = 3/)
  writeExecHome(path.join(dir, "t2-lo"), { relay: "http://relay.test/v1", ua: "u", streamMaxRetries: -5 })
  writeExecHome(path.join(dir, "t2-hi"), { relay: "http://relay.test/v1", ua: "u", streamMaxRetries: 999 })
  writeExecHome(path.join(dir, "t2-nan"), { relay: "http://relay.test/v1", ua: "u", streamMaxRetries: "abc" })
  assert.match(readFileSync(path.join(dir, "t2-lo", "config.toml"), "utf8"), /stream_max_retries = 0/)
  assert.match(readFileSync(path.join(dir, "t2-hi", "config.toml"), "utf8"), /stream_max_retries = 100/)
  assert.match(readFileSync(path.join(dir, "t2-nan", "config.toml"), "utf8"), /stream_max_retries = 0/)
})

test("codex-home: root config text, thread config and base instructions", () => {
  assert.ok(!appServerRootConfigExtra({}).includes("model_catalog_json"))
  assert.ok(appServerRootConfigExtra({ catalogFile: "C:\\data\\model-catalog-0.180.0.json" }).includes('model_catalog_json = "C:/data/model-catalog-0.180.0.json"'))
  // App-server startup syncs the curated plugin repo into $CODEX_HOME/.tmp/plugins unless the
  // plugins feature is off; both flags must sit inside [features] (above [agents]).
  const root = appServerRootConfigExtra({})
  const features = root.slice(root.indexOf("[features]"), root.indexOf("[agents]"))
  assert.match(features, /^plugins = false$/m)
  assert.match(features, /^remote_plugin = false$/m)
  assert.deepEqual(appServerThreadConfig({}), {
    project_doc_max_bytes: 0,
    features: { multi_agent: false, shell_tool: false },
    agents: { enabled: false },
    skills: { bundled: { enabled: false }, include_instructions: false },
  })
  assert.deepEqual(appServerThreadConfig({ contextWindow: 272000.4, modelReasoningSummary: "auto", modelVerbosity: "low" }), {
    project_doc_max_bytes: 0,
    features: { multi_agent: false, shell_tool: false },
    agents: { enabled: false },
    skills: { bundled: { enabled: false }, include_instructions: false },
    model_context_window: 272000,
    model_reasoning_summary: "auto",
    model_verbosity: "low",
  })
  assert.match(BRIDGE_BASE_INSTRUCTIONS, /helpful AI assistant/)
  assert.equal(nativeBaseInstructionsFromCatalog(FIXTURE, "gpt-6.3-astra"), "You are Codex, an agent based on GPT-6.3.")
  assert.equal(nativeBaseInstructionsFromCatalog(FIXTURE, "no-such-model"), "")
  assert.equal(nativeBaseInstructionsFromCatalog(null, "gpt-6.3-astra"), "")
})
