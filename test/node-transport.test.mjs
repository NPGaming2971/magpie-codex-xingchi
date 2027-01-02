// Node relay transport (lib/node-transport.mjs + lib/node-fetch-child.mjs): unit tests for the
// enablement decision, node discovery and child env allowlist, plus loopback round-trip,
// streaming, abort/cancel, spawn-failure and plugin-level T3/T2 integration tests.
// Offline: every server binds 127.0.0.1:0; no external network.
import { test } from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import zlib from "node:zlib"
import http from "node:http"
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { EventEmitter, getEventListeners } from "node:events"
import { fileURLToPath } from "node:url"
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { CodexXingchiPlugin } from "../index.mjs"
import { findNode, nodeChildEnv, probeNodeVersion, resolveNodeTransport, createNodeFetch, DEFAULT_CHILD_SCRIPT, CHILD_DONE_MARKER, MIN_NODE_MAJOR } from "../lib/node-transport.mjs"
import { liveChildCount, trackChild } from "../lib/runner.mjs"
import { startLoopProxy } from "../lib/loopproxy.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const isWin = process.platform === "win32"
const FAKE = path.join(here, isWin ? "fake-codex.cmd" : "fake-codex.mjs")
const FAKE_AS = path.join(here, isWin ? "fake-app-server.cmd" : "fake-app-server.mjs")
const VIRTUAL_API = "codexxingchi://local/v1"
const KEY = "sk-node-relay-key"
const NODE = process.execPath

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeoutMs = 8000, stepMs = 25) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > timeoutMs) throw new Error("until: timeout after " + timeoutMs + "ms")
    await sleep(stepMs)
  }
}
function tempDir(t, prefix = "cx-node-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}
// Fixture child program (used through createNodeFetch's childScript option).
function fixture(t, name, source) {
  const dir = tempDir(t, "cx-node-fx-")
  const file = path.join(dir, name)
  writeFileSync(file, source)
  return file
}
// Loopback HTTP stand-in: records every request (method, url, headers, raw body) and hands the
// response to `handler(req, res, rec)`.
async function serve(t, handler) {
  const got = []
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const rec = { method: req.method, url: req.url, headers: req.headers, raw: Buffer.concat(chunks) }
      got.push(rec)
      try { Promise.resolve(handler(req, res, rec)).catch(() => { try { res.destroy() } catch {} }) } catch { try { res.destroy() } catch {} }
    })
  })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  t.after(async () => { try { srv.closeAllConnections?.() } catch {}; await new Promise((r) => srv.close(r)) })
  return { url: `http://127.0.0.1:${srv.address().port}`, got }
}
// Wrap the real spawn to observe children (liveness after abort/cancel, env passed).
function captureSpawn() {
  const children = []
  const calls = []
  const spawnImpl = (...args) => { calls.push(args); const c = spawn(...args); children.push(c); return c }
  return { children, calls, spawnImpl }
}
const exitedOf = (child) => child.exitCode != null || child.signalCode != null
const waitExit = (child) => until(() => exitedOf(child), 8000, 20)
const readAll = async (body) => {
  const reader = body.getReader()
  const chunks = []
  for (;;) { const n = await reader.read(); if (n.done) break; chunks.push(Buffer.from(n.value)) }
  return Buffer.concat(chunks)
}
// Per-account directory hash the plugin uses for T3 homes (`as-<acct>`).
const acctOf = (key) => createHash("sha256").update(String(key)).digest("hex").slice(0, 16)
// Pretend to be the Bun plugin host: resolveNodeTransport reads process.versions at plugin creation.
function withBunVersion(t, value) {
  const prev = Object.getOwnPropertyDescriptor(process.versions, "bun")
  Object.defineProperty(process.versions, "bun", { value, configurable: true, writable: true, enumerable: true })
  t.after(() => {
    if (prev) Object.defineProperty(process.versions, "bun", prev)
    else try { delete process.versions.bun } catch {}
  })
}
// Make every in-process host fetch fail loudly: with the Node relay transport enabled the only
// code that may reach the mock relay is a Node child process. A silent fall-back to the host
// fetch then fails the test instead of passing through a regular fetch.
function guardGlobalFetch(t) {
  const prev = globalThis.fetch
  globalThis.fetch = async (u) => { throw new Error("network guard: unexpected host fetch " + String(u)) }
  t.after(() => { globalThis.fetch = prev })
}
// Close the plugin first, then remove its data dir (Windows keeps files locked until the pooled
// app-server child, killed by close(), has really exited), retrying the remove briefly.
async function closeAndRemove(p, dir) {
  try { p.close() } catch {}
  await sleep(80)
  for (let i = 0; i < 20; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return } catch { await sleep(100) }
  }
}

// ---------------------------------------------------------------------------------------------
// Enablement, discovery, child env

test("resolveNodeTransport: auto needs a Bun host and a working node binary; on forces; off disables", () => {
  const node = { XINGCHI_NODE: NODE }
  const v24 = { probeVersionImpl: () => ({ major: 24, minor: 22, patch: 3, text: "v24.22.3" }) }
  // plugin default (auto) on the Bun plugin host with node available
  let r = resolveNodeTransport({ option: "", siteDefault: "auto", versions: { bun: "1.5.0" }, env: node, ...v24 })
  assert.deepEqual({ mode: r.mode, enabled: r.enabled, nodePath: r.nodePath, warn: r.warn }, { mode: "auto", enabled: true, nodePath: NODE, warn: false })
  assert.match(r.reason, /Bun host with node v24\.22\.3 available/)
  // auto under Node (the test runner / any Node host): host fetch already is Node, stay off silently
  r = resolveNodeTransport({ option: undefined, siteDefault: "auto", versions: { node: "24.22.1" }, env: node, findNodeImpl: () => { throw new Error("must not look for node") } })
  assert.equal(r.enabled, false)
  assert.equal(r.warn, false)
  // auto on Bun without node: degraded, warns once
  r = resolveNodeTransport({ option: "auto", siteDefault: "auto", versions: { bun: "1.5.0" }, env: {}, findNodeImpl: () => "" })
  assert.equal(r.enabled, false)
  assert.equal(r.warn, true)
  assert.match(r.reason, /no node executable/)
  // explicit XINGCHI_NODE that is not a file is reported as such
  r = resolveNodeTransport({ option: "on", siteDefault: "off", versions: { node: "24" }, env: { XINGCHI_NODE: "/nope/node" }, findNodeImpl: (env) => findNode(env), ...v24 })
  assert.equal(r.enabled, false)
  assert.equal(r.warn, true)
  assert.match(r.reason, /XINGCHI_NODE is not a Node executable/)
  // a candidate that is not a working node, or is older than v22, is rejected with a warning
  r = resolveNodeTransport({ option: "on", siteDefault: "off", versions: { node: "24" }, env: node, probeVersionImpl: () => null })
  assert.equal(r.enabled, false)
  assert.equal(r.warn, true)
  assert.match(r.reason, /not usable \(node --version failed\)/)
  r = resolveNodeTransport({ option: "on", siteDefault: "off", versions: { node: "24" }, env: node, probeVersionImpl: () => ({ major: 20, minor: 11, patch: 0, text: "v20.11.0" }) })
  assert.equal(r.enabled, false)
  assert.equal(r.warn, true)
  assert.match(r.reason, /node v20\.11\.0 .* is too old \(need >= 22\)/)
  // "on" forces the transport under any runtime; site default off stays off
  r = resolveNodeTransport({ option: "on", siteDefault: "off", versions: { node: "24" }, env: node, ...v24 })
  assert.equal(r.enabled, true)
  assert.equal(r.mode, "on")
  r = resolveNodeTransport({ option: "", siteDefault: "off", versions: { bun: "1.5.0" }, env: node, findNodeImpl: () => { throw new Error("must not look for node") } })
  assert.equal(r.enabled, false)
  assert.equal(r.warn, false)
  // explicit option overrides the site default both ways
  r = resolveNodeTransport({ option: "off", siteDefault: "auto", versions: { bun: "1.5.0" }, env: node, findNodeImpl: () => { throw new Error("must not look for node") } })
  assert.equal(r.enabled, false)
  r = resolveNodeTransport({ option: "auto", siteDefault: "off", versions: { bun: "1.5.0" }, env: node, ...v24 })
  assert.equal(r.enabled, true)
  // boolean / string spellings
  for (const [opt, want] of [[true, "on"], ["true", "on"], ["1", "on"], ["yes", "on"], [false, "off"], ["false", "off"], ["0", "off"], ["no", "off"], ["AUTO", "auto"]]) {
    const x = resolveNodeTransport({ option: opt, siteDefault: "off", versions: { bun: "1.5.0" }, env: node, ...v24 })
    assert.equal(x.mode, want, `option ${String(opt)}`)
    assert.equal(x.enabled, want !== "off", `option ${String(opt)} enabled`)
  }
  // unknown value falls back to the site default
  r = resolveNodeTransport({ option: "bogus", siteDefault: "off", versions: { bun: "1.5.0" }, env: node, ...v24 })
  assert.equal(r.mode, "off")
  // the version probe is handed the allowlisted env only (no NODE_OPTIONS / secrets / proxies)
  let probeArgs = null
  r = resolveNodeTransport({
    option: "on", siteDefault: "off", versions: { node: "24" },
    env: { XINGCHI_NODE: NODE, NODE_OPTIONS: "--require x", MAGPIE_WEB_KEY: "secret", HTTPS_PROXY: "http://p:1" },
    probeVersionImpl: (p, opts) => { probeArgs = { p, opts }; return { major: 24, minor: 0, patch: 0, text: "v24.0.0" } },
  })
  assert.equal(r.enabled, true)
  assert.equal(probeArgs.p, NODE)
  assert.ok(probeArgs.opts && probeArgs.opts.env && typeof probeArgs.opts.env === "object", "probe receives an env")
  for (const k of ["NODE_OPTIONS", "MAGPIE_WEB_KEY", "HTTPS_PROXY", "XINGCHI_NODE"]) assert.equal(probeArgs.opts.env[k], undefined, `probe env drops ${k}`)
})

