# Fact sheet: vendor CLI -> model provider bridges (models, prompts, packaging)

Scope: facts extracted from the reports and sources under `prior-art/` in this workspace (snapshot 2026-12-25). This is not a Magpie API specification; entries are observed plugin behaviors and version-specific details are flagged in the last section.

## 1. Model discovery, caching, and fallback signals

| Bridge | Discovery mechanism | Cache / timeout | Fallback behavior |
|---|---|---|---|
| `agy-cli-auth` | `agy models` plus an `agy acp` session offer (`session/new`); `askOffer` spawns in a temp `agy-models-*` dir (`agy-cli-auth.md:16`) | 5 min TTL, background refresh after 500 ms, explicit `ctx.refresh` 12 s; `agy models` 15 s, ACP offer 30 s; saved `models.json` valid 14 days (`agy-cli-auth.md:16`) | Six static `FALLBACK_MODELS`; `localModels: true` and `ctx.local` list from disk without spawning (`agy-cli-auth.md:16`, `:34`) |
| `gemini-acp-auth` | Spawns separate `opencode acp`, reads `configOptions` model list, filters `google-ai-plan/` (`gemini-acp-auth.md:18`) | Per-account `catalog.json`, 24 h TTL, memory then disk then background warm probe (`gemini-acp-auth.md:18`) | Six static models; sets `magpie.fellBack` and `magpie.fellBackWhy` when CLI is absent or catalog is fallback (`gemini-acp-auth.md:18`, `index.mjs:1731-1736`) |
| `codex-acp` | App-server `model/list`; gateway `GET {baseUrl}/models`; `codex debug models --bundled` for unknown settings (`codex-acp.md:16`) | Gateway read 10 s; bundled-catalog command 10 s; cached per `codexPath`; catalog JSON written to `os.tmpdir()/codex-acp-models-<hash>.json` (`codex-acp.md:16`, `ModelCatalog.ts:218-296`) | Gateway 4xx -> `null` (no narrowing); timeout/5xx/malformed -> `GatewayListingError`; no matches -> empty; fallback list is Codex's bundled catalog |
| `ai-sdk-provider-codex-cli` | App-server `model/list` (cursor-paged); no static catalog; exec mode has no listing (`ai-sdk-provider-codex-cli.md:20`) | No TTL reported; maps `ModelInfo` to `{models, defaultModel, nextCursor}` (`ai-sdk-provider-codex-cli.md:20`) | Older servers: `capabilities.modelList === false` or JSON-RPC `-32601` -> `UnsupportedFeatureError` (`ai-sdk-provider-codex-cli.md:20`) |
| `mistral-vibe-auth` | `VIBE_HOME/model_catalog_cache.json` plus last live `vibe-acp` session offers; refresh via `GET https://api.mistral.ai/v1/model-catalog?surface=vibe-code` (`mistral-vibe-auth.md:16`) | Cache entries older than 30 days ignored; refresh if `refresh` or older than 600 s; fetch timeout 15 s (`mistral-vibe-auth.md:16`) | Static `KNOWN`: `mistral-medium-3.5`, `mistral-large-4-0`; sets `magpie.fellBack`, and `magpie.fellBackWhy` on catalog error (`mistral-vibe-auth.md:16`) |
| `doubao-work-auth` | Evaluates the app page model list, or opens a task and reads the model menu; `tableFrom` builds ids and rates (`doubao-work-auth.md:16`) | `<dataDir>/models.json` (`v:2`) with timestamp; refresh on sign-in, >6 h stale, or unknown model at most once/min; discovery timeout 25 s (`doubao-work-auth.md:16`) | Built-in `auto`, `doubao-2.1-lite`, `doubao-2.1-pro`; `out[Symbol.for("magpie.fellBack")] = true` when `tableAt === 0` (`doubao-work-auth.md:16`) |
| `today` / `freepi` bridges | Sidecar `GET /v1/models` (today: `?flavor=<flavor>`); freepi waits up to 8 s for bridge readiness (`npm-bridges.md:24`) | Bridge fetch 15 s; freepi vendor catalog 10 min TTL; today hardcoded or 24 h disk cache; optional probe with 400 ms spacing (`npm-bridges.md:24`) | Return `provider.models` on error; freepi declares 9 `FALLBACK_MODEL_IDS` in `config`; today has no static models in `config` (`npm-bridges.md:24`) |
| `chatgpt-dot-bridge` | DiscoveryService/ListModels RPC (`limit 100`, hidden filtered), merged with 10 static defaults and an image model (`chatgpt-dot-bridge.md:20`) | No TTL reported | Defaults tagged with `magpie.fellBack` and `magpie.fellBackWhy = error message`; rethrows if `err.signIn === "expired"` (`chatgpt-dot-bridge.md:20`) |
| `xingchi-handoff` | Per-account/group `GET {baseUrl}/models` (15 s); Muse `GET /v1/models` (8 s) (`xingchi-handoff.md:22`) | No TTL reported | Static `MODELS` (17 text entries) + `CLAUDE_OPUS_MODELS`; `fallbackModels(provider.models)` on error; Muse falls back to `provider.models` (`xingchi-handoff.md:22`) |
| `cloud-agents` | Codex Cloud static; Codex Agents `GET /v1/models`, filtered to ids containing `astra`, `sol`, or `terra` (`cloud-agents.md:16`) | No TTL reported | Static `MODELS` merged into result; 401/expired throws; other errors return `null`/fallback (`cloud-agents.md:16`) |
| `codexdots` | None: one configured model (`CODEX_MODEL || 'gpt-5.4'`); `GET /v1/models` returns that same model (`codexdots.md:19`) | No listing call or TTL | Static definition; no `fellBack` usage (`codexdots.md:19`) |
| `colab-auth` | `GET ${baseURL}/models` only when an endpoint is attached/cached (`colab-auth.md:16`) | Fetch 10 s, `redirect: "error"` (`colab-auth.md:16`) | Static `seedModels()` presets; any error returns `provider?.models ?? seedModels()`; no `fellBack` marker and no sign-in-expired error (`colab-auth.md:16`) |

