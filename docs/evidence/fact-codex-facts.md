# Fact sheet: OpenAI Codex CLI 0.180.0 protocol reference for a CLI → model bridge

Scope: `codex exec` JSONL mode first, `codex app-server` second. Snapshot 2026-12-25. Every claim is cited to a file in this workspace (`<file>:<line>` or `<file> §section`); "prior art" marks third-party reports, not captures of 0.180.0. No emails, account ids, tokens or keys are reproduced.

## 0. Evidence map

| File | What it is |
|---|---|
| `exec_events.rs` | Rust source of the `codex exec` JSONL event schema (`ThreadEvent`, `ThreadItem`, `Usage`) |
| `jsonl_processor.rs` | Rust source that maps app-server notifications to exec JSONL and chooses the final message |
| `device_code_auth.rs` | Rust source of `codex login --device-auth` prompt and polling |
| `noninteractive.md` | Official non-interactive-mode docs (stdin, `--json`, auth, CI) |
| `config-reference.md` | Official `config.toml` / `requirements.toml` reference |
| `docs/evidence/codex-*.txt` | Captured `--help` output, stderr captures, trimmed/bundled model catalogs |
| `prior-art/*.md` | Third-party reports: `ai-sdk-provider-codex-cli`, `codex-acp`, `codexdots`, `chatgpt-dot-bridge`, `cloud-agents`, `SYNTHESIS` |
| `node_modules/@openai/codex*` | npm package 0.180.0, launcher and Windows vendor tree |

## 1. `codex exec` CLI contract (captured 0.180.0)

### 1.1 Bridge-relevant flags

| Flag | Exact semantics | Source |
|---|---|---|
| `[PROMPT]` | Initial instructions. If omitted or `-`, read from stdin. If stdin is piped **and** a prompt is given, stdin is appended as a `<stdin>` block | `codex-exec-help.txt:13-16` |
| `--json` | "Print events to stdout as JSONL" | `codex-exec-help.txt:169-170` |
| `-o, --output-last-message <FILE>` | File where the last agent message is written; also still printed to stdout | `codex-exec-help.txt:172-173`; `noninteractive.md:96` |
| `--output-schema <FILE>` | JSON Schema for the model's final response shape; not supported with `review` | `codex-exec-help.txt:159-161` |
| `-m, --model <MODEL>` | Model the agent should use | `codex-exec-help.txt:96-97` |
| `-c, --config <key=value>` | Deprecated; overrides a legacy config key. Dotted paths; parsed as TOML, else literal string | `codex-exec-help.txt:19-23` |
| `-s, --sandbox <MODE>` | `read-only`, `workspace-write`, `danger-full-access` | `codex-exec-help.txt:109-112` |
| `--approve-for-me` | Routes approval requests through automatic review using the workspace-write sandbox | `codex-exec-help.txt:114-115` |
| `--dangerously-bypass-approvals-and-sandbox` | Skip prompts and sandboxing; intended only in externally sandboxed environments | `codex-exec-help.txt:117-119` |
| `--web-search <MODE>` | `disabled`, `cached`, `indexed`, `live`; "Full access can promote cached to live" | `codex-exec-help.txt:25-28` |
| `--approvals-reviewer <R>` | `user`, `auto-review`, `auto_review`; saved on resume | `codex-exec-help.txt:30-33` |
| `--enable` / `--disable <FEATURE>` | Enable/disable a feature (repeatable) | `codex-exec-help.txt:35-39` |
| `--subagents` / `--no-subagents` | Default for a new local thread; with legacy-tool-selection models, `features.multi_agent=false` can keep the tools disabled; `features.multi_agent_v2` takes precedence over `--no-subagents` | `codex-exec-help.txt:50-60` |
| `--reasoning-summary` | `auto`, `concise`, `detailed`, `none` | `codex-exec-help.txt:68-71` |
| `--verbosity` | `low`, `medium`, `high` | `codex-exec-help.txt:73-76` |
| `--effort <LEVEL>` | Reasoning effort for the conversation (e.g. `high`) | `codex-exec-help.txt:78-79` |
| `-i, --image <FILE>...` | Attach image(s) to the initial prompt | `codex-exec-help.txt:93-94` |
| `--oss` / `--local-provider` | Open-source provider; `lmstudio` or `ollama` | `codex-exec-help.txt:99-104` |
| `-p, --profile <NAME>` | Layer `$CODEX_HOME/<name>.config.toml` over base config | `codex-exec-help.txt:106-107` |
| `-C, --cd <DIR>`, `--add-dir <DIR>` | Working root; additional writable dirs | `codex-exec-help.txt:125-132` |
| `--skip-git-repo-check` | Allow running outside a Git repository | `codex-exec-help.txt:143-144`; `noninteractive.md:196-198` |
| `--trust`, `--ephemeral` | Save project trust (trust persists even with `--ephemeral`); no session files on disk | `codex-exec-help.txt:146-151`; `noninteractive.md:66-68` |
| `--ignore-user-config`, `--ignore-rules` | Skip `$CODEX_HOME/config.toml` (auth still uses `CODEX_HOME`); skip execpolicy `.rules` | `codex-exec-help.txt:153-157`; `noninteractive.md:70` |
| `--color <COLOR>` | `always`, `never`, `auto` (default `auto`) | `codex-exec-help.txt:163-167` |
| `--remote <ADDR>`, `--remote-auth-token-env <VAR>` | Connect to an existing app server; bearer-token env var | `codex-exec-help.txt:81-87` |
| `--strict-config` | Error on unrecognized `config.toml` fields | `codex-exec-help.txt:89-91` |
| `--service-tier`, `--read-memories`/`--no-read-memories` | Request tier (e.g. `fast`, `flex`); read/skip saved memories | `codex-exec-help.txt:41-48` |
| `--cloud`, `--env <ENV_ID>` | Open session on Codex Cloud; saved Cloud environment | `codex-exec-help.txt:62-66` |
| `--worktree`, `--thread-source`, `--dangerously-bypass-hook-trust`, `--cyber-access-program` | Managed Git worktree; source classification; run hooks without persisted trust; Cyber program `standard\|daybreak_blue\|daybreak_red` (OpenAI provider only) | `codex-exec-help.txt:121-141` |
| `resume`, `fork`, `review` | Subcommands; `resume --last` picks the most recent session | `codex-exec-help.txt:6-10`; `noninteractive.md:181-194` |

