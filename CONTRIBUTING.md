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

Run `npm test -- scripts/interactive-stress.js` for the optional 1,000-request offline ACP v2 workload. The workload counts protocol requests and uses a scripted provider.

[Audio tests](docs/audio.md#for-developers) skip checks when their dependencies are unavailable. To exercise Whisper, install the local tools and set `DSH_ACP_WHISPER_MODEL` to your model file.

## Version numbers and release branches

The public Labs repository uses `main`. In the maintainer repository, `prod` is the default branch and the source of the production build. Each release has a branch named `release/X.Y.Z`. The maintainer chooses which tested release is ready. Pushing a candidate never advances `prod` automatically.

| Change | Version rule | Example from `0.0.102` |
| --- | --- | --- |
| A feature, bug fixes, or both | Increase the last number | `0.0.103` |
| A major change | Increase the middle number and reset the last one | `0.1.0` |
| First release after beta or a total overhaul | Increase the first number and reset the other two | `1.0.0` |

### Prepare a candidate

In the maintainer checkout, start a new release branch from the current `origin/prod`. This example prepares a feature or fix after `0.0.102`.

```sh
git fetch origin
git switch --no-track -c release/0.0.103 origin/prod
npm version 0.0.103 --no-git-tag-version
node scripts/release.js check
```

Update the changelog and the installation links for the release. Commit the changes, including both package files, and push the branch with `git push -u origin release/0.0.103`. Open feature and fix pull requests against the candidate branch. Once a release is in production, leave that branch at its approved commit.

### Promote the approved commit

After CI passes and the maintainer approves the release, run the promotion command from a clean checkout of that exact release branch.

```sh
node scripts/release.js promote 0.0.103
```

The command checks the version, local commit and remote release tip. It advances `prod` by fast-forward and verifies that both remote branches point to the same commit. If production has advanced independently, bring those changes into the candidate and repeat review and testing. Build from the verified `prod` commit. Creating the `vX.Y.Z` tag and publishing the release archive are separate steps.

## Pull requests

- Keep each change focused. Explain the user-visible result and list the checks you ran.
- For behavior changes, add an isolated regression test in `test/`, run `npm test`, and update the relevant [guide](docs/README.md).
- In server mode, reserve standard output for newline-delimited JSON-RPC. Keep credentials, private prompts, machine paths and session data out of logs, examples and fixtures.
- Preserve LF line endings as defined in [.gitattributes](.gitattributes). For package changes, review `npm pack --dry-run`.

## CodeBuild checks

The [Labs CI definitions](https://github.com/ExtraHighEffort-Labs/deepseek-harness-acp/tree/main/ci) run on trusted pushes to public `main`. A private release branch needs a separate candidate run. Verify the build inputs against the candidate files before accepting its results.

| Environment | Harness builds |
| --- | --- |
| Linux, Node.js 24 | Pinned and oldest supported |
| Linux, Node.js 26 | Pinned |
| Windows, Node.js 24 | Pinned |

The Linux check also runs the CLI, checks JavaScript syntax and verifies the package contents. This matrix has no macOS runner. Run the offline suite separately on macOS to verify that platform.

## Harness compatibility

The optional CodeBuild canary checks `@deepseek-ai/dsh@next` when a maintainer requests it with `HARNESS_CANARY=1`.

Before changing `DSH_VERSION` in [src/installation.js](src/installation.js), verify every entry in `HARNESS_CONTRACT` against the new build and run the suite. Raising `DSH_MIN_VERSION` prevents older installs from starting. Only raise it when compatibility with the previous minimum ends.