test("probeNodeVersion: parses the real node --version; rejects broken output, failures and old binaries", () => {
  const real = probeNodeVersion(NODE)
  assert.ok(real && Number.isInteger(real.major), "real node reports a version")
  assert.ok(real.major >= MIN_NODE_MAJOR, `test runner node ${real.text} meets the transport floor`)
  assert.match(real.text, /^v\d+\.\d+\.\d+$/)
  assert.equal(probeNodeVersion("/definitely/not/node"), null)
  const fake = (r) => probeNodeVersion("node", { spawnSyncImpl: () => r })
  assert.deepEqual(fake({ status: 0, stdout: "v22.1.0\n" }), { major: 22, minor: 1, patch: 0, text: "v22.1.0" })
  assert.equal(fake({ status: 1, stdout: "v22.1.0\n" }), null)
  assert.equal(fake({ status: 0, stdout: "not a version\n" }), null)
  assert.equal(fake({ status: 0, stdout: "v22.1.0\n", error: new Error("ETIMEDOUT") }), null)
  assert.equal(probeNodeVersion("node", { spawnSyncImpl: () => { throw new Error("boom") } }), null)
  // the probe runs under the same allowlisted env as the request child: a host NODE_OPTIONS,
  // proxy vars or keys never reach it
  let seenOpts = null
  const spy = probeNodeVersion("node", {
    spawnSyncImpl: (cmd, args, opts) => { seenOpts = opts; return { status: 0, stdout: "v24.0.0\n" } },
    env: { PATH: "/bin", NODE_OPTIONS: "--require x", MAGPIE_WEB_KEY: "secret", HTTPS_PROXY: "http://p:1", XINGCHI_RELAY_KEY: "sk" },
  })
  assert.deepEqual(spy, { major: 24, minor: 0, patch: 0, text: "v24.0.0" })
  assert.equal(seenOpts.env.PATH, "/bin")
  for (const k of ["NODE_OPTIONS", "MAGPIE_WEB_KEY", "HTTPS_PROXY", "XINGCHI_RELAY_KEY"]) assert.equal(seenOpts.env[k], undefined, `probe env drops ${k}`)
})

test("findNode: XINGCHI_NODE is authoritative; bare names and PATH scan resolve; quotes honored", (t) => {
  const dir = tempDir(t, "cx-node-bin-")
  const fake = path.join(dir, isWin ? "node.exe" : "node")
  writeFileSync(fake, "")
  assert.equal(findNode({ XINGCHI_NODE: fake }), path.resolve(fake))
  // set but missing: no silent PATH fallback
  assert.equal(findNode({ XINGCHI_NODE: path.join(dir, "missing-node"), PATH: dir }), "")
  // PATH scan (no XINGCHI_NODE); quoted PATH entries are common on Windows
  assert.equal(findNode({ PATH: `"${dir}"${path.delimiter}${path.join(dir, "nope")}` }), path.join(dir, isWin ? "node.exe" : "node"))
  assert.equal(findNode({ Path: dir }), path.join(dir, isWin ? "node.exe" : "node"))
  assert.equal(findNode({ PATH: "" }), "")
  // a bare command name in XINGCHI_NODE is looked up on PATH; a missing bare name is ""
  assert.equal(findNode({ XINGCHI_NODE: "node", PATH: dir }), path.join(dir, isWin ? "node.exe" : "node"))
  assert.equal(findNode({ XINGCHI_NODE: "node", PATH: "" }), "")
  // relative XINGCHI_NODE resolves against cwd (fixture kept under cwd so the relative paths
  // exist on every drive, including when the temp dir is on another volume)
  const relDir = mkdtempSync(path.join(process.cwd(), ".cx-node-rel-"))
  try {
    const relFake = path.join(relDir, isWin ? "node.exe" : "node")
    writeFileSync(relFake, "")
    const rel = path.relative(process.cwd(), relFake)
    assert.equal(findNode({ XINGCHI_NODE: rel }), path.resolve(relFake))
    assert.equal(findNode({ XINGCHI_NODE: path.join(".cx-node-rel-missing", "node") }), "", "missing relative path is authoritative (no PATH fallback)")
  } finally {
    try { rmSync(relDir, { recursive: true, force: true }) } catch {}
  }
  // Bun.which is consulted on the Bun host before PATH, with the env PATH forwarded explicitly
  const prevBun = globalThis.Bun
  try {
    let whichArgs = null
    globalThis.Bun = { which: (name, opts) => { whichArgs = { name, opts }; return name === "node" ? fake : null } }
    assert.equal(findNode({ PATH: "" }), fake)
    assert.deepEqual(whichArgs, { name: "node", opts: { PATH: "" } })
    assert.equal(findNode({ PATH: "/custom/bin" }), fake)
    assert.deepEqual(whichArgs, { name: "node", opts: { PATH: "/custom/bin" } })
  } finally {
    if (prevBun === undefined) delete globalThis.Bun
    else globalThis.Bun = prevBun
  }
  // Windows: Bun.which resolves PATHEXT shims (.cmd/.bat) that Node cannot spawn without a
  // shell; only a real .exe is accepted from Bun.which, otherwise the PATH scan decides.
  if (isWin) {
    const shimDir = tempDir(t, "cx-node-shim-")
    writeFileSync(path.join(shimDir, "node.cmd"), "@echo off\r\n")
    const exeDir = tempDir(t, "cx-node-exe-")
    writeFileSync(path.join(exeDir, "node.exe"), "")
    const prev = globalThis.Bun
    try {
      globalThis.Bun = { which: () => path.join(shimDir, "node.cmd") }
      assert.equal(findNode({ PATH: exeDir }), path.join(exeDir, "node.exe"))
    } finally {
      if (prev === undefined) delete globalThis.Bun
      else globalThis.Bun = prev
    }
  }
})

test("nodeChildEnv: allowlist only — MAGPIE_* keys, relay keys and proxy vars never reach the child", () => {
  const env = {
    PATH: "/bin", Path: "/bin2", HOME: "/h", TMPDIR: "/t", TMP: "/t2", TEMP: "/t3", LANG: "C.UTF-8",
    SystemRoot: "C:\\Windows", COMSPEC: "cmd.exe", USERPROFILE: "C:\\Users\\x",
    NODE_EXTRA_CA_CERTS: "/ca.pem", SSL_CERT_FILE: "/cafile", SSL_CERT_DIR: "/cadir",
    MAGPIE_WEB_KEY: "secret", MAGPIE_ADDR: "http://magpie", XINGCHI_RELAY_KEY: "sk-relay",
    OPENAI_API_KEY: "sk-openai", ANTHROPIC_API_KEY: "sk-ant", HTTPS_PROXY: "http://proxy:8080",
    HTTP_PROXY: "http://proxy:8080", ALL_PROXY: "socks5://p:1", NODE_OPTIONS: "--require x", NODE_USE_ENV_PROXY: "1",
  }
  const out = nodeChildEnv(env)
  for (const k of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "SystemRoot", "COMSPEC", "USERPROFILE", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    assert.equal(out[k], env[k], `keeps ${k}`)
  }
  for (const k of ["MAGPIE_WEB_KEY", "MAGPIE_ADDR", "XINGCHI_RELAY_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NODE_OPTIONS", "NODE_USE_ENV_PROXY"]) {
    assert.equal(out[k], undefined, `drops ${k}`)
  }
  // case-insensitive allowlist key matching (Windows env casing)
  assert.equal(nodeChildEnv({ path: "/x", magpie_key: "s" }).path, "/x")
  assert.equal(nodeChildEnv({ path: "/x", magpie_key: "s" }).magpie_key, undefined)
})

test("the real child runs with the allowlisted env only", async (t) => {
  const s = await serve(t, (req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("ok") })
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, {
    spawnImpl: cap.spawnImpl,
    env: { PATH: process.env.PATH, MAGPIE_WEB_KEY: "magpie-secret", XINGCHI_RELAY_KEY: "sk-secret" },
  })
  const res = await nf(s.url + "/env")
  assert.equal(await res.text(), "ok")
  assert.equal(cap.calls.length, 1)
  const childEnv = cap.calls[0][2].env
  assert.equal(childEnv.MAGPIE_WEB_KEY, undefined)
  assert.equal(childEnv.XINGCHI_RELAY_KEY, undefined)
  assert.equal(childEnv.PATH, process.env.PATH)
  // argv carries only the child script path: no URL, headers or body
  assert.deepEqual(cap.calls[0][1], [DEFAULT_CHILD_SCRIPT])
  await waitExit(cap.children[0])
})

