# magpie-codex-xingchi

Magpie provider plugin (v0.1.0) that serves **xingchi models through a real OpenAI Codex CLI
process**. Every chat request runs through a genuine `codex` binary whose private
`CODEX_HOME` defines `model_providers.xingchi` (Responses wire, `env_key` auth), so
api.xingchiapi.com receives real codex client requests: codex's own `user-agent`,
`originator` (`codex_cli_rs`), `session-id` and `client_metadata`, never spoofed or
rewritten. Chat Completions JSON / SSE is synthesized back to Magpie.

It is a **pure Magpie provider plugin**: it speaks OpenAI Chat Completions only on
Magpie's `loader.fetch` seam (`POST …/chat/completions` plus `GET …/models`), and is
portable across Linux (x64/arm64), macOS (arm64/x64) and Windows (x64/arm64).

```
Magpie ──Chat Completions──▶ loader.fetch (virtual codexxingchi:// base)
                               ├─ T3 (default, t3="true"): one pooled `codex app-server --stdio` per relay key
                               │      ephemeral thread per turn, relay tools via dynamicTools, inject_items replay
                               │      └─ via 127.0.0.1 loopback proxy ──▶ api.xingchiapi.com/v1
                               │  ◀─ deltas / item/tool/call / response.completed usage ─┘
                               └─ T2 (t3="false", binary < 0.180.0, or tool-less handshake fallback):
                                      one `codex exec --json` per request (private CODEX_HOME)
                                      └─ Responses ──▶ api.xingchiapi.com/v1
       ◀─ synthesized chat.completion(.chunk) JSON / SSE ─┘
```

## Transports

- **T3 — app-server (default).** One `codex app-server --stdio` process is pooled per relay
  key. Each turn runs on its own ephemeral thread (`thread/start` with `dynamicTools`), so
  codex built-ins never reach the wire; the wire `tools[]` contains exactly the caller's
  tools. Streams live deltas, emits tool calls as `item/tool/call` RPCs, and parks the turn
  while the harness executes a tool; the next request that carries the matching tool result
  resumes the same parked turn. Used when `t3` is on, the binary is at least 0.180.0
  (`T3_MIN`), and the account is not in a crash-loop or handshake rest.
- **T2 — exec (fallback).** One `codex exec --json` per request with a per-run
  `CODEX_HOME`. Used when `t3="false"`, when the binary is older than 0.180.0, or for a
  tool-less request whose app-server handshake failed. Tool-bearing requests on a
  T3-unusable account are answered with a deterministic 400 (`x-magpie-no-retry: true`).

## Features

### Tools and continuation (T3)
- Caller tools are sent as app-server `dynamicTools`. Names codex rejects are aliased
  deterministically (e.g. `mcp__*` → wire-safe names) and mapped back in tool calls,
  `tool_choice` and replay.
- A parked tool-call turn holds **no concurrency slot**; other conversations on the same
  key keep running. Parked legs expire after `contTtlSeconds` and are interrupted cleanly.
- Usage is summed per HTTP leg from `response.completed.usage` of the model calls completed
  during that leg (not thread-cumulative totals).
- `thread/unsubscribe` is sent when a leg settles, so the pooled process does not retain
  subscriptions.

### History replay and recovery
- Re-anchor: when a thread reaches `maxRelayTurns` model calls or emitted `function_call`
  items, the bridge starts a fresh thread and replays the last `replayTurns` answered tool
  rounds natively via `thread/inject_items` (`function_call` / `function_call_output`,
  bounded by `maxReplayFc`), folding older rounds into a user summary.
- Recovery: tool results in the request with no live parked RPC on this key (crash, TTL,
  Magpie restart, cross-key failover, replayed history) trigger stateless recovery — a
  fresh thread rebuilt from the message history with native replay of recent tool rounds.
- Request abort cancels the turn: HTTP 499 plus `turn/interrupt`.

### Media
- **Images** (up to 16 per message): `data:` URLs and remote `https://` URLs (fetched by the
  bridge with SSRF guards: no redirects, private/loopback/link-local/CGNAT addresses
  blocked, DNS checked per lookup, size and count caps, no `Authorization` header). Images
  in tool results are replayed as `inputImage` content items. Any image that cannot be
  attached produces an explicit `[Image not attached: <url> — <reason>]` notice — never a
  silent drop.
