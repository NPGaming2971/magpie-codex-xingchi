# Architecture

How the plugin is put together. The user-facing overview (features, options, install) is the
[repository README](../README.md); the constraints that must not be broken are in
[xingchi-policy.md](xingchi-policy.md).

## Request path at a glance

```
Magpie host
  └─ loader.fetch(reqUrl, init)                         index.mjs  handleRequest
       ├─ GET  /models                                  catalog list (no codex spawn once cached)
       └─ POST /chat/completions
            ├─ parse body, model, tools                 normalizeTools (mcp__* aliasing)
            ├─ requestPolicy(body, header, model)       effort / reasoning / verbosity / overrides
            ├─ binary() / ensureBinaryInstalled()       lib/install.mjs (codex 0.180.0)
            ├─ continuation markers in messages?        lib/continuation.mjs
            │     ├─ live parked turn on this key  →  t3.serveContinuation()
            │     └─ otherwise                     →  t3.recover()  (fresh thread from history)
            ├─ T3 usable (t3=true, codex >= 0.180.0, account not unviable)
            │     └─ t3.serveFresh()                   fresh thread, pre-200 gate armed
            └─ T2 fallback                             exec.serve()  (`codex exec --json`)
                 └─ respondLeg(source, ...)            lib/responder.mjs → SSE or JSON response
```

`index.mjs` exports **only** `CodexXingchiPlugin` — Magpie treats every exported function as a
plugin.

## Module map

| File | Role |
|---|---|
| `index.mjs` | Plugin factory: option resolution, `config()`, `auth` (api-key sign-in, `usage`), `provider.models`, request router (`handleRequest`), binary/catalog caches |
| `lib/appserver.mjs` | T3 bridge: one pooled `codex app-server --stdio` per relay key, JSON-RPC framing, thread/turn lifecycle, `dynamicTools`, park/answer, replay, per-leg usage, crash-loop and unviable tracking |
| `lib/t3-transport.mjs` | T3 transport: fresh thread, continuation, recovery, re-anchor; `turnLegSource` adapts a turn handle to the leg protocol |
| `lib/exec-transport.mjs` | T2 transport: one `codex exec --json` per request with a per-run `CODEX_HOME` |
| `lib/runner.mjs` | T2 process runner: `execArgs`, spawn invocation, `killTree`, `runTurn` |
| `lib/codex-home.mjs` | `CODEX_HOME` layout: `config.toml` for both transports, `childEnv`, per-thread config, base instructions |
| `lib/loopproxy.mjs` | 127.0.0.1 proxy between codex and the relay: per-thread field overrides, additive input parts, upstream through `relayFetchImpl` (host fetch or the Node child transport) |
| `lib/responder.mjs` | Leg protocol (pre-200 gate, honest failure, abort) + SSE writer + non-stream JSON completion |
| `lib/failure.mjs` | Failure classification → HTTP status, error type, response headers |
| `lib/request-policy.mjs` | Effort resolution, reasoning summary, verbosity, sampling overrides, `tool_choice` mapping |
| `lib/normalize.mjs` | Chat `messages` → normalized rows (identity strip on system/developer, image/audio extraction) |
| `lib/flatten.mjs` | Prompt flattening for T2 / fallback prompt; `CODEX_INPUT_LIMIT = 1048576` |
| `lib/replay.mjs` | `buildReplayPlan`: native `thread/inject_items` replay tail + folded summary for fresh T3 threads |
| `lib/continuation.mjs` | Finds continuation markers in `messages`; finds tool results with no live parked call |
| `lib/input-parts.mjs` | Input part builders (text, images, audio, notices), limits (16 images, 16 audio, 8 MB image) |
| `lib/media.mjs` | Audio MIME normalization, audio parts, file-part text |
| `lib/images.mjs` | Remote image fetch with SSRF guards (https only, no redirects, private ranges blocked, DNS checked, capped) |
| `lib/catalog.mjs` | Model spec resolution (relay row → bundled catalog → defaults), `modelShape`, non-chat filtering |
| `lib/client-identity.mjs` | `stripHarnessIdentity` (see Identity strip) |
| `lib/lanes.mjs` | Per-key concurrency lanes: cap + FIFO queue with timeout |
| `lib/install.mjs` | Binary discovery and auto-install of official codex 0.180.0 (`CODEX_NPM_VERSION`) |

