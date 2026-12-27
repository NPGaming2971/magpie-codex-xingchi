// Portable binary discovery + self-contained installer for OpenAI Codex CLI.
// Zero hardcoded machine or container paths:
// - Candidates come from explicit option / CODEX_BIN env, the plugin's own `baseDir` install cache,
//   Node's real package resolution (`createRequire`) of @openai/codex-<platformTag> (both local
//   ancestor node_modules and global npm root), and PATH shims (codex / codex.exe / codex.cmd).
// - Auto-install downloads the official @openai/codex@<version>-<platformTag> tarball from npm
//   into `<baseDir>/install/<version>/vendor/<triple>/…` using tar.
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, renameSync, chmodSync, copyFileSync } from "node:fs"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import os from "node:os"
import { toSpawnInvocation } from "./runner.mjs"

export const CODEX_NPM_VERSION = "0.180.0"

export function installHint() {
  return `Install the OpenAI Codex CLI (npm i -g @openai/codex@${CODEX_NPM_VERSION}) on the Magpie host or set this plugin's "binary" option to its path.`
}

export function platformTag(platform = process.platform, arch = process.arch) {
  const p = platform === "win32" ? "win32" : platform === "darwin" ? "darwin" : "linux"
  const a = arch === "arm64" ? "arm64" : "x64"
  return `${p}-${a}`
}

export function tripleFor(platform = process.platform, arch = process.arch) {
  return {
    "linux-arm64": "aarch64-unknown-linux-musl",
    "linux-x64": "x86_64-unknown-linux-musl",
    "win32-x64": "x86_64-pc-windows-msvc",
    "win32-arm64": "aarch64-pc-windows-msvc",
    "darwin-arm64": "aarch64-apple-darwin",
    "darwin-x64": "x86_64-apple-darwin",
  }[platformTag(platform, arch)] || null
}

export function managedBinaryPath(baseDir, { platform = process.platform, arch = process.arch, version = CODEX_NPM_VERSION } = {}) {
  const triple = tripleFor(platform, arch)
  if (!baseDir || !triple) return null
  return path.join(baseDir, "install", version, "vendor", triple, "bin", platform === "win32" ? "codex.exe" : "codex")
}

function globalNodeModulesRoots({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const roots = []
  if (platform === "win32") {
    if (env.APPDATA) roots.push(path.join(env.APPDATA, "npm", "node_modules"))
    if (env.ProgramFiles) roots.push(path.join(env.ProgramFiles, "nodejs", "node_modules"))
  } else {
    roots.push("/usr/local/lib/node_modules", "/usr/lib/node_modules")
    if (homedir) roots.push(path.join(homedir, ".local", "lib", "node_modules"))
  }
  // Global installs under versioned node prefixes on PATH (nvm/fnm/volta/mise style): PATH has
  // <prefix>/bin (unix) or <prefix>/ (win), so node_modules sits next to bin.
  for (const dir of String(env.PATH || "").split(path.delimiter)) {
    if (!dir) continue
    if (platform === "win32") roots.push(path.join(dir, "node_modules"))
    else if (path.basename(dir) === "bin") roots.push(path.join(path.dirname(dir), "lib", "node_modules"))
  }
  return [...new Set(roots)]
}

// Resolve the real native codex binary of an installed `@openai/codex` package via its documented
// package layout (`require.resolve('@openai/codex-<platformTag>/package.json')`).
export function nativeFromPackages({ baseDir, env = process.env, platform = process.platform, arch = process.arch, homedir = os.homedir() } = {}) {
  const triple = tripleFor(platform, arch)
  const exe = platform === "win32" ? "codex.exe" : "codex"
  const pkgName = `@openai/codex-${platformTag(platform, arch)}`
  const searchRoots = [
    ...(baseDir ? [baseDir] : []),
    ...globalNodeModulesRoots({ platform, env, homedir }).map((nm) => path.dirname(nm)),
  ]
  const found = []
  for (const root of searchRoots) {
    try {
      const req = createRequire(path.join(root, "package.json"))
      const pj = req.resolve(`${pkgName}/package.json`)
      const native = path.join(path.dirname(pj), "vendor", triple, "bin", exe)
      if (existsSync(native) && !found.includes(native)) found.push(native)
    } catch {}
  }
  return found
}

export function listBinaryCandidates({ option, env = process.env, baseDir, platform = process.platform, arch = process.arch, homedir = os.homedir() } = {}) {
  const cands = []
  const push = (c) => { if (c && typeof c === "string" && !cands.includes(c)) cands.push(c) }
  if (option && String(option).trim()) push(String(option).trim())
  if (env.CODEX_BIN && String(env.CODEX_BIN).trim()) push(String(env.CODEX_BIN).trim())
  const managed = managedBinaryPath(baseDir, { platform, arch })
  if (managed) push(managed)
  for (const c of nativeFromPackages({ baseDir, env, platform, arch, homedir })) push(c)
  if (homedir) {
    push(path.join(homedir, ".local", "bin", platform === "win32" ? "codex.exe" : "codex"))
    if (platform === "win32" && env.APPDATA) push(path.join(env.APPDATA, "npm", "codex.cmd"))
  }
  if (platform !== "win32") { push("/usr/local/bin/codex"); push("/opt/homebrew/bin/codex") }
  for (const dir of String(env.PATH || "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue
    if (platform === "win32") { push(path.join(dir, "codex.exe")); push(path.join(dir, "codex.cmd")) }
    else push(path.join(dir, "codex"))
  }
  return cands
}

function copyDirSync(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const ent of readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name), d = path.join(dst, ent.name)
    if (ent.isDirectory()) copyDirSync(s, d)
    else copyFileSync(s, d)
  }
}