test("runner tracking: failed spawns are never tracked; real children leave the registry on exit", async (t) => {
  assert.equal(liveChildCount(), 0, "no tracked children before this test")
  // failed spawn (missing binary): no 'spawn' event, no pid — must not be tracked
  const missDir = mkdtempSync(path.join(os.tmpdir(), "cx-node-track-"))
  try {
    const missing = path.join(missDir, isWin ? "node.exe" : "node")
    await assert.rejects(() => createNodeFetch(missing)("http://127.0.0.1:9/x"), (e) => e?.code === "ENOENT")
    assert.equal(liveChildCount(), 0, "failed spawn leaves no tracked child")
  } finally { try { rmSync(missDir, { recursive: true, force: true }) } catch {} }

  // a real in-flight child is tracked while alive and removed once it exits
  const script = fixture(t, "track-me.mjs", `process.stdin.resume(); setInterval(() => {}, 1000)`)
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl, childScript: script })
  const ac = new AbortController()
  const pending = nf("http://127.0.0.1:9/hang", { signal: ac.signal })
  await until(() => liveChildCount() === 1, 4000, 10)
  assert.equal(exitedOf(cap.children[0]), false)
  ac.abort()
  await assert.rejects(() => pending, (e) => e?.name === "AbortError")
  await waitExit(cap.children[0])
  await until(() => liveChildCount() === 0, 4000, 10)

  // the registry also releases on 'error' (spawn failure) and 'close' (stdio closed)
  for (const ev of ["error", "close"]) {
    const ee = new EventEmitter()
    trackChild(ee)
    assert.equal(liveChildCount(), 1)
    ee.emit(ev, new Error("boom"))
    assert.equal(liveChildCount(), 0, `'${ev}' removes the child from the registry`)
  }
})

// ---------------------------------------------------------------------------------------------
// Request/response fidelity

test("round-trips method, identity headers and binary body bytes verbatim", async (t) => {
  const s = await serve(t, (req, res, rec) => {
    res.writeHead(200, { "content-type": "application/json", "x-custom": "kept" })
    res.end(JSON.stringify({ len: rec.raw.length }))
  })
  const nf = createNodeFetch(NODE)
  const body = Buffer.from([0, 1, 2, 10, 13, 255, 0x7b, 0x0a, 0x22, 0x00, 0x80])
  const headers = {
    authorization: "Bearer sk-relay",
    "user-agent": "codex_cli_rs/0.180.0",
    originator: "codex_cli_rs",
    version: "0.180.0",
    "session-id": "th-42",
    "x-client-request-id": "th-42-req-1",
    "x-codex-turn-metadata": "{\"turn_id\":\"t1\",\"sandbox\":\"read-only\"}",
    "content-type": "application/json",
    accept: "text/event-stream",
    "accept-encoding": "zstd,gzip",
  }
  const res = await nf(s.url + "/v1/responses?x=1", { method: "POST", headers, body })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("x-custom"), "kept")
  assert.match(res.headers.get("content-type"), /application\/json/)
  assert.deepEqual(await res.json(), { len: body.length })
  const g = s.got[0]
  assert.equal(g.method, "POST")
  assert.equal(g.url, "/v1/responses?x=1")
  for (const [k, v] of Object.entries(headers)) assert.equal(g.headers[k], v, `header ${k}`)
  assert.equal(Buffer.compare(g.raw, body), 0, "body bytes are identical")
})

test("transport-level request headers are dropped; codex identity headers pass verbatim", async (t) => {
  const s = await serve(t, (req, res) => { res.writeHead(200); res.end("ok") })
  const nf = createNodeFetch(NODE)
  const body = JSON.stringify({ model: "gpt-6-sol" })
  const res = await nf(s.url + "/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer sk-relay",
      "user-agent": "codex_cli_rs/0.180.0",
      originator: "codex_cli_rs",
      "session-id": "th-7",
      "x-client-request-id": "th-7-req-1",
      "x-codex-turn-metadata": "{\"turn_id\":\"t1\"}",
      "x-keep-me": "1",
      host: "evil.example",
      "content-length": "9999",
      expect: "100-continue",
      connection: "keep-alive, x-drop-me",
      "keep-alive": "timeout=5",
      "x-drop-me": "1",
    },
    body,
  })
  assert.equal(await res.text(), "ok")
  const g = s.got[0]
  assert.equal(g.headers.authorization, "Bearer sk-relay")
  assert.equal(g.headers["user-agent"], "codex_cli_rs/0.180.0")
  assert.equal(g.headers.originator, "codex_cli_rs")
  assert.equal(g.headers["session-id"], "th-7")
  assert.equal(g.headers["x-client-request-id"], "th-7-req-1")
  assert.equal(g.headers["x-codex-turn-metadata"], "{\"turn_id\":\"t1\"}")
  assert.equal(g.headers["x-keep-me"], "1")
  assert.equal(g.headers.host, `127.0.0.1:${new URL(s.url).port}`, "host comes from the URL, not the caller")
  assert.equal(g.headers["content-length"], String(Buffer.byteLength(body)), "content-length recomputed from the body")
  assert.equal(g.headers.expect, undefined)
  assert.equal(g.headers["keep-alive"], undefined)
  assert.equal(g.headers["x-drop-me"], undefined, "Connection-named token dropped")
  assert.equal(Buffer.compare(g.raw, Buffer.from(body)), 0)
})

test("Request input: method, headers and body are honored; signal comes from init or the Request", async (t) => {
  const s = await serve(t, (req, res, rec) => { res.writeHead(200); res.end(req.method + ":" + rec.raw.toString("utf8") + ":" + (req.headers["x-test"] || "")) })
  const nf = createNodeFetch(NODE)
  const req = new Request(s.url + "/r", { method: "POST", headers: { "x-test": "yes", "content-type": "text/plain" }, body: "req-body" })
  const res = await nf(req)
  assert.equal(await res.text(), "POST:req-body:yes")

  // a Request carries its own signal: a pre-aborted one rejects without spawning
  const cap = captureSpawn()
  const strict = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl })
  const aborted = new AbortController(); aborted.abort()
  await assert.rejects(() => strict(new Request(s.url + "/r", { signal: aborted.signal })), (e) => e?.name === "AbortError")
  assert.equal(cap.calls.length, 0, "pre-aborted Request spawns nothing")
  // an explicit init.signal: null detaches from the Request's signal (fetch/Request semantics)
  const ac = new AbortController()
  const detached = await strict(new Request(s.url + "/r", { signal: ac.signal }), { signal: null })
  ac.abort()
  assert.equal(await detached.text(), "GET::")
  assert.equal(cap.calls.length, 1)
  // the Request's own signal, aborted while its body is still being read: no spawn after the abort
  const ac2 = new AbortController()
  const stalled = new ReadableStream({ start() {} }) // never produces a chunk
  const req2 = new Request(s.url + "/never", { method: "POST", body: stalled, duplex: "half", signal: ac2.signal })
  const pending = strict(req2)
  await sleep(60)
  assert.equal(cap.calls.length, 1, "still reading the Request body")
  ac2.abort()
  await assert.rejects(() => pending, (e) => e?.name === "AbortError")
  assert.equal(cap.calls.length, 1, "no child spawned after the abort")
})

test("GET/HEAD: no body is allowed; a body is rejected before spawning", async (t) => {
  const s = await serve(t, (req, res) => { res.writeHead(200); res.end(req.method + ":" + (req.url || "")) })
  const nf = createNodeFetch(NODE)
  assert.equal(await (await nf(s.url + "/g")).text(), "GET:/g")
  assert.equal(await (await nf(s.url + "/h", { method: "HEAD" })).text(), "")
  const cap = captureSpawn()
  const strict = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl })
  await assert.rejects(() => strict(s.url + "/g", { method: "GET", body: "x" }), /GET request cannot have a body/)
  await assert.rejects(() => strict(s.url + "/h", { method: "HEAD", body: "" }), /HEAD request cannot have a body/)
  assert.equal(cap.calls.length, 0, "no child spawned for GET/HEAD with a body")
})

test("a non-AbortSignal signal is rejected before spawning", async () => {
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl })
  await assert.rejects(() => nf("http://127.0.0.1:9/x", { signal: {} }), /signal must be an AbortSignal/)
  await assert.rejects(() => nf("http://127.0.0.1:9/x", { signal: "abort" }), /signal must be an AbortSignal/)
  assert.equal(cap.calls.length, 0)
})

test("abort while a Request body is still being read rejects immediately and spawns nothing", async () => {
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl })
  const ac = new AbortController()
  const stream = new ReadableStream({ start() {} }) // never produces a chunk
  const req = new Request("http://127.0.0.1:9/never", { method: "POST", body: stream, duplex: "half" })
  const pending = nf(req, { signal: ac.signal })
  await sleep(60)
  assert.equal(cap.calls.length, 0, "still reading the Request body")
  ac.abort()
  await assert.rejects(() => pending, (e) => e?.name === "AbortError")
  assert.equal(cap.calls.length, 0, "no child spawned after the abort")
})

