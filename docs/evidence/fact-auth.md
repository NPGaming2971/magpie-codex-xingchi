# Fact sheet: credentials and sign-in patterns in CLI-bridge provider plugins

Scope: prior-art reports on Magpie/OpenCode provider plugins that reuse a vendor CLI or desktop app sign-in. Every claim below is taken from the listed reports; "verified source" is the report author's wording, and README-only claims are marked. Citations are `report-file.md:LINE` or `report-file.md §Section`.

| Short name | Report | Plugins covered |
|---|---|---|
| agy-cli | `agy-cli-auth.md` | `agy-cli` (Antigravity `agy` via ACP) |
| reuse | `cli-signin-reuse.md` | `grok`, `devin`, `kiro` (CLI sign-in reuse, HTTP chat) |
| cgb | `chatgpt-dot-bridge.md` | `codex-aeon` (Codex Cloud backend) |
| cloud | `cloud-agents.md` | `codex-cloud`, `codex-agents`, plus 5 other providers |
| dots | `codexdots.md` | `codexdots` (Codex app-server) |
| agy-tui | `agy-tui-auth.md` | `agy-tui` (Antigravity TUI) |
| doubao | `doubao-work-auth.md` | `doubao-work` (Doubao desktop via CDP) |
| vibe | `mistral-vibe-auth.md` | `mistral-vibe` (Mistral `vibe-acp`) |
| gemini | `gemini-acp-auth.md` | `google-ai-plan` (OpenCode `acp`) |
| colab | `colab-auth.md` | `colab` (google-colab-cli + SSH) |

## 1. Credential ownership models

Two families dominate: (A) the CLI/app owns the real token and the plugin stores only a sentinel plus non-secret metadata; (B) the plugin reads a CLI credential file and either delegates renewal back to the CLI or owns refresh itself.

| Plugin | Real credential location / owner | What Magpie auth stores | Refresh hook |
|---|---|---|---|
| agy-cli | `agy` owns Google sign-in in system keyring or token file (`gemini` service, users `antigravity` / `antigravity-unified`); reads macOS `security find-generic-password`, Windows PowerShell CredReadW, or Linux token file (`agy-cli-auth.md:13`) | Placeholder key `"agy"` or `"agy:"+homeId` + metadata (`agy-cli-auth.md:13`) | None; no stored expiry (`agy-cli-auth.md:13`) |
| agy-tui | Per-account agy file `.gemini/antigravity-cli/antigravity-oauth-token` (or unified token) under isolated HOME; `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` avoids keyring (`agy-tui-auth.md:13`) | Synthetic key `agy-tui:<16hex>` + `{agyHome, email?, plan?}` (`agy-tui-auth.md:13`) | None; agy renews (`agy-tui-auth.md:13`) |
| codex-cloud (cloud) | Never read or copied; user must run `codex login` (or `codex login --device-auth`) externally (`cloud-agents.md:13`) | Pseudo-credential `{type:"success", refresh:"codex-cli", access:"codex-cli", expires:0, accountId:"env:"+env, env}` (`cloud-agents.md:13`) | None; `expires:0` (`cloud-agents.md:13`) |
| codex-agents (cloud) | User's OpenAI API key (`sk-…` placeholder) (`cloud-agents.md:13`) | Normal Magpie API credential (`cloud-agents.md:13`) | None (`cloud-agents.md:13`) |
| codexdots | `<codexHome>/auth.json`; codex child gets `CODEX_HOME=<codexHome>` so Codex reuses/refreshes it (`codexdots.md:14`) | `access:"codex-subscription"`, `refresh: codexHome` (path repurposed), `expires: now+365d`, `accountId?`, metadata (`codexdots.md:14`) | None (`codexdots.md:13`) |
| doubao-work | Signed-in cookies in plugin's own app profile `<dataDir>/profile`; no OAuth token (`doubao-work-auth.md:13`) | `{access:"doubao-desktop", refresh:"", expires:0, accountId:"豆包工作 · "+name, name}` (`doubao-work-auth.md:13`) | None (`doubao-work-auth.md:13`) |
| colab | gcloud ADC file `<config>/magpie-colab/profiles/<slug>/gcloud/application_default_credentials.json`; Colab sessions in `<profile>/colab-cli/sessions.json` (`colab-auth.md:13`) | `access:""`, `refresh:""`, `expires:0` + profile/config metadata (`colab-auth.md:13`) | None; gcloud/colab ADC renews on disk (`colab-auth.md:13`) |
| gemini-acp | OpenCode OAuth credentials (README says incl. refresh token and DPoP key) in isolated XDG profiles under `~/.local/state/magpie-google-ai-plan/accounts/<profileId>`; default account uses local OpenCode CLI auth (`gemini-acp-auth.md:15`) | `{key:"google-ai-plan" or "google-ai-plan:<profileId>", accountId: email, metadata:{email, sub, credentialId, profileId}}` (`gemini-acp-auth.md:15`) | None; OpenCode refreshes inside its profile (`gemini-acp-auth.md:15`) |
| mistral-vibe | Key stored in Magpie auth; passed to `vibe-acp` as `MISTRAL_API_KEY`; isolated `VIBE_HOME` (`mistral-vibe-auth.md:13`) | `{type:"success", key}` from PKCE exchange, or `type:"api"` key (`mistral-vibe-auth.md:13`) | None; key never renewed (`mistral-vibe-auth.md:25`) |
| grok | CLI's `<GROK_HOME or ~/.grok>/auth.json` (read-only) (`cli-signin-reuse.md:13`) | `{type:"success", refresh: home, access: c.key, expires: c.expires, accountId: c.who}`; `refresh` holds the CLI home path (`cli-signin-reuse.md:13`) | Yes; returns `{access, expires, accountId?}` (`cli-signin-reuse.md:13`) |
| devin | `devin` CLI `credentials.toml` (read-only) (`cli-signin-reuse.md:14`) | `{type:"success", provider:"devin", key, metadata:{email, plan, orgId?, teamId?, cli:"true"}}`; `cli` must be the string `"true"` because OpenCode 1 drops non-string metadata (`cli-signin-reuse.md:14`) | None; token non-expiring (`cli-signin-reuse.md:14`) |
| kiro | kiro-cli SQLite `auth_kv` or IDE `~/.aws/sso/cache/kiro-auth-token.json` (`cli-signin-reuse.md:15`) | Browser/import: oauth `{refresh, access, expires, accountId, uid, method, loginProvider, region, profileArn, clientId?, plan?}`; CLI/IDE: `{refresh:"", access:"", expires:0, source:"kiro-cli" or "kiro-ide", accountId, plan?}` (`cli-signin-reuse.md:15`) | Yes for owned accounts; returns undefined for `auth.source` accounts (`cli-signin-reuse.md:15`) |
| chatgpt-dot-bridge | `~/.codex/auth.json` read only on explicit import; never written (`chatgpt-dot-bridge.md:14`) | `{type:"oauth", access, refresh:"", expires, accountId, metadata:{accountId,email,plan,userId,isFedramp,idToken,source:"codex-cli",authPath}}` or `{type:"api", key}` (`chatgpt-dot-bridge.md:15`) | Yes, but undefined for borrowed sources and empty refresh (`chatgpt-dot-bridge.md:16`) |

