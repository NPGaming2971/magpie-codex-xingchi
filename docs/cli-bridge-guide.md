# CLI bridge guide — turning a subscription CLI into a model provider

The design pattern for a **vendor-CLI-as-provider bridge**: a plugin/adapter that answers a
gateway's model API requests by driving a locally installed vendor CLI (`codex`, `agy`,
`opencode`, `vibe-acp`, …), while the CLI keeps its own login. Written from 14 prior-art
reports (see [prior-art.md](prior-art.md)); every "observed in X" refers to those reports.

Each section states the **portable pattern** first and the **Magpie mechanism** second (the
only harness we validated against; §9 maps the seams for other harnesses).

---

## 1. Transport: how to talk to the CLI

Decision first, code later. Three tiers of increasing capability and complexity:

| Tier | Mechanism | Streaming | Tools/threads | Cost | Observed in |
|---|---|---|---|---|---|
| T1 | **One-shot CLI run** — spawn the CLI per request, parse its final output (text scrape) | none | none | trivial | cloud-agents `codex-cloud` (`codex cloud exec` + status polling, regex-parsed) |
| T2 | **One-shot CLI run with structured events** — spawn per request with a JSONL/JSON event stream (`codex exec --json`) | "coarse": complete items only, no token deltas | one-way visibility of the CLI's own tool activity | low | **no Magpie plugin does this yet** — the gap our `codex-cli` fills; `ai-sdk-provider-codex-cli` exec mode is the closest implementation |
| T3 | **Persistent JSON-RPC server child** — `codex app-server --listen stdio://` (or ACP `opencode acp`, `agy acp`, `vibe-acp`) | real deltas, reasoning deltas, usage updates | thread reuse, interrupt, approvals, model/list, **relay-side tools via `dynamicTools` + `item/tool/call`** (Codex recipe: `codex-cli-reference.md` §7.1) | high: session pool, RPC framing, crash recovery, parking tool calls across HTTP requests | codexdots, ai-sdk-provider-codex-cli app-server mode, codex-acp, agy-cli-auth, gemini-acp-auth, mistral-vibe-auth |

**Choose by what the consumer needs:**

- Text answers (chat UIs, summarizers, title/recap calls) → **T2**. One process per request
  has no pool, no framing bugs, no leaked sessions; startup latency (~1–3 s) is the price.
- Token-by-token streaming, or tool bridging, or long conversations needing server-side state
  → **T3**. Budget for the pool/reaper/cancel machinery — in the prior art that is 50–70 %
  of the plugin.
- Avoid T1 text scraping where any structured mode exists (cloud-agents' own README calls its
  status parsing unverified).

**Design for the upgrade.** Isolate the transport behind one adapter interface
(`runTurn(model, prompt, signal) → events`) so T2 → T3 is a swap, not a rewrite
(lesson from ai-sdk-provider-codex-cli, which ships both modes behind one provider factory;
`_digest`/report `ai-sdk-provider-codex-cli.md:35`).

**Prompt goes on stdin, never argv** (argv length limits, shell quoting/injection; observed in
cloud-agents `-- -` stdin, ai-sdk exec trailing `-`). Close stdin after writing; a CLI that
"also reads stdin" hangs otherwise (measured: `codex exec` prints
`Reading additional input from stdin. Close stdin to start the turn.` when stdin stays open —
`docs/evidence/codex-exec-not-logged-in.stderr`).

**Line framing:** split JSONL **on `\n` only**. JSON strings may contain U+2028/U+2029, and a
splitter that treats them as line breaks corrupts the stream (codex-acp `StdUtils.ts`,
`codex-acp.md:43`). Cap per-line size (agy-cli: 16–64 MiB control/ACP limits) and total output
(codexdots: 4 MiB → 502).

## 2. Auth: the CLI owns the credential

The bridge never becomes a token manager. Five rules, each observed in ≥3 plugins
(fact sheet: `evidence/fact-auth.md`):