Exact fallback-marker pattern (`gemini-acp-auth/repo/packages/gemini-acp-opencode/index.mjs:1731-1736`):

```js
if (!cliPath || catalog.isFallback) {
  out[Symbol.for("magpie.fellBack")] = true
  out[Symbol.for("magpie.fellBackWhy")] = !cliPath
    ? "opencode CLI not found on this machine; the next sign-in or request installs it"
    : (state.lastCatalogError || "discovering Google AI plan models from opencode acp")
}
```

Rules observed across plugins:

- Set the symbols as properties on the returned models object, not on individual models (`gemini-acp-auth` source above; `doubao-work-auth.md:16`; `mistral-vibe-auth.md:16`).
- `Symbol.for("magpie.fellBack")` marks a fallback list so Magpie keeps previously picked models; `Symbol.for("magpie.fellBackWhy")` carries the human-readable reason (`SYNTHESIS.md:110-118`; `agy-cli-auth.md:16`; `chatgpt-dot-bridge.md:20`).
- Do not throw from `provider.models` for transient discovery errors; return a declared fallback and mark it. The observed exception is a definite expired sign-in (`chatgpt-dot-bridge.md:20`; `SYNTHESIS.md:110-118`).
- `localModels: true` plus `ctx.local === true` is the no-spawn path used by `agy-cli-auth` and `agy-tui-auth`: `ctx.local` returns cached entries or `{ [Symbol.for("magpie.fellBack")]: true }` without running the CLI (`agy-cli-auth.md:16`, `:34`; `agy-tui-auth.md`; `SYNTHESIS.md:110-118`).
- `magpie.providers.<id>.localFolder: true` is a different flag: for providers that operate on a folder on the Magpie host. It must not be set for a remote VPS bridge (`SYNTHESIS.md:27-34`; `colab-auth.md:31`).

## 2. Model object fields Magpie plugins set

Common shape (exact excerpt from `agy-cli-auth/repo-latest/index.mjs:2007-2030`):

```js
out[model.id] = {
  id: model.id,
  name: model.name,
  npm: NPM_ANTHROPIC,
  limit: modelLimits(model.id),
  api: { id: model.id, url: "agy://local", npm: NPM_ANTHROPIC },
  capabilities: {
    ...(imageModel ? { attachment: true, input: { text: true, image: true, ...(mediaModel ? { video: true, audio: true, pdf: true } : {}) }, output: { text: true } } : {}),
    ...(model.variants ? { reasoning: true } : {}),
  },
  ...(model.variants ? {
    reasoning: true,
    variants: Object.fromEntries(model.variants.map(effort => [effort, {}])),
  } : {}),
}
```

Field inventory:

