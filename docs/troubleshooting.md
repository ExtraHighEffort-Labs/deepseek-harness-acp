[← Back to Documentation Hub](README.md) · [User Guide](guide.md)

# Troubleshooting & Diagnostics

Start with `deepseek-harness-acp --doctor` in a terminal. It checks the installation without submitting a prompt. Keep the full report private because it includes local paths.

| Symptom | First check |
| --- | --- |
| T3 Code can’t start the provider | Run `deepseek-harness-acp --print-config` and compare both paths with the [provider fields](../README.md#3-connect-t3-code). Put the script path in one argument row. |
| The first prompt takes a long time to start | ACP v2 reports a running turn immediately. After 15 seconds of startup, v1 sends a notice if supported or a session information update otherwise. You can cancel while Harness loads. If the worker reaches its 30-second startup limit, run `deepseek-harness-acp --doctor` before retrying. |
| Harness is missing or has the wrong version | Check the [supported versions](setup.md#compatibility). A stale `DSH_ACP_ROOT` overrides automatic discovery. |
| Sign-in fails after a restart | Run the sign-in command printed by `--print-config`, then open a new thread. Review the [billing safeguard](guide.md#account--billing-safeguards) before changing API settings. |
| Audio is unavailable | Check `ffmpeg` and the [local transcription engine](audio.md). Text prompts still work. |
| The adapter could not release a session lock | The worker has stopped. The adapter retries the release automatically. Retry closing the session once the index is writable. Leave its SQLite files in place. |
| Settings changed but could not be saved | A busy index can delay saving. Retry the same setting. The adapter also retries before the next prompt and on close. If closing fails, verify the settings when reopening. |
| Harness credentials changed | The adapter stopped the old worker before sending the prompt. Reconnect and confirm the current account before trying again. |
| An earlier prompt could not be confirmed | Review the session history and any tool effects before sending it again. See [retrying a prompt](guide.md#session-titles--deletion). |

## Contents

- [Enable Logging in T3 Code](#enable-logging-in-t3-code)
- [What Is Logged](#what-is-logged)
- [Run Doctor](#run-doctor)
- [Reading the Doctor Output](#reading-the-doctor-output)
- [A session fails because of a `.env` file](#a-session-does-not-open-because-of-a-env-file)
- [Filing an Issue](#filing-an-issue)

---

## Enable Logging in T3 Code

1. Open **Settings → Providers** and edit your **DeepSeek Harness** provider.
2. Open the **Environment** section.
3. Add a row with the name `DSH_ACP_LOG` and an absolute path to a file, for example:

   | Name | Value |
   | --- | --- |
   | `DSH_ACP_LOG` | `C:\Users\you\.dsh\deepseek-harness-acp\adapter.log` |

4. Save the provider and start a new thread. The folder must already exist; the adapter creates the log file but never its parent folders.

Logging is only enabled when `DSH_ACP_LOG` is a fully qualified absolute path. Anything else is ignored. The file is created with owner-only permissions (`0600` on Unix-like systems), and the setting is inherited by the private Harness worker so worker stderr and control failures are included.

To turn logging off again, remove the row or start a new thread without the variable.

## What Is Logged

Each line is one JSON object:

```json
{"time":"2026-01-01T12:00:00.000Z","pid":12345,"level":"info","event":"adapter/start","version":"0.0.102","node":"v24.24.0","platform":"win32","arch":"x64"}
```

Logged events include:

- Adapter start and stop, Node runtime, platform and architecture.
- Worker spawn and exit (session id, `workerPid`, code, signal, whether the close was expected). `pid` is always the process that wrote the entry.
- Worker startup time in milliseconds (`worker/ready`, `startupMs`) and failures such as a timeout, missing live plugin/model route, unexpected runtime, or billing route refusal.
- Worker stderr lines (redacted, capped at 2,000 characters per line and about 200 lines per worker) and control timeouts or failures with the worker's error summary.
- Session failures where the client only receives a generic message: open, setup, configuration, turn failures, session index storage failures and title sync warnings.

The log never contains prompt text, the client's system prompt, MCP server environment variables or headers, conversation content or tool output. Call sites only pass safe fields such as event names, ids, codes, counts and error details. On top of that, every string is scrubbed before writing:

- API-key-like strings (`sk-...`), GitHub, GitLab, Slack and npm tokens, `Bearer ...` tokens, JWT-like tokens, private key files and the user name and password in a URL become `[redacted]`.
- So does the value after any name that ends like a credential: `api_key`, `token`, `secret`, `password`, `authorization`, `cookie` and similar, with any prefix (`access_token`, `x-api-key`, `DEEPSEEK_API_KEY`) and in quoted JSON such as `"apiKey":"..."`.
- Worker stderr lines are kept back while such a secret goes on over several lines, as in a key file or a list of cookies, and then written with the secret removed. This stops after 200 lines or 64 KiB. Outside a key file, an empty line or the start of an error also ends it, so that a stray bracket does not hide the reason for a failure. A secret that goes on after that can still leave a part of itself in the log.
- Any field with such a name, and any field named `headers` or `env`, is dropped whole, whatever its value looks like.
- Strings longer than 4,000 characters are truncated, error stacks keep at most 20 lines, and error causes are included only to three levels deep.

When the file grows past 5 MiB it is rotated: the old file is renamed to `<path>.1` (replacing any previous `.1`) and a fresh file is started. Logging never writes to stdout, so it cannot corrupt the ACP JSON-RPC stream, and logging failures never interrupt the adapter.

## Run Doctor

`--doctor` checks the setup and prints a plain-text report. Run it in a terminal with the same environment as your T3 provider (including any `DSH_HOME`, `DSH_ACP_ROOT`, `DSH_ACP_LOG` or proxy variables):

```bash
deepseek-harness-acp --doctor
```

From a source checkout:

```bash
node src/cli.js --doctor
```

On Windows, if global Node is older than the required version, use the bundled runtime path printed by `--print-config` or run the bundled `node.exe` directly.

## Reading the Doctor Output

Each check prints one line: `OK`, `WARN` or `FAIL`. `WARN` marks something optional or worth knowing; `FAIL` includes a hint after `—` on how to fix it. The command exits with code `0` when no check fails, otherwise `1`.

Checks:

1. **node** — whether the running Node version is supported (`^24.22.3 || >=26.13.1`).
2. **harness** — which `@deepseek-ai/dsh` build the adapter would use and where. The tested builds are `0.4.0-rc.1`, `0.3.0-rc.4` and `0.3.0-rc.2`. Other accepted builds show `WARN`. If no installation qualifies, `FAIL` lists each candidate location and why it was refused.
3. **harness-home** — the resolved Harness home and whether the adapter folder exists there.
4. **billing** — whether the account-only billing marker exists and whether the API-key override is set.
5. **sign-in** — whether a DeepSeek account or an allowed saved API key is available. It only reads status; it does not open a session or call a model.
6. **worker** — boots a private worker and waits for its ready message with the provider name. It does not initialize a session or send a prompt.
7. **audio** — whether `ffmpeg` and a local transcription engine are available. Audio is optional and only reports `OK` or `WARN`.
8. **index** — opens an existing SQLite session index read-only, checks its integrity and counts damaged settings, folder lists and attachment layouts. See [backup and repair](sessions.md#back-up-and-repair-the-index).
9. **logging** — whether `DSH_ACP_LOG` is set to a usable absolute path whose parent folder exists and is writable.

The report includes statuses, paths, versions and diagnostic messages. Running the check leaves your sign-in, history and billing marker unchanged.

For automation use `deepseek-harness-acp --doctor --json`. It prints one object with `ok` and `checks` and uses the same exit codes. When the index is readable, the index check includes `data.sessions`, `data.issues` and counts by field in `data.invalid`. Keep this output private too.

## A Session Does Not Open Because of a .env File

Harness reads the `.env` file of the project folder and the one in the Harness home. It refuses to start if either sets a name that decides how a program starts or reaches the network, such as `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, `PATH`, `EDITOR`, or anything that begins with `DSH_`. Proxy settings such as `HTTP_PROXY` are refused in a project folder only. The error names the setting and the file:

> Harness cannot start, because the .env file in this folder sets NODE_OPTIONS, which it does not accept there.

Remove that line and start a new session. If Harness needs the setting, add it to the **Environment** section of your T3 provider. If your project needs it in a file, use one with another name, such as `.env.local`, which Harness does not read.

## Filing an Issue

Use the [bug report form](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/issues/new?template=bug_report.yml). Issues are public. Keep conversation archives, index backups and credentials private.

1. Include your adapter, Harness, Node.js, OS and ACP client versions. Copy only the version numbers from `--version` and `--print-config`.
2. Describe the smallest example that reproduces the problem. Use a disposable folder and fictional data.
3. Summarize the relevant checks, for example `node OK`, `harness OK`, `worker FAIL`. Explain what you expected and what happened.

Keep raw logs, full diagnostic reports and screenshots private. Even redacted output can include usernames, local paths, session IDs and details about your project. Never post tokens, keys, account details or private conversations.
