# Documentation

Context for working on this plugin. The user-facing overview (features, options, install) is the
[repository README](../README.md). Everything here is written so a fresh session or another agent
can continue the work without the original research workspace.

## Status (2026-12-28, `main` at `0738b3e`)

- Plugin **v0.1.0** — clean rewrite of the earlier 0.4.x–0.5.x line.
- **152 offline tests** pass (fake `codex` fixtures + 127.0.0.1 mocks; no network).
- **Not deployed or live-tested**: the 2026-12-26 live pass was on the pre-rewrite v0.3.0 build;
  the VPS `magpie` container still runs the pre-rewrite v0.5.3 build and the `xingchi` /
  `xingchi-codex` providers were never turned on.
- Open issue: #5 — research: supporting multiple providers / upstreams.
- Discovery: GitHub topics `magpie-plugin`, `magpie`, `opencode-plugin`, `opencode`, `codex-cli`,
  `codex`, `xingchi`, `llm-provider` → listed in Magpie Plugins → Discover → Unofficial, on GitHub.

## Hard constraints — read first

Official xingchi notice (2026-12-25):

> **"Codex ONLY—ALL other harnesses BANNED! NO magpie/routing, ONLY CCswitch on Codex config!
> Header spoofing = fatal ban, don't cry. Still works? STFU!"**

- Never spoof, rewrite or drop codex's identity headers; the loopback proxy only rewrites
  whitelisted body fields.
- No synthetic or stress traffic to xingchi; all verification is offline.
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
  node --test --test-force-exit --test-timeout=60000 test/plugin.test.mjs test/t3.test.mjs test/input-parts.test.mjs test/request-policy.test.mjs test/codex-home.test.mjs test/bridge.test.mjs test/leg-protocol.test.mjs
  ```

  152 tests, ~73 s. Run files explicitly — never bare `node --test` (it would pick up the fake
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
| [evidence/](evidence/) | Evidence layer: `fact-*` fact sheets and wire captures, captured CLI outputs, bundled model catalog |

## Known gaps / next steps

- v0.1.0 is not live-tested or deployed (see [xingchi-policy.md](xingchi-policy.md)).
- Identity strip residual misses (different phrasings): `You are powered by the model named …`,
  `Your name is Junie.`, `<identity>` blocks, `You are Roo, …` (3 of 114 non-Codex prompts keep
  identity in the head of the 126-prompt corpus).
- `magpie.icon` is not set in `package.json` (card shows the puzzle piece).
- `stream_max_retries = 4` is a constant in `lib/codex-home.mjs`, not an option.
- Issue #5 (multiple providers / upstreams) is open research.
