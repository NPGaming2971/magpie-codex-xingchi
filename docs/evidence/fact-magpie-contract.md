# Magpie plugin host contract — provider-plugin fact sheet

Scope: writing a Magpie **provider plugin** (sign-in, model list, request path, usage/check-in, optional vendor-CLI bridge). Evidence is limited to the files below; exact version gaps are called out. Abbreviations: `PS` = `projects/magpie-free-provider-plugins/docs/plugin-structure.md`, `IN` = `.../docs/instructions.md`, `DOC` = `tmp/codex-cli-inspect/docs-plugins.txt`, `BP` = `.../birdman/package.json`, `BI` = `.../birdman/index.mjs`, `H` = `.../docs/HANDOFF-CODEX-CLI.md`, `AG` = `.../AGENTS.md`.

## 1. Package, entry lookup, exports

A plugin is an **npm package, git repository, or folder** whose entry module exports an **async function in OpenCode's v1 plugin shape**; Magpie turns it into a provider agents reach as `<provider-id>/<model>` (`PS:19-21`, `DOC:57`).

| Lookup order (first match wins) | Location |
|---|---|
| 1 | `exports["./server"]` in `package.json` |
| 2 | `main` |
| 3 | `exports["."]`, or `exports` when it is a string |
| 4 | `index.ts`, `index.tsx`, `index.js`, `index.mjs`, `index.cjs` |

A path to a single file loads that file (`PS:53-60`, `IN:51`, `DOC:174-177`).

**Export rules** (`PS:41-49`, `DOC:178-188`):

- `export default { id, server }` → `server` is the plugin (OpenCode v1).
- Otherwise **every function the module exports is called as a plugin**, as is every exported `{ server }` object.
- Therefore do **not** export helper functions from the entry file; expose test helpers on an object: `export const _internal = { ... }`.
- Multiple exported plugin functions = one package offering several providers (e.g. magpie-newapi's `NewapiPlugin`, `NewapiSite1..6`; Xingchi's `XingchiPlugin`).
- Alternative AnyRouter shape: `export default { id: "opencode-anyrouter-auth", server: plugin }` (`PS:36-38`).

Typical layout: `package.json`, `index.mjs` (or `index.ts`; Bun runs TS directly), `README.md`, `LICENSE`, `test/`, optional `panel/`; if shipping a panel, include it in `files` (`IN:195-197`, `BP:8,22-24`). `package.json` example fields: `"type":"module"`, `main`, `exports`, `files`, keywords such as `["opencode","opencode-plugin","magpie","magpie-plugin","<vendor>"]`, license, and the `magpie` manifest (`DOC:70-80`, `BP:1-26`). OpenCode ignores the `magpie` object, so it is safe in an OpenCode plugin (`DOC:190`).

**Runtime loading:** Magpie downloads Bun on first plugin add; npm packages install with `bun add` and **install scripts are not run**; git specs use Bun (`github:owner/repo[#ref]`, `git+https://…`, `owner/repo`); a folder/file is loaded in place (`DOC:151-157`, `PS:88-93`). One host process holds all enabled plugins; Magpie and host exchange JSON lines over stdin/stdout; plugin `console.log`/stdout is sent to stderr and logged as `plugin: …` (`DOC:152`, `PS:89-90`). Adding/removing/updating/toggling restarts the host; each terminal `magpie` command starts its own host; in the app, toggle the plugin off/on to load edits (`DOC:158`, `PS:94-96`). Host protocol: Magpie writes `{id, method, params}` per line, host replies `{id, result}` or `{id, error:{message}}`; methods include `init`, `providers`, `prompt`, `validate`, `authorize`, `callback`, `apiKey`, `load`, `fetch`, `usage`, `check`, `import`, `take`, `signOut`, `reload`; `fetch` streams `head`, `chunk`, `result`; host events include `log`, `toast`, `auth`, `signIn` (`DOC:864-875`).

## 2. Factory signature and hook surface

```ts
async (input, options) => hooks
// input: { client, project, directory, worktree, serverUrl, $, experimental_workspace, magpie? }
// options: the entry's "options" in plugins.json, else undefined
// hooks: { config?, auth?, provider?, "chat.headers"? }
```

`options` is the entry's `options` in `plugins.json`, matching OpenCode's `["name", {...}]` (`PS:64-69`, `DOC:183-187`).

| Hook | Purpose |
|---|---|
| `config(cfg)` | Declare provider and default models |
| `auth` | `provider`, `methods`, `loader`, `usage`, `refresh`, `refreshLead`, `checkin`, `action`, `icon`, `keysUrl`, `maxConcurrency`, `options` |
| `provider` | `{ id, models(provider, { auth, signal }) }` — per-account model list |
| `"chat.headers"` | `async (input, output)` per-request headers |

Provider path calls only `config`, `auth` (methods, loader, usage, refresh, checkin, action), `provider.models`, and `chat.headers`; other OpenCode hooks (`event`, `chat.params`, …) are not called (`PS:81-84`, `DOC:563`). `DOC:693-718` separately documents **tools** using OpenCode's `tool` hook exposed at `/mcp/magpie/tools`; treat that as a separate opt-in plugin kind, not a provider hook.

