# Changelog

All notable changes to `@jiayunxie/aerial` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.6] - 2026-12-20

### Fixed

- Preserve edits to Codex, Claude Code and Antigravity settings across repeated setup, restore and teardown. `aerial setup restore --latest codex` now restores the selected client regardless of option order.
- Refuse to overwrite malformed configuration or accept blank option values and whitespace-padded key overrides. Temporary prompt-cache overrides no longer become permanent when saving unrelated settings.
- Skip interactive setup menus when input or output is redirected, restore the terminal on cancellation, and finish writing piped output before the CLI exits. Port conflicts now include the address and a way to choose another port.
- Reject malformed conversation JSON with HTTP 400, report invalid upstream model catalogs as failures, and check response content before reporting successful probes or setup. Grok setup clears obsolete reasoning settings when switching to client defaults.

### Performance

- Parse fragmented server-sent events incrementally, preserve backpressure and cancellation when measuring JSON cache usage, and limit the model catalog cache to eight entries across token rotations.

## [0.5.5] - 2026-12-15

### Fixed

- `aerial setup agy` now offers Gemini models and reasoning efforts supported by both Copilot and the installed Antigravity CLI, instead of restricting setup to Neon. Carbon is selectable when available. Existing Neon configurations still work.

## [0.5.4] - 2026-12-10

### Added

- Configure the official Grok CLI with `aerial setup grok`. Select a Copilot Grok Responses model and reasoning effort, authenticate with a local key helper, and inspect, restore, or detach the client configuration.

## [0.5.3] - 2026-12-08

### Fixed

- Accept empty `functionResponse.parts` from Antigravity CLI instead of rejecting the next turn with HTTP 400. Forward supported inline image attachments after all parallel tool results, preserving call IDs and display names.

## [0.5.2] - 2026-12-01

### Added

- Let `aerial setup agy` choose a model-supported reasoning effort (`low`, `medium`, `high`, or `xhigh`) interactively or through `--effort`. Save the matching native agy model preset so plain `agy` uses the selected level on subsequent runs.
- Accept Gemini `thinkingLevel: "XHIGH"` and validate it against the upstream model's advertised capabilities.

### Fixed

- Report the effort from the actual saved agy preset, retain supported existing choices during setup, and reject unsupported explicit levels before changing settings.
- Preserve the original teardown baseline when restoring an earlier agy effort, including transactional rollback if settings or environment recovery fails.

## [0.5.1] - 2026-12-01

### Added

- Expose Copilot Gemini chat models through native Gemini model discovery, generation and streaming routes. Translate text, inline images, system instructions, structured output and multi-turn function calls. `countTokens` returns a local estimate.
- Add `aerial setup agy` on Windows with connection verification, settings backups, persistent user environment configuration, paired restore and edit-preserving teardown. Status and doctor now recognize configured agy clients.

### Compatibility

- Automatic agy setup currently selects the verified `Gemini 4 Neon (Medium)` preset (`gemini-4-neon`). Other models and platforms use the documented session-specific configuration.
- Setup persists `GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL` for the Windows user, affecting other Gemini clients. Reopen the terminal application before running `agy`; rerun setup after changing the local key or gateway address.
- Antigravity CLI has been verified with a real Copilot conversation and tool call. Desktop Antigravity's built-in Agent custom-endpoint integration remains unverified.

### Documentation

- Clarify npm installation, upgrades, background-service refresh, executable-path troubleshooting and migration from removed outbound proxy support.

## [0.4.1]

### Breaking change: outbound proxies

- Aerial no longer discovers PAC or system proxies, routes upstream traffic through HTTP/SOCKS proxies, or provides the `aerial proxy` command. The local gateway for Codex, Claude Code and the Images API remains available.
- If you depend on an outbound proxy, stay on `0.3.9` until you have verified direct access to GitHub and Copilot. With an active legacy proxy setting, Aerial blocks upstream requests rather than silently switching your traffic to a direct connection.
- To migrate, back up your Aerial configuration, unset `AERIAL_UPSTREAM_PROXY` and remove only `upstreamProxyMode`, `upstreamProxyEndpoint` and `upstreamProxySource` from the `config.json` named in the error. Keep your credentials and other settings. For an existing managed service, run `aerial service install` and then `aerial service restart` after upgrading.
- To roll back, run `npm install -g @jiayunxie/aerial@0.3.9`, restore your previous proxy settings, and repeat the service refresh if applicable.

