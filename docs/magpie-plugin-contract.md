# Magpie provider-plugin contract — cheat sheet

Curated for writing the `codex-cli` plugin. Full evidence with citations:
[evidence/fact-magpie-contract.md](evidence/fact-magpie-contract.md) (from the saved
usemagpie.ai/docs/plugins text + the birdman reference plugin). Magpie observed here: v0.1.6446,
plugin host under Bun.

## Entry & exports

Lookup order: `exports["./server"]` → `main` → `exports["."]`/string exports → `index.*`.
A path to a single file loads that file. **Every exported function is invoked as a plugin** —
the Magpie entry exports exactly the plugin function (+ `export const _internal = {...}` for
tests; helpers live in `lib/*.mjs`). Multiple exported plugin functions = multiple providers
from one package.

```jsonc
// package.json essentials
{ "type": "module", "main": "./index.mjs",
  "files": ["index.mjs","lib","README.md","LICENSE"],
  "keywords": ["magpie","magpie-plugin","opencode","opencode-plugin","codex"],
  "engines": { "node": ">=22" },
  "scripts": { "test": "node --test", "check": "node --check index.mjs" },
  "magpie": {
    "name": "Codex CLI",
    "summary": { "en": "…", "zh": "…" },
    "maxConcurrency": 2,
    "options": { "binary": "", "codexHome": "", "timeoutSeconds": 600 }
    // NO localFolder (see manifest table)
  } }
```

## Factory

```js
export async function CodexCliPlugin(input, options) {
  // input:   { client, directory, worktree, project, serverUrl, $, magpie? }
  // options: plugins.json entry "options" object (set via `magpie plugin options <spec> '<json>'`).
  //   READ THIS FIRST (verified on v0.1.6446 host-*.js, Bun 1.5.0):
  //   - Magpie's host does NOT seed `options` from package.json `magpie.options`; only what the
  //     user/CLI saved into plugins.json `options` arrives here. Restart/reload after changing
  //     non-switch options (module is loaded once per plugin host).
  //   - input.magpie.option(provider, key) is a BOOLEAN SWITCH reader: optionValue(p,k) returns
  //     `optionValues(p)[k] === true`, so it returns `false` for EVERY key not declared as a
  //     switch in `auth.options` — including string/number keys like `binary` or `gateMs`.
  //     `magpie.options()` also coerces non-boolean values to `default` (false).
  //   - Therefore ALWAYS read `options[key]` (2nd factory arg) FIRST; only fall back to
  //     `magpie.option` for keys explicitly declared as boolean switches in `auth.options`
  //     (which is why T3 here was turned on via `plugins.json` `t3: "true"`, not `auth.options`).
  //   - On `models`, tool support is `model.tool_call` (mapped by host to `capabilities.toolcall`).
  //     `tools` requests are gated by the gateway on that flag — setting it from the `t3` option
  //     at module-load time works, and refreshing it in `config()` / `provider.models` avoids
  //     stale `tool_call:false` cached in provider model lists.
  return {
    config(cfg) { … },            // declare provider + models
    auth: { provider, methods, loader, usage?, refresh?, refreshLead?, checkin?,
            action?, icon?, keysUrl?, maxConcurrency?, options? },
    provider: { id, models(provider, { auth, signal }) },
    "chat.headers"(input, output) { … },  // optional
  }
}
```

Provider-id collision → plugin becomes `<id>-plugin` (built-in subscription providers like
`codex` win). `magpie plugin use <name> <id>` picks between two plugins on one id.

## config — wire choice

`npm` decides the request body Magpie sends to your `fetch`:

| `npm` | Wire | Path suffix |
|---|---|---|
| `@ai-sdk/anthropic` | Anthropic Messages | `/messages` |
| `@ai-sdk/openai` / `@ai-sdk/azure` | OpenAI Responses | `/responses` |
| `@ai-sdk/google` | Gemini generateContent SSE | `/models/<id>:streamGenerateContent?alt=sse` |
| anything else (e.g. `@ai-sdk/openai-compatible`) | **Chat Completions** | `/chat/completions` |

