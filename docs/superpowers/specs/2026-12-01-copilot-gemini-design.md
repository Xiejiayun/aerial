# Copilot Gemini native API

## Approved direction

Expose Copilot's Gemini chat models through the Gemini native API in the existing
local Aerial server. The user approved implementation on 2026-12-01, on a separate
branch with a pull request targeting main. Keep the existing main worktree's
uncommitted cleanup out of this branch.

## API and implementation

- Add authenticated `/v1beta/models` and per-model Gemini resource routes
  without replacing the existing OpenAI `/v1/models` list. The native list is
  `/v1beta/models`; per-model generation methods accept both v1 and v1beta.
- Support `generateContent`, `streamGenerateContent`, and `countTokens`, plus
  native model list/get. Select only Copilot Gemini models advertising chat.
- Accept Aerial's local key in `x-goog-api-key`, `?key=`, or existing auth headers
  on native routes. Strip query strings from request logs so query keys cannot
  leak. Never forward the local key upstream.
- Translate system instructions, text and inline images, conversation roles,
  tool declarations/calls/results, generation parameters and JSON output.
- Translate candidates, finish reasons and token usage back to Gemini. Stream
  text promptly, assemble fragmented function arguments before emitting calls,
  and preserve backpressure and disconnect cancellation.
- Reuse Copilot token exchange and one-time 401 refresh via `proxyFetch`.
  Preserve retry/rate-limit response headers. Use Google-style error objects.
- Token counts are local estimates with `x-aerial-token-count: estimate`, not
  Google tokenizer results. Unsupported Google-hosted capabilities such as
  files, caching, search and code execution receive explicit errors.
- Retain Node >=20.18.1, ESM, and no new runtime dependencies.

## Clients and verification

Antigravity CLI officially supports `modelProvider: "gemini"`, `GEMINI_API_KEY`,
`GOOGLE_GEMINI_BASE_URL`, and `customModelsConfig`. Document the exact working
configuration after testing an isolated official CLI binary. Investigate desktop
Antigravity separately; do not claim desktop support based on CLI results.

Use isolated config/home directories for tests. Verify native HTTP JSON, SSE,
multi-turn tools, validation, authentication before body upload, cancellation,
upstream errors and query-key redaction. Run syntax, full tests, package and
secret gates before opening the PR. A small explicit client acceptance run is
part of this feature's verification, separate from automated fixture tests;
do not change or restart the user's existing service.

Sources: https://antigravity.google/docs/install/?tab=cli#point-the-cli-to-a-custom-endpoint
and https://antigravity.google/docs/settings/?tab=cli#custommodelsconfig-and-gcp.

## Acceptance evidence (2026-12-01)

Official Windows agy 1.5.20 was downloaded to a temporary directory and its
SHA-512 verified. With isolated client/config directories and a second Aerial
server on an ephemeral loopback port, Copilot `gemini-4-neon` returned
`AERIAL_AGY_OK` through agy. A separate run called `read_file`, read a temporary
fixture and returned its exact contents after two upstream inference requests.
Both CLI runs reported SUCCESS. The user's running service was unchanged.

The working client setting is `modelName: "gemini-api://gemini-4-neon"` together
with `GOOGLE_GEMINI_BASE_URL` set to the Aerial origin. `supportsThinking: true`
makes agy send `thinkingBudget: -1`; disabling thinking makes it send budget 0,
which this Copilot model rejects. The gateway reports that incompatibility.

Desktop Antigravity App/IDE native Agent configuration remains unverified.
Public CLI configuration instructions do not establish desktop support.

## Direct agy setup

`aerial setup agy` follows the existing setup readiness gate and manages agy's
default settings with exact backups and edit-preserving teardown. The user chose
persistent Windows user environment variables so a newly opened terminal can
run `agy` directly. Both environment values are journaled privately, paired with
settings backups, and restored together on failure or explicit recovery. Setup
status and doctor include agy. Other platforms retain session-specific setup.

agy 1.5.20 requires the full built-in preset `Gemini 4 Neon (Medium)` for reliable
default startup. A persisted custom model label fails to resolve, and incomplete
built-in labels silently select another model. Automatic setup therefore accepts
only the verified Copilot `gemini-4-neon` model and saves medium effort. It writes
only `modelProvider` and `model`, preserving existing custom models. Model names
alone do not establish ownership: takeover and environment journals do.

End-to-end acceptance used the real setup command handler, a real Copilot native
readiness request, isolated settings, and a simulated Windows user environment
store. Launching official agy without `--settings` or `--model` then returned
`AERIAL_SETUP_AGY_OK` from Copilot. The real PowerShell environment script's read,
write and rollback control flow was separately tested with an in-memory .NET
environment type; the user's actual registry and installed service were not
changed by verification.
