# Section: wire selection + model catalog (deployed `github:2228293026/magpie-plugin-xingchi` 0.5.4)

Files (root `D:/rea-work/tmp/codex-cli-inspect/prior-art/deployed-xingchi/magpie-plugin-xingchi/`): index.mjs (2375 ln), recovery.mjs, turn-limits.mjs, package.json. Comparison root: `D:/rea-work/tmp/codex-cli-inspect/plugin/codex-xingchi/`. Contract: `D:/rea-work/tmp/codex-cli-inspect/docs/magpie-plugin-contract.md` (wire table at :54-61).

## 1. Wire selection (`wireEntry`, index.mjs:823-842)

| decision | rule | cite |
|---|---|---|
| per-model npm | `api.npm = isClaudeModel(entry.id) ? "@ai-sdk/anthropic" : "@ai-sdk/openai"` | index.mjs:824,829 |
| claude test | `id.startsWith("claude-")` | index.mjs:127-129 |
| provider default | `cfg.provider.xingchi.npm = "@ai-sdk/openai"` (OpenAI Responses), set once via `??=` | index.mjs:1622-1627 |
| api id/url | `api.id = apiId ?? entry.id` (upstream name kept verbatim), `api.url = baseUrl` = `https://api.xingchiapi.com/v1` | index.mjs:827-829, 40, 1587 |
| capabilities block | `temperature:true, reasoning, attachment:false, toolcall: entry.tool_call !== false, input/output text-only` | index.mjs:830-837 |
| rate | numeric `out.rate = rate` (group multiplier) | index.mjs:840 |

Contract mapping (magpie-plugin-contract.md:58-59): `@ai-sdk/anthropic` → Magpie POSTs **Anthropic Messages** to `<api.url>/messages`; `@ai-sdk/openai` → **Responses** to `<api.url>/responses`. So the claude-* special case exists because the xingchi gateway serves Claude models **only on the Messages endpoint**, and (measured, index.mjs:131-133) **only when the system prompt carries the Claude Code identity** — UA/headers are not checked. Loader prepends `CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."` for claude requests when absent (index.mjs:133-134, applied 2044-2047 via `withClaudeCodeIdentity` 136-144).