### 1.1 Exact sentinel shapes (as quoted in the reports)

```js
// codex-cloud — cloud-agents.md:13 (codex-cloud.mjs:31,337-346)
{type:"success", refresh:"codex-cli", access:"codex-cli", expires:0,
 accountId:"env:"+env, env}

// codexdots — codexdots.md:14 (index.mjs:329-344)
{type:'success', access:'codex-subscription', refresh: codexHome, expires: now+365d,
 accountId?, metadata:{mode:'codex-subscription', codexHome, model, workspace, sandbox}}

// doubao-work — doubao-work-auth.md:13 (index.mjs:109-138)
{type:"success", access:"doubao-desktop", refresh:"", expires:0,
 accountId:"豆包工作 · "+name, name}

// kiro CLI/IDE reuse — cli-signin-reuse.md:15 (kiro index.mjs:3784-3800)
{type:"success", provider:"kiro", refresh:"", access:"", expires:0,
 source:"kiro-cli"|"kiro-ide", accountId, plan?}
```

```js
// chatgpt-dot-bridge imported Codex login — chatgpt-dot-bridge.md:15 (index.mjs:318-336)
{type:"oauth", access, refresh:"", expires, accountId,
 metadata:{accountId, email, plan, userId, isFedramp, idToken, source:"codex-cli", authPath}}

// colab ADC sign-in — colab-auth.md:13 (index.mjs:148-203)
{type:"success", access:"", refresh:"", expires:0, accountId: email||profile,
 profile, cloudsdkConfig, colabConfig, authMode:"adc",
 source:"google-colab-cli", idleStopMinutes}

// agy-tui — agy-tui-auth.md:13 (index.mjs:6860-6882)
{type:"success", key:"agy-tui:<16hex>", metadata:{agyHome, email?, plan?}}
```

```js
// agy-cli — agy-cli-auth.md:13 (index.mjs:14052-14075)
{type:"success", key:"agy" or "agy:"+homeId, metadata:{email?, agyHome?, plan?}}

// gemini-acp — gemini-acp-auth.md:15 (index.mjs:887-900)
{type:"success", key:"google-ai-plan" or "google-ai-plan:<profileId>",
 accountId: email, metadata:{email, sub, credentialId, profileId}}

// mistral-vibe — mistral-vibe-auth.md:13 (signin.mjs:90-161)
{type:"success", key}   // saved by Magpie as an API-key sign-in (no refresh token)
```

### 1.2 Credential-file formats read by plugins

- **grok** (`<home>/auth.json`): JSON keyed by OAuth scope (`https://auth.x.ai::<client-id>`); `cursor::*` entries skipped; first key-sorted entry with a string `key` wins. Fields include `key` (JWT access token), `expires_at` (ISO), `email`, `user_id`, `oidc_issuer`, `refresh_token` (`cli-signin-reuse.md:13`).
- **devin** (`credentials.toml`): TOML written by `devin auth login`, with `windsurf_api_key = "devin-session-token$<jwt>"` (or `cog_...` key), `api_server_url`, `devin_webapp_host`, `devin_api_url`; parsed by regex `readCredentials` (`cli-signin-reuse.md:14`).
- **kiro**: SQLite `auth_kv` rows `kirocli:{social,odic,external-idp}:token` (JSON: `access_token`, `refresh_token`, `expires_at`, `region`, `profile_arn`, `start_url`, `scopes`, `token_endpoint`, `issuer_url`, `client_id`) plus `kirocli:odic:device-registration`; IDE JSON has `accessToken`, `refreshToken`, `expiresAt`, `region`, `profileArn`, `provider`/`authMethod`, `clientIdHash` (`cli-signin-reuse.md:15`).
- **Codex** (`auth.json`): `parseCodexAuthText` accepts `{tokens:{access_token,refresh_token,id_token,account_id}}` or flat `{access_token/access, refresh_token/refresh}` (`chatgpt-dot-bridge.md:14`, `auth.mjs:74-105`). codexdots only tests presence of `tokens.access_token` / `access_token` / `OPENAI_API_KEY` (`codexdots.md:14`).

## 2. Login probing

| Plugin | Probe command / API | Parsing / exit-code handling | Already-signed-in path |
|---|---|---|---|
| agy-cli | `agy models` with 15 s timeout in `probeSignedIn` (`agy-cli-auth.md:13`) | Requires nonempty model lines (or gateway path) (`agy-cli-auth.md:13`) | oauth "Sign in with Google" returns auto success `signedInAs("", plan)`; separate `Add another Google account` (`parallel:true`, new HOME, `MAX_ADD_LOGINS` 8) (`agy-cli-auth.md:13`) |
| agy-tui | authorize runs `agyOrInstall` + version check, then `signIn`; no signed-in pre-probe reported (`agy-tui-auth.md:13`) | n/a | Existing per-account agy login is reused; authorize creates a new account HOME (`agy-tui-auth.md:13`) |
| grok | "Use Grok Build's current sign-in" reads `~/.grok/auth.json`; renewal runs `grok models` (`cli-signin-reuse.md:13,28`) | `grok models` exits 0 even when renewal failed, so plugin reads `<home>/logs/unified.jsonl` filtered by pid to classify outcomes (`cli-signin-reuse.md:31,48`) | Method returns `saved(home)` directly (`cli-signin-reuse.md:13`) |
| devin | `devin auth status` via `spawn` with 30 s kill timer; `devin models list --format json` for models (`cli-signin-reuse.md:7,28`) | CLI sign-in method validates key via GetUserStatus/CLI (`cli-signin-reuse.md:14`) | Reads `credentials.toml`, returns success (`cli-signin-reuse.md:14`) |
| kiro | CLI/IDE method re-reads DB or IDE JSON on every use via `credOf`; `kiro-cli debug refresh-auth-token` (20 s) if CLI-sourced (`cli-signin-reuse.md:15,28`) | Fresh read decides identity/plan (`cli-signin-reuse.md:15`) | Returns sentinel success with `source` (`cli-signin-reuse.md:15`) |
| chatgpt-dot-bridge | Every sign-in method verifies via `DiscoveryService/ListModels` before success (`chatgpt-dot-bridge.md:13`) | `readLocalCodexAuth` only from explicit import paths; Magpie's own Codex login is ignored (test asserts) (`chatgpt-dot-bridge.md:13-14`) | Fake oauth method reads `~/.codex/auth.json` in callback (`chatgpt-dot-bridge.md:13`) |
| codex-cloud | callback runs `codex login status` (10 s) + `codex cloud list --env <env> --limit 1`; fetch re-checks `codex login status` on first request and every 60 s, coalesced, failures not cached (`cloud-agents.md:13`) | Logged-out → 401 `expired`; missing CLI/ENOENT → 401 `kept` with install guidance (`cloud-agents.md:13,25`) | Callback stores pseudo-credential on success (`cloud-agents.md:13`) |
| codexdots | authorize checks `<codexHome>/auth.json` exists and has `tokens.access_token` / `access_token` / `OPENAI_API_KEY` (`codexdots.md:14`) | Token never copied or logged (`codexdots.md:14`) | Callback returns success; `url:''`, `method:'auto'` (`codexdots.md:14`) |
| doubao-work | `doubao.waitSignedIn()` polls page `STATE` every 1.5 s up to 300 s until `signedIn && name`; per-request `#ask` checks `STATE` (`doubao-work-auth.md:13`) | Signed-in = sidebar present, no `登录` button, no `from_logout`; else throws `doubao_signed_out` with `signIn:"expired"` (`doubao-work-auth.md:13`) | Poll returns immediately; then optional `discover()` (20 s) (`doubao-work-auth.md:13`) |
| gemini-acp | Method 0 runs `opencode auth list --format json --standalone` (fallback plain `auth list`) and `opencode auth export google-ai-plan --standalone`; drift check cached 5 min (`gemini-acp-auth.md:13,15`) | If signed in, binds/reuses; second local account auto-isolated to random profile; default account backed up to `kept<sha256>` profile (`gemini-acp-auth.md:13`) | Reuses local CLI account; else starts OAuth (`gemini-acp-auth.md:13`) |
| mistral-vibe | No pre-login probe; PKCE poll or API key (`mistral-vibe-auth.md:13`) | n/a | n/a |
| colab | Method 1: if `application_default_credentials.json` parses as ADC (`adcLooksPresent`), reuses and runs `colab whoami` for email; Method 2: probes `${baseURL}/models` (5 s) (`colab-auth.md:13`) | Email via `colab whoami` regex (`colab-auth.md:13`) | Reuses existing ADC without spawning gcloud (`colab-auth.md:13`) |

