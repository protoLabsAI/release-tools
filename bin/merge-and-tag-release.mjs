#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 protoLabs
 * SPDX-License-Identifier: Apache-2.0
 *
 * Merge a reviewed release PR pinned to its reviewed head sha, then tag the
 * merge commit. Replaces the "merge with --match-head-commit, then tag" prose
 * in the release skill with one deterministic step that stops at the first
 * failed check.
 *
 * Usage:
 *   merge-and-tag-release --repo <owner/name> --pr <n> --sha <40-char sha> --tag <vX.Y.Z>
 *                         [--method squash|merge|rebase] [--dry-run]
 *
 * Steps (non-zero exit with a reason at the first failure):
 *   1. `gh pr view` — refuse unless the PR is OPEN, headRefOid equals --sha
 *      exactly, and mergeStateStatus is CLEAN.
 *   2. Refuse if the tag already exists on the remote.
 *   3. Refuse if the PR head's package.json / pyproject.toml version differs
 *      from the tag (without its leading `v`).
 *   4. `gh pr merge <n> --<method> --match-head-commit <sha>`.
 *   5. Read the PR's mergeCommit.oid and verify that commit's package.json /
 *      pyproject.toml version equals the tag; refuse to tag on mismatch.
 *   6. Create an annotated tag object at the merge commit and push the ref.
 *   7. Print one line of JSON: {"pr":n,"merged_sha":"...","tag":"vX.Y.Z"}.
 *
 * Flags:
 *   --repo <owner/name>   Target repository (required).
 *   --pr <n>              Release PR number (required).
 *   --sha <sha>           Reviewed head sha, full 40 hex chars (required).
 *   --tag <vX.Y.Z>        Tag to create at the merge commit (required).
 *   --method <m>          squash (default), merge, or rebase.
 *   --dry-run             Do the reads and checks, print what would happen;
 *                         no merge, no tag.
 *   --help                Show this help.
 *
 * Progress goes to stderr; only the JSON result goes to stdout.
 *
 * Environment:
 *   GH_TOKEN / GITHUB_TOKEN   Optional. Falls back to the locally-authenticated `gh` CLI.
 *
 * Exit codes: 0 success, 1 refusal or gh failure, 2 usage error.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  ReleaseRefusal,
  mergeAndTagRelease,
  parseArgs,
  validateOptions,
} from '../lib/merge-and-tag-release.mjs';

const execFileAsync = promisify(execFile);

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  await printHelp();
  process.exit(0);
}

let opts;
try {
  opts = validateOptions(parseArgs(process.argv.slice(2)));
} catch (err) {
  console.error(`merge-and-tag-release: ${err.message}`);
  console.error('Run with --help for usage.');
  process.exit(2);
}

try {
  const result = await mergeAndTagRelease(opts, {
    run: execRunner,
    log: (msg) => console.error(`merge-and-tag-release: ${msg}`),
  });
  console.log(JSON.stringify(result));
} catch (err) {
  const prefix = err instanceof ReleaseRefusal ? 'refused' : 'failed';
  console.error(`merge-and-tag-release: ${prefix}: ${err.message}`);
  if (process.env.DEBUG) console.error(err.stack);
  process.exit(1);
}

/** Real runner: execFile (no shell), stdout on success, gh's stderr on failure. */
async function execRunner(cmd, args) {
  try {
    const { stdout } = await execFileAsync(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`\`${cmd} ${args.join(' ')}\` failed: ${detail}`);
  }
}

async function printHelp() {
  const fs = await import('node:fs');
  const url = await import('node:url');
  const self = url.fileURLToPath(import.meta.url);
  const src = fs.readFileSync(self, 'utf8').split('\n');
  const header = [];
  for (const line of src) {
    if (line.startsWith('#!')) continue;
    header.push(line);
    if (line.startsWith(' */')) break;
  }
  console.log(header.join('\n'));
}