## Options and data layout

- Options arrive as the factory's **second argument** (`magpie plugin options <spec> '<json>'`,
  stored in `plugins.json`). Defaults live in `package.json` `magpie.options` (single source of
  truth). `input.magpie.option()` is boolean-only and returns `false` for undeclared keys, so
  `opt()` reads `options[key]` first and only uses `magpie.option` as a fallback.
- `baseDir` = `codexHome` option, else `<input.directory>/data/magpie-codex-xingchi`, else
  `~/.magpie-codex-xingchi`. Layout: `home/` (child HOME), `codex-home/` (T2 per-run homes),
  `catalog/` (bundled catalog cache), `as-<acct>/` (persistent app-server `CODEX_HOME` per relay
  key), `install/` (auto-installed binary), `t-*` / `steer-img-*` (per-request temp dirs).
- `acct` = `sha256(relay key).slice(0, 16)` — the pool key and lane key.

## T3 — app-server transport (default)

- **Pool.** One `codex app-server --stdio` per relay key, spawned with `childEnv` (`HOME`,
  `CODEX_HOME`, `XINGCHI_RELAY_KEY`, real `TMPDIR`/`TEMP`, `NO_PROXY=127.0.0.1,localhost`;
  `MAGPIE_*` and gateway keys are deliberately absent). Version gate: `T3_MIN = [0, 180, 0]`.
  `initialize` carries `capabilities.experimentalApi = true` (required for `dynamicTools`).
- **`config.toml`** (`writeAppServerHome`): root keys above every section —
  `model_provider = "xingchi"`, `model_providers.xingchi = { base_url = <loopback proxy URL>,
  env_key = "XINGCHI_RELAY_KEY", wire_api = "responses", request_max_retries = 0,
  stream_max_retries = 0, stream_idle_timeout_ms = 300000 }`, `approval_policy = "never"`,
  `sandbox_mode = "read-only"`, `shell_environment_policy.inherit = "none"`, plus
  `appServerRootConfigExtra` (bundled `model_catalog_json`, `web_search = "disabled"`, features
  `shell_tool`/`tool_search`/`tool_suggest`/`view_image`/`goals`/`unified_exec`/`plugins`/
  `remote_plugin` off, `agents` off, `skills` off). `plugins = false` also stops app-server's
  startup curated-plugin sync (`github.com/openai/plugins` → `$CODEX_HOME/.tmp/plugins`, ~92 MB
  per account home); `codex exec` (T2) never starts that sync. Per-thread `config` on
  `thread/start` sets `model_context_window`,
  `model_reasoning_summary`, `model_verbosity` and repeats the isolation flags.
- **Fresh turn** (`serveFresh`): acquire a lane → `prepareReplayBody` (remote images fetched,
  `normalizeMessages` with identity strip, `buildReplayPlan`, fallback prompt) → `thread/start`
  with `dynamicTools` (wire `tools[]` is exactly the caller's tools; `mcp__*` and other
  codex-rejected names are aliased deterministically by `wireToolNameFor` and mapped back) →
  `turn/start` with input parts → `respondLeg` with `gateMs` armed.
- **Events.** `item/agentMessage/delta` → content; reasoning summary deltas → reasoning;
  `item/tool/call` → park the turn (debounced by `LEG_SETTLE_MS = 250` ms so parallel calls
  arrive as one batch); `turn/completed` → terminal with usage (`snakeUsage`); `error`
  notifications with `willRetry !== false` are ignored (non-terminal — codex is reconnecting);
  `turn/failed` → terminal failed. Approval requests are rejected; opt-out notifications are
  ignored.
- **Park / answer.** A parked turn holds **no lane**. The next HTTP request whose `messages`
  carry the tool results is matched by `findContinuationIn` → `turn.answer()` re-acquires the
  lane, refreshes overrides, steers trailing user parts (`turn/steer`) and answers the parked
  RPCs with the tool result content. Parked legs expire after `contTtlSeconds` (408). Per-leg
  usage is summed from `response.completed.usage` seen by the loopback proxy.
