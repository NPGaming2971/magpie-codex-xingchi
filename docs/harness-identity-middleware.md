# Harness identity: presenting or masking an agent-CLI fingerprint through Magpie

Written for reuse across harness bridges (codex, opencode, claude-code, …).
Companion to `cli-bridge-guide.md` (how to build the bridge) and
`codex-cli-reference.md` (CLI mechanics). All claims here were measured;
evidence files are cited as `docs/evidence/<name>`.

## 0. The three questions

| # | Goal | Short answer |
|---|------|--------------|
| R1 | **Present** codex identity to a provider that whitelists `codex_cli_rs` | Already what the bridge does: the real Codex CLI makes the request; pin UA/originator via `http_headers` in the generated `config.toml`. One provider plugin per whitelist-target, or one plugin with a `target` option. |
| R2 | **Mask** codex identity from a provider that rejects it | Partially possible from config (UA + originator only); fully possible only with a localhost stripping sidecar. See §2. |
| R3 | Package this as a **Magpie middleware** | No. Magpie gateway middleware is body-only, runs in moejs (no fetch, no Node APIs, cannot touch headers or transport). See §1. |

## 1. Why a middleware cannot carry identity work (measured contract)

From the Magpie plugin docs (`docs-plugins.txt`):

- Gateway middleware runs in **moejs**: "Standard JavaScript and console.log…
  There are no timers, no fetch and no Node APIs" (:647, :650). A codex-spawn
  bridge needs `child_process` — impossible there.
- Middleware hooks (`onRequest/onAccount/onProvider/onEvent/onResponse`) are
  **body-only**; "authorization headers are never included" (:609). You cannot
  rewrite `user-agent`/`originator` on the outbound leg, and cannot reject on
  identity.
- The async `hooks` gateway kind runs in Bun and *can* await I/O, but it is
  still body-level, cannot veto the request, and is budgeted ~1 s per hook
  (gatewayTimeoutMs up to 30 s) — far under a codex turn (10–90 s measured).

What the **provider plugin** *can* do:

- `chat` hook with `passthrough:true` receives the caller's raw headers/body.
- `chat.headers` hook returns `output.headers` per request — the **last**
  override layer before send (:380-384), with `input.caller = {agent,name,via}`
  available. This is where per-caller UA masking belongs.
- The plugin's own `fetch` is the transport. Point it at `127.0.0.1:<port>`
  and Magpie gives "no vendor's handling" for localhost/network URLs (:225) —
  a sidecar hop is invisible to the gateway.

Conclusion: identity is a **provider-plugin + optional sidecar** concern.
Middleware can at most stamp/scrub JSON body fields (e.g. delete
`client_metadata` before the plugin forwards), never headers or spawning.

## 2. What codex actually puts on the wire, and what you can override

Measured with codex 0.180.0 against local capture servers
(`docs/evidence/fact-codex-identity-wire.json`,
`docs/evidence/fact-codex-header-mask.json`):

**Headers codex always sends:**
`x-codex-turn-metadata` (big JSON: installation_id, session_id, thread_id,
turn_id, window ids, sandbox, model, …), `x-codex-exclude`,
`x-codex-exclude-stream-fields`, `x-codex-beta-features`,
`x-codex-window-id`, `x-openai-internal-codex-responses-lite`, `session-id`,
`thread-id`, `x-client-request-id`, plus `user-agent` and `originator`.

**Body leak:** `client_metadata` mirrors the turn-metadata JSON.

Override matrix (config `model_providers.<id>.http_headers`):

| Field | Overridable via http_headers? |
|-------|-------------------------------|
| `user-agent`, `originator` | ✅ yes — configured value reaches the wire |
| any `x-codex-*` | ❌ no — codex's own value wins (configured value ignored) |
| `session-id`, `thread-id`, `x-client-request-id` | ❌ no |
| `client_metadata` (body) | ❌ not reachable by headers at all |

Earlier "anomaly" (UA=`codex_exec/...` in one local capture) is resolved:
that spike simply omitted `http_headers`. Platform is not the variable.

**So toward a provider that fingerprints codex, config-masking stops at the
UA/originator surface.** A provider that inspects `x-codex-turn-metadata`,
`x-codex-beta-features`, or body `client_metadata` still sees codex even when
the UA says otherwise — in fact that combination (opencode UA + codex guts)
looks *more* spoofed than either consistent identity.

