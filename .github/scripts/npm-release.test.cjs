'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { shouldPublish } = require('./npm-release.cjs');

const name = 'opencode-agentrouter-auth';
const version = '0.2.3';
const sha = 'a'.repeat(40);
const tag = 'v' + version;
const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
const pack = { name, version, filename: name + '-' + version + '.tgz', integrity };

function fixture() {
  const refs = { 'refs/heads/master': sha, ['refs/tags/' + tag]: sha };
  const runs = { 'ci.yml': 'success', 'codeql.yml': 'success' };
  const registry = { name, versions: { '0.2.2': {} }, 'dist-tags': { latest: '0.2.2' } };
  const options = {
    tag, sha, pack, wait: async () => assert.fail('Unexpected wait'),
    github: async path => {
      if (path.startsWith('commits/')) return { sha: refs[path.slice(8)] };
      const [route, query] = path.split('?');
      const file = route.split('/')[2];
      assert.equal(route, 'actions/workflows/' + file + '/runs');
      const params = new URLSearchParams(query);
      assert.equal(params.get('branch'), 'master');
      assert.equal(params.get('head_sha'), sha);
      assert.equal(params.get('event'), 'push');
      const conclusion = runs[file];
      const run = { head_sha: sha, head_branch: 'master', event: 'push', conclusion, status: conclusion ? 'completed' : 'queued' };
      return { workflow_runs: conclusion === undefined ? [] : [run] };
    },
    npm: async () => registry,
  };
  return { refs, runs, registry, options };
}

test('a stable tag for a new version waits for both master push workflows', async () => {
  const { options, runs } = fixture();
  delete runs['ci.yml'];
  runs['codeql.yml'] = null;
  let waits = 0;
  options.wait = async () => {
    waits++;
    runs[waits === 1 ? 'ci.yml' : 'codeql.yml'] = 'success';
  };
  assert.equal(await shouldPublish(options), true);
  assert.equal(waits, 2);
});

test('reject malformed, prerelease and mismatched tags or package identity before any lookup', async () => {
  const { options } = fixture();
  options.github = async () => assert.fail('Unexpected request');
  for (const bad of ['0.2.3', 'v0.2.2', 'v0.2.3-rc.1', 'v0.2.3+build', 'v00.2.3', 'v0.2.3/extra']) {
    await assert.rejects(shouldPublish({ ...options, tag: bad }), /tag/);
  }
  for (const change of [{ name: 'other' }, { filename: 'other.tgz' }, { integrity: '' }]) {
    await assert.rejects(shouldPublish({ ...options, pack: { ...pack, ...change } }), /package/);
  }
});

test('reject a moved tag or a commit outside the current master tip', async () => {
  for (const ref of ['refs/heads/master', 'refs/tags/' + tag]) {
    const { options, refs } = fixture();
    refs[ref] = 'b'.repeat(40);
    await assert.rejects(shouldPublish(options), /commit/);
  }
});

test('failed, cancelled, skipped or missing checks block publication', async () => {
  for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
    const { options, runs } = fixture();
    runs['codeql.yml'] = result;
    options.wait = async () => {};
    await assert.rejects(shouldPublish(options), /codeql\.yml|timed out/i);
  }
});

test('a green PR, other commit or other branch cannot authorize a release', async () => {
  for (const change of [{ event: 'pull_request' }, { head_sha: 'b'.repeat(40) }, { head_branch: 'dev' }]) {
    const { options } = fixture();
    const request = options.github;
    options.github = async path => {
      const data = await request(path);
      if (data.workflow_runs) Object.assign(data.workflow_runs[0], change);
      return data;
    };
    await assert.rejects(shouldPublish(options), /master push/);
  }
});

test('an identical published tarball is a no-op, conflicting bytes fail', async () => {
  const { options, registry } = fixture();
  registry.versions[version] = { dist: { integrity } };
  registry['dist-tags'].latest = version;
  assert.equal(await shouldPublish(options), false);
  registry.versions[version].dist.integrity = 'different';
  await assert.rejects(shouldPublish(options), /integrity/);
});

test('do not downgrade latest or turn registry errors into permission to publish', async () => {
  const { options, registry } = fixture();
  registry['dist-tags'].latest = '0.2.10';
  registry.versions['0.2.10'] = {};
  await assert.rejects(shouldPublish(options), /latest/);
  options.npm = async () => ({});
  await assert.rejects(shouldPublish(options), /registry/);
  options.npm = async () => { throw new Error('npm HTTP 503'); };
  await assert.rejects(shouldPublish(options), /HTTP 503/);
});
