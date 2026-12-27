# Xingchi gates & codex-xingchi operational notes (2026-12-27, v0.1.0)

Source: this repository (`plugin/codex-xingchi`, published as `github.com/NPGaming2971/magpie-codex-xingchi`).
Live deployment: container `magpie` on the VPS at `/config/magpie/plugin-src/codex-xingchi`
(owner 65532:65532), restart with `docker restart magpie`. The VPS still runs the pre-rewrite
v0.5.3 build; the v0.1.0 rewrite in this repository is local-only and has not been deployed.

## The 403 `client_not_allowed` gate and how the bridge handles it

- Error: `本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试`,
  upstream `code: "client_not_allowed"`, `type: "permission_error"` — xingchi's own client gate
  (not vanilla sub2api's `codex_cli_only`).
- Trigger: since 2026-12-25 xingchi checks the request **body** for another harness's
  self-identification sentence (e.g. Claude Code's `"You are Claude Code, Anthropic's CLI for
  Claude."`) in `instructions` / `system` / `developer` text. It returns 403 `client_not_allowed`
  even when `User-Agent` and `originator` are genuine `codex_cli_rs/...`; raising the UA version
  does not help. Small curl/probe requests without that sentence get 200 on the same key.
- Current handling (v0.1.0):
  1. `lib/client-identity.mjs` `stripHarnessIdentity(text, opts)` removes identity sentences
     structurally (no harness names): inside the first 4000 characters of `system` / `developer`
     text, a line starting with `You are …` / `You're …` whose first sentence contains a comma is
     treated as an identity sentence and removed; instructions after it stay. Modes: `strip`
     (default) / `skip` (drop the whole system prompt) / `keep`. `identityStripPatterns` adds
     literal sentences/lines to remove. User, assistant and tool text are never touched.
  2. Applied once per request in `lib/normalize.mjs` `normalizeMessages(messages, { identity })`;
     both renderers consume the normalized request: `lib/flatten.mjs` `buildPrompt` (T2
     `codex exec`) and `lib/replay.mjs` `buildReplayPlan` (T3 app-server).
  3. T3 `thread/start` (`lib/appserver.mjs` `beginTurn`): `baseInstructions` is codex's genuine
     bundled `base_instructions` via `nativeBaseInstructionsFromCatalog` (falls back to
     `BRIDGE_BASE_INSTRUCTIONS`); the cleaned caller system text is passed separately as
     `developerInstructions` on isolated threads — it is never concatenated into `baseInstructions`.
  4. T3 `writeAppServerHome` (`lib/codex-home.mjs`) writes no `http_headers` override, so the real
     app-server sends its native UA (`codex_cli_rs/0.180.0 (...)`) and `originator: codex_cli_rs`.
     T2 `writeExecHome` keeps `http_headers` with `user-agent` and `originator = "codex_cli_rs"`
     because `codex exec`'s default originator `codex_exec` is blocked by xingchi (403
     `client_not_allowed`).

## Effort mapping

- `lib/request-policy.mjs` owns the mapping:
  - `pickRequestedEffort(headerEffort, body)`: the `x-magpie-effort` header (Magpie variant pick)
    wins over the body aliases `reasoning_effort`, `reasoningEffort`, `reasoning.effort` (or a
    string `reasoning`), `effort`. `off` / `none` / `disabled` normalize to `minimal`; unknown
    words are ignored.
  - `resolveEffort(requested, modelEfforts)`: `persistent` → `{ codexEffort: "max",
    wireReasoningEffort: "persistent" }` when the model's supported efforts (live `/models` row
    or the bundled catalog via `lib/catalog.mjs`) include `persistent`, otherwise
    `{ codexEffort: "max", wireReasoningEffort: null }` (codex sends `max` on the wire). Other
    efforts pass through as the codex effort (`minimal` … `xhigh`, `max`, `ultra`; codex's own
    catalog maps `ultra`).
  - `requestPolicy(...)` returns `{ effort, wireEffort, serviceTier, reasoningSummary, verbosity,
    overrides }`; `overrides.reasoning_effort` carries `persistent` to the loopback proxy.
- Wire override: T3 registers per-thread overrides with `loopProxy.setOverride(turn.threadId,
  turn.overrides)` (`lib/appserver.mjs` `syncOverride`, on `beginTurn` and `resumeTurn`); T2 sets
  `t2Proxy.setDefaultOverride(policy.overrides)` on its per-run loopback proxy
  (`lib/exec-transport.mjs`). `lib/loopproxy.mjs` `applyOverrides` writes `reasoning.effort`
  (along with the other whitelisted fields).
- Codex itself must run at `max`: passing `effort: "persistent"` to codex natively makes codex
  emit `reasoning.effort: "disabled"` (measured on 0.180.0).

## Standing rules

- ZERO synthetic chat requests to xingchi (a prior 105-call probe chain got a key suspended).
  Verify offline only: fake app-server / fake codex fixtures and `127.0.0.1` loopback HTTP mocks
  (see Tests in README.md).
- Read-only checks only on the VPS: `docker exec magpie cat /config/magpie/usage.jsonl`,
  `docker logs magpie`, `magpie plugin list --json`, `magpie providers`.
- Never hand-edit `providers.json` / `plugins.json` / `plugin-auth.json`; use the `magpie` CLI or
  UI.
- `usage.jsonl` row semantics: rows with a `tries` field are aggregate rows over all key
  attempts; rows without `tries` are individual upstream attempts.