`input` fields Magpie provides (`DOC:547-562`): `client.auth.set`/`.remove` (account in scope), `client.auth.lock({path:{id}}, fn)` (renewal lock; `fn(stored)`; older Magpie answers `{data:undefined}` without running `fn`), `client.app.log` (`plugin [level]: [service] message`), `client.tui.showToast` (logged), `client.config.get` (config after all config hooks), any other `client.*` → `{data:undefined}`; `directory`/`worktree` = Magpie config folder; `project = {id:"magpie", worktree}`; `$` = Bun shell; `serverUrl` placeholder. Magpie additions: `magpie.option(provider,key)`, `magpie.options`, `magpie.load(provider,loads,{account?})` (0–100+, 5-minute freshness), `magpie.tag(provider,tags)` (≤16 chars), `magpie.cardActions`, `magpie.checkinActionRequired` (`PS:71-79`, `DOC:522-546,560-562`).

## 3. `config(cfg)` — provider/model declaration and merge

```js
config: async (cfg) => {
  cfg.provider ??= {}
  cfg.provider["acme"] ??= {
    name: "Acme",
    npm: "@ai-sdk/openai-compatible",
    api: "https://api.acme.example/v1",
    models: {
      "acme-large": { name: "Acme Large", id: "acme-large-2026-09",
        limit: { context: 400000, output: 64000 }, reasoning: true, tool_call: true,
        modalities: { input: ["text", "image"] },
        cost: { input: 3, output: 15, cache_read: 0.3 }, variants: { low: {}, high: {} } },
    },
  }
}
```

Use `??=` so a provider the user configured in `plugins.json` is not overwritten (`DOC:201-222`, `PS:155-175`). If `models.dev` lists the provider id, Magpie starts from its entry; otherwise declare it in `config` (`PS:202-203`). Model fields: `name`, `id`, `limit{context,input?,output}`, `reasoning`, `tool_call`, `modalities`, `cost{input,output,cache_read}`, `variants`, `provider:{npm,api}`, `headers`, `options`, `disabled:true`; `status:"deprecated"` hides a model (`DOC:209-223,267-274`, `PS:178-180`). Magpie-only model fields: `free:true` (only this flag makes a model free), `rate` (number or `"x0.5"`; `0` is not free), `rateWas`, `tag` (≤16 chars), `serviceTiers:["priority",…]` (`DOC:275-281`, `PS:182-183`). Provider extras: `searches:true` (hosted web search), `searchTool:true` (per model), `passthrough:true` (forward agent request bytes/headers), `decide:true` + `decides:true` (System One classifier) (`DOC:226-240`, `PS:185-187`).

**Merge semantics:** `??=` is the documented safe form. A local example preserves prior fields and supplies fallbacks instead of replacing the provider:

```js
const previous = config.provider[ID] ?? {}
config.provider[ID] = { ...previous, name: NAME, npm: previous.npm || CHAT,
  models: Object.keys(previous.models ?? {}).length ? previous.models : { /* placeholder */ } }
```

(`BI:976-979`). If the provider `api` matches a known vendor preset host (e.g. Mistral, DeepSeek, OpenRouter), Magpie shapes requests as that vendor before they reach `fetch`; localhost/private hosts get no preset handling (`DOC:224-225`). Provider ids: agents use `<auth.provider>/<model>`; if taken by a built-in subscription, preset (`openai`, `anthropic`, `google`, …), or `magpie`, the plugin becomes `<id>-plugin`; two plugins on one id → chosen one, else last added, except third-party never displaces a community plugin; `magpie plugin use <name> <id>` picks (`PS:460-468`, `DOC:564-568`).

## 4. `npm` → wire API mapping

| `npm` value | API | Path after base |
|---|---|---|
| `@ai-sdk/anthropic`, `@ai-sdk/google-vertex/anthropic` | Anthropic Messages | `/messages` |
| `@ai-sdk/openai`, `@ai-sdk/azure` | OpenAI Responses | `/responses` |
| `@ai-sdk/google` | Gemini | `/models/<id>:streamGenerateContent?alt=sse` |
| `@ai-sdk/github-copilot` | Responses for GPT-5+ (not `gpt-5-mini`), chat for rest | `/responses` or `/chat/completions` |
| anything else (`@ai-sdk/openai-compatible`, `xai`, `groq`, `deepseek`, …) | Chat Completions | `/chat/completions` |

Base URL precedence: loader `baseURL` → model `provider.api` → provider `api` → AI SDK default (`DOC:242-254`, `PS:189-200`). Body `model` is the model's API id (`id` else key); `stream` is what the agent asked for (`DOC:254,384`).

## 5. Sign-in methods (`auth.methods`)

`auth.methods` is an array of methods shown as buttons; CLI `magpie plugin login <id> [<method>]` asks which method (1, 2, …) when several exist (`PS:220-221`, `IN:94`, `DOC:291`).

**`type:"api"`** (`PS:223-233`, `DOC:292-299`):

```js
{ type: "api", label: "Acme API key", placeholder: "acme-…" }
// with validation/exchange:
async authorize(inputs) { return { type: "success", key, metadata? } } // or { type:"failed", error? }
```

