/**
 * @license
 * Copyright 2026 protoLabs
 * SPDX-License-Identifier: Apache-2.0
 *
 * Deterministic "merge the reviewed release PR, then tag the merge commit".
 *
 * Every GitHub call goes through an injected `run(cmd, args, opts)` runner that
 * resolves to stdout (and rejects on a non-zero exit), so the whole flow is
 * testable without network. The bin wires in a real `execFile` runner.
 */

export const MERGE_METHODS = ['squash', 'merge', 'rebase'];

const SHA_RE = /^[0-9a-f]{40}$/;
const TAG_RE = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A deliberate stop: a precondition failed, so nothing (further) was done. */
export class ReleaseRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReleaseRefusal';
  }
}

/** Parse argv (without node + script). Throws on unknown or malformed flags. */
export function parseArgs(argv) {
  const opts = { method: 'squash', dryRun: false };
  const take = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} requires a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--repo':
        opts.repo = take(a, i++);
        break;
      case '--pr':
        opts.pr = take(a, i++);
        break;
      case '--sha':
        opts.sha = take(a, i++);
        break;
      case '--tag':
        opts.tag = take(a, i++);
        break;
      case '--method':
        opts.method = take(a, i++);
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      default:
        throw new Error(`unknown flag: ${a}`);
    }
  }
  return opts;
}

/** Validate parsed options; returns a normalized copy or throws. */
export function validateOptions(opts) {
  const missing = ['repo', 'pr', 'sha', 'tag'].filter((k) => opts[k] === undefined);
  if (missing.length) throw new Error(`missing required flag(s): ${missing.map((k) => `--${k}`).join(', ')}`);
  if (!REPO_RE.test(opts.repo)) throw new Error(`--repo must be owner/name, got "${opts.repo}"`);
  if (!/^[1-9]\d*$/.test(String(opts.pr))) throw new Error(`--pr must be a positive integer, got "${opts.pr}"`);
  if (!SHA_RE.test(opts.sha)) throw new Error(`--sha must be a full 40-char lowercase hex commit sha, got "${opts.sha}"`);
  if (!TAG_RE.test(opts.tag)) throw new Error(`--tag must look like vX.Y.Z, got "${opts.tag}"`);
  if (!MERGE_METHODS.includes(opts.method)) {
    throw new Error(`--method must be one of ${MERGE_METHODS.join(', ')}, got "${opts.method}"`);
  }
  return { ...opts, pr: Number(opts.pr), dryRun: Boolean(opts.dryRun) };
}

/** Extract the version from a pyproject.toml ([project] or [tool.poetry]). */
export function pyprojectVersion(text) {
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const header = line.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
    if (header) {
      section = header[1].trim();
      continue;
    }
    if (section !== 'project' && section !== 'tool.poetry') continue;
    const m = line.match(/^version\s*=\s*["']([^"']+)["']/);
    if (m) return m[1];
  }
  return null;
}

async function ghJson(run, args) {
  const out = await run('gh', args);
  try {
    return JSON.parse(out);
  } catch {
    throw new Error(`could not parse JSON from \`gh ${args.join(' ')}\``);
  }
}

async function readPr(run, repo, pr, fields) {
  return ghJson(run, ['pr', 'view', String(pr), '--repo', repo, '--json', fields]);
}

async function remoteTagExists(run, repo, tag) {
  // matching-refs is a prefix match that returns [] rather than 404, so a
  // missing tag is not an error; filter for the exact ref.
  const refs = await ghJson(run, ['api', `repos/${repo}/git/matching-refs/tags/${tag}`]);
  return Array.isArray(refs) && refs.some((r) => r?.ref === `refs/tags/${tag}`);
}

async function readFileAt(run, repo, sha, path) {
  const body = await ghJson(run, ['api', `repos/${repo}/contents/${path}?ref=${sha}`]);
  if (typeof body?.content !== 'string') throw new Error(`no content returned for ${path}@${sha}`);
  return Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
}

/**
 * Read the version(s) declared at `sha` from package.json and/or pyproject.toml
 * (root of the tree). Returns [{ file, version }] for each file that declares one.
 */
export async function versionsAt(run, repo, sha) {
  const tree = await ghJson(run, ['api', `repos/${repo}/git/trees/${sha}`]);
  const present = new Set((tree?.tree ?? []).filter((e) => e.type === 'blob').map((e) => e.path));
  const found = [];
  if (present.has('package.json')) {
    const text = await readFileAt(run, repo, sha, 'package.json');
    let version;
    try {
      version = JSON.parse(text).version;
    } catch {
      throw new ReleaseRefusal(`package.json at ${sha} is not valid JSON`);
    }
    if (typeof version === 'string') found.push({ file: 'package.json', version });
  }
  if (present.has('pyproject.toml')) {
    const version = pyprojectVersion(await readFileAt(run, repo, sha, 'pyproject.toml'));
    if (version) found.push({ file: 'pyproject.toml', version });
  }
  return found;
}