### 2.1 The "already signed in" fake-oauth authorize trick

Used when the host only knows an OAuth authorize/callback pair but the plugin merely wants to import an existing local login. `authorize` returns an empty URL with `method:"auto"`; `callback` performs the file read + upstream verification and returns success.

```js
// chatgpt-dot-bridge — chatgpt-dot-bridge.md:13 (index.mjs:301-339)
authorize() {
  return { url: "", instructions, method: "auto", callback };
}
// callback: readLocalCodexAuth() -> verify via DiscoveryService/ListModels -> success

// codexdots — codexdots.md:14 (index.mjs:329-344)
// authorize returns {url:'', instructions, method:'auto', callback -> {type:'success', ...}}

// codex-cloud — cloud-agents.md:13 (codex-cloud.mjs:328-349)
// authorize returns url:"", method:"auto", instructions, optional `env` text prompt
// callback resolves env, probes codex login status + cloud list, returns success
```

agy-cli uses the other variant: a real OAuth method whose `authorize` probes first and returns `signedInAs("", plan)` (success) instead of a URL when already signed in (`agy-cli-auth.md:13`). doubao-work's authorize also returns `{url:"", method:"auto", instructions}`; its callback blocks on `waitSignedIn()` (300 s) while the user logs in inside the app (`doubao-work-auth.md:13`).

## 3. Device-code and browser login flows

| Plugin | Flow | URL / code extraction | Timeouts, cancel, already-logged-in |
|---|---|---|---|
| grok | Device code: `spawn(exe, ["login", "--device-auth"], {stdio:["ignore","pipe","pipe"]})` (`cli-signin-reuse.md:7,13`) | Returns first `https` link; `opened: opensPage()` (reported as a Magpie extension beyond the plugin-structure doc) (`cli-signin-reuse.md:13,59`) | Link wait 30 s (`LINK_WAIT`) then `child.kill()`; callback awaits CLI exit; uses CLI's own home if unsigned, else `$XDG_CONFIG_HOME/opencode-grok-auth/<random>` mode 0700 (`cli-signin-reuse.md:13,28`) |
| devin | In-process browser PKCE: loopback server on `127.0.0.1:0/callback`, `https://app.devin.ai/auth/cli/continue` with `cli_pkce_marker=1`; exchange at `ExchangeDevinCLIPKCECode` (`cli-signin-reuse.md:7,14`) | Local callback receives code; `devin auth login` appears only in error/instruction text (`cli-signin-reuse.md:7,14`) | `SIGN_IN_TIMEOUT` 10 min; server closes 5 s after done (`setTimeout(...).unref?.()`) (`cli-signin-reuse.md:28`) |
| kiro | Browser OAuth with loginMethod/startUrl/region; AWS OIDC registration for Builder ID/IdC; paste-callback for remote (`cli-signin-reuse.md:15`) | Callback ports 3128..53153 (`CALLBACK_PORTS`) (`cli-signin-reuse.md:15,28`) | 10 min timeout; `signingIn` supersedes a prior sign-in and closes it; server closes 10 s after done (`cli-signin-reuse.md:28`) |
| agy-cli | `agy acp --login` via `login.mjs` (`agy-cli-auth.md:13`) | Extracts Google URL from CLI stdout; returns `{url, instructions, method:"code", cancel, callback}`; code written to stdin (`agy-cli-auth.md:13`) | `LOGIN_WAIT_MS` 15 min; 30 s start / 60 s finish; `parallel:true` add-account method (`agy-cli-auth.md:13,22`) |
| agy-tui | `agy acp --login` with new account HOME env (`agy-tui-auth.md:13`) | Reads Google URL; returns `url`, empty instructions, `method:"code"`, callback; callback feeds pasted code to stdin (`agy-tui-auth.md:13`) | 15 m overall, 30 s start, 60 s finish; OAuth code paste, not device login (`agy-tui-auth.md:13`) |
| gemini-acp | Ephemeral `opencode serve --hostname 127.0.0.1 --port 0` with random `OPENCODE_SERVER_PASSWORD` and Basic auth (`opencode:<password>`); `POST /api/integration/google-ai-plan/connect/oauth` `{methodID:"google"}` (`gemini-acp-auth.md:13`) | Returns `{url, instructions, method:"auto" or "code", callback}`; injects `prompt=select_account` into `accounts.google.com` URLs; polls attempt or POSTs code to `/complete` (`gemini-acp-auth.md:13`) | Serve process killed on completion/cancel/abandon; max OAuth wait 10 min (`gemini-acp-auth.md:13,30`); if local CLI signed in, method 0 reuses it instead |
| mistral-vibe | PKCE S256: `POST https://console.mistral.ai/api/vibe/sign-in` → `{process_id, sign_in_url, poll_url, expires_at}` (`mistral-vibe-auth.md:13`) | Returns `{url: sign_in_url, instructions:"", method:"auto", callback}`; callback polls `poll_url` every 3 s for `status:"completed"` + `exchange_token`, then POSTs `/api/vibe/sign-in/{process_id}/exchange {exchange_token, code_verifier}` → `{api_key}` (`mistral-vibe-auth.md:13`) | 429 doubles poll interval up to 30 s; 410/expired/denied/error and `error_code 9004` handled; start failure deferred as `{type:"failed", error}` in callback (`mistral-vibe-auth.md:13`) |
| colab | `gcloud auth application-default login --no-launch-browser --scopes=... --quiet` with `BROWSER=true` (`colab-auth.md:7,13`) | URL scraped from stdout/stderr; returns `{url, method:"code", instructions, callback(code,{signal})}`; callback writes code to gcloud stdin (`colab-auth.md:7,13`) | Wait up to 60 s; callback aborts gcloud on signal; login errors `{type:"failed", error}`; if ADC already present, reuses it (`colab-auth.md:13,25`) |
| chatgpt-dot-bridge / codex-cloud / codexdots / codex-agents | No device or browser flow (`chatgpt-dot-bridge.md:13`; `cloud-agents.md:13`; `codexdots.md:14`) | — | User logs in externally with `codex login` (`cloud-agents.md:13`) |

