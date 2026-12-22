# Contributing to DeepSeek Harness ACP

For setup questions, start with the [quick start](README.md#quick-start) and [diagnostics](docs/troubleshooting.md). For a bug, [open a report](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/issues/new?template=bug_report.yml) with a small example that uses fictional data. For a larger change, [describe the workflow](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/issues/new?template=feature_request.yml) so maintainers can discuss compatibility before implementation.

## Local setup

Use [a supported Node.js version](docs/setup.md#compatibility) and npm. Clone your fork if you plan to submit changes.

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.4
git clone https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp.git
cd deepseek-harness-acp
npm ci
node src/cli.js --print-config
```

There’s no build step. To connect the checkout to T3 Code, use the paths from that last command in the [provider settings](README.md#3-connect-t3-code). Keep the checkout in place while the provider uses it.

## Offline tests

```sh
npm test
```

For one test file, pass its path through npm.

```sh
npm test -- test/v2-session.test.js
```

Use [the test launcher](scripts/offline-tests.js) for every run. It creates a disposable Harness home, disables live model routes, and runs against scripted responses. A bare `node --test` bypasses those safeguards. Tests need no account or API key.

On Windows x64, use `npm.cmd` if PowerShell blocks npm’s script shim. If your global Node.js is older than the supported range, run the suite with the bundled runtime after `npm ci`.

```powershell
.\node_modules\node-win-x64\bin\node.exe scripts/offline-tests.js --test-concurrency=3
```

[Audio tests](docs/audio.md#for-developers) skip checks when their dependencies are unavailable. To exercise Whisper, install the local tools and set `DSH_ACP_WHISPER_MODEL` to your model file.

## Pull requests

- Keep each change focused. Explain the user-visible result and list the checks you ran.
- For behavior changes, add an isolated regression test in `test/`, run `npm test`, and update the relevant [guide](docs/README.md).
- In server mode, reserve standard output for newline-delimited JSON-RPC. Keep credentials, private prompts, machine paths and session data out of logs, examples and fixtures.
- Preserve LF line endings as defined in [.gitattributes](.gitattributes). For package changes, review `npm pack --dry-run`.

## CodeBuild checks

AWS CodeBuild runs the offline suite on trusted pushes to `main`. Forks, pull requests, tags and other branches do not trigger builds. Run `npm test` locally before submitting a pull request.

| Platform | Node.js | Harness versions |
| --- | --- | --- |
| [Linux](ci/linux.yml) | 24 | Pinned and oldest supported |
| [Linux](ci/linux.yml) | 26 | Pinned |
| [Windows](ci/windows.yml) | 24 | Pinned |

The [shared checks](ci/check.mjs) install Harness in a separate temporary directory for each version. The Linux job also checks CLI flags, JavaScript syntax and package contents.

## Harness compatibility

Maintainers can run a manual canary on `main` by setting `HARNESS_CANARY=1` in a CodeBuild build override. It checks `@deepseek-ai/dsh@next` on Node.js 24 and runs the offline suite with `DSH_ACP_ALLOW_UNTESTED_DSH=1` if that version differs from the pinned build.

Before changing `DSH_VERSION` in [src/installation.js](src/installation.js), verify every entry in `HARNESS_CONTRACT` against the new build and run the suite. Raising `DSH_MIN_VERSION` prevents older installs from starting. Only raise it when compatibility with the previous minimum ends.
