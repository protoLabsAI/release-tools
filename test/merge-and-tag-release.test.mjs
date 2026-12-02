import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ReleaseRefusal,
  mergeAndTagRelease,
  parseArgs,
  pyprojectVersion,
  validateOptions,
} from '../lib/merge-and-tag-release.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'bin', 'merge-and-tag-release.mjs');

const REPO = 'acme/widget';
const HEAD = 'a'.repeat(40);
const MERGED = 'b'.repeat(40);
const TAG_OBJ = 'c'.repeat(40);

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

/**
 * Fake gh runner. `state` controls every response; `calls` records argv.
 * files: { [sha]: { 'package.json'?: text, 'pyproject.toml'?: text } }
 */
function fakeGh(overrides = {}) {
  const state = {
    pr: { state: 'OPEN', headRefOid: HEAD, mergeStateStatus: 'CLEAN', headRefName: 'release/v1.2.3' },
    after: { state: 'MERGED', mergeCommit: { oid: MERGED } },
    tagRefs: [],
    files: {
      [HEAD]: { 'package.json': JSON.stringify({ version: '1.2.3' }) },
      [MERGED]: { 'package.json': JSON.stringify({ version: '1.2.3' }) },
    },
    ...overrides,
  };
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    assert.equal(cmd, 'gh');
    if (args[0] === 'pr' && args[1] === 'view') {
      const fields = args[args.indexOf('--json') + 1];
      return JSON.stringify(fields.includes('mergeCommit') ? state.after : state.pr);
    }
    if (args[0] === 'pr' && args[1] === 'merge') return '';
    if (args[0] === 'api') {
      const isPost = args.includes('POST');
      const endpoint = args.find((a) => a.startsWith('repos/'));
      if (endpoint.includes('/git/matching-refs/tags/')) return JSON.stringify(state.tagRefs);
      const tree = endpoint.match(/\/git\/trees\/([0-9a-f]{40})$/);
      if (tree) {
        const files = state.files[tree[1]] ?? {};
        return JSON.stringify({ tree: Object.keys(files).map((path) => ({ path, type: 'blob' })) });
      }
      const contents = endpoint.match(/\/contents\/(.+)\?ref=([0-9a-f]{40})$/);
      if (contents) {
        return JSON.stringify({ content: b64(state.files[contents[2]][contents[1]]), encoding: 'base64' });
      }
      if (isPost && endpoint.endsWith('/git/tags')) return JSON.stringify({ sha: TAG_OBJ });
      if (isPost && endpoint.endsWith('/git/refs')) return JSON.stringify({ ref: 'ok' });
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  return { run, calls };
}

const OPTS = { repo: REPO, pr: 42, sha: HEAD, tag: 'v1.2.3', method: 'squash', dryRun: false };
const deps = (run) => ({ run, sleep: async () => {} });

const isMerge = (c) => c[1] === 'pr' && c[2] === 'merge';
const isWrite = (c) => isMerge(c) || c.includes('POST');

async function assertRefusal(overrides, pattern, opts = OPTS) {
  const gh = fakeGh(overrides);
  await assert.rejects(mergeAndTagRelease(opts, deps(gh.run)), (err) => {
    assert.ok(err instanceof ReleaseRefusal, `expected ReleaseRefusal, got ${err}`);
    assert.match(err.message, pattern);
    return true;
  });
  return gh;
}

test('refuses when the PR is not open', async () => {
  const gh = await assertRefusal(
    { pr: { state: 'CLOSED', headRefOid: HEAD, mergeStateStatus: 'CLEAN', headRefName: 'x' } },
    /not open \(state CLOSED\)/
  );
  assert.equal(gh.calls.filter(isWrite).length, 0);
});

test('refuses when the PR head differs from --sha', async () => {
  const gh = await assertRefusal(
    { pr: { state: 'OPEN', headRefOid: 'd'.repeat(40), mergeStateStatus: 'CLEAN', headRefName: 'x' } },
    /head sha mismatch/
  );
  assert.equal(gh.calls.filter(isWrite).length, 0);
});

test('refuses when mergeStateStatus is not CLEAN', async () => {
  const gh = await assertRefusal(
    { pr: { state: 'OPEN', headRefOid: HEAD, mergeStateStatus: 'BLOCKED', headRefName: 'x' } },
    /mergeStateStatus is BLOCKED, not CLEAN/
  );
  assert.equal(gh.calls.filter(isWrite).length, 0);
});

test('refuses when the tag already exists on the remote', async () => {
  const gh = await assertRefusal({ tagRefs: [{ ref: 'refs/tags/v1.2.3' }] }, /tag v1\.2\.3 already exists/);
  assert.equal(gh.calls.filter(isWrite).length, 0);
});

test('a prefix-matching tag (v1.2.30) does not count as existing', async () => {
  const gh = fakeGh({ tagRefs: [{ ref: 'refs/tags/v1.2.30' }] });
  const result = await mergeAndTagRelease(OPTS, deps(gh.run));
  assert.equal(result.tag, 'v1.2.3');
});

test('refuses before merging when the PR head version differs from the tag', async () => {
  const gh = await assertRefusal(
    {
      files: {
        [HEAD]: { 'package.json': JSON.stringify({ version: '1.2.2' }) },
        [MERGED]: { 'package.json': JSON.stringify({ version: '1.2.2' }) },
      },
    },
    /version mismatch.*package\.json has 1\.2\.2/
  );
  assert.equal(gh.calls.filter(isWrite).length, 0);
});

test('refuses to tag when the merged commit version differs from the tag', async () => {
  const gh = await assertRefusal(
    {
      files: {
        [HEAD]: { 'package.json': JSON.stringify({ version: '1.2.3' }) },
        [MERGED]: { 'package.json': JSON.stringify({ version: '1.2.4' }) },
      },
    },
    /merged as b{40} but NOT tagged: version mismatch at merge commit.*1\.2\.4/
  );
  assert.equal(gh.calls.filter(isMerge).length, 1);
  assert.equal(gh.calls.filter((c) => c.includes('POST')).length, 0, 'no tag created');
});

test('refuses to tag when the merge commit never appears', async () => {
  const gh = await assertRefusal({ after: { state: 'OPEN', mergeCommit: null } }, /did not report MERGED/);
  assert.equal(gh.calls.filter((c) => c.includes('POST')).length, 0);
});

test('happy path: merges pinned to --sha, tags the merge commit, returns the result', async () => {
  const gh = fakeGh();
  const result = await mergeAndTagRelease(OPTS, deps(gh.run));
  assert.deepEqual(result, { pr: 42, merged_sha: MERGED, tag: 'v1.2.3' });

  const merges = gh.calls.filter(isMerge);
  assert.deepEqual(merges, [['gh', 'pr', 'merge', '42', '--repo', REPO, '--squash', '--match-head-commit', HEAD]]);

  const tagCreate = gh.calls.find((c) => c.includes(`repos/${REPO}/git/tags`));
  assert.ok(tagCreate.includes(`object=${MERGED}`), 'tag object points at the merge commit');
  assert.ok(!tagCreate.includes(`object=${HEAD}`), 'not at the PR head');
  assert.ok(tagCreate.includes('tag=v1.2.3'));
  assert.ok(tagCreate.includes('type=commit'));

  const refCreate = gh.calls.find((c) => c.includes(`repos/${REPO}/git/refs`));
  assert.ok(refCreate.includes('ref=refs/tags/v1.2.3'));
  assert.ok(refCreate.includes(`sha=${TAG_OBJ}`), 'ref points at the annotated tag object');

  // Order: merge before tag object before ref.
  const idx = (pred) => gh.calls.findIndex(pred);
  assert.ok(idx(isMerge) < idx((c) => c === tagCreate));
  assert.ok(idx((c) => c === tagCreate) < idx((c) => c === refCreate));
});

test('happy path honours --method', async () => {
  const gh = fakeGh();
  await mergeAndTagRelease({ ...OPTS, method: 'merge' }, deps(gh.run));
  assert.ok(gh.calls.find(isMerge).includes('--merge'));
});

test('verifies pyproject.toml when there is no package.json', async () => {
  const py = '[build-system]\nrequires = ["hatchling"]\n\n[project]\nname = "w"\nversion = "1.2.3"\n';
  const gh = fakeGh({ files: { [HEAD]: { 'pyproject.toml': py }, [MERGED]: { 'pyproject.toml': py } } });
  const result = await mergeAndTagRelease(OPTS, deps(gh.run));
  assert.equal(result.merged_sha, MERGED);

  const bad = py.replace('1.2.3', '1.3.0');
  await assertRefusal(
    { files: { [HEAD]: { 'pyproject.toml': py }, [MERGED]: { 'pyproject.toml': bad } } },
    /pyproject\.toml has 1\.3\.0/
  );
});

test('refuses when neither package.json nor pyproject.toml declares a version', async () => {
  await assertRefusal({ files: { [HEAD]: {}, [MERGED]: {} } }, /no package\.json or pyproject\.toml version/);
});

test('--dry-run reads and checks but makes no merge or tag call', async () => {
  const gh = fakeGh();
  const logs = [];
  const result = await mergeAndTagRelease(
    { ...OPTS, dryRun: true },
    { run: gh.run, log: (m) => logs.push(m), sleep: async () => {} }
  );
  assert.deepEqual(result, { pr: 42, merged_sha: null, tag: 'v1.2.3', dry_run: true });
  assert.equal(gh.calls.filter(isWrite).length, 0);
  assert.ok(logs.some((l) => l.includes('would run') && l.includes(`--match-head-commit ${HEAD}`)));
});

test('--dry-run still refuses on a failed check', async () => {
  await assertRefusal({ tagRefs: [{ ref: 'refs/tags/v1.2.3' }] }, /already exists/, { ...OPTS, dryRun: true });
});

test('pyprojectVersion reads [project] and [tool.poetry], ignores other sections', () => {
  assert.equal(pyprojectVersion('[project]\nversion = "2.0.0"\n'), '2.0.0');
  assert.equal(pyprojectVersion('[tool.poetry]\nversion = \'3.1.0\'\n'), '3.1.0');
  assert.equal(pyprojectVersion('[tool.other]\nversion = "9.9.9"\n'), null);
  assert.equal(pyprojectVersion('[project]\ndynamic = ["version"]\n'), null);
});

test('parseArgs + validateOptions', () => {
  const o = validateOptions(
    parseArgs(['--repo', REPO, '--pr', '7', '--sha', HEAD, '--tag', 'v0.264.0', '--dry-run'])
  );
  assert.deepEqual(o, { repo: REPO, pr: 7, sha: HEAD, tag: 'v0.264.0', method: 'squash', dryRun: true });
  assert.throws(() => parseArgs(['--bogus']), /unknown flag/);
  assert.throws(() => parseArgs(['--repo']), /requires a value/);
  const base = { repo: REPO, pr: '7', sha: HEAD, tag: 'v1.0.0', method: 'squash' };
  assert.throws(() => validateOptions({ ...base, sha: 'abc123' }), /40-char/);
  assert.throws(() => validateOptions({ ...base, tag: '1.0.0' }), /vX\.Y\.Z/);
  assert.throws(() => validateOptions({ ...base, method: 'ff' }), /--method/);
  assert.throws(() => validateOptions({ ...base, pr: 'x' }), /--pr/);
  assert.throws(() => validateOptions({ repo: REPO }), /--pr, --sha, --tag/);
});

test('CLI --help prints usage and exits 0', () => {
  const r = spawnSync('node', [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /merge-and-tag-release --repo/);
  assert.match(r.stdout, /--match-head-commit/);
});

test('CLI exits 2 on a usage error without calling gh', () => {
  const r = spawnSync('node', [CLI, '--repo', REPO, '--pr', '1', '--sha', 'short', '--tag', 'v1.0.0'], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /40-char/);
});

test('package.json registers the bin and smoke-checks its --help', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.bin['merge-and-tag-release'], 'bin/merge-and-tag-release.mjs');
  assert.match(pkg.scripts.smoke, /node bin\/merge-and-tag-release\.mjs --help/);
});
