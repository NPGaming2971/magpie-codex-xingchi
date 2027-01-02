# xingchi TLS-fingerprint gate — root cause and approved live A/B (2027-01-01)

Committed evidence record for the `403 client_tls_fingerprint_mismatch` wave that hit the
`xingchi-codex` provider on 2026-12-31 and for the Node relay transport that fixes it at the
transport layer. It replaces the working notes that lived under the gitignored `.omc/` folder.

## Summary

- xingchi's edge rejects `POST /v1/responses` sent from **Bun 1.5.0's `fetch`** with
  `403 {"code":"client_tls_fingerprint_mismatch","type":"permission_error"}` (message text
  `本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试`). The
  identical codex-generated request through **Node 24's `fetch`** (OpenSSL) is answered 200.
- The TLS connection to `api.xingchiapi.com` is opened by the plugin's loopback proxy
  (`lib/loopproxy.mjs`: `upRes = await fetchImpl(target.origin + path, …)`), whose
  `fetchImpl` defaulted to `globalThis.fetch` inside Magpie's Bun plugin host. Codex points at
  `base_url = http://127.0.0.1:<port>/v1`, so codex's own rustls TLS never reaches xingchi.
- Updating codex does not help: 0.180.0 was the latest stable release (npm `latest`,
  published 2026-12-23; only a `0.181.0-alpha.34` prerelease existed), and the same 0.180.0
  binary got 403 under Bun and 200 under Node. `GET /v1/models` is not gated.
- **Live verification (approved, minimal): 2 requests total on 2027-01-01.** One through Node
  (200), one through Bun 1.5.0 (403) — same key (hint `…a148`), same egress, same request
  bytes. See "Live A/B" below. No other live traffic was sent.

## Timeline (UTC, Magpie log + per-account codex `logs_2.sqlite`)

| When | What |
|---|---|
| 12-28 | `xingchi-codex` served traffic: 243×200 on one key (`…1851`, gone 12-28 12:23), then 212×200 on `…524b` |
| 12-30 16:39–16:50 | `xingchi-turn-guard` checkpointed `xingchi-codex` (129 → 74 turns); requests still 200 |
| 12-30 17:41–17:43 | `…524b` returns 401 `USER_INACTIVE` ×5; sign-in hook marks it gone |
| 12-30 17:42–18:05 | failover to `…83a6`: 34×200 |
| 12-31 05:44:03 | first 403 on `…83a6`; 05:44–05:45:46 mixed 403/200 on the same threads |
| 12-31 05:46–06:32 | `…83a6`: 100% 403 (37 total), clusters of 5 (1 request + 4 codex retries) |
| 12-31 06:45–06:46 | `…83a6` returns 401 `USER_INACTIVE` ×5; sign-in hook marks it gone |
| 12-31 15:17–16:30 | `…a148` and `…eb81`: 65×403 each, zero 200 (13 rejected turns × 5 requests) |
| 12-31 16:31:10 | provider `xingchi-codex` set `off: true`, `routing: "drain"` |

