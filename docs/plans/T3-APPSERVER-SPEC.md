# T3 Build Spec — persistent `codex app-server` JSON-RPC transport for plugin/codex-xingchi

> Historical build spec (2026-12-26, pre-rewrite). Paths below (`plugin/codex-xingchi/`,
> `docs/evidence/`, …) refer to the original research workspace layout; in this repository the
> plugin is at the root and evidence is under `docs/evidence/`. The shipped code wins where it
> differs.

Architect output, 2026-12-26. Executor: follow this blind; every open question is decided.
Repo root: `D:/rea-work/tmp/codex-cli-inspect`. Plugin: `plugin/codex-xingchi/`.
Tests: **always** `node --test test/plugin.test.mjs test/t3.test.mjs` from the plugin dir — never
bare `node --test` / `node --test test/`: the checked-in `test/.e2e-home/` fixture tree (a full
CODEX_HOME with thousands of files) makes Node's directory scanner hang (measured on this host
2026-12-26). Also change package.json `"test": "node --test"` to the explicit two-file form (§14). Node >=22 (host runs v24.22.1), plugin host is Bun,
NO external deps, local tests only, network only to 127.0.0.1, keys never in argv/logs,
write only under the repo root. English.

## 0. Measured ground truth (DO NOT RE-LITIGATE)

Source facts (already proven):
- `docs/evidence/fact-appserver-dyntools.json` + `spike/appserver-dyntool2.mjs` (re-ran today,
  passes on both gpt-5.5 and gpt-6-sol): `initialize` MUST carry `params.capabilities.experimentalApi=true`;
  `thread/start` accepts `dynamicTools:[{type:"function",name,description,inputSchema}]`;
  dispatch arrives as server request `item/tool/call` params
  `{arguments,callId,threadId,turnId,tool,namespace,supportedResultFormat:"structuredContent"}`;
  client answers `{success:true,contentItems:[{type:"inputText",text}]}` and the model continues.
- MCP-over-loopback is a DEAD END — never build it. `thread/start tools[]` (old key) silently dropped.
- Mock-relay SSE: every `data:` payload MUST include its own `"type"` field; `response.completed`
  usage REQUIRES `total_tokens` (else app-server drops items — see `spike/mock-relay.mjs` shape).
- `turn/start` response carries `{turn:{id}}` synchronously; notifications carry `threadId`+`turnId`.

New probes this architect session (`scratch/probe-t3-arch.mjs` → `scratch/probe-t3-arch.out`,
real codex `node_modules/.bin/codex.cmd` 0.180.0, `app-server --stdio`, 127.0.0.1 mock relay):
- P-A: CODEX_HOME with **no `auth.json`** — initialize/thread/start/turn/start all OK. The persistent
  as-home needs only `config.toml` (+ dirs codex creates itself).
- P-B: `thread/start` with `config:{model_context_window:1050000}` alongside `dynamicTools` is
  accepted (no -32602); relay request 1 `tools[]` contained `get_weather` (8 entries).
- P-C: an `item/tool/call` **parked 15 s** then answered → model continued, `TOOLRESULT<…>` deltas
  arrived, `item/completed` showed item types `userMessage`, `dynamicToolCall`, `agentMessage`
  (`agentMessage` carries whole `item.text`). `thread/tokenUsage/updated` fires after each model call
  with `tokenUsage.last` = that call, `tokenUsage.total` = thread cumulative.
- P-D: relay 401 → notification `error` `{error:{message:"unexpected status 401 …",
  codexErrorInfo:{httpConnectionFailed:{httpStatusCode:401}},additionalDetails,misalignment},
  willRetry:false,threadId,turnId}` then `turn/completed{turn:{status:"failed",error}}`.
  **Process stays alive** (`processAlive:true`).
- P-E: next thread+turn after the failed one completes normally — failed turns do not poison the process.
- P-F: `thread/delete` on an `ephemeral:true` thread FAILS with `-32600 "thread is not persisted
  and cannot be deleted"`. ⇒ **Never call `thread/delete` for ephemeral threads.** Codex GCs them.
- P-G: `codex app-server --help` (docs/evidence/codex-app-server-help.txt): `--stdio` is valid
  ("equivalent to `--listen stdio://`", and stdio is the default anyway). Use explicit `--stdio`.
- Schema names (spike/.appserver-schema): server-request methods =
  `item/tool/call`, `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
  `item/permissions/requestApproval`, `item/tool/requestUserInput`, `mcpServer/elicitation/request`,
  `account/chatgptAuthTokens/refresh`, `attestation/generate`, `applyPatchApproval`, `execCommandApproval`.
  Notifications we consume: `item/started`, `item/completed`, `item/agentMessage/delta`,
  `thread/tokenUsage/updated`, `turn/completed`, `error`. `ThreadStartParams` has no `tools`/
  `dynamicTools` in the exported schema but accepts `dynamicTools` at runtime (fact file); it does
  have `modelProvider`, `config` (additionalProperties), `ephemeral`, `cwd`, `approvalPolicy`, `sandbox`,
  `serviceTier`. `TurnStartParams` required = `{input,threadId}`; optional `effort` (any non-empty
  string), `serviceTier`; `UserInput` variants include `{type:"text",text}` and
  `{type:"localImage",path,detail?}`. `RequestId` = string|int. Only legal client notification:
  `initialized`. `InitializeCapabilities.optOutNotificationMethods` = exact method names to suppress.

## 1. Scope

Add T3: one long-lived `codex app-server --stdio` per account, delivering
(a) relay-side tool calls via `dynamicTools` + `item/tool/call` + cross-HTTP-request continuation,
(b) live token deltas (`item/agentMessage/delta` → Chat SSE),
(c) images via `turn/start` input `{type:"localImage",path}` (same `materializeImages` files as T2).
T2 (`lib/runner.mjs` exec path) stays the default for tool-less requests; `t3=true` opt-in flips routing.
No changes to `classifyFailure` semantics, `buildPrompt`, `execArgs`, or T2 event handling.

Non-goals: thread reuse across requests (`cacheKeyThreads`), Responses-wire endpoints, MCP, mcpbridge,
remote image fetching, prompt_cache_key stickiness.

## 2. File layout (create/modify)

CREATE `plugin/codex-xingchi/lib/appserver.mjs` — RPC framing + process pool + turn driver (no HTTP/SSE).
CREATE `plugin/codex-xingchi/test/fake-app-server.mjs` + `test/fake-app-server.cmd` — JSONL-RPC fixture.
CREATE `plugin/codex-xingchi/test/t3.test.mjs` — T3 unit tests (separate file; run explicitly by
name alongside plugin.test.mjs — see the discovery note at the top of this spec).
CREATE `plugin/codex-xingchi/test/e2e-tools.mjs` — real app-server e2e (mirror of spike driver).
MODIFY `plugin/codex-xingchi/index.mjs` — routing, T3 response synthesis, continuation attach, options.
MODIFY `plugin/codex-xingchi/package.json` — manifest options + summary text.
MODIFY `plugin/codex-xingchi/README.md` — T3 section, options table, limitations, test counts.
MODIFY (only if flake fix needed, see §12) `plugin/codex-xingchi/test/plugin.test.mjs` — two gateMs waits.
DECISION: no `lib/t3turn.mjs` — the Turn driver is cohesive with the pool/RPC framing (both need the
proc handle, pending map, and notification router); splitting it adds a cross-module handshake for
zero testability gain. `index.mjs` owns response synthesis (SSE/JSON frames), not `appserver.mjs`.

## 3. `lib/appserver.mjs` — exported API (exact)

Plain functions + Maps (repo style; no new class hierarchy needed, closures fine). All exports from
this file are internal-module exports (the shape gate only constrains `index.mjs`).

```js
// ---- constants
export const T3_MIN = [0, 180, 0]                 // measured floor; P-G, task ground truth
export const LEG_SETTLE_MS = 250                  // leg-boundary debounce after parking (see §6)
export const OPT_OUT_NOTIFICATIONS = [            // v1/InitializeParams InitializeCapabilities
  "thread/started","thread/status/changed","thread/readState/changed","thread/archived",
  "thread/unarchived","thread/closed","thread/reverted","thread/name/updated","thread/section/changed",
  "thread/attachment/updated","thread/goal/updated","thread/goal/cleared","thread/queue/changed",
  "thread/project/updated","thread/prediction/updated","turn/started","turn/diff/updated","turn/plan/updated",
  "hook/started","hook/completed","process/outputDelta","command/exec/outputDelta",
  "thread/sample/textDelta","item/plan/delta","item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta","item/reasoning/summaryPartAdded",
  "account/updated","account/rateLimits/updated","account/login/completed",
]
// ---- helpers (pure, unit-testable)
export function semverAtLeast(version /* "0.180.0" */, min /* [0,180,0] */) // tuple compare; unparseable => false
export function snakeUsage(last)   // ThreadTokenUsage.last camelCase -> {input_tokens, cached_input_tokens,
                                   //   cache_write_input_tokens, output_tokens, reasoning_output_tokens}
                                   // missing fields => 0; null/undefined => null. (index.mjs mapUsage then does
                                   //   the p+o / reasoning semantics — do NOT add reasoning_output to output.)