Without `authorize`, the key is saved as-is as `{type:"api", key, metadata?}`; prompt answers go to `metadata`. `label` titles the field (a bare "API key" becomes "Acme API key"); `placeholder` is a hint. `auth.keysUrl` or provider `keysUrl` is an `http`/`https` URL linked as "Get a key ↗"; Magpie confirms host and full URL, and does not show a link for a URL with a user-name component or another scheme (`DOC:294-297`). With `prompts` + `authorize`, include an explicit `apiKey` password prompt so the key is kept, and return `key` + `metadata`; `magpie plugin --json` then shows `keyAsked: true` (`IN:91-93,246-247`; Birdman example `BI:992-1007`).

**`type:"oauth"`** (`PS:235-263`, `DOC:300-326`):

```js
{ type: "oauth", label: "Sign in with Acme", prompts: [/* optional */],
  async authorize(inputs, { signal }) {
    return { url: "https://…", instructions: "Enter the code …", method: "auto", // or "code"
      async callback(code, { signal }) {
        return { type: "success", refresh, access, expires: Date.now() + t.expires_in * 1000,
                 accountId: t.email } // plus any extra fields, e.g. enterpriseUrl
      } }
  } }
```

- `url` is opened; `instructions` shown; `method:"auto"` means `callback()` resolves itself; `"code"` means `callback(code)` receives the pasted code.
- Success with `refresh` saves `{type:"oauth", refresh, access, expires, …}` and keeps every extra field returned (`accountId`, `enterpriseUrl`, custom). Success with `key` saves an API key. Failure is `{type:"failed", error:"…"}`; `error` is shown, ≤500 chars. `provider:"other-id"` on the result saves the sign-in to another provider (`PS:257-260`, `DOC:320-324`).
- To fail before a callback, throw or return `{type:"failed", error}` with no `callback`. Cancel/timeout aborts `authorize`/`callback` via `{signal}`; late callback results/fetches are dropped (`DOC:324-325`).
- `inputs` is passed only for methods with `prompts`; without prompts it is `undefined` (OpenCode TUI behavior) or `{}` from CLI (`PS:263`, `DOC:326`).

**Prompts** (asked in order before `authorize`, each only when its condition holds): `text`, `select` (`options:[{label,value,hint?}]`), and Magpie's own `password` (masked field, no terminal echo; use for tokens/PATs; OpenCode only knows `text`/`select`); optional `key`, `message`, `placeholder`, `when:{key,op,value}` or `condition:(inputs)=>boolean`, `validate:(v)=>undefined|"error"` (`PS:265-278`, `DOC:327-337`).

**Accounts:** first account is stored under the provider id; others under `id#xxxxxx`. Name precedence: `accountId` → `metadata.email` → `email`; save an email where available. Re-sign-in replaces an existing account when both have the same `accountId` (and same `uid` if both have one); without an id, the same secret matches; otherwise a new account is created (`PS:280-285`, `DOC:338-341`). Every hook runs in that account's scope: `getAuth()` returns it; `client.auth.set({path:{id:"acme"}, body})` saves to it; keep per-account state on the auth object, never a module-level map keyed by provider (`DOC:342-345`). `client.auth.set` **replaces** the whole sign-in; write back `{...auth, metadata:{...}}`. For single-use refresh tokens use `client.auth.lock({path:{id}}, fn)` (`IN:44-46,102-103`, `DOC:346,551`).

## 6. Other `auth.*` hooks and fields

`auth` shape: `{ provider, methods, loader, usage?, refresh?, refreshLead?, checkin?, action?, icon?, keysUrl?, maxConcurrency?, options? }` (`DOC:291`, `PS:132-142`). `auth.cli` is **not documented in the provided sources**; verify it against the target Magpie release before use.

### `auth.usage(getAuth, provider)`

Runs in account scope; shown in Providers, `magpie quota`, and `GET /v1/magpie/quotas`. Every field is optional (`PS:352-399`, `DOC:429-465`):

```js
{ plan: "Pro", user: "<email>", until: "2026-11-01T00:00:00Z", renew: "auto", // or "off"
  balance: "$12.40", error: "", signIn: "kept", // values like X-Magpie-Sign-In
  windows: [{ name: "5 hours", used: 37, resetsAt: "…", resetSecs: 3600, span: 18000,
    startsAt: "…", display: "370 / 1000 credits", amount: 370, limit: 1000, unit: "credits",
    model: "opus", models: [], notModels: [], family: "Gemini", pool: "Gemini",
    aside: false, runsOutAt: "…", runsOut: 120, outlasts: 80, free: false,
    balance: 6291, balanceText: "6,291", marker: 28.2 }],
  resets: { count: 2, until: "…", byWindow: false, fiveHour: 1, weekly: 1 },
  actions: [{ id: "use-reset", label: "Use a banked reset", confirm: "…" }] }
```

Times are ISO strings or epoch numbers (seconds or milliseconds). Omit `used` when unknown — **never send 0 for unknown**; with `amount`/`limit` the share is theirs; with only `display`, routing ignores it; an account whose windows all say nothing is weighed as never read, not "most left" (`DOC:462-463`). `aside:true` is shown but routing never reads it and it never stops the account; `free:true` marks remaining quota as free; `marker` (0–100) is drawn only. A window with `balance` is a prepaid wallet: routing prefers more left, 0 = used up; send `balanceText` for wording; do not put the only figure in `display` (`PS:389-398`, `DOC:463-465`). `family`/`pool` group allowance; a pool's own windows replace its models' on the card. On failure return `{error, windows: []}` or `{user}` rather than throwing (`IN:108`, `PS:558-559`).

