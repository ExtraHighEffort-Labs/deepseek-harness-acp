# Changelog

All notable changes to **DeepSeek Harness ACP** are documented in this file.

## [0.0.105] - 2026-12-27 · Stable

Added support for DeepSeek Harness `0.4.0-rc.1` alongside the existing 0.3.x range. [Back up your Harness home](docs/setup.md#compatibility) before upgrading. Harness 0.4 removes the `workflow` script tool. Direct delegation and shared tasks remain available.

### Added

- Search conversations in the current workspace with `/search`. The lead can search earlier sessions when you enable **Search previous conversations**.
- Use `/workspace save` to remember approved extra directories and `/workspace restore` to reapply them. Harness 0.4 synchronizes the folder list with its local workspace.
- Choose an automatic compaction threshold and follow progress in ACP v2. Automatic summaries are off by default and can consume model tokens.
- Retrieve original tool text with `/result`, including after compaction and restart.
- Follow each teammate's steps and tool status in its child session. Replay shows recent tool activity without copying arguments or output.

### Fixed

- A required file read now gives Harness the exact target. Harness 0.4 can request one correction if the model skips the tool. ACP still requires a successful matching read before reporting success.
- Search checks recent conversations while the shared index catches up. Longer result previews leave space for file contents after long Windows paths.

## [0.0.104](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.104) - Stable · 2026-12-24

These features require ACP v2. Your client determines which controls appear.

### Added

- Send a correction while a turn runs. A queued receipt gives you a message ID. The final update tells you whether the correction entered the conversation.
- Use `/status`, `/model`, `/plan`, `/skills` and `/compact` in a session. Refresh the model list without changing your provider.
- Fork a conversation through a completed exchange. The copy shares the workspace files and starts with fresh settings and permissions.
- Inspect per-turn token counts, including cache reads and writes when available. Check a required file read against the tool result for that turn.

### Fixed

- Receive a notice when Harness retries a model step after a connection failure. An interrupted turn reports unconfirmed steering.
- Failed manual compaction reports an error to the client. An eligible account summary can retry once before committing the change.

## [0.0.103](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.103) - Stable · 2026-12-23

Back up your Harness home before upgrading with existing conversations. See [session backup and repair](docs/sessions.md#back-up-and-repair-the-index) for the scope of an index snapshot.

### Added

- ACP v2 clients receive the current token usage and context window when Harness reports them.
- ACP v1 clients get a startup update if Harness takes 15 seconds to load. The optional diagnostics log records worker startup time.
- ACP v2 releases idle workers after five minutes and keeps up to two warm per connection. Sessions reopen on demand. Both limits are configurable.
- Waiting prompts have count and byte limits. A full queue reports a retryable error before a new submission reaches Harness.
- The adapter limits concurrent worker starts and shares a memory allowance between idle transcripts and queued prompts. ACP v2 clients can request runtime counters and pages of conversation history.
- Use [session commands](docs/sessions.md) to list, inspect, export and import conversations, back up the index or repair damaged fields. `--doctor --json` reports the results of the same checks as the text report.

### Fixed

- Cancelled opens and reconnects release provisional workers and claims. Cancelled queued settings no longer change the model or title.
- Cancelling a setting while SQLite is busy restores the previous selection. Idle sessions retry pending writes after a lock clears and release eligible workers without another prompt.
- One damaged directory list or attachment layout no longer hides other sessions or messages. Reopening a conversation restores the last stop reason and saved resource link details.
- Temporary index failures preserve attachment types on reconnect even when the client supplied no retry key.
- Long terminal output keeps the beginning and end with a visible omission marker and intact UTF-8 characters.
- Open sessions recheck account-only billing before every prompt.
- When another Harness app changes the saved credentials, an open worker stops before sending another prompt on the old route.
- Concurrent clients retry brief SQLite contention without rerunning a prompt. Settings changes report success only after the index stores them.
- Reattaching without replay leaves past messages and pictures in Harness until the client requests history.
- Windows audio helpers clean up their own temporary directories after cancellation.
- Keyed prompts reserve their retry ID before submission. Recovery checks the original native message before confirming a retry.
- Closing or deleting a session retries brief index locks before returning an error. If the index stays busy, the adapter continues releasing the lock in the background.
- Reconnecting keeps the last reported context reading even after an unmetered or failed turn.
- MCP tools keep their server names when a similar name joins or leaves a session.
- Session listing uses indexed pages and includes active sessions.

## [0.0.102] - 2026-12-22

### Changed

- **Tested with Harness `0.3.0-rc.4`:** this is now the build the adapter recommends. `0.3.0-rc.2` stays supported and tested, so no upgrade is needed.
- **Background results wait for your next prompt:** when a background command finishes after the reply, the model reads its result with your next message instead of starting work by itself. See the hidden turns under Fixed.
- In the diagnostics log, entries about a worker now name its process as `workerPid`. `pid` is always the process that wrote the entry.
- The daily canary no longer fails only because a newer Harness build exists. It fails when that build breaks something.

### Fixed

- **Hidden turns that could spend credits:** Harness could start model turns after the reply looked finished, to continue a goal that the model had set (up to 256 rounds) or to react to a finished background command. The client showed nothing of them, and Stop did nothing. The model is no longer offered goals, a goal set in another Harness app is not continued here, and a finished background command starts no turn.
- **Terminal output lost when a session is reopened:** a background command showed only "started background job", and the terminal of a stopped command was missing or showed other text. Both now come back with what the command printed (up to 64 KiB) and its exit code. Commands from before this version keep the old text.
- **No tools from an MCP server with a space or another special character in its name:** Harness refused names such as `my server`. The adapter now passes a similar name that Harness accepts, such as `my-server`.
- **First tool call failed after an MCP server changed:** when a client changed the settings of a server on an open session, the next prompt could run before the new server's tools were there.
- **ACP v1 session lost when stopped during startup:** cancelling a prompt while Harness was still starting could close the whole session. The prompt now ends at once, and the next one works.
- **Adapter crash on a tool call without arguments:** a model that called `exit_plan_mode` with `null` ended the whole adapter process, dropped every open session on it, and left that session impossible to resume. Such calls now count as calls without arguments, and sessions already affected open again. One event that the adapter cannot show no longer ends the process or blocks a resume; it is logged instead.
- **Secrets in the diagnostics log:** redaction missed names with a prefix in JSON text (such as `"access_token"`, `"client_secret"` or `"DEEPSEEK_API_KEY"`), credentials in URLs, later cookies in a `Cookie` header, non-Bearer `Authorization` values, private key files, short `sk-` keys, and GitHub, GitLab, Slack and npm tokens. If you shared a log from 0.0.101, check it for these.
- **Private keys in the diagnostics log:** worker stderr was redacted one line at a time, so the body of a private key, or a list of cookies printed over several lines, still reached the log. Such lines are now kept together until the secret ends. If you shared a log from 0.0.101, check it for these too.
- **Saved credentials in client MCP settings:** a `${credential:NAME}` template was refused in environment variables and headers, but not in the URL, command or arguments of a server. Harness would have filled in the saved credential there. It is now refused everywhere.
- **Unclear error for a refused `.env` file:** Harness does not start if a project's `.env` sets a name that it reserves, such as `NODE_OPTIONS`, `HTTP_PROXY` or `NODE_EXTRA_CA_CERTS`. The error now names the setting and the file instead of pointing at the installation, and so does `--doctor` for the Harness home.
- **Subagents with Agent teamwork off:** the model could still start subagents through Harness's `workflow` tool, without the client seeing them. The tool is now available only with **Agent teamwork** on, where its subagents appear as child sessions.

## [0.0.101] - 2026-12-16

### Added

- **Opt-in diagnostics log:** set `DSH_ACP_LOG` to an absolute file path to record redacted JSON Lines diagnostics: adapter and worker lifecycle, real causes behind generic client errors, and Harness worker stderr. It is off by default, never writes to stdout, and rotates at 5 MiB. See [Troubleshooting](docs/troubleshooting.md).
- **`--doctor`:** read-only health check for Node, the Harness install, Harness home, billing latch, sign-in status, worker startup, audio, the session index and logging. It opens no session and calls no model.
- **Continuous integration:** GitHub Actions run the offline suite on Windows, macOS and Linux, plus a daily canary against `@deepseek-ai/dsh@next` to catch Harness contract changes before users upgrade.

### Changed

- **Harness version range instead of an exact pin:** the adapter accepts `@deepseek-ai/dsh` from `0.3.0-rc.2` through `0.3.x` and checks that every internal Harness package it loads still resolves. It keeps searching other install locations past an incompatible one, and errors now name the version found. Set `DSH_ACP_ALLOW_UNTESTED_DSH=1` to try a build outside the range.
- `--print-config` shows the installed Harness version and marks untested builds.
- The account sign-in helper reports the installed Harness version to DeepSeek instead of the tested one.

### Fixed

- A Windows-only test flake where rewriting the test credentials file failed with `EPERM` while the status helper still had it open.
- The offline test suite now passes on macOS and Linux (owner-only test credentials, resolved `/var/tmp` paths) and on Windows checkouts that sit on a different drive from the user profile.

## [0.0.100] - 2026-12-14

Initial public release.

### Highlights

- **ACP v2 preview + ACP v1 fallback** over newline-delimited JSON-RPC on stdio using `@agentclientprotocol/sdk@2.15.0` and `@deepseek-ai/dsh@0.3.0-rc.2`.
- **Models & reasoning controls:** **DeepSeek V4.1 Flash** (default, with image support) and **DeepSeek V4 Pro** (text-only), four native reasoning effort levels (`off`, `low`, `high`, `max`), and native **Plan mode** with interactive plan review and todo tracking.
- **Native permissions & safety:** Per-session **Harness permissions** selector (`Harness default`, `Read-only`, `Workspace write`, `Full access`) with one-turn full-access confirmation and escalation notices.
- **Agent teamwork:** Opt-in per-session teammate delegation with a shared task board, ACP child sessions, inherited permissions, and individual or full-team cancellation.
- **Rich attachments & local audio transcription:** Inline PNG/JPEG/WebP/GIF images (Flash), embedded UTF-8 text files, resource links, and offline voice transcription via `ffmpeg` + local `whisper.cpp` (or Windows speech recognition fallback).
- **Interactive questions & session lifecycle:** Native `ask_user_question` via ACP `elicitation/create` forms, extra workspace folders (`additionalDirectories`), `systemPrompt` (`append` / `override`), session listing, resume with replay, titles (`session/set_title`), soft deletion (`session/delete`), and individual shell command cancellation (`tool_call/cancel`, `terminal/cancel`).
- **Client MCP & billing safeguards:** Per-session stdio and streamable HTTP MCP servers, account-only billing guard (prevents unexpected API key fallback after account sign-in), `auth/status`, and optional ACP browser sign-in/sign-out (`DSH_ACP_ACCOUNT_AUTH=1`).
- **Easy T3 Code setup:** Added `--print-config` CLI flag to verify Node / Harness prerequisites and print exact copy-pasteable Local ACP settings for T3 Code.