### CLI

- Use `aerial status --gateway` or `aerial doctor --gateway` to check the local gateway without configuring a coding client. In JSON, `gatewayReady` and `clientReady` distinguish the two checks. Without `--gateway`, the existing exit-code behavior is unchanged.
- Help, version and key lookup now load only the code they need, reducing CLI startup time.

## [0.3.9] - 2026-11-12

### Added

- Add authenticated `POST /v1/images/generations` and `POST /v1/images/edits` to the local Aerial service, reusing Copilot token refresh, upstream HTTP(S)/SOCKS5 proxy settings, cancellation, backpressure, and the 32 MiB request limit.
- Preserve generation/edit JSON, multipart image files and masks, image options, and upstream JSON/SSE responses without conversation transformations or image-response cache telemetry copies.
- Discover image models through `image_generation` and `image_edit` route annotations. Show image route counts in `aerial probe` and `aerial proxy status`; probes remain catalog-only for images, including `--live`.
- Document generation, native 4K requests when supported upstream, multipart editing, downloads, account requirements, retry behavior, and client integration boundaries.

### Upgrade

- Restart existing background installations with `aerial service install` and `aerial service restart` to load the image routes. Image-only models are used through the Images API, rather than as Codex or Claude Code conversation models.

## [0.3.8] - 2026-10-26

### Fixed

- Restore original encrypted function declarations for explicitly identified Codex compaction requests that omit tools. Bind completed streaming calls to snapshots from their generating request, including inline `additional_tools` and namespaces, and require an exact match within the same conversation, installation, and model. Both HTTP and opt-in upstream WebSocket streams share this handling.
- Set `tool_choice: "none"` when restoring declarations so historical arguments can be interpreted without enabling new tool calls during compaction. Preserve input, encrypted arguments, response bytes, cancellation, and backpressure behavior.

### Privacy and limits

- Keep the replay cache process-local, with a six-hour TTL, at most 1,024 calls, and a 4 MiB content budget for serialized declarations and hashed keys. Do not store argument text; log only the restored declaration count. Missing or conflicting same-name schemas prevent restoration rather than guessing a historical declaration.
- Restarting Aerial, cache eviction, missing session metadata, and calls generated before observation can prevent recovery. This compatibility fix does not guarantee repair of existing failed chats or every compaction/stream failure; it does not decrypt arguments locally or persist history.

## [0.3.7] - 2026-10-26

### Added

- Record `upstream_response_failed` diagnostics for Responses `response.failed` and `error` stream events, including bounded credential-redacted error details, the selected model, and available request/response IDs. Correlate HTTP authentication retries and opt-in upstream WebSocket requests without logging request input or response output fields.

### Fixed

- Observe failure events across fragmented UTF-8, CRLF, multiline SSE data, and a final frame without a delimiter while forwarding the original stream unchanged. Preserve existing cache telemetry and cancellation behavior.

### Notes

- This release makes upstream failures during Codex compaction diagnosable; it does not claim to resolve every upstream compaction failure, change compact thresholds, or automatically retry failed streams.

### Security

- Upgrade `undici` to `7.30.1` and the locked transitive `ip-address` dependency to `10.7.4` to address the dependency advisories reported by the release audit without adding dependencies or changing major versions.

## [0.3.6] - 2026-10-13

### Added

- Verify the running proxy, generated credential helper, and selected upstream route before switching a client to Aerial. Normal setup sends one small inference request; `--configure-only --model <id>` provides explicit unverified offline configuration.
- Add `setup --verbose` for configuration paths and backup details while keeping normal completion output focused on readiness and the next step.

