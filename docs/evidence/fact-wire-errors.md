# Fact sheet — wire translation and error taxonomy for CLI-bridge plugins

Scope: how Magpie/OpenCode provider plugins that wrap a vendor CLI (Codex, OpenCode/Gemini, Antigravity `agy`, Mistral `vibe-acp`, Doubao desktop, Colab CLI) or a loopback sidecar translate model wire formats and map failures to HTTP. All facts come from the ten reports under `prior-art/`; citations are `<report>.md:<line>`. No secrets, emails, account ids or keys are reproduced. JSON blocks marked *schematic* use only field names named in the reports — the reports do not quote every chunk byte-for-byte.

## 1. Wire choice per plugin

| Plugin (provider id) | Declared wire | Intercepted endpoints | Streaming encoding | Non-stream |
|---|---|---|---|---|
| chatgpt-dot-bridge (`codex-aeon`) | `@ai-sdk/openai` (Responses); `also: ["@ai-sdk/openai-compatible","@ai-sdk/anthropic"]`; virtual base URL | `/responses`, `/chat/completions`, `/messages`, `/images/{generations,edits}`, GET `/models`; other paths 404; `/responses/compact` 404 `unsupported_endpoint` (chatgpt-dot-bridge.md:10) | Responses, Chat or Anthropic SSE, answered in the request's protocol | Protocol JSON |
| gemini-acp-auth (`google-ai-plan`) | `@ai-sdk/anthropic`; baseURL `google-ai-plan://local`; apiKey `google-ai-plan[:<profileId>]` | Anthropic Messages; `/count_tokens` answered locally (`ceil(chars/4)+1024` per image) (gemini-acp-auth.md:10) | Anthropic Messages SSE | Anthropic Message JSON (in-memory JSON mode; `jsonResponseFromStream`) |
| doubao-work-auth (`doubao-work`) | `@ai-sdk/openai-compatible`; `https://doubao-work.invalid/v1` | POST `/chat/completions` only; non-POST/other path 404 JSON (doubao-work-auth.md:10) | Chat Completions SSE | `Response.json(completion(...))` |
| codexdots (`codexdots`) | `@ai-sdk/openai`; `https://codexdots.local/v1` | GET `*/models`, POST `*/responses` only (codexdots.md:10) | Responses named SSE with incrementing `sequence_number` | Full Responses object (`usage:null`) |
| ai-sdk-provider-codex-cli | not a Magpie plugin (AI SDK `LanguageModelV4`) | n/a | AI SDK stream parts (`text-*`, `reasoning-*`, `tool-*`, `finish`) (ai-sdk-provider-codex-cli.md:14) | AI SDK `doGenerate` result |
| agy-cli-auth (`agy-cli`) | `@ai-sdk/anthropic`; `agy://local`; apiKey `agy` | Anthropic Messages; local `/count_tokens`; image routes delegated (agy-cli-auth.md:10) | Anthropic Messages SSE | Anthropic JSON via `jsonResponseFromStream` / `bufferedAnthropicResponse` |
| cloud-agents (`codex-cloud`, `codex-agents`, …) | `@ai-sdk/openai-compatible`; fake `api` URL | POST `*/chat/completions` only (cloud-agents.md:10) | Chat Completions SSE | JSON `chat.completion` |
| mistral-vibe-auth (`mistral-vibe`) | `@ai-sdk/anthropic`; `vibe://local` | POST `/messages`, `/count_tokens`; other paths 404; non-JSON/no messages 400 (mistral-vibe-auth.md:10) | Anthropic Messages SSE | One JSON message |
| npm-bridges freepi | `@ai-sdk/openai-compatible`; loopback `127.0.0.1:18442/v1` | Chat Completions routes | Byte-for-byte upstream passthrough (SSE, `tool_calls`, `reasoning_content`) (npm-bridges.md:13) | Upstream passthrough |
| npm-bridges today | `@ai-sdk/openai-compatible`; loopback `127.0.0.1:18542/v1` | Chat Completions + Anthropic `/v1/messages` | Synthesized Chat SSE (role delta, one full-content delta, `finish_reason:"stop"`, `[DONE]`); Anthropic non-stream only (npm-bridges.md:14) | `chat.completion` JSON zero usage; Anthropic message JSON, `stop_reason:"end_turn"`, zero usage |
| colab-auth (`colab`) | `@ai-sdk/openai-compatible`; loopback tunnel `/v1` | Chat Completions | Raw passthrough (`new Request(dest, asked)`; Response untouched) (colab-auth.md:10) | Raw passthrough |

## 2. SSE chunk sequences and non-stream JSON shapes

### 2.1 OpenAI Chat Completions

Sequence per doubao-work-auth.md:10, cloud-agents.md:10 and npm-bridges.md:14:

1. Role chunk (`delta.role = "assistant"`).
2. `reasoning_content` deltas (doubao thinking blocks; cloud-agents progress/heartbeat).
3. `content` deltas. doubao emits prefix-diff deltas from `Streamer.update` and holds back text that may start `<tool_call>` or `{"tool_calls"` (`heldFrom`) (doubao-work-auth.md:10,19); cloud-agents may send cumulative content deltas.
4. Finish: doubao emits parsed `tool_calls` with `finish_reason:"tool_calls"`, else `finish_reason:"stop"`, then a separate usage-only chunk (doubao-work-auth.md:10). cloud-agents emits final `delta:{}` with `finish_reason:"stop"` and estimated usage (chars/4) (cloud-agents.md:10).
5. `data: [DONE]`.

*Schematic* (envelope nesting is not quoted in the reports; only the named fields are facts):