test("body input types: string, Buffer/Uint8Array, ArrayBuffer; unsupported types throw before spawn", async (t) => {
  const s = await serve(t, (req, res, rec) => { res.writeHead(200); res.end(rec.raw.toString("utf8")) })
  const nf = createNodeFetch(NODE)
  assert.equal(await (await nf(s.url + "/a", { method: "POST", body: "héllo" })).text(), "héllo")
  assert.equal(await (await nf(s.url + "/b", { method: "POST", body: new Uint8Array([104, 105]) })).text(), "hi")
  assert.equal(await (await nf(s.url + "/c", { method: "POST", body: new TextEncoder().encode("ab").buffer })).text(), "ab")
  assert.equal(s.got.length, 3)
  const cap = captureSpawn()
  const strict = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl })
  await assert.rejects(() => strict(s.url + "/d", { method: "POST", body: new ReadableStream({ start(c) { c.close() } }) }), /unsupported request body type/)
  await assert.rejects(() => strict(s.url + "/e", { method: "POST", body: new URLSearchParams({ a: "1" }) }), /unsupported request body type/)
  assert.equal(cap.calls.length, 0, "no child spawned for unsupported bodies")
})

test("POST with no body and POST with an empty body both reach the server as an empty POST", async (t) => {
  const s = await serve(t, (req, res, rec) => { res.writeHead(200); res.end(`${req.method}:${rec.raw.length}`) })
  const nf = createNodeFetch(NODE)
  assert.equal(await (await nf(s.url + "/post-empty", { method: "POST" })).text(), "POST:0")
  assert.equal(await (await nf(s.url + "/post-empty", { method: "POST", body: "" })).text(), "POST:0")
})

test("request body of 2 MB and response stream of 2 MB arrive intact", async (t) => {
  const payload = Buffer.alloc(2 * 1024 * 1024)
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251
  const s = await serve(t, (req, res, rec) => {
    if (req.url === "/big-echo") { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(rec.raw); return }
    res.writeHead(200, { "content-type": "application/octet-stream" })
    let off = 0
    const pump = () => {
      while (off < payload.length) {
        const chunk = payload.subarray(off, off + 65536)
        off += chunk.length
        if (!res.write(chunk)) { res.once("drain", pump); return }
      }
      res.end()
    }
    pump()
  })
  const nf = createNodeFetch(NODE)
  const back = await readAll((await nf(s.url + "/big-echo", { method: "POST", body: payload })).body)
  assert.equal(back.length, payload.length)
  assert.equal(Buffer.compare(back, payload), 0)
  const streamed = await readAll((await nf(s.url + "/big-stream")).body)
  assert.equal(streamed.length, payload.length)
  assert.equal(Buffer.compare(streamed, payload), 0)
})

test("SSE streams chunk-by-chunk: the first chunk arrives before the server sends the second", async (t) => {
  let release
  const gate = new Promise((r) => { release = r })
  const s = await serve(t, async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write("data: one\n\n")
    await gate
    res.write("data: two\n\n")
    res.end()
  })
  const nf = createNodeFetch(NODE)
  const res = await nf(s.url + "/stream")
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  const first = await Promise.race([
    reader.read(),
    sleep(5000).then(() => { throw new Error("first chunk did not arrive while the server held the second") }),
  ])
  assert.equal(first.done, false)
  const firstText = dec.decode(first.value)
  assert.match(firstText, /data: one/)
  assert.doesNotMatch(firstText, /data: two/)
  release()
  let rest = ""
  for (;;) { const n = await reader.read(); if (n.done) break; rest += dec.decode(n.value) }
  assert.match(rest, /data: two/)
})

test("compressed responses: gzip, br and zstd bodies are decoded and content-encoding/content-length dropped", async (t) => {
  const plain = Buffer.from("compressed-response-body ".repeat(64))
  const codecs = {
    gzip: (b) => zlib.gzipSync(b),
    br: (b) => zlib.brotliCompressSync(b),
  }
  if (typeof zlib.zstdCompressSync === "function") codecs.zstd = (b) => zlib.zstdCompressSync(b)
  const s = await serve(t, (req, res) => {
    const enc = req.url.slice(1)
    const comp = codecs[enc](plain)
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": enc, "content-length": comp.length, "x-keep": "1" })
    res.end(comp)
  })
  const nf = createNodeFetch(NODE)
  for (const enc of Object.keys(codecs)) {
    const res = await nf(`${s.url}/${enc}`)
    assert.equal(res.status, 200, enc)
    assert.equal(res.headers.get("content-encoding"), null, `${enc}: content-encoding stripped`)
    assert.equal(res.headers.get("content-length"), null, `${enc}: content-length stripped`)
    assert.equal(res.headers.get("x-keep"), "1", `${enc}: other headers kept`)
    assert.equal(Buffer.compare(Buffer.from(await res.arrayBuffer()), plain), 0, `${enc}: body decoded`)
  }
})

test("unknown content-encoding: body stays raw and content-encoding/content-length are kept", async (t) => {
  const raw = Buffer.from("not-really-compressed")
  const s = await serve(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": "x-weird", "content-length": raw.length })
    res.end(raw)
  })
  const nf = createNodeFetch(NODE)
  const res = await nf(s.url + "/weird")
  assert.equal(res.headers.get("content-encoding"), "x-weird")
  assert.equal(res.headers.get("content-length"), String(raw.length))
  assert.equal(Buffer.compare(Buffer.from(await res.arrayBuffer()), raw), 0)
})

test("content-encoding with an empty segment (\"gzip,\") stays raw like undici: headers kept, bytes untouched", async (t) => {
  const plain = Buffer.from("segment-decision-payload ".repeat(32))
  const gz = zlib.gzipSync(plain)
  const s = await serve(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip,", "content-length": gz.length })
    res.end(gz)
  })
  const nf = createNodeFetch(NODE)
  const res = await nf(s.url + "/gz-empty")
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-encoding"), "gzip,", "encoding header kept")
  assert.equal(res.headers.get("content-length"), String(gz.length), "compressed length kept")
  assert.equal(Buffer.compare(Buffer.from(await res.arrayBuffer()), gz), 0, "body is the raw gzip bytes")
})

test("non-2xx status, 204, 205, 304 and HEAD are passed through faithfully", async (t) => {
  const gate = { error: { code: "client_tls_fingerprint_mismatch", message: "gate", type: "permission_error" } }
  const s = await serve(t, (req, res) => {
    if (req.url === "/403") { res.writeHead(403, { "content-type": "application/json" }); res.end(JSON.stringify(gate)); return }
    if (req.url === "/204") { res.writeHead(204, { "x-empty": "yes" }); res.end(); return }
    if (req.url === "/205") { res.writeHead(205, { "x-reset": "yes" }); res.end(); return }
    if (req.url === "/304") { res.writeHead(304, { etag: "\"v1\"" }); res.end(); return }
    if (req.method === "HEAD") { res.writeHead(200, { "content-type": "text/plain", "content-length": "5", "content-encoding": "gzip" }); res.end(); return }
    res.writeHead(500, { "content-type": "text/plain" }); res.end("boom")
  })
  const nf = createNodeFetch(NODE)
  const r403 = await nf(s.url + "/403")
  assert.equal(r403.status, 403)
  assert.deepEqual(await r403.json(), gate)
  const r204 = await nf(s.url + "/204")
  assert.equal(r204.status, 204)
  assert.equal(r204.body, null)
  assert.equal(r204.headers.get("x-empty"), "yes")
  const r205 = await nf(s.url + "/205")
  assert.equal(r205.status, 205)
  assert.equal(r205.body, null)
  assert.equal(r205.headers.get("x-reset"), "yes")
  const r304 = await nf(s.url + "/304")
  assert.equal(r304.status, 304)
  assert.equal(r304.body, null)
  assert.equal(r304.headers.get("etag"), "\"v1\"")
  const rHead = await nf(s.url + "/head", { method: "HEAD" })
  assert.equal(rHead.status, 200)
  assert.equal(rHead.body, null)
  assert.equal(rHead.headers.get("content-length"), "5")
  assert.equal(rHead.headers.get("content-encoding"), "gzip", "HEAD is never decoded, so its encoding headers stay")
  const r500 = await nf(s.url + "/500")
  assert.equal(r500.status, 500)
  assert.equal(await r500.text(), "boom")
})