| Field | Observed use |
|---|---|
| `id`, `name`, `npm` | Required identity and AI SDK package. `npm` is `@ai-sdk/anthropic` for agy/gemini/mistral, `@ai-sdk/openai` for codexdots, `@ai-sdk/openai-compatible` for today (`index.mjs:2012-2017`; `gemini-acp-opencode/index.mjs:1739-1744`; `codexdots/repo/index.mjs:236-245`; `npm-bridges/today/package/index.mjs:91-95`) |
| `limit` | `{ context, output }`; examples: 1,048,576/65,536 (gemini), 200,000/32,768 (codexdots), 256,000/32,768 (doubao), 262,144/32,768 (today/mistral default) (`gemini-acp-auth.md:18`; `codexdots.md:19`; `doubao-work-auth.md:16`; `npm-bridges.md:24`; `mistral-vibe-auth.md:16`) |
| `api` | `{ id, url, npm }`; virtual URLs such as `agy://local`, `google-ai-plan://local`, `vibe://local`, or a sidecar URL (`index.mjs:2017`; `gemini-acp-opencode/index.mjs:1744`; `mistral-vibe-auth.md:16`; `npm-bridges/today/package/index.mjs:95`) |
| `capabilities` | `attachment`, `input`/`output` modality maps, `reasoning`, `toolcall`, `temperature`, `interleaved` (`gemini-acp-opencode/index.mjs:1745-1750`; `npm-bridges/today/package/index.mjs:101-109`; `codexdots/repo/index.mjs:250-255`) |
| `reasoning`, `tool_call`, `attachment`, `modalities` | Top-level variant used by doubao: `tool_call: true`, `reasoning: true`, `attachment: false`, `modalities: { input: ["text"], output: ["text"] }` (`doubao-work-auth.md:16`, `index.mjs:34-50`). Cloud-agents uses top-level `tool_call: false`, `reasoning: false` (`cloud-agents.md:16`) |
| `variants` | Effort map keyed by effort name, values `{}`; built from `efforts`, thinking levels, or `supportedReasoningEfforts` (`gemini-acp-opencode/index.mjs:1751-1754`; `agy-cli-auth.md:16`; `mistral-vibe-auth.md:16`; `chatgpt-dot-bridge.md:20`) |
| `cost`, `free`, `status`, `headers`, `options` | Today emits `status: "active"`, empty `headers`/`options`, zero `cost`; freepi sets `free: m.access !== "premium_only"` and zero `cost` (`npm-bridges/today/package/index.mjs:96-100`; `npm-bridges/freepi/package/index.mjs:24-64`) |
| `rate`, `providerID`, `serviceTiers`, `also` | Doubao adds `rate` when >0; today sets `providerID`; chatgpt-dot adds `serviceTiers`, `status`, `also` (`doubao-work-auth.md:16`; `npm-bridges/today/package/index.mjs:93`; `chatgpt-dot-bridge.md:20`) |
| Extra image model | `agy-cli-auth` appends `out[IMAGE_MODEL_ID] = imageModelEntry(PROVIDER_ID)` (`index.mjs:2028`) |

Exact text-only model entry (`npm-bridges/today/package/index.mjs:91-110`):

```js
out[m.name] = {
  id: m.name,
  providerID: site.id,
  name: m.name,
  api: { id: m.name, url: api, npm: "@ai-sdk/openai-compatible" },
  status: "active",
  headers: {},
  options: {},
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 262144, output: 32768 },
  capabilities: {
    temperature: true,
    reasoning: true,
    attachment: false,
    toolcall: false,
    input: { text: true, image: false, audio: false, video: false, pdf: false },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
    interleaved: false,
  },
};
```

## 3. Capability flags for text-only bridges

| Plugin | Flag shape | Text-only declaration |
|---|---|---|
| `codexdots` | `capabilities` | `reasoning: true`, `attachment: false`, `toolcall: false`, `input: { text: true, image: false }` (`codexdots/repo/index.mjs:250-255`) |
| `today` | `capabilities` | `reasoning: true`, `attachment: false`, `toolcall: false`, text-only input/output maps, `interleaved: false` (`npm-bridges/today/package/index.mjs:101-109`) |
| `cloud-agents` Codex Cloud/Agents | top-level | `tool_call: false`, `reasoning: false` (`cloud-agents.md:16`) |
| `doubao-work` | top-level | `tool_call: true`, `reasoning: true`, `attachment: false`, `modalities: { input: ["text"], output: ["text"] }` — advertises tool calls because it emulates them in text (`doubao-work-auth.md:16`, `:19`) |
| `freepi` | `capabilities` | `toolcall: true` default in `modelEntry`; `free` depends on access; text-only `input`/`output` maps (`npm-bridges/freepi/package/index.mjs:24-64`) |

Both spellings occur in the wild: `capabilities.toolcall`/`capabilities.attachment` and top-level `tool_call`/`attachment`. Do not declare tool calling if the bridge ignores the request's tools; `codexdots` explicitly ignores `tools` and declares `toolcall: false` (`codexdots.md:22`, `:34-45`).

## 4. Prompt flattening and session mapping