`--full-auto` is no longer supported; use `--sandbox workspace-write` or `--approve-for-me` (`noninteractive.md:62-64`). `codex exec` help does **not** list `-a/--ask-for-approval` or `--search`; those appear only on top-level `codex` (`codex-help.txt:117-127`). Top-level `-a` values are `on-request` and `never`; `--search` enables live web search with no per-call approval (`codex-help.txt:117-127`).

### 1.2 Prompt argument vs stdin

- Piped stdin + prompt argument: prompt is the instruction, piped content is additional context; docs say it is appended as a `<stdin>` block (`noninteractive.md:41`; `codex-exec-help.txt:14-16`).
- Omitted prompt or `codex exec -`: prompt is read from stdin; `-` forces it explicitly (`noninteractive.md:383-400`).
- Default sandbox is read-only (`noninteractive.md:55`). Prior art reports that its headless exec wrapper forces approval `never` internally (`ai-sdk-provider-codex-cli.md:44`).

Captured stderr on an unauthenticated run (stdout empty in both cases):

```text
# prompt arg + piped stdin (codex-exec-not-logged-in.stderr:1-2)
Reading additional input from stdin. Close stdin to start the turn.
Error: Not logged in. Run `codex login` or set CODEX_API_KEY.

# stdin-only prompt (codex-exec-stdin-not-logged-in.stderr:1-2)
Reading prompt from stdin...
Error: Not logged in. Run `codex login` or set CODEX_API_KEY.
```

## 2. `codex exec --json` event schema (`exec_events.rs`)

### 2.1 Top-level `ThreadEvent` (`#[serde(tag = "type")]`, explicit renames)

| `type` | Payload | Meaning |
|---|---|---|
| `thread.started` | `thread_id: String` | First event; thread id for later resume (`exec_events.rs:13-15,40-44`) |
| `turn.started` | `{}` (empty struct) | New prompt being processed (`exec_events.rs:16-19,46-48`) |
| `turn.completed` | `usage: Usage` | Typically right after the assistant response (`exec_events.rs:20-22,50-53`) |
| `turn.failed` | `error: ThreadErrorEvent` | Turn failed (`exec_events.rs:23-25,55-58`) |
| `item.started` | `item: ThreadItem` | Item added, usually in-progress (`exec_events.rs:26-28,76-79`) |
| `item.updated` | `item: ThreadItem` | Item changed (`exec_events.rs:29-31,86-89`) |
| `item.completed` | `item: ThreadItem` | Item terminal state (`exec_events.rs:32-34,81-84`) |
| `error` | `ThreadErrorEvent` (`message`) | Unrecoverable stream error emitted directly (`exec_events.rs:35-37,91-95`) |

`ThreadErrorEvent` has only `message: String` (`exec_events.rs:91-95`). `Usage` fields: `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens` (`#[serde(default)]`), `output_tokens`, `reasoning_output_tokens`, all `i64` (`exec_events.rs:60-74`).

### 2.2 `ThreadItem` and `ThreadItemDetails`

`ThreadItem` = `{ id: String, #[serde(flatten)] details: ThreadItemDetails }`; `ThreadItemDetails` is `#[serde(tag = "type", rename_all = "snake_case")]` (`exec_events.rs:97-117`). Wire shape: `{"id":"...","type":"...",...payload}`.

| `type` | Fields |
|---|---|
| `agent_message` | `text: String`; `phase: Option<MessagePhase>` (default, omitted when absent) (`exec_events.rs:157-166`) |
| `reasoning` | `text: String` (processor joins summary lines with `\n`; empty summaries dropped) (`exec_events.rs:168-172`; `jsonl_processor.rs:172-181,518-522`) |
| `command_execution` | `command: String`, `aggregated_output: String`, `exit_code: Option<i32>`, `status: in_progress\|completed\|failed\|declined` (`exec_events.rs:174-192`) |
| `file_change` | `changes: [{path, kind: add\|delete\|update}]`, `status: in_progress\|completed\|failed` (`exec_events.rs:194-224`) |
| `mcp_tool_call` | `server`, `tool`, `arguments: JsonValue` (default), `progress: Option<String>` (omitted if none), `result: Option<{content: JsonValue[], _meta?: JsonValue, structured_content: Option<JsonValue>}>`, `error: Option<{message}>`, `status: in_progress\|completed\|failed` (`exec_events.rs:226-245,301-338`) |
| `tool_call` | `tool: String`; no raw inputs/outputs (`exec_events.rs:132-135`) |
| `function_call_output` | `name: String`; a result supplied to the thread, not an invocation (`exec_events.rs:136-139`) |
| `hook_prompt` | unit variant (no payload) (`exec_events.rs:140`) |
| `sub_agent_activity` | `kind: interacted\|interrupted\|completed` (`exec_events.rs:141-143,247-254`) |
| `collab_tool_call` | `tool` (see below), `sender_thread_id`, `receiver_thread_ids: String[]`, `prompt: Option<String>`, `agents_states: map<threadId,{status, message}>`, `status: in_progress\|completed\|failed\|interrupted` (`exec_events.rs:236-245,283-299`) |
| `web_search` | `call_id`, `query`, `action: WebSearchAction`, `results: Option<JsonValue[]>` (omitted if none) (`exec_events.rs:340-351`) |
| `todo_list` | `items: [{text: String, completed: bool}]` (`exec_events.rs:369-379`) |
| `error` | `message: String`; `severity: Option<"warning">` (omitted if none; only variant is `Warning`) (`exec_events.rs:353-367`) |