test("redirect modes: manual unfollowed (init or Request), default follows, POST 307 keeps the body, invalid mode rejected", async (t) => {
  const s = await serve(t, (req, res, rec) => {
    if (req.url === "/redirect") { res.writeHead(302, { location: "/target" }); res.end(); return }
    if (req.url === "/post307") { res.writeHead(307, { location: "/echo" }); res.end(); return }
    if (req.url === "/echo") { res.writeHead(200, { "content-type": "text/plain" }); res.end(`${req.method}:${rec.raw.toString("utf8")}`); return }
    res.writeHead(200, { "content-type": "text/plain" }); res.end("target")
  })
  const nf = createNodeFetch(NODE)
  const manual = await nf(s.url + "/redirect", { redirect: "manual" })
  assert.equal(manual.status, 302)
  assert.equal(manual.headers.get("location"), "/target")
  assert.equal(await manual.text(), "")
  // a Request carries its own redirect mode; init.redirect overrides it
  const reqManual = await nf(new Request(s.url + "/redirect", { redirect: "manual" }))
  assert.equal(reqManual.status, 302)
  assert.equal(await reqManual.text(), "")
  const reqForced = await nf(new Request(s.url + "/redirect", { redirect: "manual" }), { redirect: "follow" })
  assert.equal(reqForced.status, 200)
  assert.equal(await reqForced.text(), "target")
  const followed = await nf(s.url + "/redirect")
  assert.equal(followed.status, 200)
  assert.equal(await followed.text(), "target")
  // 307 keeps method and body across the redirect
  const post = await nf(s.url + "/post307", { method: "POST", body: "payload" })
  assert.equal(post.status, 200)
  assert.equal(await post.text(), "POST:payload")
  assert.equal(s.got.filter((g) => g.url === "/target").length, 2, "only the two followed requests reach /target")
  // redirect: "error" rejects like fetch does
  await assert.rejects(() => nf(s.url + "/redirect", { redirect: "error" }), /exited before response headers/)
  // an unknown redirect mode is rejected before spawning; an explicit null is not "absent"
  const cap = captureSpawn()
  const strict = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl })
  await assert.rejects(() => strict(s.url + "/redirect", { redirect: "bogus" }), /invalid redirect mode/)
  await assert.rejects(() => strict(s.url + "/redirect", { redirect: null }), /invalid redirect mode/)
  assert.equal(cap.calls.length, 0, "no child spawned for an invalid redirect mode")
})

// ---------------------------------------------------------------------------------------------
// Abort, cancel and child lifecycle

test("pre-aborted signal rejects without spawning", async () => {
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl })
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(() => nf("http://127.0.0.1:9/never", { signal: ac.signal }), (e) => e?.name === "AbortError")
  assert.equal(cap.calls.length, 0)
})

test("abort while waiting for headers rejects and kills a child that ignores its stdin", async (t) => {
  // The child drains stdin but never answers and never exits on stdin EOF: only the parent's
  // SIGKILL ends it, so this fails if abort only closes stdin / removes the listener.
  const script = fixture(t, "stubborn-hang.mjs", `process.stdin.resume(); setInterval(() => {}, 1000)`)
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl, childScript: script })
  const ac = new AbortController()
  const pending = nf("http://127.0.0.1:9/hang", { signal: ac.signal })
  await until(() => cap.children.length === 1)
  await sleep(80)
  assert.equal(exitedOf(cap.children[0]), false, "child is still alive before the abort")
  ac.abort()
  await assert.rejects(() => pending, (e) => e?.name === "AbortError")
  await waitExit(cap.children[0])
})

test("abort mid-stream errors the reader and kills a child that ignores its stdin", async (t) => {
  const script = fixture(t, "stubborn-stream.mjs", [
    `process.stdin.resume()`,
    `const line = JSON.stringify({ status: 200, statusText: "OK", headers: [["content-type", "text/event-stream"]], decoded: false })`,
    `process.stdout.write(line + "\\n" + "data: one\\n\\n")`,
    `setInterval(() => {}, 1000)`,
  ].join("\n"))
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl, childScript: script })
  const ac = new AbortController()
  const res = await nf("http://127.0.0.1:9/stream", { signal: ac.signal })
  const reader = res.body.getReader()
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /data: one/)
  assert.equal(exitedOf(cap.children[0]), false, "child is still alive before the abort")
  ac.abort()
  await assert.rejects(() => reader.read(), (e) => e?.name === "AbortError")
  await waitExit(cap.children[0])
})

test("aborting a Request's own signal mid-stream errors the reader and kills the child", async (t) => {
  const s = await serve(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write("data: one\n\n") // then hold the stream open
  })
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl })
  const ac = new AbortController()
  const res = await nf(new Request(s.url + "/stream", { signal: ac.signal }))
  const reader = res.body.getReader()
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /data: one/)
  ac.abort()
  await assert.rejects(() => reader.read(), (e) => e?.name === "AbortError")
  await waitExit(cap.children[0])
})

test("concurrent aborts: each in-flight request rejects with AbortError and its child exits", async (t) => {
  const s = await serve(t, () => {}) // never answers
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl })
  const ac1 = new AbortController()
  const ac2 = new AbortController()
  // Attach a handler at creation: two aborts fire in one turn, and the second rejection would
  // otherwise be reported as an unhandled rejection while the first is being awaited.
  const settle = (p) => p.then((v) => ({ value: v }), (e) => ({ error: e }))
  const p1 = settle(nf(s.url + "/hang-1", { signal: ac1.signal }))
  const p2 = settle(nf(s.url + "/hang-2", { signal: ac2.signal }))
  await until(() => cap.children.length === 2)
  await sleep(80)
  ac1.abort(); ac2.abort()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.error?.name, "AbortError")
  assert.equal(r2.error?.name, "AbortError")
  await Promise.all(cap.children.map(waitExit))
})

test("cancelling the response body kills the child and closes the upstream connection", async (t) => {
  let closed = false
  const s = await serve(t, (req, res) => {
    res.on("close", () => { closed = true })
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write("data: one\n\n") // hold open
  })
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl })
  const res = await nf(s.url + "/stream")
  const reader = res.body.getReader()
  await reader.read()
  await reader.cancel()
  await waitExit(cap.children[0])
  await until(() => closed)
})

test("cancelling the response body kills a child that ignores its stdin", async (t) => {
  const script = fixture(t, "stubborn-cancel.mjs", [
    `process.stdin.resume()`,
    `const line = JSON.stringify({ status: 200, statusText: "OK", headers: [["content-type", "text/plain"]], decoded: false })`,
    `process.stdout.write(line + "\\n" + "first")`,
    `setInterval(() => {}, 1000)`,
  ].join("\n"))
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl, childScript: script })
  const res = await nf("http://127.0.0.1:9/stream")
  const reader = res.body.getReader()
  const first = await reader.read()
  assert.equal(Buffer.from(first.value).toString("utf8"), "first")
  assert.equal(exitedOf(cap.children[0]), false, "child is still alive before the cancel")
  await reader.cancel()
  await waitExit(cap.children[0])
})

test("a completed response leaves no child running and removes the abort listener", async (t) => {
  const s = await serve(t, (req, res) => { res.writeHead(200); res.end("done") })
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl })
  const ac = new AbortController()
  const res = await nf(s.url + "/ok", { signal: ac.signal })
  assert.equal(await res.text(), "done")
  await waitExit(cap.children[0])
  assert.equal(ac.signal.aborted, false)
  assert.equal(getEventListeners(ac.signal, "abort").length, 0, "abort listener removed")
})

test("loopback proxy abort (client disconnect) kills the Node child", async (t) => {
  const s = await serve(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write("data: first\n\n") // hold open
  })
  const cap = captureSpawn()
  const lp = await startLoopProxy({ relayUrl: s.url + "/v1", fetchImpl: createNodeFetch(NODE, { spawnImpl: cap.spawnImpl }) })
  t.after(() => { try { lp.close() } catch {} })
  const req = http.request(lp.url + "/responses", { method: "POST", headers: { "content-type": "application/json" } })
  req.on("error", () => {})
  req.end(JSON.stringify({ model: "gpt-6-sol", stream: true, input: [] }))
  const res = await new Promise((resolve) => req.once("response", resolve))
  assert.equal(res.statusCode, 200)
  await new Promise((resolve) => res.once("data", resolve))
  await until(() => cap.children.length === 1)
  res.destroy()
  await waitExit(cap.children[0])
})

test("orphan guard: closing the parent side of the child's stdin aborts the in-flight upstream request", async (t) => {
  let closed = false
  const s = await serve(t, (req, res) => { res.on("close", () => { closed = true }) }) // never answers
  const child = spawn(NODE, [DEFAULT_CHILD_SCRIPT], { stdio: ["pipe", "pipe", "pipe"] })
  t.after(() => { try { child.kill("SIGKILL") } catch {} })
  child.stdout.on("error", () => {})
  child.stderr.on("error", () => {})
  child.stdout.resume()
  child.stderr.resume()
  const meta = JSON.stringify({ url: s.url + "/hang", method: "POST", headers: [["content-type", "application/json"]], hasBody: true, bodyLength: 2 })
  child.stdin.write(meta + "\n" + "{}") // stdin stays open, as the real parent keeps it
  await until(() => s.got.length === 1)
  assert.equal(s.got[0].raw.toString("utf8"), "{}")
  child.stdin.end() // plugin host died: the pipe closes, child must abort the upstream request
  await until(() => closed, 5000, 20)
  await waitExit(child)
})

