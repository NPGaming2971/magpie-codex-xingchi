# Codex CLI 0.180.0 — bridge reference

Protocol facts for driving OpenAI Codex CLI as a model backend. Verified against a local
install of `@openai/codex` 0.180.0 (Windows x64 launcher `bin/codex.js` spawning the native
binary; same version ships `@openai/codex-linux-arm64` for the VPS) and the upstream Rust
sources at tag `rust-v0.180.0`. Captured outputs live in [evidence/](evidence/).

## 1. `codex exec` — the one-shot entry point

```
codex exec [OPTIONS] [PROMPT]
```

Prompt: argument, **or** stdin when omitted (and with an explicit `-`), or **appended as a
`<stdin>` block** when both a prompt argument and piped stdin are given
(`evidence/codex-exec-help.txt:13-16`). With stdin and no prompt the CLI prints
`Reading prompt from stdin...` to stderr and starts when stdin closes.
**Always close child stdin** after writing the prompt.

Bridge-relevant flags (all verified in `codex-exec-help.txt`):

| Flag | Why a bridge uses it |
|---|---|
| `--json` | JSONL events on stdout (see §2). Older versions: `--experimental-json` (renamed; ai-sdk provider pins its exec use to the old name, min 0.156.0) |
| `-m/--model <slug>` | select model from catalog (§5) |
| `--effort <level>` | free-form string (`low`…`ultra` per model, §5) |
| `--reasoning-summary none` | suppress reasoning summaries (choices: auto/concise/detailed/none) |
| `--ephemeral` | don't persist session files (note: `--trust` still persists — never pass it) |
| `--skip-git-repo-check` | run outside a git repo |
| `-C/--cd <dir>` | working root; give it a private empty temp dir |
| `-s read-only` | sandbox policy (`read-only` / `workspace-write` / `danger-full-access`) |
| `--ignore-user-config` | skip `$CODEX_HOME/config.toml` (**auth still uses CODEX_HOME**) |
| `--ignore-rules` | skip user/project `.rules` execpolicy files |
| `--web-search disabled` | choices disabled/cached/indexed/live |
| `--no-subagents` | disable collab/subagent tools |
| `--disable shell_tool` / `--disable view_image` | repeatable feature disable (measured in 0.180.0; note prior art says `unified_exec` ignores `--disable`) |
| `--color never` | no ANSI in any output |
| `-o/--output-last-message <file>` | final assistant text also written to file (fallback if stdout parse fails; only written on normal completion — `jsonl_processor.rs:885-893` gates on `emit_final_message_on_shutdown`) |
| `--output-schema <file>` | force structured final output (JSON Schema file) |
| `-i/--image <file>...` | attach images to the prompt |
| `--strict-config` | fail on unknown config keys (useful for detecting a stale pinned config) |
| `-c key=value` | deprecated config overrides — avoid; a bridge should pass flags only |

Subcommands of note: `exec resume [--last] <id>` / `exec fork` (thread continuity if you ever
want it), `exec review`.

## 2. JSONL event schema (`--json`)

From `exec_events.rs` (serde `#[serde(tag="type")]`; items `tag="type"`, snake_case).
Every line is one `ThreadEvent`:

```jsonc
{"type":"thread.started","thread_id":"<uuid>"}          // first event; usable as session id
{"type":"turn.started"}
{"type":"item.started","item":{...}}                     // item in-progress
{"type":"item.updated","item":{...}}                     // e.g. todo list progress
{"type":"item.completed","item":{...}}                   // terminal item
{"type":"turn.completed","usage":{"input_tokens":N,"cached_input_tokens":N,
   "cache_write_input_tokens":N,"output_tokens":N,"reasoning_output_tokens":N}}
{"type":"turn.failed","error":{"message":"..."}}
{"type":"error","message":"..."}                         // fatal stream error
```

`item` = `{ "id": "<item-id>", "type": ..., <payload fields> }` with types
(`ThreadItemDetails`): `agent_message {text, phase?}`, `reasoning {text}`,
`command_execution {command, aggregated_output, exit_code?, status in_progress|completed|failed|declined}`,
`file_change {changes:[{path,kind}], status}`, `mcp_tool_call {server,tool,arguments,progress?,result?,error?,status}`,
`tool_call {tool}`, `function_call_output {name}`, `hook_prompt`, `sub_agent_activity {kind}`,
`collab_tool_call {...}`, `web_search {call_id,query,action,results?}`,
`todo_list {items:[{text,completed}]}`, `error {message, severity?:warning}`.