### `auth.refresh` / `auth.refreshLead`

Magpie-only; added from **Magpie 0.1.684** (OpenCode and older Magpie ignore it) (`DOC:347-348`). `refreshLead` is ms before expiry, default `5*60*1000` (5 min). Runs for an **OAuth** account whose `expires` is within `refreshLead`, before `loader`, `provider.models`, `auth.usage`, or a request; `expires` 0/none is never renewed. Once at a time: concurrent requests wait up to 15 s; a longer renewal is still saved when it ends. Returned fields are **merged** over the old account (unlike `client.auth.set`), and the account mark is cleared; return nothing if nothing to renew. On failure the account stays as-is and the request continues with the old token; `signIn:"expired"` marks the account and stops retries; any other error retries after 30 s (`PS:328-348`, `DOC:349-368`). Without the hook, renew inside `fetch` and save the whole object; use `client.auth.lock` for single-use refresh tokens (`DOC:346,368`).

### `auth.checkin(getAuth, provider)`

Magpie-only; runs for each signed-in account **once per Beijing day** while check-in is on for the provider, in account scope. Result: `{outcome, credit?, streak?, message?, until?}`; `message` plain text ≤300 chars; hook throw/unknown outcome → `failed` (`PS:402-431`, `DOC:466-487`).

| `outcome` | Meaning |
|---|---|
| `claimed` | Checked in now; `credit` is what it gave |
| `done` | Already checked in today; a 2xx with nothing left is `done`, not `failed` |
| `ineligible` | Account cannot take part |
| `inactive` | No check-in is running |
| `captcha` | Vendor asks for captcha — never solve it; say where/by when in `message` |
| `action_required` | Only the user can finish on vendor page; answer only when `magpie?.checkinActionRequired` is true, else `inactive` with same message (older Magpie reads it as `failed`) |
| `failed` | Did not work; Magpie retries later that day |

`until` (ISO time) is used by some plugins but absent from the outcome table (`PS:416-417`, `IN:109-120`): a `done`/`claimed`/`inactive`/`ineligible` answer is settled for the Beijing day until `until`, then re-asked; `inactive` + future `until` is the pending state; on `failed`, a later `until` holds retries until then (max 24 h), else retry after 30 min. Do **not** add your own scheduling loop. Daily run is enabled per provider in `settings.json` `pluginCheckins` (web UI or `POST /api/settings/plugin-checkin {"provider","on"}`) (`IN:109-120`).

### `auth.action(getAuth, provider, {id, signal})`

Magpie-only usage-card buttons. `auth.usage` names `actions:[{id,label,labels?,confirm?,confirms?}]`; `id` ≤40 chars `[a-z0-9_-]`; `label` ≤40; `labels`/`confirms` by language (`zh`, `zh-TW`, `ja`, `de`; `zh-TW` falls back to `zh`); `confirm` ≤300. `action` runs on click only, account scope, returns `{message?, messages?, url?}`; `messages` localized else `message` ≤300 else "Done"; an `https://` URL opens in browser, others dropped; throws → failed with message; card is re-read afterward. Magpie keeps first 4 valid actions, drops duplicate ids, keeps them only when plugin has `auth.action`, runs only an id named by the last usage reading; card from another computer or kept from a failed reading shows none; older than **v0.1.5169** shows none and never calls `auth.action` — check `magpie?.cardActions` (`PS:435-443`, `DOC:488-521`).

### `auth.options`, `auth.icon`, `auth.maxConcurrency`, `auth.keysUrl`

- `auth.options`: array of switch descriptors `{key,label,description,confirm?,default}`; read at runtime with `input.magpie?.option?.(PROVIDER, key)`; shown in the editor's "Plugin options" (`PS:518-521`). Birdman adds observed fields `placement:"top"`, `labels:{zh}`, `descriptions:{zh}`, `default:false` (`BI:983-991`, `docs/birdman.md:17-18`).
- `auth.icon`: `https://` or `data:image/…` URL, ≤1 MB; overrides package `magpie.icon` for one provider; useful when one plugin signs in to several providers (`DOC:192,198`, `PS:123`).
- `auth.maxConcurrency`: overrides package `magpie.maxConcurrency` for one provider (`DOC:195,198`, `PS:123`).
- `auth.keysUrl`: see §5; provider-level `keysUrl` in `config` also works (`DOC:297`).

## 7. `auth.loader` and the request path

`loader(getAuth, provider)` runs once per account and again after its sign-in changes (`DOC:370`, `PS:294`).

| Return field | What Magpie does |
|---|---|
| `baseURL` | Where requests go; highest priority |
| `apiKey` | Sent per SDK: `x-api-key` (Anthropic), `x-goog-api-key` (Google), `Authorization: Bearer` otherwise; defaults to saved key for an API sign-in |
| `headers` | Added to every request |
| `fetch(input, init)` | Makes the request; without it Magpie's host uses standard `fetch` |