Merge-preserve pattern (birdman): `cfg.provider[ID] = { ...prev, name, npm: prev.npm || CHAT,
models: prev.models?.length ? prev.models : PLACEHOLDER }`. Base URL precedence: loader
`baseURL` → model `provider.api` → provider `api` → SDK default. Model fields: `name`, `id`,
`limit{context,output}`, `reasoning`, `tool_call`, `modalities`, `cost`, `variants`,
`disabled`, plus Magpie-only `free:true`, `rate`, `tag` (≤16 chars), `serviceTiers`.

## auth.methods

- **`type:"api"`**: `prompts` (`text` | `password` (Magpie-only, masked) | `select`),
  optional `authorize(inputs)` → `{type:"success", key, metadata?, accountId?}` or
  `{type:"failed", error}` (≤500 chars shown). Without `authorize` the key is saved as-is.
- **`type:"oauth"`**: `authorize(inputs, {signal})` → `{url, instructions, method:"auto"|"code",
  callback(code?, {signal}), cancel?}`. `url:""` + `method:"auto"` = no browser round (the
  CLI-reuse trick). Callback success **with `refresh`/`access`/`expires`** saves an oauth
  sign-in; success **with `key`** saves an api sign-in. Extra fields (incl. `accountId`) are
  kept on the record.
- Account naming precedence: `accountId` → `metadata.email` → `email`. Re-sign-in replaces the
  account with the same `accountId`; otherwise creates a new one (multi-account = multi-login).
- Every hook runs **in account scope** (`getAuth()` returns that account). Per-account state
  lives on the auth record, never a module map. `client.auth.set({path:{id}}, body)`
  **replaces** the record (write back `{...auth, metadata:{...}}`);
  `client.auth.lock({path:{id}}, fn)` for single-use refresh tokens (older hosts may skip
  `fn` — detect).

## loader & fetch

`loader(getAuth, provider)` → `{ baseURL, apiKey, headers?, fetch(input, init) }`, runs once
per sign-in (+ on sign-in change). Header assembly order into `init.headers`: saved key
header → loader `headers` → gateway headers → `chat.headers`. `init.body` is a JSON string in
the wire shape (`model` = API id, `stream` as requested); `init.signal` aborts. Return any
`Response`; status/headers/body stream through. **When synthesizing a body: delete
`content-length` and `content-encoding`.**

## Sign-in state contract (the important part)

