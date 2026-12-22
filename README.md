# ![DeepSeek Harness ACP](assets/banner.svg)

**Linux** [![Linux build status](https://codebuild.us-east-1.amazonaws.com/badges?uuid=eyJlbmNyeXB0ZWREYXRhIjoiSER3U2JLSm1MV0RWczVIMzcvUHpJNWJkU01aM2wzY2NscGRNazRweTJxNUJyWEUyNTRzS0o1ZzhzQjBoQ2RkNXNRb2FwYjhmbEVvVEdYQmdFUnFDUDJZPSIsIml2UGFyYW1ldGVyU3BlYyI6IlJyR3JJWW03TElCSEJSeTEiLCJtYXRlcmlhbFNldFNlcmlhbCI6MX0%3D&branch=main)](CONTRIBUTING.md#codebuild-checks) · **Windows** [![Windows build status](https://codebuild.us-east-1.amazonaws.com/badges?uuid=eyJlbmNyeXB0ZWREYXRhIjoiQ0RQNEFPOEo2a2VaeGtLb0I5cFFXVFdiNFgzSTNlL2RGNUVjYUV0TjJlbmR3RG9JSWk3ajVnMjVpMXk2VldVQ2tJUjRUT0JFaHVDTTFyRnFkTjhCdFpZPSIsIml2UGFyYW1ldGVyU3BlYyI6IkV1Q2l2RWFDUWtxWnNqeUMiLCJtYXRlcmlhbFNldFNlcmlhbCI6MX0%3D&branch=main)](CONTRIBUTING.md#codebuild-checks)

[![Release v0.0.102](https://img.shields.io/badge/release-v0.0.102-0f766e)](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.102)
[![ACP v2 preview and v1](https://img.shields.io/badge/ACP-v2%20preview%20%2B%20v1-5556ae)](docs/architecture.md#acp-v2-vs-v1-protocol-coverage)
[![MIT license](https://img.shields.io/badge/license-MIT-475569)](LICENSE)

Connect **DeepSeek Harness** to **T3 Code** or another [Agent Client Protocol](https://agentclientprotocol.com/) client. Review plans and diffs, approve commands, and follow teammates on a shared task board without leaving your editor.

[Quick start](#quick-start) · [User guide](docs/guide.md) · [Troubleshooting](docs/troubleshooting.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

## Quick start

You need npm and a supported Node.js runtime (`^24.22.3 || >=26.13.1`). On Windows x64, the adapter includes Node.js 24.24.0 when npm installs optional dependencies.

### 1. Install Harness and the adapter

**macOS and Linux**

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.4 https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/download/v0.0.102/deepseek-harness-acp-0.0.102-repack.2.tgz
```

**Windows PowerShell**

```powershell
npm.cmd install -g @deepseek-ai/dsh@0.3.0-rc.4 https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/download/v0.0.102/deepseek-harness-acp-0.0.102-repack.2.tgz
```

[Verify the download](docs/setup.md#verify-the-download) · [Run from source](CONTRIBUTING.md#local-setup) · [Check compatibility](docs/setup.md#compatibility)

### 2. Check your installation and sign in

```sh
deepseek-harness-acp --print-config
```

Look for **OK** beside **Node runtime** and **Harness CLI**. Keep the paths for the next step. Run the sign-in command it prints, usually `dsh web`. Choose **Sign in** in the browser, then stop the web server with Ctrl+C.

If PowerShell blocks scripts, use `deepseek-harness-acp.cmd --print-config` and `dsh.cmd web`. If the output includes a full PowerShell command for an older Node.js version, use that command for sign-in.

> [!IMPORTANT]
> The adapter runs locally. Model requests go to DeepSeek. Check the [billing settings](docs/guide.md#account--billing-safeguards) before your first prompt, especially if Harness already has a saved API key. Keep credentials out of provider arguments and prompts.

### 3. Connect T3 Code

Open **Settings → Providers → Add provider → Show more → Local ACP command**.

| Field | What to enter |
| --- | --- |
| Display Name | `DeepSeek Harness` |
| Executable | Copy the Node.js path from `Executable`. |
| Arguments | Add the script path from `Arguments` as **one row**, even if it contains spaces. |

Save, refresh **Providers**, and open a new thread. Select **DeepSeek Harness → DeepSeek V4.1 Flash**. For a first review, choose **Read-only** in Harness and **Supervised** in T3 Code, then try this prompt.

> Find the test command for this project and show me where it’s defined. Don’t run it or change any files.

If the provider doesn’t appear, run `deepseek-harness-acp --doctor`. It checks the setup without sending a model request. See [diagnostics](docs/troubleshooting.md#run-doctor) or [connect another ACP client](docs/setup.md#other-acp-clients).

## Working in T3 Code

| Control | Default | What you can change |
| --- | --- | --- |
| Model | DeepSeek V4.1 Flash | Attach images with Flash or switch to the text-only DeepSeek V4 Pro. |
| Reasoning | High | Choose Off, Low, High, or Max. |
| Mode | Default | Use [Plan](docs/guide.md#plan-mode) to review the approach before implementation. |
| Harness permissions | Harness default | Choose [Read-only, Workspace write, or Full access](docs/guide.md#harness-permissions) for the current session. |
| Agent teamwork | Off | Enable [teammates and a shared task board](docs/guide.md#agent-teamwork). Teammates work in the same checkout and can use additional tokens. |

T3 Code’s approval policy and the Harness sandbox are separate. **Full access** disables the Harness sandbox. **Plan** leaves your permission settings unchanged.

## Explore the adapter

- **Bring in context.** Add [files, images, and workspace folders](docs/guide.md#attachments) or [transcribe voice clips locally](docs/audio.md).
- **Manage a session.** [Resume earlier work](docs/guide.md#session-titles--deletion), inspect diffs, and [stop a running command](docs/guide.md#stopping--cancelling-work).
- **Integrate another client.** Compare [ACP v2 preview and v1](docs/architecture.md#acp-v2-vs-v1-protocol-coverage), including terminal events, question forms, and MCP server support.

[All documentation](docs/README.md) · [Provider settings](docs/setup.md#environment-variables) · [Report a bug](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/issues/new?template=bug_report.yml)

---

Independent community adapter for DeepSeek Harness. Released under the [MIT License](LICENSE).