Enum values (all `snake_case`): `collab_tool_call.tool` = `spawn_agent`, `send_input`, `wait`, `close_agent`, `send_message`, `followup_task`, `interrupt_agent`, `list_agents` (`exec_events.rs:256-268`); agent states = `pending_init`, `running`, `interrupted`, `completed`, `errored`, `shutdown`, `not_found` (`exec_events.rs:270-281`). `WebSearchAction` is defined in `codex_protocol::models`; the processor maps app-server actions `Search{query,queries}`, `OpenPage{url}`, `FindInPage{url,pattern}`, `Other` (`jsonl_processor.rs:324-343`). `MessagePhase` is also external and its values are not in the provided files.

### 2.3 serde notes

- `Option` fields serialize as `null` unless marked `skip_serializing_if = "Option::is_none"`; skipped fields are `agent_message.phase`, `mcp_tool_call.progress`, `result._meta`, `web_search.results`, `error.severity`.
- `_meta` is the only renamed field (`#[serde(rename = "_meta")]`, `exec_events.rs:312`).
- `cache_write_input_tokens` has `#[serde(default)]` for reading but no skip, so current serialization includes it.

### 2.4 Example JSONL (`noninteractive.md:86-94`)

```jsonl
{"type":"thread.started","thread_id":"0199a213-81c0-7800-8aa1-bbab2a035a53"}
{"type":"turn.started"}
{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"bash -lc ls","status":"in_progress"}}
{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"Repo contains docs, sdk, and examples directories."}}
{"type":"turn.completed","usage":{"input_tokens":24763,"cached_input_tokens":24448,"output_tokens":122,"reasoning_output_tokens":0}}
```

The docs sample omits `cache_write_input_tokens`, `aggregated_output` and `exit_code`; the current Rust structs include them (the last two as `""` / `null` when absent). `agent_message` appears only at `item.completed` in the processor (`jsonl_processor.rs:502-515`; prior art `ai-sdk-provider-codex-cli.md:35`).

## 3. `jsonl_processor.rs` — emission, final message, shutdown

- **stdout**: `emit()` serializes one `ThreadEvent` per line with `serde_json::to_string` and writes it via `self.output.stdout(line)`. On serialization failure it emits `{"type":"error","message":"failed to serialize exec json event: {err}"}` (`jsonl_processor.rs:140-149`).
- **stderr**: not written by this file; docs say progress streams to stderr while stdout carries only the final message (or JSONL under `--json`) (`noninteractive.md:27,82`).
- **Item ids**: generated as `item_{n}` from an `AtomicU64` starting at 0 (`jsonl_processor.rs:136-138`).
- **Started/completed filtering**: `agent_message` and `reasoning` are never emitted as `item.started`; empty reasoning summaries are dropped. App-server `UserMessage`, `Plan`, `EnteredReviewMode`, `ExitedReviewMode`, `ContextCompaction` map to nothing; `SubAgentActivity::Started` returns nothing (handled separately) (`jsonl_processor.rs:172-181,369-387,502-535`).
- **Spawn**: first sight of `SubAgentActivity::Started` emits an `item.started` + `item.completed` pair for a `collab_tool_call` with `tool: "spawn_agent"` (`jsonl_processor.rs:537-570`).
- **MCP progress**: `McpToolCallProgress` sets `progress` and emits `item.updated` only when the trimmed message is non-empty and changed (`jsonl_processor.rs:673-688`).
- **Todo list**: the first `TurnPlanUpdated` emits `item.started`, later ones emit `item.updated`; `turn.completed` closes it with `item.completed` (`jsonl_processor.rs:746-755,807-832`).
- **Warnings / non-fatal errors**: `ConfigWarning`, `Warning`, `DeprecationNotice` become `item.completed` with `type: "error"`, `severity: "warning"`; `Error` becomes a top-level `error` event and is remembered as `last_critical_error`; `ModelRerouted` becomes an `error` item without severity, message `model rerouted: {from} -> {to} ({reason:?})` (`jsonl_processor.rs:605-658,699-713`).
- **Raw tool calls**: `RawResponseItemCompleted` maps untracked `ResponseItem`s to `tool_call` items (`local_shell`, `tool_search`, `image_generation`, `exec`, etc.); Code Mode `exec` emits `item.started` early and completes on its output (`jsonl_processor.rs:390-483`).
- **Final message**: last `item.completed` `agent_message` sets `final_message`; `turn.started` resets it to `None`. On `turn.completed`, `recover_final_message` scans `turn.items` in reverse: first `agent_message` (emitted if its id differs from the last one) else last `plan` text; if found it becomes `final_message` (`jsonl_processor.rs:517-535,572-597,689-698,833-840`).
- **`--output-last-message`**: `print_final_output` calls `handle_last_message(final_message, path, file)` only when `emit_final_message_on_shutdown` is true (set only for `TurnStatus::Completed`), a path was given, and output exists; `handle_last_message` is in `event_processor.rs` (not provided). Docs say the message is still printed to stdout (`jsonl_processor.rs:764-804,885-893`; `noninteractive.md:96`).
- **Turn end**: `Completed` → `turn.completed` + `CodexStatus::InitiateShutdown`; `Failed` → `final_message=None`, `turn.failed` with error from `turn.error` (plus ` ({additional_details})`), else `last_critical_error`, else `"turn failed"`; `Interrupted` → `final_message=None` and shutdown **without** a `turn.*` event; `InProgress` → `Running` (`jsonl_processor.rs:764-804`).
- **Exit codes**: this file exposes only `CodexStatus::{Running, InitiateShutdown}` (`jsonl_processor.rs:30,107-110`); numeric process exit codes for `exec` are not present in the provided sources. `codex exec` exits with an error when a `required = true` MCP server fails to initialize (`noninteractive.md:72`).