| Bridge | Flattening algorithm |
|---|---|
| `ai-sdk-provider-codex-cli` | `collectSystemInstruction` joins all system text with `"\n\n"`; stateless exec prepends system text verbatim, then labeled blocks joined by `"\n\n"`: `User: …`, `Assistant: …`, `Assistant Reasoning: …`, `Tool Call (name): <json>`, `Tool Result (name): …`, `Tool Approval (id): approved/denied (reason)` (`ai-sdk-provider-codex-cli.md:23`; `dist/index.js:1043-1060`, `:1117-1255`). Local images become temp files plus `--image`; remote URLs are warned/skipped in exec. App-server sends system as `developerInstructions`; persistent/resumed mode sends only the latest user turn and warns earlier messages are ignored (`dist/index.js:1256-1304`) |
| `cloud-agents` | `foldPrompt(chat.messages, options)` concatenates system/developer first, clips each message to 20,000 chars (keeps 9,990 + `[text omitted]` + 9,990), labels history `User:` / `Assistant:` / `Tool result (name):`, puts last user under `Current request:`; total capped at `maxPromptBytes` 262,144 by eliding history (`[history omitted]`); throws HTTP 400 if fixed text exceeds cap; images become `[image omitted — this provider takes text only]`; `splitSuffix` matches stored history prefix and sends only new user texts (`cloud-agents.md:19`; `lib/transcript.mjs:4-57`) |
| `today` bridge | `buildPrompt`: system messages under `[系统提示]`; history rows `[助手]`, `[工具结果]`, or plain user text; marker `[以上是此前的对话，请接着回答]`; then last user message; images become `[图片]`; `body.tools` ignored; thread continuity via `threadKey` and 30-minute thread TTL (`npm-bridges.md:29`; `today/package/bridge.mjs:330-385`) |
| `freepi` bridge | Transparent pass-through; only model-id prefix stripping and image-part -> text-note rewrite (`npm-bridges.md:29`) |
| `doubao-work` | `flatten(body)` emits one text message: system/developer under `# Instructions from the client`; tools as `# Tools` JSON-schema lines; conversation `[user]`, `[assistant]`, `[tool result of X]`; ends `Write the next [assistant] turn now, without the [assistant] label.` Tools requested as text `<tool_call>{"name":...,"arguments":{...}}</tool_call>`; handles `tool_choice` and `response_format`; image/file parts become omitted markers (`doubao-work-auth.md:19`; `prompt.mjs:53-96`) |
| `codexdots` | No session mapping; continuity via OpenAI `previous_response_id` stored in SQLite (`responses(id, owner, thread, turn)`). `extractText` accepts a string or `{role:'user', type absent|'message', content: ...}` only; any other role, image, or tool item -> 400. `instructions` becomes `developerInstructions`; `tools`, `tool_choice`, `reasoning`, `max_output_tokens` silently ignored (`codexdots.md:22`; `index.mjs:166-224`) |
| `gemini-acp-auth` | Single user message passes text/media parts directly; cold start/session mismatch uses `formatConversationReplay`: `[Conversation History]` with `User:`/`Assistant:`/`System:`, `[Called tool name (id): JSON]`, `[Tool result (id[, error]): text]`, then `[Current Turn]` and last user parts. System prompt written into temp `opencode.json` (`agent.build.prompt`), not sent as a `session/prompt` part. Warm reuse requires `matchesHistory` and matching instructions/workdir/tools (`gemini-acp-auth.md:23`) |
| `codex-acp` | `ContentBlock[]` -> Codex `UserInput[]` via `buildPromptItems`: text -> `{type:"text", text, text_elements:[]}`, image -> `{type:"image", url}`, `resource_link` -> markdown link, `resource` -> context text or image data URL, audio dropped. System prompt must be `{mode:"append", content:[...]}` and becomes `developerInstructions` (`codex-acp.md:19`; `CodexAcpClient.ts:1928-1958`; `ClientSystemPrompt.ts`) |
| `xingchi-handoff` | Reads Codex JSONL transcript and builds a bounded context: original first user messages <=1000 chars, earlier <=480 chars (up to 6 early user messages, up to 8 constraint-keyword matches, last 12 later user messages), recent 4 turns with user <=1100 and final assistant <=2400; images/tool outputs omitted; sent as one text input to a new thread (`xingchi-handoff.md:25`; `scripts/codex-handoff.mjs:40-77`) |
| `colab-auth` | Transparent OpenAI-compatible pass-through; only reads `body.model` to choose a runtime preset (`colab-auth.md:19`) |

Exact system-instruction collector (`ai-sdk-provider-codex-cli/package/dist/index.js:1043-1060`):

```js
function collectSystemInstruction(prompt) {
  const parts = [];
  for (const message of prompt) {
    if (message.role !== "system") continue;
    if (typeof message.content === "string") {
      const text = message.content.trim();
      if (text.length > 0) parts.push(text);
      continue;
    }
    for (const part of message.content) {
      if (!isTextPart(part)) continue;
      const text = part.text.trim();
      if (text.length > 0) parts.push(text);
    }
  }
  if (parts.length === 0) return void 0;
  return parts.join("\n\n");
}
```

Exact Today prompt builder (`npm-bridges/today/package/bridge.mjs:369-385`):