```json
{"object":"chat.completion.chunk","delta":{"role":"assistant"}}
{"object":"chat.completion.chunk","delta":{"reasoning_content":"…"}}
{"object":"chat.completion.chunk","delta":{"content":"…"}}
{"object":"chat.completion.chunk","delta":{},"finish_reason":"stop","usage":{…}}
data: [DONE]
```

### 2.2 OpenAI Responses (codexdots.md:10)

Named SSE events: `response.created` → `response.in_progress` → `response.output_item.added` → `response.content_part.added` → `response.output_text.delta` (per delta) → `response.output_text.done` → `response.content_part.done` → `response.output_item.done` → `response.completed` → `data: [DONE]`. Mid-stream failure emits `response.failed` then `[DONE]`:

```
event: response.failed
data: {"response":{"status":"failed","error":{"code":"bridge_<status>","message":"…"}}}
data: [DONE]
```

Non-stream shape (codexdots.md:10, literal field list):

```json
{"object":"response","id":"resp_<uuid>","status":"completed",
 "output":[{"type":"message","id":"msg_<uuid>","role":"assistant",
            "content":[{"type":"output_text","text":"…","annotations":[]}]}],
 "usage":null,"previous_response_id":"…"}
```

chatgpt-dot-bridge Responses mode emits `response.created`, `output_item.*`, `reasoning_summary_text.delta`, `output_text.delta`, `function_call`/`custom_tool_call` items, then `response.completed` or `response.failed` (chatgpt-dot-bridge.md:10).

### 2.3 Anthropic Messages

Sequence per gemini-acp-auth.md:10, agy-cli-auth.md:10 and mistral-vibe-auth.md:10:

1. `message_start` — gemini: `msg_...`, model, input-token estimate, output 0; agy: usage zeros; mistral: emitted on first output or after 20 s `startMs`.
2. `content_block_start` / `content_block_delta` / `content_block_stop` for `thinking` (`thinking_delta`, plus `signature_delta`: synthetic `oc_...` in gemini; HMAC prefix `agyb1.` in agy), `text` (`text_delta`), `tool_use` (`input_json_delta`), and in agy also `server_tool_use`, `web_search_tool_result`. agy batches tool JSON for `TOOL_BATCH_WINDOW_MS = 30` ms; gemini sends the complete JSON in one `input_json_delta`.
3. `message_delta` with `stop_reason` and usage.
4. `message_stop`.

Mid-stream error (gemini-acp-auth.md:35, mistral-vibe-auth.md:10, agy-cli-auth.md:25):

```
event: error
data: {"type":"error","error":{"type":"…","message":"…"}}
```

gemini's JSON error shape adds optional `code`: `{type:"error", error:{type, code?, message}}` (gemini-acp-auth.md:35).

### 2.4 Non-stream summary

- chatgpt-dot-bridge: protocol JSON in the request's protocol (chatgpt-dot-bridge.md:10).
- gemini/agy/mistral: Anthropic Message JSON (`stream:false` buffers or runs in-memory JSON mode) (gemini-acp-auth.md:10, agy-cli-auth.md:10, mistral-vibe-auth.md:10).
- codexdots: full Responses object, `usage:null`, `previous_response_id` echoed (codexdots.md:10).
- today: `chat.completion` JSON with zero usage; Anthropic `/v1/messages` returns `content:[{type:"text"}]`, `stop_reason:"end_turn"`, zero usage, no SSE (npm-bridges.md:14).
- colab/freepi: engine/upstream bytes returned untouched (colab-auth.md:10, npm-bridges.md:13).

## 3. Pre-stream gating: committing HTTP 200 only after real output

| Plugin | Gate before 200 | Evidence |
|---|---|---|
| chatgpt-dot-bridge | Waits for upstream admission plus a pre-commit window of 600 ms (1000 ms with output schema); early 4xx/5xx become real HTTP statuses; comment says this enables Magpie token refresh and failover. Responses context overflow stays on the `response.failed` SSE path. | chatgpt-dot-bridge.md:10,34,48 |
| gemini-acp-auth | `step.stepReady` resolves `{ok:false,error}` before `streamResponse` commits 200 SSE headers; `jsonError` returns HTTP status/headers so Magpie can fail over on 401/403/429/5xx. After the first event only `sse.fail` (`event: error`), status stays 200. | gemini-acp-auth.md:37,52 |
| doubao-work-auth | `sse()` awaits the first update before returning the Response, so pre-reply failures are real HTTP errors; later failures emit `data: {"error":…}`. | doubao-work-auth.md:10,25 |
| mistral-vibe-auth | `message_start` fires on first output or after 20 s `startMs`; errors before stream start return HTTP JSON, already-started failures send `error` event and close. | mistral-vibe-auth.md:10,25 |
| agy-cli-auth | Loader pre-checks run before spawn: missing agy → 503, expired sign-in → 401, disabled → 403. On auth error/renewal stall it retries once on a fresh process if nothing was emitted; SSE error stops the process unless `keepProcess`. | agy-cli-auth.md:25 |
| codexdots | Non-stream errors return the JSON error status; mid-stream errors emit `response.failed` after a 200 header. | codexdots.md:28 |
| cloud-agents | No pre-stream gate for late failures: stream terminal errors after 200 are `data: {"error":…}`, so late auth/error cannot set `X-Magpie-Sign-In` or trigger HTTP failover. | cloud-agents.md:25,41 |
| freepi / today / colab | Passthrough or synthesized streams; no pre-stream wait described. | npm-bridges.md:13-14, colab-auth.md:10 |

## 4. Master error-mapping table

Columns: condition → detection signal → HTTP status → headers → body/code → retry semantics. Multiple plugin examples per row; see §10 for the per-plugin matrix.

