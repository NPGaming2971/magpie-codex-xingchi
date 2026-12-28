# Prior art for a Codex CLI → Magpie bridge plugin (research, 2026-12-25)

Question: does a similar plugin already exist for Magpie, and what can a new `codex-cli`
provider plugin learn from the closest ones?

Sources searched: the Magpie community registry (`magpie-community/plugins` registry.json,
163 entries — what the app's Discover page lists), the Magpie plugin docs page
(`usemagpie.ai/docs/plugins`), the plugins installed in the VPS Magpie container, npm search,
and GitHub (topic `magpie-plugin` + name/description search).

Full per-target reports (source-level, with file:line evidence): `prior-art/<slug>.md` in this
directory. The downloaded package sources they cite are not included in this repository.

## 1. Bottom line

- **No Magpie plugin bridges the Codex CLI.** Not in the 163-plugin registry, not installed
  in the VPS Magpie, not on npm, not in the GitHub `magpie-plugin` topic.
- **No plugin bridges `codex exec --json`** either. The only Codex-CLI-as-provider prior art
  is `hubo1989/magpie-plugin-codexdots` (unofficial, 0 stars), which wraps the **Codex
  app-server** (JSON-RPC over stdio) as an OpenAI Responses provider.
- The canonical Magpie pattern for "run the vendor's CLI per request" is
  `@magpie-community/opencode-agy-cli-auth` (Antigravity `agy` CLI, installed here), plus
  `opencode-agy-tui-auth`, `opencode-mistral-vibe-auth` (ACP), `opencode-gemini-acp-auth`
  (OpenCode `acp`), `opencode-colab-auth` (Colab CLI tunnel), `opencode-doubao-work-auth`
  (drives a desktop app).
- The Magpie docs explicitly allow it: *"Can my plugin run the vendor's CLI? Yes, with Bun's
  `$` or `child_process`. Several community plugins sign in through the vendor's own CLI.
  Expect it to be missing on some machines, and say how to install it in the error."*
  They also define `magpie.providers.<id>.localFolder: true` for providers that work in a
  folder on the Magpie host — such a provider **only answers agents connecting directly on
  that computer** (requests from another computer or via a proxy go to other group members,
  or error). Our VPS bridge is reached remotely through the gateway, so we must **not** set
  `localFolder` (no existing plugin uses it anyway).

## 2. What exists (closest first)

| Target | What it is | Transport | Relevance |
|---|---|---|---|
| `hubo1989/magpie-plugin-codexdots` (GitHub only, not npm/registry) | Magpie/OpenCode provider `codexdots` ("Codex Bridge"), Responses wire | Spawns a fresh `codex app-server --stdio` **per turn**, JSON-RPC NDJSON: `initialize` → `thread/start` → `turn/start`; maps `item/agentMessage/delta` to Responses SSE; `approvalPolicy:"never"`; server requests answered `-32601`; 4 workers max, 10-min timeout | Direct prior art: Codex login reuse, process isolation, error/lifecycle pitfalls |
| `ai-sdk-provider-codex-cli` 2.4.0 (npm) | AI SDK v7 provider, not a Magpie plugin | Two modes: `codex exec --json` per call (no deltas, final text only) and persistent `codex app-server --listen stdio://` (deltas, `turn/interrupt`, `model/list`, thread reuse) | Protocol/CLI reference: exec JSONL event schema, flags, flattening, usage, version coupling (`--experimental-json` → `--json`) |
| `@agentclientprotocol/codex-acp` 2.18.0 (npm) | ACP agent server wrapping Codex | Spawns `codex app-server`, maps ACP sessions ↔ Codex threads; auth via `account/*` (ChatGPT, device code, API key, gateway); `codex debug models --bundled` for catalog | Confirms `codex debug models` as a model source; auth/session/permission concepts |
| `magpie-cloud-agents` (GitHub) | 7 providers incl. `codex-cloud` (Codex Cloud CLI: `codex cloud exec/status/diff/list`, `codex login status`) and `codex-agents` (HTTP API) | Local CLI text parsing / HTTP | Codex login reuse as pseudo-OAuth marker; Windows CLI resolution; static models, `tool_call:false`; session emulation |
| `chatgpt-dot-bridge` 0.3.0 (GitHub/npm) | Uses the ChatGPT (Codex) login to call an internal Codex backend | HTTP, no CLI | Reads `~/.codex/auth.json` only on explicit import, never spends the CLI's rotating refresh token, decodes JWT claims for email/plan |
| `@magpie-community/opencode-agy-cli-auth` (installed) | Antigravity `agy` CLI provider, Messages wire | Persistent process pool keyed by conversation, ACP; probes CLI sign-in; stores only placeholder key + metadata | Canonical CLI-bridge: sentinel auth, sign-in probe, error taxonomy, concurrency, `localModels`, `fellBack` |
| `opencode-agy-tui-auth` | Drives the real `agy` TUI | Magpie `tui-helper` + SQLite reads | Fragile; lessons on isolation, keepalives, timeouts |
| `opencode-mistral-vibe-auth` | Mistral Vibe over `vibe-acp` | ACP JSON-RPC, per-account `VIBE_HOME` | Env stripping, process pool, pre-stream errors, version gating |
| `opencode-gemini-acp-auth` | OpenCode `acp` bridge, Messages wire | Persistent `opencode acp` worker per account | Pre-commit wait before 200 SSE, pools/reaping, model cache/`fellBack` |
| `opencode-colab-auth` | Colab CLI runtime + ssh tunnel | CLI + loopback HTTP | Single-flight bring-up, CLI deadlines, entry layout |
| `opencode-doubao-work-auth` | Drives Doubao desktop app via CDP | Chromium remote debugging | Fake-upstream `loader.fetch`, sentinel auth, queue discipline |
| `opencode-{grok,devin,kiro}-auth` | Reuse vendor CLI sign-ins | HTTP to vendor CLI backend | Sentinel credential shapes, CLI-driven token renewal, torn-read retry, `signIn` semantics |
| `magpie-freepi-bridge`, `today-magpie-bridge` | Plugins spawning a loopback Node HTTP sidecar | Sidecar bridge → vendor HTTP | Sidecar pattern (not needed if the plugin spawns the CLI itself) |
| `magpie-plugin-xingchi` (`codexAutoHandoff`), `muse-bridge-magpie` | Xingchi: Codex Stop-hook script driving app-server; Muse: loopback HTTP bridge | — | Not a Codex provider; confirms app-server client recipe |

## 3. Design takeaways for our `codex-cli` plugin

### Transport
- `codex exec --json` per request is new ground but low-risk: one fresh process, prompt on
  stdin (never argv), NDJSON events on stdout. Prior art confirms the event vocabulary
  (`thread.started`, `turn.started`, `item.completed` with `agent_message`, `turn.completed`
  usage, `turn.failed`, `error`) and that **exec only emits `agent_message` at
  `item.completed`** — no token deltas. Plan: return the SSE stream after the first event
  (so startup failures still get a real HTTP status), emit a role chunk, SSE keep-alive
  comments while waiting, then content + finish + usage + `[DONE]`.
- If delta streaming / thread reuse ever matters, the upgrade path is the persistent
  `codex app-server --listen stdio://` JSON-RPC mode (codexdots, ai-sdk-provider-codex-cli,
  codex-acp all use it) with `item/agentMessage/delta` and `turn/interrupt`. Keep the
  adapter isolated so the transport can be swapped.

### Auth (CLI owns credentials)
- Every CLI-bridge plugin stores a **sentinel** in Magpie auth and lets the CLI own the
  tokens: `agy` → key `"agy"`; codex-cloud → `{access:"codex-cli", refresh:"codex-cli",
  expires:0, accountId:"env:<env>"}`; doubao → `access:"doubao-desktop", expires:0`;
  codexdots → oauth success with `access:"codex-subscription", refresh:<codexHome>`.
- Ours: oauth method that (a) if `$CODEX_HOME/auth.json` (default `~/.codex`) is logged in →
  immediate `{type:"success", key:"codex-cli", metadata:{email, plan, authMode}}`;
  (b) otherwise runs `codex login --device-auth`, parses the URL + one-time code from stdout
  (same shape as agy-cli-auth / grok `login --device-auth`), and waits for exit 0 before
  reading auth.json. Never copy tokens into Magpie auth; never call the refresh endpoint
  ourselves (chatgpt-dot-bridge's explicit rule about the CLI's rotating refresh token);
  the CLI refreshes auth.json on its own.
- Decode `id_token` claims (`https://api.openai.com/auth.chatgpt_plan_type`, `email`) for
  `auth.usage` and account naming — same as chatgpt-dot-bridge.

### Errors / sign-in marking
- Wait for the first JSONL event (or process exit) before committing HTTP 200 SSE — the
  agy-cli-auth / gemini-acp-auth / chatgpt-dot-bridge lesson: pre-stream failures must reach
  Magpie as HTTP status + headers so sign-in marking and failover work.
- Only definite auth loss → `401` + `X-Magpie-Sign-In: expired` ("Not logged in", 401 from
  upstream, invalid token). Transient/network/binary problems → 503/502 **without** marking
  (keep the account); model problems → 404/403; quota/rate limit → 429; context → 400;
  timeout → 504; client cancel → abort/kill.
- Missing binary error must say how to install it (docs requirement): point at
  `@openai/codex` linux-arm64 in the volume or the `binary` option.

### Isolation and spawn hygiene
- Empty per-request temp cwd (`-C`), `--skip-git-repo-check`, `--ephemeral`,
  `--ignore-user-config`, `--ignore-rules`, `-s read-only`, `--web-search disabled`,
  `--no-subagents`, `--disable shell_tool`, `--disable view_image` (verified in 0.180.0).
- Strip `MAGPIE_*` env and pass a minimal env (PATH, HOME, CODEX_HOME, plus `NO_COLOR`);
  codexdots uses `-c shell_environment_policy.inherit="none"` — add it as belt-and-braces.
- Kill the whole process group on POSIX (detached spawn + `kill(-pid)`); `taskkill /T /F` on
  Windows (codexdots leaks grandchildren on Windows).
- Internal concurrency cap aligned with `magpie.maxConcurrency` (4 is the common value;
  agy-tui/xingchi/muse/cloud-agents/codexdots all use 4; agy-cli-auth 16). Fail fast with
  503 when full or use a short bounded queue. Hard timeout default ~10 min (codexdots) with
  a plugin option to change it.

### Models
- `codex debug models` (account-refreshed catalog, `--bundled` fallback) is confirmed prior
  art (`codex-acp` runs `codex debug models --bundled` with a 10 s timeout and builds its
  catalog from it). Map `slug`, `display_name`, `context_window`,
  `supported_reasoning_levels` → `variants`; expose `tool_call:false` (all text-only
  bridges do); `reasoning:true`; text-only modalities.
- Cache the list; on failure return the declared fallback list with
  `Symbol.for("magpie.fellBack")` (+ `fellBackWhy`) instead of throwing (agy-cli-auth,
  doubao-work, kiro). Never mark sign-in expired from `provider.models` unless it is a
  definite auth failure.

### Prompt
- Flattening is the norm for one-shot CLI bridges (codexdots rejects non-user roles;
  ai-sdk-provider-codex-cli renders `User:`/`Assistant:`/`Tool Call:` transcripts;
  cloud-agents has `lib/transcript.mjs`; npm-bridges `buildPrompt`). Single user message →
  pass verbatim; otherwise a `[role]` transcript ending with "Reply now with the
  assistant's response to the last user message above."
- `codex exec` has no system-prompt flag: system/developer text is prepended in the
  transcript (same as commandcode-bridge).
- Tools: the model declares `tool_call:false`; incoming `tools` are ignored.

### Packaging
- Entry `main` must export **only** the plugin function (+ `_internal` object for tests);
  helper function exports get invoked as plugins (codexdots/colab/xingchi all note this).
- `magpie.maxConcurrency`, `magpie.name`, `magpie.summary {en,zh}`; optional `magpie.options`
  defaults; `auth.options` switches are read via `input.magpie.option(id, key)`.
- Host is Bun: stick to `node:fs`, `node:child_process`, `node:crypto`, streams — no
  `node:sqlite` (codexdots' risk under Bun).
- Tests: fake CLI script over the real JSONL framing, network-free (agy-cli-auth, colab,
  gemini-acp-auth all do this).

## 4. Gaps in prior art
- Nobody maps `codex exec --json` events to OpenAI Chat Completions SSE for Magpie.
- Nobody exposes `codex debug models` as a Magpie `provider.models` source.
- codexdots is the only Magpie Codex bridge and it uses Responses + app-server, with no
  usage accounting, no `signIn:"expired"`, and `X-Magpie-Sign-In: kept` on everything.