```js
function buildPrompt(messages) {
  const sys = messages.filter((m) => m.role === "system").map(textOf).filter(Boolean);
  const chat = messages.filter((m) => m.role !== "system");
  const lastUser = [...chat].reverse().find((m) => m.role === "user");
  const history = chat.slice(0, chat.lastIndexOf(lastUser));
  const parts = [];
  if (sys.length) parts.push(`[系统提示]\n${sys.join("\n")}`);
  for (const m of history) {
    const t = textOf(m);
    if (!t) continue;
    parts.push(m.role === "assistant" ? `[助手]\n${t}` : m.role === "tool" ? `[工具结果]\n${t}` : t);
  }
  const lu = lastUser ? textOf(lastUser) : chat.length ? textOf(chat[chat.length - 1]) : "";
  if (parts.length) parts.push(`[以上是此前的对话，请接着回答]`);
  parts.push(lu);
  return parts.join("\n\n");
}
```

Flattening conventions visible across implementations:

- Label prior turns; keep the latest user turn last and distinct (`[以上是此前的对话，请接着回答]` marker, `Current request:`, `[Current Turn]`, or trailing instruction).
- Omit or placeholder non-text content rather than dropping the whole request (`[image omitted — this provider takes text only]`, `[图片]`, `[image omitted...]`).
- Keep system/developer instructions separate from history when the CLI supports a native field (`developerInstructions`, ACP config prompt); otherwise prepend them as text.
- Treat tool calls/results as text only when the bridge actually emulates tools; otherwise ignore `body.tools` and declare `toolcall: false` (`npm-bridges.md:29`; `codexdots.md:22`).

## 5. Packaging: manifest, exports, options, scripts, README, license

| Package | Entry / files | `magpie` block | Scripts / license |
|---|---|---|---|
| `@magpie-community/opencode-agy-cli-auth` | `type: module`, `main: ./opencode.mjs`, `exports: {".": "./opencode2.mjs"}`, long `files` allowlist (`package.json:1-69`) | `{"maxConcurrency": 16}` only; no `name`, `summary`, `icon`, `options`, `panels` (`agy-cli-auth.md:28`) | `test: bun test`; MIT; `engines.magpie >=0.1.4246` |
| `@magpie-community/opencode-gemini-acp-auth` | `main: ./opencode.mjs`, `exports: {".": "./opencode2.mjs"}`, files include `index.mjs`, `opencode.mjs`, `opencode2.mjs`, `mcp-server.mjs`, `lib/`, READMEs, LICENSE (`package.json:1-49`) | `{"maxConcurrency": 3}` only; display metadata lives in repo `registry.json` (`gemini-acp-auth.md:40`) | `node --test` unit/integration/coverage/stress/live scripts; MIT; `engines.node >=20` |
| `@jianmu-plugins/opencode-doubao-work-auth` | `main: ./opencode.mjs`, `exports: {".": "./opencode2.mjs"}`, seven `.mjs` files + README, tests excluded (`package.json:1-30`) | `{"maxConcurrency": 1}` only (`doubao-work-auth.md:28`) | No shipped test script; MIT |
| `magpie-cloud-agents` | `main: ./index.mjs`, `exports: "./index.mjs"`, files `[index.mjs, lib, providers, README.md, LICENSE]` (`package.json:1-49`) | `maxConcurrency: 4` plus base64 icon; no `options` (`cloud-agents.md:28`) | `test: bun test`, `check: bun scripts/check.mjs`; MIT; only dependency `qca-sdk 0.15.0` |
| `today-magpie-bridge` / `magpie-freepi-bridge` | `main`/`exports["."]` -> `./index.mjs`; files `index.mjs`, `bridge.mjs`, `src`, README (freepi adds README.en; today omits icon) (`npm-bridges.md:39`) | `name`, bilingual `summary`, `icon` data URI (freepi; today declares none) (`npm-bridges.md:39`) | `test: node --test`; MIT; `engines.node >=22` |
| `magpie-plugin-xingchi` | `main: ./index.mjs`, files include `scripts/codex-handoff.mjs`, `examples/codex-handoff.hooks.json`, icon.svg (`package.json:1-57`) | `icon` raw GitHub URL, `name`, bilingual `summary`, `maxConcurrency: 4`, eight option defaults (`xingchi-handoff.md:39`) | No deps/scripts; MIT |
| `chatgpt-dot-bridge` | `main: ./opencode.mjs`, `exports: {"./server": "./opencode.mjs", ".": "./index.mjs"}`, files include page/panel/ui/lib (`package.json:1-104`) | `name`, `summary`, icon, `page`, `panels`, `actions`, `permissions`, `options {port: 14326}` (`chatgpt-dot-bridge.md:38-41`) | `test: node --test test/codex-aeon.test.mjs`; MIT; `engines.node >=22`, `engines.magpie >=0.1.1340` |
| `@magpie-community/opencode-mistral-vibe-auth` | `main: ./opencode.mjs`, `exports: {".": "./opencode2.mjs"}`, 12 `.mjs` + docs, tests excluded (`package.json:1-52`) | `{"maxConcurrency": 8}` only (`mistral-vibe-auth.md:28`) | `test: bun test`; MIT; `engines.magpie >=0.1.4246` |
| `@magpie-community/opencode-codexdots-auth` | `main: ./opencode.mjs` only re-exports `CodexDotsPlugin`; `exports["."]: ./opencode2.mjs`; files exclude tests (`codexdots.md:31`) | `name: "Codex Bridge"`, bilingual `summary`, `maxConcurrency: 4`; no icon/options (`codexdots.md:31`) | `node --test index.test.mjs`; Node >=22.13 required by README for `node:sqlite`; no deps |
| `codex-acp` (not a Magpie plugin) | `type: module`, `main: dist/index.js`, `bin: {codex-acp: dist/index.js}`, tarball only dist/index.js + README + LICENSE + package.json (`codex-acp.md:28`) | No `magpie` block or OpenCode hooks | vitest + integration/e2e + mock Responses server; Apache-2.0; `minimumCodexVersion: 0.166.0`; no install scripts |
| `ai-sdk-provider-codex-cli` (not a Magpie plugin) | ESM-only, `exports` only `"."` and `"./package.json"`, `dist/**/*` + README + LICENSE; optional `@openai/codex` (`ai-sdk-provider-codex-cli.md:32`; `package.json:28-39`) | No `magpie` manifest | vitest; MIT; `engines.node >=22`; no test files shipped |