## 4. Usage and failure shapes

`turn.completed.usage` is accumulated from `ThreadTokenUsageUpdated` deltas of `token_usage.total` (compaction resets are clamped to 0) and moved out on completion (`jsonl_processor.rs:715-735,772-774`). Schematic below combines the docs sample (`noninteractive.md:93`) with the `cache_write_input_tokens` field (`exec_events.rs:68-69`); failure shapes are from `exec_events.rs:55-58,91-95`:

```json
{"type":"turn.completed","usage":{"input_tokens":24763,"cached_input_tokens":24448,"cache_write_input_tokens":0,"output_tokens":122,"reasoning_output_tokens":0}}
{"type":"turn.failed","error":{"message":"..."}}
{"type":"error","message":"..."}
```

`turn.failed.error` uses the same `{message}` object as top-level `error` (`exec_events.rs:55-58,91-95`).

## 5. Auth

### 5.1 `CODEX_HOME` and `auth.json`

- User config is `~/.codex/config.toml`; profile files are `$CODEX_HOME/<name>.config.toml` (`config-reference.md:77,87-88`). `--ignore-user-config` skips `config.toml` but auth still uses `CODEX_HOME` (`codex-exec-help.txt:153-154`).
- `cli_auth_credentials_store` (`file | keyring | auto | ephemeral`): `file` uses `CODEX_HOME/auth.json`; `ephemeral` keeps credentials in memory (`config-reference.md:2259-2262`).
- Observed layout in the `emptyhome/auth.json` fixture (ChatGPT mode): top-level `OPENAI_API_KEY` (null), `auth_mode` (`"chatgpt"`), `last_refresh`, `tokens{access_token, account_id, id_token, refresh_token}`; token values in that fixture are placeholders. Forced login method accepts `chatgpt | api` (`config-reference.md:2076-2078`; `codex-app-server-help.txt:19-24`).
- Prior art parses both `{tokens:{access_token,refresh_token,id_token,account_id}}` and flat `{access_token/access, refresh_token/refresh}` shapes (`chatgpt-dot-bridge.md:14`); `codexdots` accepts `tokens.access_token`, `access_token`, or `OPENAI_API_KEY` (`codexdots.md:14`).
- Treat `~/.codex/auth.json` as a password; it contains access tokens (`noninteractive.md:169-170`).

### 5.2 `id_token` claims

JWT claims decoded by prior art (`claims.js:9-19`; `chatgpt-dot-bridge.md:45`; `SYNTHESIS.md:82`): top-level `email`, `iss`, `aud`, `exp`, `iat`, `sub`; namespaced `https://api.openai.com/auth` containing `chatgpt_account_id`, `chatgpt_user_id`, `chatgpt_plan_type`, `is_fedramp`; `tokens.account_id` is compared to the access-token `sub` or `chatgpt_account_id`. Plan and email are used for account naming (`SYNTHESIS.md:82-83`).

### 5.3 Token refresh

- The CLI owns renewal: run Codex so it refreshes `auth.json` in place, then persist the updated file between CI runs (`noninteractive.md:172-175`).
- App-server: `account/read({refreshToken:true})` refreshes/reuses login; `account/read({refreshToken:false})` reads status (`codex-acp.md:13,35`). Server-initiated `account/chatgptAuthTokens/refresh` lets the client supply `{accessToken, chatgptAccountId, chatgptPlanType}`; the ai-sdk provider's default is JSON-RPC error `-32603` `"Auth token refresh not supported by this client"` (`ai-sdk-provider-codex-cli.md:17`).
- Prior art warns never to spend the CLI's rotating refresh token; if refreshing independently it POSTs `https://auth.openai.com/oauth/token` with `grant_type:"refresh_token"` and `client_id:"app_EMoamEEZ73f0CkXaXp7hrann"` (`chatgpt-dot-bridge.md:16,44,46`).

### 5.4 `codex login` commands and status