(`DOC:370-375`, `PS:294-303`). `fetch(input, init)` receives: full URL (`input`); `init.method` usually `POST`; headers in order **key header → loader `headers` → gateway request headers → `chat.headers` additions**; `init.body` as a JSON string in the model API's shape (bytes when not UTF-8 text), with `model` = API id and `stream` as asked; `init.signal` aborts when the agent gives up. Return a `Response`; status, headers, and body stream back chunk by chunk. If rewriting a streaming body, drop `content-length` and `content-encoding` (`DOC:376-386`, `PS:304-308`).

`"chat.headers"`: runs every request; `input.sessionID` is the stable conversation id across turns; example `if (input.model.providerID === "acme") output.headers["x-acme-session"] = input.sessionID`. `input.caller` is `{agent, name, via}`; `input.agent` stays `"build"` as in OpenCode, and OpenCode never sets `caller` (`DOC:391-400`). The same caller info reaches `fetch` as `x-magpie-caller-agent`, `x-magpie-caller-name`, `x-magpie-caller-via` (comma-separated, percent-encoded), plus `x-magpie-caller-elsewhere: 1` when the agent is not directly on this computer; Magpie strips these before the vendor (`DOC:401`, `PS:314-316`).

## 8. Sign-in state, errors, failover

By default a **401 marks** the account and a **success clears** the mark. Magpie removes the `X-Magpie-Sign-In` response header before forwarding (`DOC:419-424`, `PS:318-324`):

| `X-Magpie-Sign-In` | Meaning |
|---|---|
| `expired` | Sign-in refused, whatever the status (e.g. vendor 403/502) |
| `kept` | Leave account as is (a 401 about something else) |
| `renewed` | Sign-in renewed: clear mark, whatever the request met |

A 401 without the header whose body says only that the model isn't served (`"model … not available"`, `model_not_found`, `"模型不支持"`) and nothing about token/key/session/sign-in is read as `kept`; a 401 naming the model and also an invalid token still marks the account (`DOC:425`). From `fetch` or `provider.models`, throw an error carrying `signIn:"expired"` for the same effect (`DOC:426-428`, `PS:213-214,323`). In `auth.usage`, `signIn` accepts the same values, and an `error` saying to sign in again marks the account; a clean read clears it (`PS:324,384`, `DOC:459-462`). Non-2xx is the vendor's answer: rate limit or server error (5xx) fails over to the next account/model; a 401 marks the account; answer "model not allowed" with **403 or 404** and the vendor's words, not 401, so the account is not marked. A thrown error fails the request and failover moves on; answer in the API's own error shape where possible (`DOC:387-390`, `PS:310-312`).

## 9. `provider.models`

`provider.models(provider, { auth, signal })` is called **once per account**, in that account's scope and through its proxy; each account serves only the models it lists (`DOC:255-266`, `PS:205-207`). The provided sources show a **map keyed by model id**, not an array:

```js
return { "acme-large": { ...provider.models["acme-large"], name: "Acme Large" } }
```

(`DOC:258-265`, `PS:207-208`). Model shape is OpenCode's `Model`: `id`, `name`, `api:{id,url,npm}`, `limit:{context,input?,output}`, `capabilities:{reasoning,toolcall,attachment,input:{text,image,…}}`, `cost:{input,output,cache:{read,write}}`, `variants`, `release_date`, `status`; Magpie also reads `free`, `rate`, `rateWas`, `tag`, `serviceTiers` (`DOC:267-281`).

If the vendor cannot be reached, Magpie keeps the list it already had when the hook: returns `provider.models` unchanged; throws; or returns its own list marked with `list[Symbol.for("magpie.fellBack")] = true`. The editor shows why under the account's models: a thrown error's message, or beside the mark `list[Symbol.for("magpie.fellBackWhy")]` — a user-actionable sentence; keep the mark `true` beside it because older Magpie reads the mark alone (`DOC:283-288`, `PS:208-214`). If sign-in failed, throw an error with `signIn:"expired"` instead (`DOC:289`).

## 10. Options and `magpie` manifest

**Options:** `plugins.json` entries are `{"spec","off"?,"options"?}`; `options` is the plugin's second factory argument; `config` is the OpenCode config handed to plugins (`PS:102-106`, `DOC:168`). `package.json` `magpie.options` gives default option values the editor starts from (`PS:119`, `BP:19-21`); for middleware, docs add that the editor starts from them when none are set, but the plugin runs with no options until saved (`DOC:645`). Set/clear with `magpie plugin options <name> '<json>'`; `off` clears; a provider switch declared in `auth.options` is saved as that switch (settings `pluginOptions.<id>.<switch>`); `magpie.options.get()/set()` from a page/panel edits the same options, `set` at most once per second (`DOC:645,798-806`, `docs/birdman.md:17-22`).

Timing: provider switches are read via `input.magpie?.option?.(provider,key)` at hook time; Birdman reads its `flaresolverr` switch inside `flareOn()` on each request (`BI:959`, `docs/birdman.md:17-18`). Do **not** capture switch values at factory time; the docs do not promise a factory re-run on a provider-switch toggle. Plugin-level options are passed as the second factory argument; saving them through a panel restarted the host in this workspace (`AG:43-45`, `HANDOFF.md:30`), and docs say options changes reload the host for async gateway hooks (`DOC:611`).