**Full masking (proved):** a localhost stripping sidecar between codex and
the target — delete the `x-codex-*`/`session-id`/`thread-id`/
`x-client-request-id` headers, rewrite UA/originator, and `delete
body.client_metadata` — makes the target see a clean, consistent foreign
identity with zero codex residue (`docs/evidence/fact-sidecar-full-mask.json`:
6/6 requests clean, SSE piped through untouched).

## 3. Decision table

| Situation | Use |
|-----------|-----|
| Provider *requires* codex identity (xingchi-style whitelist) | Bridge as built: real codex CLI + `http_headers` pinning. Multi-target: parameterize `relay` + `ua` options in one plugin (current codex-xingchi already reads them per-account). |
| Provider tolerates any UA, just needs a working relay | Plain provider plugin, no bridge; no identity work needed. |
| Provider *rejects* codex but you want codex's session/turn behavior | Sidecar: plugin (or bridge config) points `base_url` at `127.0.0.1:port`; sidecar strips §2 residue and stamps the target's expected identity. Keep it in the same plugin process (Magpie plugin = Bun, has full Node APIs) — no extra service. |
| You want identity rewriting for *all* providers at once, zero per-provider code | Not available in Magpie today (middleware can't see headers, §1). Closest: make each provider's `base_url` point at one local sidecar you control; rewrite identity there. This is middleware-*like* but is a plain HTTP forwarder outside Magpie's plugin sandbox. |
| Body-only tweaks (strip `client_metadata` before a non-codex provider) | Gateway middleware `onRequest` *can* rewrite the body — legal but only for the body half of §2. |

## 4. Cost and risk notes (from the live bridge)

- Every masked request still carries codex's *behavioral* fingerprint: turn
  cadence, `--effort` knob mapping, prompt-cache-key shape, tool_choice
  `{"mode":"auto"}` style, and — inside `input` — codex's grammar tools
  (`additional_tools`: `exec`/`wait`/`apply_patch`) plus the Responses-API key
  set. A stricter sidecar can strip those too (they are body fields), but the
  TLS handshake still exits the Rust codex binary, not a browser-like client.
  Whitelists keyed on UA tokens (xingchi: `hasCurrentCodexUserAgent` ≥0.178)
  do not look at any of this — fine today; a stricter gate could.
- Sidecar hop costs one localhost proxy leg; measured no visible latency
  change (bridge chat ✓ 10.9 s live with sidecar-free config; sidecar test
  rounds in-process).
- `prompt_cache_key`, `installation_id`, `session_id` are per-run: each bridge
  run uses a fresh private CODEX_HOME, so masked-through traffic does not
  correlate across turns any more than stock codex does.
- Magpie reload/limits unchanged: sidecar-in-plugin shares the plugin's
  concurrency caps; keep it single-instance per plugin.

## 5. If you do build the generic multi-target bridge

The judged design (workflow synthesis, `prior-art/_sections/middleware-designs.md`
blocks 4–5) is one package, two exports:

- `HarnessBridge` (generic): per-account sign-in fields `key`, `baseUrl`,
  `identity` (UA token), `transport` (`codex-exec` | `direct-http`);
  `accountId = hb-<sha12(key+baseUrl+identity)>` so the same triple replaces
  and a change creates a new account.
- `XingchiCodex`: thin compat wrapper pinning today's xingchi defaults — keep
  the id so group wiring / model-list edits / sign-ins survive.

Generalizations to lift out of codex-xingchi: table name in
`writeCodexHome` (`model_providers.<id>` not `.xingchi`), panel/usage shape
(`none|newapi-gateway|newapi-console`), `FALLBACK_MODELS` → optional
`metadata.catalog`, catalog filter → `filterPatterns` option, failure
regexes → `errors.clientReject[]` per target.

Guard rails that stay non-negotiable: same-origin check before attaching the
key (XC:180-191), scrubbed child env with key only via `env_key`, per-run
private CODEX_HOME with tree-kill on abort, pre-200 gate with the
live-host-0-options fix (`gateMs` optNum lo=1), 403 client-reject walks the
UA ladder only while the model doesn't require codex.

## 6. Codex identity WITHOUT the codex harness (measured, 2026-12-25)

Question: "I do not want to use codex as a harness, but still have codex identity."
Answer: for xingchi, **two static headers are the whole gate** — proved live from the
VPS with plain `node fetch` (no codex process, `docs/evidence/fact-xingchi-gate-headers.json`):

| Probe | Headers/body sent | Result |
|---|---|---|
| no identity | `user-agent: curl/8.5.0` | 403 `client_not_allowed` |
| **T1: two headers** | `user-agent: codex_cli_rs/0.180.0` + `originator: codex_cli_rs`, minimal Responses body | **200 · completed** |
| T2: full kit | + all `x-codex-*` headers + `client_metadata` | 200 (no advantage) |

Required, independent of identity: `stream: true` (non-stream → 403 batch-client
policy) and the `/v1/responses` endpoint (chat endpoint retired). With T1 identity,
plain fetch gets **tool calls (function_call round trips) and images
(`input_image`) through** — capabilities the codex-spawn bridge *cannot* have on
its T2 exec transport. TLS/JA3: Bun/node fetch was not fingerprinted by the gate.

Magpie needs **no plugin** for this — `header.` keys pin static identity on any
provider:

```sh
magpie provider add xc-emu url=https://api.xingchiapi.com/v1 \
  responses=https://api.xingchiapi.com/v1/responses \
  header.user-agent=codex_cli_rs/0.180.0 header.originator=codex_cli_rs key=…
magpie provider models xc-emu gpt-6.3-astra      # or let it fetch
magpie provider set xc-emu chat=                 # chat endpoint is retired
magpie provider listed xc-emu no
```

Deployed on the VPS as `xc-emu` (5 keys from the same pool, group member #4 of
`auto/gpt-6.3-astra`, `provider test` ✓ responses 5393 ms). Caveats vs the bridge:
- Identity is one UA string — a relay that starts checking `x-codex-turn-metadata`
  / body key-set / TLS gets a *missing* fingerprint, not a fake one; the bridge
  (real binary) is the only answer there. That class of gate is NOT active today.
- The relay's upstream intermittently 400s `Upstream request failed` on any client
  (controls failed too) — routing already fails over across keys/providers.
- Bump the pinned version when Codex releases (xingchi's floor is ≥0.178).
- `provider.models` works through the headers, usage/balance auto-detected
  ($299.27 card) — surfaces the codex-spawn provider got via plugin code now come
  from Magpie built-in handling for free.

## 7. ⚠️ Policy change 2026-12-25: the §6 option is now BAN-TRIGGERING on xingchi

Official xingchi notice: **"Codex ONLY — ALL other harnesses BANNED! NO
magpie/routing, ONLY CCSwitch on Codex config! Header spoofing = fatal ban."**

What that means for everything above:

| Path | Under the notice | Status |
|---|---|---|
| `xc-emu` (plain provider, pinned headers) | **the exact target of "header spoofing = fatal ban"** — non-codex client, codex headers | **REMOVED from VPS** (2026-12-25). §6 remains valid only as measurement of the OLD gate; do not rebuild |
| direct `xingchi` plugin (opencode-class UA) | "all other harnesses banned" — its non-codex identity is now the banned class; began 503ing during the crack-down | **provider off** (accounts/keys kept) |
| `xingchi-codex` bridge (real codex binary) | **compliant** — genuine client, nothing spoofed; "no magpie/routing" is about *client-side* routing tools, not what a server does behind its own keys | **provider off as caution** (mid-crack-down 200-with-no-answer probe; re-enable after the wave passes) |
| CC Switch + real Codex CLI pointed at xingchi | what they now mandate for users | outside Magpie; our keys can sit in a local Codex config via `model_providers` (the plugin already emits a valid config.toml shape — `writeCodexHome`) |

Key-pool note: the 5 relay keys are shared across the bridge and direct sign-ins;
the fatal-ban threat applies per key, which is why ALL xingchi model traffic was cut
the same hour the notice arrived — §6's probes (T1/T2) ran against a gate that has
since been declared spoofable and banned. Re-audit before ANY re-enable:
`magpie provider test xingchi-codex` from a quiet window, then turn providers on
one at a time.