**Per-request "Responses vs Messages" is made by Magpie at wire-build time from `api.npm`, not by the plugin's fetch.** The loader adapts to whatever body shape arrives:
- `normalizeResponsesBody` no-ops unless `"input" in body` — Chat/Messages bodies pass through untouched (index.mjs:752-753; only Responses gets system→instructions hoist, `previous_response_id` delete, `store:false`, history packing, `ultra`→`max` effort remap 743-795).
- `claudeRequest = isClaudeModel(parsed.model)` (index.mjs:2057) suppresses Responses-only machinery: no turn-limit scope (`responsesPost` requires `!claudeRequest`, 2066), no UA rewrite (`if (!claudeRequest) headers.set("user-agent", ...)`, 2078 — Claude requests keep the real client's UA).
- Group pin: model ids ending `-g<N>` (`GROUP_MARK = /-g(\d+)$/`, index.mjs:298) are marked by users in `api.id`; loader swaps that group's key into `authorization`/`x-api-key` and strips the mark from the body (modelInBody 547-558, stripModelMark 561-569, key swap 2035-2043, 503 `group_key_unavailable` when key missing 2037-2038).
- UA policy for non-claude: models matching `gpt-*`/`codex-*` (`requiresCodexClient`, index.mjs:680-683) must carry `codex_cli_rs/0.178.0` (`CODEX_UA` :83, version compare :685-695, selection :697-700); everything else gets the `options.userAgent` preset (default `opencode/2.5.0`, UA_PRESETS :69-82). 403 fallback to default UA once, but never for claude or codex-required models (index.mjs:2135-2136, 2196-2201).

## 2. `provider.models` real-time enumeration (index.mjs:2231-2372)

Two branches, both bypassing codex (plain HTTP):

**A. Panel-token branch** (browser/web-token login, 2239-2321):
1. `collectGroupKeys(panelBase, token, ua, key)` (464-485): `listGroups` + `listPanelKeys`; per group pick the primary key itself if group-bound else any `isActiveKey` key (`status ∈ {"",active,enabled}`, 306-309); `createPanelKey("magpie-gN", groupId)` **only** when `autoProvisionKeys` (default false, package.json:51).
2. Sort groups usable-first (dedicated vs normal balance pools, `groupUsable` 521-525, balances via panel `/user/profile` 507-518), primary group next (2271-2273).
3. Per group key: `listModelsForKey` = GET `${baseUrl}/models` w/ that key, 15 s timeout, `!ok → []` (492-504). First listing of an id wins (`Object.hasOwn(out,id)`, 2280); rows starting `gpt-image` skipped (2280).
4. Display name: `` `${modelDisplayName(id, row.display_name)} · ${rateLabel(g.rate)}` `` + `（group name）` when the rate label collides + `（余额不足）` when group pool ≤ 0 (2282-2287; `rateLabel` → `"Nx"`, 300-304; `modelDisplayName` 147-154 maps `claude-opus-5-5` → "Claude Opus 5.5").
5. Entry = `wireEntry(spec ? modelEntry(MODELS[id] ?? CLAUDE_OPUS_MODELS[id], id) : {limit: liveModelLimit(id), reasoning:false, tool_call:true, modalities:{input:[text]}}, {rate: g.rate, reasoning: spec !== undefined})` (2281-2300). `liveModelLimit` = claude-opus entries else **128000/32768** (120-125).
6. Writes: group cache `xingchi-groups.json` in Magpie config dir, two-phase (groups first so key-only accounts get rates, then `models: {id→groupId}`) 2248-2255, 2308 (why-not-plugin-dir comment 313-315: magpie hot-reload kills hosts on file churn → ECONNRESET 502s); `saveGroupKeys` → auth metadata `{groupKeys, modelGroups, primaryGroup}` + in-memory `groupRoutes` (2314-2315, 534-544, 2032).
7. `applyToolSupport(toolProbes, ua)` (2311, defined 1606-1617).

**B. Key-only branch** (2325-2371): GET `/models` with the account key (15 s); any failure / non-array `data` → `fallbackModels(provider.models)`. Names still get `· rate` from the group cache (2346-2351); probes applied (2369).

**`fallbackModels(models)` (index.mjs:813-819) is NOT a catalog** — it returns Magpie's current provider list and only re-attaches `serviceTiers` from static `MODELS`, because Magpie drops `serviceTiers` when rebuilding models from config (comment 812). Static `MODELS`/`CLAUDE_OPUS_MODELS` (94-118) are used only for `config()` bootstrap + spec/label lookup. **Conflict note:** the section brief's "models.dev fallback" — models.dev is only the *provenance* of the static table's context/output numbers ("取上游模型目录 https://models.dev/api.json，2026-11-20", index.mjs:86); nothing fetches it at runtime.

## 3. Tool-capability probing

- `probeToolSupport(baseUrl, key, model, ua)` (index.mjs:856-898): POST `/responses`, body `{model, input:"probe", tools:[probe_tool function], tool_choice:{type:"function",name:"probe_tool"}, max_output_tokens:16}`, UA from `requestUserAgent`, 20 s abort. `true` iff ok && `status!=="failed"` && no `recoveryFailure`; `false` iff `rejectsToolCalls`; **`null` (inconclusive → keep prior value) otherwise** (redirect, throttle, net error); **claude models always `null`** (858 — generic Responses probe can't measure them). Forced `tool_choice` is essential: without it the channel check never triggers (comment 851-852; `tool_choice:"none"` passes even on tool-less channels).
- `rejectsToolCalls(failure, status)` (recovery.mjs:77-84): only status 200/400/422; excludes rate/quota/billing/auth/permission/`client_not_allowed`/`session_turn_limit` texts; matches `only supports chat completions` / `does not support tools[.!]$` / `tools are not supported [for this model]` shapes.
- Cache (index.mjs:900-989): file `xingchi-tool-probes.json`, version 1, scope = sha256 `[baseUrl,key,model]` (912-914), **TTL: measured hit 6 h (`PROBE_TTL_MS` 901), null/miss 30 min (`PROBE_MISS_TTL_MS` 902)**; atomic temp+rename mode 600; in-flight dedup (977); a concurrent live rejection (below) wins over a pending probe (980-981).
- Gating: option `probeToolCapabilities` (default **false**, package.json:52 — and the live 2026-12-25 deployment `{codexAutoHandoff:true, codexAutoOpen:true, historyPacking:true}` leaves it unset ⇒ **no active probes run today**), and per-entry `allowProbe = … && (!group || group.source !== "dedicated" && Number(group.rate) <= 1)` (index.mjs:1610) — never burn dedicated balance or pay >1x to probe. Claude entries skipped outright (1609). Outcome writes `entry.tool_call = entry.capabilities.toolcall = supported` and `entry.tag = "曾拒绝工具调用"` (≤16-char Magpie tag) (1613-1615).
- **Passive learning even with probing off:** in the loader, any Responses POST carrying function/custom tools sets `toolScope` (2067-2070); a stream failure satisfying `rejectsToolCalls` does `rememberProbe(store, toolScope, false)` (2137-2140) — so the catalog's next refresh (or cache hit at 1611) sees `tool_call:false` without an explicit probe.
- Turn-limit-aware filtering — **conflict note:** the brief expected turn-limit-driven catalog filtering; there is none. `turnLimits` (turn-limits.mjs:152-202, file `xingchi-turn-limits.json`, TTL 1 h :6, sha256 scopes, separate `user` vs `model` metrics via `turnLimitScope(…, metric)` 69-81) is consumed **only at request time**: `packingOptions()` feeds `maxTurns`/`maxModelTurns` into `packResponsesHistory` (2014-2022), cold-start fallback `presetModelTurns = 100` for Responses posts (1594, 2019), and the retry-pack guard `packed user turns ≤ maxTurns && model turns ≤ maxModelTurns && < sentModels` (2204-2217). `parseTurnFeedback` scrapes `session_turn_limit_exceeded` messages for the numeric cap, Chinese+English patterns (turn-limits.mjs:26-63); remember-backoff = `limit-5` or `min(rejectedAt, sentModels)/2` (2114-2116). The companion middleware `xingchi-turn-guard` 1.2.0 (mode=checkpoint maxTurns=85 keepRecentTurns=30, providers `["xingchiapi"]`, `hostPatterns ["xingchiapi.com"]`, and `p.name === "星驰"` fallback match, turn-guard.middleware.js:177) caps turns at chat level, not in the catalog.

## 4. Static catalog vs our bridge `FALLBACK_MODELS` (plugin/codex-xingchi/index.mjs:28-44)

Deployed `MODELS` (17 text ids) vs ours (15 ids): **missing `gpt-5.3-codex-spark` (128000/32000) and `codex-auto-review` (128000/32768, index.mjs:109-111)**; our `gpt-6.3-astra` keeps `persistent` effort (ours :39 vs deployed :105) but **drops `serviceTiers:["priority"]`**. All 1050000/128000 and 400000/128000 limits match.

Live catalog paths — deployed `provider.models` (branch A/B above) vs ours (plugin/codex-xingchi/index.mjs:486-511: single GET `${relay}/models` 15 s, regex filter `!/image|audio|tts|whisper|transcribe|dall|embed/i`, unknown ids → `modelShape(id,{name:id})`, error → declared + `Symbol.for("magpie.fellBack")`):

| axis | deployed xingchi | our xingchi-codex bridge | mislabel risk for codex-bridged provider |
|---|---|---|---|
| per-model npm | anthropic for `claude-*`, openai (Responses) else | `@ai-sdk/openai-compatible` for **all** (:400; Chat Completions wire) | claude-* rows surfaced by live `/models` (5 accounts share the relay) enter our catalog (:502) and are sent Chat→codex→Responses; xingchi refuses that combination (Messages-only + identity gate) ⇒ 403/404 after a full codex spawn. Deployed would list them on anthropic wire instead. Filter `claude-*` out of the bridge or wire them through `codex` is impossible — **drop them.** |
| `tool_call` | live models default `true`, corrected by probe/passive-learn | hard `false` (`modelShape` :54; tools rejected pre-spawn 400 + `x-magpie-no-retry` :256-257) | honest for the bridge, but Magpie agents will *never* attempt tools on these ids even where the relay's same-name model is tool-capable via the sibling xingchi provider — keep both providers listed (as deployed; turn-guard targets `providers:["xingchiapi"]` not ours). |
| `reasoning` | only ids in static `MODELS`/`CLAUDE_OPUS_MODELS` (`spec !== undefined`, :2299) | always `true` (:53) | unknown live ids (new relay models, `gpt-astra-legacy`-style aliases) advertise reasoning + no variants: effort selectors missing; a chat-only upstream model still shows as reasoning-capable. |
| unknown-id limits | `liveModelLimit` → **128000/32768** | `modelShape` default → **500000/128000** (:52) | over-advertised context: Magpie packs past the relay's real window → 400s our classifier maps to "Context overflow" (:155) but only after a wasted 15-30 s codex spawn; also beats turn-guard's token math. |
| `efforts`/variants | static ids carry `low…max` (6.3-astra +`persistent`) | copied for static ids; unknown → none | we forward `body.reasoning_effort` → `--effort` (:260,281; runner.mjs:21) without deployed's `ultra→max` remap (index.mjs:758-764) — relay rejects `ultra` on some pools. |
| names/labels | `Name · 1x（专属池）（余额不足）`, numeric `rate` | bare id/name; no rate | 5-account pool with mixed group multipliers reads as homogeneous; cost routing signals (`free`, `rate`) lost. |
| image/audio | skip `gpt-image*` only | skip broader regex | ours also drops `gpt-4o-image`-style ids and any future `*-embed` gateway text model name collision (`gpt-6-embedded` would match `/embed/i`) — false negatives possible. |
| serviceTiers | kept via `fallbackModels` re-attach | absent | `gpt-6.3-astra` priority tier unselectable through the bridge. |

## 5. Deployed option defaults relevant to catalog/wire (package.json `magpie.options`, 46-55; live measured 2026-12-25)

`historyPacking:true` (live yes) · `presetTurnLimits:true` (→ cold-start `maxModelTurns=100`) · `repackQuantum:15` · `probeToolCapabilities:false` (live unset) · `autoProvisionKeys:false` · `upstreamRecovery:false` · `codexAutoHandoff:false`/`codexAutoOpen:true` (live handoff ON — Codex Stop-hook client feature, not a provider-wire concern) · provider `maxConcurrency:4`.

**Hardening takeaways for the bridge catalog:** (1) filter `claude-*` from live `/models` output (wire mismatch, §4 row 1); (2) mirror the `-gN` group-mark convention if multi-rate routing is ever added; (3) reuse the passive `rejectsToolCalls` wording set (recovery.mjs:77-84) if tool passthrough is implemented, since the bridge's blanket tool refusal hides exactly the message the deployed plugin treats as authoritative; (4) unknown-id limits should follow `liveModelLimit` (128000/32768), not 500000/128000; (5) add the two missing ids and `serviceTiers` to `FALLBACK_MODELS`, and re-attach tiers on fallback like `fallbackModels` (index.mjs:813-819) — Magpie drops them on config rebuild.
