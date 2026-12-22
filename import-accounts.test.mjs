import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL(".", import.meta.url));

// A write attempt must fail this test even when the CLI catches the failure.
const harness = `
  import child from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child[name] = () => process.exit(90);
  globalThis.fetch = () => process.exit(91);
  syncBuiltinESMExports();
  await import('./import-accounts.mjs');
`;

function run(t, data, args = [], code = 0, extension = 'csv') {
  const folder = mkdtempSync(join(root, '.test-import-'));
  const file = join(folder, `synthetic sample.${extension}`);
  t.after(() => {
    if (data !== null) unlinkSync(file);
    rmdirSync(folder);
  });
  if (data !== null) writeFileSync(file, data);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', harness, '--', 'import-accounts.mjs', file, ...args], {
    cwd: root, encoding: 'utf8', timeout: 15000, env: { ...process.env, PATH: '' },
  });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.doesNotMatch(output, /synthetic/);
  assert.equal(result.status, code, output);
  return output;
}

const csv = '\uFEFFsite,key\r\norg,synthetic-one\r\n\r\norg,"synthetic-one"\r\nair,synthetic-two';

test('dry run reports duplicates and never invokes the host', t => {
  const output = run(t, csv);
  assert.match(output, /第 4 行.*第 2 行重复/);
  assert.match(output, /格式通过 2 条，重复 1 条，错误 0 条/);
  assert.match(output, /仅预检，未导入/);
  assert.match(output, /仅在文件内去重.*可能覆盖.*授权信息/);
});

test('a repeated key at the second site counts as a duplicate without lifting the cross-site error', t => {
  for (const [first, second] of [['org', 'air'], ['air', 'org']]) {
    const input = ['site,key', first + ',synthetic-one', second + ',synthetic-one', second + ',synthetic-one'].join('\n');
    const output = run(t, input, ['--apply'], 2);
    assert.match(output, /第 2 行.*不同站点/);
    assert.match(output, /第 3 行.*第 2 行站点冲突/);
    assert.match(output, /第 4 行.*第 3 行重复/);
    assert.match(output, /格式通过 0 条，重复 1 条，错误 2 条/);
    assert.match(output, /整批未导入/);
  }
});

test('apply fails closed even with a clean file or a repeated import', t => {
  for (const input of ['site,key\norg,synthetic-one', csv, csv]) {
    const output = run(t, input, ['--apply'], 3);
    assert.match(output, /无法保证只新增账号.*整批未导入/);
    assert.doesNotMatch(output, /登录成功|已保存 \d/);
  }
});

test('help explains that native sign-in can replace existing settings', () => {
  const result = spawnSync(process.execPath, ['import-accounts.mjs', '--help'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /仅在文件内去重.*可能覆盖.*授权信息/);
});

test('TXT selects one explicit site and accepts paths with spaces', t => {
  assert.match(run(t, ' synthetic-two \n', ['--site', 'air'], 0, 'TXT'), /国内站.*格式通过/);
  for (const site of ['org', 'air']) {
    assert.match(run(t, 'synthetic-two', ['--site', site, '--apply'], 3, 'txt'), /已停止写入/);
  }
  for (const args of [[], ['--site', 'unknown'], ['--site', 'air', '--site', 'org']]) {
    run(t, 'synthetic-one', [...args, '--apply'], 2, 'txt');
  }
});

test('malformed or conflicting later rows stop the entire batch before login', t => {
  for (const row of ['org,***', 'air,synthetic-one', 'other,synthetic', 'org,Bearer synthetic', 'air,synthetic,extra']) {
    assert.match(run(t, csv + '\n' + row, ['--apply'], 2), /整批未导入/);
  }
});

test('wrong arguments, missing file, invalid UTF-8 and oversized input fail closed', t => {
  run(t, csv, ['--site', 'org', '--apply'], 2);
  run(t, csv, ['--synthetic', '--apply'], 2);
  run(t, csv, ['--apply'], 2, 'json');
  for (const data of [null, Buffer.from([0xff]), Buffer.alloc(256 * 1024 + 1), '', 'site,key\n' + 'air,synthetic\n'.repeat(501)]) {
    run(t, data, ['--apply'], 2);
  }
});

test('there is no force flag or duplicate apply bypass', t => {
  run(t, csv, ['--apply', '--force'], 2);
  run(t, csv, ['--apply', '--apply'], 3);
});