### Fixed

- Preserve the original provider across repeated setup and teardown with a takeover journal and three-way restoration. Handle interrupted writes, empty settings containers, and legacy backups without discarding unrelated user changes.
- Use Claude Code's native model identities and per-model effort settings. Persist only effort levels supported by both the client and upstream model; show any requested-to-effective fallback. Session-only `--effort max` remains available without being falsely persisted as a default.
- Remove conflicting Claude user-level provider overrides during setup and diagnose inherited environment overrides without exposing their values. Status now reports the effective saved model and effort.
- Parse and edit Codex TOML structurally, preserve unrelated formatting, migrate old Aerial profiles, respect client directory overrides, and bind helpers and services to the selected Aerial configuration directory.
- Validate help and arguments before side effects. Report authentication, model access, network, and inference failures with actionable guidance and unsuccessful exit codes where appropriate.
- Cancel token/catalog waits, retries, HTTP requests, and WebSocket work when clients disconnect, while preserving shared token refreshes needed by other callers.
- Correct Linux foreground health and unknown service states. Use locale-independent Windows task state and structured task registration for long and Unicode paths; standard interactive-user installation no longer requires an Administrator terminal.
- Correct IPv6 loopback URLs, preserve upstream retry/rate-limit/request-ID headers, and include tools, system instructions, non-ASCII text, and media in conservative token estimates.
- Fail release preflight on ambiguous version history or previously used versions. Manual release dispatch now validates, creates its immutable tag, publishes, and verifies in one workflow run.

### Security

- Update vulnerable dependencies and check the authoritative npm audit feed in CI and Release.
- Preserve restrictive permissions for sensitive configuration writes, reject unsafe symlink replacement, and redact proxy credentials from diagnostics.

### Upgrade

- Run `aerial update` to install this release. For a background installation, run `aerial service install` and `aerial service restart` to refresh its launcher and load the new code; a standard user terminal is supported on Windows.
- Start Aerial before running normal client setup. Re-run `aerial setup claude` to apply native model mapping and saved effort fixes, then restart Claude Code. Project or managed settings may still override user settings; send a prompt in the restarted client to confirm readiness.

## [0.3.5] - 2026-10-13

### Added

- Add `aerial update` (alias `aerial upgrade`) to check the configured npm registry and upgrade an npm global installation to its latest stable release, with version verification and service restart instructions. Use `--check` to inspect updates without installing. Registry failures, local/linked installations, and failed installs are reported without claiming success; newer local versions are never downgraded.

### Upgrade

- Versions before 0.3.5 need a one-time upgrade with `npm install -g @jiayunxie/aerial@latest` before the new update command is available. The command respects npm's configured registry and proxy settings; mirrors may serve an older release until they synchronize.
- After upgrading a background installation, run `aerial service install` and `aerial service restart` to load the updated code. On Windows, run these commands from an Administrator terminal.

### Known limitations

- The configured dependency audit feed still reports three existing high-severity findings in `ip-address`, `smol-toml`, and `undici`. This release adds the update command and leaves those dependencies unchanged; it does not resolve those findings.

## [0.3.4] - 2026-10-13

### Fixed

- Handle client WebSocket upgrade socket errors, including `ECONNRESET` and `EPIPE`, so a failed connection is closed without terminating the proxy. The normal HTTP 501 rejection is unchanged.
- Restart an unsuccessfully exited Windows service process after one minute, up to 999 retries. The wrapper stays under Task Scheduler supervision during the retry delay so explicitly stopping the service also stops recovery.
- Configure the Windows task to retry startup failures every minute, up to 999 attempts, with no execution time limit and no battery-related start or stop restrictions.
- Fail Windows service installation if recovery settings cannot be applied, report the configuration error, and avoid starting a task with incomplete settings.

### Upgrade

- Existing Windows installations must run `aerial service install` from an Administrator terminal, then `aerial service restart`, to apply the recovery settings and load the updated code.

## [0.3.3] - 2026-09-14

