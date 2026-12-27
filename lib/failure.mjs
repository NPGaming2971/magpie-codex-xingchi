// Failure classification and HTTP error responses shared by both transports.
import { installHint } from "./install.mjs"

export function brief(s) {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 300)
}

// codex TurnError/codexErrorInfo -> {status, signIn} | null.
export function httpStatusOfError(errObj) {
  const info = errObj && typeof errObj === "object" ? errObj.codexErrorInfo ?? null : null
  const fromStatus = (n) => {
    n = Number(n)
    if (!Number.isInteger(n) || n < 400 || n > 599) return null
    return { status: n, signIn: n === 401 ? "expired" : "kept" }
  }
  if (info && typeof info === "object") {
    for (const k of ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"]) {
      const v = info[k]
      if (v && typeof v === "object" && v.httpStatusCode != null) return fromStatus(v.httpStatusCode)
    }
  }
  if (typeof info === "string") {
    if (info === "unauthorized") return { status: 401, signIn: "expired" }
    if (info === "badRequest") return { status: 400, signIn: "kept" }
    if (info === "modelNotFound") return { status: 404, signIn: "kept" }
    if (info === "usageLimitExceeded" || info === "rateLimitExceeded") return { status: 429, signIn: "kept" }
    if (info === "contextWindowExceeded") return { status: 400, signIn: "kept" }
    // Measured on 0.180.0: an upstream HTTP 500 becomes `internalServerError` with codex's canned
    // "high demand" message; `serverOverloaded` is codex's overload signal -> 503.
    if (info === "serverOverloaded") return { status: 503, signIn: "kept" }
    if (info === "internalServerError") return { status: 500, signIn: "kept" }
    if (info === "tooManyDenials") return { status: 403, signIn: "kept" }
  }
  if (info && typeof info === "object") {
    for (const v of Object.values(info)) {
      if (v && typeof v === "object" && v.httpStatusCode != null) return fromStatus(v.httpStatusCode)
    }
  }
  return null
}

// `codex exec --json` has no codexErrorInfo, only message text. Upstream 5xx is passed through
// verbatim (codex rewrites HTTP 500 to its canned "high demand" sentence) so the harness owns retry.
export function classifyExecFailure(r) {
  if (r.spawnError?.code === "ENOENT") return { status: 503, signIn: "kept", message: `Codex CLI not found on the Magpie host. ${installHint()}` }
  if (r.spawnError) return { status: 502, signIn: "kept", message: `Failed to start codex: ${brief(r.spawnError.message)}` }
  const parts = [r.failed?.message, r.fatal, r.stderr].map((x) => String(x ?? "").trim()).filter(Boolean)
  const dedup = parts.filter((v, i, a) => a.indexOf(v) === i && !a.some((o, j) => j < i && o.includes(v)))
  const blob = dedup.join("\n")
  if (r.timedOut === "abort") return { status: 499, signIn: "kept", message: "Cancelled." }
  const st5 = /\bunexpected status (5\d\d)\b/.exec(blob)
  if (st5) return { status: Number(st5[1]), signIn: "kept", message: `Xingchi refused the request: ${brief(blob)}` }
  if (/experiencing high demand, which may cause temporary errors/i.test(blob)) return { status: 500, signIn: "kept", message: `Xingchi refused the request: ${brief(blob)}` }
  if (/not logged in/i.test(blob)) return { status: 401, signIn: "expired", message: "Codex CLI is not signed in — run `codex login` on the Magpie host." }
  if (/\b401\b|unauthorized|invalid (api )?key|invalid_api_key|expired token|authentication/i.test(blob)) return { status: 401, signIn: "expired", message: `Xingchi refused the relay key: ${brief(blob)}` }
  if (/\b402\b|payment required|insufficient.*(balance|credit|quota)|dedicated balance/i.test(blob)) return { status: 402, signIn: "kept", message: `Xingchi requires credit: ${brief(blob)}` }
  if (/\b429\b|rate.?limit|too many requests|quota exceeded/i.test(blob)) return { status: 429, signIn: "kept", message: `Xingchi rate/quota limit: ${brief(blob)}` }
  if (/not supported by any configured account|no configured account/i.test(blob)) return { status: 404, signIn: "kept", message: `Model not available for this relay key's group: ${brief(blob)}` }
  if (/client_not_allowed|missing_engine_fingerprint|codex_cli_only|仅支持最新交互式|编程客户端使用|无头批处理|non-interactive/i.test(blob)) return { status: 403, signIn: "kept", message: `Xingchi rejected the client identity: ${brief(blob)}` }
  if (/session_turn_limit|模型已?回复\s*\d+\s*轮|已满\s*\d+\s*轮/i.test(blob)) return { status: 400, signIn: "kept", message: `Xingchi session turn limit hit: ${brief(blob)}` }
  if (/\b403\b|forbidden|not allowed|not available|unsupported model|user-agent|client reject|not assigned to any group/i.test(blob)) return { status: 403, signIn: "kept", message: `Xingchi rejected this request/model: ${brief(blob)}` }
  if (/\b404\b|model.*(not found|does not exist|not exist)/i.test(blob)) return { status: 404, signIn: "kept", message: `Model not available on xingchi: ${brief(blob)}` }
  if (/context.*(window|length)|prompt is too long|maximum context|too many tokens|input exceeds the maximum length|input_too_large/i.test(blob)) return { status: 400, signIn: "kept", message: `Context overflow: ${brief(blob)}` }
  if (r.timedOut === "hard" || r.timedOut === "startup" || r.timedOut === "idle") return { status: 504, signIn: "kept", message: `codex ${r.timedOut === "hard" ? "turn" : r.timedOut === "idle" ? "idle" : "startup"} timed out.` }
  if (r.truncated) return { status: 502, signIn: "kept", message: "codex output exceeded the size cap." }
  return { status: 502, signIn: "kept", message: `codex failed (exit ${r.exitCode}): ${brief(blob) || "no error details"}` }
}