Deployed build: the VPS ran a build of an unpublished multi-site working tree, not the
pre-rewrite build or the single-site rewrite. Its 2026-12-30 log lines `plugin: [hiyo-codex] identity strip: …`,
`gateway: … on hiyo-codex failed: … Hiyo via Codex CLI: …` and the `[cfree-codex]` /
`[xingchi-codex]` lines only exist in that tree (`lib/sites.mjs` ids and names; the single-site
code logs `[codex-xingchi]` and has no Hiyo/Codexfree sites). That build had neither the Node relay
transport (the 2027-01-01 A/B imported the deployed modules and its outbound fetch was still
Bun's) nor `streamMaxRetries` (the 12-31 clusters of 5 = `stream_max_retries = 4`).

Per-key status totals (all time in `logs_2.sqlite`): `…524b` 457×200 / 4×400 / 5×401 / 5×404 /
1×500; `…83a6` 133×200 / 2×400 / 5×401 / 37×403 / 5×404 / 2×502; `…eb81` 0×200 / 1×400 / 65×403 /
5×404; `…a148` 0×200 / 65×403. The 401 `USER_INACTIVE` deactivations (`…524b` on 12-30 17:41,
`…83a6` on 12-31 06:46) are separate from the TLS gate. `…eb81` and `…a148` were never
deactivated — they only ever received 403.

## Live A/B (2027-01-01, 2 requests total — explicitly approved)

Harness: real codex 0.180.0 app-server driven against the plugin's loopback proxy; the outbound
`fetchImpl` wrapped to log the upstream request. Generated config sets `request_max_retries = 0`
and `stream_max_retries = 0`, so each run costs at most one upstream request. Model `gpt-6.1-sol`,
effort `low`, key `…a148` (read from `plugin-auth.json` at run time, never printed).

| Run | Runtime for the outbound fetch | Upstream requests | Result |
|---|---|---|---|
| Node probe, 15:44 UTC | Node v24.22.3 `/usr/local/bin/node` (OpenSSL) | 1 | **HTTP 200** `text/event-stream` in 2492 ms; turn completed, text `OK`, usage input 4170 / cached 3968 / output 5 |
| Bun control, 15:50 UTC | Bun 1.5.0 `/config/magpie/runtimes/bun/1.5.0/magpie-bun` (the plugin-host runtime) | 1 | **HTTP 403** in 837 ms, `{"error":{"code":"client_tls_fingerprint_mismatch","message":"本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试","type":"permission_error"}}`; turn failed, `turnCount` 0 |

Request shape was identical in both runs: UA `codex_cli_rs/0.180.0 (Debian 13.0.0; aarch64)
unknown (codex_cli_rs; 0.180.0)`, `originator: codex_cli_rs`, `session-id`,
`x-codex-turn-metadata`, `accept: text/event-stream`, `accept-encoding: zstd,gzip`; body keys
`model,stream,input,tools,tool_choice,parallel_tool_calls,reasoning,store,include,prompt_cache_key,text,client_metadata`.

What this establishes: the gate was still enforced against Bun 1.5.0 on 2027-01-01 (re-enabling
without the fix would still 403); the key and the codex-generated request pass once the TLS stack
is Node/OpenSSL; the outbound fetch runtime is the only failing variable.

Dry runs against a local mock relay (no xingchi traffic) had already confirmed: a 200 mock
completes a turn with 1 request; a 403 mock with `stream_max_retries = 0` yields exactly 1
upstream request and fails the turn with `unexpected status 403 Forbidden: …`.

## Retry amplification

The deployed build wrote `stream_max_retries = 4` (`request_max_retries = 0`), as did every
build before this fix. In codex 0.180.0
that is one outer sampling-loop budget covering `unexpected_status` 401/403/404/5xx (backoff
200/400/800/1600 ms), so every rejected turn became **5 requests**. On 2026-12-31 afternoon that
turned 13 rejected turns per key into 65×403 on `…eb81` and `…a148`. This fix defaults
`streamMaxRetries` to 0: at 0 a rejected request costs exactly one upstream request, and
pre-200 failures go straight back to Magpie's failover.

## Upstream references

- `2228293026/magpie-plugin-xingchi` issue #27 (2026-12-31 09:57Z): JSON body for the identical
  message; same key/body/UA `codex_cli_rs/0.178.0`: Magpie Bun 1.5.0 → 403; curl / Node fetch /
  Go `net/http` → 200; `GET /v1/models` → 200.
- PR #28 (open, 2026-12-31 11:53Z) "fix: use Node fetch and Codex system prompt for Responses";
  community commit `Jeffrey-done/magpie-xingchi-auth@ff2b7b14` ("v0.1.2 node subprocess transport
  for TLS fingerprint gate").
- Earlier header-level gate evidence for codex headers: `fact-xingchi-gate-headers.json`.

## Fix and offline verification (this repository, not deployed)

- `lib/node-transport.mjs` + `lib/node-fetch-child.mjs`: the relay hop runs in a one-shot Node
  child process using Node's native `fetch`; `nodeTransport` defaults to `auto` (on a Bun host
  with a working Node ≥ 22 it turns on the child; on a Node host it stays off). See
  [architecture.md § Node relay transport](../architecture.md#node-relay-transport-libnode-transportmjs--libnode-fetch-childmjs).
- `streamMaxRetries` option default 0 → `stream_max_retries = 0` in both generated configs.
- Offline verification only: `node --test …` (208 tests; `test/node-transport.test.mjs` holds 55,
  with the in-process host fetch guarded so only a Node child can reach the 127.0.0.1 mock relay)
  and an offline loopback smoke run under Bun 1.4.4 (12/12 checks). No live traffic is sent by
  the test suite; any further live probe needs explicit user approval
  ([xingchi-policy.md](../xingchi-policy.md)).