| Condition | Detection signal | HTTP | Headers | Body / code | Retry semantics |
|---|---|---|---|---|---|
| Missing CLI / binary | gemini `cli_not_found` (also auto-installs pinned OpenCode 2.6.7 on sign-in or request); agy loader pre-check missing `agy`; mistral spawn failure / old / install failure; cloud-agents codex-cloud ENOENT; colab ENOENT; doubao `app_missing`; ai-sdk spawn ENOENT / init ENOENT | gemini 503; agy 503; mistral 503; codex-cloud 401; colab 500; doubao 503; ai-sdk no HTTP | mistral: actionable message (`VIBE_ACP_PATH` / `uv tool install mistral-vibe`); codex-cloud: `X-Magpie-Sign-In: kept` + install instruction | gemini `cli_not_found`; colab `cli_missing`; doubao `app_missing`; codex-cloud 401 kept | gemini `cli_not_found` 503 (retryable across accounts per 401/403/429/503 rule); codex-cloud kept (not account expiry) |
| Not logged in / sign-in expired | gemini text: not logged/signed in, authentication required, unauthorized, invalid_grant, expired token, please sign in; agy auth-required/not-signed-in/invalid_grant; mistral missing key or ACP -32000; doubao `doubao_signed_out` / `from_logout`; codex-cloud logged-out wording / `codex login status`; codexdots missing auth.json or API key | 401 (gemini, agy, mistral, doubao, codex-cloud, chatgpt-dot-bridge); codexdots throws 401; freepi 503 `not_logged_in`; colab never 401 | gemini `X-Magpie-Sign-In: expired`; agy `X-Magpie-Sign-In: expired`; mistral `X-Magpie-Sign-In: expired`; codex-cloud `X-Magpie-Sign-In: expired`; codexdots `X-Magpie-Sign-In: kept` on all responses | gemini `auth_expired`; agy `signIn:"expired"`; mistral "Mistral refused the Vibe key: sign in again"; doubao `{error:{message,type}}` + `signIn:"expired"` rethrown; codex-cloud `cloud_agent_error` + " — sign in again with magpie plugin login <id>"; freepi `not_logged_in` | gemini `noRetry:false` (failover across accounts); agy no-retry; mistral `noRetry`; codexdots bypasses Magpie account marking; freepi surfaces as 503, no account mark |
| Upstream auth 401 | chatgpt-dot-bridge ASB 401 sets `signIn:"expired"`; gRPC UNAUTHENTICATED 16 → 401; codex-agents 401 or 403 with auth error code | 401 | chatgpt-dot-bridge: no `X-Magpie-Sign-In` header; cloud-agents `X-Magpie-Sign-In: expired`; gemini/agy/mistral expired | chatgpt-dot-bridge `authentication_error`; gemini `auth_expired`; cloud-agents `cloud_agent_error` | chatgpt-dot-bridge loader marks account and force-refreshes once if a refresh token exists; borrowed logins (`refresh:""`) propagate 401; cloud-agents `normalizeError` maps `signIn:"expired"`→401, preserves 400–599, else 502; ai-sdk `isRetryable` always false |
| Model not allowed (403/404) | doubao `升级` row / unknown model; gemini disabled/ineligible/forbidden/region, "model not on plan", `model_unavailable`; agy disabled/verification/refusal; chatgpt-dot-bridge upstream 403; codex-agents non-auth 403; codexdots unknown endpoint / foreign `previous_response_id`; freepi `image_input_not_allowed`, `model_requires_credits`; colab non-loopback/cross-origin | doubao 403 `doubao_upgrade` / 404 `model_not_found`; gemini 403 `permission_error` / 400 noRetry / 400 `model_unavailable` without No-Retry; agy 403 no-retry; chatgpt-dot-bridge 403 `permission_denied`; codex-agents 403 kept; codexdots 404 `bridge_404`; freepi 400 (rewritten) or pass-through 403; colab 403 `not_loopback` | gemini `X-Magpie-No-Retry: true` on 400 invalid; agy `x-should-retry:false` on no-retry 400s; cloud-agents `X-Magpie-Sign-In: kept` | freepi rewrites upstream 403 `image_input_not_allowed` to 400 `invalid_request_error` because Magpie treats 403 as sign-in expiry; gemini `model_unavailable` is deliberately failover-friendly | gemini 403 `noRetry:false` retryable across accounts; `model_unavailable` retryable; agy 403 no-retry; codex-agents 404 follow-up raises `FollowupRejected` and starts a new session |
| Quota / usage limit | chatgpt-dot-bridge rate-limit or usage-limit codes, gRPC RESOURCE_EXHAUSTED 8; gemini quota/monthly allowance/RESOURCE_EXHAUSTED; mistral ACP -31001 `data.reason==="usage_limit"`; agy low credits vs quota with reset; codex-cloud rate-limit wording/429; codex-agents 429; freepi upstream 429 `hourly_ceiling`; ai-sdk `usageLimitExceeded` | 429; ai-sdk has no HTTP (finishReason `length`); doubao repo main `doubao_quota` | chatgpt-dot-bridge `Retry-After`; gemini `Retry-After`; mistral `retry-after`; agy `Retry-After` from `resets_in_seconds`; cloud-agents `Retry-After` when present | chatgpt-dot-bridge `rate_limit_exceeded`; gemini `rate_limit_error`; mistral 429; agy 429 | chatgpt-dot-bridge Retry-After; gemini retryable across accounts; mistral usage_limit `noRetry`; agy low-credit 429 no-retry, quota 429 retryable; codex-agents retries 429 only when Retry-After parseable; codex-cloud CLI 429 surfaces immediately (no parsed Retry-After) |
| Rate limit 429 | gemini "rate limit"; agy safety pre-check rate limit; codexdots in-plugin worker cap; cloud-agents `pollWithBackoff`; freepi upstream 429 | 429 | as above | gemini `rate_limit_error`; codexdots `bridge_429` "All four workers are busy" | gemini parses `retry-after: N` or `resets after/in` compound d/h/m/s; codexdots immediate (no queue); cloud-agents poll retries 408/5xx/network up to 3 failures |
| Context window exceeded | chatgpt-dot-bridge context overflow; gemini "prompt too long/context exceeded"; mistral ACP -31004; ai-sdk `contextWindowExceeded` | chatgpt-dot-bridge 400 `context_length_exceeded` (Anthropic: "prompt is too long"); gemini 400 `invalid_request_error`; mistral 400 "prompt is too long: …"; ai-sdk finishReason `length` | gemini `X-Magpie-No-Retry: true`; mistral `x-should-retry: false` | see codes | gemini/mistral no-retry; chatgpt-dot-bridge Responses context overflow stays on `response.failed` SSE path |
| Invalid request 400 | bad JSON/body; gemini invalid argument/bad request; agy content_filter; codexdots non-user role/image/tool item; cloud-agents env refusal; colab non-Linux/macOS; today empty messages | 400; gemini also 409 `tool_result_mismatch`; codexdots 400 `bridge_400`; chatgpt-dot-bridge 400/422/invalid_json_schema → 400 | gemini `X-Magpie-No-Retry: true`; agy `x-should-retry:false` only on no-retry 400s; mistral `x-should-retry: false` | chatgpt-dot-bridge `invalid_request_error`; gemini `invalid_request_error`; doubao `invalid_request_error`; agy `invalid_request_error`; colab `unsupported_platform`; today `{error:{message,type}}` | gemini `noRetry:true`; mistral `noRetry`; agy no-retry; cloud-agents 400 kept (one rediscovery retry only when env came from option) |
| Server overloaded 503 | chatgpt-dot-bridge overloaded / policy capacity / gRPC UNAVAILABLE 14; gemini overloaded/503/529/capacity; agy busy/no-capacity; doubao `app_*`; mistral spawn/old/install; colab `engine_missing`/`gpu_quota` | 503 | agy `X-Magpie-Sign-In: kept` for renewal-stalled; gemini none special | chatgpt-dot-bridge `server_overloaded`; gemini `overloaded_error` (also `busy`, `session_closed`, `startup_cancelled`, `cli_not_found`); colab `engine_missing`, `gpu_quota`, default code `colab` | chatgpt-dot-bridge retryable; gemini 503 retryable across accounts (startup_cancelled noRetry); agy retryable; doubao 503 |
| Timeout 504 | doubao send >15 s, first reply >120 s, idle >180 s, total >900 s; codexdots 10-min timer; cloud-agents `maxRunMinutes` default 30; ai-sdk app-server request timeout 30 s default; colab CLI timeout | doubao 504 `doubao_timeout`; codexdots 504 `bridge_504`; cloud-agents 504 with rejoin instruction; ai-sdk APICallError "Request timed out for method '<m>'"; colab 500 `cli` (SIGKILL) | none special | doubao `doubao_timeout`; cloud-agents rejoin instruction; ai-sdk message | no internal retry described; colab SIGKILLs; cloud-agents last-subscriber cancel aborts shared controller |
| CLI crash / nonzero exit | ai-sdk exit code, `turn.failed`/`error` JSONL, app-server crash; codexdots spawn/stdin/close, malformed stdout, non-completed turn; codex-cloud other nonzero / failed task; colab nonzero; doubao empty/failed reply; mistral default | ai-sdk no HTTP; codexdots 502 `bridge_502`; codex-cloud 502 kept; colab 503 or 500; doubao 502 `doubao_failed`; mistral 502 | cloud-agents `X-Magpie-Sign-In: kept` | ai-sdk "Codex CLI exited with code N" (+ exitCode/stderr/promptExcerpt), "JSON-RPC error <code>: <message>", "Request N failed after app-server crash", "Thread '<id>' not found after server restart…"; codexdots "Codex exited (code)", `turn.error?.message` with fallback `'Turn '+status`, generic "Codex upstream or protocol failure"; colab `gpu_quota` / `cli` | codex-cloud keeps CLI output in 502; codexdots no internal retries; ai-sdk `isRetryable` false; mistral default 502 |
| Network error | chatgpt-dot-bridge default; gemini fallback; codex-agents network failure; freepi upstream fetch throw; today any upstream/auth exception; colab fetch throw / tunnel exit; agy renewal-stalled (Google not reached); ai-sdk `httpConnectionFailed{httpStatusCode}` | 502 (chatgpt-dot-bridge, gemini `acp_error`, codex-agents "can't reach host", freepi `upstream_error`, today `upstream_error`); 503 + kept (agy renewal-stalled); 409 `runtime_gone` (colab); ai-sdk no HTTP | agy `X-Magpie-Sign-In: kept`; cloud-agents `X-Magpie-Sign-In: kept` | today's 502 loses vendor status including 401; agy renewal-stalled is treated as transient, not auth loss | codex-agents poll retries 408/5xx/network up to 3 failures, stream reconnects up to 4 times; agy retryable; colab `forgetEndpoint` lets next request re-ensure the runtime; ai-sdk `httpConnectionFailed` typed but not acted on |
| Client abort | `init.signal` / stream `cancel()` / socket close | gemini 499 `request_aborted`; mistral 499; codexdots 499 `bridge_499`; doubao rethrows `AbortError`/`TimeoutError`; ai-sdk no HTTP | — | gemini `noRetry:true`; codexdots `bridge_499`; mistral 499 or SSE error | see §9 for child kill and finalization |