The reports contain no user-code regexes. URL extraction is described as "first `https` link" (grok), "extracts Google URL" (agy-cli/agy-tui), "scrapes the `https://accounts.google.com/...` URL" (colab), or via `poll_url` from the vendor API (mistral-vibe).

## 4. Token refresh

| Plugin | Who refreshes | Failure handling / backoff | Serialization and persistence |
|---|---|---|---|
| agy-cli | CLI (Google) (`agy-cli-auth.md:13`) | `renewalStalled` distinguishes "never reached Google" from Google refusal; 503 + `X-Magpie-Sign-In: kept` + retryable for stalled renewal; 401 + `expired` + no-retry only on auth-required/not-signed-in/`invalid_grant` (`agy-cli-auth.md:13,25`) | 30 s sign-in cache; no refresh hook (`agy-cli-auth.md:13`) |
| agy-tui | agy (`agy-tui-auth.md:13`) | `signInKept` converts stalled renewal to 503 + `X-Magpie-Sign-In: kept`; usage returns `expired` for no home/not signed in/auth refusal, `kept` for transient/verify/old-agy, `renewed` on clean read (`agy-tui-auth.md:13,25`) | No `auth.refresh` (`agy-tui-auth.md:13`) |
| grok | CLI, via `grok models` in the CLI home; plugin never writes `auth.json` (`cli-signin-reuse.md:13,44`) | Renew when token within `REFRESH_MARGIN` 5 min or on a Grok-judged 401 (`TURNED_AWAY` regex "invalid or expired credentials"); forced via `GROK_AUTH_EARLY_INVALIDATION_SECS`. Backoff base 60 s doubling to 1 h; `Failed(SelfHealing)` quiet 30 min grace then told once, never marked expired; transient 401 → 503 `{code:"auth_refused_transient"}` + `Retry-After: 60`; unrenewed → 401 `{code:"sign_in_unrenewed"}`; `{quiet:true}` errors swallowed (`cli-signin-reuse.md:13,31`) | `refreshing` promise chain serializes all CLI runs; `renewing` Map dedupes per home (and per forced token); request-side wait capped at 15 s while the CLI run continues; state in `magpie-renewal.json` in the CLI home stores a sha256 token hash only; atomic temp+rename (`cli-signin-reuse.md:28,31,50,51`) |
| devin | None (non-expiring session token, `expires:0`) (`cli-signin-reuse.md:14`) | `live(auth)` re-reads `credentials.toml` on every request when `metadata.cli` is truthy; 401 retried once after unsigned rebuild or mapped; no expiry marking (`cli-signin-reuse.md:14,32`) | Plugin never writes CLI `credentials.toml` (`cli-signin-reuse.md:14`) |
| kiro | Plugin, for owned accounts; CLI-sourced accounts run `kiro-cli debug refresh-auth-token` first and re-read the DB (`cli-signin-reuse.md:15,28`) | HTTP per method (social `prod.<region>.auth.desktop.kiro.dev/refreshToken`, idc `oidc.<region>.amazonaws.com/token`, external-idp `tokenURL`); `auth.refresh` failures throw once per state then `told()` returns undefined until backoff next; `gone` throws `{signIn:"expired", gone:true}` once and is never retried until re-sign-in (`cli-signin-reuse.md:15,33`) | Per-account promise lock `locked`; `creds.renew` shares the lock so refresh and requests never spend one refresh token twice; `SETTLE_MS` [250,500,750] waits for another Magpie process's save after a refused refresh; write-back updates `auth_kv` in place (`PRAGMA busy_timeout 3000`) or rewrites IDE JSON via `.magpie-tmp` mode 0600 + rename (`cli-signin-reuse.md:15,28,50`) |
| chatgpt-dot-bridge | Plugin only for non-borrowed oauth; borrowed logins never refresh (`chatgpt-dot-bridge.md:16,44`) | `refreshOAuthToken` POSTs `https://auth.openai.com/oauth/token` with `{grant_type:"refresh_token", client_id:<fixed Codex CLI OAuth app id>, refresh_token}`; `refreshLead` 5 min; loader/usage/models refresh when expiring within 120 s; loader retries once with `forceRefresh` on 401 only if a refresh token exists; borrowed sources force `refreshToken=""`, so a 401 propagates and the user re-imports (`chatgpt-dot-bridge.md:16,33`) | Single-flight `inflightRefresh` + 15 s `recentRefreshed` cache; persist the whole auth object via `client.auth.set` (replaces); gateway writes refreshed tokens back to `codex-aeon-state.json` (mode 0600, atomic tmp+rename) (`chatgpt-dot-bridge.md:16-17`) |
| codex-cloud | None (`expires:0`, no `auth.refresh`) (`cloud-agents.md:13`) | Re-verifies `codex login status` every 60 s, coalesced, failed checks not cached (`cloud-agents.md:13`) | — |
| codexdots | Codex CLI itself (`CODEX_HOME=<codexHome>`) (`codexdots.md:14`) | `expires` is +1 year but there is no refresh hook (`codexdots.md:14`) | — |
| doubao-work | None; per-request page `STATE` check (`doubao-work-auth.md:13`) | `doubao_signed_out` carries `signIn:"expired"` and is re-thrown by the error mapper (`doubao-work-auth.md:13,25`) | Repo main (0.1.35, not npm 0.1.13) adds `replay.json` (`sessionid` cookie + query + UA, mode 0600, 7-day, deleted on 401/403) (`doubao-work-auth.md:13`) |
| mistral-vibe | None; expiry means re-sign-in (`mistral-vibe-auth.md:25`) | 401 + `X-Magpie-Sign-In: expired`; usage 401 → `signIn:"expired"` (`mistral-vibe-auth.md:25`) | — |
| gemini-acp | OpenCode refreshes inside its profile (`gemini-acp-auth.md:15`) | Default-account drift checked against live CLI (cached 5 min, `OPENCODE_ACP_AUTH_CACHE_MS`); mismatch or missing profile → 401 `auth_expired` + `X-Magpie-Sign-In: expired`; 401 on default account invalidates cached auth probe (`gemini-acp-auth.md:15,35`) | — |
| colab | gcloud/colab ADC on disk (`colab-auth.md:13`) | No 401 handling; never throws `signIn:"expired"` (`colab-auth.md:25`) | — |

### 4.1 The rotating-refresh-token rule

chatgpt-dot-bridge states it as the central safety rule: never spend the Codex CLI's rotating `refresh_token`. For borrowed sources (`metadata.source` in `codex-cli`, `magpie-codex`, `import`) `resolveUpstreamCredential` forces `refreshToken=""`; `auth.refresh` returns undefined; the 401 refresh-retry is skipped; on expiry the user re-imports (`chatgpt-dot-bridge.md:16,44`). The generalized rule from cli-signin-reuse: "Never write the vendor's own auth store unless the plugin is also the refresher" — grok only reads `auth.json` and delegates renewal to `grok models`; devin only reads `credentials.toml`; kiro refreshes, so it writes back atomically (`cli-signin-reuse.md:44`).

