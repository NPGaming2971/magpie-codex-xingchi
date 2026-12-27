#!/usr/bin/env node
// POSIX twin of fake-app-server-semver.cmd: reports a strict-semver codex-cli 0.180.0 for --version
// (so the bundled catalog is consulted) and delegates everything else to fake-app-server.mjs.
import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.180.0\n")
  process.exit(0)
}
const child = spawn(process.execPath, [path.join(here, "fake-app-server.mjs"), ...args], { stdio: "inherit" })
child.on("exit", (c) => process.exit(c ?? 0))