## 5. Special headers and the `signIn:"expired"` convention

| Header / convention | Used by | Exact values / mechanics | Source |
|---|---|---|---|
| `X-Magpie-Sign-In: expired` | gemini-acp-auth, agy-cli-auth, mistral-vibe-auth, cloud-agents | Sent on 401 auth loss (gemini `auth_expired`, mistral ACP -32000, agy auth-required, codex-cloud logged-out); tells Magpie to mark the account as signed out | gemini-acp-auth.md:35, agy-cli-auth.md:25, mistral-vibe-auth.md:25, cloud-agents.md:25 |
| `X-Magpie-Sign-In: kept` | agy-cli-auth, cloud-agents, codexdots | agy: 503 renewal-stalled (Google not reached) so a transient error never expires a healthy account; cloud-agents: every success and non-expired error; codexdots: hardcoded on every response (also on 401, so 401 never marks the account) | agy-cli-auth.md:25,33, cloud-agents.md:25, codexdots.md:16,28 |
| `X-Magpie-Sign-In` absent | chatgpt-dot-bridge, freepi, colab | chatgpt-dot-bridge states "No `X-Magpie-Sign-In` response header is used"; freepi/colab never set it | chatgpt-dot-bridge.md:33, npm-bridges.md:35, colab-auth.md:25 |
| `X-Magpie-No-Retry: true` | gemini-acp-auth | On 400 invalid-request and `tool_history_incomplete`; deliberately omitted on `model_unavailable` (400) so another account can fail over | gemini-acp-auth.md:35,37 |
| `x-should-retry: false` | agy-cli-auth, mistral-vibe-auth | agy `jsonError` adds it only on no-retry 400s; mistral adds it whenever `noRetry` is set; agy also emits `NO_RETRY_HEADERS` when `noRetry` in `jsonResponseFromStream` | agy-cli-auth.md:25, mistral-vibe-auth.md:25 |
| `Retry-After` / `retry-after` | chatgpt-dot-bridge, gemini-acp-auth, mistral-vibe-auth, agy-cli-auth, cloud-agents | chatgpt-dot-bridge 429 `rate_limit_exceeded` carries Retry-After; gemini parses `retry-after: N` or `resets after/in` compound d/h/m/s into `Retry-After`; mistral `-31001 usage_limit` emits seconds until `data.resetAt`; agy emits from `resets_in_seconds`; cloud-agents emits when present and only retries 429 when parseable | chatgpt-dot-bridge.md:32, gemini-acp-auth.md:35, mistral-vibe-auth.md:25, agy-cli-auth.md:25, cloud-agents.md:25 |
| `signIn:"expired"` thrown error | chatgpt-dot-bridge, doubao-work-auth, agy-cli-auth, cloud-agents | An error property (`err.signIn = "expired"`) that mappers rethrow untouched so Magpie marks the account: doubao `failed(e)` rethrows any `e.signIn`; cloud-agents `normalizeError` maps `signIn:"expired"` → 401; agy returns `signIn:"expired"` alongside 401; chatgpt-dot-bridge ASB 401 sets it and `provider.models` rethrows it. `gemini-acp-auth`'s `provider.models` throws a plain `Error` for a missing profile, not `signIn:"expired"`, so expiry is signalled mainly in loader/request paths. codexdots throws raw 401s without it; colab and freepi never throw it. | doubao-work-auth.md:25, cloud-agents.md:25, agy-cli-auth.md:25, chatgpt-dot-bridge.md:32-33, gemini-acp-auth.md:35, codexdots.md:16, colab-auth.md:25, npm-bridges.md:35 |
| `auth.usage` sign-in values | chatgpt-dot-bridge, doubao, today, mistral, colab | chatgpt-dot-bridge returns `signIn:"renewed"` on success, `"kept"` on soft error, or `err.signIn`; doubao usage errors return `signIn:"kept"`; today 401 → `"expired"`, other errors → `"kept"`; mistral usage 401 → `signIn:"expired"`; colab always returns `"kept"` | chatgpt-dot-bridge.md:33, doubao-work-auth.md:13, npm-bridges.md:19,36, mistral-vibe-auth.md:13,25, colab-auth.md:25 |

