# `@protolabsai/release-tools`

Reusable release-notes generator for protoLabs repos. Rewrites raw git commits
into themed release notes via the protoLabs LLM gateway and posts a Discord
embed. Ships as both an npm CLI and a composite GitHub Action.

[![npm](https://img.shields.io/npm/v/@protolabsai/release-tools.svg)](https://www.npmjs.com/package/@protolabsai/release-tools)

📚 **[Full documentation](./docs/index.md)** — organized by [Diátaxis](https://diataxis.fr/): tutorials, how-to guides, reference, and explanation. New here? Start with [Onboard a repo into the fleet](./docs/tutorials/onboard-a-repo.md).

## Why

Each protoLabs repo wants the same release ritual: tag → generate notes → post
to Discord. Copy-pasting the same `rewrite-release-notes.mjs` between repos
guarantees they drift. This package centralizes the script and exposes it via
two interfaces so any repo can drop it into their existing release workflow
without forking the logic.

## Use it as a GitHub Action (recommended)

```yaml
# .github/workflows/release.yml in your repo
- name: Generate + post release notes
  uses: protoLabsAI/release-tools@v1
  with:
    version: ${{ steps.version.outputs.tag }}
    previous-version: ${{ steps.version.outputs.prev_tag }}
  env:
    GATEWAY_API_KEY: ${{ secrets.GATEWAY_API_KEY }}
    DISCORD_RELEASE_WEBHOOK: ${{ secrets.DISCORD_RELEASE_WEBHOOK }}
```

### Inputs

| Input              | Required | Default                        | Description                                             |
| ------------------ | -------- | ------------------------------ | ------------------------------------------------------- |
| `version`          | yes      | —                              | Tag being released (e.g. `v0.34.0`)                     |
| `previous-version` | yes      | —                              | Previous tag for the diff range                         |
| `post-discord`     | no       | `'true'`                       | Post the notes to `DISCORD_RELEASE_WEBHOOK`             |
| `dry-run`          | no       | `'false'`                      | Print the prompt and exit; no LLM call, no Discord post |
| `model`            | no       | `protolabs/fast`               | LLM model alias                                         |
| `base-url`         | no       | `https://api.proto-labs.ai/v1` | Gateway base URL                                        |
| `repo`             | no       | `${{ github.repository }}`     | `owner/name` for the release URL + footer               |
| `footer`           | no       | `protoLabs · <repo-name>`      | Override Discord embed footer                           |

### Required secrets

- `GATEWAY_API_KEY` — bearer token for the protoLabs LLM gateway
- `DISCORD_RELEASE_WEBHOOK` — Discord webhook URL for the release channel

## Use it as a CLI

```bash
# Reads tags from the current repo, posts to Discord:
npx @protolabsai/release-tools rewrite-release-notes \
  v0.34.0 v0.33.0 --post-discord

# Dry-run — print the prompt that would be sent and exit:
npx @protolabsai/release-tools rewrite-release-notes \
  v0.34.0 v0.33.0 --dry-run
```

When called with no positional args, it auto-detects the two most recent
semver tags from `git tag --sort=-v:refname`.

### Environment variables

```
GATEWAY_API_KEY            (required for non-dry-run) Bearer token for the gateway.
OPENAI_BASE_URL           Override the gateway base URL.
                          Default: https://api.proto-labs.ai/v1
RELEASE_NOTES_MODEL       Override the model alias.
                          Default: protolabs/fast
DISCORD_RELEASE_WEBHOOK   (required with --post-discord) Discord webhook URL.
RELEASE_NOTES_REPO        owner/name used for the release URL + footer.
                          Default: derived from `git remote get-url origin`.
RELEASE_NOTES_FOOTER      Override the Discord embed footer.
                          Default: "protoLabs · <repo-name>"
```

## Behavior

1. Lists commits in the range `<previous-version>..<version>`.
2. Filters out merge / `chore: release` / `chore: bump` / `promote` commits.
   With `--bundle-manifest <file>` (an archetype release) the release and bump
   commits are kept, since in a bundle they are the changes. The member-pin diff
   of that manifest between the two tags is computed, given to the model as the
   only authority on member versions, and appended to the notes verbatim as a
   **Member pins** section.
3. **Squash-merge fallback:** if the tag-to-tag range yields nothing
   user-facing (because dev → main was squash-merged), falls back to
   `<previous-version>..origin/dev` which preserves the individual commits.
4. Sends the filtered commits to the configured LLM with a system prompt
   that enforces the protoLabs voice guide (themed sections, no marketing
   language, no emojis, max 300 words).
5. Prints the rendered notes to stdout.
6. With `--post-discord`, posts a single embed to
   `DISCORD_RELEASE_WEBHOOK` with retry-on-failure.

If all commits are filtered out, the script exits without calling the LLM or
posting to Discord — maintenance releases ("CI-only") don't blast the channel.

## Tauri release workflow

A reusable workflow for the **pre-release** half of the desktop pipeline:
build, sign, notarize, and publish a Tauri 2 app across macOS (universal),
Windows, and Linux. Same lifecycle as `rewrite-release-notes`, just upstream
of it.

### Use it

```yaml
# .github/workflows/build-desktop.yml in your repo
name: Build Desktop App

on:
  push:
    tags: ["v*"]
  workflow_dispatch:

jobs:
  desktop:
    uses: protoLabsAI/release-tools/.github/workflows/tauri-release.yml@v1
    secrets: inherit
    with:
      project-path: apps/desktop
      app-identifier: studio.protolabs.example
      r2-bucket: example-desktop-releases
      r2-public-base-url: https://dl.example.studio
      pre-build-command: pnpm build # optional: workspace builds before tauri-action
```

### Inputs

| Input                  | Required | Default                                 | Description                                                           |
| ---------------------- | -------- | --------------------------------------- | --------------------------------------------------------------------- |
| `project-path`         | yes      | —                                       | Directory containing `src-tauri/` (e.g. `apps/desktop`).              |
| `app-identifier`       | yes      | —                                       | CFBundleIdentifier (e.g. `studio.protolabs.example`).                 |
| `r2-bucket`            | yes      | —                                       | Cloudflare R2 bucket for binaries + `latest.json`.                    |
| `r2-public-base-url`   | yes      | —                                       | Public-read base URL of the bucket. Embedded in the updater manifest. |
| `node-version`         | no       | `'22'`                                  | Node.js version for the build.                                        |
| `pnpm-version`         | no       | `'9.15.0'`                              | pnpm version. Set `''` to use npm.                                    |
| `pre-build-command`    | no       | `''`                                    | Shell command run after install, before `tauri-action`.               |
| `draft-github-release` | no       | `true`                                  | Create a draft Release with all artifacts attached.                   |
| `release-notes-text`   | no       | `'See the GitHub Release for details.'` | Embedded in `latest.json` (Tauri updater shows this in the prompt).   |

### Required secrets (pass via `secrets: inherit`)

**macOS code signing:**

- `APPLE_CERTIFICATE` — base64 of your Developer ID Application `.p12`
- `APPLE_CERTIFICATE_PASSWORD` — `.p12` export password
- `APPLE_SIGNING_IDENTITY` — `Developer ID Application: Your Name (TEAMID)`
- `APPLE_TEAM_ID` — 10-char Team ID
- `KEYCHAIN_PASSWORD` — any random string; used for the temporary CI keychain

**macOS notarization (pick one path):**

- App Store Connect API key (preferred): `APPLE_API_ISSUER`, `APPLE_API_KEY`, `APPLE_API_KEY_BASE64` — store the `.p8` file as base64 (`base64 -i AuthKey_XYZ.p8 | pbcopy`); the workflow decodes it to disk and points `APPLE_API_KEY_PATH` at the file.
- App-specific password (fallback): `APPLE_ID`, `APPLE_PASSWORD`

**Windows code signing (SSL.com eSigner):**

- `ESIGNER_USERNAME`, `ESIGNER_PASSWORD`, `ESIGNER_CREDENTIAL_ID`, `ESIGNER_TOTP_SECRET`

**Tauri updater signing:**

- `TAURI_SIGNING_PRIVATE_KEY` — generated via `tauri signer generate`
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`

**Cloudflare R2 publish:**

- `CLOUDFLARE_API_TOKEN` — R2 Object Read & Write on your bucket
- `R2_ACCOUNT_ID`

### Updater manifest CLI

The `publish` job calls `build-updater-manifest` (the second binary this
package exports) to emit a `latest.json` for the in-app Tauri updater.
You can also run it directly:

```bash
npx -p @protolabsai/release-tools build-updater-manifest \
  --version 0.2.1 \
  --dist ./artifacts \
  --base-url https://dl.example.studio/0.2.1 \
  --out ./latest.json
```

Walks the `--dist` directory, finds platform binaries + their `.sig` files,
and writes a manifest in the exact shape Tauri's updater expects. Exits
non-zero if any binary is missing its signature, so the `publish` job fails
loudly when signing didn't run.

## Plugin release workflow

A reusable workflow for the **plugin release** ritual: read the version from
the repo's manifest, tag, create a GitHub Release with LLM-themed notes,
and post to Discord. Same lifecycle as `rewrite-release-notes`, packaged as a
thin `workflow_call` any plugin or archetype repo can adopt in one file.

**Plugins and archetypes.** The manifest is auto-detected:
`protoagent.plugin.yaml` (a plugin) if present, else `protoagent.bundle.yaml`
(an archetype bundle). Either way the version is its top-level `version:` line,
so an archetype bundle must carry one (`version: 0.7.0`) — protoAgent's bundle
loader ignores the key; it exists for the release tag. An archetype release is
labelled as one: the Discord embed reads `Archetype · <repo> vX.Y.Z` with an
`archetype` footer, and the GitHub release body opens with an archetype line.
Plugin releases are unchanged. A missing or non-semver `version:` fails the
run instead of tagging `v`. Archetype notes are built from the bundle's
member-pin diff between the two tags (`--bundle-manifest`), and pin-bump commits
are not filtered out, so the notes name each member's actual final pin.

### Use it

```yaml
# .github/workflows/release.yml in your plugin repo
name: Release
on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: write

jobs:
  release:
    # Fork guard: name YOUR repo, or a fork cuts releases under the upstream name.
    if: >-
      github.repository == 'protoLabsAI/<your-repo>' &&
      (github.event_name == 'workflow_dispatch' ||
       startsWith(github.event.head_commit.message, 'chore: release v'))
    uses: protoLabsAI/release-tools/.github/workflows/plugin-release.yml@v2
    secrets: inherit
```

Fire it with a `chore: release vX.Y.Z` squash subject on main, or
`gh workflow run Release` once the version bump has merged. Re-runs are
idempotent per artifact. A tag that already has a GitHub release is a no-op. A
tag WITHOUT a release (an orphan left by a run that died after pushing the tag)
gets its release, notes and Discord post on the re-run.

### Inputs

| Input    | Required | Default                                   | Description          |
| -------- | -------- | ----------------------------------------- | -------------------- |
| `runner` | no       | `ubuntu-latest`                           | Runner label for the release job (a GitHub-hosted label). |
| `manifest` | no     | auto-detect (`protoagent.plugin.yaml`, else `protoagent.bundle.yaml`) | Manifest to read `version:` from. A `*bundle.yaml` manifest marks the release as an archetype. |

### Required secrets (pass via `secrets: inherit`)

- `GATEWAY_API_KEY` — bearer token for the protoLabs LLM gateway (release-note generation)
- `DISCORD_RELEASE_WEBHOOK` — Discord webhook URL for the release channel
- `GH_PAT` — (optional) personal access token for tag push; falls back to `GITHUB_TOKEN`

## Branch protection defaults

`apply-branch-protection` applies the protoLabs recommended branch protection
ruleset to a repo. Two opinions, both off-by-default in GitHub's UI:

1. **`required_status_checks` is for correctness, not advisory signals.** Drop
   LLM review bots (CodeRabbit, protoquinn[bot], etc.) from required checks.
   Bots gate via `reviewDecision` — silence shouldn't block merges.
2. **`strict_required_status_checks_policy: false`** for fast-moving repos with
   linear PR stacks. Strict mode forces an N×CI-cycle drag on stacked work.

```bash
# Dry-run against the current repo's main branch
npx @protolabsai/release-tools apply-branch-protection

# Apply the defaults to a specific repo
npx @protolabsai/release-tools apply-branch-protection \
  --repo protoLabsAI/myrepo \
  --branch main \
  --apply

# Custom required checks (Rust monorepo)
npx @protolabsai/release-tools apply-branch-protection \
  --required-checks cargo-test,cargo-clippy,cargo-fmt \
  --apply
```

See [`docs/branch-protection-defaults.md`](./docs/reference/branch-protection-defaults.md)
for the full rationale, the "when not to use the defaults" list, and the flag
reference.

## Merge and tag a release PR

`merge-and-tag-release` merges a reviewed release PR pinned to the exact head
sha that was reviewed, then tags the merge commit. It replaces the multi-step
"merge with `--match-head-commit`, then tag" instructions in release skills
with one deterministic call that stops at the first failed check.

```bash
# Check everything, merge nothing
npx @protolabsai/release-tools merge-and-tag-release \
  --repo protoLabsAI/myrepo --pr 123 \
  --sha 0123456789abcdef0123456789abcdef01234567 \
  --tag v1.4.0 --dry-run

# Merge (squash by default) and tag
npx @protolabsai/release-tools merge-and-tag-release \
  --repo protoLabsAI/myrepo --pr 123 \
  --sha 0123456789abcdef0123456789abcdef01234567 \
  --tag v1.4.0 [--method squash|merge|rebase]
# stdout: {"pr":123,"merged_sha":"<merge commit>","tag":"v1.4.0"}
```

It refuses (exit 1, reason on stderr) unless the PR is `OPEN`, its
`headRefOid` equals `--sha`, its `mergeStateStatus` is `CLEAN`, the tag does
not already exist on the remote, and the `package.json` / `pyproject.toml`
version equals the tag without its `v` — checked on the PR head before merging
and again on the merge commit before tagging. The merge runs
`gh pr merge <n> --<method> --match-head-commit <sha>`; the annotated tag is
created at the merge commit (not the PR head) through the GitHub API, so no
local checkout is needed. `--dry-run` does every read and check and prints what
it would do, with no merge and no tag. Uses the authenticated `gh` CLI
(`GH_TOKEN` / `GITHUB_TOKEN` honoured).

## Workspace config standard

`verify-workspace-config` checks a repo against the protoLabs baseline for
`.beads/` (issue tracker) and `.automaker/` (board) config that every
fleet-watched repo should carry — plus a runner check that flags any workflow
still pointed at a Namespace runner (every workflow runs on GitHub-hosted
runners).

```bash
# Local — in a repo's CI on PR (exits non-zero on error-severity drift)
npx @protolabsai/release-tools verify-workspace-config

# Remote — central fleet audit of any watched repo (no clone)
npx @protolabsai/release-tools verify-workspace-config --repo protoLabsAI/protoMaker
npx @protolabsai/release-tools verify-workspace-config --repo protoLabsAI/protoCLI --json --warn-only
```

See [`docs/workspace-config-standard.md`](./docs/reference/workspace-config-standard.md)
for the full rule table and remediation steps.

### Use it as a GitHub Action

For PR-level async-parallel review (runs alongside CodeRabbit, posts findings
as a sticky PR comment), use the bundled composite action:

```yaml
# .github/workflows/code-review.yml in your repo
name: Code Review

on:
  pull_request:
    branches: [main]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: "22" }
      - uses: protoLabsAI/release-tools/.github/actions/code-review@main
        with:
          gateway-api-key: ${{ secrets.GATEWAY_API_KEY }}
          gateway-base-url: ${{ secrets.GATEWAY_BASE_URL }}
```

#### Action inputs

| Input               | Required | Default                                   | Description                                                |
| ------------------- | -------- | ----------------------------------------- | ---------------------------------------------------------- |
| `gateway-api-key`   | yes      | —                                         | Bearer token for the gateway. Passed as `OPENAI_API_KEY`.  |
| `gateway-base-url`  | no       | `https://api.proto-labs.ai`               | Gateway base URL without `/v1` — appended automatically.   |
| `model`             | no       | `protolabs/smart` (review-code default)   | Override the gateway model alias.                          |
| `timeout-ms`        | no       | `300000`                                  | Per-request timeout for the LLM gateway in milliseconds.   |
| `pr-number`         | no       | `${{ github.event.pull_request.number }}` | PR number to comment on; skip the sticky comment if empty. |
| `github-token`      | no       | `${{ github.token }}`                     | Token for posting the sticky PR comment.                   |
| `release-tools-ref` | no       | `main`                                    | release-tools ref to install (branch, tag, or commit).     |

#### Behavior

- Non-blocking — review failures or timeouts do not gate the PR (`continue-on-error: true` on the review step).
- Posts a **single sticky PR comment** tagged with the `code-review:findings` marker; re-runs `PATCH` the existing comment rather than stacking new ones.
- Appends the markdown report to `$GITHUB_STEP_SUMMARY` so findings are visible in the Actions UI even when no PR comment is posted (e.g., manual `workflow_dispatch`).

#### Required secrets

- `GATEWAY_API_KEY` — same secret used by the release-notes action.
- `GATEWAY_BASE_URL` — only required if your gateway isn't at the default `https://api.proto-labs.ai`.

## Development

```bash
npm install
node bin/rewrite-release-notes.mjs --help
node bin/build-updater-manifest.mjs --help
node bin/apply-branch-protection.mjs --help
node bin/verify-workspace-config.mjs --help
node bin/merge-and-tag-release.mjs --help
npm test
```

CI runs `node --check`, `--help`, and `--dry-run` smoke tests on every push.

## Releasing

Bump `version` in `package.json` on `main`. The Release workflow:

1. Tags the commit `vX.Y.Z`.
2. Publishes to npm with provenance.
3. Creates a GitHub release with auto-generated notes.

Re-running the workflow on a commit whose tag already exists is a no-op.

## License

Apache-2.0
