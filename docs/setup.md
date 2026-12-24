[Documentation](README.md) · [Quick start](../README.md#quick-start) · [Troubleshooting](troubleshooting.md)

# Setup and configuration

## Compatibility

| Component | Supported versions |
| --- | --- |
| Node.js | 24.22.3 through the rest of 24.x, or 26.13.1 and newer. Node.js 25 is outside the supported range. |
| DeepSeek Harness | `>=0.3.0-rc.2 <0.4.0-0`. CI covers `0.3.0-rc.2` and `0.3.0-rc.4`. The adapter checks the internal packages it needs at startup. |
| ACP | [v2 preview and v1](architecture.md#acp-v2-vs-v1-protocol-coverage) share one command. The client and protocol version determine which controls appear. |

On Windows x64, `--print-config` prefers the adapter’s bundled Node.js runtime. If your global Node.js is older, use the full PowerShell sign-in command it prints. If PowerShell blocks npm’s script shims, use `npm.cmd`, `deepseek-harness-acp.cmd` and `dsh.cmd`.

## Verify the download

Save the archive and its matching checksum to the same folder.

| Release | Download | Instructions |
| --- | --- | --- |
| [0.0.104 stable](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.104) | [Archive](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/download/v0.0.104/deepseek-harness-acp-0.0.104.tgz) · [SHA-256](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/download/v0.0.104/deepseek-harness-acp-0.0.104.tgz.sha256) | [Install stable](#install-00104) |
| [0.0.103 previous](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.103) | [Archive](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/download/v0.0.103/deepseek-harness-acp-0.0.103.tgz) · [SHA-256](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/download/v0.0.103/deepseek-harness-acp-0.0.103.tgz.sha256) | [Roll back](#install-00103) |

The commands below verify 0.0.104. For a rollback, change the version in each filename to 0.0.103.

| Platform | Run in the download folder |
| --- | --- |
| macOS | `shasum -a 256 -c deepseek-harness-acp-0.0.104.tgz.sha256` |
| Linux | `sha256sum -c deepseek-harness-acp-0.0.104.tgz.sha256` |
| PowerShell | `(Get-FileHash -Algorithm SHA256 -LiteralPath .\deepseek-harness-acp-0.0.104.tgz).Hash -eq ((Get-Content -Raw .\deepseek-harness-acp-0.0.104.tgz.sha256) -split '\s+')[0]` |

Continue only if the command reports `OK` or `True` and the digest matches the release notes. A checksum mismatch means you should download the archive again.

## Install 0.0.104

After [verifying the archive](#verify-the-download), run these commands from the download folder. Use `npm.cmd` in PowerShell if needed.

~~~sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.4 ./deepseek-harness-acp-0.0.104.tgz
deepseek-harness-acp --version
deepseek-harness-acp --print-config
deepseek-harness-acp --doctor
~~~

Restart your ACP client. If you already installed the published 0.0.104 preview, the archive is unchanged and no reinstall is needed.

<a id="test-the-00104-candidate"></a>
<a id="try-00104-alongside-stable"></a>

## Install in a separate folder

[0.0.104](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.104) adds [steering, branching and per-turn token counts](guide.md#interactive-work-in-acp-v2) for compatible ACP v2 clients. Back up your Harness home before using an existing session. We recommend Harness `0.3.0-rc.4`. Windows and Linux passed verification. macOS is unverified.

To keep your current global installation, start in an empty directory containing the verified archive. With [Harness installed](#compatibility), run the following commands. Use `npm.cmd` on Windows if needed.

```sh
npm install --no-save ./deepseek-harness-acp-0.0.104.tgz
node node_modules/deepseek-harness-acp/src/cli.js --version
node node_modules/deepseek-harness-acp/src/cli.js --print-config
```

Check for `v0.0.104` and use the printed paths in a [separate T3 Code provider](../README.md#3-connect-t3-code). Keep the directory in place. Providers share your Harness home unless you set a separate `DSH_HOME`. A new home requires its own sign-in.

To replace the global adapter instead, use the [stable installation steps](#install-00104).

## Install 0.0.103

To roll back, [verify the 0.0.103 archive](#verify-the-download) and run this command from the download folder. Use `npm.cmd` in PowerShell if needed.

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

Start the adapter without flags. It reads and writes newline-delimited JSON-RPC over standard input and output. Wrapper scripts must keep standard output free of banners and logs. A client that initializes with ACP v1 gets basic chat, tool updates and cancellation. Use ACP v2 preview for session replay, teamwork and client-provided MCP servers.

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
