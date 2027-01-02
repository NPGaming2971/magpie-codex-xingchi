# Documentation

Context for working on this plugin. The user-facing overview (features, options, install) is the
[repository README](../README.md). Everything here is written so a fresh session or another agent
can continue the work without the original research workspace.

## Status (2027-01-02)

- Plugin **v0.2.0** — the v0.1.0 clean rewrite (of the earlier 0.4.x–0.5.x line) plus the Node
  relay transport and `streamMaxRetries` below.
- **Node relay transport** (`lib/node-transport.mjs` + `lib/node-fetch-child.mjs`;
  `nodeTransport: "auto"` by default): the relay hop runs in a Node child so xingchi's edge sees
  Node's TLS fingerprint instead of Bun's (`403 client_tls_fingerprint_mismatch` on Bun 1.5.0 vs
  200 on Node 24, live A/B 2027-01-01; [evidence](evidence/xingchi-tls-gate-2027-01-01.md)).
  Offline-tested only (208 tests, plus a loopback smoke run under Bun 1.4.4); not deployed.
- **`streamMaxRetries` option, default 0** (replaces the hard-coded `stream_max_retries = 4`):
  codex's single outer-loop retry budget also covers pre-stream 4xx/5xx, so 0 keeps every
  rejected request at 1 upstream request; raise it (1–4) if mid-stream drops become common.
- **208 offline tests** pass (fake `codex` fixtures + 127.0.0.1 mocks; no network).
- **Not deployed or live-tested**: the 2026-12-26 live pass was on the pre-rewrite v0.3.0 build.
  The VPS `magpie` container runs a build of an unpublished multi-site working tree (not this
  repository's single-site code; its 2026-12-30 logs show the `hiyo-codex` / `cfree-codex`
  providers), without the Node relay transport or `streamMaxRetries`: the deployed build still
  fetched from Bun and wrote `stream_max_retries = 4`. Its `xingchi-codex` provider was enabled
  2026-12-28 → 12-30, hit the TLS gate on 12-31 and was set `off: true, routing: "drain"` at
  2026-12-31 16:31:10 UTC; the `xingchi` provider stayed off
  (see [evidence/xingchi-tls-gate-2027-01-01.md](evidence/xingchi-tls-gate-2027-01-01.md)).
- Open issue: #5 — research: supporting multiple providers / upstreams.
- Discovery: GitHub topics `magpie-plugin`, `magpie`, `opencode-plugin`, `opencode`, `codex-cli`,
  `codex`, `xingchi`, `llm-provider` → listed in Magpie Plugins → Discover → Unofficial, on GitHub.

## Hard constraints — read first

Official xingchi notice (2026-12-25):

> **"Codex ONLY—ALL other harnesses BANNED! NO magpie/routing, ONLY CCswitch on Codex config!
> Header spoofing = fatal ban, don't cry. Still works? STFU!"**

- Never spoof, rewrite or drop codex's identity headers; the loopback proxy only rewrites
  whitelisted body fields.
- No synthetic or stress traffic to xingchi; code-level verification is offline (the only live
  requests were the approved 2-request A/B on 2027-01-01 — any further live probe needs explicit
  user approval).
- No deploy and no provider enable without explicit user approval.
- Pure Magpie provider plugin (`index.mjs` exports only the plugin function), Node ≥ 22.
- Details: [xingchi-policy.md](xingchi-policy.md),
  [harness-identity-middleware.md](harness-identity-middleware.md).

## Workflow

- Every change: GitHub issue → branch from `main` → PR (`Closes #<n>`) → squash merge. Never
  commit directly to `main`.
- Commit trailer: `Co-Authored-By: Claude Code <noreply@…>` (same as the initial commit). PR body
  footer: `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
- Tests:

  ```
  node --test --test-force-exit --test-timeout=60000 test/plugin.test.mjs test/t3.test.mjs test/input-parts.test.mjs test/request-policy.test.mjs test/codex-home.test.mjs test/bridge.test.mjs test/leg-protocol.test.mjs test/node-transport.test.mjs
  ```

  208 tests, ~93 s. Run files explicitly — never bare `node --test` (it would pick up the fake
  fixture `.mjs` files). `npm run check` runs `node --check index.mjs`.
- Options: `magpie plugin options <spec> '<json>'` — never hand-edit `plugins.json`.

## Docs map

| File | Contents |
|---|---|
| [architecture.md](architecture.md) | Internals: module map, request routing, T3/T2 transports, leg protocol, loopback proxy, error mapping, retry config, identity strip, catalog, concurrency, tests |
| [xingchi-policy.md](xingchi-policy.md) | The xingchi notice, what is banned/allowed, live-verification status, re-enable checklist, Magpie discovery |
| [codex-cli-reference.md](codex-cli-reference.md) | Codex CLI 0.180.0 reference: `exec --json` events, flags, auth store, model catalog, app-server + `dynamicTools`, measured error strings |
| [magpie-plugin-contract.md](magpie-plugin-contract.md) | Magpie provider-plugin contract cheat sheet: entry, factory, config, auth, loader/fetch, sign-in state, manifest |
| [harness-identity-middleware.md](harness-identity-middleware.md) | What codex puts on the wire, what can and cannot be overridden, identity strategies, the policy change |
| [cli-bridge-guide.md](cli-bridge-guide.md) | Design guide for vendor-CLI-as-provider bridges (portable pattern first, Magpie mechanism second) |
| [prior-art.md](prior-art.md) | Survey of comparable bridges; full per-target reports in [prior-art/](prior-art/) |
| [xingchi-live-verification-2026-12-26.md](xingchi-live-verification-2026-12-26.md) | Historical live test record (pre-rewrite v0.3.0): 100-turn boundary, account suspension warning, host contract bugs |
| [plans/T3-APPSERVER-SPEC.md](plans/T3-APPSERVER-SPEC.md) | Historical T3 build spec (2026-12-26, pre-rewrite) |
| [evidence/](evidence/) | Evidence layer: `fact-*` fact sheets and wire captures, captured CLI outputs, bundled model catalog, and [xingchi-tls-gate-2027-01-01.md](evidence/xingchi-tls-gate-2027-01-01.md) (403 gate root cause, timeline, approved 2-request live A/B) |

## Known gaps / next steps

- v0.2.0 is not live-tested or deployed
  (see [xingchi-policy.md](xingchi-policy.md)).
- The Node relay transport needs a Node ≥ 22 executable on the Magpie host (`XINGCHI_NODE` or
  `node` on PATH). The child runs with an allowlisted env, so proxy env vars (`HTTPS_PROXY`, …)
  do not reach it: the relay hop connects directly and a Magpie per-provider proxy is not
  applied to it.
- Identity strip residual misses (different phrasings): `You are powered by the model named …`,
  `Your name is Junie.`, `<identity>` blocks, `You are Roo, …` (3 of 114 non-Codex prompts keep
  identity in the head of the 126-prompt corpus).
- `magpie.icon` is not set in `package.json` (card shows the puzzle piece).
- Issue #5 (multiple providers / upstreams) is open research.