async function assertVersionMatches(run, repo, sha, tag, label) {
  const want = tag.replace(/^v/, '');
  const versions = await versionsAt(run, repo, sha);
  if (versions.length === 0) {
    throw new ReleaseRefusal(`version mismatch: no package.json or pyproject.toml version found at ${label} ${sha}`);
  }
  const bad = versions.filter((v) => v.version !== want);
  if (bad.length) {
    const detail = bad.map((v) => `${v.file} has ${v.version}`).join(', ');
    throw new ReleaseRefusal(`version mismatch at ${label} ${sha}: ${detail}, tag ${tag} expects ${want}`);
  }
  return versions;
}

/**
 * Run the full flow. Throws ReleaseRefusal at the first failed precondition.
 *
 * @param {object} opts  validated options ({ repo, pr, sha, tag, method, dryRun })
 * @param {object} deps  { run, log?, sleep?, mergeCommitAttempts? }
 * @returns {Promise<object>} the result object printed as one-line JSON
 */
export async function mergeAndTagRelease(opts, deps) {
  const { repo, pr, sha, tag, method, dryRun } = opts;
  const run = deps.run;
  const log = deps.log ?? (() => {});
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const attempts = deps.mergeCommitAttempts ?? 5;

  // 1. PR must be open, pinned to the reviewed head, and cleanly mergeable.
  const view = await readPr(run, repo, pr, 'state,headRefOid,mergeStateStatus,headRefName');
  if (view.state !== 'OPEN') {
    throw new ReleaseRefusal(`PR #${pr} is not open (state ${view.state})`);
  }
  if (view.headRefOid !== sha) {
    throw new ReleaseRefusal(
      `PR #${pr} head sha mismatch: head of ${view.headRefName} is ${view.headRefOid}, reviewed --sha is ${sha}`
    );
  }
  if (view.mergeStateStatus !== 'CLEAN') {
    throw new ReleaseRefusal(`PR #${pr} mergeStateStatus is ${view.mergeStateStatus}, not CLEAN`);
  }
  log(`PR #${pr} (${view.headRefName}) is OPEN, CLEAN, head ${sha}`);

  // 2. Tag must not already exist on the remote.
  if (await remoteTagExists(run, repo, tag)) {
    throw new ReleaseRefusal(`tag ${tag} already exists on ${repo}`);
  }
  log(`tag ${tag} does not exist on ${repo}`);

  // Pre-merge check on the reviewed head: a mismatch here would also fail
  // after the merge, and refusing now avoids a merged-but-untagged release.
  await assertVersionMatches(run, repo, sha, tag, 'PR head');
  log(`version at PR head matches ${tag}`);

  if (dryRun) {
    log(`dry-run: would run \`gh pr merge ${pr} --repo ${repo} --${method} --match-head-commit ${sha}\``);
    log(`dry-run: would verify the merge commit's version, then create annotated tag ${tag} at it`);
    return { pr, merged_sha: null, tag, dry_run: true };
  }

  // 3. Merge, pinned to the reviewed head.
  await run('gh', ['pr', 'merge', String(pr), '--repo', repo, `--${method}`, '--match-head-commit', sha]);
  log(`merged PR #${pr} (--${method} --match-head-commit ${sha})`);

  // 4. Read the merge commit and verify its version.
  let mergedSha = null;
  for (let i = 0; i < attempts; i++) {
    const after = await readPr(run, repo, pr, 'state,mergeCommit');
    if (after.state === 'MERGED' && after.mergeCommit?.oid) {
      mergedSha = after.mergeCommit.oid;
      break;
    }
    if (i < attempts - 1) await sleep(2000);
  }
  if (!mergedSha) {
    throw new ReleaseRefusal(`PR #${pr} did not report MERGED with a merge commit after merging; not tagging`);
  }
  try {
    await assertVersionMatches(run, repo, mergedSha, tag, 'merge commit');
  } catch (err) {
    err.message = `PR #${pr} was merged as ${mergedSha} but NOT tagged: ${err.message}`;
    throw err;
  }
  log(`version at merge commit ${mergedSha} matches ${tag}`);

  // 5. Annotated tag at the merge commit: tag object, then the ref.
  const tagObj = await ghJson(run, [
    'api',
    '-X',
    'POST',
    `repos/${repo}/git/tags`,
    '-f',
    `tag=${tag}`,
    '-f',
    `message=Release ${tag}`,
    '-f',
    `object=${mergedSha}`,
    '-f',
    'type=commit',
  ]);
  if (!tagObj?.sha) throw new Error(`creating tag object for ${tag} returned no sha`);
  await run('gh', [
    'api',
    '-X',
    'POST',
    `repos/${repo}/git/refs`,
    '-f',
    `ref=refs/tags/${tag}`,
    '-f',
    `sha=${tagObj.sha}`,
  ]);
  log(`pushed annotated tag ${tag} -> ${mergedSha}`);

  // 6. Result.
  return { pr, merged_sha: mergedSha, tag };
}
