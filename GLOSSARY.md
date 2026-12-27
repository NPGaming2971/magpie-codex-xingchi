# Codex Xingchi Bridge

A Magpie provider plugin that answers Chat Completions requests by driving a real Codex CLI process, so one request becomes one or more Codex turns and each turn becomes a streamed HTTP response.

## Language

### Turns and legs

**Turn**:
One Codex model run on a thread, from start until it completes, fails, or is interrupted.
_Avoid_: request, generation, call

**Leg**:
One HTTP response synthesized from a turn: the request that starts the turn, or a later request that resumes it.
_Avoid_: request, hop, round

**Leg source**:
The normalized item feed for one leg — content and reasoning deltas, parked tool calls, and the terminal outcome — that the leg protocol turns into a Chat Completions response.
_Avoid_: event stream, emitter, adapter

**Continuation**:
An HTTP request that carries tool results and answers one or more parked calls on an existing turn.
_Avoid_: resume, follow-up, second leg

**Recovery**:
Answering a request that carries tool results when no live parked call exists, by rebuilding the turn from request history.
_Avoid_: replay, fallback

**Parked call**:
A dynamic tool call a turn is waiting on, held across HTTP legs until the harness returns its result.
_Avoid_: pending tool, waiting tool, suspended call

**Lane**:
The right to run one model leg at a time. A turn holds a lane while its leg runs and gives it up when the turn parks.
_Avoid_: slot, worker, concurrency slot

**Steer**:
Input delivered into a turn that is already running instead of starting a new turn.
_Avoid_: inject, interrupt message

**Re-anchor**:
Moving a turn onto a fresh thread at the relay turn limit, keeping the native tail and a folded summary of earlier history.
_Avoid_: rollover, reset, compaction

### Input parts

**Input parts**:
The Codex wire content produced from a Chat message's text and attachments, for turn input, steer input, or tool-result content.
_Avoid_: content blocks, message parts, attachments

**Native audio**:
Audio in a format Codex accepts directly, passed through untouched.
_Avoid_: audio passthrough

**Attachment notice**:
The placeholder text written in place of an attachment that cannot be sent natively.
_Avoid_: placeholder, stub, fallback text

### Policy and configuration

**Request policy**:
The Codex settings derived for one request from the Chat body, headers, model capabilities, and plugin options: effort, service tier, reasoning summary, verbosity, and sampling overrides.
_Avoid_: options, params, settings

**Wire override**:
A per-thread rewrite of whitelisted fields on requests sent through the loopback proxy.
_Avoid_: patch, injection

**Catalog**:
The model list a Codex binary reports for itself.
_Avoid_: model list, registry

**Model spec**:
The resolved capabilities of one model: its slug, efforts, service tiers, and input modalities.
_Avoid_: model info, model config

**Codex home**:
The directory and environment a Codex process runs against.
_Avoid_: profile dir, workdir

### Identity

**Identity strip**:
The structural removal of harness-identifying fields from a request before Codex sees it.
_Avoid_: sanitize, scrub, filter