test("orphan guard at startup: data + EOF buffered before the child booted still aborts the request", async (t) => {
  // The parent wrote the whole request and died; the child starts with data and EOF already in
  // the pipe. Both are delivered in the same read turn, so a guard attached only after the
  // request was parsed would miss the 'end' and send the request anyway.
  const s = await serve(t, (req, res) => {
    setTimeout(() => { try { res.writeHead(200, { "content-type": "text/plain" }); res.end("late") } catch {} }, 400)
  })
  const child = spawn(NODE, [DEFAULT_CHILD_SCRIPT], { stdio: ["pipe", "pipe", "pipe"] })
  t.after(() => { try { child.kill("SIGKILL") } catch {} })
  let out = ""
  let err = ""
  child.stdout.on("data", (c) => { out += c })
  child.stderr.on("data", (c) => { err += c })
  const done = new Promise((resolve) => child.once("close", (code) => resolve(code)))
  const meta = JSON.stringify({ url: s.url + "/hang", method: "POST", headers: [["content-type", "application/json"]], hasBody: true, bodyLength: 2 })
  child.stdin.end(meta + "\n" + "{}") // one write and EOF immediately
  const code = await done
  assert.notEqual(code, 0, "the child aborted and exited non-zero")
  assert.match(err, /AbortError|aborted/i, "stderr reports the abort")
  assert.equal(out, "", "no response was written to stdout")
})

// ---------------------------------------------------------------------------------------------
// Failures

test("spawn failure: rejects with ENOENT; fallback runs once only before the child ever started", async (t) => {
  const dir = tempDir(t, "cx-node-missing-")
  const missing = path.join(dir, isWin ? "node.exe" : "node")
  await assert.rejects(() => createNodeFetch(missing)("http://127.0.0.1:9/x"), (e) => e?.code === "ENOENT")
  let calls = 0
  let seen = null
  const nf = createNodeFetch(missing, { fallbackFetch: async (input, init) => { calls++; seen = { input, init }; return new Response("fallback", { status: 200 }) } })
  const res = await nf("http://relay.test/v1/responses", { method: "POST", body: "{}" })
  assert.equal(await res.text(), "fallback")
  assert.equal(calls, 1)
  assert.equal(seen.input, "http://relay.test/v1/responses")
  assert.equal(seen.init.body, "{}")
})

test("child exit before headers: error carries exit code and stderr; no fallback after spawn", async (t) => {
  const script = fixture(t, "fail.mjs", `process.stderr.write("boom-stderr"); process.exit(3)`)
  let fb = 0
  const nf = createNodeFetch(NODE, { childScript: script, fallbackFetch: async () => { fb++; return new Response("no") } })
  await assert.rejects(() => nf("http://127.0.0.1:9/x"), (e) => /exit 3/.test(e.message) && /boom-stderr/.test(e.message))
  assert.equal(fb, 0, "fallback must not run once a child was spawned")
})

test("child exit 0 without a header line is an error", async (t) => {
  const script = fixture(t, "empty.mjs", `process.exit(0)`)
  const nf = createNodeFetch(NODE, { childScript: script })
  await assert.rejects(() => nf("http://127.0.0.1:9/x"), /exited before response headers/)
})

test("connection refused surfaces the fetch cause chain at the head of the error", async (t) => {
  // Grab a free port, then close the server so the connect is refused deterministically.
  const srv = http.createServer(() => {})
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  const port = srv.address().port
  await new Promise((r) => srv.close(r))
  const nf = createNodeFetch(NODE)
  await assert.rejects(() => nf(`http://127.0.0.1:${port}/x`), (e) => {
    assert.match(e.message, /exited before response headers \(exit 1\)/)
    assert.match(e.message, /fetch failed/)
    assert.match(e.message, /ECONNREFUSED/)
    return true
  })
})

test("child exiting non-zero after the header line errors the body stream", async (t) => {
  const script = fixture(t, "midfail.mjs", [
    `const line = JSON.stringify({ status: 200, statusText: "OK", headers: [["content-type", "text/plain"]], decoded: false })`,
    `process.stdout.write(line + "\\n" + "partial")`,
    `setTimeout(() => { process.stderr.write("mid-boom"); process.exit(4) }, 20)`,
  ].join("\n"))
  const nf = createNodeFetch(NODE, { childScript: script })
  const res = await nf("http://127.0.0.1:9/x")
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  const first = await reader.read()
  assert.equal(Buffer.from(first.value).toString("utf8"), "partial")
  await assert.rejects(async () => { for (;;) { const n = await reader.read(); if (n.done) break } }, (e) => /exit 4/.test(e.message) && /mid-boom/.test(e.message))
})

test("child protocol edge cases: split header line, oversize header line, bad status, bad JSON", async (t) => {
  const split = fixture(t, "split.mjs", [
    `import { writeSync } from "node:fs"`,
    `const line = JSON.stringify({ status: 200, statusText: "OK", headers: [["content-type", "text/plain"], ["x-split", "yes"]], decoded: false })`,
    `process.stdout.write(line.slice(0, 12))`,
    `setTimeout(() => { process.stdout.write(line.slice(12) + "\\n" + "split-ok", () => writeSync(2, ${JSON.stringify(CHILD_DONE_MARKER)})) }, 30)`,
  ].join("\n"))
  let res = await createNodeFetch(NODE, { childScript: split })("http://127.0.0.1:9/x")
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("x-split"), "yes")
  assert.equal(await res.text(), "split-ok")

  const huge = fixture(t, "huge.mjs", `process.stdout.write("x".repeat(1024 * 1024 + 64))`)
  await assert.rejects(() => createNodeFetch(NODE, { childScript: huge })("http://127.0.0.1:9/x"), /response header line too large/)

  const badStatus = fixture(t, "badstatus.mjs", `process.stdout.write(JSON.stringify({ status: 101, statusText: "", headers: [], decoded: false }) + "\\n")`)
  await assert.rejects(() => createNodeFetch(NODE, { childScript: badStatus })("http://127.0.0.1:9/x"), /invalid response status 101/)

  const badJson = fixture(t, "badjson.mjs", `process.stdout.write("not-json\\n")`)
  await assert.rejects(() => createNodeFetch(NODE, { childScript: badJson })("http://127.0.0.1:9/x"), SyntaxError)
})

test("child protocol: response hop-by-hop headers and Connection-named tokens are dropped, others kept", async (t) => {
  const script = fixture(t, "dropheaders.mjs", [
    `import { writeSync } from "node:fs"`,
    `const line = JSON.stringify({ status: 200, statusText: "OK", headers: [["connection", "x-drop-me"], ["x-drop-me", "1"], ["keep-alive", "timeout=5"], ["x-keep", "1"], ["content-type", "text/plain"]], decoded: false })`,
    `process.stdout.write(line + "\\n" + "body", () => writeSync(2, ${JSON.stringify(CHILD_DONE_MARKER)}))`,
  ].join("\n"))
  const res = await createNodeFetch(NODE, { childScript: script })("http://127.0.0.1:9/x")
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("x-drop-me"), null, "Connection-named token dropped")
  assert.equal(res.headers.get("connection"), null)
  assert.equal(res.headers.get("keep-alive"), null)
  assert.equal(res.headers.get("x-keep"), "1")
  assert.equal(await res.text(), "body")
})

test("child exit 0 with a partial body and no completion marker errors the stream", async (t) => {
  const script = fixture(t, "partial0.mjs", [
    `const line = JSON.stringify({ status: 200, statusText: "OK", headers: [["content-type", "text/plain"]], decoded: false })`,
    `process.stdout.write(line + "\\n" + "partial", () => process.exit(0))`,
  ].join("\n"))
  const res = await createNodeFetch(NODE, { childScript: script })("http://127.0.0.1:9/x")
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  const first = await reader.read()
  assert.equal(Buffer.from(first.value).toString("utf8"), "partial")
  await assert.rejects(async () => { for (;;) { const n = await reader.read(); if (n.done) break } }, /ended before the body was complete/)
})

test("child protocol: the completion marker never leaks into error text", async (t) => {
  const script = fixture(t, "fail-with-marker.mjs", [
    `import { writeSync } from "node:fs"`,
    `writeSync(2, ${JSON.stringify(CHILD_DONE_MARKER)})`,
    `process.stderr.write("late-boom")`,
    `process.exit(5)`,
  ].join("\n"))
  await assert.rejects(() => createNodeFetch(NODE, { childScript: script })("http://127.0.0.1:9/x"), (e) => {
    assert.match(e.message, /exit 5/)
    assert.match(e.message, /late-boom/)
    assert.equal(e.message.includes(CHILD_DONE_MARKER), false, "marker stripped from the error message")
    return true
  })
})

test("null-body response: a child that exits 0 without the marker is an error", async (t) => {
  const script = fixture(t, "empty204.mjs", [
    `const line = JSON.stringify({ status: 204, statusText: "No Content", headers: [], decoded: false })`,
    `process.stdout.write(line + "\\n", () => process.exit(0))`,
  ].join("\n"))
  await assert.rejects(() => createNodeFetch(NODE, { childScript: script })("http://127.0.0.1:9/x"), /exit 0 before the child completed/)
})