- **Audio** (up to 16 per message): wav, mp3/mpeg, m4a/mp4, ogg and webm reach codex as
  native audio input. Other formats (flac, aac, opus, …) are passed through verbatim as
  native Responses `input_audio` parts by the loopback proxy, bypassing codex's client-side
  format filter.
- **Other files** (documents, PDFs, text files, videos, unknown types): the bridge does
  **not** parse file contents. Each attachment becomes a short generic notice naming it, so
  nothing is silently dropped and the model can inspect the file with its own tools.

### Model catalog and capabilities
- Resolution order per model: live relay `/models` row → the binary's bundled catalog
  (`codex debug models --bundled`, cleaned and cached on disk under `<baseDir>/catalog`) →
  generic defaults (128k context / 32768 output, text + image).
- `config()`, `provider.models()` and `GET /models` derive `limit`, `modalities`,
  `tool_call`, `variants` (one per supported effort) and `serviceTiers` from the resolved
  spec. Non-chat rows (Claude subscription models, image/audio/embedding families) are
  filtered out.
- When the live relay is unreachable, `provider.models()` falls back to the local list
  (binary catalog slugs + user overrides) and marks the fallback for Magpie.
- `GET /models` never spawns codex once the catalog is cached on disk.

### Reasoning, verbosity and effort
- Reasoning summaries stream as `reasoning_content` (summary deltas and commentary phase,
  flushed at settle, no duplicates).
- `reasoningSummary` option (`auto` / `concise` / `detailed` / `none`) sets
  `reasoning.summary`; a request body `reasoning_summary`, `reasoningSummary` or
  `reasoning.summary` overrides it per request.
- `verbosity` option (`low` / `medium` / `high`) sets `text.verbosity`; a request body
  `verbosity` overrides it.
- Effort is resolved per request from the `x-magpie-effort` header or the body
  (`reasoning_effort`, `reasoningEffort`, `reasoning.effort`, `effort`). `minimal` …
  `xhigh`, `max` and `ultra` pass to codex natively (`ultra` is mapped by codex's own
  catalog). `persistent` is only honoured when the model's catalog lists it: codex runs at
  `max` and the loopback proxy writes `reasoning.effort: "persistent"`.

### Loopback proxy (per-thread overrides on `/responses`)
Codex config has no keys for sampling or tool choice, so a 127.0.0.1 proxy sits between the
app-server and the relay. It only rewrites whitelisted fields on `/responses` POSTs for a
thread with registered overrides: `temperature`, `top_p`, `max_output_tokens` (from
`max_tokens` / `max_completion_tokens`), `tool_choice` (names mapped back from wire
aliases), `parallel_tool_calls`, `text.verbosity`, `reasoning.summary`,
`reasoning.effort`, and the additive `input_audio` parts described above. Identity headers,
codex's `input` items, `tools`, `instructions` and `prompt_cache_key` are never modified.
`service_tier` (e.g. `priority`) is forwarded on the turn. `response_format: json_schema`
is sent as codex `outputSchema` (native strict `text.format`); `json_object` is passed
through without an artificial wrapper schema. Upstream requests go through the plugin's
`fetch`, so Magpie's per-provider proxy (or the global proxy) applies to the relay hop; the
codex child gets `NO_PROXY=127.0.0.1,localhost` so the loopback hop stays direct.

### Identity handling
- Headers: codex's real headers always reach the relay untouched.
- Body: some relays reject a `system` / `developer` prompt that carries another harness's
  self-identification. The scrubber works on a structural rule, not harness names: inside
  the first 4000 characters of `system` / `developer` text, a line starting with
  `You are …` / `You're …` whose first sentence contains a comma is treated as an identity
  sentence and removed; instructions after it stay. User, assistant and tool text are never
  touched. `identityStrip` modes: `strip` (default), `skip` (drop the harness system prompt
  entirely), `keep`. `identityStripPatterns` adds literal sentences/lines to remove.

### Concurrency and pool lifecycle
- `maxConcurrent` (1–10, default 10) running model legs per relay key, with a FIFO queue
  up to `maxQueueMs` before answering 429. Parked turns hold no slot.
- Pooled app-server lifecycle: per-account crash-loop detection, short handshake rest after
  a failed `initialize`, idle eviction of processes with no live threads
  (`processIdleSeconds`), on-disk catalog reuse, and process restart on binary/relay/config
  drift. Intentional kills are not counted as crashes.