## 6. Codex-specific error taxonomy

There is no report named `codex-acp` in the source set; the Codex taxonomy below comes from `ai-sdk-provider-codex-cli.md` (Codex app-server), `codexdots.md` (Codex app-server JSONL) and `cloud-agents.md` (`codex cloud` text output).

### 6.1 Codex app-server (`ai-sdk-provider-codex-cli.md:14,29`)

- `CodexErrorInfo` enum is validated/typed as `rateLimitExceeded`, `usageLimitExceeded`, `serverOverloaded`, `unauthorized`, `cyberPolicy`, `httpConnectionFailed{httpStatusCode}`, … but **only `contextWindowExceeded` and `usageLimitExceeded` are acted on**.
- Turn-status mapping: `completed`/`interrupted` → `stop`; `failed` + `contextWindowExceeded`/`usageLimitExceeded` → `length`; other `failed` → `finishReason {unified:"error", raw: error.message}`.
- `error` notification with `willRetry:true` is ignored; `willRetry:false` rejects the turn into a stream error.
- JSON-RPC error → `JsonRpcRequestError` "JSON-RPC error <code>: <message>"; per-request timeout → "Request timed out for method '<m>'"; init failures special-case "unknown subcommand" (min-version message) and ENOENT (binary missing), else "Failed to initialize codex app-server" + stderr tail; below `minCodexVersion` (default `0.156.0`) → error; crash → "Request N failed after app-server crash"; stale thread → "Thread '<id>' not found after server restart…"; `close()` → "Client closed while request N was in flight".
- Auth: `createAuthenticationError` → `LoadAPIKeyError` only for spawn errors matching `/login|auth|unauthorized|not\s+logged/i`; exported `isAuthenticationError` accepts `LoadAPIKeyError` or `APICallError` with `data.code` 401/unauthorized/auth; `isRetryable` defaults false and is never set true. `account/chatgptAuthTokens/refresh` defaults to JSON-RPC error `-32603` "Auth token refresh not supported by this client".
- `model/list` throws `UnsupportedFeatureError` on `capabilities.modelList === false` or JSON-RPC `-32601`.