| `magpie` field | Semantics |
|---|---|
| `name` | Display name on Installed row and sidebar tab when page has no title; for plugins the community list doesn't name (list name wins). One line, ≤80 bytes; never shown as reviewed or used to find by name; shown on GitHub/Unofficial card in place of repo name |
| `summary` | `{ "en": "…", "zh": "…" }`; card line under Discover → Unofficial/GitHub; window language (`zh-TW` reads `zh`), else English, else GitHub description. One line ≤300 bytes per language; own-words cards say "Its own words" |
| `maxConcurrency` | Per-account concurrent requests, whole number **1–1000**; user provider limit wins; `auth.maxConcurrency` overrides for one provider |
| `options` | Default option values editor starts from; example Birdman `{"flaresolverrUrl":"http://flaresolverr:8191"}` |
| `icon` | `https://` or `data:image/…` URI, ≤1 MB; card/Installed row and provider default; `auth.icon` overrides per provider |
| `panels` | Array (max **8**) of `{slot,file,title,titles?}`; see below |
| `providers.<id>.localFolder` | `true` for a provider that works in a folder on the computer Magpie runs on, e.g. one that runs the vendor's CLI there. It then **only answers agents connected directly to Magpie on that computer**; a request from another computer or through a proxy goes to the group's other members, and with no other member gets an error saying why. Omit when the provider works from the request alone |
| `privacyModels` | Local masking-model launcher: `{command,args}` speaks `pf-serve` protocol on stdin/stdout, started with `args` + picked model path from plugin folder; options `models:[{id,name,path,revision?,minScore?}]`; id `[a-z0-9_-]`, absolute path, `minScore` 0.5 to <1; a plugin that is only this starts no host |

`DOC:189-198`, `BP:13-25`. Other manifest keys: `hooks` (async gateway request hooks), `middleware`, `gateway`, `agent`, `page`, `permissions` (`DOC:606-611,648,720,772-800,864`).

**Panels** (`DOC:816-836`): a small page in the plugin folder with the same bridge, reads, options, and sandbox as a page; sits in a card under a heading with its title, as tall as it draws. `slot` is `agents` (end of Agents page), `usage` (end of Usage Overview), `settings` (a Plugins tab in Settings, only while a plugin has one), or `provider` (provider editor of each provider the plugin gives, or every saved provider if none, as a row before Advanced; context `{provider:{id,name}}`). A panel's height follows its `<html>` up to 2400 px — let it size itself, don't fix `html`/`body` height. A panel that throws or doesn't answer in 10 s shows `{name} stopped working` with Try again in place, while surrounding page/panels continue. Example: `{ "slot":"provider", "title":"FlareSolverr", "file":"panel/flaresolverr.html" }` (`BP:22-24`); ship `panel` in `files`.

## 11. Host runtime, container paths, deployment

**Bun version:** none of the supplied docs states **Bun 1.5.0**. `DOC:151` only says Magpie downloads Bun on first plugin add and runs TS directly. A local handoff observed Magpie downloading **Bun 1.4.2** into a temporary sandbox and tests passing on **Bun 1.4.4** (`H:15-17`). Treat "Bun 1.5.0" as unverified for this evidence set.

Magpie config folder is `~/.config/magpie` or `$XDG_CONFIG_HOME/magpie` (`DOC:166-171`, `PS:102-109`):

| File | Contents |
|---|---|
| `plugins.json` | `{"plugins":[{"spec","off"?,"options"?}], "config"?}`; `options` = second factory arg; `config` = OpenCode config |
| `plugins/` | Installed npm/git packages, a Bun project |
| `plugin-auth.json` | Sign-ins, mode 600, same shape as OpenCode `auth.json` |
| `plugin-providers.json` | Providers/models plugins listed last, so Magpie can start without asking them |
| `settings.json` | Container volume; `pluginCheckins` per provider; `pluginOptions.<id>.<switch>` (`IN:11-12`, `docs/birdman.md:21-22`) |

Workspace host: `ssh vps`; container `magpie`; CLI `ssh vps 'docker exec magpie magpie <command>'`. Container config volume is `/config/magpie` (treat as a secret store). Gateway `:3425`, web UI `:3430` inside the container; key in `docker logs magpie`, `/?k=<key>` sets the cookie; `GET /api/settings`, `POST /api/settings/plugin-checkin {"provider":"<id>","on":true|false}`, `POST /api/usage/checkin-account {"by":"plugin:<id>","key":"<id>|<id>"}` (`IN:10-16`).

