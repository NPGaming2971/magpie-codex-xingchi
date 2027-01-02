// codex exec transport (T2): spawn one `codex exec --json` per request, yield parsed JSONL events.
import { spawn, spawnSync } from "node:child_process"

// Build the exec argv for one turn. "-" makes codex read the prompt from stdin (never argv).
// NOTE: do NOT pass --ignore-user-config — the private CODEX_HOME/config.toml IS the
// model-provider definition (spike proof: custom provider + env_key, no codex login needed).
export function execArgs({ model, effort, workDir, extraArgs, serviceTier, images, reasoningSummary, verbosity }) {
  const rs = String(reasoningSummary || "").trim().toLowerCase()
  const a = [    "exec", "--json",
    "--skip-git-repo-check", "--ephemeral", "--ignore-rules",
    "-C", workDir,
    "-s", "read-only",
    "-c", 'approval_policy="never"',
    "--web-search", "disabled",
    "--no-subagents",
    "--reasoning-summary", rs && rs !== "none" ? rs : "none",
    "--disable", "shell_tool", "--disable", "view_image",
    "--color", "never",
  ]
  const vb = String(verbosity || "").trim().toLowerCase()
  if (["low", "medium", "high"].includes(vb)) a.push("--verbosity", vb)
  // -i attaches images to the initial prompt (measured: reaches the relay as Responses
  // input_image). Repeatable; files must exist (created by handleRequest, removed on release).
  for (const f of Array.isArray(images) ? images : []) a.push("-i", String(f))
  if (model) a.push("-m", String(model))
  // `effort` is the request policy's codex effort (persistent->max + loopproxy wire override;
  // ultra and max passed natively to codex, which maps ultra per catalog to xhigh or max).
  if (effort) a.push("--effort", String(effort))
  if (serviceTier) a.push("--service-tier", String(serviceTier))
  // NOTE: max_output_tokens is deliberately NOT forwarded: `codex -c model_max_output_tokens=…`
  // is rejected as an unknown configuration field on 0.180.0 (measured), and no dedicated
  // flag exists. The relay's model default applies.
  if (Array.isArray(extraArgs) && extraArgs.length) a.push(...extraArgs.map(String))
  a.push("--", "-")
  return a
}