1. **Sentinel credential in the host, real token in the CLI store.** Magpie auth stores a
   marker + non-secret metadata only. Shapes seen:
   ```js
   {access:"codex-cli", refresh:"codex-cli", expires:0, accountId:"env:"+env}   // codex-cloud
   {access:"doubao-desktop", refresh:"", expires:0, accountId:name}             // doubao
   {key:"agy", metadata:{email?, plan?}}                                        // agy-cli
   {access:"codex-subscription", refresh: codexHome, expires:+365d}             // codexdots
   {access:"", refresh:"", expires:0, source:"kiro-cli"}                        // kiro
   ```
   `expires:0` = "never refresh me" (or `refresh: <path>` repurposed to carry the CLI home).
2. **Already-signed-in reuse via fake-oauth authorize.** `{url:"", instructions, method:"auto",
   callback}` where the callback probes the CLI (`codex login status` / file exists /
   `agy models`) and returns success. No browser round needed. (chatgpt-dot-bridge,
   codexdots, codex-cloud, agy-cli all do this.)
3. **Device-code login when the host is headless.** Spawn `<cli> login --device-auth`, take
   the **first `https` URL** from stdout as the authorize URL, extract the one-time code for
   `instructions` (Magpie opens `url` in the user's browser; the user follows instructions
   locally). Kill on cancel after a link-wait window (grok: 30 s `LINK_WAIT`; CLI-side poll
   cap 15 min). For Codex 0.180.0 the exact stdout block is in
   [codex-cli-reference.md](codex-cli-reference.md) §4.
4. **Never spend or rewrite the CLI's credential store unless you are the refresher.**
   - Read-only bridges (grok, devin, codex-cloud): read the store, delegate renewal back to
     the CLI (grok runs `grok models` to force the CLI to refresh, then re-reads).
   - chatgpt-dot-bridge's safety rule, adopted verbatim: a login *borrowed* from the CLI must
     force `refreshToken=""` — the CLI's refresh token is **rotating**, and double-spending it
     logs the user out of their CLI. On expiry the user re-imports.
   - Torn reads: retry a half-written `auth.json` 6×100 ms and keep the last good copy
     (grok); don't take the CLI's lock.
5. **Metadata from the credential, not from the user.** Decode the JWT id-token claims —
   Codex: `https://api.openai.com/auth` → `chatgpt_account_id`, `chatgpt_plan_type`;
   `profile.email`; `exp` → expiry. These give the account name (precedence `accountId` →
   `metadata.email` → `email`), the plan badge, and `auth.usage`.

**Sign-in marking** (Magpie-specific mechanism, principle portable): definite auth loss →
401 + `X-Magpie-Sign-In: expired` (or throw `err.signIn="expired"`). Transient renewal
failure, network, CLI missing → 503/502 **with the account kept** (agy-cli's
"renewal-stalled → kept" is the model citizen). Never mark expired from `provider.models`
or `auth.usage` unless the refusal is unambiguous. Anti-patterns seen: codexdots hardcodes
`kept` on everything so expiry never marks; colab never signals at all.

## 3. Process lifecycle: bounds everywhere

Checklist distilled from failures in the reports (`evidence/fact-lifecycle.md` has the full
matrix):

- **Spawn** `detached: !win32`, `stdio:["pipe","pipe","pipe"]`, `windowsHide:true`,
  `shell:false`. Resolve the binary defensively: option → env override (`CODEX_BIN`) →
  plugin-owned install dir → vendor dir → PATH, and *verify* it's the right binary
  (`codex --version`) before trusting a PATH hit (`cli-signin-reuse` lesson: another `codex`
  may exist; grok requires the resolved path to contain `/.grok/`).
- **Windows:** prefer `codex.exe`; for an npm `.cmd` shim run
  `node_modules/@openai/codex/bin/codex.js` with `process.execPath` (cloud-agents,
  ai-sdk `resolveCodexPath`); `.cmd/.bat` via `cmd.exe /d /v:off /s /c` escaping
  (mistral-vibe).
- **Kill the process *group***: POSIX `process.kill(-pid, "SIGKILL")` after `detached`;
  Windows `taskkill /T /F /PID` (agy-cli, mistral-vibe, gemini-acp). codexdots' plain
  `child.kill()` on Windows leaks Codex grandchildren — copy the tree kill, not that.
- **Timeouts at every boundary**: startup (first-event) deadline, inactivity/idle deadline,
  hard turn deadline (codexdots 10 min; agy-tui 15 min; cloud-agents 30 min default).
  SIGTERM → grace (3 s) → SIGKILL (agy-cli `stop()`).
