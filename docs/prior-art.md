# Prior art — comparable CLI-as-provider bridges

Where this design comes from. Full per-target reports with file:line citations:
`prior-art/<slug>.md` (14 reports + `SYNTHESIS.md` + digests). Research date
2026-12-25. Sources searched: Magpie community registry (`magpie-community/plugins` `registry.json`,
163 entries = what the Discover page lists), installed plugins in the VPS Magpie container,
Magpie plugin docs page (usemagpie.ai/docs/plugins), npm, GitHub (`magpie-plugin` topic +
name/description search).

## Verdict

- **No Magpie plugin bridges the Codex CLI; none bridges `codex exec --json`.** The only
  Codex-as-provider Magpie plugin anywhere is `hubo1989/magpie-plugin-codexdots`
  (GitHub-only, app-server/Responses, unofficial).
- The canonical "run the vendor CLI" pattern in the community is `agy-cli-auth` (ACP pool)
  and its siblings; "reuse the CLI login over HTTP" is the grok/devin/kiro trio;
  "wrap a local daemon" is the npm-bridges pair.
- Magpie docs explicitly bless running the vendor CLI from a plugin ("Can my plugin run the
  vendor's CLI? Yes, with Bun's `$` or `child_process`… Expect it to be missing on some
  machines, and say how to install it in the error") and offer
  `magpie.providers.<id>.localFolder` for host-local providers — **which must stay unset**
  for a remote VPS gateway (it restricts a provider to agents connected on that machine).

## Comparison table

| Target | Kind | Transport | Wire | Auth model | Concurrency | What it contributes |
|---|---|---|---|---|---|---|
| `codexdots` (GitHub, unofficial) | Magpie plugin, provider `codexdots` | fresh `codex app-server --stdio` per turn, JSON-RPC | Responses (`@ai-sdk/openai`), virtual base | reuses CLI login: checks `auth.json`, codexHome in oauth `refresh` field | 4 + internal cap → 429; 10-min timeout; 4 MiB cap | Only existing Codex bridge; process-group kill; `-32601` approval refusal; its flaws (always `kept`, no usage, no expired marking) are the cautionary list |
| `ai-sdk-provider-codex-cli` 2.4.0 (npm) | AI SDK provider, not Magpie | `codex exec --json` per call **and** persistent app-server | AI SDK stream parts | 100 % delegated to CLI; never reads auth.json | none (caller's job) | Best exec-JSONL protocol reference; transcript flattening; `--output-last-message` fallback; min-version gating |
| `@agentclientprotocol/codex-acp` 2.18.0 (npm) | ACP adapter (not Magpie) | persistent `codex app-server`, JSON-RPC v2 | ACP session updates | via app-server `account/*` (ChatGPT / device-code / api-key / gateway) | 1 prompt/session; crash supervisor | `codex debug models --bundled` for catalogs; error taxonomy (`contextWindowExceeded`, `usageLimitExceeded`, `serverOverloaded`, `unauthorized`, `cyberPolicy`); `\n`-only line framing |
| `magpie-cloud-agents` 0.2.0 (GitHub) | Magpie plugin, 7 providers incl. `codex-cloud` | `codex cloud exec/status/diff/list` text parsing | Chat Completions, virtual base | pseudo-oauth sentinel `{access:"codex-cli",refresh:"codex-cli",expires:0}`; `codex login status` re-verified each 60 s | 4 (package + auth) | Windows CLI resolution (`.cmd` → node launcher); stdin `-- -` prompt; 401 expired vs 401 kept distinction; heartbeat-as-reasoning_content |
| `chatgpt-dot-bridge` 0.3.0 (npm/GitHub) | Magpie plugin, `codex-aeon` | HTTP to Codex Cloud backend (no CLI) | Responses/Chat/Messages | imports `~/.codex/auth.json` on explicit action only; **never spends the CLI's rotating refresh token**; JWT claim decode | none declared | The borrowed-credential safety rule; pre-commit 600 ms gate; `signIn:"expired"` conventions; `auth.import` |
| `opencode-agy-cli-auth` (installed) | Magpie plugin, `agy-cli` | persistent `agy acp` pool per conversation | Anthropic Messages, `agy://local` | sentinel key `"agy"` + metadata; CLI owns Google tokens | 16; idle reuse/eviction, warm spares | Pool design; `localModels` no-spawn listing; renewal-stalled → 503+kept classification; `auth.cli` install hook |
| `opencode-gemini-acp-auth` | Magpie plugin, `google-ai-plan` | persistent `opencode acp` worker/account | Anthropic Messages | synthetic key + isolated XDG profiles; `kept<sha256>` backup of default | 3; LRU pool, 5-min reap | Pre-first-event 200 gating; model cache 24 h + `fellBack`; orphan ledger; test fixture suite |
| `opencode-mistral-vibe-auth` | Magpie plugin, `mistral-vibe` | `vibe-acp` ACP subprocess | Anthropic Messages, `vibe://local` | vendor key in Magpie auth; isolated `VIBE_HOME`; `auth.cli` pinned-SHA install | 8 | Env stripping matrix; `x-should-retry:false`; ACP error-code table; Windows cmd.exe escaping |
| grok/devin/kiro (`cli-signin-reuse`) | Magpie plugins | HTTP to vendor backends; CLI only for login/renewal | Responses/proprietary | read CLI stores (`auth.json`/`credentials.toml`/SQLite); CLI-driven renewal; persistent backoff file | per-plugin | Sentinel variants; torn-read retry; `X-Magpie-Sign-In` semantics; "never write vendor store unless you're the refresher" |
| `magpie-freepi-bridge` / `today-magpie-bridge` | Magpie plugins | bundled Node HTTP sidecar on 127.0.0.1 | Chat passthrough | CLI/desktop as credential store; loopback key 0600 + Host/Origin guards | sidecar | Sidecar pattern (only needed if you can't spawn in-process); bridge-key auth; health-poll identity check |
| `magpie-plugin-xingchi` (+ codex handoff) | Magpie plugin + Codex Stop-hook script | Responses passthrough; script spawns `codex app-server` as a *client* | Responses | Magpie-side keys | 4 | Verified app-server client recipe (initialize→thread/start→turn/start, -32601 answers, marker files); not a Codex provider |
| `opencode-agy-tui-auth`, `opencode-colab-auth`, `opencode-doubao-work-auth` | Magpie plugins | TUI screen-scraping / CLI+ssh tunnel / desktop CDP | Anthropic/Chat | sentinel + isolated homes | 4 / none / 1 | Fragile-transport lessons (scrape least); single-flight bring-up; idle reapers; "read-only hooks must not launch the backend" |

## What the survey changed in our design

1. **T2 (`codex exec --json`) is genuinely new** — nobody maps its events to Chat
   Completions for any gateway. It is also the low-risk tier: per-request process, no pool.
2. **Pre-200 gating** (chatgpt-dot-bridge, gemini-acp, doubao) became a hard requirement —
   late-200 plugins (cloud-agents) lose failover and sign-in marking.
3. **Sentinel auth + `signIn:"expired"` discipline** standardized from agy-cli (stalled ≠
   expired) and chatgpt-dot-bridge (never spend the rotating refresh token).
4. **Process-group kill + tree-kill on Windows** from agy-cli/mistral-vibe, fixing codexdots'
   Windows leak.
5. **Catalog from `codex debug models`** validated by codex-acp's use of it with a 10 s
   timeout; `--bundled` fallback + `fellBack` marking from agy-cli/doubao.
6. **Packaging rules** (helper-export ban, `main` = v1 entry, `_internal`, shape-gate test)
   enforced by cloud-agents' `check.mjs` and colab's byte-identity check — adopted as tests.

## Gaps nobody filled (our opportunities)

- No `codex exec --json` → SSE bridge anywhere (Magpie or otherwise).
- No plugin exposes `codex debug models` as a live Magpie `provider.models`.
- codexdots (the only precedent) has: no usage accounting, no `signIn:"expired"`, hardcoded
  `kept`, Windows grandchild leak, no tests for framing/cancel/timeout — our checklist.