- **Re-anchor.** At `maxRelayTurns` model calls or emitted `function_call` items (xingchi caps a
  session at ~100 model replies), the continuation starts a fresh thread: the last `replayTurns`
  tool rounds are replayed natively via `thread/inject_items` (≤ `maxReplayFc` `function_call`
  items), older rounds fold into a summary.
- **Recovery.** Tool results with no live parked call on this key (crash, TTL, restart, failover)
  rebuild a fresh thread from message history (`recover`).
- **Abort** → `turn/interrupt` and HTTP 499.
- **Pool lifecycle.** Crash-loop detection (2 crashes in the recent window → unviable 120 s),
  handshake failure → unviable 60 s (tool-less request falls back to T2; tool-bearing request
  gets a deterministic 400), idle eviction (`processIdleSeconds`), restart on binary/relay/config
  drift, `close()` kills all processes.

## T2 — exec transport (fallback)

- One `codex exec --json` per request with a per-run `CODEX_HOME` (`writeExecHome`: same provider
  table, `model_context_window` aligned with the catalog). Used when `t3="false"`, the binary is
  older than 0.180.0, or a tool-less request fails the app-server handshake.
- `execArgs` in `lib/runner.mjs` builds the argv; `runTurn` spawns, enforces timeouts, kills the
  process tree, and parses the JSONL events. Transient `error` events (`Reconnecting...`,
  `waiting for network`) are ignored (`exec-transport.mjs` `TRANSIENT_ERROR`).
- Tool-bearing requests on a T3-unusable account get a deterministic 400
  (`x-magpie-no-retry: true`).

## Leg protocol (`lib/responder.mjs`)

One leg → one Chat Completions response. The transport supplies a leg source that delivers
normalized items: `content`, `reasoning`, `toolCalls` (snapshot + usage), `terminal`
(`completed` / `failed` / `aborted`).

- **Gate.** Opens on the first content delta, tool-call park, terminal item, or after `gateMs`
  (default 12000 ms). A failure before the gate opens returns an honest HTTP status
  (`errorResponse`); after commit everything is in-band (SSE `data: {"error":…}` frame or JSON
  error). Abort → 499.
- **Stream.** SSE chunks: role, `reasoning_content`, `content` (4000-char pieces), `tool_calls`,
  `finish_reason` `stop`/`tool_calls`, usage (`prompt_tokens`, `completion_tokens`,
  `total_tokens`, `prompt_tokens_details.cached_tokens`,
  `completion_tokens_details.reasoning_tokens`), 5 s keepalive comments, `[DONE]`.
- **Non-stream.** `chat.completion` JSON with `message.reasoning_content` / `tool_calls`.

## Loopback proxy (`lib/loopproxy.mjs`)

Codex's config has no keys for `temperature`, `max_output_tokens` or `tool_choice`, so a
127.0.0.1 proxy sits between codex and the relay. Codex's `session-id` header and
`prompt_cache_key` both equal the thread id, so per-thread overrides are exact even with
concurrent turns on one process.

- Binds 127.0.0.1 only (ephemeral port), forwards to the relay URL from the process config,
  never to an arbitrary target. Upstream requests go through the plugin's `relayFetchImpl` (the
  host `fetch`, or the Node child transport when `nodeTransport` enables it) so the relay hop can
  present Node's TLS fingerprint.
- Rewrites **only** whitelisted fields on `/responses` POSTs for a thread with overrides:
  `temperature`, `top_p`, `max_output_tokens`, `tool_choice`, `parallel_tool_calls`,
  `reasoning.effort`, `reasoning.summary`, `text.verbosity`, and additive `extraInputParts`
  (native `input_audio` items).
- **Never** touches identity headers (`user-agent`, `originator`, `session-id`,
  `x-client-request-id`, `x-codex-turn-metadata`, `client_metadata`, `authorization`) or codex's
  own `input`, `tools`, `instructions`, `prompt_cache_key`.
