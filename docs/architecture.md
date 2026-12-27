[← Back to Documentation Hub](README.md) · [User Guide](guide.md)

# Architecture & ACP Protocol Reference

Technical overview of **DeepSeek Harness ACP** (`v0.0.105`), its ACP v2/v1 protocol surface, internal modules, and offline verification suite.

## Contents

- [ACP v2 vs. v1 Protocol Coverage](#acp-v2-vs-v1-protocol-coverage)
- [Internal Architecture](#internal-architecture)
- [Testing & Verification](#testing--verification)

---

## ACP v2 vs. v1 Protocol Coverage

The adapter registers all 14 v2 requests and the `session/cancel` notification defined in `@agentclientprotocol/sdk@2.15.0`'s `AGENT_METHODS`, while retaining a complete v1 fallback on the same stdio entry point. The adapter also accepts the [steering and fork extensions](guide.md#interactive-work-in-acp-v2). Unsupported methods remain unregistered (`-32601`).

| Area | ACP v2 Preview | ACP v1 Fallback |
| --- | --- | --- |
| **Initialization** | `info`, nested session capabilities, typed [configuration options](https://agentclientprotocol.com/protocol/v2/session-config-options) | `agentInfo`, `agentCapabilities`, Flash only |
| **Prompts** | Acknowledges insertion with `messageId`; streams text & reasoning; reports `running`, `requires_action`, `idle` + stop reason; queues overlapping prompts in order | Streams text & reasoning; returns stop reason at completion; rejects concurrent prompts |
| **Tools** | `tool_call_update` creates/updates cards with terminal references; content chunks carry output and diffs | `tool_call` followed by status and text updates |
| **Permissions** | Native permission presets, tool approvals, one-turn full-access confirmation, separate plan review | Native approval with v1 tool card |
| **Teamwork** | Boolean `teamwork` option, shared task board, child step and tool updates, individual and whole-team cancellation | Disabled |
| **History** | [Session search and tool-result recovery](guide.md#search-and-recover-work), manual and optional automatic compaction | Unavailable |
| **Workspace** | [Extra directories](guide.md#extra-workspace-folders) with optional save and restore | Primary directory only |
| **Questions** | Native `ask_user_question` via `elicitation/create` for clients supporting forms | Disabled |
| **Account** | `auth/status`, `auth/status_update`, opt-in browser sign-in/sign-out (`DSH_ACP_ACCOUNT_AUTH=1`) | Account-only billing guard |
| **Session Lifecycle** | `session/list`, `session/resume` + history replay, `session/set_title`, `session/delete`, prompt retries, cancel, ordered close | New, prompt, cancel, close |
| **Context usage** | `usage_update` reports the latest context token count and available capacity. Turn counters are included in extension metadata. Unknown costs are omitted. | Unavailable |
| **File Changes** | Structured absolute paths + bounded Git patches from `write`, `edit`, and `apply_patch` | Text only |
| **Shell & Terminals** | Agent-owned terminal updates, base64 output, exit status, background tracking, `tool_call/cancel` & `terminal/cancel` | Text only |
| **Plans** | Markdown plan review and todo-list updates | Disabled |
| **Client MCP** | Stdio and streamable HTTP via Harness's native MCP manager (resume replaces the server list) | Skipped (reports count in `_meta["deepseek-harness-acp/ignoredMcpServers"]`) |

- **ACP v1 limitations:** Accepts text and resource links only; rejects `additionalDirectories` and `systemPrompt`; exposes no account endpoints.
- **Terminal ownership:** The agent owns all v2 terminals — clients display output and can cancel live commands, but cannot create terminals or write to stdin.

---

## Internal Architecture

### Entry Point & Protocol Routing

- [`src/cli.js`](../src/cli.js) — Entry point. When invoked with no arguments, connects newline-delimited JSON-RPC over stdio (64 MiB wire frame ceiling so oversized prompts receive structured `-32602` errors instead of dropping the connection). When invoked with CLI flags (`--print-config`, `--version`, `--help`), delegates to [`src/cli-info.js`](../src/cli-info.js); `--doctor` runs the read-only health checks in [`src/doctor.js`](../src/doctor.js).
- [`src/log.js`](../src/log.js) — Opt-in JSON Lines diagnostics log (`DSH_ACP_LOG`). Off by default, never writes to stdout, redacts credential-like strings and fields, rotates at 5 MiB. Workers inherit it and also pipe their stderr there, so generic client errors keep a private, local explanation.
- [`src/agent.js`](../src/agent.js) — Uses `@agentclientprotocol/sdk`'s `agentProtocolRouter` to route v2 clients to [`src/v2/agent.js`](../src/v2/agent.js) and v1 clients to the built-in v1 handler.
- [`src/installation.js`](../src/installation.js) — Resolves the globally installed `@deepseek-ai/dsh` (or `DSH_ACP_ROOT`) and accepts [supported Harness versions](setup.md#compatibility). It verifies all required internal packages even with `DSH_ACP_ALLOW_UNTESTED_DSH=1` and reports client-safe errors when no candidate qualifies.

### Workers, Events & Replay

- [`src/worker.js`](../src/worker.js) & [`src/v2/worker.js`](../src/v2/worker.js) — Boot Harness's `sdk` profile per active workspace over an ordered private IPC pipe.
  - Prompt admission waits for native `user/message` insertion to acknowledge a v2 `messageId`, and waits for `session/wait` and `turn/end` to settle the turn.
  - The v2 plugin caps tool text at 32,768 UTF-16 code units, terminal output at 64 KiB and rendered patches at 128 Ki UTF-16 code units. [Terminal output](../src/v2/terminal-output.js) preserves a prefix and a rolling tail on UTF-8 boundaries. When the tool result lacks the full display, the worker saves a bounded snapshot for replay.
- [`src/v2/session.js`](../src/v2/session.js) — Reconstructs history from Harness on `session/resume` with `replayFrom: { type: "start" }`, emits `replay_complete`, current state, and session info, and never re-executes past tools or approvals. Omitting `replayFrom` reattaches live background terminals and current state without replaying history.

### Storage, Locks & Concurrency

The [recall module](../src/v2/recall.js) restricts search candidates to ACP sessions with the same primary directory. It uses the native Harness search service when enabled and pages through original events on older installations. The opt-in model tool excludes its own session. Tool recovery pairs an original result event with its source call by sequence number, so repeated provider call IDs are safe to replay.

The [workspace module](../src/v2/workspace.js) saves explicit directory approvals separately from session setup. Each entry holds the canonical path, directory identity and native environment reference when available. The SDK overlay disables ambient environment grants. ACP checks a saved set against the native registry before restoring it. Separate storage processes handle registry and client search operations so the stdio reader stays responsive.

Each lead runs with its selected compaction policy. The worker sends step counts and per-tool status to the corresponding child session. A bounded summary on the lead log supports replay without copying arguments or tool output from a child.

[Session resources](../src/v2/resources.js) account for waiting prompts across the connection and evict the least recently used eligible worker first. A suspended session retains its index claim, saved settings and live client setup. Reopening uses the normal permission and billing checks. The [setup guide](setup.md) lists all four limits.

Brief SQLite write conflicts use bounded asynchronous retries. Only the database operation repeats. The adapter checks the selected billing route after any wait for a prompt reservation and before sending the prompt. An external credential change invalidates the worker even if no other ACP session has used the account.

Reconnecting without `replayFrom` transfers current state, the most recent recorded stop reason, teammate associations and matching recovery IDs. The worker scans the log in batches of 128 events, records the history boundary and defers attachment reads until a replay request. Later replay combines that prefix with the live updates since reconnection.

The following ACP v2 extensions use `_meta`. Clients that omit them retain the existing responses.

- For an idle session, send `session/resume` with `replayFrom: {"type":"start"}` and `"_meta":{"deepseek-harness-acp/history":{"limit":20}}`. The newest page arrives in chronological order, followed by `replay_complete` and current state. The result echoes the history key with `count` and, when older turns exist, `nextCursor`. Pass that value as `cursor` inside the same options object. Prepend older pages. Cursors are scoped to the session and remain stable across appends. Each request accepts 1–100 user turns and replaces the client setup like any other resume.
- Send `session/list` with `"_meta":{"deepseek-harness-acp/stats":true}`. The result returns aggregate counts under the same key for sessions, workers, idle workers, queued prompts, concurrent and waiting starts, the startup limit, last successful startup time in milliseconds, SQLite busy retries and byte usage. `adapterRssBytes` measures the adapter process. `cachedBytes`, `queuedBytes` and `budgetBytes` describe the [payload allowance](setup.md#environment-variables).

A cancelled configuration request restores the prior setting if the index commit is still pending. After a storage failure, an idle session retries settings and up to 16 message records at a time, backing off from 250 ms to 30 seconds. It never resubmits a prompt to recover an index write.

The adapter pages the SQLite index by timestamp and session ID, then merges live sessions. Close and delete retry a busy ownership release while other requests continue. If the index stays busy past the retry window, the adapter reports an error and continues trying to release ownership in the background.

The worker records the context count, window size and associated message position in an optional Harness plugin record. Reopening a session restores the last reported reading. For older logs, the worker uses the latest assistant message that reported usage and the native meter when available.

For a keyed prompt, the adapter reserves the hashed key before dispatch and records the enqueue receipt separately from insertion. On restart, it can recover a missing submission record from the exact user message ID in native history. It refuses to resubmit a key whose outcome is uncertain. MCP naming records hold only hashes of the original name and assigned alias. An older session starts reserving aliases the first time this version receives its server list.

- [`src/v2/store.js`](../src/v2/store.js) — Local SQLite index (`node:sqlite`) under `<DSH_HOME>/deepseek-harness-acp/index.sqlite`. Tracks workspace paths, extra folders, titles, timestamps, settings, ownership, hashed retry keys, message IDs, layout metadata, and deleted session IDs. Discovery probes that never send a prompt leave no entry; explicit `session/close` preserves even empty sessions.
- [`src/v2/owner.js`](../src/v2/owner.js) — Enforces single-process ownership per session using reusable `owner-N.sqlite` lock files beside the index, recovering safely from crashes even when Windows reuses PIDs.

### Media, MCP & Security Boundaries

- [`src/v2/content.js`](../src/v2/content.js), [`src/v2/images.js`](../src/v2/images.js), [`src/v2/audio.js`](../src/v2/audio.js) — Validate attachments as a whole before queuing. Harness stores images natively (replay loads up to 64 MiB newest-first, showing `[Image unavailable]` for older ones); audio clips replay as transcripts. Leading `/word` tokens inside embedded files or transcripts never trigger Harness skills.
- **Client MCP:** Headers and env vars are passed to the private worker over IPC and kept out of the SQLite index, command lines, errors, and replay. A server name that Harness doesn't accept (anything but 1–32 letters, digits, `_` and `-`) is replaced by a similar one that stays the same on resume. Stdio servers require absolute executable paths; SSE is unsupported, and a `${credential:…}` template is refused in every setting of a server, because Harness would fill in a saved credential.
- [`src/v2/auth.js`](../src/v2/auth.js) & [`src/v2/auth/web-billing.js`](../src/v2/auth/web-billing.js) — Run account checks and optional browser sign-in in an isolated Harness helper process that returns no secrets, enforce the account-only billing latch, and pin automatic web search/fetch billing to the signed-in account.
- **Per-launch overlays:** [Profile selection](../src/profile.js) applies the [common settings](../src/profile.yml) that disable scheduling and goals and deliver background results quietly. Delegation requires [Agent teamwork](../src/v2/teamwork.js), including the legacy workflow tool on 0.3. On 0.4, ACP controls extra writable folders through `additionalDirectories`. Raw provider diagnostics are stripped from ACP RPC errors.

---

## Testing & Verification

### Automated Offline Suite

Use [the offline test launcher](../scripts/offline-tests.js) as described in the [contributing guide](../CONTRIBUTING.md#offline-tests).

- **Isolation.** The launcher uses a disposable Harness home, disables live DeepSeek routes and directs proxy traffic to an unused loopback port. Local test servers still run.
- **Real Harness plugins + scripted models:** Exercises actual Harness SDK plugins, file edits/diffs, PowerShell/shell execution and cancellation, loopback HTTP and local stdio MCP servers, SQLite index migrations and concurrent ownership locks, billing guards, teamwork delegation, interactive questions, and local audio transcription.
- **Audio tests:** Tests requiring `ffmpeg`, a local Whisper model (`DSH_ACP_WHISPER_MODEL`), or Windows speech voices skip automatically when unavailable.

### Live T3 Code Verification

Prior to packaging **`v0.0.100`**, end-to-end compatibility was verified against **T3 Code Nightly** (`0.1.17-nightly.20261214.6214` and `0.1.17-nightly.20261214.6235`) on Windows x64 with Node `24.24.0`, `@deepseek-ai/dsh@0.3.0-rc.2`, and `@agentclientprotocol/sdk@2.15.0`:

- Verified live ACP v2 streaming (text + reasoning), native file reads, interactive `ask_user_question` forms, image + Whisper WAV attachments in one prompt, **Harness permissions** presets, **Agent teamwork** delegation with shared task board and child sessions, and clean turn cancellation.
- Verified provider probe speed (immediate empty `available_commands_update`), terminal reference association and reattachment, permission escalation notices, and clean `npm ci` installs.