export function httpStatusOfError(errObj) // errObj = TurnError {message, codexErrorInfo,...}; walks the four
                                   // object variants {httpConnectionFailed,responseStreamConnectionFailed,
                                   // responseStreamDisconnected,responseTooManyFailedAttempts} + pure enum
                                   // variants -> {status, signIn} | null. Table:
                                   //  httpStatusCode 401->401/expired, 402->402/kept, 403->403/kept,
                                   //  404->404/kept, 429->429/kept, any other int->that int/kept.
                                   //  pure enums: unauthorized->401/expired; badRequest->400/kept;
                                   //  modelNotFound->404/kept; usageLimitExceeded|rateLimitExceeded->429/kept;
                                   //  contextWindowExceeded->400/kept; serverOverloaded->503/kept; internalServerError->500/kept;
                                   //  tooManyDenials->403/kept. Unknown => null (fall through to text classify).
export function normalizeTools(tools) // Chat body.tools -> [{name,description,inputSchema}]
  // name = t.function?.name ?? t.name; description = t.function?.description ?? t.description ?? "";
  // inputSchema = t.function?.parameters ?? t.parameters ?? {type:"object",properties:{}};
  // skip rows without a string name. Also return `dropped` count.

// ---- pool + transport
export function createBridge(deps)
// deps = {
//   baseDir,                       // plugin data dir (index.mjs:276-280 value)
//   writeHome: (home, cfg) => void,// writes config.toml (§5) from cfg {relay, ua}; idempotent
//   envFor: (home, cfg) => object, // index.mjs childEnv(...) — cfg carries the acct key (§4)
//   binary: () => {binary, version},// index.mjs binary() result (already version-probed)
//   timeoutMs, contTtlMs, processIdleMs, // numbers (contTtlMs = contTtlSeconds*1000)
//   log: (msg) => void,            // console.error ONLY (host maps plugin stdout to `plugin:` log lines;
//                                   // RPC owns our stdout — NEVER console.log in this module)
// }
// returns bridge = {
//   versionOk,                     // boolean, computed once at construction from deps.binary()
//   isUnviable(acct) => boolean,   // sticky per binary-path+acct; see §9
//   markUnviable(acct, why),
//   acquire(acct, cfg) => Promise<Proc>,  // cfg = {relay, ua, key, contextWindow?} — spawn/reuse per §4;
//                                         // cfgHash derived internally from binary+version+relay+ua (NEVER key)
//   beginTurn(acct, spec) => Promise<Turn>,   // spec below; throws T3Error{phase, message, raw}
//   findPending(tcId) => Turn|null,           // continuation registry lookup (global tcId space)
//   resolvePending(tcId, text) => boolean,    // answers the parked item/tool/call
//   parkedCount() => number, activeTurns() => number,   // stats for tests
//   killAll() => void,             // best-effort kill of pooled procs (process.exit reaper covers crash)
// }
// spec = {
//   cfg,                           // same cfg passed to acquire
//   model, effort, serviceTier,    // strings|null (effort: ultra->max remap happens HERE, same as runner.mjs:27)
//   promptText,                    // flattened prompt (index.mjs buildPrompt output, already length-capped)
//   imageFiles,                    // absolute paths from materializeImages (may be [])
//   dynamicTools,                  // normalizeTools output
//   contextWindow,                 // number|null -> thread/start config.model_context_window (P-B)
//   cwd,                           // turn workDir (absolute; created by index.mjs)
//   workDir                        // same; Turn owns its removal at terminal (§4)
// }
```

`Turn` (resolve of `beginTurn`):

```js
Turn = {
  acct, threadId, turnId, proc,
  cid,                              // "chatcmpl-..." minted by beginTurn; REUSED for continuation responses
  state: "open"|"parked"|"terminal",// "parked" = >=1 live PendingCall; still open
  onEvent(cb),                      // cb(ev); see event table; returns unsubscribe fn
  attachSink(sink),                 // sink = {frame(obj), close()}; drains buffered events, re-emits parked (§6)
  detachSink(),
  parkedSnapshot() => [{tcId, name, argumentsJson}],   // current live parked set (for re-emit)
  answerPending(tcId, text) => boolean,                 // delegate to bridge.resolvePending
  expireAllPending(reason) => void,                     // TTL of the whole leg; §6
  interrupt(reason) => void,        // turn/interrupt + terminal(kind "interrupted"), 5 s grace
  outcome: Promise<TurnOutcome>,    // settles exactly once
  workDir,                          // removed on terminal settle
}
TurnOutcome = {
  kind: "completed"|"failed"|"interrupted"|"expired"|"crashed"|"timeout",
  text: string|null,                // full answer text accumulated across legs (agentMessage items joined "\n")
  usage: <snake> | null,            // LAST thread/tokenUsage/updated .last seen (per-leg semantics, §8)
  error: TurnError|null,            // raw {message, codexErrorInfo,...} when kind==="failed"
  items: [{type, id}],              // item/completed type log (diagnostics/tests)
}
```

`onEvent` vocabulary (the ONLY channel bridge→index; sink receives the same via attachSink):

| ev | meaning |
|---|---|
| `{t:"delta", itemId, text}` | live token delta (`item/agentMessage/delta` P-C keys: delta,itemId,threadId,turnId) |
| `{t:"parked", snapshot:[{tcId,name,argumentsJson}]}` | leg-ready signal: >=1 calls parked AND LEG_SETTLE_MS of turn silence elapsed since last delta/park. Snapshot = ALL currently parked calls. |
| `{t:"errorNotif", willRetry, error:TurnError}` | `error` notification (terminal only when willRetry===false) |
| `{t:"itemCompleted", item}` | informational; index uses `item.type==="agentMessage"` with no prior deltas as a content/gate trigger |
| `{t:"terminal", outcome}` | turn done (also delivered by resolving `Turn.outcome`) |

## 4. Process pool, RPC framing, turn driver (inside appserver.mjs)

PROC KEYING. `pool: Map<acct, Proc>`; acct = sha256(relayKey) slice16 — same fingerprint as
index.mjs:349 (activeByAccount). `Proc = { child, rpcSerial, pending:Map<string,resolve>,
threads:Map<threadId,Turn>, cfgHash, lastActivity, idleTimer:null|Timeout, crashTimes:[], stderrTail:"",
foreign:0, dead:boolean }`. `cfgHash = sha256(binary|version|relay|ua|transport-affecting bits)`; key is NOT in
the hash (the key IS acct) but IS in cfg so envFor can bake it into the child env;
drift ⇒ drain: interrupt every
live Turn (kind "interrupted"), killTree(child) (runner.mjs:58-69), delete pool entry, respawn on next
acquire. Keys are NEVER in cfgHash (they define acct already) and NEVER logged.

SPAWN. `toSpawnInvocation(binary, ["app-server","--stdio"])` (runner.mjs:41-54 handles .cmd shims);
`spawn(cmd, argv, { cwd: asHome, env: deps.envFor(asHome, cfg), stdio:["pipe","pipe","pipe"],
detached:false, windowsHide:true, shell:false, ...(verbatim?{windowsVerbatimArguments:true}:{}) })`.
Register the child in runner.mjs's reaper: call the exported-adjacent pattern — the reaper set
(`liveChildren`, runner.mjs:73-92) is module-private; **export from runner.mjs** `export function trackChild(child)`
and `export { reapOnExit }` (add these two tiny exports; do not alter existing behavior) and use both.
`detached:false` intentionally (killTree+taskkill /T covers the cmd.exe tree; a detached long-lived
group leader complicates reapOnExit).

HANDSHAKE (once per Proc): send
`{jsonrpc:"2.0",id:1,method:"initialize",params:{clientInfo:{name:"magpie-codex-xingchi",version:"0.2.0"},
capabilities:{experimentalApi:true,optOutNotificationMethods:OPT_OUT_NOTIFICATIONS}}}` with a **10 s**
deadline; then write `{jsonrpc:"2.0",method:"initialized",params:{}}` notification. Any of: spawn ENOENT,
child exit before reply, reply `.error`, or deadline ⇒ throw T3Error{phase:"initialize"}; index marks
unviable per §9.

FRAMING. stdout JSONL with `carry` buffer exactly like `runTurn` (runner.mjs:123-141): parse per line,
tolerate non-JSON noise, cap: **stderr tail 8 KB**, stdout max bytes **32 MB** (killTree + mark dead,
"app-server output overflow"). RPC reply routing: `if (m.id !== undefined && (m.result !== undefined ||
m.error) && pending.has(String(m.id)))`. Requests: `request(method, params, timeoutMs)` assigns
`++rpcSerial`; thread/start & turn/start timeouts = 15 s (local stdio). Unknown *notifications* → ignore.
Unknown *server requests* (have `id` + `method` we don't handle) → answer
`{jsonrpc:"2.0",id,result:undefined,error:{code:-32601,message:"unsupported"}}`.

SERVER REQUESTS handled:
- `item/tool/call` → §6 park logic (NEVER time out the RPC itself before TTL — the held reply IS the
  continuation mechanism; P-C proves 15 s park OK, and TTL default 300 s bounds it).
- `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
  `item/permissions/requestApproval`, `applyPatchApproval`, `execCommandApproval` →
  `{decision:"deny"}` (approval_policy="never" + read-only makes these rare; answering keeps the turn alive).