- Scans each `/responses` SSE stream's `response.completed.usage` per thread for per-leg usage.

## Error mapping (`lib/failure.mjs`)

- `httpStatusOfError`: `codexErrorInfo` → status. Object forms with `httpStatusCode`
  (`httpConnectionFailed`, `responseStreamConnectionFailed`, `responseStreamDisconnected`,
  `responseTooManyFailedAttempts`); string forms: `unauthorized` 401, `badRequest` 400,
  `modelNotFound` 404, `usageLimitExceeded`/`rateLimitExceeded` 429, `contextWindowExceeded` 400,
  `serverOverloaded` 503, `internalServerError` 500, `tooManyDenials` 403.
- `appServerFailure`: `aborted` 499, `expired` 408, `timeout` 504, local `thread/start` /
  dynamic-tool rejection 400, `crashed` 502, `interrupted` 502, then `httpStatusOfError`, else
  the text vocabulary of `classifyExecFailure` (message prefixed `codex turn failed: `).
- `classifyExecFailure` (T2, message text only): upstream `unexpected status 5xx` passed through
  verbatim; 401 → sign-in expired; 402; 429; 403 client identity (`client_not_allowed`,
  `codex_cli_only`, …); `session_turn_limit` 400; 404; context overflow 400; timeouts 504;
  truncated 502; default 502.
- Headers (`errHeaders`): 5xx → `x-should-retry: false`; 429 → `retry-after: 30`; 400 →
  `x-magpie-no-retry: true`. Error type: 429 `rate_limit_error`, 401 or `signIn: "expired"`
  `authentication_error`, else `provider_error`. `jsonError` sets `x-magpie-sign-in: kept|expired`.

## Codex retry configuration (codex 0.180.0)

Both generated provider tables set:

```toml
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = 300000
```

- `request_max_retries = 0` — no HTTP-layer retry inside one sampling request (measured:
  `request_max_retries = 1` hit the relay twice for every 5xx). A pre-200 status goes straight
  back to Magpie, which owns failover.
- `stream_max_retries = 0` by default — the outer sampling loop that retries a dropped stream
  (relay `response.failed`, SSE EOF, idle timeout, connection drop) also covers pre-stream 4xx/5xx
  and connection failures, so 0 keeps every rejected request at **1 upstream request**. Raise it
  with the `streamMaxRetries` option (0–100) if mid-stream drops become common: each raise adds
  one retry with codex's backoff 200/400/800/1600 ms (±10% jitter, ~3 s total) while still
  honoring `Retry-After`. Magpie cannot retry once HTTP 200 is committed, so codex is the only
  recovery for a mid-stream interruption.
- Source facts (tag `rust-v0.180.0`): `core/src/responses_retry.rs`
  (`handle_response_stream_error` retries while `retries < stream_max_retries`) and
  `core/src/session/turn.rs` (outer sampling loop); `codex-api/src/sse/responses.rs` +
  `responses_error.rs` (an unrecognized `response.failed` code → `ApiError::Retryable` →
  `CodexErr::Stream`, `RetryPolicy::Backoff`); `codex-api/src/api_bridge.rs` status mapping
  (400 `InvalidRequest` never; 500 `InternalServerError` backoff; 429 `RetryLimit`
  server-directed; 401/403/404 `UnexpectedStatus` backoff; `model_not_found` never).
  `ServerDirected` errors retry only when the relay sends `Retry-After`.
- While retrying, app-server emits `error` notifications with `willRetry: true`
  (`"Reconnecting... k/N"`), which the bridge treats as non-terminal; `codex exec --json` emits
  `error` events starting with `Reconnecting...`, ignored by T2.
- On retry, completed items stay in history; the interrupted item is regenerated as a new item.
  The delta handler inserts `"\n"` when `itemId` changes, so streamed partial text is followed by
  a newline and the full answer (partial text is not retractable once sent).
- **Trade-off:** the outer loop also retries the other `Backoff` errors (5xx, connection
  failures, 4xx other than 400/429) up to the `streamMaxRetries` count, honors `Retry-After`, and
  adds ~3 s per retry before a pre-200 failover. 400 stays no-retry.