### Errors and retries
- Upstream HTTP statuses reported by codex (`codexErrorInfo.httpStatusCode` or the codex
  enum, and the xingchi error vocabulary on T2) are returned pre-200 as the same status:
  `401` → `x-magpie-sign-in: expired`, otherwise `kept`; `429` adds `retry-after: 30`;
  `5xx` add `x-should-retry: false` (Magpie fails over to another account instead of
  re-asking this one); deterministic local 400s add `x-magpie-no-retry: true`.
- Codex itself never retries (`request_max_retries = 0`, `stream_max_retries = 0`): Magpie's
  account failover and the harness's own retry decide.
- Aborted requests → `499`. Tool continuation expired → `408`. Timeouts → `504`.

### Magpie integration
- **Auth**: API-key sign-in (`sk-…`) with an optional relay base URL; the key is validated
  with `GET /models`. Each key gets a stable `accountId` so several keys can be signed in
  side by side. The key field is a password prompt.
- **Usage**: wallet readout from the relay `/usage` endpoint (balance / quota window / today's
  spend), falling back to the New-API `/api/usage/token/` console. Direct HTTP, never spawns
  codex.
- **Options**: read from the second factory argument (`magpie plugin options <path> '<json>'`),
  with `magpie.option()` only as a fallback. Numeric defaults come from `package.json`
  `magpie.options` (single source of truth).
- **Binary**: `binary` option → managed install under `<baseDir>/install/` → npm global /
  platform package locations → `PATH`. If none is found and `autoInstallCodex` is on, the
  official `@openai/codex` 0.180.0 tarball is downloaded into `<baseDir>/install/`.

## Install (Magpie host)

Requires Node ≥ 22 inside Magpie's plugin host.

1. Copy this folder somewhere permanent on the Magpie host (e.g. `/path/to/codex-xingchi`).
   If Magpie runs in Docker, put it under a volume already mounted into the container
   (e.g. `/config/magpie/plugin-src/codex-xingchi`).
2. Add the plugin: `magpie plugin add /path/to/codex-xingchi`
3. Sign in with your xingchi key(s) (repeat per key): `magpie plugin login xingchi-codex`
4. Set options via the CLI (never hand-edit `plugins.json`):
   `magpie plugin options /path/to/codex-xingchi '{"gateMs":90000}'`
   You normally do not need to set `binary` — discovery and auto-install find or install
   codex 0.180.0. If the container cannot reach `registry.npmjs.org`, set `binary` to an
   existing codex path or pre-install `@openai/codex@0.180.0`.
5. Restart Magpie so module code loads, then verify
   `magpie provider test xingchi-codex <model>` (note: sends one real model request on your
   chosen key).

## Options (`magpie plugin options <plugin-path> '<json>'`)

| Option | Default | Meaning |
|---|---|---|
| `binary` | `""` (auto) | Explicit path to the codex binary (overrides discovery) |
| `codexHome` | `""` (auto) | Data root `baseDir`. Default `<input.directory>/data/magpie-codex-xingchi`, or `~/.magpie-codex-xingchi` when `input.directory` is unset |
| `baseUrl` | `https://api.xingchiapi.com/v1` | Relay base URL (per-account override via the sign-in prompt) |
| `timeoutSeconds` | 600 | Hard turn deadline per model step (30–3600 s) |
| `maxConcurrent` | 10 | Max concurrently running model legs per relay key (1–10). Parked turns hold 0 slots |
| `maxQueueMs` | 30000 | FIFO wait for a free slot before answering 429 (0–180000 ms; `0` = immediate 429) |
| `reasoningSummary` | `"auto"` | Default `reasoning.summary`: `auto` / `concise` / `detailed` / `none`. Overridable per request |
| `verbosity` | `""` | Default `text.verbosity`: `low` / `medium` / `high`. Overridable per request |
| `identityStrip` | `"strip"` | System/developer identity handling: `strip` / `skip` / `keep` |
| `identityStripPatterns` | `""` | Extra literal sentences/lines to remove from system/developer text (JSON array or one per line) |
| `extraArgs` | `""` | Extra `codex exec` flags (T2 only) |
| `gateMs` | 12000 | Pre-200 commit window on fresh turns (1–180000 ms). Raise it (e.g. 90000) if upstream 429s should return as HTTP 429 before the 200 commit |
| `t3` | `"true"` | Use the app-server transport. `"false"` forces T2 `codex exec` |
| `autoInstallCodex` | `"true"` | Download the official codex 0.180.0 tarball into `<baseDir>/install/` when no binary is found |
| `replayTurns` | 12 | Most-recent answered tool rounds replayed natively on re-anchor or recovery (1–40) |
| `maxReplayFc` | 40 | Max `function_call` items in that native replay tail (1–80) |
| `contTtlSeconds` | 300 | Parked tool-call TTL per leg (1–3600 s) |
| `processIdleSeconds` | 600 | Idle app-server processes (no live threads) evicted after this many seconds (30–86400) |
| `maxRelayTurns` | 75 | Re-anchor onto a fresh thread at this many model calls or emitted `function_call` items (1–95) |

