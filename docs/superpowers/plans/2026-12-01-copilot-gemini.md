# Copilot Gemini Implementation Plan

> **For agentic workers:** Execute independent modules in parallel; the primary
> agent integrates, reviews and verifies the user-visible client flow.

**Goal:** Connect Gemini-native clients to Copilot Gemini with a main-targeted PR.

**Architecture:** Add a Gemini protocol boundary around the existing Copilot
transport. Keep conversion modules separate from HTTP routing and credentials.

**Tech Stack:** Node >=20.18.1, ESM, Fetch/Web Streams, node:test.

**Spec:** `docs/superpowers/specs/2026-12-01-copilot-gemini-design.md`

## Global constraints

No new runtime dependencies; no edits to main's cleanup; no existing-service
restart; Google-shaped errors; isolated client verification; accurate reporting
of desktop and CLI support.

## Task 1: Request conversion

- [x] Add `src/proxy/gemini-request.js` and `test/gemini-request.test.js`.
- [x] Export `geminiToChat(payload, { model, stream = false })`; return a chat
  completions body or throw an Error with `statusCode = 400`.
- [x] Cover multi-turn calls/results, inline images, system text, schemas,
  generation settings and unsupported-feature rejection.
- [x] Run `node --test test/gemini-request.test.js`.

## Task 2: Response conversion

- [x] Add `src/proxy/gemini-response.js` and `test/gemini-response.test.js`.
- [x] Export `chatToGemini(payload, model)` and
  `chatStreamToGemini(body, model, { sse = true } = {})`.
- [x] Cover fragmented UTF-8/SSE, text, parallel function arguments, usage,
  finish reasons, malformed streams, cancellation and JSON-array streaming.
- [x] Run `node --test test/gemini-response.test.js`.

## Task 3: HTTP gateway and clients

- [x] Add `src/proxy/gemini.js`; integrate `src/proxy/server.js` with native
  route-specific auth and errors, keeping the OpenAI models list unchanged.
- [x] Add `test/gemini.test.js` for native HTTP transport, auth, limits,
  model discovery, retries, cancellation and query-key redaction.
- [x] Add usage instructions and test an isolated Antigravity CLI. Record
  desktop findings with their practical limits.
- [x] Run `node scripts/check-syntax.js`, `npm test`,
  `node scripts/verify-package.mjs`, `node scripts/verify-secrets.mjs`.
- [ ] Review the final diff, commit, push `user/jiaxie/copilot-gemini-agy`,
  and use `gh pr create --base main --body-file <reviewed-body-file>`.