// cmd.exe-safe quoting for probing .cmd shims (no /s — see toSpawnInvocation).
function probeVersion(c) {
  const inv = toSpawnInvocation(c, ["--version"])
  return spawnSync(inv.cmd, inv.argv, { encoding: "utf8", timeout: 15000, windowsHide: true, ...(inv.verbatim ? { windowsVerbatimArguments: true } : {}) })
}

// Every candidate is verified with `codex --version` (a different `codex` may exist on PATH).
export function resolveBinary({ option, baseDir } = {}) {
  const cands = listBinaryCandidates({ option, baseDir })
  if (baseDir) {
    // Also honor the shared layout `<baseDir>/install/bin/codex` (from earlier installs).
    cands.splice(1, 0, path.join(baseDir, "install", "bin", process.platform === "win32" ? "codex.exe" : "codex"))
  }
  const tried = []
  for (const c of cands) {
    if (!existsSync(c) && path.isAbsolute(c)) continue
    const r = probeVersion(c)
    const out = `${r?.stdout || ""}${r?.stderr || ""}`
    const m = out.match(/(\d+\.\d+\.\d+)/)
    if (r?.status === 0 && m) return { binary: c, version: m[1], tried }
    tried.push(c)
  }
  return { binary: null, version: null, tried }
}

// Downloads official @openai/codex@<version>-<platformTag> into `<baseDir>/install/<version>/vendor/<triple>/`.
// Staging is created INSIDE baseDir (never in OS temp or outside caller directories).
export async function installCodexBinary({
  baseDir, version = CODEX_NPM_VERSION, fetchImpl = globalThis.fetch,
  platform = process.platform, arch = process.arch, timeoutMs = 180000,
} = {}) {
  const triple = tripleFor(platform, arch)
  if (!baseDir || !triple) throw new Error(`unsupported platform/arch ${platform}/${arch} for auto-install`)
  const targetVendor = path.join(baseDir, "install", version, "vendor", triple)
  const targetExe = path.join(targetVendor, "bin", platform === "win32" ? "codex.exe" : "codex")
  if (existsSync(targetExe)) return targetExe

  const stage = path.join(baseDir, "install", `.dl-${version}-${process.pid}-${Date.now().toString(36)}`)
  mkdirSync(stage, { recursive: true })
  const tgz = path.join(stage, "codex.tgz")
  const url = `https://registry.npmjs.org/@openai/codex/-/codex-${version}-${platformTag(platform, arch)}.tgz`
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/octet-stream" } })
    if (!res || !res.ok) throw new Error(`npm tarball download failed: HTTP ${res?.status ?? 0}`)
    await pipeline(res.body, createWriteStream(tgz))

    // Relative paths + cwd only (never C:\... in tar argv: tar may parse a drive prefix as a remote
    // host, and Windows' bsdtar rejects GNU's --force-local).
    const rList = spawnSync("tar", ["-tzf", "codex.tgz"], { cwd: stage, encoding: "utf8", timeout: 60000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 })
    if (rList.status !== 0) throw new Error("tar listing failed: " + String(rList.stderr || "").slice(0, 200))
    const members = String(rList.stdout || "").split(/\r?\n/).filter(Boolean)
    const prefix = `package/vendor/${triple}/`
    for (const m of members) {
      if (m.includes("..") || m.startsWith("/") || /^[A-Za-z]:/.test(m)) throw new Error("unsafe tarball member path")
    }
    const selected = members.filter((m) => m.startsWith(prefix))
    if (!selected.length) throw new Error(`no vendor/${triple} files in codex tarball`)

    // All member paths validated above — extract into staging and keep package/vendor/<triple>.
    const extractDir = path.join(stage, "extract")
    mkdirSync(extractDir, { recursive: true })
    const rExtract = spawnSync("tar", ["-xzf", "codex.tgz", "-C", "extract"], { cwd: stage, encoding: "utf8", timeout: 180000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
    if (rExtract.status !== 0 || !existsSync(path.join(extractDir, "package", "vendor", triple))) {
      throw new Error("tar extract failed: " + String(rExtract.stderr || "").slice(0, 200))
    }

    mkdirSync(path.dirname(targetVendor), { recursive: true })
    const srcDir = path.join(extractDir, "package", "vendor", triple)
    if (!existsSync(targetExe)) {
      if (existsSync(targetVendor)) rmSync(targetVendor, { recursive: true, force: true })
      try { renameSync(srcDir, targetVendor) } catch { copyDirSync(srcDir, targetVendor) }
    }
    if (platform !== "win32") {
      for (const name of ["codex", "codex-code-mode-host"]) {
        const p = path.join(targetVendor, "bin", name)
        if (existsSync(p)) try { chmodSync(p, 0o755) } catch {}
      }
    }
    if (!existsSync(targetExe)) throw new Error("codex binary missing after extraction")
    return targetExe
  } finally {
    try { rmSync(stage, { recursive: true, force: true }) } catch {}
  }
}
