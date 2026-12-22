import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import plugin from "./index.mjs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const html = read("ui/import-guide.html");
const script = read("ui/import-format.js") + "\n" + read("ui/import-guide.js");

function panel() {
  function element() {
    return {
      dataset: {}, children: [], events: {}, textContent: "",
      addEventListener(type, listener) { this.events[type] = listener; },
      replaceChildren() { this.children = []; },
      append(child) { this.children.push(child); },
    };
  }
  const ui = Object.fromEntries(Array.from(html.matchAll(/\bid="([^"]+)"/g), m => [m[1], element()]));
  for (const [, id, value] of html.matchAll(/<select id="([^"]+)">\s*<option value="([^"]+)"/g)) ui[id].value = value;
  const window = element();
  runInNewContext(script, { window, document: { getElementById: id => ui[id], createElement: element } });
  const load = async (input, size = 100) => {
    ui.file.files = [{ size, text: typeof input === "function" ? input : async () => input }];
    ui.file.value = "synthetic-filename";
    await ui.file.events.change();
    assert.equal(ui.file.value, "");
    return [ui.status.textContent, ...ui.rows.children.map(child => child.textContent)].join("\n");
  };
  return { ui, window, load };
}

test("provider guide recommends the four actual Magpie sign-in methods", async () => {
  const pkg = JSON.parse(read("package.json"));
  assert.ok(pkg.magpie.panels.some(p => p.slot === "provider" && p.file === "ui/import-guide.html"));
  assert.match(html, /_magpie\/bridge\.js/);
  assert.match(html, /文件内重复项.*可能覆盖原账号设置/);
  assert.match(html, /import-format\.js" defer[\s\S]*import-guide\.js" defer/);
  assert.doesNotMatch(script, /localStorage|sessionStorage|indexedDB|fetch\(|postMessage|\.options\.|console\.|innerHTML/);
  const { ui } = panel();
  const { auth } = await plugin({ magpie: {} });
  assert.equal(ui.method.textContent, auth.methods[0].label);
  for (const [index, value] of ["quick", "github", "token", "check"].entries()) {
    assert.ok(html.includes(`value="${value}"`));
    ui.source.value = value;
    ui.source.events.change();
    assert.equal(ui.method.textContent, auth.methods[index].label);
    assert.ok(ui.steps.textContent.length);
  }
});

test("existing accounts do not get routed to new login and GitHub explains ID discovery", () => {
  const { ui } = panel();
  ui.source.value = "existing";
  ui.source.events.change();
  assert.equal(ui.prefix.textContent, "");
  assert.match(ui.steps.textContent, /无法.*安全合并.*请勿重新添加/);
  ui.source.value = "github";
  ui.source.events.change();
  assert.match(ui.prefix.textContent, /添加账号/);
  assert.match(ui.steps.textContent, /读取用户 ID/);
});

test("CSV handles BOM, quotes, blank lines, duplicates and cross-site conflicts without echoing input", async () => {
  const { load } = panel();
  const report = await load('\uFEFF"site","key"\r\norg,synthetic-one\r\n\r\norg,"synthetic-one"\r\nair,synthetic-one\r\nair,synthetic-two');
  assert.match(report, /共 4 条.*格式通过 1 条.*待处理 3 条.*未导入/);
  assert.match(report, /第 2 行.*不同站点/);
  assert.match(report, /第 4 行.*第 2 行重复/);
  assert.match(report, /第 5 行.*第 2 行站点冲突/);
  assert.match(report, /第 6 行.*国内站.*格式通过/);
  assert.doesNotMatch(report, /synthetic/);
});

test("CSV keeps the first line for each site when the same key occurs on both", async () => {
  const { load } = panel();
  const report = await load("site,key\norg,synthetic-one\nair,synthetic-one\n\nair,synthetic-one\norg,synthetic-one");
  assert.match(report, /格式通过 0 条.*待处理 4 条/);
  assert.match(report, /第 2 行.*不同站点/);
  assert.match(report, /第 3 行.*第 2 行站点冲突/);
  assert.match(report, /第 5 行.*第 3 行重复/);
  assert.match(report, /第 6 行.*第 2 行重复/);
  assert.doesNotMatch(report, /synthetic/);
});

test("CSV reports malformed columns, unknown sites and invalid keys without rendering file data", async () => {
  const { load } = panel();
  assert.match(await load("org,synthetic"), /首行/);
  const report = await load('site,key\nsynthetic,a\norg,b,c\nair,\norg,"synthetic\norg,Bearer synthetic\nair,***');
  assert.match(report, /待处理 6 条/);
  assert.match(report, /站点应为/);
  assert.match(report, /需要两列/);
  assert.doesNotMatch(report, /synthetic/);
});

test("TXT applies selected site, preserves line numbers and rejects CSV rows", async () => {
  const { ui, load } = panel();
  for (const [mode, label] of [["org", "国际站"], ["air", "国内站"]]) {
    ui.format.value = mode;
    ui.format.events.change();
    assert.equal(ui.file.accept, ".txt");
    const report = await load("\n synthetic-one \nsynthetic-one\norg,synthetic-two");
    assert.ok(report.includes(label));
    assert.match(report, /第 3 行.*第 2 行重复/);
    assert.match(report, /格式通过 1 条.*待处理 2 条/);
    assert.doesNotMatch(report, /synthetic/);
  }
});

test("preview enforces byte and record limits, shows empty and read errors, and drops stale rows", async () => {
  const { ui, load } = panel();
  assert.match(await load("site,key\n\n"), /没有可检查/);
  assert.match(await load("site,key\n" + "org,synthetic\n".repeat(500), 256 * 1024), /共 500 条/);
  assert.match(await load("site,key\n" + "org,synthetic\n".repeat(501)), /超过 500/);
  assert.equal(ui.rows.children.length, 0);
  let reads = 0;
  assert.match(await load(() => { reads++; }, 256 * 1024 + 1), /超过 256/);
  assert.equal(reads, 0);
  const error = await load(() => { throw new Error("synthetic-private"); });
  assert.match(error, /读取失败/);
  assert.doesNotMatch(error, /synthetic/);
});

test("clearing, changing mode or leaving the guide invalidates pending file reads", async () => {
  const { ui, load, window } = panel();
  for (const reset of [ui.clear.events.click, ui.format.events.change, window.events.pagehide]) {
    let finish;
    const pending = load(() => new Promise(resolve => { finish = resolve; }));
    reset();
    finish("site,key\norg,synthetic");
    await pending;
    assert.equal(ui.rows.children.length, 0);
    assert.equal(ui.rows.hidden, true);
    assert.equal(ui.clear.disabled, true);
    assert.match(ui.status.textContent, /UTF-8/);
  }
});

test("late failure from an earlier selection cannot replace a newer report", async () => {
  const { ui, load } = panel();
  let fail;
  const earlier = load(() => new Promise((_, reject) => { fail = reject; }));
  await load("site,key\nair,synthetic");
  fail(new Error("synthetic"));
  await earlier;
  assert.match(ui.status.textContent, /格式通过 1 条/);
  assert.equal(ui.rows.children.length, 1);
});
