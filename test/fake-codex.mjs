#!/usr/bin/env node
// Fake Codex CLI for tests: same framing as `codex exec --json`.
// Scenario is chosen by a "SCENARIO:<name>" marker in the stdin prompt (the bridge always
// passes the prompt on stdin), so scenario control survives the plugin's env allowlist.
import { readFileSync } from "node:fs"
import path from "node:path"
const argv = process.argv.slice(2)
if (argv.includes("--version")) { console.log("codex-cli 0.9.9-fake"); process.exit(0) }

const modelIdx = argv.findIndex((a) => a === "-m" || a === "--model")
const model = modelIdx >= 0 ? argv[modelIdx + 1] : "unknown"

let prompt = ""
await new Promise((res) => {
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (c) => (prompt += c))
  process.stdin.on("end", res)
  if (process.stdin.readableEnded) res()
})
const scenario = (prompt.match(/SCENARIO:(\w+)/) || [])[1] || "ok"
const ev = (o) => process.stdout.write(JSON.stringify(o) + "\n")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

switch (scenario) {
  case "silent": // never emits anything (startup-timeout path)
    await sleep(30000)
    process.exit(0)
    break
  case "hang": // first event then nothing (idle-timeout / abort / busy paths)
    ev({ type: "thread.started", thread_id: "fake-hang-1" })
    await sleep(30000)
    process.exit(0)
    break
  case "slow": // content at 1.5s, completion at 2.6s (gate + busy-window test)
    ev({ type: "thread.started", thread_id: "fake-slow-1" })
    ev({ type: "turn.started" })
    await sleep(1500)
    ev({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "SLOW ANSWER" } })
    await sleep(1000)
    ev({ type: "turn.completed", usage: { input_tokens: 5, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 } })
    await sleep(100)
    process.exit(0)
    break
  case "notlogin": // measured 0.180.0 behavior: stderr only, exit 1
    process.stderr.write("Reading prompt from stdin...\nError: Not logged in. Run `codex login` or set CODEX_API_KEY.\n")
    process.exit(1)
    break
  case "fail429":
    ev({ type: "thread.started", thread_id: "fake-429" })
    ev({ type: "turn.failed", error: { message: "stream disconnected before completion: HTTP 429 Too Many Requests: rate limit exceeded, please retry later" } })
    process.exit(1)
    break
  case "fail403":
    ev({ type: "error", message: "Reconnecting... 1/1\nupstream returned 403 Forbidden: this client is not allowed (user-agent)" })
    ev({ type: "turn.failed", error: { message: "403 forbidden: client rejected" } })
    process.exit(1)
    break
  case "context":
    ev({ type: "turn.failed", error: { message: "Your input exceeds the context window (contextWindowExceeded). Please trim your prompt." } })
    process.exit(1)
    break
  case "warn": // non-fatal warning item must not kill the answer (0.180.0 reroute quirk)
    ev({ type: "thread.started", thread_id: "fake-warn" })
    ev({ type: "turn.started" })
    ev({ type: "item.completed", item: { id: "item_0", type: "error", message: "model rerouted: x -> y (fallback)", severity: "warning" } })
    ev({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "WARNED ANSWER" } })
    ev({ type: "turn.completed", usage: { input_tokens: 3, cached_input_tokens: 1, cache_write_input_tokens: 0, output_tokens: 4, reasoning_output_tokens: 1 } })
    process.exit(0)
    break
  case "big": // long answer (chunking)
    ev({ type: "thread.started", thread_id: "fake-big" })
    ev({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Z".repeat(10000) } })
    ev({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 2500, reasoning_output_tokens: 0 } })
    process.exit(0)
    break
  case "noanswer": // turn completes with usage but no message
    ev({ type: "thread.started", thread_id: "fake-empty" })
    ev({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 } })
    process.exit(0)
    break
  case "multimsg": // two agent_message items: LAST one wins (jsonl_processor rule)
    ev({ type: "thread.started", thread_id: "fake-multi" })
    ev({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "FIRST" } })
    ev({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "SECOND" } })
    ev({ type: "turn.completed", usage: { input_tokens: 2, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } })
    process.exit(0)
    break
  case "uacheck": // echo what the bridge gave us (sanity: prompt/args arrive)
    ev({ type: "thread.started", thread_id: "fake-ua" })
    ev({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: `model=${model} codexHome=${process.env.CODEX_HOME ? "set" : "unset"} key=${process.env.XINGCHI_RELAY_KEY ? "set" : "unset"} magpieEnv=${process.env.MAGPIE_ADDR ? "LEAK" : "clean"} args=${argv.length}` } })
    ev({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } })
    process.exit(0)
    break
  case "late429": // error AFTER the pre-200 gate commits → in-band error chunk
    ev({ type: "thread.started", thread_id: "fake-late" })
    await sleep(700)
    ev({ type: "turn.failed", error: { message: "HTTP 429 Too Many Requests: quota exceeded" } })
    process.exit(1)
    break
  case "laggy": // full answer + turn.completed then exit; a lingering-process guard.
    ev({ type: "thread.started", thread_id: "fake-laggy" })
    ev({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "LAGGY ANSWER" } })
    ev({ type: "turn.completed", usage: { input_tokens: 9, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 } })
    process.exit(0)
    break
  case "reroute": // measured 0.180.0: severity-NULL error item = ModelRerouted notice, turn continues
    ev({ type: "thread.started", thread_id: "fake-reroute" })
    ev({ type: "turn.started" })
    ev({ type: "item.completed", item: { id: "item_0", type: "error", message: "model rerouted: gpt-6-sol -> gpt-6.3-astra (Some(\"pool\"))" } })
    ev({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "REROUTED ANSWER" } })
    ev({ type: "turn.completed", usage: { input_tokens: 5, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 } })
    process.exit(0)
    break
  case "reconnect": // measured 0.180.0: transient error events then RECOVERY → answer must survive
    ev({ type: "thread.started", thread_id: "fake-reco" })
    ev({ type: "turn.started" })
    ev({ type: "error", message: "Reconnecting... waiting for network (Connection failed: error sending request)" })
    ev({ type: "error", message: "Reconnecting... waiting for network (Connection failed: error sending request)" })
    ev({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "RECOVERED" } })
    ev({ type: "turn.completed", usage: { input_tokens: 4, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 } })
    process.exit(0)
    break
  case "argv": // echo exec argv (effort/service-tier regression)
    ev({ type: "thread.started", thread_id: "fake-argv" })
    ev({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: argv.join(" ") } })
    ev({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } })
    process.exit(0)
    break
  case "fail503": // measured codex 0.180.0 wording for a relay HTTP 503
    ev({ type: "thread.started", thread_id: "fake-503" })
    ev({ type: "turn.failed", error: { message: "unexpected status 503 Service Unavailable: upstream boom 503, url: http://relay.test/v1/responses" } })
    process.exit(1)
    break
  case "fail500": // measured codex 0.180.0: HTTP 500 rewritten to the canned overload sentence
    ev({ type: "thread.started", thread_id: "fake-500" })
    ev({ type: "turn.failed", error: { message: "We’re currently experiencing high demand, which may cause temporary errors." } })
    process.exit(1)
    break
  case "relaycall": { // T2 relay hop: POST /responses through the loopback proxy (config.toml base_url)
    ev({ type: "thread.started", thread_id: "fake-relay-1" })
    let answer = "RELAY CALL FAILED"
    try {
      const toml = readFileSync(path.join(process.env.CODEX_HOME || "", "config.toml"), "utf8")
      const m = /base_url\s*=\s*"([^"]+)"/.exec(toml)
      const srm = /stream_max_retries\s*=\s*(\d+)/.exec(toml)
      const sr = srm ? srm[1] : "?"
      if (m) {
        const base = m[1].replace(/\/+$/, "")
        const res = await fetch(`${base}/responses`, {
          method: "POST",
          headers: {
            "content-type": "application/json", accept: "application/json",
            "session-id": "fake-relay-1", "prompt_cache_key": "fake-relay-1",
            authorization: "Bearer fake-relay",
            "user-agent": "codex_cli_rs/0.9.9", originator: "codex_cli_rs", version: "0.9.9",
            "x-client-request-id": "fake-relay-1-req-1",
            "x-codex-turn-metadata": JSON.stringify({ turn_id: "fake-turn-1", sandbox: "read-only" }),
          },
          body: JSON.stringify({ model, prompt_cache_key: "fake-relay-1", stream: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "ping" }] }] }),
          // Generous: with the Node relay transport this POST pays a Node child cold start.
          signal: AbortSignal.timeout(10000),
        })
        const j = await res.json().catch(() => null)
        answer = `relay=${res.status}:${j?.id ?? "?"}:sr=${sr}:base=${base}`
      }
    } catch (e) { answer = `relay-error:${String(e?.message || e)}` }
    ev({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: answer } })
    ev({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } })
    process.exit(0)
    break
  }
  case "ok":
  default:
    ev({ type: "thread.started", thread_id: "fake-ok-1" })
    ev({ type: "turn.started" })
    ev({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: `hello from ${model}` } })
    ev({ type: "turn.completed", usage: { input_tokens: 120, cached_input_tokens: 40, cache_write_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 3 } })
    process.exit(0)
}