- **Cancellation**: thread `init.signal` → kill child → end the HTTP stream. On client abort
  return/emit 499 *or* close the stream; do what the harness expects (§9). ai-sdk's exec mode
  is the cautionary tale: `stream.cancel()` is a no-op and abort surfaces as "Codex CLI exited
  with code null".
- **Env hygiene for the child**: minimal allowlist (PATH, HOME, CODEX_HOME; codexdots uses
  exactly these three) **or** strip the dangerous ones (`MAGPIE_*`, gateway keys, vendor
  overrides). For Codex additionally: `-c shell_environment_policy.inherit="none"` so the
  CLI's own commands never see plugin env. Disable vendor auto-update/telemetry where flags
  exist (`AGY_CLI_DISABLE_AUTO_UPDATE`, `VIBE_ENABLE_TELEMETRY=false`; Codex: `--ignore-user-config`
  sidesteps user config entirely).
- **Working directory**: a private, empty, non-git temp dir per request
  (`mkdtemp`), removed in `finally`. Never inherit the gateway's cwd — that is where the
  CLI would touch real repos. (colab/cloud-agents both use neutral temp cwds; the Codex
  flags are `-C <dir>` + `--skip-git-repo-check` + `--ephemeral`.)
- **Concurrency**: declare a cap *and* enforce one internally. `magpie.maxConcurrency` is
  advisory for the host scheduler; codexdots also keeps an in-plugin `active` Set → 429 when
  full. Doubao shows the belt-and-braces version: package cap 1 + auth cap 1 + internal
  promise-chain queue. For Codex on a small VPS: cap 2–4 concurrent `codex` processes.
- **Cleanup survives the host**: remove temp dirs; on process exit reap children
  (`process.once("exit", reapSync)`, gemini-acp); if you keep state across invocations,
  persist it to a file because the plugin host may restart per command (grok's
  `magpie-renewal.json` backoff pattern).

## 4. Wire: intercept, then synthesize

- **Virtual base URL + own fetch.** Point the declared wire at a URL that doesn't exist
  (`codex://local`, `agy://local`, `https://codexdots.local/v1`) and implement everything in
  the loader's `fetch`. The host believes it's talking HTTP; you own parsing, streaming, and
  error status. This is the single most consistent pattern across the registry
  (agy-cli, mistral-vibe, gemini-acp, doubao, codexdots, chatgpt-dot-bridge).
- **Pick the simplest wire.** Chat Completions (`@ai-sdk/openai-compatible` in Magpie) is
  the least body-shape risk for a text-only bridge: one `messages` array in, `choices[]` out.
  Responses (`@ai-sdk/openai`) buys `previous_response_id`-style chaining you won't have with
  T2 transport. Messages (`@ai-sdk/anthropic`) only if Claude-Code-shaped clients must hit it
  (then answer `/count_tokens` locally — agy/mistral both do, ~chars/4 — or a probe spawns a
  whole CLI run).
- **Commit HTTP 200 only after the first real output** — the most-repeated lesson in the
  whole survey. Wait for the first JSONL event / first delta / upstream admission before
  writing SSE headers, so 401/403/429/5xx reach the gateway as *statuses* (failover + sign-in
  marking work). chatgpt-dot-bridge even waits a 600 ms pre-commit window. After the stream
  starts, the only error channel is an in-stream error event/chunk (Responses
  `response.failed`; Chat Completions `data: {"error":…}` then `[DONE]`; Messages
  `event: error`).
- **Chat Completions SSE sequence** (synthesized; doubao/cloud-agents/today all converge on
  this):
  ```
  data: {"object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"}}]}
  data: ... {"delta":{"content":"…"}} (one or many)          # reasoning_content for thinking
  data: ... {"delta":{},"finish_reason":"stop","usage":{…}}
  data: [DONE]
  ```
  Non-stream: a normal `chat.completion` JSON with the same content/usage.
- **Keepalives**: long CLI turns otherwise look dead to the gateway/client. SSE comment
  `: keepalive\n\n` every 5 s (chatgpt-dot-bridge) or an event `ping` every 10–15 s
  (agy 15 s, mistral 10 s), or — hackish — progress as `reasoning_content` deltas every 25 s
  (cloud-agents). Comments are safest (clients ignore them).