Check the console first: `magpie plugin list` and `magpie providers`; if an existing plugin covers the provider, use it (`IN:29-32`). Deploy only when asked (`IN:221-231`): copy source to `/config/magpie/plugin-src/<id>`; back up with `docker exec magpie tar -C /config/magpie -cf - providers.json plugin-auth.json settings.json plugins.json`; if a custom provider has the same id, save its key and `magpie provider rm <id>` first; `magpie plugin add /config/magpie/plugin-src/<id>`; `magpie plugin login <id>`; `magpie provider listed <id> no` to keep group-only; enable check-in; verify with `magpie plugin --json`, `magpie provider <id>`, `magpie quota --json`, and a check-in run; record changes. `magpie plugin add <path>` references the path **in place** (`spec: /config/magpie/plugin-src/…`), so keep deployed source inside the volume, not `/tmp` (`IN:244-245`). Removing a plugin does not remove its sign-in: re-add, `magpie plugin logout <provider>`, then `magpie plugin rm` to clear (`IN:230-231`). Backups observed under `/config/magpie/deploy-backups/<name>-<timestamp>/` (`source.tar`, `config.tar`) (`HANDOFF.md:30`) and retained `auto-backups/` (`HANDOFF.md:17-19`).

**Never hand-edit `providers.json`, `logins.json`, or `plugin-auth.json`**; use the CLI or `client.auth.set` inside a hook — direct edits have corrupted the volume before (`IN:34-36`).

## 12. Testing sandbox, workflow, pitfalls

Local sandbox recipe (`PS:472-492`, `DOC:569-587`):

```sh
sb=$(mktemp -d)
m() { env HOME=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache \
      MAGPIE_ADDR=127.0.0.1:3499 magpie "$@"; }
m plugin add ./my-plugin </dev/null
m plugin --json                 # methods, accounts, models, load errors
m plugin login acme             # each method, each prompt
m provider test acme            # one tiny request per API
m provider test acme acme-coder # or named models
m quota                         # usage hook
m plugin logout acme
```

VPS container sandbox (`IN:205-220`): copy the folder to `/tmp/sb-plugins/<id>`; then:

```sh
sb=/tmp/sb-new
docker exec magpie sh -c "rm -rf $sb && mkdir -p $sb/.config $sb/.cache"
m() { docker exec -e HOME=$sb -e XDG_CONFIG_HOME=$sb/.config -e XDG_CACHE_HOME=$sb/.cache \
      -e MAGPIE_ADDR=127.0.0.1:3497 -w $sb magpie magpie "$@"; }
m plugin add /tmp/sb-plugins/<id> </dev/null   # first run downloads Bun (~3 s)
m plugin --json
m plugin login <id>                            # asks 1/2 for method, then prompts
m quota
```

Feed login answers on stdin; use read-only live calls if a claim was already made today. Unit tests: `bun test` (or `node --test`) against functions on `_internal`; community scripts `bun scripts/check.mjs` (loads each package as Magpie does, checks hooks) and `scripts/try.sh <name>` (sandbox) (`DOC:584-587`, `PS:489-491`).

**Workflow** (`IN:189-232`): (1) check Magpie console first; (2) scaffold `package.json` (`"type":"module"`, `main`/`exports`, keywords incl. `opencode`, `opencode-plugin`, `magpie`, `magpie-plugin`, `magpie.name`/`summary`), `index.mjs`, `README.md`, `LICENSE`, `test/`; (3) implement in order `config` → `methods`/`authorize` → `loader` → `provider.models` → `usage` → `checkin` (→ `refresh` if OAuth), with pure logic on `_internal`; (4) `node --check index.mjs`, `node --test` against a local mock covering sign-in success/failure, token rotation saved, usage balance, check-in `claimed`→`done`, `inactive`, `captcha`, `ineligible`, and 401 handling without marking the serving account; (5) sandbox on VPS, never live HOME; (6) deploy only when asked, back up first, sign in, keep unlisted, enable `pluginCheckins`, verify; (7) record what changed and verification output.

**Pitfalls** (`IN:234-263`):

- `magpie providers --json` prints a plain table, not JSON; `magpie plugin list --json` is JSON.
- On the VPS host, `~/magpie/data` is not readable by the unprivileged user; read `/config/magpie` via `docker exec magpie`.
- The harness can redact a secret-looking line in tool output; do not "fix" blindly — verify with `node --check` / tests.
- `client.auth.lock` on older Magpie returns `{data: undefined}` **without running `fn`**; note whether it ran.
- Check-in hooks run once per Beijing day; a stale rotating refresh cookie is worse than none (401 + possible revocation). Never POST after status says already claimed/no credit; status GET first.
- `magpie plugin add <path>` references the path in place; keep deployed source inside `/config/magpie/plugin-src/…`, not `/tmp`.
- An `api` method with `prompts` shows `keyAsked: true` in `plugin --json`; the explicit `apiKey` prompt keeps the key on the sign-in.
- `client.auth.set` replaces the whole sign-in; always write back `{...auth, metadata:{...}}`.
- Do not export helper functions from the entry; every exported function runs as a plugin. Use `_internal`.
- A colliding provider id silently becomes `<id>-plugin`; save the custom provider's key and `magpie provider rm <id>` first.
- In the app, turn the plugin off/on to load source edits; terminal commands load folder plugins as-is.
- Older Magpie: check `magpie?.cardActions`, `magpie?.checkinActionRequired`, `magpie?.option?.(...)`; `action_required` becomes `failed` on old hosts, and older than v0.1.5169 never calls `auth.action`.
- Do not add your own check-in scheduler; answer `inactive` + `until` to be re-asked.

## 13. OpenCode v1 shape and differences from Magpie

