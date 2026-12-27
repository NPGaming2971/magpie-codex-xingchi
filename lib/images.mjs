// Image helpers for T2/T3: extract image URLs from Chat content parts and fetch remote
// https:// images safely (SSRF guards: no redirects, private/loopback/link-local/CGNAT IP block,
// DNS resolution checked on every lookup, size & count caps, no Authorization headers).
import { lookup } from "node:dns/promises"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { MAX_IMAGE_PARTS } from "./input-parts.mjs"

const IMAGE_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }

// Explicit user-visible notice for an image part that could not be attached (never silently drop).
export function imageNotAttachedNotice(url, reason) {
  const raw = String(url || "")
  const short = raw.length > 200 ? raw.slice(0, 197) + "..." : raw
  const why = reason ? String(reason) : "not fetched"
  return `[Image not attached: ${short} — ${why}]`
}

export function imageUrlsOf(content) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const p of content) {
    if (!p || typeof p !== "object") continue
    if (p.type === "image_url" || p.type === "image" || p.type === "input_image") {
      // Anthropic shape: {type:"image", source:{type:"base64", media_type, data} | {type:"url", url}}
      if (p.source && typeof p.source === "object") {
        if (p.source.type === "base64" && p.source.data) {
          const mt = String(p.source.media_type || "image/png").split(";")[0].trim().toLowerCase()
          out.push(`data:${mt};base64,${String(p.source.data).replace(/\s+/g, "")}`)
          continue
        }
        if (p.source.url) { out.push(String(p.source.url)); continue }
      }
      const iu = p.image_url ?? p.input_image
      const u = typeof iu === "string" ? iu : (iu?.url ?? p.url ?? (typeof iu?.image_url === "string" ? iu.image_url : null))
      if (typeof u === "string" && u) out.push(u)
    } else if (p.type === "file" && p.file && typeof p.file === "object" && typeof p.file.file_data === "string" && /^data:image\//i.test(p.file.file_data)) {
      out.push(p.file.file_data)
    }
  }
  return out
}

function ipv4ToInt(ip) {
  const parts = ip.split(".").map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
}

export function isPrivateOrLocalIp(rawIp) {
  let ip = String(rawIp || "").trim().toLowerCase()
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1)
  if (!ip) return true
  if (ip.startsWith("::ffff:")) ip = ip.slice(7)
  const v4 = ipv4ToInt(ip)
  if (v4 !== null) {
    if (v4 === 0 || (v4 >>> 24) === 0) return true                  // 0.0.0.0/8
    if ((v4 >>> 24) === 10) return true                             // 10.0.0.0/8
    if ((v4 >>> 24) === 127) return true                            // 127.0.0.0/8 loopback
    if ((v4 >>> 16) === 0xa9fe) return true                         // 169.254.0.0/16 link-local + cloud metadata
    if ((v4 >>> 20) === (0xac100000 >>> 20)) return true            // 172.16.0.0/12
    if ((v4 >>> 16) === 0xc0a8) return true                         // 192.168.0.0/16
    if ((v4 >>> 22) === (0x64400000 >>> 22)) return true            // 100.64.0.0/10 CGNAT (Tailscale)
    if ((v4 >>> 24) === 192 && Number(ip.split(".")[1]) === 0 && Number(ip.split(".")[2]) === 0) return true
    if ((v4 >>> 24) >= 224) return true                             // multicast/reserved
    return false
  }
  if (ip === "::" || ip === "::1") return true
  if (ip.startsWith("fe80:") || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("ff")) return true
  return false
}

export async function assertPublicHttpsUrl(rawUrl, dnsLookup = lookup) {
  let u
  try { u = new URL(String(rawUrl)) } catch { return { ok: false, reason: "invalid URL" } }
  if (u.protocol !== "https:") return { ok: false, reason: "only https image URLs allowed" }
  if (u.username || u.password) return { ok: false, reason: "URL credentials not allowed" }
  const host = u.hostname.toLowerCase()
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return { ok: false, reason: "local hostname blocked" }
  }
  // Direct IP literal
  if (isPrivateOrLocalIp(host)) {
    // Only reject if it actually looks like an IP literal (not a domain with letters)
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) return { ok: false, reason: "private/local IP blocked" }
  }
  try {
    const addrs = await dnsLookup(host, { all: true, verbatim: true })
    const list = Array.isArray(addrs) ? addrs : [{ address: addrs }]
    if (!list.length) return { ok: false, reason: "DNS returned no addresses" }
    for (const a of list) {
      if (isPrivateOrLocalIp(a.address || a)) return { ok: false, reason: "hostname resolves to private/local IP" }
    }
  } catch {
    return { ok: false, reason: "DNS lookup failed" }
  }
  return { ok: true, url: u }
}