Entry/export rules:

- Magpie reads `main` first; `exports["."]` frequently serves an OpenCode 2.x shim (`opencode2.mjs`). Keeping `main` on the Magpie v1 entry is deliberate; `exports` can hide v1 from other loaders (`agy-cli-auth.md:34`, `:45`; `gemini-acp-auth.md:40`).
- `opencode.mjs` must export only the plugin function/default object. Helper exports are invoked as plugins by Magpie; tests use `_internal` instead (`SYNTHESIS.md:131-138`; `cloud-agents.md:45`; `codexdots.md:34-45`).
- `colab-auth` keeps `createPlugin` + `_internal` in `index.mjs`, exports only `ColabAuthPlugin` from `main` (`opencode.mjs`), and enforces byte identity of `opencode2.mjs` in `scripts/check.mjs` (`colab-auth.md:28`, `:43`).
- `cloud-agents` entry exports seven plugin functions plus `_internal = {}`; a shape gate checks no helper exports (`cloud-agents.md:28`, `:45`).
- `chatgpt-dot-bridge` maps `./server` to `opencode.mjs` and `.` to `index.mjs`; `index.mjs` exports only `CodexAeonPlugin` (`chatgpt-dot-bridge.md:38-41`).
- Host runs plugins under Bun; install scripts are not run, and Node-only APIs such as `node:sqlite` are unverified under Bun (`SYNTHESIS.md:131-138`; `codexdots.md:34-45`).

Options access:

- Factory second argument: `pluginOptions`; `freepi`/`today` read `options.port ?? input.magpie.options?.port` and clamp to 1024-65535 (`npm-bridges.md:39`; `freepi/package/index.mjs:68-94`).
- `input.magpie.option(id, key)` is the preferred reader for declared `auth.options`/plugin options; `chatgpt-dot-bridge` declares seven `auth.options` switches (`placement: "top"`) and reads them via `magpie.option(PROVIDER_ID, key)` (`chatgpt-dot-bridge.md:38-41`; `SYNTHESIS.md:131-138`).
- External scripts must read the absolute plugin spec from `plugins.json` and check `enabled === false` or `disabled === true`; `off: true` is not the disable flag (`xingchi-handoff.md:52-54`; `scripts/codex-handoff.mjs:157-168`).

Scripts, README, license:

- Observed test scripts: `node --test` (today, freepi, chatgpt-dot, gemini, codexdots, muse), `bun test` (agy, colab, cloud-agents, doubao, agy-tui, mistral), `vitest run` (codex-acp, ai-sdk-provider-codex-cli) (`npm-bridges.md:39`; `gemini-acp-auth/package.json:20-27`; `chatgpt-dot-bridge/package.json:23-26`; `codexdots.md:31`; `mistral-vibe-auth.md:28`; `codex-acp/package.json:41-44`; `ai-sdk-provider-codex-cli/package.json:55-57`).
- `node --check` was not observed in any reviewed manifest or report; treat it as a suggestion, not an observed convention.
- No install scripts (`preinstall`/`install`/`postinstall`) were observed in the Magpie bridge manifests reviewed (`agy-cli-auth` package.json; `gemini-acp-auth` package.json; `cloud-agents` package.json; `npm-bridges` manifests; `codex-acp.md:28`).
- README requirements observed: state prerequisites (Node version, CLI on `PATH` or `CODEX_BIN`, `node:sqlite` requiring Node >=22.13 for codexdots), sign-in steps, and options; keep README/package metadata consistent (`npm-bridges.md:42-55`; `codexdots.md:31`; `gemini-acp-auth.md:47-59`).
- Ship `LICENSE` and `README.md` in `files`; MIT is the norm, `codex-acp` is Apache-2.0, `ai-sdk-provider-codex-cli` is MIT (`codex-acp/package.json:12-17`, `:58`; `ai-sdk-provider-codex-cli/package.json:23`, `:35-39`).
- Icon: use a data URI or reachable raw URL; if `index.mjs` loads `./icon.png`, include it in `files` — today's tarball omitted it, so the icon silently became `""` (`npm-bridges.md:39`). Cloud-agents pins its icon size/dimensions in a metadata test (`cloud-agents.md:28`).