Bridge rules (from `jsonl_processor.rs` mapping, verified lines 689–805):

- **Answer text**: the `agent_message` items. The *final* answer is the **last** one
  (`final_message` updated at each completed agent_message, line 692-694; `turn.completed`
  may recover a missed one, `recover_final_message` 572-597). Intermediate `agent_message`s
  with `phase:"commentary"` are narration — map to `reasoning_content`/thinking if you want,
  or drop.
- **No token deltas.** `agent_message` appears (completed) only when the whole message is
  done. A T2 bridge streams: keepalive → full content → finish chunk (guide §4). Deltas need
  app-server (§7).
- **Usage** arrives exactly once, in `turn.completed` (accumulated from
  `thread/tokenUsage/updated` deltas, 715-735). Map: `input_tokens`→prompt_tokens (Magpie
  separates `cached_input_tokens`/`cache_write_input_tokens`), `output_tokens`→
  completion_tokens — it is a TOTAL that already includes reasoning (do NOT add
  `reasoning_output_tokens` on top; surface it in `completion_tokens_details.reasoning_tokens`).
- **Failure** is `turn.failed {error.message}` (message may embed details `"msg (details)"`,
  780-795) or a fatal `error` event; `TurnStatus::Interrupted` produces **no** final event —
  treat "process exited 0 without turn.completed" as interruption.
- Warnings (`DeprecationNotice`, etc.) arrive as `item.completed` with
  `type:"error", severity:"warning"` (collect_warning, 605-618) — **non-fatal**, don't fail
  the request on them.
- `model rerouted: from -> to (reason)` is surfaced as an error item too (699-712).
- Unknown event/item types: **ignore**, never crash (forward-compat).

## 3. Auth store and status

- `CODEX_HOME` (default `~/.codex`) holds `auth.json`, `config.toml`, sqlite state.
  `--ignore-user-config` skips `config.toml` but **auth still resolves from CODEX_HOME**
  (help text line 154). A bridge controls identity by setting `CODEX_HOME` in the child env.
- `auth.json` shapes (both seen in the wild; chatgpt-dot-bridge parses both):
  `{"auth_mode":"chatgpt","OPENAI_API_KEY":null,"last_refresh":"…",
    "tokens":{"access_token","refresh_token","id_token","account_id"}}` or flat
  `{access_token, refresh_token}`. `OPENAI_API_KEY` non-null ⇒ API-key mode.
  **The file can be caught mid-write** — retry empty/parse failures (6×100 ms) and keep last
  good (cli-signin-reuse lesson).
- `id_token` JWT claims: `email`, `name`, `exp`, and namespace
  `https://api.openai.com/auth` → `chatgpt_account_id`, `chatgpt_plan_type`
  (observed values incl. `"free"`). Use for account name / plan / expiry. Measured local
  sample: access token exp ≈ 4.2 days out; **the CLI itself refreshes** using the rotating
  refresh token — a bridge must never use that refresh token (rule: guide §2.4).
- Status: `codex login status` → prints `Not logged in` + **exit 1**, or account info + 0.
  `codex logout` removes credentials.

## 4. `codex login --device-auth` (headless sign-in)

From `device_code_auth.rs` (the prompt block, lines 149-163) — printed via `println!` to
**stdout**, ANSI-colored (`\x1b[94m` blue URL/code, `\x1b[90m` gray hints) unless
`--color never`-equivalent applies to login (assume colors; strip ANSI):

```
Welcome to Codex [v<version>]
OpenAI's command-line coding agent

Follow these steps to sign in with ChatGPT using device code authorization:

1. Open this link in your browser and sign in to your account
   <verification_url>

2. Enter this one-time code (expires in 15 minutes)
   <user_code>

Continue only if you started this login in Codex. If a website or another person gave you this code, cancel.
```

- `verification_url` = `<issuer>/codex/device` (production
  `https://auth.openai.com/codex/device`); user first opens it, enters the code.