// app-server outcome (or T3Error) -> {status, signIn, message}. codexErrorInfo wins; otherwise the
// xingchi text vocabulary runs over the propagated error text.
export function appServerFailure(o) {
  const errObj = o?.error ?? o?.raw ?? null
  const msg = String(errObj?.message ?? o?.message ?? "")
  const kind = o?.kind
  if (kind === "aborted") return { status: 499, signIn: "kept", message: "Cancelled." }
  if (kind === "expired") return { status: 408, signIn: "kept", message: "Tool continuation expired before the harness answered the tool calls." }
  if (kind === "timeout") return { status: 504, signIn: "kept", message: "codex turn timed out." }
  // Codex rejects dynamic tool specs / thread params locally before any HTTP request: a
  // deterministic request-shape error (400) so Magpie does not retry it across every account.
  if (/thread\/start failed:|dynamic tool (name|namespace|input schema)|duplicate dynamic tool/i.test(msg)) {
    return { status: 400, signIn: "kept", message: `codex rejected tool/turn parameters locally (no relay request sent): ${brief(msg)}` }
  }
  if (kind === "crashed") return { status: 502, signIn: "kept", message: `codex app-server exited (${brief(msg) || "crash"}).` }
  if (kind === "interrupted") return { status: 502, signIn: "kept", message: "codex turn interrupted before producing any content." }
  const info = httpStatusOfError(errObj)
  if (info) return { status: info.status, signIn: info.signIn, message: `Xingchi refused the request: ${brief(msg) || `HTTP ${info.status}`}` }
  const f = classifyExecFailure({ failed: msg ? { message: msg } : null, fatal: "", stderr: "", exitCode: null })
  return { status: f.status, signIn: f.signIn, message: f.message.replace(/^codex failed \(exit [^)]*\): /, "codex turn failed: ") }
}

// 5xx: tell Magpie not to re-ask the same account (failover to other accounts still happens).
// 429: Retry-After. 400: no-retry.
export function errHeaders(status) {
  if (status >= 500) return { "x-should-retry": "false" }
  if (status === 429) return { "retry-after": "30" }
  if (status === 400) return { "x-magpie-no-retry": "true" }
  return {}
}

export const errType = (status, signIn) => status === 429 ? "rate_limit_error" : status === 401 ? "authentication_error" : signIn === "expired" ? "authentication_error" : "provider_error"

export function jsonError(status, message, { signIn = "kept", headers = {} } = {}) {
  return new Response(JSON.stringify({ error: { message, type: status === 429 ? "rate_limit_error" : status === 401 ? "authentication_error" : "provider_error", code: String(status) } }), {
    status,
    headers: { "content-type": "application/json", "x-magpie-sign-in": signIn, ...headers },
  })
}

export function errorResponse(failure) {
  return jsonError(failure.status, failure.message, { signIn: failure.signIn, headers: errHeaders(failure.status) })
}

export function cancelled() {
  return jsonError(499, "Cancelled.")
}
