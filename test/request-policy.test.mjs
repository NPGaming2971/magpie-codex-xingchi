import { test } from "node:test"
import assert from "node:assert/strict"
import {
  normalizeEffortWord, pickRequestedEffort, resolveEffort,
  toResponsesToolChoice, samplingOverrides, requestPolicy,
} from "../lib/request-policy.mjs"

test("request-policy: effort precedence and resolution", () => {
  assert.equal(normalizeEffortWord(" High "), "high")
  assert.equal(normalizeEffortWord("off"), "minimal")
  assert.equal(normalizeEffortWord("none"), "minimal")
  assert.equal(normalizeEffortWord("disabled"), "minimal")
  assert.equal(normalizeEffortWord("bogus"), null)
  assert.equal(normalizeEffortWord(42), null)

  assert.equal(pickRequestedEffort("high", { reasoning_effort: "low" }), "high")
  assert.equal(pickRequestedEffort(null, { reasoning_effort: "low", reasoningEffort: "high" }), "low")
  assert.equal(pickRequestedEffort("", { reasoningEffort: "high", reasoning: { effort: "medium" } }), "high")
  assert.equal(pickRequestedEffort(null, { reasoning: { effort: "medium" }, effort: "low" }), "medium")
  assert.equal(pickRequestedEffort(null, { reasoning: "xhigh" }), "xhigh")
  assert.equal(pickRequestedEffort(null, { effort: "low" }), "low")
  assert.equal(pickRequestedEffort(null, { reasoning_effort: "persistent" }), "persistent")
  assert.equal(pickRequestedEffort(null, {}), null)

  assert.deepEqual(resolveEffort("persistent", []), { codexEffort: "max", wireReasoningEffort: null })
  assert.deepEqual(resolveEffort("persistent", ["low", "persistent"]), { codexEffort: "max", wireReasoningEffort: "persistent" })
  assert.deepEqual(resolveEffort("ultra", []), { codexEffort: "ultra", wireReasoningEffort: null })
  assert.deepEqual(resolveEffort("bogus", ["low"]), { codexEffort: null, wireReasoningEffort: null })
})

test("request-policy: reasoning summary and verbosity precedence", () => {
  assert.equal(requestPolicy({}).reasoningSummary, "auto")
  assert.equal(requestPolicy({ options: { reasoningSummary: "concise" } }).reasoningSummary, "concise")
  assert.equal(requestPolicy({ options: { reasoningSummary: "none" } }).reasoningSummary, null)
  assert.equal(requestPolicy({ body: { reasoning_summary: "detailed" }, options: { reasoningSummary: "concise" } }).reasoningSummary, "detailed")
  assert.equal(requestPolicy({ body: { reasoningSummary: "concise" } }).reasoningSummary, "concise")
  assert.equal(requestPolicy({ body: { reasoning: { summary: "detailed" } } }).reasoningSummary, "detailed")
  assert.equal(requestPolicy({ body: { reasoning: { summary: "bogus" } }, options: { reasoningSummary: "concise" } }).reasoningSummary, "concise")
  assert.equal(requestPolicy({ body: { reasoning_summary: "none" } }).reasoningSummary, null)

  assert.equal(requestPolicy({}).verbosity, null)
  assert.equal(requestPolicy({ options: { verbosity: "low" } }).verbosity, "low")
  assert.equal(requestPolicy({ body: { verbosity: " HIGH " }, options: { verbosity: "low" } }).verbosity, "high")
  assert.equal(requestPolicy({ body: { verbosity: "max" }, options: { verbosity: "low" } }).verbosity, null)
  assert.equal(requestPolicy({ options: { verbosity: "extreme" } }).verbosity, null)
})

test("request-policy: sampling overrides and tool choice name map", () => {
  assert.equal(toResponsesToolChoice(null), undefined)
  assert.equal(toResponsesToolChoice("auto"), "auto")
  assert.equal(toResponsesToolChoice("bogus"), undefined)
  assert.deepEqual(toResponsesToolChoice({ type: "function", function: { name: "get_weather" } }), { type: "function", name: "get_weather" })
  assert.deepEqual(toResponsesToolChoice({ type: "function", name: "lookup" }, { lookup: "w_lookup" }), { type: "function", name: "w_lookup" })
  assert.deepEqual(toResponsesToolChoice({ type: "function", name: "other" }, { lookup: "w_lookup" }), { type: "function", name: "other" })
  assert.deepEqual(toResponsesToolChoice({ type: "web_search" }), { type: "web_search" })

  assert.equal(samplingOverrides({}), null)
  assert.equal(samplingOverrides({ temperature: null, max_tokens: 0, tool_choice: "bogus" }), null)
  assert.deepEqual(
    samplingOverrides({ temperature: "0.3", max_tokens: 5.4, tool_choice: { type: "function", function: { name: "get_weather" } }, parallel_tool_calls: true }, { get_weather: "w_get_weather" }),
    { temperature: 0.3, max_output_tokens: 5, tool_choice: { type: "function", name: "w_get_weather" }, parallel_tool_calls: true },
  )
  assert.deepEqual(samplingOverrides({ max_completion_tokens: 300, max_tokens: 100, top_p: 0.9 }), { top_p: 0.9, max_output_tokens: 300 })
  assert.deepEqual(samplingOverrides({ top_p: "" }), null)
})

test("request-policy: full policy composes knobs and wire overrides", () => {
  const bare = requestPolicy({ body: { model: "m" } })
  assert.deepEqual(bare, { effort: null, wireEffort: null, serviceTier: null, reasoningSummary: "auto", verbosity: null, overrides: null })

  const p = requestPolicy({
    body: {
      reasoning_effort: "low", service_tier: " priority ", verbosity: "high", temperature: 0.2, max_tokens: 64,
      tool_choice: { type: "function", function: { name: "lookup" } }, reasoning: { summary: "detailed" },
    },
    headerEffort: "persistent",
    modelEfforts: ["low", "persistent"],
    options: { reasoningSummary: "concise", verbosity: "low" },
    toolNameMap: { lookup: "w_lookup" },
  })
  assert.equal(p.effort, "max")
  assert.equal(p.wireEffort, "persistent")
  assert.equal(p.serviceTier, "priority")
  assert.equal(p.reasoningSummary, "detailed")
  assert.equal(p.verbosity, "high")
  assert.deepEqual(p.overrides, {
    temperature: 0.2, max_output_tokens: 64, tool_choice: { type: "function", name: "w_lookup" },
    verbosity: "high", reasoning_summary: "detailed", reasoning_effort: "persistent",
  })

  // Option-level verbosity/summary travel as wire overrides; summary "none" is explicit on the wire only.
  const opt = requestPolicy({ body: { reasoning_summary: "none" }, options: { verbosity: "low" } })
  assert.equal(opt.reasoningSummary, null)
  assert.deepEqual(opt.overrides, { verbosity: "low", reasoning_summary: "none" })
  const optOnly = requestPolicy({ options: { reasoningSummary: "concise", verbosity: "medium" } })
  assert.equal(optOnly.reasoningSummary, "concise")
  assert.deepEqual(optOnly.overrides, { verbosity: "medium" })

  // Persistent without model support drops the wire effort; "default" tier is ignored.
  const noPersist = requestPolicy({ body: { reasoning_effort: "persistent", service_tier: "default" }, modelEfforts: ["low"] })
  assert.equal(noPersist.effort, "max")
  assert.equal(noPersist.wireEffort, null)
  assert.equal(noPersist.serviceTier, null)
  assert.equal(noPersist.overrides, null)
  assert.equal(requestPolicy({ body: { service_tier: 3 } }).serviceTier, null)
})