### 4.2 Torn-read protection

grok retries an empty/non-JSON `auth.json` 6 times x 100 ms and falls back to the `lastGood` Map (last whole read), explicitly without taking the CLI's flock (`cli-signin-reuse.md:28,45`). The report notes Codex's `auth.json` can likewise be caught mid-write (`cli-signin-reuse.md:45`).

## 5. Metadata extraction

- **Codex / chatgpt-dot-bridge**: metadata comes from JWT claims under namespace `https://api.openai.com/auth` plus profile: `chatgpt_account_id`, `chatgpt_user_id`, `chatgpt_plan_type`, `is_fedramp`, profile `email`, and `exp`; these become `accountId`, `email`, `plan`, `expires` (`chatgpt-dot-bridge.md:14,45`, `auth.mjs:35-72`). `idToken` is also stored in metadata. The report lists `id_token` among auth.json token fields but does not say explicitly whether claims are read from `id_token` or `access_token` (see Uncertainties).
- **grok**: `cpaClaims` decodes the JWT payload for `sub`/`exp`/`iat`/`aud`/`iss`; `saved()` uses `c.who` as `accountId` (`cli-signin-reuse.md:13`).
- **agy-cli**: `signedInEmail` reads `id_token_email` or calls Google userinfo once with the stored access token (5 s timeout, never renews); `parseStored` yields `state` (`missing`/`present`/`unknown`), `fp`, `canRenew`, `expiresAt`, `expired`, `who` (`agy-cli-auth.md:13`).
- **agy-tui**: callback reads local email/plan; `auth.same` dedupes case-insensitive email; `rememberAccount` backfills email/plan via `client.auth.set` (`agy-tui-auth.md:13`).
- **devin**: metadata `{email, plan, orgId?, teamId?, cli:"true"}`; usage syncs key/email/org/team metadata via `client.auth.set` (`cli-signin-reuse.md:14`).
- **kiro**: `accountId: "email (Google)"...`, `uid`, `plan?`, `method`, `loginProvider`, `region`, `profileArn` (`cli-signin-reuse.md:15`).
- **gemini-acp**: `accountId` = email; `auth.same = sameAccount` dedupes by `sub`, then email, then `profileId` (`gemini-acp-auth.md:13,15`).
- **colab**: `accountId: email||profile`; email from `colab whoami` regex (`colab-auth.md:13`).
- **doubao-work**: `accountId: "豆包工作 · "+name`, name from page state (`doubao-work-auth.md:13`).

### 5.1 Account / path naming precedence (highest first)

| Plugin | Precedence |
|---|---|
| chatgpt-dot-bridge | `CODEX_AUTH_PATH` > (`CODEX_HOME` or `~/.codex`)/auth.json (`chatgpt-dot-bridge.md:14`) |
| codexdots | `auth.refresh` (codexHome) > `metadata.codexHome` > `CODEX_HOME` > `~/.codex` (`codexdots.md:14`) |
| codex-cloud env | account `metadata.env` > `options.codexCloud.env` > `CODEX_HOME` or `~/.codex/.codex-global-state.json` key `electron-persisted-atom-state.cloud-aeon-sidebar-cache-v1.threads[].environments[].environmentId` (`cloud-agents.md:13`) |
| gemini-acp dedupe | `sub` > email > `profileId` (`gemini-acp-auth.md:15`) |
| colab | email > profile name (`colab-auth.md:13`) |
| agy-cli key | `"agy"` or `"agy:"+homeId` (`agy-cli-auth.md:13`) |
| agy-tui key | `"agy-tui:"+16hex` (`agy-tui-auth.md:13`) |
| codex-cloud accountId | `"env:"+env` (`cloud-agents.md:13`) |

## 6. Sign-in state semantics

Mechanics reported: `X-Magpie-Sign-In: expired` tells the host to mark the account expired; `X-Magpie-Sign-In: kept` suppresses the host's default 401 account-marking; throwing an error with `signIn:"expired"` makes the host/plugin error mapper return 401 and mark the account.

| Plugin | 401 + `X-Magpie-Sign-In: expired` | `kept` | No header / other |
|---|---|---|---|
| agy-cli | Definite auth loss: expired sign-in pre-check, auth-required, not-signed-in, `invalid_grant` (`agy-cli-auth.md:25`) | 503 + `kept` on renewal-stalled (Google not reached) (`agy-cli-auth.md:25`) | Missing `agy` → 503; disabled → 403 no-retry (`agy-cli-auth.md:25`) |
| agy-tui | 401 + `expired` for no account or signed-out account (`agy-tui-auth.md:25`) | Stalled renewal → 503 + `kept` (`agy-tui-auth.md:25`) | 403 refused; 429 quota; 503 no agy/refusal; 504 idle; 499 cancel (`agy-tui-auth.md:25`) |
| grok | `signIn:"expired"` attached only when store is empty or CLI logged a `Failed(...)` line naming ManualLogin or ProviderLogin / `invalid_grant` / revoked refresh token (`cli-signin-reuse.md:31`) | `kept()` stamps every proxied response; `auth.usage` always `signIn:"kept"` (`cli-signin-reuse.md:31`) | Transient 401 → 503 `auth_refused_transient` + `Retry-After: 60`; unrenewed → 401 `sign_in_unrenewed` (`cli-signin-reuse.md:31`) |
| devin | Never on requests (no expiry); `auth.usage` returns `expired` only when GetUserStatus says `SIGNED_OUT` (`cli-signin-reuse.md:32`) | Every proxied success and error body carries `kept` (`cli-signin-reuse.md:32`) | `auth.usage` returns `kept` on other errors, `renewed` on clean (`cli-signin-reuse.md:32`) |
| kiro | `auth.usage` returns `expired` when error is `gone` (refresh refused 400/401/403); `auth.refresh` throws `{signIn:"expired", gone:true}` once (`cli-signin-reuse.md:33`) | Success `kept()` and errors `errorResponse()` both set `kept`; Kiro's own 401 passed through kept (`cli-signin-reuse.md:33`) | `auth.usage` `renewed` on clean, `kept` otherwise (`cli-signin-reuse.md:33`) |
| chatgpt-dot-bridge | No `X-Magpie-Sign-In` header used; loader 401 marks account (host default); ASB 401 sets `signIn:"expired"`; missing token throws `signIn:"expired"` (`chatgpt-dot-bridge.md:32-33`) | Not used | `auth.usage`: `renewed` on success, `kept` on soft error, or `err.signIn`; borrowed login 401 propagates (`chatgpt-dot-bridge.md:33`) |
| codex-cloud | Logged-out wording → 401 `expired`; missing marker → 401 `expired` (`cloud-agents.md:13,25`) | Missing CLI/ENOENT → 401 `kept` with install instruction; success → `kept`; 400 refusal/429/502 → `kept` (`cloud-agents.md:25`) | `errorResponse` sets `kept` or `expired`; late SSE errors cannot set the header (`cloud-agents.md:25`) |
| codex-agents | 401 or 403 with auth error code → 401 `expired`; `provider.models` 401 throws expired (`cloud-agents.md:25`) | Other 403 → 403 `kept` "may be plan-gated"; 429 `kept`; network → 502 `kept`; success `kept` (`cloud-agents.md:25`) | — |
| codexdots | Not used; 401 thrown from `authConfig` inside `loader.fetch` as a raw error (`codexdots.md:16,28`) | `X-Magpie-Sign-In: kept` on every response (`codexdots.md:16`) | A 401 therefore never marks the account (`codexdots.md:28`) |
| doubao-work | `doubao_signed_out` thrown with `signIn:"expired"`, re-thrown by `failed(e)` (`doubao-work-auth.md:13,25`) | Usage failures `{plan:"", windows:[], error, signIn:"kept"}` (`doubao-work-auth.md:13`) | No header reported |
| mistral-vibe | Missing key → 401 + `expired` + noRetry; ACP `-32000` → 401 "Mistral refused the Vibe key: sign in again" + `expired` + noRetry; usage 401 → `signIn:"expired"` (`mistral-vibe-auth.md:25`) | Not used | `-31001` usage_limit → 429 + `retry-after` + noRetry; `-31004` → 400 noRetry; default 502 (`mistral-vibe-auth.md:25`) |
| gemini-acp | 401 `auth_expired` on not logged/signed in, authentication required, unauthorized, `invalid_grant`, expired token, please sign in; missing profile/auth drift → 401 `expired` (`gemini-acp-auth.md:15,35`) | Not used | `provider.models` throws plain `Error` for missing profile, not `signIn:"expired"` (`gemini-acp-auth.md:35`) |
| colab | Never (`colab-auth.md:25`) | `X-Magpie-Sign-In` never set; `auth.usage` always `signIn:"kept"` even on error/not-signed-in (`colab-auth.md:25`) | 503 `gpu_quota`/`engine_missing`, 409 `runtime_gone`, 403 `not_loopback`, 500 `cli_missing` (`colab-auth.md:25`) |