test("null-body response: the parent waits for the child to finish instead of killing it", async (t) => {
  const script = fixture(t, "slow204.mjs", [
    `import { writeSync } from "node:fs"`,
    `const line = JSON.stringify({ status: 204, statusText: "No Content", headers: [["x-empty", "yes"]], decoded: false })`,
    `process.stdout.write(line + "\\n", () => { setTimeout(() => { writeSync(2, ${JSON.stringify(CHILD_DONE_MARKER)}); process.exit(0) }, 150) })`,
  ].join("\n"))
  const cap = captureSpawn()
  const res = await createNodeFetch(NODE, { spawnImpl: cap.spawnImpl, childScript: script })("http://127.0.0.1:9/x")
  assert.equal(res.status, 204)
  assert.equal(res.body, null)
  assert.equal(res.headers.get("x-empty"), "yes")
  await waitExit(cap.children[0])
  assert.equal(cap.children[0].exitCode, 0, "the child finished on its own")
  assert.equal(cap.children[0].signalCode, null, "the child was not killed")
})

test("null-body response: an abort while waiting for the child rejects with AbortError and kills it", async (t) => {
  // The child sends the 204 header and then stalls without releasing stdin: the parent's wait
  // for a natural exit must still end on abort (SIGKILL), not hang the caller.
  const script = fixture(t, "stall204.mjs", [
    `process.stdin.resume()`,
    `const line = JSON.stringify({ status: 204, statusText: "No Content", headers: [], decoded: false })`,
    `process.stdout.write(line + "\\n")`,
    `setInterval(() => {}, 1000)`,
  ].join("\n"))
  const cap = captureSpawn()
  const nf = createNodeFetch(NODE, { spawnImpl: cap.spawnImpl, childScript: script })
  const ac = new AbortController()
  const pending = nf("http://127.0.0.1:9/x", { method: "HEAD", signal: ac.signal })
  await until(() => cap.children.length === 1)
  await sleep(120)
  assert.equal(exitedOf(cap.children[0]), false, "child is still alive before the abort")
  ac.abort()
  await assert.rejects(() => pending, (e) => e?.name === "AbortError")
  await waitExit(cap.children[0])
})

test("abort wins over a concurrent spawn failure and disables the fallback", async (t) => {
  const dir = tempDir(t, "cx-node-missing-")
  const missing = path.join(dir, isWin ? "node.exe" : "node")
  let fb = 0
  const nf = createNodeFetch(missing, { fallbackFetch: async () => { fb++; return new Response("no") } })
  const ac = new AbortController()
  const pending = nf("http://127.0.0.1:9/x", { signal: ac.signal })
  ac.abort() // same turn as the spawn: the child's ENOENT 'error' arrives on a later tick
  await assert.rejects(() => pending, (e) => e?.name === "AbortError")
  assert.equal(fb, 0, "no fallback after an abort")
})

test("a response body cut off by the server errors the stream (no silent truncation)", async (t) => {
  const s = await serve(t, (req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "content-length": "1000" })
    res.write("only-a-little")
    setTimeout(() => { try { res.socket.destroy() } catch {} }, 30)
  })
  const nf = createNodeFetch(NODE)
  const res = await nf(s.url + "/cut")
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  await assert.rejects(async () => { for (;;) { const n = await reader.read(); if (n.done) break } })
})

test("concurrent requests use independent children and responses", async (t) => {
  const s = await serve(t, (req, res, rec) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ url: req.url, body: rec.raw.toString("utf8") }))
  })
  const nf = createNodeFetch(NODE)
  const results = await Promise.all([1, 2, 3, 4].map(async (i) => {
    const res = await nf(`${s.url}/c/${i}`, { method: "POST", body: `payload-${i}` })
    return res.json()
  }))
  assert.deepEqual(results, [1, 2, 3, 4].map((i) => ({ url: `/c/${i}`, body: `payload-${i}` })))
})

// ---------------------------------------------------------------------------------------------
// Plugin-level integration: T3 app-server and T2 exec relay hops through the Node transport

async function mockRelay(t) {
  const got = []
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      let body = null
      try { body = JSON.parse(raw) } catch {}
      got.push({ url: req.url, headers: req.headers, body, raw })
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ id: "resp_" + got.length, object: "response", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }))
    })
  })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  t.after(async () => { try { srv.closeAllConnections?.() } catch {}; await new Promise((r) => srv.close(r)) })
  return { url: `http://127.0.0.1:${srv.address().port}/v1`, got }
}
async function readSse(res) {
  const text = await res.text()
  const events = []
  for (const line of text.split("\n")) {
    const t = line.trim()
    if (!t || t.startsWith(":")) continue
    if (t === "data: [DONE]") { events.push("[DONE]"); continue }
    if (t.startsWith("data: ")) { try { events.push(JSON.parse(t.slice(6))) } catch {} }
  }
  return events
}
const contentOf = (evs) => evs.filter((e) => e !== "[DONE]" && e.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content).join("")
function withNodeEnv(t, value) {
  const prev = process.env.XINGCHI_NODE
  if (value === undefined) delete process.env.XINGCHI_NODE
  else process.env.XINGCHI_NODE = value
  t.after(() => { if (prev === undefined) delete process.env.XINGCHI_NODE; else process.env.XINGCHI_NODE = prev })
}
const guard = (u) => { throw new Error("network guard: unexpected host fetch " + u) }
const baseUrlOf = (toml) => { const m = /base_url\s*=\s*"([^"]+)"/.exec(toml); return m ? m[1].replace(/\/+$/, "") : "" }
const t3HomeOf = (dir, key) => path.join(dir, "data", "magpie-codex-xingchi", `as-${acctOf(key)}`)
const RELAY_OK = /^relay=200:resp_1:sr=0:base=(http:\/\/127\.0\.0\.1:\d+\/v1)$/

test("T3 integration: nodeTransport on routes the relay hop through a Node child, host fetch untouched", async (t) => {
  const mr = await mockRelay(t)
  withNodeEnv(t, NODE)
  guardGlobalFetch(t)
  const dir = mkdtempSync(path.join(os.tmpdir(), "cx-node-t3-"))
  const p = await CodexXingchiPlugin({ directory: dir }, {
    binary: FAKE_AS, gateMs: 4000, maxConcurrent: 4, timeoutSeconds: 60, t3: "true", autoInstallCodex: "false",
    nodeTransport: "on", fetch: guard,
  })
  t.after(() => closeAndRemove(p, dir))
  const loader = await p.auth.loader(async () => ({ type: "api", key: KEY, metadata: { baseUrl: mr.url } }))
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "SCENARIO:ok hi" }], stream: true }),
  })
  assert.equal(res.status, 200)
  const evs = await readSse(res)
  assert.equal(contentOf(evs), "HELLO FROM FAKE")
  assert.equal(mr.got.length, 1, "exactly one relay POST")
  const g = mr.got[0]
  assert.equal(g.url, "/v1/responses")
  const sid = g.headers["session-id"]
  assert.match(sid, /^th-\d+$/)
  assert.equal(g.headers.authorization, "Bearer fake-relay")
  assert.match(g.headers["content-type"], /application\/json/)
  assert.equal(g.headers.accept, "application/json")
  // codex identity headers cross the Node child verbatim
  assert.equal(g.headers["user-agent"], "codex_cli_rs/0.180.0")
  assert.equal(g.headers.originator, "codex_cli_rs")
  assert.equal(g.headers.version, "0.180.0")
  assert.equal(g.headers["x-client-request-id"], `${sid}-req-1`)
  assert.match(g.headers["x-codex-turn-metadata"], /"turn_id":"fake-turn"/)
  assert.equal(g.body.model, "gpt-6-sol")
  // codex's config.toml points at the loopback proxy (never the relay): with the host fetch
  // guarded in-process, only the Node child could have produced the relay POST above
  const toml = readFileSync(path.join(t3HomeOf(dir, KEY), "config.toml"), "utf8")
  const base = baseUrlOf(toml)
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.notEqual(new URL(base).port, new URL(mr.url).port, "codex talks to the loopback proxy, not the relay")
})

test("T3 integration: auto enables the Node child on a Bun host (a false magpie.options switch does not mask the default)", async (t) => {
  const mr = await mockRelay(t)
  withBunVersion(t, "1.5.0")
  withNodeEnv(t, NODE)
  guardGlobalFetch(t)
  const dir = mkdtempSync(path.join(os.tmpdir(), "cx-node-t3-bun-"))
  const p = await CodexXingchiPlugin(
    { directory: dir, magpie: { option: () => false, options: () => ({ nodeTransport: false }) } },
    {
      binary: FAKE_AS, gateMs: 4000, maxConcurrent: 4, timeoutSeconds: 60, t3: "true", autoInstallCodex: "false",
      nodeTransport: "", fetch: guard,
    },
  )
  t.after(() => closeAndRemove(p, dir))
  const loader = await p.auth.loader(async () => ({ type: "api", key: KEY, metadata: { baseUrl: mr.url } }))
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "SCENARIO:ok hi" }], stream: true }),
  })
  assert.equal(res.status, 200)
  assert.equal(contentOf(await readSse(res)), "HELLO FROM FAKE")
  assert.equal(mr.got.length, 1, "exactly one relay POST through the Node child")
  const toml = readFileSync(path.join(t3HomeOf(dir, KEY), "config.toml"), "utf8")
  assert.match(baseUrlOf(toml), /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.notEqual(new URL(baseUrlOf(toml)).port, new URL(mr.url).port)
})