- Flow: `POST <issuer>/api/accounts/deviceauth/usercode {client_id}` → poll
  `deviceauth/token {device_auth_id, user_code}` every `interval` s until success,
  **max 15 min** (`poll_for_token` 100-147). 403/404 = still pending; other statuses = fatal.
- On success the CLI writes `$CODEX_HOME/auth.json` and exits 0. A bridge's sign-in callback
  spawns this, extracts the first `https://` URL and the code line, shows both to the user,
  and waits for exit (kill on cancel). 404 on the usercode endpoint means device login is
  disabled server-side ("Use the browser login or verify the server URL", line 86).
- Alternatives (both read the secret from **stdin**): `codex login --with-api-key`
  (`printenv OPENAI_API_KEY | codex login --with-api-key`), `--with-access-token`. For a
  Magpie api-type method, `--with-api-key` is the clean way to seed a key the user pastes.
- `exec` without login: **stdout empty, exit 1**, stderr
  `Error: Not logged in. Run \`codex login\` or set CODEX_API_KEY.`
  (captured: `evidence/codex-exec-stdin-not-logged-in.stderr`). Also honored:
  `CODEX_API_KEY` env for exec (per that message) — an escape hatch, not a bridge auth path.

## 5. Model catalog: `codex debug models`

- `codex debug models` — refreshes account, renders the **raw catalog JSON** to stdout:
  `{"models":[...]}`. `--bundled` skips the network and dumps the catalog compiled into the
  binary (works unauthenticated; 1 MB captured locally: `evidence/codex-debug-models-bundled.json`,
  summary `evidence/codex-debug-models-trimmed.json`).
- Per-model fields a bridge reads: `slug`, `display_name`, `description`,
  `visibility` (`"list"` vs `"hide"` — expose only `list`), `supported_in_api`,
  `context_window`, `max_context_window` (872k = extended; advertise base),
  `default_reasoning_level`, `supported_reasoning_levels[{effort,description}]` → model
  `variants`, `service_tiers`, `base_instructions` (huge string; don't ship),
  `input_modalities`, `shell_type`, `tool_mode`.
- Bundled 0.180.0 inventory (15 total, **12 visible**):
  `gpt-6.3-astra` (272k), `gpt-6.2-sol` (500k), `gpt-6.2-astra`, `gpt-6-astra`,
  `gpt-6.1-sol` (500k), `gpt-6.1-terra` (500k), `gpt-6-sol`, `gpt-6-luna`,
  `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5` (272k, levels low..xhigh);
  hidden: `gpt-daybreak-blue-latest`, `gpt-daybreak-red-latest`, `codex-auto-review`.
  Effort levels `low..max|ultra` (+`persistent` on 6.3-astra) — **pass through dynamically**,
  don't hardcode; a plan/entitlement difference changes the list per account (live call is
  account-refreshed).
- `codex debug prompt-input` renders the model-visible prompt list as JSON (useful for
  debugging flattening). `codex doctor` diagnoses install/config/auth/runtime.

## 6. Isolation knobs (config, for completeness)

`--ignore-user-config` covers most of it. If you ever run *with* user config, the relevant
keys (from `config-reference.md`): `approval_policy` (`never` in exec headless),
`sandbox_mode`, `web_search`, `shell_environment_policy.inherit = "none"`
(codexdots passes `-c shell_environment_policy.inherit="none"` to keep gateway env out of
CLI-run commands), `features.*` (multi_agent, rmcp_client…), `model_providers.<id>` for
routing Codex itself at another API (the "gateway" mode — see codex-acp: **Responses wire
only**, `-c model_provider=<id> -c model_providers.<id>…`, headers via env not argv).

## 7. `codex app-server` (T3 upgrade path)