### Fixed

- Start the Windows background service without opening a blank Windows Terminal window, using a hidden Windows Script Host launcher that waits for the proxy to exit.
- Stop and restart the complete Windows service process tree, including PowerShell and Node. If stopping fails, uninstall preserves the task and wrapper for retry.
- Keep native stderr output from prematurely stopping the Windows wrapper, and propagate the proxy's exit code to Task Scheduler.
- Preserve non-ASCII paths in the generated Windows PowerShell wrapper with UTF-8 encoding detection.

### Upgrade

- Existing Windows installations must run `aerial service install` from an Administrator terminal, followed by `aerial service restart`, to apply the new launcher. The installation terminal can then be closed.

### Known limitations

- The configured dependency audit feed reports three pre-existing high-severity advisories in `ip-address`, `smol-toml`, and `undici`. Compatible patched versions were unavailable from the official registry during release verification. This release preserves the Node.js 20.18.1 support floor and does not resolve those advisories; malformed local Codex TOML files remain a potential CLI denial-of-service input.

## [0.3.2] - 2026-07-18

### Fixed

- Prevented upstream response-stream failures, including connections terminated across macOS sleep and wake, from triggering `ERR_HTTP_HEADERS_SENT` and terminating the Aerial process after response headers were already committed.
- Made response backpressure waits abort when the client disconnects so abandoned requests cancel their upstream stream instead of remaining stuck.
- Changed the macOS LaunchAgent to unconditional `KeepAlive = true`, while preserving explicit stop and uninstall through `launchctl bootout`, so a loaded service is supervised regardless of its previous exit status.

## [0.3.1] - 2026-07-17

### Added

- Added a reusable release preflight with local `new-release` and GitHub Actions `workflow` modes. It enforces the `0.A.B` version policy, manifest agreement, monotonic registry history, explicit-E404 handling, clean synchronized `main`, immutable tag identity, and same-commit workflow recovery.

### Changed

- Claude effort handling is now model-aware across setup and Messages requests. Native `max` is preserved when the live Copilot model advertises it; otherwise Aerial selects the nearest lower supported effort.
- Claude Code setup and the proxy accept `ultracode` intent while persisting the compatible native `max` setting, or a lower catalog-supported effort, instead of writing the alias literally.
- Explicit Messages effort requests for non-Opus Claude models now use selected-model capability metadata when available, with the same conservative catalog-free fallback.

### Fixed

- Prevented Claude effort fallback metadata from switching ordinary effort requests to an unrelated same-family model that only advertises a lower effort.
- Hardened release recovery so empty or malformed registry output, network failures, authentication failures, and server errors can no longer be mistaken for an unpublished version.

## [0.2.7] - 2026-07-14

### Changed

- Codex effort selection and proxy routing are now model-aware. Native `max` is preserved when Copilot advertises it, `ultra` falls back to the nearest supported level, and Codex `minimal` maps to Copilot `none`.
- Codex and Claude effort semantics are separated. Claude keeps `max` as an `xhigh` alias, while Codex setup no longer overwrites the Claude-oriented Aerial `defaultEffort` fallback.
- The last successful model catalog remains available as a stale fallback when a refresh fails.

### Security

- Updated `undici` to 7.28.0 to address upstream TLS validation, proxy-pool isolation, WebSocket denial-of-service, and HTTP parsing advisories.

## [0.2.6] - 2026-05-30

### Changed

- CI and release gates now test the declared Node.js 20.18.1 package floor in addition to Node.js 22 before publishing.

### Fixed

- Pressing `q`, Esc, or Ctrl-C in setup model/effort pickers now cancels setup instead of continuing with the highlighted value.
- `package-lock.json` now points the `aerial` binary at the shipped `src/cli/index.js` entrypoint.
- Updated usage and release documentation so Codex effort placement and Node.js support match the current implementation.

## [0.2.5] - 2026-05-28

### Fixed