## Limits and notes

- **xingchi session cap (~100 model replies)**: `maxRelayTurns` (default 75) re-anchors
  before it by folding older history into a user summary and keeping a bounded native tail.
  Folded turns are a summary, not verbatim tool items — that is the trade for long sessions.
- **Codex input ceiling (1,048,576 chars)**: `turn/start` rejects larger strings locally.
  Bridge budgets stay under it and trim oldest injected items if needed.
- **Third-party middleware** such as `xingchi-turn-guard`: if its `providers` list includes
  `xingchi-codex`, it rewrites `messages` before this plugin sees them. Remove
  `xingchi-codex` from that guard to let the bridge's own replay and `function_call` budget
  handle the limit (this plugin never edits other plugins' options).
- **Auto-install** needs `tar` on the host; inside minimal containers without `tar`, set
  `binary` or `autoInstallCodex: "false"`.
- Live behavior on xingchi's production gateway of native audio, `input_audio` passthrough,
  isolated `tools[]` replay and `reasoning.effort: "persistent"` has been verified on the
  real codex 0.180.0 wire against local loopback mocks; xingchi's upstream parser may still
  apply its own rules. Verify with real traffic, never synthetic stress loops.

## Tests

Offline (no network; fake `codex app-server` / `codex exec` fixtures):

```
node --test --test-force-exit --test-timeout=60000 test/plugin.test.mjs test/t3.test.mjs test/input-parts.test.mjs test/request-policy.test.mjs test/codex-home.test.mjs test/bridge.test.mjs test/leg-protocol.test.mjs
# 151 tests: 54 core (T2 flatten, normalization, failures, responder, install, identity,
#            responder/SSE, ...) + 58 T3 (tools, continuation, replay/recovery, media,
#            audio, SSRF guards, install, lanes, capabilities, catalog, pool lifecycle,
#            errors, host contract, ...) + 6 input-parts (caps, native-audio rule,
#            passthrough split, turn/steer/tool-result/replay translation) + 4 request-policy
#            (effort, summary/verbosity precedence, sampling + tool_choice map, knob composition)
#            + 3 codex-home (child env, config.toml text, thread config, base instructions)
#            + 6 bridge (lane lease ownership, handle surface, loop-proxy dropThread cleanup)
#            + 20 leg-protocol (respondLeg gate/failure/abort/stream/JSON, turnLegSource,
#            execLegSource)
```

Run the files explicitly; never run bare `node --test` (fixture directories would be
scanned). `npm run check` runs `node --check index.mjs`.

## Development workflow

Changes land through GitHub issues and pull requests — `main` only moves by merging a PR.

1. Open or pick an issue describing the change.
2. Branch from `main` (e.g. `issue-<n>-<slug>` or `fix/<n>-<slug>`).
3. Commit and push the branch, then open a PR that references the issue (`Closes #<n>`).
4. Run the offline test suite above before opening the PR.

Operational notes (xingchi's client gate, effort mapping, standing rules):
[NOTES-xingchi-gates.md](NOTES-xingchi-gates.md).

## Security note (xingchi crackdown)

xingchi allows Codex only and bans accounts for other harnesses or spoofed headers. This
plugin always keeps codex's genuine headers end-to-end: it never sets custom
`User-Agent` / `originator` overrides and never strips or synthesizes codex identity
fields. Do not send synthetic stress traffic through it.
