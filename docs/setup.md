[Documentation](README.md) · [Quick start](../README.md#quick-start) · [Troubleshooting](troubleshooting.md)

# Setup and configuration

## Compatibility

| Component | Supported versions |
| --- | --- |
| Node.js | 24.22.3 through the rest of 24.x, or 26.13.1 and newer. Node.js 25 is outside the supported range. |
| DeepSeek Harness | This checkout supports `0.4.0-rc.1` and the 0.3 line starting at `0.3.0-rc.2`. CI targets both endpoints. The adapter checks its required Harness packages at startup. |
| ACP | [v2 preview and v1](architecture.md#acp-v2-vs-v1-protocol-coverage) share one command. The client and protocol version determine which controls appear. |

For Harness `0.4.0-rc.1`, use the stable 0.0.105 adapter or [run from source](../CONTRIBUTING.md#local-setup). The 0.0.103 and 0.0.104 archives require Harness 0.3.x. Use `--print-config` to check which installation the adapter found.

**Before trying 0.4 with an existing Harness home**, stop Harness and back up the whole home, or use a separate `DSH_HOME`. Harness 0.4 upgrades saved workspace data on startup. Older versions can refuse that data. An ACP index backup covers only the adapter’s session list and settings.

On Windows x64, `--print-config` prefers the adapter’s bundled Node.js runtime. If your global Node.js is older, use the full PowerShell sign-in command it prints. If PowerShell blocks npm’s script shims, use `npm.cmd`, `deepseek-harness-acp.cmd` and `dsh.cmd`.

## Verify the download

Open [stable v0.0.105](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.105). Download both `deepseek-harness-acp-0.0.105.tgz` and `deepseek-harness-acp-0.0.105.tgz.sha256` to the same folder. Check the digest against the release notes before installing.

| Platform | Run in the download folder |
| --- | --- |
| macOS | `shasum -a 256 -c deepseek-harness-acp-0.0.105.tgz.sha256` |
| Linux | `sha256sum -c deepseek-harness-acp-0.0.105.tgz.sha256` |
| PowerShell | `(Get-FileHash -Algorithm SHA256 -LiteralPath .\deepseek-harness-acp-0.0.105.tgz).Hash -eq ((Get-Content -Raw .\deepseek-harness-acp-0.0.105.tgz.sha256) -split '\s+')[0]` |

Continue only if the command reports `OK` or `True` and the digest matches the release notes. A checksum mismatch means you should download the archive again.

## Install 0.0.105

See the [quick start](../README.md#quick-start) for a global install. The adapter is stable. Harness 0.4.0-rc.1 is a release candidate.

## Install in a separate folder

To keep your current global installation, start in an empty directory containing the verified archive. With [Harness installed](#compatibility), run the following commands. Use `npm.cmd` on Windows if needed.

```sh
npm install --no-save ./deepseek-harness-acp-0.0.105.tgz
node node_modules/deepseek-harness-acp/src/cli.js --version
node node_modules/deepseek-harness-acp/src/cli.js --print-config
```

Check for `v0.0.105` and use the printed paths in a [separate T3 Code provider](../README.md#3-connect-t3-code). Keep the directory in place. Providers share your Harness home unless you set a separate `DSH_HOME`. A new home requires its own sign-in. Back up your original home before testing with existing sessions.

For a global installation follow the [quick start](../README.md#quick-start).

## Install 0.0.104

For rollback, restore a compatible Harness home first. Use the [0.0.104 archive and checksum](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.104) with Harness 0.3.0-rc.4. Verify both files before installing.

~~~sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.4 ./deepseek-harness-acp-0.0.104.tgz
~~~

## Install 0.0.103

The [earlier release](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.103) remains available. Download [the 0.0.103 archive](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/download/v0.0.103/deepseek-harness-acp-0.0.103.tgz) and verify its SHA-256 digest against the release notes. Then run the following command from the download folder.

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.4 ./deepseek-harness-acp-0.0.103.tgz
```

Restart your ACP client after changing versions. A package downgrade leaves session data in place.

## Sign-in and billing

Use `dsh web` to sign in to a DeepSeek account. For API billing, choose **Models → DeepSeek API** in Harness. Start a new thread after changing credentials.

When Harness has only a saved API key, it can bill that key. Once the adapter uses or signs out a DeepSeek account, it records an account-only setting for that Harness home. If you sign out, model requests then stop until you sign in again or explicitly opt into API billing. Review the [web search and custom endpoint exceptions](guide.md#account--billing-safeguards) if you use those features.

## Other ACP clients

Run `deepseek-harness-acp --print-config`. Use the printed executable as the command and pass the script path as its only argument. Here’s an example of the two fields in a client that uses `command` and `args`. Replace both paths with your own.

```json
{
  "command": "/absolute/path/to/node",
  "args": ["/absolute/path/to/deepseek-harness-acp/src/cli.js"]
}
```

Start the adapter without flags. It reads and writes newline-delimited JSON-RPC over standard input and output. Wrapper scripts must keep standard output free of banners and logs. A client that initializes with ACP v1 gets basic chat, tool updates and cancellation. Use ACP v2 preview for session replay, teamwork, [conversation search and result recovery](guide.md#search-and-recover-work), saved folders and client-provided MCP servers.

## Environment variables

In T3 Code, edit the provider’s **Environment** section and start a new thread. A standard install needs no extra variables. Keep credentials in Harness.

| Variable | When to set it |
| --- | --- |
| `DSH_ACP_ROOT` | Harness uses a custom npm prefix. Set this to the absolute path of the `@deepseek-ai/dsh` package directory containing `package.json`. This overrides automatic discovery. |
| `DSH_ACP_LOG` | You need [diagnostics](troubleshooting.md#enable-logging-in-t3-code). Use an absolute file path in an existing private directory. Logging is off by default. |
| `DSH_ACP_WHISPER_MODEL` | You want [local voice transcription](audio.md). Provide the absolute path to a `whisper.cpp` model. |
| `DSH_ACP_ACCOUNT_AUTH=1` | Your ACP v2 client supports URL prompts and you want browser sign-in and sign-out from the client. Unavailable over SSH. |
| `DSH_ACP_ALLOW_API_KEY=1` | You explicitly accept charges to the saved API key after account use. Leave unset for the account-only safeguard. |
| `DSH_ACP_ALLOW_UNTESTED_DSH=1` | You’re testing a Harness build outside the supported range. Internal package checks still apply. |
| `DSH_ACP_IDLE_TIMEOUT_MS` | ACP v2 closes a worker after this many idle milliseconds. The default is `300000` (five minutes). Set `0` to disable the timer. |
| `DSH_ACP_MAX_IDLE_WORKERS` | Maximum warm idle workers per v2 connection. The default is `2`. Set `0` to release every eligible worker immediately. |
| `DSH_ACP_QUEUE_LIMIT` | Maximum waiting prompts per v2 session. The default is `32`. |
| `DSH_ACP_QUEUE_BYTES` | Maximum combined bytes of waiting prompts per v2 connection. The default is `67108864` (64 MiB), measured as UTF-8 JSON for the prompt blocks. |
| `DSH_ACP_MAX_STARTING_WORKERS` | Maximum simultaneous worker startups per adapter process. The default is `3`. Further starts wait in order and can be cancelled. |
| `DSH_ACP_MEMORY_BYTES` | Shared v2 allowance for waiting prompts and cached idle transcripts, including inline attachments. The default is `134217728` (128 MiB). |

Use whole decimal numbers up to 2,147,483,647. Only the two idle settings accept zero. Invalid values use the defaults.

The adapter counts serialized payloads and evicts the least recently used eligible workers first. The allowance excludes active turns, workers with pending writes or background jobs, child process memory and runtime overhead. Process memory can exceed this setting. The next prompt or replay reopens the saved session.

## Updating the adapter

Run the [install command](../README.md#quick-start) for the release you want, then run `deepseek-harness-acp --version` and `deepseek-harness-acp --print-config`. If either path has changed, update the provider. Start a new thread to pick up the new process.