- Fixed Claude Code setup so `--effort <value>` writes Claude Code's native `effortLevel` setting while preserving Aerial `defaultEffort` as the proxy fallback.
- Stabilized the release pipeline after nightly publishing was removed and kept stable releases on the single OIDC-backed publish workflow.

## [0.2.3] - 2026-05-26

### Fixed

- Fixed Windows `aerial service install` task registration so Task Scheduler receives `powershell.exe` as the action command with the wrapper path quoted in the arguments, instead of persisting literal backslash-escaped quotes that made `AerialLocalProxy` fail with `ERROR_FILE_NOT_FOUND`.

## [0.2.2] - 2026-05-26

### Fixed

- Bumped package metadata for the stable 0.2.2 release.

## [0.2.1] - 2026-05-26

### Fixed

- Lowered the package Node requirement from Node.js 24+ to Node.js 20.18.1+ and removed the generated service wrapper's Codex.app-specific Node fallback path.
- Redacted proxy URL userinfo from `aerial proxy status`, `aerial proxy enable --json`, and candidate diagnostics.
- Added a 1 MiB PAC file read limit for proxy auto-discovery.
- Added regression coverage for proxy enable failures preserving existing config, env proxy override precedence, and proxy validation failure paths.

## [0.2.0] - 2026-05-26

### Added

- `aerial doctor` now reports invalid `config.json` as a structured `config.file` failure with a concrete `aerial config reset` repair command instead of surfacing a raw JSON parse exception.
- Added `aerial config reset` to rewrite the Aerial config file back to defaults when local configuration is corrupt.
- Added `aerial proxy status|enable|disable` for smart upstream proxy discovery, validation, egress reporting, and Copilot route visibility checks on restricted networks.
- Added first-class SOCKS5 upstream proxy support, including PAC-discovered Shadowsocks endpoints and an internal loopback CONNECT bridge for fetch and WebSocket traffic.

### Changed

- Raised the package Node requirement to Node.js 24+ and made generated service wrappers prefer a Node 24+ binary when available. This is a breaking runtime requirement change from the 0.1.x line.

### Fixed

- `aerial setup codex` now writes root-level `model_provider` and `model` keys before existing TOML sections, preventing existing `[profiles.*]` blocks from accidentally capturing Aerial's root Codex settings.
- Protected inference routes now validate the local Aerial API key before reading request bodies, and oversized authenticated bodies are rejected with HTTP 413.
- `aerial config set port` now rejects non-integer and out-of-range ports instead of writing invalid JSON values, and `aerial config set host` now accepts loopback hosts only.
- Structured logs now recursively redact sensitive nested fields and scrub common token-shaped values inside strings before writing.

## [0.1.10] - 2026-05-22

### Added

- `aerial setup codex` and `aerial setup claude` now run an interactive wizard for model and effort selection when those flags are omitted. `--model <id>` and `--effort <low|medium|high|xhigh|max>` skip the prompts; `max` is accepted as an alias for `xhigh`. Under non-TTY (CI/pipes) the wizard does not prompt and falls back to the default effort `medium`.
- `aerial config set defaultEffort <value>` persists the Aerial-wide default reasoning effort. `setup codex` writes `model_reasoning_effort` into the `[profiles.aerial]` block of `~/.codex/config.toml`; `setup claude` does not write effort into Claude `settings.json` and instead syncs Aerial `defaultEffort`. The local Anthropic proxy injects the Aerial default into `/v1/messages` payloads for Claude Opus 4.7 only when the request does not already specify `output_config.effort` and is not using `thinking.type = "adaptive"` without an explicit effort.
- `aerial setup status` and `aerial status --json` now expose an additive `clients.codex.effort` and `clients.claude.effort` field under the existing `aerial.setup-status.v1` schema. Values are the canonical effort string or `"missing"` when no effort is configured for that client.

### Changed

- `aerial setup codex` and `aerial setup claude` completion output now prints a single grouped summary block (CLI, model, effort, proxy URL, config file, backup path, auth helper, and a short note) so users can see at a glance what was configured and where to look on disk.

