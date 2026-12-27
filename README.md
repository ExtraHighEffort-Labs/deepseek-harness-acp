# ![DeepSeek Harness ACP](assets/banner.svg)

[![CodeBuild checks](https://img.shields.io/badge/CodeBuild-Linux%20%2B%20Windows-315272)](CONTRIBUTING.md#codebuild-checks)
[![Stable v0.0.105](https://img.shields.io/badge/stable-v0.0.105-0f766e)](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.105)
[![ACP v2 preview and v1](https://img.shields.io/badge/ACP-v2%20preview%20%2B%20v1-5556ae)](docs/architecture.md#acp-v2-vs-v1-protocol-coverage)
[![MIT license](https://img.shields.io/badge/license-MIT-475569)](LICENSE)

Connect **DeepSeek Harness** to **T3 Code** or another [Agent Client Protocol](https://agentclientprotocol.com/) client. Review plans and diffs, approve commands, and follow teammates on a shared task board without leaving your editor.

The [stable 0.0.105 adapter](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/releases/tag/v0.0.105) supports Harness `0.4.0-rc.1` and the existing 0.3.x range. ACP v2 clients can [search conversations and recover tool results](docs/guide.md#search-and-recover-work), remember approved folders and follow individual teammate tools.

[Quick start](#quick-start) · [User guide](docs/guide.md) · [Troubleshooting](docs/troubleshooting.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

## Quick start

You need npm and a supported Node.js runtime (`^24.22.3 || >=26.13.1`). On Windows x64, the adapter includes Node.js 24.24.0 when npm installs optional dependencies.

### 1. Install Harness and the adapter

Before trying Harness 0.4, [back up your Harness home](docs/setup.md#compatibility) or use a separate `DSH_HOME`. [Verify the 0.0.105 archive](docs/setup.md#verify-the-download) and run the command for your platform in the download folder. Harness 0.4 is a release candidate. If you prefer to stay on 0.3, use `@deepseek-ai/dsh@0.3.0-rc.4` instead. [Copy a setup prompt for your coding agent](https://extrahigheffort-labs.github.io/deepseek-harness-acp/#install).

**macOS and Linux**

```sh
npm install -g @deepseek-ai/dsh@0.4.0-rc.1 ./deepseek-harness-acp-0.0.105.tgz
```

**Windows PowerShell**

```powershell
npm.cmd install -g @deepseek-ai/dsh@0.4.0-rc.1 ./deepseek-harness-acp-0.0.105.tgz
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
| Auto-compact context | Off | Let Harness summarize older context at a selected threshold. Summaries use model tokens. |
| Search previous conversations | Off | Let the lead search earlier ACP sessions with the same primary workspace. |

T3 Code’s approval policy and the Harness sandbox are separate. **Full access** disables the Harness sandbox. **Plan** leaves your permission settings unchanged.

## Explore the adapter

- **[Interactive work](docs/guide.md#interactive-work-in-acp-v2).** Refresh models, use slash commands, steer a running turn, fork a conversation or inspect turn token counts with a compatible v2 client.
- **[Continue a task](docs/guide.md#search-and-recover-work).** Use `/search` for saved conversations, `/result` for original tool text after compaction, and `/workspace save` to remember approved folders.
- **Bring in context.** Add [files, images, and workspace folders](docs/guide.md#attachments) or [transcribe voice clips locally](docs/audio.md).
- **Manage a session.** [Resume earlier work](docs/guide.md#session-titles--deletion), inspect diffs, and [stop a running command](docs/guide.md#stopping--cancelling-work).
- **Move a conversation.** [Browse saved turns, export a copy or import it into another workspace](docs/sessions.md).
- **Integrate another client.** Compare [ACP v2 preview and v1](docs/architecture.md#acp-v2-vs-v1-protocol-coverage), including terminal events, question forms, and MCP server support.

[All documentation](docs/README.md) · [Provider settings](docs/setup.md#environment-variables) · [Report a bug](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/issues/new?template=bug_report.yml)

---

Independent community adapter for DeepSeek Harness. Released under the [MIT License](LICENSE).