- `item/tool/requestUserInput`, `mcpServer/elicitation/request`,
  `account/chatgptAuthTokens/refresh`, `attestation/generate` → -32601 error reply.

NOTIFICATION ROUTING. `switch m.method`: the six we consume (§3); route by `params.threadId` →
`proc.threads.get(threadId)`. Unknown threadId → count (`proc.foreign++`), ignore. `turn/completed` →
settle outcome (`turn.status`: completed→"completed", failed→"failed" w/ `turn.error`, interrupted→
"interrupted"). `thread/tokenUsage/updated` → `turn.usage = snakeUsage(params.tokenUsage?.last)`
(overwrite each update; LAST wins — P-C). `error` → forward as `errorNotif`; `willRetry===true` is
informational only (transient retry inside codex, mirror of index.mjs:249 TRANSIENT_ERROR).

THREAD SETUP (`beginTurn`), exact params (P-B shape proven):
1. `proc = await acquire(acct, cfg)`.
2. `thread/start`: `{ model, cwd: spec.cwd, ephemeral: true, approvalPolicy: "never",
   sandbox: "read-only", modelProvider: "xingchi", dynamicTools: spec.dynamicTools /* may be []*/,
   ...(spec.serviceTier ? {serviceTier} : {}),
   ...(Number.isFinite(spec.contextWindow) ? {config:{model_context_window: Math.round(spec.contextWindow)}} : {}) }`
   → `res.thread.id` (thread/start REQUIRES dynamicTools even for tool-less T3 — P-B included it;
   for tool-less turns send `dynamicTools: []`? NO — omit the field entirely when empty; schema-unknown
   key with empty array is fine but omitting is strictly closer to the working probe; either passes).
   Decision: include the key only when `dynamicTools.length > 0`.
3. `turn/start`: `{ threadId, input:[{type:"text",text:spec.promptText},
   ...spec.imageFiles.map(p=>({type:"localImage",path:p}))], ...(effort?{effort}:{}), ...(serviceTier?{serviceTier}:{}) }`
   → `res.turn.id` synchronously (task truth 6). Register Turn in proc.threads + start hard timer
   `deps.timeoutMs` → turn/interrupt + outcome {kind:"timeout"}.
