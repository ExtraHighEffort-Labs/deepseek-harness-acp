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

To check the archive before installation, download [deepseek-harness-acp-0.0.102-repack.2.tgz](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/download/v0.0.102/deepseek-harness-acp-0.0.102-repack.2.tgz) from the [v0.0.102 release](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.102). Run the command for your platform in the download folder.

| Platform | Command |
| --- | --- |
| macOS | `shasum -a 256 deepseek-harness-acp-0.0.102-repack.2.tgz` |
| Linux | `sha256sum deepseek-harness-acp-0.0.102-repack.2.tgz` |
| PowerShell | `Get-FileHash -Algorithm SHA256 .\deepseek-harness-acp-0.0.102-repack.2.tgz` |

Compare the result with the SHA-256 digest of the release archive.

```text
cad9fcc08f17155b85f655c677ee66f19cfb0cb25134bf9fce76b05d95536ddd
```

Stop if the digest differs, ignoring capitalization. If it matches, install the file you checked and continue with [sign-in](../README.md#2-check-your-installation-and-sign-in).

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.4 ./deepseek-harness-acp-0.0.102-repack.2.tgz
```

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

## Updating the adapter

Run the [install command](../README.md#quick-start) for the release you want, then run `deepseek-harness-acp --version` and `deepseek-harness-acp --print-config`. If either path has changed, update the provider. Start a new thread to pick up the new process.