### 6.2 Codex app-server JSONL (`codexdots.md:28`)

- JSON-RPC errors truncated to 512 chars; non-completed turn → `turn.error?.message || 'Turn '+status`; spawn/stdin/close → `'Codex exited (code)'`; malformed stdout line fails the turn; unexpected turn id → error; server-initiated requests answered `{error:{code:-32601,message:'Interactive requests are unsupported'}}`.
- 502 "Codex upstream or protocol failure" unless the error carries a status; 4 MiB output cap → 502; 10-minute timer → 504; worker cap 4 → 429 "All four workers are busy"; error code form `bridge_<status>`.

### 6.3 `codex cloud` text CLI (`cloud-agents.md:25`)

- logged-out wording → 401 expired; missing CLI/ENOENT → 401 kept with install instruction; no-cloud-environment or anchored stale-environment refusal → 400 kept; rate-limit wording/429 → 429 kept; other nonzero → 502 kept carrying CLI output; unparseable task → 502; failed/expired task → 502 kept; diff timeout returns running; "no diff available" → empty diff.
- Status parsing is heuristic (`stateOf` regexes). The README calls it constructed-only/unverified, while source comments and tests claim specific live captures — treat the exact strings as unverified.

### 6.4 Other bridge classifiers for comparison

- gemini-acp-auth `classifyAcpError` (gemini-acp-auth.md:35): 401 `auth_expired` on not logged/signed in, authentication required, unauthorized, invalid_grant, expired token, please sign in; 403 `permission_error` on disabled/ineligible/forbidden/region; 429 `rate_limit_error` on quota/rate limit/RESOURCE_EXHAUSTED/monthly allowance; 503 `overloaded_error` on overloaded/503/529/capacity; 400 `invalid_request_error` (`noRetry:true`) on invalid argument/bad request/prompt too long/context exceeded/model not on plan; fallback 502 `acp_error`.
- mistral-vibe-auth `acpFailure` (mistral-vibe-auth.md:25): `-32000` → 401; `-31001` (`data.reason==="usage_limit"`) → 429 + retry-after + noRetry; other `-31001` → 429; `-31004` → 400 "prompt is too long: …" + noRetry; `-31002/-31003/-31005/-31007/-31008/-32602` → 400 + noRetry; default/non-AcpError → 502.
- agy-cli-auth `classifyAgyFailure` / `#statusError` (agy-cli-auth.md:25): 401 expired no-retry; 503 kept retryable on renewal-stalled; 403 no-retry; 429 no-retry low credits vs retryable quota; 503 retryable busy/no-capacity; 400 `content_filter`; `#statusError` maps 401/403/404/413/429/503/529; log watcher turns silent CLI retries into early errors.

## 7. finish_reason, reasoning channel and usage mappings