`codex app-server --listen stdio://` (default) — newline-delimited JSON-RPC 2.0; line-split
on `\n` only (U+2028/2029 caveat); `initialize {clientInfo, experimentalApi:true}` →
`initialized` → `thread/start {model, cwd, sandbox, approvalPolicy:"never",
developerInstructions, ephemeral}` → `turn/start {threadId, input:[{type:"text",text}]}` →
notifications (`item/agentMessage/delta`, `item/reasoning/*Delta`, `thread/tokenUsage/updated`,
`turn/completed`) → kill via stdin close + SIGTERM (supervisor timings: 2 s/5 s,
codex-acp `CodexAppServerSupervisor.ts`). Server→client requests
(`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
`item/tool/call`, `account/chatgptAuthTokens/refresh`, …) must be answered or **answered
-32601** or the turn stalls (codexdots recipe). `model/list`, `account/read` (auth probe;
`{refreshToken:true}` lets the CLI refresh its own tokens), `turn/interrupt` for cancel,
`thread/resume`/`thread/fork` for continuity. Also `app-server daemon`, `remote-control`,
and `generate-json-schema`/`generate-ts` for bindings. Experimental label — codex-acp pins
`minimumCodexVersion 0.166.0`; ai-sdk provider checks userAgent ≥ 0.156.0. Providers are
sticky per app-server (thread refuses turns after provider switch, codex-acp
`model_provider_mismatch`).

### 7.1 Relay-side tool loop via `dynamicTools` (measured 0.180.0, `evidence/fact-appserver-dyntools.json`)

This is how a Chat Completions bridge gives the **harness's** tools to the model through a
real codex process (codex does not run the tools — the relay calls them and your bridge runs
them on the client side, replying over HTTP to the harness):

1. `initialize` **must** carry `params.capabilities.experimentalApi = true` and then the
   `initialized` notification. Without it `thread/start` rejects `dynamicTools`.
2. `thread/start { model, cwd, ephemeral: true, approvalPolicy: "never", sandbox: "read-only",
   dynamicTools: [{ type: "function", name, description, inputSchema }] }` — OpenAI Chat
   `tools[].function.parameters` maps to `inputSchema`. The old `tools` key is silently dropped.
3. `turn/start { threadId, input: [{type:"text", text}, ...{type:"localImage", path}] }`.
4. When the model calls a tool, codex sends a server→client request:
   `item/tool/call` with `params: { threadId, turnId, tool, namespace, callId, arguments,
   supportedResultFormat }`. **Hold it open** (park it). Do not answer `-32601` — that only
   applies to interactive prompts you don't bridge.
5. End your HTTP response with `finish_reason: "tool_calls"` and mint a public tool-call id
   per parked RPC (never expose codex's `callId` — map it). Keep the turn open in memory.
6. The harness's next Chat Completions POST carries `role:"tool"` messages with those ids.
   Match them to the still-open turn, reply on the app-server stdin:
   `{ id: <rpc id of item/tool/call>, result: { success: true, contentItems: [{ type: "inputText", text }] } }`
   (or `{ success: false, errorMessage }` on timeout/abort). Codex resumes the **same turn** and
   streams `item/agentMessage/delta` again. Ending the first HTTP response must not kill the
   turn or release its concurrency slot — slot is held until `turn/completed`.

Protocol notes measured on 0.180.0:

- **Parallel tool calls**: several `item/tool/call` requests arrive together. Emit all of
  them in one `tool_calls` response (debounce ~250 ms so a second call arriving right behind
  the first isn't dropped), answer each independently; codex resumes only when every call of
  that leg is answered.
- **Continuation events**: `thread/tokenUsage/updated` carries camelCase `tokenUsage.last`
  (`inputTokens`, `cachedInputTokens`, `outputTokens` — already includes
  `reasoningOutputTokens` — `reasoningOutputTokens`) and `tokenUsage.total` (cumulative for the
  thread). Map `outputTokens` straight to `completion_tokens`, never sum reasoning on top.
  **Timing gotcha (measured)**: codex emits `thread/tokenUsage/updated` for a tool-calling model
  call only when its held `item/tool/call` is answered — i.e. inside the *next* HTTP leg after
  your bridge already sent the `tool_calls` response. To report per-leg usage accurately,
  intercept `/responses` SSE `response.completed.usage` at a local loopback proxy (or time-stamp
  each call's completion) instead of summing `tokenUsage` by event time.
- **`clientInfo.name` sets wire identity**: `initialize.clientInfo.name` populates both the
  native UA segment and `client_metadata.originator`. Pass `{ name: "codex_cli_rs", version: <ver> }`
  so wire `originator` stays `codex_cli_rs` (passing your plugin's name changes `originator`).
- **Model catalog override (`model_catalog_json`)**: config key `model_catalog_json = "<path>"`
  takes a JSON file shaped `{"models":[...]}` (wrapper object required; a bare array fails).
  Derived from `codex debug models --bundled` with per model: delete `tool_mode`, set
  `use_responses_lite:false`, `apply_patch_tool_type:null`, `supports_search_tool:false`,
  `experimental_supported_tools:[]` (and leave `deferred_message_user_tools` unset). Result:
  `gpt-6-sol` and `gpt-6.3-astra` emit `dynamicTools` as standard `type:"function"` entries in
  top-level `tools[]` (`parallel_tool_calls:true`) and return normal `function_call`s, instead of
  nesting them inside `functions.exec` JS code. `tools[]` also contains `message_user` (a built-in
  namespace tool; harmless alongside `dynamicTools`).
- **Sampling & `tool_choice`**: no config keys exist for `temperature`, `top_p`, `max_output_tokens`
  or `tool_choice` (measured via `codex -c <k>=... debug models --bundled`). Because codex sends
  `session-id` header == `prompt_cache_key` == `client_metadata.thread_id` == `threadId`, a loopback
  HTTP pass-through proxy can rewrite `temperature`/`top_p`/`max_output_tokens`/`tool_choice`/
  `parallel_tool_calls` per thread without touching identity headers, `input` or `tools` — and
  without restarting the pooled process (concurrent threads with different settings coexist).
  `response_format` maps natively to `turn/start` `outputSchema` (wire `text.format = {type:"json_schema",...}`).
  `effort` maps to `turn/start` `effort` (`ultra`→`max`); `serviceTier` to `turn/start` `serviceTier`.
  `clientInfo` `config` map on `thread/start` accepts nested objects (`{ project_doc_max_bytes:0,
  features:{multi_agent:false, shell_tool:false}, agents:{enabled:false}, skills:{bundled:{enabled:false},
  include_instructions:false} }`) — required, otherwise codex leaks the host's `~/.agents/skills`
  instructions into `input` (`skills_instructions`). Root TOML also needs `web_search = "disabled"`
  above `[features]` (all root keys must precede section headers).
- **Upstream `response.incomplete` / `reason: "max_messages"`**: seen on xingchi when `tool_choice:
  "required"` is combined with a user prompt telling the model to call a tool only once (or with a
  tiny `max_tokens` starved by reasoning). The model loops inside one turn until hitting upstream
  `max_messages`, codex surfaces `Incomplete response returned, reason: max_messages` as a failed
  turn (`status: "failed"`). Not a bridge bug — keep prompts consistent with `tool_choice` and give
  enough `max_tokens` for reasoning tokens.
- **`turn/interrupt` needs the real `turnId`** from the `turn/start` reply (and notifications
  may carry it before your `turn/start` await resumes — register the thread in your router
  **before** writing `turn/start`). Guard `turn/interrupt` until `turnId` is known.
- **Ephemeral threads cannot be deleted**: `thread/delete` fails with "thread is not
  persisted" — just let ephemeral threads be garbage-collected; never call `thread/unsubscribe`
  to "cancel" (it only detaches notification routing).
- **Park timeout**: measured on 0.180.0 (`SLOWCONT=1 node test/e2e-tools.mjs`): a `item/tool/call`
  held unanswered for **90 s** AND for **360 s** (`SLOWCONT_SEC=360`) survived with the turn still
  live (`activeTurns=1`, `parkedCount=1`) and resumed immediately when answered
  (`TOOLRESULT<21C>`) with exactly two relay requests. Codex's ceiling beyond 360 s is unmeasured;
  bridge `contTtlSeconds` default is 300 s and re-arms per leg.
- **Pool lifetime**: `codex app-server --stdio` does NOT exit after `turn/completed`; it stays
  up and serves many threads. Reuse one process per account (CODEX_HOME per relay/UA). Keep
  `model_provider` constant and set `base_url` per account: when the relay URL, UA or context
  window changes for that account, interrupt its live turns and respawn the child with the new
  `config.toml` (threads bind to the provider they started with — `model_provider_mismatch`).
  Kill by closing stdin + taskkill/SIGKILL tree on Windows (killing the `.cmd` shim alone
  orphans the node/codex.exe child).
- **MCP-over-loopback is a dead end** for harness tools: codex connects to the MCP server
  itself and rejects host-routed callbacks (`unsupported call`). `dynamicTools` is the native path.
- **Model tiers differ in how tools reach the wire (and how to normalize them)**: natively
  `gpt-5.5` advertises `dynamicTools` in Responses `tools[]` while `gpt-6-sol` / `gpt-6.3-astra`
  (`tool_mode=code_mode_only`) nest tools inside `functions.exec` JS code (or send none). With
  the sanitized `model_catalog_json` (above), all of them advertise `dynamicTools` in standard
  top-level `tools[]` and emit `function_call` — verified both against a local mock relay and
  live on xingchi (`gpt-6.3-astra` tool round-trip).
- **Windows spawn environment for `app-server`** (measured 2026-12-26, 0.180.0):
  - `TMPDIR`/`TEMP`/`TMP` must be a **real Windows path** (`C:\...\Temp`), not `/tmp` — with
    `/tmp` codex fails sqlite state-DB migration 23 with `SQLITE_CANTOPEN` ("unable to open
    database file") and exits 1 during startup.
  - `CODEX_HOME` must exist; codex warns (non-fatal) that helper binaries aren't created if
    `CODEX_HOME` is under the system temp directory.
  - Pass the relay key via env (`env_key = "XINGCHI_RELAY_KEY"` in `config.toml`) and never in
    argv.
- Reference implementation: `lib/appserver.mjs` + `index.mjs` (`t3=true`) in this repository.


## 8. Package layout & binary resolution

npm: `@openai/codex` (launcher `bin/codex.js` spawns the platform package's native binary) +
`@openai/codex-<os>-<arch>` per platform (e.g. `@openai/codex@0.180.0-linux-arm64`, glibc
`aarch64-unknown-linux-musl` vendor dir). Inside:
`vendor/<triple>/{bin/codex, codex-resources, codex-path, codex-package.json}` —
`codex-resources`/`codex-path` must stay next to the binary (zsh/bwrap helpers live there).
Bridge resolution order (prior art consensus): explicit option → env (`CODEX_BIN`) →
plugin-owned dir → `~/.local/bin/codex` → PATH (verify `codex --version`). Windows: prefer
`codex.exe`, else run `bin/codex.js` via `process.execPath`. VPS deploy plan used here:
extract the platform tarball once into `/config/data/magpie-codex-cli/` (Magpie volume,
chown 65532), point the option there — plugin `fetch` then spawns
`.../vendor/aarch64-unknown-linux-musl/bin/codex` directly (skip the node launcher).

## 9. Measured error strings (match on these)

| Situation | Output | Exit |
|---|---|---|
| exec, not logged in | stderr ``Error: Not logged in. Run `codex login` or set CODEX_API_KEY.`` | 1 |
| login status, not logged in | stdout `Not logged in` | 1 |
| exec, prompt arg + open stdin | stderr `Reading additional input from stdin. Close stdin to start the turn.` | — |
| exec, stdin only | stderr `Reading prompt from stdin...` | — |
| in-band turn failure | `{"type":"turn.failed","error":{"message":…}}` | 1 |
| auth regex used by ai-sdk to classify | `/login|auth|unauthorized|not\s+logged/i` | — |

Classify per guide §5: rows 1-2 (and turn.failed messages matching that regex) → 401 +
`X-Magpie-Sign-In: expired`; everything else → kept.

## 10. Version-pin notes

- Everything above: **0.180.0 exactly** (2026-12). `--json` name stable since ~0.156
  (`--experimental-json` alias period); app-server protocol v2 required ≥0.156/0.166 by
  third-party wrappers; device-auth prompt wording from the pinned Rust source tag.
- Model slugs change per release — never hardcode the catalog; fetch
  `codex debug models` with `--bundled` fallback and a static floor list marked `fellBack`.
- `--disable <feature>` semantics drift (e.g. `unified_exec` ignores it in 0.180) — re-check
  when bumping the pinned CLI.