## 6. Testing patterns

| Pattern | Observed examples |
|---|---|
| Fake CLI speaking the real protocol framing | `gemini-acp-auth/test/fixtures/mock-opencode-acp.mjs`; `mistral-vibe-auth/test/fake-vibe-acp.mjs` (439-line ACP stub); agy fake ACP server and local HTTP manifest server (`gemini-acp-auth.md:40`; `mistral-vibe-auth.md:28`; `agy-cli-auth.md:28`, `:45`) |
| Fake loopback engine / mock upstream | `colab-auth` fake CLI + fake OpenAI-compatible engine; `codex-acp` mock Responses server; `codexdots` mock loopback SSE upstream using the real `codex` CLI; `chatgpt-dot-bridge` in-process mock ASB fetch (`colab-auth.md:43`; `codex-acp.md:28`; `codexdots.md:31`; `chatgpt-dot-bridge.md:38-41`) |
| Stub/sandbox mode | `cloud-agents` `--stubs`, sandbox scripts, and `scripts/check.mjs` (`cloud-agents.md:28`, `:45`) |
| Network-free guard | `colab-auth/test/network.mjs` blocks every non-loopback `fetch`/net/tls/dns call; agy tests are network-free (`colab-auth.md:43`; `agy-cli-auth.md:45`) |
| Shape and metadata gates | `cloud-agents` shape gate + `package-metadata.test.mjs` pinning icon; `colab-auth` `check.mjs` loads packages as Magpie/OpenCode 1.x and enforces `opencode2.mjs` byte identity (`cloud-agents.md:28`; `colab-auth.md:28`, `:43`) |
| Framing tests | None of the reviewed reports describes a dedicated JSONL/ACP framing unit test; `codexdots` explicitly lacked tests for RPC framing, approval rejection, fork, timeout, cancel, and concurrency (`codexdots.md:31`, `:34-45`) |
| Coverage gaps to close | `npm-bridges` has only `freepi/sidecar.test.mjs` (2 tests) and `today/sidecar.test.mjs` (2) + `today-auth.test.mjs` (6), with no tests for index routes, credentials, usage, refresh, or bridge routes; `codex-acp` has no Magpie contract tests; xingchi/Muse npm tarballs omit `test/` (`npm-bridges.md:39`; `codex-acp.md:28`; `xingchi-handoff.md:39`) |

Framing caveat: line-based readers must split on `\n` only; JSONL strings may contain U+2028/U+2029, so avoid splitting on generic Unicode line breaks (`codex-acp.md:31-43`).

Scenario list worth covering in any new bridge test suite (drawn from observed tests and lessons):

- `provider.models` success, fallback with `magpie.fellBack`/`fellBackWhy`, timeout, 4xx vs 5xx, and definite sign-in expiry (`gemini-acp-auth.md:18`; `codex-acp.md:16`; `chatgpt-dot-bridge.md:20`).
- `localModels: true` + `ctx.local` returns cached models and never spawns the CLI (`agy-cli-auth.md:16`, `:34`).
- Flattening: system/developer placement, multi-turn labels, image/attachment omission, byte cap elision, single-user passthrough (`cloud-agents.md:19`; `doubao-work-auth.md:19`; `gemini-acp-auth.md:23`).
- Windows: `.cmd` quoting/EINVAL, paths with spaces, `%PATH%` lookup, `.exe` preference, process-tree kill (`cloud-agents.md:33`; `mistral-vibe-auth.md:41`; `gemini-acp-auth.md:40`).
- Lifecycle: abort, timeout, cancel, concurrent requests, sidecar version equality, port clamp, option defaults (`npm-bridges.md:42-55`; `codex-acp.md:31-43`).

## 7. Windows CLI resolution