## Node relay transport (`lib/node-transport.mjs` + `lib/node-fetch-child.mjs`)

The relay hop runs in a Node child process so xingchi's edge sees **Node's TLS fingerprint**
instead of Bun's. xingchi rejects Bun's `fetch` with
`403 client_tls_fingerprint_mismatch` (Bun 1.5.0 → 403, Node 24 → 200, live A/B 2027-01-01;
[evidence](evidence/xingchi-tls-gate-2027-01-01.md)).

- **Enablement.** `nodeTransport` option, default `""` = plugin default **`auto`**: on a Bun host,
  `auto` turns on the Node child only when a working Node ≥ 22 binary resolves; on a Node host
  `auto` stays off (the host `fetch` already is Node's). `"on"` forces it for any runtime;
  `"off"` always disables. `resolveNodeTransport` may return `{ warn, reason }` (e.g. no Node
  binary → requests use the host `fetch` and a `[codex-xingchi] node relay transport unavailable`
  warning is logged once).
- **Discovery.** `XINGCHI_NODE` env override → `Bun.which(nodeOnPath)` → PATH scan (win32
  `.exe` only). `probeNodeVersion` runs `node --version` and accepts ≥ 22, under the child's
  allowlisted env.
- **Child protocol.** One Node child per relay request. The parent spawns `node
  lib/node-fetch-child.mjs`, writes a JSON meta line (method, url, headers, body, timeout) with a
  NUL terminator, then the raw body and sends `\n` on a "liveness" channel after the body. The
  child writes a JSON header line (status, header lines, ok, size, nullBody flag) with a NUL
  terminator, then the raw response body, then a stderr completion marker
  (`"\x1e" + "node-fetch-child:done" + "\x1e"`) and exits 0 only after the complete body was
  flushed. A dropped stderr/liveness line, EOF, or non-zero exit rejects the request.
- **Null-body responses.** For 204/304/HEAD-style null-body responses the child exits right after
  the header line; the parent resolves with `null` body. An abort while waiting for that event
  kills the child and rejects (and `auto` mode disables the fallback for the rest of the request
  so a half-spawn child never answers a second request).
- **Headers.** Header names/values are validated before forwarding (no injection); the child
  forwards the relay response headers verbatim, then the parent replays them plus `content-length`
  / `transfer-encoding` / `connection: close`. Identity headers were never stripped or added
  here — only whitelisted body fields are rewritten by the loopback proxy.
- **`fetch` semantics.** `createNodeFetch` returns an async function with the shape of a
  `fetch`-compatible implementation: `(url, init) → { ok, status, statusText, headers (with
  `get`/`has`/`forEach`/`*raw`), body (a ReadableStream), json(), text(), arrayBuffer() }`. The
  redirect mode is taken from `init.redirect` when present, else `Request.redirect`, else the
  default `"follow"` (`"follow"`/`"error"`/`"manual"` are the only valid values; `null` is
  rejected). On redirects it follows the next hop in the same child.
- **Streaming.** The response body is piped straight from the child's stdout through a
  `ReadableStream` to the loopback proxy client; SSE chunks are forwarded as they arrive
  (proxy → child → codex). The child stays alive until its pipe is fully drained.
- **Abort / cancel.** When the leg is aborted or the body consumer cancels, the parent
  `SIGKILL`s the child (cancelling a TCP connection to the relay). `createNodeFetch`'s
  signal/AbortController are honored and an abort surfaces as an `AbortError`, which wins over
  any concurrent spawn failure. On Bun the child is spawned with `detached: true` so cancel can
  kill the whole process group.
- **Child env allowlist.** The child gets a fixed allowlist (HOME, USERPROFILE, PATH,
  XINGCHI_RELAY_KEY, LC_*/LANG, PATHEXT, TMPDIR/TEMP/TMP, COMSPEC, SystemRoot/WINDIR) plus the
  parent's `fetchImpl`-determined UA field injected into the headers; proxy env vars
  (`HTTPS_PROXY`, …) are deliberately excluded, so the relay hop connects directly and a Magpie
  per-provider proxy does not apply to it.
- **Limits.** Body/header buffers sized (≤ 256 KB header, ≤ 64 MB body, ≤ 100 MB content-length);
  `nodeChildTimeoutMs` (default 120000) bounds a stalled child; an idle `Node` binary with a
  stalled child is reported as a timeout.

## Identity strip (`lib/client-identity.mjs`)

Applied only to `role: "system"` / `role: "developer"` text — never user, assistant or tool text.

- Every line is scanned (no head window). A line's leading `You are …` / `You're …` sentence
  (≤ 300 chars) is removed when it names a known harness/product (`HARNESS_NAME_RE`: claude,
  anthropic, opencode, codex, cursor, pi, grok, qoder, amp, z.ai, openclaw, …) **or** starts
  with a proper name (`properNameSentence`: capitalized word with a lowercase letter, or
  letter+digit like `v0`).
- Article-led generic instructions (`You are an agent working with the user toward their goals,
  using your own judgment along the way.`) are kept, as is everything after the sentence on the
  same line.
- `identityStrip`: `strip` (default) / `skip` (drop the whole system/developer prompt) / `keep`.
  `identityStripPatterns` adds literal sentences/lines to remove.
- Fixture: `test/data/identity-prompts.json` (38 real prompts); test 58 runs every case.
- Known residual misses (different phrasings): `You are powered by the model named …`,
  `Your name is Junie.`, `<identity>` blocks, `You are Roo, …`.

## Catalog and model shape (`lib/catalog.mjs`)

- Per model: live relay `/models` row → binary bundled catalog (`codex debug models --bundled`,
  cached under `<baseDir>/catalog`) → defaults (128k context / 32k output, text + image).
  `isNonChatModelRow` filters non-chat rows.
- `provider.models` is a direct relay GET (never spawns codex); on failure it returns the local
  list marked as a fallback (`Symbol.for("magpie.fellBack")` + `magpie.fellBackWhy`).
- `config()` and `provider.models()` set `tool_call` live from `t3Enabled()` and never keep stale
  `tool_call` / `modalities` / `capabilities` / `variants` from an older cached entry.

## Concurrency and lifecycle

- `lib/lanes.mjs`: per relay key, `maxConcurrent` running legs (1–10), FIFO queue up to
  `maxQueueMs` (default 30000), then 429 with `retry-after: 5`. Parked turns hold no lane.
- `appserver.mjs` owns the lane lease for a turn: `acquireLane` before `beginTurn`, released on
  settle/interrupt; re-acquired on `answer()`.

## Tests

```
node --test --test-force-exit --test-timeout=60000 test/plugin.test.mjs test/t3.test.mjs test/input-parts.test.mjs test/request-policy.test.mjs test/codex-home.test.mjs test/bridge.test.mjs test/leg-protocol.test.mjs test/node-transport.test.mjs
```

208 offline tests: 54 core (`plugin.test.mjs`) + 60 T3 (`t3.test.mjs`) + 6 input-parts +
4 request-policy + 3 codex-home + 6 bridge + 20 leg-protocol + 55 node-transport.
`test/node-transport.test.mjs` runs `node-transport.mjs` against a real local Node child and
`node-fetch-child.mjs` (loopback HTTP servers only; no network), including the null-body
abort case and the abort-wins-over-spawn-failure case. Fixtures: `test/fake-app-server.mjs`
(scenario-driven fake app-server, incl. `errsoft` / `retrymid`), `test/fake-codex.mjs`,
`test/fake-app-server-low.mjs`, `test/fake-app-server-semver.mjs`, `test/data/`. Everything is
offline (fake processes + 127.0.0.1 mocks). Run files explicitly — never bare `node --test`
(it would pick up the fixture `.mjs` files). `npm run check` runs `node --check index.mjs`.

On Windows the suite must be run with **PATH trimmed** below the 8191-char cmd.exe limit, or the
fake `node` .cmd shims fail with `'node' is not recognized` (empty child `PATH`): prepend only
`<nodejs-dir>`, `System32`, `System`, and a minimal `usr/bin`.