| Plugin | finish_reason / stop_reason | Reasoning / thinking channel | Usage mapping |
|---|---|---|---|
| chatgpt-dot-bridge | Responses `response.completed`/`response.failed`; Chat `chat.completion.chunk` + `[DONE]`; Anthropic `message_stop` | Responses `reasoning_summary_text.delta`; per-effort `variants`; `reasoning_summary` option | `magpie.usage(PROVIDER_ID,{model,inputTokens,cachedInputTokens,outputTokens})` on completion (chatgpt-dot-bridge.md:10) |
| gemini-acp-auth | `stop_reason`: `tool_use` when pending calls, else `end_turn`/`max_tokens` | `thinking_delta` + synthetic `signature_delta` (`oc_...`); effort variants | ACP `result.usage`: `inputTokens`/`outputTokens`/`cachedReadTokens`/`cachedWriteTokens` → `input_tokens`/`output_tokens`/`cache_read_input_tokens`/`cache_creation_input_tokens`; `message_start` uses input-token estimate, output 0 (gemini-acp-auth.md:10) |
| doubao-work-auth | `tool_calls` → `finish_reason:"tool_calls"`, else `"stop"` | `reasoning_content` deltas from thinking block_type 10040; request reads `reasoning_effort` or `reasoning.effort`; variants 低/中/高/极高/最高 → low/medium/high/xhigh/max | prompt tokens from `context_window_usage` sum (system_prompt+messages+skills+tools) or `ceil(prompt.length/3)`; completion estimated `ceil((text+reasoning).length/3)`; usage-only chunk (doubao-work-auth.md:10,16) |
| codexdots | Responses `response.completed` or `response.failed` | reasoning/command/tool items dropped | always `null` (codexdots.md:10,22) |
| ai-sdk-provider-codex-cli | exec `mapCodexCliFinishReason` (`undefined → stop`); app-server `completed`/`interrupted` → `stop`, failed + contextWindow/usageLimit → `length`, other failed → `error` | stream parts `reasoning-start/delta/end`; notifications `reasoningTextDelta`, `reasoningSummaryTextDelta`, `item/reasoning/textDelta`, `item/reasoning/summaryTextDelta` | normalized `inputTokens{total,noCache,cacheRead,cacheWrite}`, `outputTokens{total,text,reasoning}`, `raw`; app-server sums increments from `thread/tokenUsage/updated`; exec `turn.completed`: input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, cache_write_input_tokens (ai-sdk-provider-codex-cli.md:14) |
| agy-cli-auth | `message_delta` `stop_reason` then `message_stop` | thinking blocks with `signature_delta` prefix `agyb1.`; `message_start` usage zeros | `promptUsage`/`translateUsage` (uncached input, cache read/write, output, thinking details) + fallback estimation (agy-cli-auth.md:10) |
| cloud-agents | final `delta:{}` + `finish_reason:"stop"` | progress/heartbeat as `reasoning_content` deltas; models declare `reasoning:false` | estimated chars/4 (cloud-agents.md:10) |
| mistral-vibe-auth | `stop_reason`: `end_turn`, `max_tokens`, `refusal`, or `tool_use` when yielding tool calls | `thinking_delta` only when request had thinking enabled/adaptive; thinking levels → variants (`off`→`none`); ACP `agent_thought_chunk` | `input_tokens = input − cachedRead − cachedWrite`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens` from ACP `usage_update._meta` (`promptTokens`/`completionTokens`/`cachedTokens`) and `session/prompt` result (mistral-vibe-auth.md:10) |
| today | `finish_reason:"stop"` | none described | zero usage (npm-bridges.md:14) |
| freepi / colab | passthrough | freepi passes upstream `reasoning_content`; colab passthrough | freepi passes upstream usage; colab passthrough (npm-bridges.md:13, colab-auth.md:10) |

## 8. Keepalive mechanics

| Plugin | Mechanism | Interval / payload | Source |
|---|---|---|---|
| chatgpt-dot-bridge | SSE comment | `: keepalive\n\n` every 5 s; cleared on cancel | chatgpt-dot-bridge.md:10,28 |
| agy-cli-auth | SSE event | `ping` every `PING_INTERVAL_MS` = 15 s | agy-cli-auth.md:10 |
| mistral-vibe-auth | SSE event | `ping` every 10 s; `message_start` delayed up to 20 s `startMs` | mistral-vibe-auth.md:10,21 |
| cloud-agents | Data chunk (not a comment) | Heartbeat every 25 s emits progress as `reasoning_content` deltas | cloud-agents.md:22 |
| gemini-acp-auth, doubao-work-auth, codexdots, npm-bridges, colab-auth | none described | — | — |

## 9. Cancellation / abort

| Plugin | Client sees | Child / process handling | Response finalization |
|---|---|---|---|
| chatgpt-dot-bridge | Stream ends; no HTTP-level status change described | `init.signal` linked to internal `AbortController`; aborts upstream Attach; best-effort `InterruptTurn`; gateway aborts on response socket close before end | Clears 5 s keepalive and calls `streamGen.return()` (chatgpt-dot-bridge.md:28) |
| gemini-acp-auth | 499 `request_aborted` (`noRetry:true`), or SSE `end_turn` if settled | `cancelTurn`: sets `historyInvalid`, clears `expectedMessages`, rejects pending MCP calls, sends `session/cancel` (5 s timeout), races prompt+cancel against 1.5 s deadline; if unsettled, stops session (`skipDelete`) and calls `onCancelled`; startup abort kills proc | Otherwise finishes SSE with `end_turn` (gemini-acp-auth.md:30,35) |
| mistral-vibe-auth | 499 or SSE `error` | `Turn.cancel` sends `session/cancel` notify; shared mode also kills the session; not triggered after a response that ended with tool calls; a client continuing without tool results cancels the waiting turn | SSE error / 499 (mistral-vibe-auth.md:21,25) |
| doubao-work-auth | `AbortError`/`TimeoutError` rethrown; stream stops | `ReadableStream.cancel()` aborts the ask via `AbortSignal.any([signal, abort.signal])`; npm 0.1.13 only stops reading — Doubao keeps running the cloud task; repo main 0.1.35 adds pressing the task stop button | Stream closes after abort (doubao-work-auth.md:22,25) |
| codexdots | 499 `bridge_499` | `ReadableStream.cancel()` aborts; pending RPC promises fail; cleanup in `runTurn` finally: remove listener, `lines.close()`, `stdin.destroy()`, kill group — win32 `child.kill()`, else `process.kill(-pid,'SIGKILL')` with detached spawn (ESRCH ignored). Windows kills only direct child, not grandchildren | Response terminated; 499 status path (codexdots.md:25,28) |
| ai-sdk-provider-codex-cli | exec: close handler reports `Codex CLI exited with code <code>` (code may be null), not AbortError; app-server: error stream with abort reason | exec: abort listener kills SIGTERM; `stream.cancel()` is a no-op. app-server: `turn/interrupt`, waits up to 5 s (`INTERRUPT_COMPLETION_TIMEOUT_MS`) for `turn/completed`, then errors; `stream.cancel()` interrupts then finishes silently | Per mode above (ai-sdk-provider-codex-cli.md:26) |
| agy-cli-auth | SSE error or aborted turn | `cancelTurn` refuses if pending MCP or dead; marks `cancelRequested`; records partial assistant content in expected history; sends `session/cancel`; after `CANCEL_SETTLE_MS` = 15 s drops from pool and stops; stop = `taskkill /T /F /PID` on Windows or SIGTERM 3 s then SIGKILL 1 s | Partial content retained so retry does not look like history mismatch (agy-cli-auth.md:22) |
| cloud-agents | Stream ends; late errors in `data: {"error":…}` | Last-subscriber cancellation aborts shared controller and calls `driver.cancel` with 5 s fire-and-forget timeout; codex-cloud calls `child.kill()` only (no tree kill, no cloud cancel) | In-stream error after 200 (cloud-agents.md:22,25) |
| npm-bridges | freepi: upstream fetch aborted on `res.on("close")`; today: no abort on client close | freepi only | — (npm-bridges.md:32) |
| colab-auth | Request not cancelled mid-CLI | `init.signal` passed through, but `colab exec`/`new`/`stop` are not aborted on client cancel; login callback aborts gcloud on signal | — (colab-auth.md:22) |

## 10. Compact per-plugin status-mapping table

| Plugin | Wire | 400 | 401 | 403 | 404 | 409 | 429 | 499 | 500 | 502 | 503 | 504 | Sign-in signal |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| chatgpt-dot-bridge | Responses / Chat / Messages | `invalid_request_error` | `authentication_error` | `permission_denied` | `/responses/compact` `unsupported_endpoint` | — | `rate_limit_exceeded` + Retry-After | — | — | default | `server_overloaded` | — | `signIn:"expired"`; no header |
| gemini-acp-auth | Anthropic | `invalid_request_error` + No-Retry | `auth_expired` + expired | `permission_error` | — | `tool_result_mismatch` | `rate_limit_error` + Retry-After | `request_aborted` | `mcp_not_enabled` | `acp_error` | `overloaded_error`, `busy`, `session_closed`, `startup_cancelled`, `cli_not_found` | — | `X-Magpie-Sign-In: expired` |
| doubao-work-auth | Chat | `invalid_request_error` | `signIn:"expired"` | `doubao_upgrade` | `model_not_found`, `not_found` | — | — | — | — | `doubao_failed` | `app_*` (`app_missing`, `app_busy`, `app_start_timeout`, `app_closed`) | `doubao_timeout` | `signIn:"expired"` rethrown |
| codexdots | Responses | `bridge_400` | `bridge_401` thrown | — | `bridge_404` | — | `bridge_429` workers busy | `bridge_499` | — | `bridge_502` | — | `bridge_504` | `X-Magpie-Sign-In: kept` always |
| agy-cli-auth | Anthropic | `invalid_request_error` | expired + no-retry | `permission_error` no-retry | — | — | quota retryable / low-credit no-retry | — | — | `api_error` | busy/no-capacity; renewal-stalled kept | — | `expired` / `kept` header |
| mistral-vibe-auth | Anthropic | `invalid_request_error` + `x-should-retry:false` | expired + noRetry | — | — | — | `retry-after` | 499 | — | 502 | spawn/old/install 503 | — | `X-Magpie-Sign-In: expired` |
| cloud-agents | Chat | 400 kept (refusal) | 401 expired / 401 kept (missing CLI) | 403 kept | 404 follow-up → new session | — | 429 kept | — | — | 502 kept | — | 504 `maxRunMinutes` | `kept` / `expired` header |
| colab-auth | Chat passthrough | `unsupported_platform` | — | `not_loopback` | — | `runtime_gone` | — | — | `cli`, `cli_missing`, `runtime_gone` | — | `engine_missing`, `gpu_quota`, default 503 | — | never; usage always `kept` |
| freepi | Chat passthrough | rewritten 403 / invalid JSON | bridge key | Host/Origin | route | 413 >64 MB | upstream passthrough | — | internal | `upstream_error` | `not_logged_in` | — | none |
| today | Chat + Anthropic | `messages is empty` | — | — | route | — | — | — | — | `upstream_error` | `/health` 503 | — | usage `expired`/`kept` |

## 11. Uncertainties and version-specific notes

- No `codex-acp` report exists in the source set; Codex error taxonomy is reconstructed from `ai-sdk-provider-codex-cli.md` (2.4.0), `codexdots.md` (0.1.0, GitHub-only) and `cloud-agents.md` (0.2.0).
- `cloud-agents` `codex-cloud` status parsing is explicitly heuristic: README calls it constructed-only/unverified while source comments claim live captures (cloud-agents.md:25).
- `ai-sdk-provider-codex-cli` types the full `CodexErrorInfo` enum but only acts on `contextWindowExceeded` and `usageLimitExceeded`; `isRetryable` is always false and there is no HTTP layer (ai-sdk-provider-codex-cli.md:29).
- Source provenance differs: gemini-acp-auth, agy-cli-auth, mistral-vibe-auth and colab-auth were inspected from GitHub tarballs because npm returned 404; doubao-work-auth's npm tarball is 0.1.13 while GitHub main is 0.1.35 (task stop on abort, `replay.json`, `checkin`, `doubao_quota` are repo-main only); codexdots is GitHub-only (codexdots.md:1, doubao-work-auth.md:1,25, gemini-acp-auth.md:1, agy-cli-auth.md:1, mistral-vibe-auth.md:1, colab-auth.md:1).
- Version coupling: ai-sdk-provider-codex-cli exec uses `--experimental-json` and app-server checks `minCodexVersion` 0.156.0; codexdots requires Node ≥22.13 (`node:sqlite`) with unverified Bun compatibility; today's bridge reports VERSION 0.3.1 against package 0.3.2, breaking its health version check (ai-sdk-provider-codex-cli.md:40, codexdots.md:31,44, npm-bridges.md:39).
- Reports note Magpie-contract items not covered by the saved plugin-structure snapshot: `auth.import`, `auth.cli`, `auth.rotating`, `magpie.usage()`, `x-magpie-session`/`x-magpie-subagent`/`x-magpie-effort`; verify against the installed Magpie version (chatgpt-dot-bridge.md:54, mistral-vibe-auth.md:13,36).