- Prefer a native `codex.exe`. For an npm-installed `codex.cmd` shim, invoke `node_modules/@openai/codex/bin/codex.js` with `process.execPath` and `shell: false`; do not assume `spawn("codex")` works for `.cmd` (`cloud-agents.md:33`; `cloud-agents/repo/providers/codex-cloud.mjs:41-54`).
- `codex-acp` uses `cross-spawn` on `win32` when a `codexPath` is supplied, otherwise resolves `@openai/codex/bin/codex.js` and runs it through `process.execPath` (`codex-acp/repo/src/CodexJsonRpcConnection.ts:34-85`).
- `gemini-acp-auth` searches with `where.exe`/`which`, checks `~/.opencode/bin`, pnpm/npm shims, `%LOCALAPPDATA%/Programs/opencode/opencode.exe`, and its own copy; resolves `.cmd`/`.bat` to `opencode.exe`, rejects unsupported POSIX shebang shims on Windows, caches positive hits 60 s and misses 5 s; spawns `.mjs`/`.cjs`/`.js` via `process.execPath` and uses `winCmdSpawnSpec` for `.cmd`/`.bat` (`gemini-acp-auth.md:40`).
- `.cmd`/`.bat` invocation needs `cmd.exe /d /v:off /s /c` escaping; tree kill uses `taskkill /T /F /PID`, while Unix uses a detached process group (`mistral-vibe-auth.md:41`; `cloud-agents.md:33`).
- `xingchi-handoff` spawns `codex app-server --listen stdio://` with `windowsHide: true`, and opens desktop threads via `powershell.exe` on `win32` (`scripts/codex-handoff.mjs:80-155`).
- `codexdots` README requires `codex` on `PATH` or `CODEX_BIN`; `ai-sdk-provider-codex-cli` has explicit `resolveCodexPath` handling for `codex.exe` vs Node launcher `.js` (`codexdots.md:31`; `ai-sdk-provider-codex-cli.md:23`; `dist/index.js:1451-1468`, `:5018-5034`).

## 8. Packaging mistakes to avoid

- Exporting helpers from the Magpie entry: every exported function is treated as a plugin. Export only the plugin function/default plus `_internal` for tests (`SYNTHESIS.md:131-138`; `cloud-agents.md:45`; `codexdots.md:34-45`).
- Pointing `main` at an OpenCode 2.x adapter or at a module with helper exports; keep `main` as the Magpie v1 entry and `exports["."]` for OpenCode 2.x if needed (`agy-cli-auth.md:34`, `:45`; `colab-auth.md:28`).
- Declaring `tool_call`/`toolcall: true` while ignoring `body.tools`; declare `false` or actually emulate tools (`codexdots.md:22`, `:34-45`; `npm-bridges.md:29`).
- Setting `localFolder: true` for a remote/VPS bridge or copying manifest fields that do not exist in the target version (`SYNTHESIS.md:27-34`; `colab-auth.md:31`).
- Missing icon or icon file: `today` omitted `icon.png` from `files` and silently rendered `""`; `agy-cli-auth` declared no icon (`npm-bridges.md:39`; `agy-cli-auth.md:28`).
- Two version sources: `today` `package.json` 0.3.2 vs `bridge.mjs` VERSION 0.3.1; the sidecar requires equality, so `isOurBridge` was never true (`npm-bridges.md:39`).
- Using Node-only APIs such as `node:sqlite` without checking the Bun host (`SYNTHESIS.md:131-138`; `codexdots.md:34-45`).
- Relying on install scripts; none are observed to run (`SYNTHESIS.md:131-138`).
- Reading options only from one location or treating `off: true` as disabled; support the factory second argument and `input.magpie.option`, and check `enabled === false`/`disabled === true` in external scripts (`npm-bridges.md:39`; `xingchi-handoff.md:52-54`).
- Throwing on transient model-discovery failures or marking sign-in expired without a definite auth error (`SYNTHESIS.md:110-118`; `chatgpt-dot-bridge.md:20`).
- Assuming `spawn("codex")` handles `.cmd` shims or that PATH contains the npm bin dir (`cloud-agents.md:33`; `gemini-acp-auth.md:40`).
- Ignoring vendor version coupling: `codex-acp` pins `minimumCodexVersion: 0.166.0`; `ai-sdk-provider-codex-cli` defaults to minimum `0.156.0` (`codex-acp/package.json:60`; `ai-sdk-provider-codex-cli.md:9`, `:20`).
- Omitting `LICENSE`/`README.md` or shipping tests unintentionally; package `files` allowlists decide what reaches npm (`codex-acp.md:28`; `xingchi-handoff.md:39`; `mistral-vibe-auth.md:28`).

## Uncertainties and version-specific notes

- No `birdman` report or source was found under `prior-art/`; it could not be used as evidence.
- `node --check` does not appear in any reviewed manifest or report.
- Several Magpie features used by `chatgpt-dot-bridge` (`magpie.page`, `panels`, `actions`, `permissions`, `auth.options` placement, `auth.import`, model `also`, `magpie.usage()`) are not in the 2026-12-15 plugin-structure document cited by the report; verify against the installed Magpie version (`chatgpt-dot-bridge.md:38-41`; `cli-signin-reuse.md:59`).
- Bun-vs-Node behavior for `node:sqlite` and host install-script behavior are reported as unverified; treat as constraints to test rather than guarantees (`SYNTHESIS.md:131-138`; `codexdots.md:34-45`).
- `codex-acp` and `ai-sdk-provider-codex-cli` are included as transport/packaging prior art, not as Magpie plugins; their manifest and test conventions differ (`codex-acp.md:28`, `:31-43`; `ai-sdk-provider-codex-cli.md:32`).