4. thread/start or turn/start JSON-RPC error → throw T3Error{phase:"thread"|"turn", raw:error};
   index maps pre-200 (502 unless httpStatusOfError on `error.data` yields something; message text
   also runs through classifyFailure overlay §7).
- Idle eviction: `proc.lastActivity` refreshed on every beginTurn/RPC traffic; `idleTimer` (unref'd)
  every 30 s checks: `threads.size === 0 && Date.now()-lastActivity > deps.processIdleMs` →
  `threads.size===0` guard means parked continuations keep the proc warm; killTree + delete entry.
- Crash: child "exit"/"error" or stdout EOF → `proc.dead=true`, delete from pool FIRST, reject every
  `proc.pending` waiter, for each live Turn: answer outstanding parked calls with
  `{success:false,errorMessage:"app-server exited"}` (harmless no-op if stdin dead), settle outcome
  `{kind:"crashed", text, usage}` (keep partial text; index decides committed/in-band vs pre-200 502),
  rmSync workDirs (§5). Crash streak: 2 exits < 60 s for same acct → `markUnviable(acct,"crash-loop")`
  AND route to T2 (tools → 400 per §7). Lazy respawn on next request otherwise.

## 5. CODEX_HOME strategy (persistent per acct)

`asHome = <baseDir>/as-<acct>/` (baseDir at index.mjs:276-280). Written ONCE per Proc (create dirs +
`config.toml`) via new index.mjs function `writeAppServerHome(dir, { relay, ua, ttlLine? })` = copy of
`writeCodexHome` (index.mjs:140-147) with three deltas:
1. NO `model_context_window` line there — per-thread `config` supplies it (§4 step 2; the old per-run
   home baked model-specific values, index.mjs:365; one long-lived process can't).
2. Add `suppress_unstable_features_warning = true` (measured config in both spikes; avoids stderr churn).
3. Keep `model_provider = "xingchi"`, `approval_policy = "never"`, `sandbox_mode = "read-only"`,
   `shell_environment_policy.inherit = "none"`, and the `model_providers.xingchi = {…}` table
   (env_key `XINGCHI_RELAY_KEY`, UA + originator headers, `request_max_retries = 0`,
   `stream_max_retries = 0`, `stream_idle_timeout_ms = 300000`) exactly as index.mjs:142.
   (v0.5.3: `request_max_retries` lowered 1→0 — codex must not retry an upstream 5xx itself; the
   status goes straight back to Magpie/harness, which own retry.)
No `auth.json` needed (P-A). Reuse `childEnv` (index.mjs:174-190) for env — key only in env, never argv.
Turn workdir: `mkdtempSync(path.join(baseDir, "t-"))` per Magpie request (like index.mjs:367), images
materialized there, `rmSync(dir,{recursive:true,force:true})` in try/catch when the Turn settles
(crash path too). NEVER delete temp files on HTTP response end (long-lived process outlives the
response — the whole point of the parked turn). Sweeper (unref'd 60 s interval, module-level singleton
created with the bridge): prune `<baseDir>/t-*` dirs older than 24 h and `<baseDir>/as-*/sessions/**`
older than 24 h, all wrapped in try/catch (Windows file locks). `thread/delete` is NOT used (P-F).

## 6. Continuation registry + park/resolve/re-attach (THE core problem)

Structures (bridge-scoped, plugin-instance lifetime):

```js
pendingByToolCallId: Map<tcId, PendingCall>
// PendingCall = { turn, rpcId /* id of the item/tool/call server request */,
//                 threadId, turnId, name, argumentsJson, tcId,
//                 state: "parked"|"answered"|"expired", timer }
```

tcId mint: `"call_" + 20 random chars from base36 (crypto.randomValue)`; unique per call, never
derived from model-visible data. `callId` from the notification is the RELAY id (`call1` in P-C) —
we key by OUR minted tcId; the reply uses `rpcId` (JSON-RPC id) + the recorded notification.

PARK (`item/tool/call` arrival):
1. `state = "parked"`; `turn.state = "parked"`; mint tcId, `argumentsJson = JSON.stringify(p.arguments ?? {})`
   (DynamicToolCallParams.arguments is `true`-typed = any JSON per spike/.appserver-schema/
   DynamicToolCallParams.json); register PendingCall (settled-once wrapper —
   pattern of `settleGate`, index.mjs:392-397).
2. Arm `turn.legTimer = setTimeout(LEG_SETTLE_MS)`; any new delta or new park **re-arms** it; when
   it fires (no more content this leg), emit `{t:"parked", snapshot: parkedSnapshot()}` to sink or
   buffer. If the model interleaved text before the call, that text was already streamed as deltas —
   frames order: role → content deltas… → tool_calls deltas → finish.
3. `tcId` also stored in `turn.parkedIds:Set` (for attachSink re-emit + `expireAllPending`).

RESOLVE (`bridge.resolvePending(tcId, text)`): if PendingCall.state!=="parked" → false (already
answered/expired — dedupes harness replays). Else write reply
`{jsonrpc:"2.0", id: rpcId, result:{success:true, contentItems:[{type:"inputText", text:String(text??"")}]}}`
(P ground truth; `arguments` may be any JSON — we never forward them to the model, they already left
as tool_calls.function.arguments JSON string). `turn.usage` unaffected; state → "answered"; delete
from `turn.parkedIds`. If `turn.parkedIds` empties and turn was "parked" → back to "open".

EXPIRE: per-call timer `deps.contTtlMs` (from `contTtlSeconds` default 300) armed at park and
**re-armed on that call's resolve attempt? NO — one TTL per leg from the park moment of the FIRST
call in the snapshot**; on expiry: for every still-"parked" call of that leg: reply
`{success:false, errorMessage:"continuation expired"}`, mark "expired", then `turn.interrupt("expired")`
→ settle outcome with kind "expired" (interrupt's terminal kind follows the reason tag:
"expired"|"interrupted"|"timeout"), text: partial, usage → slot release (index) + workDir rm + registry purge.
(All-or-nothing per leg is deliberate: a harness that abandoned one parallel call abandons the leg.)

ATTACH / RE-ATTACH:
- `turn.attachSink(sink)`: set sink; **drain `turn.buffer`** (events that fired while detached, in
  order) into `sink.frame(evToFrame)`; then if `turn.parkedIds.size > 0`, immediately re-emit
  `{t:"parked", snapshot}` (re-declare SAME tcIds — OpenAI-safe: ids are stable and the harness will
  answer them; this breaks the deadlock when Magpie answers only a subset across requests); arm nothing.
- `turn.detachSink()` on response close/cancel: sink=null; subsequent events QUEUE into `turn.buffer`
  (cap 4096 events; overflow drops oldest deltas but NEVER drops parked/terminal events).
- While no sink is attached, the turn keeps running (model blocked on parked calls, or codex finishing
  an abandoned turn) — exactly the "turn stays open across the two HTTP requests" requirement.

CONTINUATION REQUEST (Magpie POST #2), index.mjs logic (§7):
0. `findContinuation(messages) => [{id, turn, contentText}]` lives in the `CodexXingchiPlugin`
   closure over the bridge (`_internal` also exposes a pure version taking an injected registry for
   unit tests): for each `role==="tool"` row, `id = String(m.tool_call_id ?? "")`; if
   `turn = bridge.findPending(id)` → push `{id, turn, contentText: textOf(m.content)}`
   (flatten.mjs textOf). Returns [] when t3 is off, bridge null, or no ids live.
1. Scan `body.messages` for `role==="tool"` rows; for each `tool_call_id` present call
   `bridge.findPending(id)`; collect `matches:[{id, turn, contentText}]` — contentText = text of the
   message content (string or `.text` parts; a tiny local `textOf` duplicating flatten.mjs:15-29 logic,
   or export `textOf` from flatten.mjs — **decision: export `textOf` from lib/flatten.mjs and reuse**).
2. If any matches AND all matched rows belong to the SAME Turn → continuation:
   - Dedup: if every matched id is already "answered" (harness replay) → treat as attach-only.
   - `matches.forEach(m => turn.answerPending(m.id, m.contentText))` (subset resolution; unmatched
     parked calls of that turn stay parked → response re-emits them via attachSink).
   - Do NOT acquire another slot (request 1 holds it); do NOT run the gate — respond 200 immediately
     (stream) or await outcome (non-stream) with the SAME `turn.cid`.
   - If the turn is already "terminal" when a late continuation arrives (crash/expired race):
     `findPending` returns null for purged ids → falls to rule 3.
3. If NO live ids match (orphan continuation / expired / crashed): **degraded fresh turn** — proceed as
   a normal request: `buildPrompt(body.messages)` already renders role:tool rows as "Tool result:" prose
   (flatten.mjs:57) → T3 turn without continuation for the old calls, tools registered fresh from
   `body.tools` if present. Never 400 for unknown ids. (No deadlock, honest degraded fidelity.)
4. Multi-item answers → text join with "\n" (both stream frames and outcome.text): when a `delta`
   arrives whose `itemId` differs from `turn.curItemId`, the bridge pushes `"\n"` (as its own delta
   frame) and switches — matches the codexdots rpc.mjs:33-38 pattern (t3-designs.md:51).

Parallel calls: all parked calls share ONE snapshot emitted after debounce; harness may answer all in
one POST (common) or split (re-emit rule handles it).

Tools-without-continuation harnesses: TTL path only (§6 EXPIRE). Test with contTtlSeconds=1.

## 7. `index.mjs` routing changes (precise anchors)

a. Imports: add `import { createBridge, normalizeTools, httpStatusOfError, snakeUsage, semverAtLeast,
   T3_MIN } from "./lib/appserver.mjs"` and `import { textOf } from "./lib/flatten.mjs"`
   (flatten.mjs: export `textOf` at line 15).
b. New option reads inside `CodexXingchiPlugin` (after index.mjs:281):
   `const t3On = optBool(opt("t3"))`, `contTtlSeconds = optNum("contTtlSeconds", 300, 1, 3600)`,
   `processIdleSeconds = optNum("processIdleSeconds", 600, 30, 86400)`.
   (lo=1 on contTtlSeconds is deliberate: the TTL unit test needs a 1 s expiry; production default 300.)
   `const optBool = v => v === true || ["1","true","yes","on"].includes(String(v).trim().toLowerCase())`.
c. Bridge construction (lazy, once per plugin instance — memoize in closure; deps.binary() may be null
   → bridge still constructed, `versionOk:false`):
   `bridge = createBridge({ baseDir, writeHome: writeAppServerHome,
   envFor: (home, cfg) => childEnv({ homeDir, codexHome: home, key: cfg.key }),
   binary: () => binary(), timeoutMs: optNum("timeoutSeconds",600,30,3600)*1000,
   contTtlMs: contTtlSeconds*1000, processIdleMs: processIdleSeconds*1000, log: console.error })`
   (lazy — construct on first chat request; killAll is wired to the existing process-exit reaper via
   trackChild children, so no separate unload hook is needed).
d. **Continuation pre-check** — insert BEFORE the current tools-400 block at index.mjs:333-335:
   parse body first (that code moves above — keep :331-332 model check in place, move the
   tools-rejection after body parse as today). New order inside handleRequest after model check (:331):
   ```
   const tools = normalizeTools(body.tools ?? [])
   const cont = findContinuation(body.messages ?? [])      // §6 rule 1; [] if none
   if (cont.length) return t3Continuation(cont, body, model)  // §6 rules 2; wantStream = body.stream===true
                                                             // computed inside; no slot check on this path
   if (tools.length && !(t3On && bridge.versionOk && !bridge.isUnviable(acct))) {
     // UNCHANGED 400 (verbatim message of index.mjs:333-335 + x-magpie-no-retry)
   }
   ```
   NOTE: acct (:349) is computed before this today; move the acct computation up with the key check
   (:319) so the continuation path can use it. `wantStream` (:336), effort (:339), serviceTier (:342)
   reads unchanged — t3Continuation computes `body.stream === true` itself (the :336 line executes after
   the pre-check returns; do not re-order it, T2 keeps reading it in place).
e. Slot acquisition: existing :347-351 + :380-391 stay for T2. For T3, same activeByAccount map, but
   `release` is wired to `turn.outcome.finally(...)` — NOT response end — and workDir removal moves
   into the Turn settle path (appserver.mjs). `release` for T3 must also clear only the acct's own count.
f. New function `async function t3TurnResponse({key, acct, relay, body, model, tools, wantStream,
   promptText, imageFiles, effort, serviceTier})` living in `CodexXingchiPlugin` closure (has access to
   jsonError/mapUsage/sse/errType/chunkText/gateMs):
   1. workDir mkdtemp `<baseDir>/t-`; images already materialized by the caller into workDir
      (reuse `materializeImages`, index.mjs:158-172 — pass dir=workDir).
   2. `beginTurn` → on T3Error: pre-200 error via `appServerFail(err)` (§8); release slot; rm workDir.
   3. Gate (same two-phase contract as :392-430): subscribe; open conditions —
      delta | parked | itemCompleted(agentMessage with text) → kind "content";
      errorNotif(willRetry===false) | terminal(kind failed|crashed before any content) → kind "terminal";
      gateMs timer → "timeout" (commit anyway).
      Pre-200 hard failure → `jsonError(status, message, {signIn, headers})` exactly like failFrom.
   4. wantStream → `new Response(ReadableStream, {status:200, headers:{content-type:text/event-stream,
      cache-control:no-store, x-magpie-sign-in:kept}})`; frame emission = §10.
      non-stream → await `turn.outcome` (or parked snapshot event if tools parked first — with
      tools: emit JSON message.tool_calls, finish_reason:"tool_calls", and STOP waiting; the turn
      lives for continuation; without tools: await completion), build the JSON in §11 shape.
g. New function `t3Continuation(cont, …)`: per §6 rule 2 — resolve subset, respond with a fresh
   Response whose sink is `turn.attachSink`; if `turn.state==="terminal"` at lookup time the pending
   ids were purged → falls to §6 rule 3 (fresh turn).
h. T2 path: UNCHANGED code for all tool-less-or-t3-off requests (the `else` branch of the routing in d).
i. `_internal` (:669) additions: `normalizeTools, snakeUsage, httpStatusOfError, semverAtLeast,
   createBridge, T3_MIN, optBool helpers as needed, findContinuation (accept injected registry for
   unit tests)`. Keep the "no stray exported functions" gate: only plugin + `_internal` exported from
   index.mjs (test plugin.test.mjs:283).
j. `config()` (:502): `modelShape` gains a `toolCall` flag → `tool_call: t3On ? true : false` for all
   declared models when t3 opt-in is on (so Magpie lets harnesses send tools). `provider.models`
   (:631) uses the same flag. Update test plugin.test.mjs:197 expectation ONLY if that test uses t3
   default (it doesn't — default t3 false keeps `tool_call:false`; no test change needed).
k. Do NOT touch: classifyFailure (:193-214), gateOf (:253-260), runTurn/execArgs semantics,
   usage()/authorize()/loader() signatures (loader.fetch contract unchanged).

## 8. Error mapping (pre-200 + in-band)

`appServerFail(p)` in index.mjs (p = T3Error or TurnOutcome or `error` notification payload):
1. Build synthetic text: `msg = p.error?.message ?? p.message ?? ""`;
   `info = httpStatusOfError(p.error ?? p)`.
2. `info` non-null → `{status: info.status, signIn: info.signIn}` (P-D: 401/expired wins over regex).
3. Else feed `classifyFailure({ spawnError: p.phase==="spawn"?{code:p.raw?.code??""}:null,
   failed: {message: msg}, stderr: proc?.stderrTail ?? "" })` — UNMODIFIED classifier (constraint),
   so the xingchi regex vocabulary (client_not_allowed, session_turn_limit, …) keeps working through
   the propagated text.
4. Headers via `errHeaders(status)` (v0.5.3): 429 → retry-after: 30, 400 → x-magpie-no-retry,
   5xx → x-should-retry: false (host kept_error.go noRetry → retryInPlaceOff: no same-account
   in-place retry/patience re-plan; failover to other accounts still happens; the harness retries).
In-band (after commit): the standalone error frame `send({error:{message, type: errType(status,signIn),
code:String(status)}})` + `data: [DONE]` — same pattern as :466-472. `kind:"expired"` → in-band
`{error:{message:"tool continuation expired", type:"provider_error", code:"408"}}` + [DONE] if a
sink is attached; `kind:"timeout"` → 504 via classifyFailure({timedOut:"hard"}); `kind:"crashed"` →
502 "codex app-server exited (code)".

## 9. Version gate + stickiness

- `bridge.versionOk = semverAtLeast(binary().version, T3_MIN)`; version null → false.
  Below floor: tool-less requests → T2 transparently; tools → the unchanged 400 (:333-335). No spawn
  attempted for T3 (cheap check first).
- Handshake failure (initialize) or crash-loop → `t3Bad: Map<binaryPath+acct, {at, why}>` TTL =
  binCache's 1 h (:286-293 precedent). `isUnviable(acct)` true → same routing as version-below-floor.
- Forced re-probe when `binary` option set (no cache — existing behavior :289).
- Log once per sticky set via deps.log (console.error).

## 10. SSE synthesis (stream=true) — exact frames

`meta(o) = {id: turn.cid, object:"chat.completion.chunk", model, created: Math.floor(Date.now()/1000), ...o}`
(role-frame `created` frozen at response 1; continuations reuse the same cid; `created` may refresh —
harmless. Decision: freeze `turn.createdAt` at beginTurn.)

Sequence (response N, fresh or continuation):
1. `meta({choices:[{index:0, delta:{role:"assistant"}}]})`
2. content: `meta({choices:[{index:0, delta:{content: piece}}]})` for every live `delta` event
   (forward verbatim — NO chunkText in the live path; chunkText stays for T2 and for the
   whole-item text burst when an agentMessage item completes with text that had no deltas).
3. keepalive: `: keepalive\n\n` every 5 s WHILE a sink is attached (stop on response end).
4. leg-with-tools: for i, `pc` of snapshot (sorted by park order):
   `meta({choices:[{index:0, delta:{tool_calls:[{index:i, id:pc.tcId, type:"function",
        function:{name:pc.name, arguments:pc.argumentsJson}}]}}]})`
   then `meta({choices:[{index:0, delta:{}, finish_reason:"tool_calls"}]})`
   then `ctrl.enqueue("data: [DONE]\n\n")`; `ctrl.close()`. No usage on tool_calls-terminating frames
   (usage unknown until the turn ends; the harness re-POST includes usage on the FINAL leg only).
5. normal finish: `meta({choices:[{index:0, delta:{}, finish_reason:"stop"}], ...(usage?{usage})})`
   then `data: [DONE]`.
6. in-band failure: standalone `{error:{...}}` frame (no `choices`, no `id`) + `data: [DONE]` (:470-472
   pattern), including on crash and on `cancelled` (client abort on a continuation response detaches the
   sink only — never interrupt: the turn may get another continuation before TTL; decision).
Cancel semantics: `ReadableStream.cancel()` → `turn.detachSink()` only. Pre-200 abort (signal aborted
before commit) → `turn.interrupt("client-abort")` + 499 jsonError (mirror :428).

## 11. Non-stream synthesis

- No-tools T3: await outcome → `{object:"chat.completion", id:turn.cid, model, created,
  choices:[{index:0, message:{role:"assistant", content: outcome.text ?? ""}, finish_reason:"stop"}],
  usage: snakeUsage-mapped via mapUsage(outcome.usage snake) ?? omitted}` (mapUsage takes the
  Responses-shape snake object — §3 snakeUsage output feeds it directly). Failures → jsonError
  pre-200 style (status codes honest).
- Tools T3 response 1: single JSON `{object:"chat.completion", id:turn.cid, choices:[{index:0,
  message:{role:"assistant", content: textSoFar || null, tool_calls:[{id, type:"function",
  function:{name, arguments}}]}, finish_reason:"tool_calls"}]}` — turn STAYS OPEN (parked), slot held.
  The buffered text-before-call (if any) goes in `content` (null when empty).
- Tools T3 continuation response (stream=false): resolve, await outcome, same as no-tools JSON.
- `tools + stream=false must still work` — covered; add a unit test (§13 #14).

## 12. Existing-test flake note (do not "fix" semantics)

On this Windows host, 2 of the 47 baseline tests are timing-flaky at spawn latency
(`pre-200 turn.failed 429 → retry-after` needs the fake to emit before gateMs=250 elapses, and
`busy: cap 1 … slot releases` uses a fixed 2500 ms wait): executor may raise `gateMs: 4000` in
`makePlugin`'s default and the post-abort wait to 6000 ms in those two tests only. No assertion changes.

## 13. Test plan

A) `test/fake-app-server.mjs` (fixture). Spawned as `binary` option via `fake-app-server.cmd`
(`@echo off\nnode "%~dp0fake-app-server.mjs" %*` — mirror test/fake-codex.cmd). Behavior:
- argv `--version` → `console.log("codex-cli 0.180.0-fake")`, exit 0 (passes version gate; regex
  at index.mjs:116-117).
- argv[0]==="exec" (T2 fallback tests) → replay a minimal `codex exec --json` JSONL
  `{"type":"thread.started"…} / item.completed agent_message "T2-FALLBACK-OK" / turn.completed usage`
  and exit (proves unviable→T2 routing).
- else app-server mode: JSONL-RPC over stdin/stdout. `--version` handled above. On `initialize`
  reply `{userAgent:"fake/0.180.0"}` ONLY IF `params.capabilities.experimentalApi === true`,
  else reply `{error:{code:-3600,message:"thread/start.dynamicTools requires experimentalApi"}}`
  (regression for the capability gate). Record received `thread/start` params (dynamicTools names,
  ephemeral, config) in `lastThread`. Scenario = /SCENARIO:(\w+)/ from turn/start input text.
  After `turn/start` reply `{turn:{id:"turn-"+n}}`, emit (all notifications carry
  threadId+turnId; deltas carry itemId). The fake binds scenario to the THREAD's first turn/start and
  keeps servicing replies on that turn (continuations answer the held RPC; no second turn/start exists):
  - `deltas`: 3 × `item/agentMessage/delta` ("HELLO ","FROM ","FAKE") + item/completed
    agentMessage{text:"HELLO FROM FAKE"} + `thread/tokenUsage/updated` {tokenUsage:{last:{inputTokens:11,
    cachedInputTokens:2,cacheWriteInputTokens:0,outputTokens:4,reasoningOutputTokens:1,totalTokens:15},
    total:{…same…}}} + turn/completed{status:"completed"}.
  - `tool`: 1 delta "checking ", then SEND server request `{method:"item/tool/call", params:{arguments:{city:"Paris"},
    callId:"cc_relay1", tool:"get_weather", namespace:null, supportedResultFormat:"structuredContent",
    threadId, turnId}}`; on client reply with success:true → new itemId i2: delta "TOOLRESULT<…>" +
    usage + turn/completed. On reply success:false → turn/completed{status:"interrupted"} (TTL path).
  - `parallel`: two item/tool/call back-to-back (callIds cc1,cc2, tools get_weather + lookup); both
    answered → one final delta + completion (tests single response carrying 2 tool_calls, subset answers).
  - `images`: echo `IMG:` + basename of every localImage path from turn/start input as agentMessage
    deltas; also verify path.isAbsolute.
  - `echo`: reply text `TOOLS:<names from lastThread.dynamicTools>|eph:<true|false>` (registration assert).
  - `err401`: error notif {error:{message:"unexpected status 401 Unauthorized: invalid api key",
    codexErrorInfo:{httpConnectionFailed:{httpStatusCode:401}}}, willRetry:false, threadId, turnId} +
    turn/completed{status:"failed", error: same}. No content before.
  - `errsoft`: error notif willRetry:true then deltas + completion (transient must NOT fail pre-200).
  - `slow`: first delta at ~1200 ms, completion at ~2200 ms (gateMs 300 → committed-200-then-complete).
  - `exitmid`: after tool park, `process.exit(1)` (crash with parked calls).
  - `badinit`: reply `{error:{code:-32601,message:"method not found"}}` to initialize (t3Unviable).
  - `ok` default: `deltas`.
  Lifetime: the fake NEVER exits after turn/completed (a Magpie process pools it); it exits when
  stdin ends or on SIGTERM. This makes pool reuse work across the two POSTs of one test.
B) `test/t3.test.mjs` via `node --test` (all use makePlugin-style harness copied into the file;
`binary: FAKE_AS`, `t3:"true"`, `gateMs:4000`, relay "http://127.0.0.1:9/v1", network guard fetch).
1. happy T3 stream (scenario deltas): live deltas ≥2 chunks, stop finish, usage snake from
   .last (prompt_tokens 11, completion 4, cached 2, reasoning 1, total 15).
2. happy T3 non-stream: chat.completion JSON, content "HELLO FROM FAKE".
3. registration: scenario echo + tools=[get_weather] → content matches `TOOLS:get_weather\|eph:true`.
4. tool round-trip stream: req1 (tools + SCENARIO:tool) → role, delta "checking ", tool_calls delta
   (id /^call_/, name get_weather, arguments JSON parse → {city:"Paris"}), finish_reason tool_calls,
   [DONE]; req2 (assistant msg w/ tool_calls + role:tool content "21C") → deltas contain
   TOOLRESULT, stop, usage present; content across items joined with "\n".
5. busy across legs: cap 1, req1 parked → concurrent req (SCENARIO:deltas) gets 429; after req2
   completes, slot frees.
6. TTL: opts t3 + contTtlSeconds:1 (lo=1, §7b) +
   scenario tool + NO follow-up → response 1 completes with tool_calls [DONE]; then (no req2) a 3rd
   request succeeds after the slot frees within TTL+interrupt ≤ ~5 s; assert fake received
   `{success:false, errorMessage:"continuation expired"}` (fixture emits a delta
   `EXPIRED:<errorMessage>` when it gets success:false, then turn/completed interrupted) and that the
   slot frees + registry purges (req3 200, `bridge.activeTurns() === 0`).
7. partial parallel: scenario parallel, req2 answers only cc1 → response 2 re-emits parked tool_calls
   (name lookup) + [DONE] (finish_reason tool_calls); req3 answers cc2 → TOOLRESULT-ish final text.
8. err401 pre-200: req → HTTP 401, x-magpie-sign-in expired (via httpStatusOfError overlay P-D).
9. errsoft: transient error notif then content → 200 with content.
10. slow commit-then-complete: gateMs 300, SCENARIO:slow → 200, content later, stop.
11. crash parked (exitmid): response 1 [DONE] tool_calls; kill happens; req2 with the tcId →
    degraded fresh turn per §6 rule 3 (ids purged → normal path; the flattened prompt carries
    "Tool result:" prose; new fake child starts, default `ok` scenario) → 200, never a hang.
12. badinit: t3 sticky-unviable: req (no tools) → T2 fallback text "T2-FALLBACK-OK"; req with tools → 400.
13. continuation keeps cid: response 2 chunk `id` === response 1 chunk `id`.
14. tools + stream=false: response 1 JSON message.tool_calls + finish tool_calls; req2 non-stream →
    message.content TOOLRESULT.
15. images: req with data: image + t3 → scenario images: content includes `IMG:img-0.png`; after
    completion `existsSync(turnWorkDir)` false (expose via bridge stats or fs glob of `<base>/t-*` empty).
16. version gate: second shim `test/fake-app-server-low.cmd` (`@echo off` / `if "%1"=="--version"
    (echo codex-cli 0.179.0& exit /b 0)` / `node "%~dp0fake-app-server.mjs" %*`) → tools request 400,
    no app-server spawn (assert bridge.versionOk false via _internal + request routing; on POSIX use a
    tiny `fake-app-server-low.mjs` wrapper that intercepts --version the same way — gate on
    process.platform in the test, mirroring plugin.test.mjs:12).
17. pure helpers: normalizeTools shapes (function-vs-flat), snakeUsage null-safety, httpStatusOfError
    table rows (401/403/429/enum variants/unknown), semverAtLeast ("0.180.0" true, "0.179.9" false,
    "1.0.0" true, garbage false), findContinuation with fake registry (injected bridge stub).
18. no MAGPIE_* leak & key never in argv/log: reuse pattern of plugin.test.mjs:165-173 — scenario echo
    includes `env=${process.env.MAGPIE_ADDR?"LEAK":"clean"}`; assert clean. Keys never appear in
    captured stderr tail (assert bridge log lines contain no key substring).
C) `test/e2e-tools.mjs` (REAL, mirrors spike/appserver-dyntool2.mjs which passes today):
   - Skip (`exit 0`, print SKIP) if `resolveBinary` finds nothing or version < 0.180.
   - In-test http relay on 127.0.0.1 (ephemeral port, reuse dyntool2's SSE writer + the two
     ground-truth rules: every data payload carries `type`; usage includes `total_tokens`):
     request 1 → function_call {call_id:"call_e2e", name:"get_weather", arguments:{city:"Paris"}}
     (only when input has no function_call_output AND the request body.tools or advertised tools
     contain get_weather — else PLAINTEXT); request 2 (input has function_call_output) → text
     "TOOLRESULT<"+output.slice(0,120)+">".
   - Plugin via CodexXingchiPlugin({directory: sandbox}, {…}) with binary=node_modules codex,
     t3:"true", gateMs 25000, maxConcurrent 2, key "sk-e2e-tools".
   - Flow: stream POST tools → assert tool_calls frame with name get_weather; continuation POST →
     assert joined content contains "TOOLRESULT<" and stop + usage numbers present.
   - Second case: non-stream tools → JSON tool_calls → continuation non-stream JSON content.
   - Also assert relay request 1 saw the tool NAME either advertised (body.tools[] contains
     get_weather) OR dispatch happened anyway (tool_calls frame present covers gpt-6-sol
     dispatch-only per fact file).
   - Cleanup: relay.close(), plugin bridge killAll via process exit; rm sandbox in try/catch.
   - Runtime target < 150 s; run manually (like e2e-real.mjs / e2e-image.mjs) — the suite command
     (§14) only names plugin.test.mjs and t3.test.mjs.
D) Regression: `node --test test/plugin.test.mjs` stays 47/47 (modulo §12 timing knobs);
   `node test/e2e-real.mjs` E2E PASS unchanged; spike re-runs not part of suite.
Acceptance: A+B green offline (loopback only), C PASS on this machine (codex 0.180.0 installed at
`node_modules/.bin/codex.cmd`), T2 default behavior byte-identical for tool-less requests with t3 off.

## 14. package.json + README + options diffs

package.json `magpie.options` add: `"t3": false, "contTtlSeconds": 300, "processIdleSeconds": 600`.
Also `"scripts": { "test": "node --test test/plugin.test.mjs test/t3.test.mjs", "check": unchanged }`
(disc discovery hang, top-of-spec note).
`magpie.summary` en → "…Chat Completions through a real Codex CLI. Optional T3 (t3=true): persistent
app-server with tool calls, live token deltas and images." zh equivalent. Version bump 0.2.0.
README: extend the ASCII diagram with the T3 lane; new "## T3 app-server transport (opt-in)" section
(process per relay key, thread per request, parked tool-call continuation across the two Magpie POSTs,
dynamicTools mechanism, TTL/interrupt semantics, version floor 0.180.0, t3Unviable sticky fallback);
options table add the three rows; replace the limitations sentence "no tool calls … no token-by-token
streaming" with the T3-opt-in wording; tests section: unit counts after B, `node test/e2e-tools.mjs`.
Keep "Known limits" honest: tool-less non-stream stays T2 unless t3=true+streaming; per-leg usage is
`.last` only; abandoned legs die at contTtlSeconds (slot held meanwhile); gpt-6-sol-class models are
dispatch-only (relay never sees the name in tools[]) — relay tolerance untestable while provider OFF.

## 15. Risks (accepted, with mitigations)

- LEG_SETTLE_MS debounce is a heuristic (no explicit leg-boundary notification in the protocol):
  a model that emits text > 250 ms after a park would mis-terminate response 1. Mitigation: parked
  re-emit + continuation attach means nothing is LOST (text re-appears on the next response's buffer
  drain). Keep 250 ms; expose constant in _internal for tests.
- codex-side timeout for an unanswered item/tool/call is unmeasured (fact file: MCP-startup timeouts
  only). E2e C runs a 30-60 s park implicitly (harness round-trip) — extend e2e with a 90 s deliberate
  sleep case (env `SLOWCONT=1`) if it must be proven before enabling in production.
- Usage `.last` undercounts when a leg contains >1 model call inside one Magpie response (rare:
  requires 2 sequential tool legs answered before the response ends — impossible by construction, so OK).
- gpt-6-sol-class dispatch-only tools may 400 at a strict production relay — deployment risk noted in
  fact file; provider is OFF, ship behind t3=false.
- One proc per acct × maxConcurrent parked turns: slot held up to contTtlSeconds — documented; TTL test 6 covers.
- Windows taskkill race on cmd.exe shim: reuse runner.mjs:58-69 (killTree) + reapOnExit via new
  trackChild export; e2e checks `child.exitCode !== null` after killAll.

## 16. Execution order (for the executor)

1. flatten.mjs: export `textOf` (+ keep existing exports).
2. runner.mjs: export `trackChild` (+ keep liveChildren private), export `reapOnExit`.
3. lib/appserver.mjs per §3-§6 (pure helpers first — write §13 #17 unit tests alongside).
4. index.mjs routing §7 (T2 code path untouched; run `node --test test/plugin.test.mjs` → still 47/47).
5. test/fake-app-server.mjs+cmd per §13-A.
6. test/t3.test.mjs per §13-B — iterate until green.
7. test/e2e-tools.mjs per §13-C — run twice (gpt-5.5 then gpt-6-sol body.model; gpt-6-sol covers the
   dispatch-only case), confirm cleanup, kill no codex leftovers (`tasklist | grep codex` equivalent).
8. package.json + README §14; `node --test test/plugin.test.mjs test/t3.test.mjs` full pass;
   `node test/e2e-real.mjs` still PASS.
9. Spot-check: `node spike/appserver-dyntool2.mjs` still PASS (ground truth unchanged).