### 6.1 `signIn:"expired"` thrown-error convention

- cloud-agents: `normalizeError` maps `signIn:"expired"` to 401, preserves 400-599, else 502, and appends " — sign in again with magpie plugin login <id>" for 401; `chatError` defaults to `expired` for 401 and `kept` otherwise (`cloud-agents.md:25`).
- chatgpt-dot-bridge: `classifyProtocolError` maps 401 or `err.signIn === "expired"` to 401 `authentication_error`; missing token in `buildAsbHeaders` throws `signIn:"expired"`; `provider.models` rethrows if `err.signIn === "expired"` (`chatgpt-dot-bridge.md:32-33`).
- doubao-work: `doubao_signed_out` error carries `signIn:"expired"`; the central `failed(e)` rethrows any error with `e.signIn` untouched (`doubao-work-auth.md:25`).
- kiro: `gone` throws `{signIn:"expired", gone:true}` once; model-list failure throws with `signIn:"expired"` on sign-in failure (`cli-signin-reuse.md:33,54`).
- agy-cli: `classifyAgyFailure` adds `signIn:"expired"` to the 401 auth-loss case (`agy-cli-auth.md:25`).

### 6.2 Anti-patterns called out by the reports

- Hardcoding `X-Magpie-Sign-In: kept` on every response while throwing raw 401s from `fetch` and not using `signIn:"expired"` bypasses account marking (codexdots; `codexdots.md:16,28,43`).
- Never setting `X-Magpie-Sign-In` and never throwing `signIn:"expired"` (colab) leaves account expiry unmarked (`colab-auth.md:25,41`).
- Marking expired on transient errors is the opposite failure: return 503 + `kept` for renewal/network failures and 401 + `expired` only on definite auth loss (agy-cli; `agy-cli-auth.md:33`).
- Stamping `kept` on all responses is only justified when the vendor's own 401s are unreliable (grok, devin, kiro) and the plugin classifies expiry explicitly in `auth.usage`/`auth.refresh` (`cli-signin-reuse.md:31-33,52`).
- Committing HTTP 200 SSE before upstream errors are known prevents 401/403/429/5xx and `X-Magpie-Sign-In` from reaching Magpie (cloud-agents; `cloud-agents.md:25,41`; gemini-acp; `gemini-acp-auth.md:37`).

## 7. Hooks, options, concurrency, isolation

### 7.1 `auth.usage` return shapes

| Plugin | Shape / `signIn` values |
|---|---|
| agy-cli | `auth.usage` + `usageCmdOnly:true` present (`agy-cli-auth.md:13`); shape not detailed in report |
| agy-tui | Quota read only on user refresh; `signIn` = `renewed` clean / `kept` transient, verify, old-agy / `expired` no home, not signed in, Google refusal; windows mapped 5h/7d with `used`, `resetsAt`, family, pool (`agy-tui-auth.md:13,16`) |
| grok | Always `signIn:"kept"`; failures `{error, windows:[], signIn:"kept"}` (`cli-signin-reuse.md:31`) |
| devin | `signIn:"expired"` only when GetUserStatus says `SIGNED_OUT`, `"kept"` on other errors, `"renewed"` on clean (`cli-signin-reuse.md:32`) |
| kiro | `signIn:"renewed"` clean, `"expired"` when error `gone`, `"kept"` otherwise (`cli-signin-reuse.md:33`) |
| chatgpt-dot-bridge | `signIn:"renewed"` on success, `"kept"` on soft error, or `err.signIn`; never throws on rate-limit read failure (`chatgpt-dot-bridge.md:33`) |
| doubao-work | `{plan, windows}` (5 小时 / 每周 / 本月, used %, `resetsAt`, `usage_exhausted`→100); failure `{plan:"", windows:[], error, signIn:"kept"}` (`doubao-work-auth.md:13`) |
| mistral-vibe | `{plan, windows:[{name:"Month" or "API · Month", used, limit, amount, unit, resetsAt, span, aside?}]}`; 401 → `{windows:[], error:"Mistral refused the key: sign in again", signIn:"expired"}`; no key → `{windows:[], error:"not signed in", signIn:"expired"}` (`mistral-vibe-auth.md:13,25`) |
| colab | Always `signIn:"kept"`, including on error/not-signed-in (`colab-auth.md:25`) |
| cloud-agents / codexdots / gemini-acp | No `auth.usage` (`cloud-agents.md:13`; `codexdots.md:13`; `gemini-acp-auth.md:58`) |

### 7.2 `auth.options` / option switches

| Plugin | Declared switches |
|---|---|
| agy-cli | `auth.options` exposes two switches (names not given in report) (`agy-cli-auth.md:13,28`) |
| chatgpt-dot-bridge | 7 switches, `placement:"top"`: `local_proxy` (default true), `ultrafast_mode`, `fast_mode`, `max_context_window`, `max_effort`, `reasoning_summary`, `warm_thread_pool`; read live via `magpie.option(PROVIDER_ID,key)` (`chatgpt-dot-bridge.md:26,40`) |
| grok | `auth.options` switch `x_search` (`cli-signin-reuse.md:36`) |
| devin | `magpie.options` defaults `{cacheKeepaliveInterval:285, cacheKeepaliveMaxPings:6}`; `cache_keepalive` switch with zh/zh-TW/ja/de labels (`cli-signin-reuse.md:37`) |
| kiro | Two region switches `use-<region>-only` via `magpie.option`; multilingual labels/messages/hints (`cli-signin-reuse.md:38`) |
| cloud-agents | No `magpie.options`; options via `plugins.json`, validated centrally in `index.mjs:11-69` (`progress`, `maxRunMinutes`, `maxPromptBytes`, `apiBase`, `codexCloud.env`/`attempts`, `codexAgents.environment`, ...); one invalid known option poisons package load (`cloud-agents.md:28`) |
| colab | No `auth.options`/`magpie.options`; reads `provider.options` and env `MAGPIE_COLAB_GPU/ENGINE/MODEL/PROFILES/IDLE_MINUTES`; auth metadata wins (`colab-auth.md:28`) |
| agy-tui / gemini-acp / mistral-vibe | No `auth.options`; env-driven (`agy-tui-auth.md:28`; `gemini-acp-auth.md:15,56`; `mistral-vibe-auth.md:28`) |
| codexdots / doubao-work | No `auth.options`; method prompts / env vars (`codexdots.md:14`; `doubao-work-auth.md:28`) |