## [0.1.9] - 2026-05-22

### Added

- `aerial doctor` now emits a structured `aerial.doctor.v1` diagnostic report with fail/warn/info checks, machine-readable repair commands, and the current status blocks, giving users a single local troubleshooting entry point without contacting Copilot upstream.
- `aerial service status --json` now includes additive `service.wrapper` diagnostics for installed services, including wrapper node/CLI paths, existence checks, log-config parseability, and stale reason enums.
- Added a token-fingerprint-keyed model catalog cache used by Claude Opus 4.7 effort routing, avoiding an extra `/models` request on every compatible Claude request while keeping failures uncached.

### Changed

- Codex setup now uses the shorter local provider display name `Aerial`.

### Fixed

- Service diagnostics now detect stale generated wrappers when the embedded Node path, CLI path, or log rotation config is missing or unparseable, while preserving `status.ok` unless the service is otherwise unhealthy.
- Claude Opus 4.7 effort routing now shares a small catalog compatibility helper so same-family, `/v1/messages`, adaptive-thinking, and requested-effort checks are centralized and covered by focused tests.

### Notes

- Setup wizard improvements for interactive model and effort selection are intentionally kept for the next release track instead of being mixed into this hardening release.

## [0.1.8] - 2026-05-22

### Fixed

- Claude Opus 4.7 effort routing now resolves compatible models from the live `/v1/models` catalog instead of hardcoding `claude-opus-4.7-1m-internal`. Aerial only rewrites the model when a same-family `/v1/messages` model advertises adaptive thinking and the requested reasoning effort; otherwise it leaves the model ID unchanged and lets Copilot return the authoritative upstream error.
- Legacy Claude Opus 4.7 aliases such as `claude-opus-4.7-high` and hyphenated `claude-opus-4-7` are now mapped through the same catalog-based resolver, so future Copilot model changes do not require another hardcoded suffix table.

## [0.1.7] - 2026-05-22

### Fixed

- Claude Code requests that still send Anthropic's legacy `thinking: { type: "enabled" }` schema are now translated to `thinking: { type: "adaptive" }` with `output_config.effort`, preventing the Claude Opus 4.7 `"thinking.type.enabled" is not supported` error.
- Claude Opus 4.7 effort routing now uses the currently available `claude-opus-4.7-1m-internal` model for non-medium effort requests, and normalizes older `claude-opus-4.7-high` / `claude-opus-4.7-xhigh` IDs to that model while preserving `output_config.effort`.
- `aerial service install` and `aerial service start` now poll `/health` after the platform service manager reports success. If the background process does not become a healthy Aerial proxy, the command returns a diagnostic `health_check_failed` result instead of reporting a false success.
- Service install/start failure output now includes log paths, wrapper node path, health probe summary, and a next diagnostic command (`aerial service status --json`) without exposing token or key values.
- The service install GitHub-token warning now distinguishes an env-only `AERIAL_GITHUB_TOKEN`, clarifying that background services do not inherit shell-scoped environment variables and that `aerial login` persists a service-readable token.

## [0.1.6] - 2026-05-22

### Added