- **Headers on responses**: strip `content-length`/`content-encoding` when you rebuild the
  body; set the harness sign-in header on every response you emit (see §2).

## 5. Error taxonomy (master table)

Condensed; per-plugin exact numbers in `evidence/fact-wire-errors.md` §4/§10.

| Condition | Detect via | Status | Sign-in signal |
|---|---|---|---|
| CLI binary missing | spawn ENOENT, `--version` probe | 503 | kept + message **says how to install** (docs requirement) |
| Not logged in | CLI error text (`Not logged in`), status command | 401 | **expired** |
| Upstream auth refusal | 401 from CLI internals, `unauthorized`/`invalid_grant` | 401 | expired |
| Renewal stalled / transient | network error during CLI's own refresh | 503 | kept |
| Model not allowed / unknown | your catalog check, CLI refusal text | 403/404 | kept (never 401 — that would mark) |
| Quota / usage limit | CLI quota error text, `usageLimitExceeded`, 429 | 429 | kept; `Retry-After` when known |
| Context overflow | `contextWindowExceeded`, "prompt is too long" | 400 | kept; no-retry header |
| Bad request (roles/tools/images unsupported) | your validation | 400 | kept; no-retry |
| Timeout | startup/idle/hard deadlines | 504 | kept |
| CLI crash / nonzero exit | exit code, `turn.failed`, `error` event | 502 | kept (carry CLI stderr tail) |
| Busy (internal cap) | own counter | 429 or 503 | kept |
| Client abort | signal/cancel | 499 or close stream | n/a |

Rules: mark **only** on definite refusal; 401s from vendors that 401 unreliably get rewritten
to 503+kept with persistent backoff (grok); non-auth 403s get rewritten to 400 where the
harness treats 403 as expiry (freepi learned Magpie does); never retry after content emitted.

## 6. Model catalog

- **Source of truth**: ask the CLI. Codex: `codex debug models` (live catalog, needs login)
  with `--bundled` fallback (works offline — evidence:
  `evidence/codex-debug-models-bundled.json`, 15 models). agy: `agy models` + ACP offer
  probe. Others: `/v1/models` of the loopback engine, or app-server `model/list`.
- **Shape** (Magpie model fields): `limit:{context,output}` from the catalog's
  `context_window`; `reasoning:true` + `variants` built from `supported_reasoning_levels`
  (`{low:{},medium:{},…}`); **`tool_call:false`** unless you truly bridge tools; text-only
  modalities; filter `visibility:"hide"`.
- **Cache + fail closed**: TTL (agy 5 min+disk 14 d; gemini-acp 24 h per account); on refresh
  failure return the previous/declared list marked
  `list[Symbol.for("magpie.fellBack")]=true` (+ `fellBackWhy` sentence) instead of throwing —
  Magpie then keeps the user's picks. `localModels:true` where supported (agy-cli, agy-tui):
  host lists from the last saved catalog without spawning anything; `ctx.local` requests must
  never start the CLI.