`codex login [OPTIONS] [COMMAND]`; subcommands `status`, `help`. Options: `--with-api-key` (read key from stdin, e.g. `printenv OPENAI_API_KEY | codex login --with-api-key`), `--with-access-token` (read token from stdin, e.g. `printenv CODEX_ACCESS_TOKEN | ...`), `--device-auth` (no help text), `-c/--config`, `--enable`, `--disable` (`codex-login-help.txt:1-33`). `codex logout` removes stored credentials (`codex-help.txt:13`).

Measured `codex login status` (prior art, codex 0.x, 2026-10-12): stdout `""`, stderr `"Logged in using ChatGPT\n"`, exit 0; the logged-out path is `"Not logged in\n"` with non-zero exit (exit 1 in the plugin's fixture) (`prior-art/cloud-agents/repo/providers/codex-cloud.mjs:297-300`; `.../codex-cloud.test.mjs:315-325`). Checks must read stderr, not just stdout.

### 5.5 `codex login --device-auth` (`device_code_auth.rs`)

Prompt printed with `println!` (the format string starts with a leading newline; ANSI gray `\x1b[90m`, blue `\x1b[94m`, reset `\x1b[0m`; version from `CARGO_PKG_VERSION`) (`device_code_auth.rs:15-17,149-163`):

```text
Welcome to Codex [v<version>]
OpenAI's command-line coding agent

Follow these steps to sign in with ChatGPT using device code authorization:

1. Open this link in your browser and sign in to your account
   <verification_url>

2. Enter this one-time code (expires in 15 minutes)
   <user_code>

Continue only if you started this login in Codex. If a website or another person gave you this code, cancel.
```

| Step | Exact behavior | Source |
|---|---|---|
| Request code | `POST {issuer}/api/accounts/deviceauth/usercode` JSON `{"client_id":...}`; response `{device_auth_id, user_code, interval}` (`user_code` accepts alias `usercode`; `interval` is a string parsed to `u64`) | `device_code_auth.rs:27-53,63-97,165-180` |
| URL | `{issuer}/codex/device` (issuer = `ServerOptions.issuer`, trailing `/` trimmed) | `device_code_auth.rs:166,174-179` |
| Poll | `POST {issuer}/api/accounts/deviceauth/token` JSON `{"device_auth_id","user_code"}` | `device_code_auth.rs:100-129` |
| Retry / timeout | HTTP 403 or 404 → sleep `interval` seconds, retry; max wait `15 * 60` s → error `"device auth timed out after 15 minutes"`; other status → `"device auth failed with status {status}"` | `device_code_auth.rs:108-147` |
| Errors | 404 on usercode: `"device code login is not enabled for this Codex server. Use the browser login or verify the server URL."`; other: `"device code request failed with status {status}"` | `device_code_auth.rs:81-93` |
| Exchange | Success returns `{authorization_code, code_challenge, code_verifier}`; exchange with redirect `{issuer}/deviceauth/callback`; failure `"device code exchange failed: {err}"`; workspace check uses `forced_chatgpt_workspace_id`; tokens persisted with no API key | `device_code_auth.rs:55-60,182-227` |

The `user_code` format is server-defined; only expiry (15 minutes) is fixed in this file.

### 5.6 API key env and "Not logged in"

- `CODEX_API_KEY` is for one invocation; supported by `codex exec`, `codex review`, the TS SDK, and `codex exec-server --remote`. Do not expose `OPENAI_API_KEY`/`CODEX_API_KEY` as job-level CI env vars (`noninteractive.md:145-158`).
- App-server API-key login uses `account/login/start {type:"apiKey"}`; key source is `_meta["api-key"].apiKey`, else `CODEX_API_KEY`, else `OPENAI_API_KEY` (`codex-acp.md:13`).
- Unauthenticated `codex exec` prints ``Error: Not logged in. Run `codex login` or set CODEX_API_KEY.`` on stderr with empty stdout (`codex-exec-not-logged-in.stderr:2`).

## 6. `codex debug models`

`codex debug` has `models`, `app-server`, `prompt-input` (`codex-debug-help.txt:5-9`). `codex debug models` = "Render the raw model catalog as JSON"; `--bundled` = "Skip refresh and dump only the bundled catalog shipped with this binary" (`codex-debug-models-help.txt:1-7`). Prior art runs `codex debug models --bundled` with a 10 s timeout and can pass a merged catalog back via `-c model_catalog_json=<file>` (`codex-acp.md:16`).

Raw bundled dump (`codex-debug-models-bundled.json`) is `{"models":[...]}` with 15 entries; entries have 37–40 keys each (trimmed `keys` equals the raw key count), including `slug`, `display_name`, `description`, `visibility`, `supported_in_api`, `priority`, `default_reasoning_level`, `supported_reasoning_levels` (array of `{effort, description}`), `context_window`, `max_context_window`, `input_modalities`, `supports_parallel_tool_calls`, `shell_type`, `service_tiers`, `additional_speed_tiers`, `base_instructions`, `tool_mode`, `multi_agent_version`. The trimmed evidence file (`codex-debug-models-trimmed.json`) adds `count: 15`, renames `supported_reasoning_levels` → `reasoning_levels` (strings), and adds `keys` = entry key count.

| slug | visibility | context_window | max_context_window | default effort | supported efforts | priority |
|---|---|---|---|---|---|---|
| `gpt-6.3-astra` | list | 272000 | 872000 | low | low, medium, high, xhigh, max, ultra, persistent | 1 |
| `gpt-6.2-sol` | list | 500000 | 872000 | low | low, medium, high, xhigh, max, ultra | 2 |
| `gpt-6.2-astra` | list | 272000 | 872000 | low | low, medium, high, xhigh, max, ultra | 3 |
| `gpt-6-astra` | list | 272000 | 872000 | low | low, medium, high, xhigh, max, ultra | 6 |
| `gpt-6.1-sol` | list | 500000 | 872000 | low | low, medium, high, xhigh, max, ultra | 5 |
| `gpt-6.1-terra` | list | 500000 | 872000 | low | low, medium, high, xhigh, max, ultra | 4 |
| `gpt-6-sol` | list | 272000 | 872000 | medium | low, medium, high, xhigh, max, ultra | 7 |
| `gpt-6-luna` | list | 272000 | 872000 | medium | low, medium, high, xhigh, max | 8 |
| `gpt-5.6-sol` | list | 272000 | 872000 | low | low, medium, high, xhigh, max, ultra | 9 |
| `gpt-5.6-terra` | list | 272000 | 872000 | medium | low, medium, high, xhigh, max, ultra | 10 |
| `gpt-5.6-luna` | list | 272000 | 872000 | medium | low, medium, high, xhigh, max | 11 |
| `gpt-daybreak-blue-latest` | hide | 272000 | 872000 | low | low, medium, high, xhigh, max, ultra | 12 |
| `gpt-daybreak-red-latest` | hide | 372000 | 372000 | medium | low, medium, high, xhigh, max, ultra | 13 |
| `gpt-5.5` | list | 272000 | 272000 | medium | low, medium, high, xhigh | 14 |
| `codex-auto-review` | hide | 272000 | 872000 | medium | low, medium, high, xhigh, max | 43 |

All 15 have `supported_in_api: true` (`codex-debug-models-bundled.json`; `codex-debug-models-trimmed.json:1-30,377`). Prior art also exposes `model/list` via app-server (see §8).

## 7. Isolation config keys (`config-reference.md`)

| Key | Type / values | Semantics | Exec flag coverage |
|---|---|---|---|
| `approval_policy` | `on-request \| never \| {granular = {sandbox_approval, rules, mcp_elicitations, request_permissions, skill_approval}}` | When to pause for approval; `untrusted` unsupported, `on-failure` deprecated; `never` for non-interactive | No dedicated exec flag in exec help; set with `-c approval_policy=...` (`ai-sdk-provider-codex-cli.md:9`). `--approve-for-me` = auto review + workspace-write; bypass flag skips all |
| `approvals_reviewer` | `user \| auto_review` | Who reviews eligible requests | `--approvals-reviewer` (`user`, `auto-review`, `auto_review`) |
| `sandbox_mode` | `read-only \| workspace-write \| danger-full-access` | Filesystem/network sandbox | `-s, --sandbox` |
| `sandbox_workspace_write.*` | `writable_roots`, `network_access`, `exclude_tmpdir_env_var`, `exclude_slash_tmp` | Workspace-write details | `--add-dir` adds writable roots |
| `web_search` | `disabled \| cached \| indexed \| live` | Default `cached`; full-access sandbox defaults to `live`; `disabled` removes the tool | `--web-search`; top-level `--search` = live |
| `tools.web_search` | `bool \| {context_size = low\|medium\|high, allowed_domains, location}` | Search context/domain/location filters | No dedicated exec flag |
| `shell_environment_policy.inherit` | `all \| core \| none` | Baseline env inherited by spawned subprocesses | No flag; `-c shell_environment_policy.inherit="none"` (`codexdots.md:7,36`) |
| `shell_environment_policy.ignore_default_excludes` | bool, default `true` | Keep vars containing `KEY`, `SECRET`, `TOKEN`; set false to auto-exclude | No flag |
| `shell_environment_policy.filters` | `map<string, include \| exclude>` | Case-insensitive allow/exclude patterns; don't mix with legacy arrays | No flag |
| `shell_environment_policy.set` | `map<string,string>` | Values injected after exclusions | No flag |
| `features.shell_tool` | bool, default on | Command execution tools | `--disable shell_tool` |
| `features.view_image` | bool, default `true` | Built-in `view_image` tool | `--disable view_image` |
| `features.unified_exec` | bool, stable, enabled on all platforms | Resumable execution; **"User opt-outs are ignored."** Managed requirements may disable resumable processes/`write_stdin` | `--enable unified_exec`; `--disable` is documented as ignored. Legacy `experimental_use_unified_exec_tool` |
| `features.multi_agent` | bool, default on | `spawn_agent`, `send_input`, `resume_agent`, `wait_agent`, `close_agent` | `--subagents` / `--no-subagents`; `multi_agent_v2` overrides `--no-subagents` |
| `features.shell_snapshot` / `features.goals` | bool, default on | Shell env snapshot; persisted goals/continuation | `--enable` / `--disable` |
| `hide_agent_reasoning` | bool | Suppress reasoning events in TUI and `codex exec` output | No flag |
| `default_permissions` | `:read-only \| :workspace \| :danger-full-access` or custom | Permission profile; don't combine with `sandbox_mode` | Use `--sandbox` instead |

Sources: `config-reference.md:161-164,197-200,221-249,960-969,978-993,1083-1103,1366-1404,1840-1843,1885-1900,1903-1906`. `features.web_search`, `features.web_search_cached`, `features.web_search_request` are deprecated legacy toggles (`config-reference.md:1083-1098`). `config-reference.md` has no general `[tools]` table; only `tools.web_search` plus per-app/MCP/plugin settings: `apps.<id>.tools.<tool>.{enabled,approval_mode,approvals_reviewer}`, `mcp_servers.<id>.tools.<tool>.{approval_mode,output_token_limit}`, `plugins.<plugin>.mcp_servers.<server>.tools.<tool>.approval_mode` (`config-reference.md:493-504,789-795,1817`).

## 8. `codex app-server` (experimental)

- Help: `[experimental] Run the app server or related tooling`; subcommands `daemon`, `proxy`, `generate-ts`, `generate-json-schema` (both `[experimental]`), `help` (`codex-app-server-help.txt:1-10`). `--listen <URL>` supports `stdio://` (default), `unix://`, `unix://PATH`, `ws://IP:PORT`, `off`; `--stdio` equals `--listen stdio://` (`codex-app-server-help.txt:58-65`). Also `--forced-login-method chatgpt|api`, `--log-dir`, `--startup-sign-out`, `--startup-oauth`, `--print-startup-config`, `--startup-client-info`, `--ws-auth capability-token|signed-bearer-token` and WS token options, `--analytics-default-enabled` (`codex-app-server-help.txt:19-102`).
- Framing: newline-delimited JSON-RPC 2.0, one object per line, not LSP Content-Length. `codex-acp` strips `jsonrpc` on write, adds `"2.0"` when missing on read, and splits only on `\n` because Codex emits U+2028/U+2029 (`codex-acp.md:7,43`). `codexdots` writes `JSON.stringify(msg)+'\n'` and reads stdout with `readline` (`codexdots.md:7`).
- Handshake: `initialize` with `clientInfo:{name,version}` and `capabilities:{experimentalApi:true}` (`codex-acp` adds `requestAttestation:false` and stores `response.codexHome`), then notification `initialized` (`ai-sdk-provider-codex-cli.md:11`; `codex-acp.md:7,43`; `codexdots.md:7`). `ai-sdk` semver-checks `initializeResult.userAgent` against `minCodexVersion` default `0.156.0` (`ai-sdk-provider-codex-cli.md:11`).
- Client→server methods seen: `thread/start`, `thread/resume`, `thread/fork`, `thread/read`, `thread/unsubscribe`, `turn/start`, `turn/interrupt`, `turn/steer` (with `expectedTurnId`), `model/list`, `account/read`, `account/login/start`, `providers/list`, `providers/set` (`ai-sdk-provider-codex-cli.md:11`; `codex-acp.md:4,19`; `codexdots.md:7`).
- `thread/start` params: `{config, modelProvider, cwd, runtimeWorkspaceRoots, developerInstructions?, ephemeral?, approvalsReviewer?, selectedCapabilityRoots?}` and returns `thread.id`; `codexdots` sends `{model, modelProvider?, cwd, developerInstructions, approvalPolicy:"never", sandbox, ephemeral}` (`codex-acp.md:19`; `codexdots.md:7`). `thread/fork {threadId, lastTurnId}` continues a thread (`codexdots.md:7,41`).
- `turn/start` params: `{threadId, input, model, effort, serviceTier, summary, runtimeWorkspaceRoots, permission settings, clientUserMessageId}`; input items `{type:"text",text,text_elements:[]}` or `{type:"image",url}` (`codex-acp.md:19`; `codexdots.md:7`). `summary` is `"none"` for API-key accounts or models without reasoning, else `"auto"` (`codex-acp.md:19`).
- `model/list`: paged with `{cursor, limit:null}`, returns `{data: ModelInfo[], nextCursor}`; `ModelInfo` has `id`, `model`, `displayName`, `description`, `hidden`, `isDefault`, `serviceTiers`, `defaultServiceTier`, `additionalSpeedTiers`; older servers signal `capabilities.modelList === false` or `-32601` (`ai-sdk-provider-codex-cli.md:20`; `codex-acp.md:16`).
- Notifications consumed: `item/agentMessage/delta`, reasoning deltas (`reasoningTextDelta`, `reasoningSummaryTextDelta`, `item/reasoning/textDelta`, `item/reasoning/summaryTextDelta`), `item/started`, `item/completed`, `item/commandExecution/outputDelta`, `item/fileChange/outputDelta`, `thread/tokenUsage/updated`, `turn/completed`, `error` (`ai-sdk-provider-codex-cli.md:11`; `codexdots.md:39`).
- Server-initiated requests: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`, `mcpServer/elicitation/request`, `skill/requestApproval`, `item/tool/requestUserInput`, `item/tool/call`, `account/chatgptAuthTokens/refresh` (`ai-sdk-provider-codex-cli.md:11`; `codex-acp.md:7`). `codexdots` answers any server request (has both `id` and `method`) with `-32601` `"Interactive requests are unsupported"` and sets `approvalPolicy:"never"` (`codexdots.md:7,35`).
- Account: `account/read({refreshToken})`, `account/login/start {type:"apiKey"|"chatgpt"|"chatgptDeviceCode"}`, `account/login/completed` (`codex-acp.md:13`). `auth/status` and `providers/*` are ACP-adapter concepts (`codex-acp.md:13,16`).
- Errors observed (ACP adapter layer): `-32602`, `-32603`, `-32000` auth, `-32002` session not found, `-32003` quota, `-32800` cancelled, `-32600` invalid request, custom `1001` app-server dead (`codex-acp.md:25`). Provider affinity: Codex 0.166+ rejects input for a thread whose provider differs from the app-server startup provider (`codex-acp.md:38`).

## 9. npm package layout (`@openai/codex` 0.180.0)

- `package.json`: `name: "@openai/codex"`, `version: "0.180.0"`, `license: "Apache-2.0"`, `type: "module"`, `engines.node: ">=16"`, `bin: {"codex": "bin/codex.js"}`, `files: ["bin/codex.js"]`, `repository: git+https://github.com/openai/codex.git` directory `codex-cli`, `packageManager: pnpm@10.34.5+sha512...`, six `optionalDependencies` aliasing `@openai/codex@0.180.0-<platform>` (`node_modules/@openai/codex/package.json`).
- Launcher `bin/codex.js`: maps platform/arch to target triple and package — `x86_64-unknown-linux-musl`→`@openai/codex-linux-x64`, `aarch64-unknown-linux-musl`→`linux-arm64`, `x86_64-apple-darwin`→`darwin-x64`, `aarch64-apple-darwin`→`darwin-arm64`, `x86_64-pc-windows-msvc`→`win32-x64`, `aarch64-pc-windows-msvc`→`win32-arm64`. It resolves `<platform-package>/vendor/<triple>/bin/codex(.exe)` (fallback `../vendor`); missing package throws `Missing optional dependency ${platformPackage}. Reinstall Codex: <install command>`; unsupported platform/triple throws. Sets `CODEX_MANAGED_PACKAGE_ROOT` and `CODEX_MANAGED_BY_{NPM,BUN,PNPM,VITE_PLUS}`; on non-Windows with `process.execve` it replaces itself; otherwise it spawns with `stdio:"inherit"`, forwards SIGINT/SIGTERM/SIGHUP, and mirrors the child exit code (`node_modules/@openai/codex/bin/codex.js`).
- Platform package `@openai/codex-win32-x64` version `0.180.0-win32-x64`, `os:["win32"]`, `cpu:["x64"]`, `files:["vendor"]`. Windows vendor tree: `vendor/x86_64-pc-windows-msvc/codex-package.json` (`layoutVersion:1`, `version:"0.180.0"`, `target`, `variant:"codex"`, `entrypoint:"bin/codex.exe"`, `resourcesDir:"codex-resources"`, `pathDir:"codex-path"`), `bin/codex.exe`, `bin/codex-code-mode-host.exe`, `codex-path/rg.exe`, `codex-resources/codex-command-runner.exe`, `codex-resources/codex-windows-sandbox-setup.exe`, `codex-resources/voice/*` (`node_modules/@openai/codex-win32-x64/package.json`; directory listing).

## 10. Version notes

- 0.180.0 captured `codex exec --help` exposes `--json` and not `--experimental-json` (`codex-exec-help.txt:169-170`). Prior art `ai-sdk-provider-codex-cli` 2.4.0 invokes `exec --experimental-json`, and its report warns newer CLIs may rename it to `--json`; probe `codex --version` and flag support (`ai-sdk-provider-codex-cli.md:9,40`). That report also accepts legacy `session.created`/`session_id` alongside `thread.started`/`thread_id`; 0.180.0 `exec_events.rs` has only `thread.started`.
- App-server mode in `ai-sdk-provider-codex-cli` requires CLI `>= 0.156.0` (checked from `initialize` `userAgent`); its optional dependency is `@openai/codex ^0.156.1` (`ai-sdk-provider-codex-cli.md:11,32,40`).
- Codex 0.166+ rejects a thread whose provider differs from the app-server startup provider (`codex-acp.md:38`).
- `--full-auto` removed from `codex exec`; `approval_policy = "untrusted"` removed and `on-failure` deprecated (`noninteractive.md:62`; `config-reference.md:92-96,164`).
- `features.unified_exec` is stable and enabled everywhere with opt-outs ignored; `experimental_use_unified_exec_tool` is legacy (`config-reference.md:960-963,1885-1888`).
- Prior-art versions: `ai-sdk-provider-codex-cli` 2.4.0, `@agentclientprotocol/codex-acp` 2.18.0, `codexdots` 0.1.0, `magpie-cloud-agents` 0.2.0, `chatgpt-dot-bridge` 0.3.0 (`ai-sdk-provider-codex-cli.md:1`; `codex-acp.md:1`; `codexdots.md:1`; `cloud-agents.md:4`; `chatgpt-dot-bridge.md:4`).

## 11. Uncertainties / not evidenced here

- Numeric exit codes for `codex exec` (including the "Not logged in" case) are not captured in the listed files; `jsonl_processor.rs` only yields `CodexStatus`.
- `MessagePhase` values and exact `WebSearchAction` JSON are defined in `codex_protocol::models`, not in `exec_events.rs`.
- `handle_last_message` (formatting, whether an empty final message creates the file) lives in `event_processor.rs`, not provided.
- `codex login status` output was measured by prior art on "codex 0.x" (2026-10-12), not re-captured on 0.180.0.
- The trimmed catalog's `reasoning_levels`/`keys` are derived fields; the raw bundled dump uses `supported_reasoning_levels` objects and has no `count`/`keys`.
- App-server method lists come from prior art on several versions; not every method was verified against 0.180.0.
- Default device-auth issuer/host is not in `device_code_auth.rs` (comes from `ServerOptions.issuer`), and `user_code` format is server-defined.