// Windows npm shims (.cmd/.bat) cannot be spawned without cmd.exe.
// cmd.exe quoting rules (documented cmd /c): do NOT pass /s — with /s and >2 quote characters
// cmd strips the first and last quote of the whole command line and breaks every argument
// (measured on Windows: codex.cmd "debug" "models" became "codex.cmd" "debug" ... not found,
// silently disabling model_catalog_json on Windows). Without /s, cmd strips only the outermost
// pair of quotes around the whole command, so wrap the full command in one outer pair and quote
// each argument separately; escape cmd metacharacters inside tokens (^ escape) or strip them.
export function toSpawnInvocation(binary, args) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(binary)) {
    const q = (s) => {
      const t = String(s).replace(/["\r\n]/g, " ").replace(/([&|<>^()%!])/g, "^$1").trim()
      return /\s/.test(t) ? `"${t}"` : t
    }
    const line = [binary, ...args].map(q).join(" ")
    return {
      cmd: process.env.ComSpec || "cmd.exe",
      argv: ["/d", "/v:off", "/c", `"${line}"`],
      verbatim: true,
    }
  }
  return { cmd: binary, argv: args.map(String) }
}

// SIGKILL the whole process group (POSIX, detached) or the process tree (Windows taskkill);
// plain child.kill() leaks codex grandchildren on Windows (codexdots lesson).
export function killTree(child, graceMs = 1500) {
  if (!child || child.exitCode != null || child.signalCode) return
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true }).on("error", () => {})
    } else {
      try { process.kill(-child.pid, "SIGKILL") } catch { try { child.kill("SIGKILL") } catch {} }
    }
  } catch {}
  const t = setTimeout(() => { try { if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL") } catch {} }, graceMs)
  t.unref?.()
}

// Reap detached children if the host exits/restarts/crashes mid-turn — a detached child
// is a process-group leader and would otherwise survive reparented to init.
const liveChildren = new Set()
function track(child) {
  liveChildren.add(child)
  // Drop the reference on every terminal event: a spawn failure emits only 'error' (no 'exit'),
  // and a child whose stdio was inherited/closed may emit 'close' first.
  const done = () => { liveChildren.delete(child) }
  child.once("exit", done)
  child.once("close", done)
  child.once("error", done)
}
// T3 (lib/appserver.mjs) pools long-lived children through the same reaper.
export function trackChild(child) { track(child) }
// Number of tracked children still considered live; exposed for leak tests.
export function liveChildCount() { return liveChildren.size }
let reaperRegistered = false
export function reapOnExit() {
  if (reaperRegistered) return
  reaperRegistered = true
  process.once("exit", () => {
    for (const child of liveChildren) {
      if (child.exitCode == null && child.signalCode == null) {
        try {
          if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" })
          else { try { process.kill(-child.pid, "SIGKILL") } catch {} }
        } catch {}
      }
    }
  })
}

/**
 * Run one `codex exec` turn: spawn with closed-stdin prompt, parse JSONL as it arrives.
 * opts: { binary, args, prompt, env, workDir, timeoutMs, firstEventMs, idleMs, maxBytes, onEvent, signal }
 * Resolves { events, usage, finalMessage, failed, fatal, stderr, exitCode, spawnError, timedOut, truncated }
 */
export async function runTurn(opts) {
  const {
    binary, args, prompt, env, timeoutMs = 600000, firstEventMs = 60000, idleMs = 300000,
    maxBytes = 8 * 1024 * 1024, onEvent, signal,
  } = opts
  const { cmd, argv, verbatim: invocationVerbatim } = toSpawnInvocation(binary, args)
  reapOnExit()
  const child = spawn(cmd, argv, {
    cwd: opts.workDir, env, stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32", windowsHide: true, shell: false,
    ...(invocationVerbatim ? { windowsVerbatimArguments: true } : {}),
  })
  track(child)

  const events = []
  let stderrTail = ""
  let bytes = 0
  let truncated = false
  let timedOut = null
  let carry = ""
  let sawFirstEvent = false
  let lastActivity = Date.now()
  const startedAt = Date.now()

  const handleLine = (line) => {
    const t = line.trim()
    if (!t) return
    let obj
    try { obj = JSON.parse(t) } catch { return } // tolerate non-JSON noise lines
    if (obj && typeof obj.type === "string") {
      if (!sawFirstEvent) { sawFirstEvent = true; onFirstEvent?.() }
      events.push(obj)
      try { onEvent?.(obj) } catch {}
    }
  }
  const consume = (chunk) => {
    bytes += chunk.length
    if (bytes > maxBytes && !truncated) { truncated = true; killTree(child); return }
    if (truncated) return
    carry += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)
    let idx
    while ((idx = carry.indexOf("\n")) >= 0) { handleLine(carry.slice(0, idx)); carry = carry.slice(idx + 1) }
  }
  child.stdout.on("data", (c) => { lastActivity = Date.now(); consume(c) })
  child.stderr.on("data", (c) => { lastActivity = Date.now(); stderrTail = (stderrTail + (Buffer.isBuffer(c) ? c.toString("utf8") : String(c))).slice(-8000) })
  child.stdin.on("error", () => {}) // EPIPE if codex exits before reading

  const interval = setInterval(() => {
    if (child.exitCode != null || child.signalCode != null) return
    if (!sawFirstEvent && firstEventMs > 0 && Date.now() - startedAt > firstEventMs) { timedOut = "startup"; killTree(child); return }
    if (sawFirstEvent && idleMs > 0 && Date.now() - lastActivity > idleMs) { timedOut = "idle"; killTree(child); return }
  }, 2000)
  interval.unref?.()
  const hard = setTimeout(() => { timedOut = "hard"; killTree(child) }, Math.max(timeoutMs, firstEventMs, 1000))
  hard.unref?.()

  const onFirstEvent = () => { if (timedOut === "startup") timedOut = null }
  const aborter = () => { timedOut = timedOut || "abort"; killTree(child) }
  if (signal) { if (signal.aborted) aborter(); else signal.addEventListener("abort", aborter, { once: true }) }

  try { child.stdin.write(prompt ?? "") } catch {}
  try { child.stdin.end() } catch {}

  const outcome = await new Promise((resolve) => {
    let settled = false
    const done = (spawnErr) => { if (!settled) { settled = true; resolve(spawnErr) } }
    child.once("error", (e) => done(e))
    child.once("exit", () => done(null))
  })

  if (carry.trim()) handleLine(carry)
  carry = ""
  // On some platforms a final stdout chunk arrives after 'exit'; give the stream one tick to drain.
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => {
    if (child.stdout.readableEnded || child.stdout.readableLength === 0) return r()
    const t = setTimeout(r, 50); child.stdout.once("end", () => { clearTimeout(t); r() })
  })

  clearInterval(interval)
  clearTimeout(hard)
  if (signal) signal.removeEventListener("abort", aborter)

  let finalMessage = null
  for (const e of events) {
    if (e.type === "item.completed" && e.item?.type === "agent_message" && typeof e.item.text === "string") finalMessage = e.item.text
    if (e.type === "turn.started") finalMessage = null
  }
  const usageEv = [...events].reverse().find((e) => e.type === "turn.completed" && e.usage)
  // `error` events can be transient (codex emits "Reconnecting... waiting for network" while it
  // retries); only an error that came AFTER the last turn.started and has no later success is fatal.
  const lastTurnStart = [...events].reverse().findIndex((e) => e.type === "turn.started")
  const tail = lastTurnStart >= 0 ? events.slice(events.length - 1 - lastTurnStart) : events
  const fatalEv = [...tail].reverse().find((e) => e.type === "error" && !/reconnecting|waiting for network/i.test(String(e.message ?? "")))?.message ?? null
  const turnFailed = [...tail].reverse().find((e) => e.type === "turn.failed")?.error ?? null
  return {
    events,
    exitCode: outcome ? null : child.exitCode,
    spawnError: outcome ?? null,
    timedOut, truncated,
    stderr: stderrTail,
    finalMessage,
    usage: usageEv?.usage ?? null,
    failed: turnFailed,
    fatal: fatalEv,
  }
}