test("T3 integration: nodeTransport auto stays off under Node, so the injected host fetch serves the relay hop", async (t) => {
  withNodeEnv(t, NODE)
  const dir = mkdtempSync(path.join(os.tmpdir(), "cx-node-t3-auto-"))
  let hostFetches = 0
  const fetchImpl = async (u, init) => {
    hostFetches++
    assert.match(String(u), /\/responses$/)
    return new Response(JSON.stringify({ id: "host_resp", object: "response", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const p = await CodexXingchiPlugin({ directory: dir }, {
    binary: FAKE_AS, gateMs: 4000, maxConcurrent: 4, timeoutSeconds: 60, t3: "true", autoInstallCodex: "false",
    fetch: fetchImpl, // nodeTransport unset: plugin default "auto", disabled because the host is Node
  })
  t.after(() => closeAndRemove(p, dir))
  const loader = await p.auth.loader(async () => ({ type: "api", key: KEY, metadata: { baseUrl: "http://127.0.0.1:9/v1" } }))
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "SCENARIO:ok hi" }], stream: true }),
  })
  assert.equal(res.status, 200)
  assert.equal(contentOf(await readSse(res)), "HELLO FROM FAKE")
  assert.equal(hostFetches, 1, "the host fetch performed the relay hop (auto is off under Node)")
})

test("T2 integration: exec transport relay hop runs through the Node transport when forced on", async (t) => {
  const mr = await mockRelay(t)
  withNodeEnv(t, NODE)
  guardGlobalFetch(t)
  const dir = mkdtempSync(path.join(os.tmpdir(), "cx-node-t2-"))
  const p = await CodexXingchiPlugin({ directory: dir }, {
    binary: FAKE, gateMs: 4000, maxConcurrent: 4, timeoutSeconds: 60, t3: "false", autoInstallCodex: "false",
    nodeTransport: "on", fetch: guard,
  })
  t.after(() => closeAndRemove(p, dir))
  const loader = await p.auth.loader(async () => ({ type: "api", key: KEY, metadata: { baseUrl: mr.url } }))
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "SCENARIO:relaycall hi" }] }),
  })
  assert.equal(res.status, 200)
  const j = await res.json()
  const m = RELAY_OK.exec(j.choices[0].message.content)
  assert.ok(m, "fake codex reported a relay 200 through the loopback proxy: " + j.choices[0].message.content)
  assert.notEqual(new URL(m[1]).port, new URL(mr.url).port, "the relay hop went through the loopback proxy")
  assert.equal(mr.got.length, 1, "exactly one relay POST")
  const g = mr.got[0]
  assert.equal(g.url, "/v1/responses")
  assert.equal(g.headers.authorization, "Bearer fake-relay")
  assert.equal(g.headers["session-id"], "fake-relay-1")
  assert.equal(g.headers["user-agent"], "codex_cli_rs/0.9.9")
  assert.equal(g.headers.originator, "codex_cli_rs")
  assert.equal(g.headers.version, "0.9.9")
  assert.equal(g.headers["x-client-request-id"], "fake-relay-1-req-1")
  assert.match(g.headers["x-codex-turn-metadata"], /"turn_id":"fake-turn-1"/)
  assert.equal(g.headers.accept, "application/json")
  assert.equal(g.body.model, "gpt-6-sol")
})

test("T2 plugin option streamMaxRetries reaches codex config.toml", async (t) => {
  const mr = await mockRelay(t)
  withNodeEnv(t, NODE)
  guardGlobalFetch(t)
  const dir = mkdtempSync(path.join(os.tmpdir(), "cx-node-t2-sr-"))
  const p = await CodexXingchiPlugin({ directory: dir }, {
    binary: FAKE, gateMs: 4000, maxConcurrent: 4, timeoutSeconds: 60, t3: "false", autoInstallCodex: "false",
    nodeTransport: "on", streamMaxRetries: 3, fetch: guard,
  })
  t.after(() => closeAndRemove(p, dir))
  const loader = await p.auth.loader(async () => ({ type: "api", key: KEY, metadata: { baseUrl: mr.url } }))
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "SCENARIO:relaycall hi" }] }),
  })
  assert.equal(res.status, 200)
  const content = (await res.json()).choices[0].message.content
  assert.match(content, /^relay=200:resp_1:sr=3:base=http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.equal(mr.got.length, 1)
})

test("T2 integration: auto on Bun without a usable node warns once and keeps the host fetch", async (t) => {
  const mr = await mockRelay(t)
  withBunVersion(t, "1.5.0")
  const missDir = mkdtempSync(path.join(os.tmpdir(), "cx-node-nonode-"))
  withNodeEnv(t, path.join(missDir, isWin ? "node.exe" : "node"))
  const dir = mkdtempSync(path.join(os.tmpdir(), "cx-node-t2-nonode-"))
  const logs = []
  const prevError = console.error
  console.error = (...args) => { logs.push(args.map((a) => String(a)).join(" ")) }
  let hostFetches = 0
  const fetchImpl = (u, init) => { hostFetches++; return fetch(u, init) }
  const p = await CodexXingchiPlugin({ directory: dir }, {
    binary: FAKE, gateMs: 4000, maxConcurrent: 4, timeoutSeconds: 60, t3: "false", autoInstallCodex: "false",
    nodeTransport: "", fetch: fetchImpl,
  })
  t.after(async () => { await closeAndRemove(p, dir); console.error = prevError; try { rmSync(missDir, { recursive: true, force: true }) } catch {} })
  const loader = await p.auth.loader(async () => ({ type: "api", key: KEY, metadata: { baseUrl: mr.url } }))
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "SCENARIO:relaycall hi" }] }),
  })
  assert.equal(res.status, 200)
  assert.match((await res.json()).choices[0].message.content, RELAY_OK)
  assert.equal(hostFetches, 1, "the host fetch performed the relay hop")
  assert.equal(mr.got.length, 1)
  const warn = logs.find((l) => l.includes("node relay transport unavailable"))
  assert.ok(warn, "a warning was logged: " + JSON.stringify(logs))
  assert.match(warn, /XINGCHI_NODE is not a Node executable/)
})

test("T2 integration: auto falls back to the host fetch once when the node binary vanishes after enablement", async (t) => {
  const mr = await mockRelay(t)
  withBunVersion(t, "1.5.0")
  const binDir = mkdtempSync(path.join(os.tmpdir(), "cx-node-bin-t2-"))
  const nodeCopy = path.join(binDir, isWin ? "node-copy.exe" : "node-copy")
  try {
    try { symlinkSync(NODE, nodeCopy, "file") } catch { copyFileSync(NODE, nodeCopy) }
  } catch {
    try { rmSync(binDir, { recursive: true, force: true }) } catch {}
    t.skip("cannot create a disposable node binary in the temp dir")
    return
  }
  withNodeEnv(t, nodeCopy)
  const dir = mkdtempSync(path.join(os.tmpdir(), "cx-node-t2-fb-"))
  let hostFetches = 0
  const fetchImpl = (u, init) => { hostFetches++; return fetch(u, init) }
  const p = await CodexXingchiPlugin({ directory: dir }, {
    binary: FAKE, gateMs: 4000, maxConcurrent: 4, timeoutSeconds: 60, t3: "false", autoInstallCodex: "false",
    nodeTransport: "", fetch: fetchImpl,
  })
  t.after(async () => { await closeAndRemove(p, dir); try { rmSync(binDir, { recursive: true, force: true }) } catch {} })
  // the binary passed the version probe at enablement, then disappeared before the request
  unlinkSync(nodeCopy)
  const loader = await p.auth.loader(async () => ({ type: "api", key: KEY, metadata: { baseUrl: mr.url } }))
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "SCENARIO:relaycall hi" }] }),
  })
  assert.equal(res.status, 200)
  assert.match((await res.json()).choices[0].message.content, RELAY_OK)
  assert.equal(hostFetches, 1, "the spawn failure fell back to the host fetch exactly once")
  assert.equal(mr.got.length, 1, "exactly one relay POST (no duplicate after the failed spawn)")
})

test("plugin option nodeTransport off keeps the host fetch even with XINGCHI_NODE set", async (t) => {
  const mr = await mockRelay(t)
  withNodeEnv(t, NODE)
  const dir = mkdtempSync(path.join(os.tmpdir(), "cx-node-off-"))
  let hostFetches = 0
  const fetchImpl = (u, init) => { hostFetches++; return fetch(u, init) }
  const p = await CodexXingchiPlugin({ directory: dir }, {
    binary: FAKE, gateMs: 4000, maxConcurrent: 4, timeoutSeconds: 60, t3: "false", autoInstallCodex: "false",
    nodeTransport: "off", fetch: fetchImpl,
  })
  t.after(() => closeAndRemove(p, dir))
  const loader = await p.auth.loader(async () => ({ type: "api", key: KEY, metadata: { baseUrl: mr.url } }))
  const res = await loader.fetch(VIRTUAL_API + "/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "gpt-6-sol", messages: [{ role: "user", content: "SCENARIO:relaycall hi" }] }),
  })
  assert.equal(res.status, 200)
  assert.match((await res.json()).choices[0].message.content, RELAY_OK)
  assert.equal(hostFetches, 1)
  assert.equal(mr.got.length, 1)
})