| Topic | OpenCode / shared | Magpie addition or difference |
|---|---|---|
| Entry | OpenCode v1: `export default { id, server }`; Magpie also treats every exported function / `{server}` object as a plugin | No helper exports; use `_internal` (`DOC:178-181`) |
| Compatibility | An OpenCode plugin works unchanged if it signs in/makes requests via `auth`, `config`, `provider`, `chat.headers` | Magpie-only: `auth.usage`, `auth.refresh`, `refreshLead`, `auth.checkin`, `auth.action`, `magpie.icon`, `maxConcurrency`, `free`, `rate`, `X-Magpie-Sign-In`; OpenCode ignores them (`DOC:878`) |
| Package manifest | OpenCode ignores `package.json` `magpie` object | Safe to ship one package for both (`DOC:190`) |
| Prompt types | `text`, `select` only | `password` is Magpie-only (masked, no terminal echo) (`DOC:337`) |
| Prompt inputs | `undefined` without prompts (OpenCode TUI); `{}` from OpenCode CLI | Same behavior under Magpie (`DOC:326`, `PS:263`) |
| Caller identity | OpenCode never sets `caller`; `agent` stays `"build"` | `input.caller` = `{agent,name,via}`; fetch gets `x-magpie-caller-*`; Magpie strips before vendor (`DOC:398-401`) |
| Model fields | OpenCode `Model` shape | Magpie also reads `free`, `rate`, `rateWas`, `tag`, `serviceTiers`; OpenCode ignores them (`DOC:275-281`) |
| Sign-in state | No `X-Magpie-Sign-In` handling | Header/`signIn:"expired"` mark accounts; OpenCode ignores (`DOC:420-428,878`) |
| Other plugins | OpenCode tool hook etc. | Magpie also runs **pi packages** that register providers via `pi.registerProvider`, and separate gateway middleware/async hooks/tools/agents/pages (`DOC:604-863`) |

## 14. Version notes and unresolved evidence gaps

- **Bun 1.5.0:** not present in any supplied source; observed versions in the local handoff are 1.4.2 (downloaded by Magpie) and 1.4.4 (tests) (`H:15-17`). `DOC:151` gives no version.
- **`auth.cli`:** not documented in the supplied sources; the auth hook list stops at `provider`, `methods`, `loader`, `usage`, `refresh`, `refreshLead`, `checkin`, `action`, `icon`, `keysUrl`, `maxConcurrency`, and `options` (`DOC:291`, `PS:141`). Verify against the target Magpie release.
- **`provider.models` return type:** the task brief says "array", but `PS:207-208` and `DOC:258-265` show a map/object keyed by model id; fallback marks are attached to the returned list/object (`DOC:283-288`).
- **Factory on option toggle:** provider switches are read live via `input.magpie?.option?.(...)` (`BI:959`, `docs/birdman.md:17-18`); docs do not explicitly state whether the factory re-runs on a switch toggle. Plugin options passed to the factory caused an observed host restart when saved from a panel (`AG:43-45`, `HANDOFF.md:30`), and docs say options changes reload the host for async gateway hooks (`DOC:611`). Verify lifecycle on the target version.
- **Tool hook:** `DOC:563` says other OpenCode hooks (`tool`, `event`, `chat.params`, …) are not called, while `DOC:693-718` documents tools via OpenCode's `tool` hook at `/mcp/magpie/tools`; `PS:82-84,454` calls tools a separate opt-in plugin kind. Treat tools as separate from provider hooks.
- **Community namespace drift:** `PS:99` says community packages `@magpie-community/*` auto-update hourly; `DOC:161,601-604` says community packages are `@magpie-community/*` and repo `magpie-community/plugins`, named `@magpie-community/opencode-<name>-auth`. Likely a rename/version drift; verify current registry before publishing.
- **Version gates seen:** docs example run against Magpie **v0.1.676** (`DOC:67`); `auth.refresh` from **v0.1.684** (`DOC:348`); `auth.action` older than **v0.1.5169** not called (`DOC:521`); local Codex prototype smoke-tested on **v0.1.6446** (`H:16`).
- **Document date:** `PS` research is dated **2026-12-15** (`PS:3`); `DOC` is a saved docs text (no date in file). Treat exact field limits and update/registry details as snapshot-specific.

## Sources

- `D:\rea-work\projects\magpie-free-provider-plugins\docs\plugin-structure.md` (`PS`)
- `D:\rea-work\projects\magpie-free-provider-plugins\docs\instructions.md` (`IN`)
- `D:\rea-work\tmp\codex-cli-inspect\docs-plugins.txt` (`DOC`, saved Magpie docs text)
- `D:\rea-work\projects\magpie-free-provider-plugins\birdman\package.json` (`BP`)
- `D:\rea-work\projects\magpie-free-provider-plugins\birdman\index.mjs` (`BI`, example implementation)
- `D:\rea-work\projects\magpie-free-provider-plugins\docs\HANDOFF-CODEX-CLI.md` (`H`, observed runtime)
- `D:\rea-work\projects\magpie-free-provider-plugins\AGENTS.md` (`AG`, observed panel/host behavior)
- `D:\rea-work\projects\magpie-free-provider-plugins\HANDOFF.md`, `docs\birdman.md` (observed option/panel behavior)
