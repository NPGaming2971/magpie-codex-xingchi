# Live xingchi verification results & warnings (2026-12-26)

> Historical record — written during the pre-rewrite v0.3.0 build (76 tests, older file layout).
> The v0.1.0 rewrite supersedes the file layout and test counts; current status is in
> [README.md](README.md) and [xingchi-policy.md](xingchi-policy.md).

Recorded from the user-authorized live test pass ("address the fixable limits and unproven thing.
authorize to test against xingchi relay").

## Read this first — account suspension on high-frequency tool loops

- One xingchi wallet account — **key hint `…29ef`** (balance ≈ **$7,719.20** USD before testing) —
  began returning `401 {"code":"USER_INACTIVE","message":"User account is not active"}` on
  `/v1/usage`, `/v1/models` and `/v1/responses` after **~78 model calls in ~6 minutes** in a rapid
  automated tool-calling loop.
- This is an **account-level deactivation on xingchi**, not a plugin bug or key-format error
  (codex reported `401 Unauthorized: USER_INACTIVE`; even xingchi's own account endpoints reject it).
- Re-checked later (single GET `/usage` per key): `…29ef` still `401 USER_INACTIVE`; the other
  4 wallet accounts remain active and un-drained (`…524b` $599.17, `…eb81` $9,668.82,
  `…1851` $584.28, `…83a6` $1,732.33). Total token spend on `…29ef` during testing was only ~$0.04 —
  the ban was triggered by request pattern, not cost.

### Exact timeline for an appeal

- Model: `gpt-6.3-astra`, sent by genuine Codex CLI **0.180.0** (`User-Agent: codex_cli_rs/0.180.0`,
  `originator: codex_cli_rs`) from an Oracle Linux arm64 VPS IP (same IP Magpie uses).
- Earlier low-volume verification on `…29ef`: 14:48:16–14:48:49 Beijing time (06:48 UTC),
  8 requests total (~$0.03 spent), all succeeded.
- Stress chain start: **2026-12-26 07:18:57 UTC (15:18:57 Beijing)**.
  - Thread 1: 45 sequential `get_counter` tool calls (45 model replies) over ~219 s.
  - Round 46 (~15:22:40 Beijing): bridge re-anchored to a new thread (same harness conversation).
  - Continued to 78 completed model calls; round 79 failed with HTTP 401 `USER_INACTIVE`.
- Chain end recorded: **2026-12-26 07:25:18 UTC (15:25:18 Beijing)** — elapsed 366 s.
- Last failing HTTP 401 request id reported by xingchi: **`16e0e1f183b356f334c555fc2e0786f8`**.
- Cause of ban (honest): automated rapid sequential tool-loop load-testing (~12.6 model calls/min
  on one session chain) to verify bridge re-anchoring behavior. No header spoofing was involved
  (real codex headers throughout), but traffic came from an automated tool harness driving codex,
  not a human using Codex interactively.
- Live Magpie (`magpie` container) was **never modified**: both `xingchi` and `xingchi-codex`
  remained **switched off**. All live testing ran inside an isolated throwaway container
  `magpie-t3test` (loopback `127.0.0.1:13430`), which has now been **removed together with
  `/home/npg/t3-test` on the VPS** (all scratch copies of relay keys wiped).

## Measured xingchi wire facts

| Fact | Evidence |
|---|---|
| **100-turn cap exact boundary**: rejects when `input` already has **≥100 prior model replies** | Direct probes with assistant `message` history: 99 prior replies passed the turn gate (`400 Upstream request failed` from upstream, not the turn-cap error); **100 and 101** returned HTTP 400 `{"code":"session_turn_limit_exceeded","message":"当前会话模型已回复 100 轮，达到上限…"}` in <1.5 s |
| Raw HTTP tool-output replay needs `item_reference` | Posting synthetic `function_call` + `function_call_output` without item references returned `400: function_call_output requires item_reference ids matching each call_id on HTTP requests`. Real codex includes these — verified through our bridge where tool round-trips succeed |
| Direct `/responses` non-stream & synthetic image gotchas | `stream:false` or hand-built `input_image` requests directly against `/v1/responses` sometimes returned `400 {"message":"Upstream request failed"}`. Through real codex (bridge), images and non-stream both succeeded |
| `max_messages` is model-loop truncation, not a bridge bug | `Incomplete response returned, reason: max_messages` is xingchi's upstream returning `response.incomplete` with `incomplete_details.reason: "max_messages"` (observed at `sequence_number: 209`). Triggered by contradictory input: forcing `tool_choice:"required"` on every step while the prompt says "call the tool once" (model loops inside one turn until hitting the upstream message ceiling), or tiny `max_tokens:64` starved by reasoning. With consistent prompts and default `tool_choice:"auto"`, chains advance cleanly (`step=1…8` in 8 calls) |
| Rate limits (429) fluctuate | Early probes hit intermittent HTTP 429 on `gpt-6.3-astra` (cost $0.00, balance unchanged). Later runs on wallet keys were 200 in 2–6 s. `gateMs` was raised from a 60000 cap to **180000** and tested at `90000` |
| `xingchi-turn-guard` cannot guard inner codex | v1.3.2 hooks Magpie's `onProvider` on `ctx.provider` (Magpie's own outbound HTTP). Inner codex talks straight to xingchi, and T3 continuations send codex's internal thread `input`, not harness `messages`. Bridge handles this via `maxRelayTurns` re-anchoring instead |

## What passed live on xingchi (`gpt-6.3-astra`, wallet keys)

1. **Plain text (T3)**: stream (`PONG`, live content chunks, `finish_reason:"stop"`, usage mapped)
   and non-stream (`PONG`, `stop`, usage). Also passed **through Magpie's Go gateway HTTP**
   (`:3425/v1/chat/completions`, model `xingchi-codex/gpt-6.3-astra`, Bun 1.5.0 plugin host):
   `PONG` with 2 content chunks in ~3.8 s.
2. **Tool round-trips on `code_mode_only` model (`gpt-6.3-astra`)**:
   - `tool-req1-stream`: `get_weather({"city":"Paris"})`, `finish_reason:"tool_calls"`, per-leg usage (`521/18`, total `539`).
   - `tool-req2-stream`: continuation answered `get_weather` on the same codex turn → `"Paris is currently sunny and 21°C (70°F)."`, **12 live SSE content chunks**, `stop`, per-leg usage (`557/16`, total `573` — leg-2 usage only, not leg1+leg2 sum), same `chatcmpl` id (`cidMatch:true`).
   - Non-stream pair: `get_weather` → `"It's currently 19°C and cloudy in Paris."` (per-leg usage `557/14`).
3. **`response_format: json_schema`**: returned exact `{"city":"Paris","country":"France"}` (direct and through Magpie gateway HTTP `{"city":"Paris"}`).
4. **`tool_choice: "none"` + `temperature` + `max_tokens`** (via loopproxy overrides): returned plain text with 0 tool calls, `stop`.
5. **Image input through bridge → Magpie gateway**: a solid red PNG sent as `image_url` data URL → relay received real `input_image` via `turn/start` `localImage` → model replied `"Red"`, `finish_reason:"stop"`.
6. **Re-anchoring on a real chain (partial before `USER_INACTIVE`)**: with `maxRelayTurns=45` on a
   consistent `get_counter` chain, thread 1 ran 45 tool steps (`modelCalls=45`, 219 s), and at
   continuation **#46 the bridge re-anchored onto a new codex thread** (`>>> RE-ANCHOR #1 at HTTP
   round 46 … new=01a2b13a-… cidSame=true`), continuing cleanly through **78 total model calls**
   with **the same `chatcmpl` id** and no `session_turn_limit_exceeded` before xingchi suspended the
   account at round 79. Multi-reanchor completion and exact slot release after multiple re-anchors
   are covered offline by unit test 29 (`maxRelayTurns:1` across a 5-step chain, `ALL5DONE:5`,
   same `chatcmpl` id, 0 leaked slots). Crossing >100 model calls on one real account is
   **unproven live** and **not recommended** given the `USER_INACTIVE` suspension risk.

## Magpie plugin-host contract bugs found & fixed during testing

Testing through Magpie's real Bun host exposed three real bugs that direct unit tests had missed:

1. **`magpie.option()` is boolean-only**: Magpie's host `optionValue(provider, key)` returns
   `optionValues(provider)[key] === true` — **`false` for every key not declared in `auth.options`**.
   Our `opt()` read `magpie.option()` first and only fell back to the factory's second `options`
   argument on `undefined`/`null`/`""`, so `false` masked `binary`, `t3`, `gateMs`, etc. Symptom
   through Magpie's gateway: `Codex CLI not found (HTTP 503)` and `tool_call:false` (HTTP 400 on
   `tools`). Fixed in `index.mjs` `opt()` to read `options[key]` (from `magpie plugin options`,
   stored in `plugins.json` and passed as the 2nd factory argument) first; test 28 reproduces the
   exact Magpie host `option()`/`options()` behavior.
2. **Model `tool_call` flag**: Magpie's gateway rejects `tools` requests unless `model.tool_call`
   is `true` (mapped to `capabilities.toolcall`). `config()` and `provider.models()` now set
   `tool_call` live from `t3Enabled()` and never overwrite it with stale `provider.models` values.
3. **Re-anchor slot double-release**: `turn.outcome.then(release)` captured `release` directly, so
   setting `oldTurn._slotRelease = noop` during re-anchor did not stop the old turn from decrementing
   the account slot when interrupted, causing slot undercount over multiple re-anchors. Fixed with
   explicit `_slotTransferred` ownership transfer (test 29).

Also fixed during usage verification:
- **Per-leg `usage`**: codex's `thread/tokenUsage/updated` for a tool-calling step fires only when
  its tool is answered (start of the *next* HTTP leg), so `tokenUsage` delta accumulation put leg
  1's tokens into leg 2. Now `lib/loopproxy.mjs` scans each `/responses` SSE stream's
  `response.completed.usage` per thread and `legUsage` sums exactly the model calls completed
  in that HTTP leg (verified on real codex: leg 1 `10/5`, leg 2 `10/5`; multi-call `burst` sums `22/8`).
- **Concurrent cold-pool `acquire` race**: two simultaneous turns on an empty pool each spawned an
  app-server and orphaned one. Serialized per account with `acquireInflight` (test 27).
- **Post-commit partial-failure semantics**: T3 legs that fail after partial text now emit the real
  error (HTTP status pre-200, in-band `{"error":…}` frame after commit) instead of `finish_reason:"stop"`,
  matching T2 (test 26).
- **App-server spoof surface removed**: `initialize.clientInfo.name = "codex_cli_rs"` (was plugin
  name, which changed wire `client_metadata.originator`), and per-thread `config` disables host
  `skills_instructions` leakage. Note `model_catalog_json` normalization adds a harmless built-in
  `message_user` tool alongside `dynamicTools` (codex's native tool config).

## Final verification state

- Unit tests: **76/76 pass** (`node --test --test-force-exit --test-timeout=30000 test/plugin.test.mjs test/t3.test.mjs`).
- Real codex 0.180.0 local e2e: `test/e2e-tools.mjs` PASS (including concurrent per-thread
  overrides `temperature` 0.13/0.91, `max_tokens` 321/654, `tool_choice` none/auto, and
  `response_format` `json_schema` on the wire, with `user-agent: codex_cli_rs/0.180.0` and
  `originator: codex_cli_rs` intact), `test/e2e-real.mjs` PASS, `test/e2e-image.mjs` PASS,
  360 s `item/tool/call` park survival PASS.
- Share bundle: `share/codex-xingchi/` and `share/codex-xingchi-plugin.zip` refreshed and verified
  (76/76 tests from extracted zip; `e2e-real.mjs` is now self-contained, no external `spike/` dependency).
