# ![DeepSeek Harness ACP](assets/banner.svg)

[![CodeBuild checks](https://img.shields.io/badge/CodeBuild-Linux%20%2B%20Windows-315272)](CONTRIBUTING.md#codebuild-checks)
[![Stable v0.0.103](https://img.shields.io/badge/stable-v0.0.103-0f766e)](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.103)
[![Beta v0.0.104](https://img.shields.io/badge/beta-v0.0.104-7048bc)](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.104)
[![ACP v2 preview and v1](https://img.shields.io/badge/ACP-v2%20preview%20%2B%20v1-5556ae)](docs/architecture.md#acp-v2-vs-v1-protocol-coverage)
[![MIT license](https://img.shields.io/badge/license-MIT-475569)](LICENSE)

Connect **DeepSeek Harness** to **T3 Code** or another [Agent Client Protocol](https://agentclientprotocol.com/) client. Review plans and diffs, approve commands, and follow teammates on a shared task board without leaving your editor.

**[0.0.103 is the stable release](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.103).** Use the [quick start](#quick-start) below or [copy a setup prompt for your coding agent](https://extrahigheffort-labs.github.io/deepseek-harness-acp/).

**[Try 0.0.104 beta](docs/setup.md#try-00104-alongside-stable)** to steer a running task, branch a conversation or inspect token usage per turn. These features need a compatible ACP v2 client. Check the [beta limitations](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.104#known-limitations) before trying it with saved work.

[Quick start](#quick-start) · [User guide](docs/guide.md) · [Troubleshooting](docs/troubleshooting.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

## Quick start

You need npm and a supported Node.js runtime (`^24.22.3 || >=26.13.1`). On Windows x64, the adapter includes Node.js 24.24.0 when npm installs optional dependencies.

### 1. Install Harness and the adapter

Download the [stable 0.0.103 archive](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/download/v0.0.103/deepseek-harness-acp-0.0.103.tgz) and [checksum](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/download/v0.0.103/deepseek-harness-acp-0.0.103.tgz.sha256) to the same folder. [Verify the archive](docs/setup.md#verify-the-download), then run the command for your platform in that folder.

**macOS and Linux**

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.4 ./deepseek-harness-acp-0.0.103.tgz
```

**Windows PowerShell**

```powershell
npm.cmd install -g @deepseek-ai/dsh@0.3.0-rc.4 ./deepseek-harness-acp-0.0.103.tgz
```

[Verify the download](docs/setup.md#verify-the-download) · [Run from source](CONTRIBUTING.md#local-setup) · [Check compatibility](docs/setup.md#compatibility)

### 2. Check your installation and sign in

```sh
deepseek-harness-acp --version
deepseek-harness-acp --print-config
```

Confirm the expected version, then look for **OK** beside **Node runtime** and **Harness CLI**. Keep the paths for the next step. Run the sign-in command it prints, usually `dsh web`. Choose **Sign in** in the browser, then stop the web server with Ctrl+C.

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

- **[Interactive work in the 0.0.104 beta](docs/guide.md#interactive-work-in-acp-v2).** Refresh models, use slash commands, steer a running turn, fork a conversation or inspect turn token counts with a compatible v2 client.
- **Bring in context.** Add [files, images, and workspace folders](docs/guide.md#attachments) or [transcribe voice clips locally](docs/audio.md).
- **Manage a session.** [Resume earlier work](docs/guide.md#session-titles--deletion), inspect diffs, and [stop a running command](docs/guide.md#stopping--cancelling-work).
- **Move a conversation.** [Browse saved turns, export a copy or import it into another workspace](docs/sessions.md).
- **Integrate another client.** Compare [ACP v2 preview and v1](docs/architecture.md#acp-v2-vs-v1-protocol-coverage), including terminal events, question forms, and MCP server support.

[All documentation](docs/README.md) · [Provider settings](docs/setup.md#environment-variables) · [Report a bug](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/issues/new?template=bug_report.yml)

---

Independent community adapter for DeepSeek Harness. Released under the [MIT License](LICENSE).