- Default: **401 marks the account; 2xx clears the mark.**
- Explicit override, on any response: header **`X-Magpie-Sign-In: expired | kept | renewed`**
  (Magpie strips it before forwarding). `expired` = refuse the sign-in whatever the status;
  `kept` = leave account untouched (e.g. a 401 that's really "model not served");
  `renewed` = clear the mark.
- Or **throw `Object.assign(new Error(msg), { signIn: "expired" })`** from `fetch` /
  `provider.models` / `auth.refresh`.
- A 401 *without* header whose body only complains about the model (`model_not_found`,
  "model … not available") is treated as `kept`; mention of token/key still marks.
- "Model not allowed" → answer **403/404** (never 401) so the account isn't marked.
- 5xx / 429 → failover to next account/model (429 honors `Retry-After`).

## provider.models

`provider.models(provider, {auth, signal})` — once per account, in its scope, through its
proxy. Return a **map keyed by model id** (spread/merge `provider.models` to preserve user
edits). If the vendor can't be reached: return `provider.models` unchanged, throw, or return
your fallback **marked** `list[Symbol.for("magpie.fellBack")] = true` (+
`Symbol.for("magpie.fellBackWhy")` = actionable sentence, keep the mark `true` for older
hosts). Sign-in actually dead → throw with `signIn:"expired"` instead.

## auth.usage / refresh / checkin / action (optional)

- `usage(getAuth, provider)` → `{plan, user, balance, error, signIn, windows:[{name, used,
  amount, limit, unit, resetsAt, span, display, family, pool, free, balance, aside, ...}],
  resets, actions}`. Times: ISO or epoch (s or ms). **Never send `used:0` for unknown.**
  `used` 0–100 %; with `amount/limit` those drive it. Failure → return `{error, windows:[]}`,
  don't throw. Feeds Providers page, `magpie quota`, `GET /v1/magpie/quotas`, routing weights.
- `refresh(getAuth, provider)` + `refreshLead` (ms, default 5 min) — **Magpie ≥0.1.684**.
  Runs before loader/models/usage/request when `expires` within lead; returned fields are
  **merged** (unlike `client.auth.set`); `expires:0` never renews; `signIn:"expired"` marks +
  stops retries, other errors retry in 30 s.
- `checkin(getAuth, provider)` — once per Beijing day when enabled;
  `{outcome:"claimed|done|ineligible|inactive|captcha|action_required|failed", credit?,
  streak?, message?≤300, until?}`. Never solve captchas; don't self-schedule.
- `action(getAuth, provider, {id, signal})` — usage-card buttons named by `usage.actions`
  (host ≥v0.1.5169; gate on `input.magpie?.cardActions`).
- `input.magpie.option(provider, key)` reads switches (`auth.options` declares them;
  settings `pluginOptions.<id>.<switch>`). **Read live at hook time** — the factory is not
  guaranteed to re-run on toggle.

## Manifest fields (package.json `magpie`)

`name` ≤80B; `summary` ≤300B/lang; `maxConcurrency` int 1–1000 (per account;
`auth.maxConcurrency` overrides per provider); `options` editor defaults; `icon` https/data
URI ≤1 MB; `panels` ≤8 `{slot:"agents|usage|settings|provider", file, title}`;
`privacyModels`; **`providers.<id>.localFolder: true`** = provider works on files on the
Magpie host → only answers agents connected directly on that machine (remote/proxied requests
go to other group members or error). **Our bridge must NOT set it** — the VPS gateway serves
remote clients.

## Input helpers

`input.$` Bun shell (spawning OK), `input.client.app.log`, `input.client.tui.showToast`,
`input.client.auth.set/remove/lock`, `input.magpie.load/tag/usage`, `input.directory` /
`input.worktree` = Magpie config folder (NOT a workspace), `input.caller {agent,name,via}` and
`x-magpie-caller-*` + `x-magpie-session` headers at `fetch` (Magpie strips before vendor).

## Sandbox & deploy workflow (VPS)

CLI: `ssh vps 'docker exec magpie magpie <cmd>'`. Volume `/home/npg/magpie/data` →
`/config`. Never hand-edit `providers.json`/`logins.json`/`plugin-auth.json`.
`magpie plugin list --json` / `magpie providers` first (reuse check). Deploy: sources under
`/config/magpie/plugin-src/<id>` (`plugin add <path>` references **in place**; /tmp paths
break), backup `providers.json plugin-auth.json settings.json plugins.json` first, then
`magpie plugin add …`, `magpie plugin login <id>`, `magpie provider listed <id> no`
(group-only), verify `magpie plugin --json`, `magpie provider test <id> [model]`.
Removing a plugin leaves its sign-in behind (`plugin logout` before `plugin rm`). App toggle
off/on reloads folder edits; one host process runs all enabled plugins (stdout → host log).

## Testing hooks locally

`node --test` against `_internal` with a **fake codex CLI script** (same JSONL framing;
scenario knobs via env). Magpie sandbox recipe: temp HOME/XDG dirs + `MAGPIE_ADDR=127.0.0.1:<port>`
→ `plugin add`/`plugin login`/`provider test`/`quota` — never against the live config volume.