export async function fetchRemoteImages(urls, destDir, {
  fetchImpl = globalThis.fetch, dnsLookup = lookup, timeoutMs = 8000,
  maxBytes = 8 * 1024 * 1024, maxFiles = 16, isCancelled = () => false, onSkip = null,
} = {}) {
  const out = []
  const seen = new Set()
  const mb = Math.round(maxBytes / (1024 * 1024))
  const skip = (u, reason) => { try { onSkip?.(u, reason) } catch {} }
  for (const rawUrl of (Array.isArray(urls) ? urls : [])) {
    if (isCancelled()) break
    const u = String(rawUrl || "")
    if (!u || seen.has(u)) continue
    seen.add(u)
    if (out.length >= maxFiles) { skip(u, `too many remote images (limit ${maxFiles})`); continue }
    if (!u.startsWith("https:")) { skip(u, "only https image URLs are fetched"); continue }
    const chk = await assertPublicHttpsUrl(u, dnsLookup).catch(() => ({ ok: false, reason: "DNS lookup failed" }))
    if (!chk.ok) { skip(u, chk.reason || "blocked URL"); continue }
    let res
    try {
      res = await fetchImpl(chk.url.href, {
        method: "GET",
        redirect: "error", // never follow redirects into internal addresses
        headers: { Accept: "image/png,image/jpeg,image/webp,image/gif,*/*;q=0.5" },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (e) {
      skip(u, e?.name === "TimeoutError" || e?.name === "AbortError" ? "timed out" : "fetch failed")
      continue
    }
    try {
      if (!res || !res.ok) {
        try { await res?.body?.cancel?.() } catch {}
        skip(u, res ? `HTTP ${res.status}` : "fetch failed")
        continue
      }
      const ct = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase()
      const ext = IMAGE_EXT[ct] || null
      const cl = Number(res.headers.get("content-length") || 0)
      if (cl > maxBytes) { try { await res.body?.cancel?.() } catch {}; skip(u, `image too large (over ${mb} MB)`); continue }
      const chunks = []
      let total = 0
      let tooBig = false
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > maxBytes) { tooBig = true; try { await reader.cancel() } catch {} break }
          chunks.push(Buffer.from(value))
        }
      } else {
        const ab = await res.arrayBuffer()
        total = ab.byteLength
        if (total > maxBytes) tooBig = true
        else chunks.push(Buffer.from(ab))
      }
      if (tooBig) { skip(u, `image too large (over ${mb} MB)`); continue }
      if (!total) { skip(u, "empty response"); continue }
      const buf = Buffer.concat(chunks)
      // Sniff magic bytes when content-type was generic
      const mimeExt = ext || (buf[0] === 0x89 && buf[1] === 0x50 ? "png" : buf[0] === 0xff && buf[1] === 0xd8 ? "jpg" : null)
      if (!mimeExt) { skip(u, `unsupported image type${ct ? ` (${ct})` : ""}`); continue }
      const mime = mimeExt === "jpg" ? "image/jpeg" : "image/" + mimeExt
      const fp = path.join(destDir, `remote-${out.length}.${mimeExt}`)
      writeFileSync(fp, buf)
      out.push({ url: u, file: fp, dataUrl: `data:${mime};base64,${buf.toString("base64")}` })
    } catch { skip(u, "invalid image response") /* skip one failing image, never fail the turn */ }
  }
  return out
}

// Fetch every remote image referenced by Chat messages into `workDir/remote`.
// Returns { map: Map<origUrl, dataUrl>, failures: Map<origUrl, reason> } — failures drive the
// explicit "[Image not attached: …]" notices in normalizeMessages.
export async function collectRemoteImages(messages, workDir, { fetchImpl, signal, maxFiles = MAX_IMAGE_PARTS } = {}) {
  const map = new Map()
  const failures = new Map()
  try {
    const urls = []
    for (const m of Array.isArray(messages) ? messages : []) for (const u of imageUrlsOf(m?.content)) if (!u.startsWith("data:")) urls.push(u)
    if (!urls.length) return { map, failures }
    const rdir = path.join(workDir, "remote")
    mkdirSync(rdir, { recursive: true })
    const fetched = await fetchRemoteImages(urls, rdir, {
      fetchImpl, maxFiles, isCancelled: () => !!signal?.aborted,
      onSkip: (u, reason) => { if (!failures.has(u)) failures.set(u, reason) },
    })
    for (const f of fetched) if (f?.url && f?.dataUrl) map.set(f.url, f.dataUrl)
  } catch {}
  return { map, failures }
}