- `aerial setup codex` and `aerial setup claude` now discover the live Copilot model list when `--model` is omitted, show client-compatible choices, and select from the appropriate route (`responses` for Codex, `messages` for Claude Code).
- Added top-level `aerial status` / `aerial status --json` as a single daily summary for setup, auth, service, and health.
- `GET /` on the local proxy now returns an unauthenticated friendly status payload pointing at `/health` and `aerial status`, instead of the `authentication_error` users used to see when opening `http://127.0.0.1:18181/` in a browser. POST inference routes still require the Aerial API key.
- `GET /v1/models` is now reachable without the local Aerial API key so users can inspect the model catalog from a browser or unauthenticated `curl`. POST inference routes (`/v1/responses`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/chat/completions`) still require the key.
- Setup model selection picks a route-aware recommended default by ranking `gpt-N.M` versions descending and preferring stable IDs (no `-preview`, `-codex`, `-mini`, `-nano`, or `-turbo` suffix). When no stable model is available the highest-versioned suffix variant is offered with `source: "recommended_fallback"`. `--model <id>` always overrides the recommendation.
- `aerial login` now reuses an existing GitHub token instead of always launching the device flow. If a non-empty token is already present (file or `AERIAL_GITHUB_TOKEN` env), `aerial login` exits 0 with a hint that the login is not verified and pointing at `--force` to sign in again. `aerial login --force` re-runs the device flow, unless `AERIAL_GITHUB_TOKEN` is set, in which case the env value would shadow any new file token and the command exits 1 asking the user to unset it first.
- `GET /v1/models` without a GitHub token now returns HTTP 401 with `error.aerial.status = "login_required"` from the server route layer, before contacting Copilot. When a GitHub token is present but Copilot upstream rejects it, the route returns the upstream 401/403 with `error.aerial.status = "upstream_auth_failed"` and `upstream_status`, and a message suggesting `aerial login --force`. Neither response carries `WWW-Authenticate` nor open-CORS headers, and no token/key/path is leaked.
- `aerial setup status` / `aerial status` JSON now exposes `auth.github_token.source` (`"missing" | "file" | "env"`) so consumers can distinguish a persisted file login from a process-scoped `AERIAL_GITHUB_TOKEN`. The legacy `auth.github_token.exists` field is now a derived `source !== "missing"`.
- `aerial status --json` adds a top-level `hints: []` array for non-blocking advisories. `nextSteps` remains reserved for actions that must be taken to reach `ok: true`. An env-only GitHub login surfaces a hint that `AERIAL_GITHUB_TOKEN` is process-scoped and the background service may not see it.

### Changed

- Rewrote the npm README around the shortest working path: `aerial login`, client-specific setup, `aerial service install`, and `aerial status`.
- Hid local key management commands from the normal help/readme path; they remain available for internal helpers and advanced troubleshooting.
- Claude Code setup now writes an absolute API-key helper command, avoiding reliance on `aerial` being visible on `PATH` when Claude Code starts.
- `aerial status` `ok` now also requires at least one client (Codex or Claude) to route through Aerial. A healthy local service with no client configured no longer reports `ok: true`; the next step is `aerial setup codex` or `aerial setup claude`. When the local Aerial API key is missing, the next step points at `aerial setup ...` (which re-creates the key), not the hidden `key generate` command.
- `aerial status` text output now shows `github login: present (file)`, `present (env)`, or `missing` instead of a boolean, and adds a `hints:` section below `next:` when there are non-blocking advisories.
- `readGitHubToken()` now trims `AERIAL_GITHUB_TOKEN` (matching the existing file-token trim). A whitespace-only env value no longer shadows a persisted file token, fixing a class of "I ran aerial login but the server still says missing GitHub token" loops.

## [0.1.5] - 2026-05-22

### Changed

- Removed `aerial setup all` as a client setup shortcut. Users now configure Codex and Claude Code explicitly with `aerial setup codex` and `aerial setup claude`, which avoids implying that one model ID is valid for both clients.
- Updated README and usage docs so the happy path no longer asks users to provide `--model` during first run. Explicit model pinning remains available through each client-specific setup command.

## [0.1.4] - 2026-05-22

### Fixed

- Codex setup no longer depends on users exporting `AERIAL_API_KEY`. `aerial setup codex` now writes Codex's command-backed provider auth block, which calls the installed Aerial CLI to print the local key on demand. This keeps the key in Aerial's private storage and avoids the macOS `Missing environment variable: AERIAL_API_KEY` failure mode after setup.
- Setup output and docs now describe automatic local-key wiring instead of asking users to generate, copy, or persist an environment variable.

## [0.1.3] - 2026-05-21

### Added

- Service MVP for managing Aerial as a background service.
  - macOS: launchd LaunchAgent at `~/Library/LaunchAgents/com.jiayunxie.aerial.plist` driven by `aerial service install/start/stop/restart/uninstall/status`.
  - Windows: Task Scheduler integration with the `AerialLocalProxy` task and the `aerial service` subcommand mirror.
  - 5-branch install state machine: `port_conflict`, `foreground_aerial`, `managed_already`, `managed_running`, `absent`.
  - `managed_running` re-install regenerates the plist / wrapper / schtasks definition without recycling the running service and reports `definitionUpdated: true`.
- `aerial setup status` JSON report covering Codex / Claude config state and Aerial API key presence.
- `aerial setup restore <codex|claude|all> --latest` to restore the most recent backup with parse validation and atomic writes; a `.aerial-pre-restore-<timestamp>` snapshot is preserved alongside.
- `aerial teardown` end-to-end rollback: restores client configs from their latest aerial backups and uninstalls the bundled service in one step, surfacing `FAILED(reason)` from either side.
- Opt-in size-bounded file logger via `AERIAL_LOG_FILE`, with automatic rotation gated by `AERIAL_LOG_MAX_BYTES` and `AERIAL_LOG_BACKUPS`. Service wrappers bake these rotation env vars at install time.
- `aerial.service-status.v1` status schema: `service`, `health`, `logs`, and `auth` blocks. The `logs.source` field is `installed-wrapper` when a parseable wrapper is on disk, otherwise `next-install-default`.

### Fixed

- Windows `service install` under the `foreground_aerial` branch now gates `definitionUpdated: true` on a successful `schtasks /Create`. When the create call fails (for example, corporate UAC-filtered medium-IL accounts denying `/SC ONLOGON /RL LIMITED`), the install returns `ok: false, reason: "foreground_definition_refresh_failed", definitionUpdated: false` and surfaces the underlying `schtasks` stderr instead of misleadingly reporting that the definition was updated. This mirrors the existing `managed_running` failure gate.
- `restoreAllClients` regression test was non-deterministic on macOS because the EXDEV-rename mock only matched the logical destination path while `restoreClient` writes via `fs.realpathSync(destination)` (which expands `/var/folders/...` to `/private/var/folders/...` on darwin). The test now matches both the logical and realpath-resolved destinations so macOS CI is deterministic.

### Notes

- Linux service management remains intentionally unsupported (`reason: "unsupported_platform"`). Run `aerial start` directly or wrap it in your own init system.
- The Windows real-OS service install end-to-end lifecycle requires non-medium-IL or otherwise unfiltered UAC on corporate machines; CI and the in-tree test runner exercise the same code paths against dry-run fakes via `AERIAL_SERVICE_DRYRUN`, `AERIAL_SERVICE_DRYRUN_INSTALLED`, and `AERIAL_SERVICE_DRYRUN_FAIL`.
- macOS `launchctl bootstrap` / `bootout` is exercised in tests and dry-run runners but a manual real-OS lifecycle on a developer Mac is still recommended; see `docs/release-runbook.md` §17.

[0.3.1]: https://github.com/Xiejiayun/aerial/compare/v0.2.7...v0.3.1
[0.2.7]: https://github.com/Xiejiayun/aerial/compare/v0.2.6...v0.2.7
[0.2.6]: https://github.com/Xiejiayun/aerial/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/Xiejiayun/aerial/compare/v0.2.3...v0.2.5
[0.2.3]: https://github.com/Xiejiayun/aerial/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/Xiejiayun/aerial/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/Xiejiayun/aerial/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Xiejiayun/aerial/compare/v0.1.11...v0.2.0
[0.1.11]: https://github.com/Xiejiayun/aerial/compare/v0.1.10...v0.1.11
[0.1.10]: https://github.com/Xiejiayun/aerial/compare/v0.1.9...v0.1.10
[0.1.9]: https://github.com/Xiejiayun/aerial/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/Xiejiayun/aerial/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/Xiejiayun/aerial/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/Xiejiayun/aerial/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/Xiejiayun/aerial/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/Xiejiayun/aerial/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/Xiejiayun/aerial/compare/v0.1.2...v0.1.3
