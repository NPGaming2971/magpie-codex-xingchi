# xingchi policy and constraints

Binding rules for this plugin. They come from xingchi's own notice (2026-12-25) and from the
live-verification pass (2026-12-26). Read this before changing anything that touches the wire,
the headers, or live traffic.

## The notice (verbatim, 2026-12-25)

> **"Codex ONLY—ALL other harnesses BANNED! NO magpie/routing, ONLY CCswitch on Codex config!
> Header spoofing = fatal ban, don't cry. Still works? STFU!"**

## What it means for each path

| Path | Under the notice | Status |
|---|---|---|
| Plain provider with pinned codex headers (non-codex client) | the exact target of "header spoofing = fatal ban" | removed; do not rebuild |
| Direct xingchi plugin (opencode-class UA) | "all other harnesses banned" — non-codex identity is the banned class | provider off (keys kept) |
| `xingchi-codex` bridge (this plugin, real codex binary) | compliant — genuine client, nothing spoofed; "no magpie/routing" is about client-side routing tools, not what a server does behind its own keys | provider off as caution; re-enable only after the wave passes |
| CC Switch + real Codex CLI pointed at xingchi | what xingchi now mandates for users | outside Magpie |

## Rules enforced in this repository

- **Never spoof, rewrite or drop codex's identity headers.** The plugin drives a real `codex`
  binary; the relay sees codex's own `user-agent`, `originator` (`codex_cli_rs`), `session-id`,
  `x-client-request-id`, `x-codex-turn-metadata`, `client_metadata` and `authorization`. The
  loopback proxy (`lib/loopproxy.mjs`) only rewrites whitelisted body fields (`temperature`,
  `top_p`, `max_output_tokens`, `tool_choice`, `parallel_tool_calls`, `text.verbosity`,
  `reasoning.summary`, `reasoning.effort`, additive `input_audio`) and never touches codex's
  `input`, `tools`, `instructions` or `prompt_cache_key`.
- **No synthetic or stress traffic to xingchi.** All verification is offline: fake `codex` /
  fake `codex app-server` fixtures and `127.0.0.1` loopback mocks. Do not run probe or load
  traffic against the relay.
- **No deploy and no provider enable without explicit user approval.** The VPS `magpie`
  container's `xingchi` / `xingchi-codex` providers stay off until the user says otherwise.
- **Pure Magpie provider plugin.** `index.mjs` exports only the plugin function(s); Node ≥ 22 in
  Magpie's plugin host; options are set with `magpie plugin options <spec> '<json>'`, never by
  hand-editing `plugins.json`.
- **Session turn cap.** xingchi caps a session at ~100 model replies
  (`session_turn_limit_exceeded`); `maxRelayTurns` (default 75) re-anchors onto a fresh thread
  before that. If `xingchi-turn-guard` lists `xingchi-codex`, remove it.
- **Account suspension risk.** On 2026-12-26 a wallet account began returning
  `401 {"code":"USER_INACTIVE"}` after ~78 model calls in ~6 minutes in a rapid automated
  tool-calling loop (spend ~$0.04 — the trigger was the request pattern, not cost). Do not run
  high-frequency tool loops against a real account. Details:
  [xingchi-live-verification-2026-12-26.md](xingchi-live-verification-2026-12-26.md).

## Live status and re-enable checklist

- The v0.1.0 rewrite has **not** been deployed or live-tested. The 2026-12-26 live pass was on
  the pre-rewrite v0.3.0 build; the VPS `magpie` container still runs the pre-rewrite v0.5.3
  build, and its `xingchi` / `xingchi-codex` providers were never turned on or modified.
- Before re-enabling: explicit user approval → quiet-window `magpie provider test xingchi-codex`
  → turn providers on one at a time. Check account status with a single `GET /usage` per key,
  never a burst.

## Magpie discovery

- GitHub topics on the repository: `magpie-plugin`, `magpie`, `opencode-plugin`, `opencode`,
  `codex-cli`, `codex`, `xingchi`, `llm-provider`. A repository tagged `magpie-plugin` is listed
  under **Plugins → Discover → Unofficial, on GitHub** (Magpie polls GitHub at most every
  10 minutes; marked not reviewed).
- Requirements met: `package.json` at the repository root, entry file (`index.mjs`) committed
  (no build step), `LICENSE` (MIT), `magpie.name` / `magpie.summary.en` / `magpie.summary.zh`
  set (≤ 300 bytes per language), `magpie` / `magpie-plugin` in `keywords`.
- Not set: `magpie.icon` (card shows the puzzle piece) — optional follow-up.