- Read-only hooks (models/usage) must never launch the heavy backend (doubao's `launch:false`).

## 7. Prompt flattening (for one-shot T1/T2 transports)

Convergent recipe (transcript builders in ai-sdk exec, cloud-agents `transcript.mjs`, today
`buildPrompt`, doubao `flatten` — verbatim code in `evidence/fact-models-pkg.md` §4):

1. Single user message, no system → pass text **verbatim**.
2. Otherwise: join system/developer parts first (they are text too — Codex `exec` has no
   system flag), then labeled history lines (`User:`/`Assistant:` or `[user]`/`[助手]`), then
   the last user message last, optionally preceded by a continuity marker line
   ("The following is a conversation transcript. Reply to the last user message." /
   `Current request:`).
3. Clip per message (~20 k chars) and total (~256 KiB) by eliding middle history with an
   explicit `[history omitted]`; images become `[image omitted — text only]` (or, on Codex,
   real `-i` attachments if you want vision — temp files, deleted after).
4. Declare `tool_call:false` and ignore `body.tools` — or emulate, deliberately, and document
   it (doubao does text tool calls; that's a product decision, not a hack to hide).
5. Multi-turn state: with T2 there is none per connection — Magpie replays history every
   request, which flattening handles. If you key sessions (e.g. `x-magpie-session`,
   `input.sessionID`), bound the map (TTL + cap) and never assume a CLI thread id survives
   the process (cloud-agents' in-memory attachments lost on restart are the example).

## 8. Packaging & testing (Magpie + general)

- Entry exports **only** plugin functions (+ `export const _internal = {...}` for tests).
  Every other exported function is invoked as a plugin (documented rule; colab/cloud-agents
  enforce with a shape-gate script). Keep helpers in `lib/*.mjs`, import freely there.
- `package.json`: `"type":"module"`, `main` = Magpie entry; `magpie` manifest: `name`,
  `summary:{en,zh}`, `maxConcurrency` (2–4 for a CLI bridge), `options` defaults
  (`binary`, `timeoutSeconds`, `codexHome`), `icon` (data URI; ship the file if you read one);
  `files` allowlist including README/LICENSE; **do not set `localFolder:true`** for a gateway
  reached remotely.
- Host runs Bun: avoid `node:sqlite`-class native-ish APIs (unverified under Bun; codexdots
  flag); prefer `node:child_process`, `node:fs`, `node:crypto`, Web streams.
- Zero runtime dependencies is the norm across all 14 plugins; no install scripts (host
  doesn't run them anyway).
- Tests (`node --test` or `bun test`): **fake CLI fixture** — a small `.mjs` script that
  speaks the real framing (prints the JSONL event sequence, exits like the CLI, honors
  `--version`/login-status/timeout env knobs) injected via the binary-resolution option.
  Cover: happy stream (SSE bytes), turn.failed mapping, error event, not-logged-in → 401+
  expired, missing binary → 503+install text, timeout → 504+kill, abort → child dead, flattening
  cases, models fellBack marking, no-helper-exports gate, network guard (colab's
  `test/network.mjs` pattern throws on any non-loopback socket).
- Docs/README: prerequisites (install command + login command **verbatim**), options table,
  error expectations, what is *not* supported (tools, images, deltas) — the registry reviewers
  and future-you both read this first.

## 9. Portability map (other harnesses)

The design transfers when a harness exposes three seams. Re-map only these:

| Seam | Magpie | OpenCode 1.x/2.x | Any HTTP gateway (own server, LiteLLM-style) | Claude Code / MCP-shaped |
|---|---|---|---|---|
| Request interception | `auth.loader().fetch` on virtual baseURL | same shape (plugin v1 API; v2 `setup()` shim) | your router registers a handler; the bridge can be a loopback HTTP server (npm-bridges sidecar pattern) | an MCP server exposing one `tools/call` per model, or a Messages-API endpoint the client is pointed at |
| Sign-in / account state | `auth.methods` + `X-Magpie-Sign-In` / `signIn:"expired"` | `auth.methods` (no marking header) | a status endpoint + config flag; expiry = your own re-login prompt | login state file + health tool |
| Concurrency / discovery | `magpie.maxConcurrency`, `provider.models` (+`fellBack`) | `provider.models`, `localModels` (version-dependent) | your own in-plugin cap | MCP `initialize` capabilities / tool list |

Everything else — §1 transport, §2 sentinel-auth rules, §3 process hygiene, §4 pre-200 gating
+ SSE synthesis, §5 status table, §6 catalog, §7 flattening — is harness-independent and was
consistently converged on by plugins that *don't* share a harness (the AI SDK package and the
ACP adapters follow the same lifecycle/error logic as the Magpie plugins).

## 10. `codex-cli` instantiation (what we build next)

> **Status (2026-12-28): built as `magpie-codex-xingchi` (v0.1.0, this repository).** Where this early decision
> record differs from the shipped plugin, the shipped code wins (see the repository README and
> [architecture.md](architecture.md)):
> private `CODEX_HOME` defines `model_providers.xingchi` (Responses
> wire, `env_key` auth — no `codex login` needed); relay key is validated against
> `${baseUrl}/models` and passed via `XINGCHI_RELAY_KEY` env; catalog is the relay `/models`, the
> binary's bundled catalog, or generic defaults. **T3 (`codex app-server --stdio`) is the default**
> (`t3="true"`): pooled process per relay key, relay-side tools via `dynamicTools` (wire `tools[]`
> is exactly the caller's tools), parked tool-call continuation, native `thread/inject_items`
> replay/recovery, live deltas, per-leg HTTP usage from the loopback proxy, images and audio,
> `outputSchema` for `response_format`, per-thread sampling/`tool_choice` overrides via loopback
> `session-id` routing, and **re-anchoring** (`maxRelayTurns`, default 75) onto a fresh thread to
> stay under xingchi's 100-model-turn session cap (`xingchi-turn-guard` cannot do this because
> inner codex HTTP never passes through Magpie's `onProvider` hook). T2 (`codex exec --json`) is
> the fallback. 208 offline tests; the live verification pass was on the pre-rewrite v0.3.0 build.
> Since 2027-01-01 the stream retry budget is the `streamMaxRetries` option (default 0) and the
> Node relay transport runs by default on a Bun host.
> PRs #7 (identity strip v2) and #9 (`stream_max_retries = 4`, later defaulted to 0 via
> `streamMaxRetries`) merged 2026-12-28 — see [README.md](README.md).
> **Options gotcha**: set options with `magpie plugin options <plugin-path> '<json>'` (passed as
> factory's 2nd arg `options`) — `input.magpie.option()` is boolean-only and returns `false` for
> non-switch keys (see `magpie-plugin-contract.md` §Factory and `codex-cli-reference.md` §7.1).

Decision record for the Codex plugin, all from the rules above:

- Provider id `codex-cli`, wire `@ai-sdk/openai-compatible` (Chat Completions), virtual
  baseURL `codex://local/v1`, T2 transport (`codex exec --json`).
- Flags per request: `--json --ephemeral --skip-git-repo-check --ignore-user-config
  --ignore-rules -C <tempdir> -s read-only --web-search disabled --no-subagents
  --disable shell_tool --disable view_image --color never -m <model> [--effort <e>]`,
  prompt on stdin, stdin closed.
- Sentinel: `{type:"success", key:"codex-cli", metadata:{email, plan, codexHome}}` via
  fake-oauth probing `codex login status`; device-code fallback parsing the
  `--device-auth` prompt block.
- Events → text: `item.completed/agent_message.text` (join multiple with `\n`);
  `turn.completed.usage` → `usage` fields map 1:1 to prompt/completion tokens
  (`input_tokens` → `prompt_tokens`, `output_tokens` → `completion_tokens` — already
  includes reasoning; surface `reasoning_output_tokens` in
  `completion_tokens_details.reasoning_tokens`); `turn.failed`/`error` → error path
  (transient `Reconnecting...` error events are NOT terminal — a turn can still complete).
- Pre-200 gate = first JSONL event or exit; keepalive `: ping` every 5 s; hard timeout
  option (default 600 s); cap 2 in-process + `magpie.maxConcurrency: 2`.
- Catalog from `codex debug models` (live) → `--bundled` → static fallback, `fellBack`
  marked; `tool_call:false`, `reasoning:true`, variants from `supported_reasoning_levels`.
- Install: pinned `@openai/codex` linux-arm64 tarball extracted under
  `$XDG_DATA_HOME/magpie-codex-cli/` in the Magpie volume; resolution order
  option → env → that dir → `~/.local/bin` → PATH; missing-binary error carries the install
  command.

## Evidence

- `evidence/fact-auth.md` — credentials/sign-in matrix (10 plugins, quoted shapes)
- `evidence/fact-lifecycle.md` — spawn/kill/env/concurrency matrix
- `evidence/fact-wire-errors.md` — wire + error tables (verbatim chunk shapes, headers)
- `evidence/fact-models-pkg.md` — catalogs, flattening code, packaging, testing
- `evidence/fact-magpie-contract.md` — full Magpie contract cheat sheet
- `evidence/fact-codex-facts.md` — Codex 0.180.0 protocol facts
- `evidence/codex-*.txt|.json|.stderr` — captured from the local 0.180.0 binary
- `prior-art/<slug>.md` — the 14 source-level reports this guide cites