### 7.3 `auth.cli` install hook

- **agy-cli**: `auth.cli` gives Magpie install/installed; manifest base `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/`, `<platform>.json` validated for URL and 128-hex sha512, tar member `antigravity`, min versions `1.5.19` (agy), `1.5.22` (usage), `1.5.0` (login) (`agy-cli-auth.md:13,28`).
- **agy-tui**: `auth.cli` exposes install (`index.mjs:6929-6941`); same manifest; helper minimums TUI `0.1.5027`, tools `0.1.5217` (`agy-tui-auth.md:28`).
- **mistral-vibe**: `{name:"Mistral Vibe", manual:"uv tool install mistral-vibe", installed: resolveVibeAcp().file !== null, install({signal,progress})}`; pinned `VIBE_VERSION`/`MIN_VIBE_VERSION` 3.2.0, per-platform SHA-256, single-flight install with 120 s timeout. Report warns this hook is absent from the saved plugin-structure docs snapshot (`mistral-vibe-auth.md:13,28,33`).
- **gemini-acp**: `auth.cli` exposes OpenCode install status/install; installs pinned OpenCode 2.6.7 from npm `@opencode/cli-<target>` with per-target sha512; never overrides a user-installed OpenCode; source has no runtime version gate (`gemini-acp-auth.md:13,42`).
- **grok**: README claims Magpie installs Grok Build, but the tarball has no installer execution — only `INSTALL` command strings; treat auto-install as unimplemented (`cli-signin-reuse.md:36,60`).
- **codex-cloud**: no binary install; requires `codex` on PATH and external `codex login` (`cloud-agents.md:28`).

### 7.4 Concurrency declarations

| Plugin | Declared limits |
|---|---|
| agy-cli | `magpie.maxConcurrency:16`; pool cap `maxProcs()` default 16 (`AGY_BRIDGE_MAX_PROCS`) (`agy-cli-auth.md:22,28`) |
| agy-tui | `magpie.maxConcurrency:4`; up to 3 spares (`agy-tui-auth.md:22,28`) |
| cloud-agents | `auth.maxConcurrency:4` on both Codex providers; package `magpie.maxConcurrency:4` (`cloud-agents.md:22,28`) |
| codexdots | In-plugin `active` Set capped at `MAX_WORKERS=4` → immediate 429 "All four workers are busy"; `magpie.maxConcurrency:4` (`codexdots.md:25,31`) |
| doubao-work | `magpie.maxConcurrency:1`, `auth.maxConcurrency:1`, plus internal promise-chain queue (`doubao-work-auth.md:22,28,33`) |
| mistral-vibe | `magpie.maxConcurrency:8`; `VIBE_BRIDGE_MAX_PROCS` default 8; `VIBE_BRIDGE_SESSIONS_PER_PROC` default 1 (`mistral-vibe-auth.md:22,28`) |
| gemini-acp | `magpie.maxConcurrency:3`; 3 warm sessions/account, 6 total (`OPENCODE_ACP_MAX_PROCS`, `OPENCODE_ACP_MAX_TOTAL_PROCS`); one shared worker per account (`gemini-acp-auth.md:28,40`) |
| grok / devin / kiro / chatgpt-dot-bridge / colab | None declared (`cli-signin-reuse.md:39`; `chatgpt-dot-bridge.md:29`; `colab-auth.md:22,28`) |

### 7.5 Multi-account / profile isolation

