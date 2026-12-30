'use strict';

const { appendFileSync, readFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

const name = 'opencode-agentrouter-auth';
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

async function waitForChecks(github, sha, wait) {
  // A tag may arrive before GitHub has scheduled the master push workflows.
  const pending = new Set();
  for (let attempt = 0; attempt <= 60; attempt++) {
    if (attempt) await wait(20_000);
    for (const file of ['ci.yml', 'codeql.yml']) {
      const { workflow_runs: [run] } = await github(
        'actions/workflows/' + file + '/runs?branch=master&event=push&head_sha=' + sha + '&per_page=1'
      );
      if (run?.status !== 'completed') {
        pending.add(file);
        continue;
      }
      if (run.head_sha !== sha || run.head_branch !== 'master' || run.event !== 'push') {
        throw new Error(file + ' did not check this master push');
      }
      if (run.conclusion !== 'success') throw new Error(file + ' ended with ' + run.conclusion);
      pending.delete(file);
    }
    if (!pending.size) return;
  }
  throw new Error('Timed out waiting for ' + [...pending].join(', '));
}

async function shouldPublish({ tag, sha, pack, github, npm, wait = delay }) {
  const { version, filename, integrity } = pack;
  if (!stable.test(version) || tag !== 'v' + version) throw new Error('Expected stable tag v' + version);
  if (pack.name !== name || filename !== name + '-' + version + '.tgz' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
    throw new Error('Unexpected package name, filename or integrity');
  }
  for (const ref of ['refs/heads/master', 'refs/tags/' + tag]) {
    if ((await github('commits/' + ref)).sha !== sha) throw new Error(ref + ' must point to the release commit');
  }
  await waitForChecks(github, sha, wait);

  const registry = await npm();
  const latest = registry['dist-tags']?.latest;
  if (registry.name !== name || !stable.test(latest) || !registry.versions?.[latest]) {
    throw new Error('Invalid npm registry metadata');
  }
  if (Object.hasOwn(registry.versions, version)) {
    if (registry.versions[version]?.dist?.integrity !== integrity) throw new Error('Published integrity mismatch');
    return false;
  }
  if (version.localeCompare(latest, 'en', { numeric: true }) <= 0) throw new Error('Version must exceed npm latest');
  return true;
}

async function getJSON(url, headers) {
  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(url + ' returned HTTP ' + response.status);
  return response.json();
}

async function main() {
  const env = process.env;
  const [pack] = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (pack.version !== require('../../package.json').version) throw new Error('Packed version differs from package.json');
  const publish = await shouldPublish({
    tag: env.GITHUB_REF_NAME, sha: env.GITHUB_SHA, pack,
    github: path => getJSON('https://api.github.com/repos/ZhaoJun233/agentrouter-magpie-plugin/' + path, {
      Authorization: 'Bearer ' + env.GH_TOKEN,
    }),
    npm: () => getJSON('https://registry.npmjs.org/' + name),
  });
  if (!publish) {
    console.log(pack.filename + ' already published with matching integrity.');
    return;
  }
  appendFileSync(env.GITHUB_OUTPUT, 'filename=' + pack.filename + '\nintegrity=' + pack.integrity + '\n');
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { shouldPublish };
