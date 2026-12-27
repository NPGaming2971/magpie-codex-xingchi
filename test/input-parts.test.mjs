import { test } from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"
import {
  MAX_IMAGE_PARTS, MAX_AUDIO_PARTS, MAX_IMAGE_BYTES,
  isNativeAudioMime, isNativeAudioUrl, splitAudioForCodex, passthroughAudioItems,
  responsesContent, injectMessageContent, turnInputParts, codexInput, steerInput, toolResultContent,
} from "../lib/input-parts.mjs"

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const WAV_B64 = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA="
const FLAC_B64 = "ZkxhQwAAACAIAAAAAABgAAA="
const pngUrl = "data:image/png;base64," + PNG_B64
const wavUrl = "data:audio/wav;base64," + WAV_B64
const flacUrl = "data:audio/flac;base64," + FLAC_B64
const wavEntry = { kind: "data", mime: "audio/wav", dataUrl: wavUrl, url: wavUrl }
const flacEntry = { kind: "data", mime: "audio/flac", dataUrl: flacUrl, url: flacUrl }

test("input-parts: caps and the native-audio rule", () => {
  assert.equal(MAX_IMAGE_PARTS, 16)
  assert.equal(MAX_AUDIO_PARTS, 16)
  assert.equal(MAX_IMAGE_BYTES, 8 * 1024 * 1024)

  for (const m of ["audio/wav", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/webm", "AUDIO/WAV", "audio/mpeg; codecs=mp3"]) {
    assert.equal(isNativeAudioMime(m), true, m)
  }
  for (const m of ["audio/flac", "audio/opus", "audio/aac", "audio/x-wav", "", null]) {
    assert.equal(isNativeAudioMime(m), false, String(m))
  }

  assert.equal(isNativeAudioUrl(wavUrl), true)
  assert.equal(isNativeAudioUrl("data:audio/mpeg;base64," + WAV_B64), true)
  assert.equal(isNativeAudioUrl(flacUrl), false)
  assert.equal(isNativeAudioUrl("https://example.com/a.wav"), false)
  assert.equal(isNativeAudioUrl("data:audio/wav,raw-not-base64"), false)
})

test("input-parts: splitAudioForCodex splits native vs passthrough behind one label", () => {
  const one = splitAudioForCodex([wavEntry])
  assert.deepEqual(one.nativeUrls, [wavUrl])
  assert.deepEqual(one.extraInputParts, [])

  const two = splitAudioForCodex([wavEntry, flacEntry])
  assert.deepEqual(two.nativeUrls, [wavUrl])
  assert.equal(two.extraInputParts.length, 2)
  assert.match(two.extraInputParts[0].text, /^\[Original FLAC audio clip attached as native input_audio below\]$/)
  assert.deepEqual(two.extraInputParts[1], { type: "input_audio", audio_url: flacUrl })

  const remote = { kind: "url", mime: "audio/wav", url: "https://example.com/a.wav", dataUrl: null }
  assert.deepEqual(splitAudioForCodex([remote]).nativeUrls, [])
  assert.equal(splitAudioForCodex([remote]).extraInputParts.length, 2)
  assert.deepEqual(splitAudioForCodex([remote], { allowRemoteNative: true }).nativeUrls, ["https://example.com/a.wav"])

  const urlOnly = { kind: "url", mime: "audio/mpeg", url: "data:audio/mpeg;base64," + WAV_B64, dataUrl: null }
  assert.deepEqual(splitAudioForCodex([urlOnly]).nativeUrls, ["data:audio/mpeg;base64," + WAV_B64])
  assert.deepEqual(splitAudioForCodex([]), { nativeUrls: [], extraInputParts: [] })
  assert.deepEqual(splitAudioForCodex(null), { nativeUrls: [], extraInputParts: [] })
})

test("input-parts: passthroughAudioItems and responsesContent cap per message", () => {
  const many = Array.from({ length: 20 }, () => wavEntry)
  const items = passthroughAudioItems([...many, { dataUrl: null, url: "https://example.com/a.flac" }, null, {}])
  assert.equal(items.length, MAX_AUDIO_PARTS)
  assert.deepEqual(items[0], { type: "input_audio", audio_url: wavUrl })
  assert.equal(items.some((i) => i.audio_url === "https://example.com/a.flac"), false, "entries past the cap are dropped")

  const content = responsesContent({ text: "hi", imageUrls: Array(20).fill(pngUrl), audioUrls: Array(20).fill(wavUrl) })
  assert.equal(content.length, 1 + MAX_IMAGE_PARTS + MAX_AUDIO_PARTS)
  assert.deepEqual(content[0], { type: "input_text", text: "hi" })
  assert.deepEqual(content[1], { type: "input_image", image_url: pngUrl })
  assert.deepEqual(content[1 + MAX_IMAGE_PARTS], { type: "input_audio", audio_url: wavUrl })
  assert.deepEqual(responsesContent({}), [])
})

test("input-parts: injectMessageContent and turnInputParts for replayed history", () => {
  assert.deepEqual(injectMessageContent({ text: "hi", dataUrls: [pngUrl], audios: [] }), [
    { type: "input_text", text: "hi" },
    { type: "input_image", image_url: pngUrl },
  ])
  assert.equal(injectMessageContent({ text: "", dataUrls: [pngUrl] })[0].text, "[image]")
  assert.deepEqual(injectMessageContent({ text: "", dataUrls: [], audios: [flacEntry] }), [{ type: "input_text", text: "[audio]" }])
  assert.deepEqual(injectMessageContent({ text: "", dataUrls: [], audios: [wavEntry] }), [
    { type: "input_text", text: "[audio]" },
    { type: "input_audio", audio_url: wavUrl },
  ])
  assert.equal(injectMessageContent({ text: "", dataUrls: [], audios: [] }), null)

  const ti = turnInputParts({ text: "  ", images: ["https://example.com/a.png", pngUrl], dataUrls: [pngUrl], audios: [wavEntry, flacEntry] })
  assert.deepEqual(ti.parts, [
    { type: "image_url", url: pngUrl },
    { type: "image_url", url: "https://example.com/a.png" },
    { type: "audio", url: wavUrl },
  ])
  assert.equal(ti.passthrough.length, 2)
  assert.deepEqual(ti.passthrough[1], { type: "input_audio", audio_url: flacUrl })

  const remoteAudio = turnInputParts({ text: "listen", audios: [{ kind: "url", mime: "audio/wav", url: "https://example.com/a.wav", dataUrl: null }] })
  assert.deepEqual(remoteAudio.parts, [{ type: "text", text: "listen" }, { type: "audio", url: "https://example.com/a.wav" }])
  assert.deepEqual(remoteAudio.passthrough, [])
  assert.equal(turnInputParts({ dataUrls: Array(20).fill(pngUrl) }).parts.length, MAX_IMAGE_PARTS)
})

test("input-parts: codexInput and steerInput translate to codex input items", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xc-parts-"))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })

  assert.deepEqual(codexInput("hello"), { input: [{ type: "text", text: "hello" }], passthrough: [] })
  assert.deepEqual(codexInput(""), { input: [], passthrough: [] })

  const { input, passthrough } = codexInput([
    { type: "text", text: "t" },
    { type: "image_url", url: pngUrl },
    { type: "image", url: pngUrl },
    { type: "image_url", url: "https://example.com/y.png" },
    { type: "localImage", path: "/p.png" },
    { type: "localAudio", path: "/a.wav" },
    { type: "audio", url: wavUrl },
    { type: "audio", url: flacUrl },
  ], { dir })
  assert.equal(input[0].text, "t")
  assert.equal(input[1].type, "localImage")
  assert.ok(input[1].path.startsWith(dir) && existsSync(input[1].path))
  assert.deepEqual(readFileSync(input[1].path), Buffer.from(PNG_B64, "base64"))
  assert.deepEqual(input[2], { type: "image", url: pngUrl })
  assert.deepEqual(input[3], { type: "localImage", path: "/p.png" }, "remote image_url is skipped")
  assert.deepEqual(input[4], { type: "localAudio", path: "/a.wav" })
  assert.deepEqual(input[5], { type: "audio", url: wavUrl })
  assert.equal(input.length, 6)
  assert.equal(passthrough.length, 2)
  assert.match(passthrough[0].text, /FLAC audio clip attached as native input_audio below/)
  assert.deepEqual(passthrough[1], { type: "input_audio", audio_url: flacUrl })
  assert.deepEqual(codexInput([{ type: "image_url", url: pngUrl }]).input, [], "no dir: data URL image cannot be materialized")

  const steer = steerInput({ text: "note", imageUrls: Array(20).fill(pngUrl), audioUrls: [wavUrl, flacUrl], notices: ["[Image not attached: x]"] }, { dir })
  const types = steer.input.map((p) => p.type)
  assert.deepEqual(types.slice(0, 2), ["text", "image"])
  assert.equal(types.filter((x) => x === "image").length, MAX_IMAGE_PARTS)
  assert.deepEqual(steer.input[17], { type: "text", text: "[Image not attached: x]" })
  assert.deepEqual(steer.input[18], { type: "audio", url: wavUrl })
  assert.equal(steer.input.length, 19)
  assert.deepEqual(steer.passthrough[1], { type: "input_audio", audio_url: flacUrl })
})

test("input-parts: toolResultContent builds content items with caps and size limits", () => {
  const hugeImage = "data:image/png;base64," + "A".repeat(12 * 1024 * 1024)
  const hugeAudio = "data:audio/wav;base64," + "A".repeat(32 * 1024 * 1024)
  const items = toolResultContent({
    text: "21C",
    imageUrls: [pngUrl, "https://example.com/y.png", hugeImage],
    audioUrls: [wavUrl, flacUrl, hugeAudio],
  })
  assert.deepEqual(items, [
    { type: "inputText", text: "21C" },
    { type: "inputImage", imageUrl: pngUrl },
    { type: "inputAudio", audioUrl: wavUrl },
  ])
  assert.deepEqual(toolResultContent({}), [{ type: "inputText", text: "" }])
  const capped = toolResultContent({ text: "x", imageUrls: Array(20).fill(pngUrl), audioUrls: Array(20).fill(wavUrl) })
  assert.equal(capped.length, 1 + MAX_IMAGE_PARTS + MAX_AUDIO_PARTS)
  assert.equal(capped[1].type, "inputImage")
  assert.equal(capped[1 + MAX_IMAGE_PARTS].type, "inputAudio")
})