| Plugin | Isolated home / dir | Env handling |
|---|---|---|
| codexdots | Subscription: `CODEX_HOME=<codexHome>`, `HOME=homedir()`; API-key: `CODEX_HOME=state/codex`, `HOME=state`, state dir 0700 outside workspace; SQLite owner hash scoped by `sha256("subscription:"+codexHome)` or upstream key (`codexdots.md:14-15,22`) | Env limited to PATH/HOME/CODEX_HOME (plus `BRIDGE_UPSTREAM_KEY` in API-key mode); `-c shell_environment_policy.inherit="none"` (`codexdots.md:14-15`) |
| agy-cli | Account homes under state dir `agy-bridge`; new HOME per added account (`MAX_ADD_LOGINS` 8) (`agy-cli-auth.md:13`) | Strips `MAGPIE_*`; defaults `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `AGY_CLI_AUTO_COMPACT_OVERRIDE=100%` (`agy-cli-auth.md:28`) |
| agy-tui | `$XDG_STATE_HOME/agy-tui/accounts/<16hex>` or `~/.local/state/agy-tui/accounts/<16hex>`; per-account `magpie-models.json` (`agy-tui-auth.md:7,16`) | Strips `MAGPIE_*`; sets HOME/USERPROFILE, TERM, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, `AGY_CLI_DISABLE_AUTO_UPDATE=true` (`agy-tui-auth.md:7`) |
| mistral-vibe | `VIBE_HOME=<dataDir>/home`; `TMPDIR/TEMP/TMP=<runDir>/tmp`; dataDir `%LOCALAPPDATA%\magpie-mistral-vibe` or `$XDG_DATA_HOME/magpie-mistral-vibe` (`mistral-vibe-auth.md:7,22`) | Strips `VIBE_*` (except `VIBE_BRIDGE_*`) and `MISTRAL_API_KEY`; sets `VIBE_TEST_DISABLE_KEYRING=1`, auto-update/telemetry/session-logging/titles off, `VIBE_INCLUDE_PROJECT_CONTEXT=false`, `VIBE_INCLUDE_COMMIT_SIGNATURE=false`, `VIBE_ENABLED_TOOLS=["host_*"]` (`mistral-vibe-auth.md:7`) |
| gemini-acp | `~/.local/state/magpie-google-ai-plan/accounts/<profileId>` (or `OPENCODE_ACP_ACCOUNTS_DIR`) with data/config/state/cache, mode 700/600; default account uses local CLI auth; default backed up to `kept<sha256>` (`gemini-acp-auth.md:13,15`) | `OPENCODE_DISABLE_FILEWATCHER=1`, `OPENCODE_DISABLE_MODELS_FETCH=1`, `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1`; ledger `made-sessions.json` (`gemini-acp-auth.md:32`) |
| grok | `GROK_HOME` or `~/.grok`; plugin-private `$XDG_CONFIG_HOME/opencode-grok-auth/<random>` mode 0700 (`cli-signin-reuse.md:13,28`) | Removes `GROK_HOME`, `GROK_AUTH_PATH`, `GROK_AUTH_PROVIDER_COMMAND`, `GROK_AUTH_EXPIRED`; sets `GROK_HOME` (`cli-signin-reuse.md:46`) |
| devin | `%APPDATA%\devin\credentials.toml` or `$XDG_DATA_HOME/devin/credentials.toml`; private `$XDG_CACHE_HOME/opencode-devin-auth/<sha256(key)[:16]>/devin/credentials.toml` mode 0600 (`cli-signin-reuse.md:14,28`) | Deletes inherited `XDG_DATA_HOME`/`APPDATA` and sets both to the per-account private dir (`cli-signin-reuse.md:46`) |
| colab | `<config>/magpie-colab/profiles/<slug>/` (slug = sanitized name + 8-hex sha256), dirs 0700; `CLOUDSDK_CONFIG=<profile>/gcloud`, `GOOGLE_APPLICATION_CREDENTIALS=<adcFile>`, `COLAB_ACCOUNT=<profile name>` (`colab-auth.md:7,13`) | Machine-wide `CLOUDSDK_CONFIG`/`GOOGLE_APPLICATION_CREDENTIALS` stripped; `PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring`; HOME left alone for `~/.ssh` (`colab-auth.md:7,13`) |
| doubao-work | Plugin-owned Chromium profile `<dataDir>/profile`; dataDir `%LOCALAPPDATA%\magpie-doubao-work`, `~/Library/Application Support/magpie-doubao-work`, XDG, or `DOUBAO_WORK_HOME`; `doubaowork/` subfolder (`doubao-work-auth.md:13,22`) | Spawns app with `--remote-debugging-port=<port> --user-data-dir=<dataDir>/profile` (`doubao-work-auth.md:7`) |

## 8. Most reusable code patterns

1. **Sentinel success object**: store a marker plus non-secret metadata and leave real tokens with the CLI/app. Shapes in §1.1; the three recurring sentinels are `access:"codex-cli"` + `refresh:"codex-cli"` + `expires:0` (codex-cloud), `refresh: codexHome` repurposed as a path (codexdots), and `source:"kiro-cli"|"kiro-ide"` + empty tokens (kiro) (`cli-signin-reuse.md:43`).
2. **Fake-oauth already-signed-in authorize**: `authorize()` returns `{url:"", instructions, method:"auto", callback}`; `callback` reads the local credential, verifies it upstream, and returns success (`chatgpt-dot-bridge.md:13`; `codexdots.md:14`; `cloud-agents.md:13`).
3. **Probe function**: cheapest read-only CLI check, explicit timeout, parse real output rather than trusting exit code only.
   ```text
   agy-cli:       agy models                                  (15 s; nonempty lines)
   codex-cloud:   codex login status                          (10 s) + codex cloud list --env <env> --limit 1
   devin:         devin auth status                           (30 s kill)
   gemini-acp:    opencode auth list --format json --standalone
                  opencode auth export google-ai-plan --standalone
   grok:          grok models                                 (30 s; exits 0 even on failed renewal ->
                                                               read logs/unified.jsonl filtered by pid)
   ```
4. **Login URL / code extraction**: grok takes the first `https` link from `grok login --device-auth` and sets `opened: opensPage()`; agy-cli/agy-tui take the Google URL from `agy acp --login` and write the pasted code to stdin; colab scrapes `https://accounts.google.com/...` from gcloud stdout/stderr and writes the code to stdin; mistral-vibe polls `poll_url` every 3 s and exchanges `exchange_token` (`cli-signin-reuse.md:13`; `agy-cli-auth.md:13`; `colab-auth.md:7,13`; `mistral-vibe-auth.md:13`). No report documents a user-code regex.
5. **JWT claim decoder** (Codex): read the `https://api.openai.com/auth` claim object plus profile.
   ```text
   chatgpt_account_id -> accountId
   chatgpt_user_id    -> userId
   chatgpt_plan_type  -> plan
   is_fedramp         -> isFedramp
   profile.email      -> email
   exp                -> expires
   ```
   Source: `chatgpt-dot-bridge.md:14,45` (`auth.mjs:35-72`). grok's `cpaClaims` decodes `sub`/`exp`/`iat`/`aud`/`iss` (`cli-signin-reuse.md:13`).
6. **Torn-read retry**: retry an empty/non-JSON credential file 6 times x 100 ms, fall back to the last good copy, do not take the CLI's lock (`cli-signin-reuse.md:28,45`).
7. **Single-flight / serialized refresh**: grok chains CLI runs (`refreshing`) and dedupes per home (`renewing`); chatgpt-dot-bridge uses `inflightRefresh` + a 15 s `recentRefreshed` cache; kiro uses a per-account promise lock shared with `creds.renew` and waits `SETTLE_MS` [250,500,750] for another process's save (`cli-signin-reuse.md:28,50`; `chatgpt-dot-bridge.md:16`).
8. **Persistent backoff state**: store only a sha256 token hash in `magpie-renewal.json` inside the CLI home, base 60 s doubling to 1 h, with a 30-min quiet grace for self-healing failures, because each Magpie CLI invocation starts a fresh plugin host (`cli-signin-reuse.md:51`).
9. **Error mapper with explicit sign-in state**: cloud-agents `chatError(status,msg,signIn)` defaults to `expired` for 401 else `kept`, `normalizeError` maps `signIn:"expired"` to 401, and `errorResponse` sets `X-Magpie-Sign-In: kept|expired` (`cloud-agents.md:25`).

## Uncertainties and version-specific notes

- **Report wording**: `cli-signin-reuse.md:13,31` contains the corrupted token "triggers" in two grok refresh sentences; the fact sheet paraphrases those as "renewal" without quoting it.
- **Codex JWT source**: `chatgpt-dot-bridge.md` names the `https://api.openai.com/auth` claim fields and lists `id_token` in auth.json, but does not state explicitly whether the claims are decoded from `id_token` or `access_token` (`auth.mjs:35-72`).
- **Unnamed options**: agy-cli's two `auth.options` switches and its `auth.usage` return shape are not detailed in `agy-cli-auth.md`.
- **Version-specific**: doubao-work `replay.json` and the `checkin` hook exist only in GitHub main 0.1.35, not npm 0.1.13 (`doubao-work-auth.md:13,28`); codex-cloud status parsing is called constructed-only/unverified in its README while source comments claim live captures (`cloud-agents.md:25,28`); `auth.cli` on mistral-vibe and gemini-acp and grok's `opened:true` are absent from the saved plugin-structure docs snapshot and should be verified against the target Magpie build (`mistral-vibe-auth.md:33`; `gemini-acp-auth.md:56`; `cli-signin-reuse.md:59`).
- **Runtime caveat**: codexdots requires Node ≥22.13 for `node:sqlite`; compatibility under the Bun plugin host is unverified (`codexdots.md:31,44`).
- **Publishing caveat**: several inspected packages were 404 on public npm and were read from GitHub tarballs or the repo `dist` branch (agy-cli-auth, agy-tui, gemini-acp, colab, mistral-vibe, codexdots) (`agy-cli-auth.md:1`; `agy-tui-auth.md:1`; `gemini-acp-auth.md:1`; `colab-auth.md:1`; `mistral-vibe-auth.md:1`; `codexdots.md:1`).
