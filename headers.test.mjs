import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import plugin, { _internal } from "./index.mjs";
import {
  HEADER_PRESETS,
  normalizeHeaderPreset,
  parseHeaderInput,
  resolveRequestHeaders,
} from "./headers.mjs";

const geminiStreamUrl = "https://agentrouter.org/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse";
const geminiGenerateV1Url = "https://agentrouter.org/v1/models/gemini-4-neon:generateContent";
const responsesUrl = "https://agentrouter.org/v1/responses";
const messagesUrl = "https://agentrouter.org/v1/messages";
const modelsUrl = "https://agentrouter.org/v1/models";

test("preset normalization supports agy, agy-hub, agy-sdk, codex, claude-code, opencode, none, and inherit", () => {
  assert.equal(normalizeHeaderPreset("agy"), "agy");
  assert.equal(normalizeHeaderPreset("Antigravity"), "agy");
  assert.equal(normalizeHeaderPreset("agy-cli"), "agy");
  assert.equal(normalizeHeaderPreset("antigravity-cli"), "agy");
  assert.equal(normalizeHeaderPreset("agy-hub"), "agy-hub");
  assert.equal(normalizeHeaderPreset("antigravity-app"), "agy-hub");
  assert.equal(normalizeHeaderPreset("agy-sdk"), "agy-sdk");
  assert.equal(normalizeHeaderPreset("google-genai-sdk"), "agy-sdk");
  assert.equal(normalizeHeaderPreset("codex"), "codex");
  assert.equal(normalizeHeaderPreset("codex_cli_rs"), "codex");
  assert.equal(normalizeHeaderPreset("default"), "codex");
  assert.equal(normalizeHeaderPreset("default", { allowInherit: true }), "inherit");
  assert.equal(normalizeHeaderPreset("", { allowInherit: true }), "inherit");
  assert.equal(normalizeHeaderPreset("inherit", { allowInherit: true }), "inherit");
  assert.equal(normalizeHeaderPreset("claude-code"), "claude-code");
  assert.equal(normalizeHeaderPreset("claude-cli"), "claude-code");
  assert.equal(normalizeHeaderPreset("opencode"), "opencode");
  assert.equal(normalizeHeaderPreset("none"), "none");
  assert.equal(normalizeHeaderPreset("off"), "none");
  assert.equal(normalizeHeaderPreset("unknown-client"), undefined);
  assert.equal(normalizeHeaderPreset(123), undefined);
  assert.ok(_internal.HEADER_PRESETS.agy["User-Agent"].startsWith("antigravity/cli/"));
  assert.equal(_internal.HEADER_PRESETS.agy["x-goog-api-client"], "gl-go/1.28.0");
});

test("all built-in presets resolve expected headers without leaking Codex originator", () => {
  for (const [key, expected] of Object.entries(HEADER_PRESETS)) {
    const { set } = resolveRequestHeaders({
      pluginOptions: { headerPreset: key },
    });
    assert.equal(set.Accept, "application/json");
    if (key === "codex") {
      assert.equal(set["User-Agent"], expected["User-Agent"]);
      assert.equal(set.originator, "codex_cli_rs");
    } else if (key === "none") {
      assert.equal(set["User-Agent"], undefined);
      assert.equal(set.originator, undefined);
    } else {
      assert.equal(set["User-Agent"], expected["User-Agent"]);
      assert.equal(set.originator, undefined, `${key} preset must not inject Codex originator`);
      if (expected["x-goog-api-client"]) {
        assert.equal(set["x-goog-api-client"], expected["x-goog-api-client"]);
      }
    }
  }
});

test("userAgent option handles both preset names like 'agy' and custom User-Agent strings", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const sent = [];
  globalThis.fetch = async (_input, init) => {
    sent.push(new Headers(init?.headers));
    return Response.json({ output: [] });
  };

  // Issue #26 requested shape: { userAgent: "agy" }
  const agyPlugin = await plugin(undefined, { userAgent: "agy" });
  const agyLoader = await agyPlugin.auth.loader(async () => ({ key: "sk-test" }), {});
  await agyLoader.fetch(geminiStreamUrl, { method: "POST", body: "{}" });
  assert.equal(sent[0].get("user-agent"), HEADER_PRESETS.agy["User-Agent"]);
  assert.equal(sent[0].get("x-goog-api-client"), "gl-go/1.28.0");
  assert.equal(sent[0].has("originator"), false);

  // Custom literal User-Agent string via { userAgent: "custom-client/1.0" }
  const customPlugin = await plugin(undefined, { userAgent: "custom-client/1.0" });
  const customLoader = await customPlugin.auth.loader(async () => ({ key: "sk-test" }), {});
  await customLoader.fetch(responsesUrl, { method: "POST", body: "{}" });
  assert.equal(sent[1].get("user-agent"), "custom-client/1.0");
  assert.equal(sent[1].has("originator"), false, "non-Codex custom UA must suppress default Codex originator");

  // Restoring module default options
  await plugin();
});

test("geminiHeaderPreset and geminiCustomHeaders stay strictly isolated to Gemini Native requests", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const captured = [];
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    captured.push({ url, headers: new Headers(init?.headers) });
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "gemini-4-neon", supported_endpoint_types: ["gemini"] }] });
    if (url.includes("/billing/usage")) return Response.json({ total_usage: 0 });
    return Response.json({ output: [], candidates: [] });
  };

  const p = await plugin(
    { magpie: { option: () => true } },
    {
      headerPreset: "codex",
      geminiHeaderPreset: "agy",
      geminiCustomHeaders: "X-Gemini-Trace: gem-only\nx-goog-api-client: custom-gem/2.0",
      geminiUserAgent: "antigravity/cli/2.17.0 (custom-gemini)",
    },
  );
  const auth = { key: "sk-test" };
  const loader = await p.auth.loader(async () => auth, {});

  await loader.fetch(geminiStreamUrl, { method: "POST", body: "{}" });
  await loader.fetch(geminiGenerateV1Url, { method: "POST", body: "{}" });
  await loader.fetch(responsesUrl, { method: "POST", body: "{}" });
  await loader.fetch(messagesUrl, { method: "POST", body: "{}" });
  await loader.fetch(modelsUrl, { method: "GET" });
  await p.provider.models({}, { auth });
  await p.auth.usage(async () => auth, {});

  // Reset global state
  await plugin();

  // Case 0 & 1: Gemini Native requests get agy preset + custom Gemini overrides, no Codex originator
  for (const idx of [0, 1]) {
    assert.equal(captured[idx].headers.get("user-agent"), "antigravity/cli/2.17.0 (custom-gemini)");
    assert.equal(captured[idx].headers.get("x-goog-api-client"), "custom-gem/2.0");
    assert.equal(captured[idx].headers.get("x-gemini-trace"), "gem-only");
    assert.equal(captured[idx].headers.has("originator"), false);
    assert.equal(captured[idx].headers.get("x-goog-api-key"), "sk-test");
  }
  assert.equal(captured[1].url, "https://agentrouter.org/v1beta/models/gemini-4-neon:generateContent");

  // Case 2..6: Non-Gemini requests keep global Codex preset and never receive Gemini-only headers
  for (const idx of [2, 3, 4, 5, 6]) {
    assert.equal(captured[idx].headers.get("user-agent"), HEADER_PRESETS.codex["User-Agent"]);
    assert.equal(captured[idx].headers.get("originator"), "codex_cli_rs");
    assert.equal(captured[idx].headers.has("x-gemini-trace"), false);
    assert.equal(captured[idx].headers.has("x-goog-api-client"), false);
  }
});

test("header precedence, case-insensitive deduplication, explicit originator, and explicit unset rules", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const captured = [];
  globalThis.fetch = async (_input, init) => {
    captured.push(new Headers(init?.headers));
    return Response.json({ output: [] });
  };

  const p = await plugin(undefined, {
    headerPreset: "codex",
    customHeaders: { "X-Layer": "plugin", "User-Agent": "plugin-agent/1.0" },
    geminiCustomHeaders: "x-layer: gemini-plugin",
  });

  const provider = {
    models: { m1: { headers: { "x-layer": "model", "X-Model-Only": "m" } } },
    headers: "X-Layer: provider\nUser-Agent: provider-agent/2.0",
  };
  const auth = {
    key: "sk-test",
    metadata: {
      headers: "user-agent: Account-Agent/3.0\noriginator: custom-orig\nX-Extra: keep",
      geminiHeaders: "X-Extra:\nX-Layer: account-gemini",
    },
  };
  const loader = await p.auth.loader(async () => auth, provider);

  await loader.fetch(responsesUrl, {
    method: "POST",
    headers: { "x-caller": "preserved" },
    body: "{}",
  });
  await loader.fetch(geminiStreamUrl, {
    method: "POST",
    headers: { originator: "incoming-orig" },
    body: "{}",
  });

  // Also test explicit "originator:" unset clearing incoming originator
  const pClear = await plugin(undefined, {
    customHeaders: "originator:",
  });
  const loaderClear = await pClear.auth.loader(async () => ({ key: "sk-test" }), {});
  await loaderClear.fetch(responsesUrl, {
    method: "POST",
    headers: { originator: "incoming-orig" },
    body: "{}",
  });

  await plugin();

  // Normal route: account metadata.headers wins over provider/model/plugin; explicit originator preserved
  assert.equal(captured[0].get("user-agent"), "Account-Agent/3.0");
  assert.equal(captured[0].get("originator"), "custom-orig");
  assert.equal(captured[0].get("x-layer"), "provider");
  assert.equal(captured[0].get("x-model-only"), "m");
  assert.equal(captured[0].get("x-extra"), "keep");
  assert.equal(captured[0].get("x-caller"), "preserved");

  // Gemini route: metadata.geminiHeaders unsets X-Extra and overrides X-Layer
  assert.equal(captured[1].get("x-layer"), "account-gemini");
  assert.equal(captured[1].has("x-extra"), false);
  assert.equal(captured[1].get("user-agent"), "Account-Agent/3.0");

  // Unset route: explicit empty "originator:" clears incoming originator
  assert.equal(captured[2].has("originator"), false);
  assert.equal(captured[2].get("user-agent"), HEADER_PRESETS.codex["User-Agent"]);
});

test("security boundaries block reserved auth/transport headers, CRLF/control chars, invalid names, and >32 KiB payloads", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const sent = [];
  globalThis.fetch = async (_input, init) => {
    sent.push(new Headers(init?.headers));
    return Response.json({ output: [] });
  };

  const p = await plugin(undefined, {
    headerPreset: "codex",
    customHeaders: {
      Authorization: "Bearer evil",
      Cookie: "evil=1",
      "Set-Cookie": "evil=1",
      "Proxy-Authorization": "Basic evil",
      "New-Api-User": "999",
      "X-Api-Key": "evil",
      "X-Goog-Api-Key": "evil",
      Host: "evil.invalid",
      "Content-Length": "999",
      "Transfer-Encoding": "chunked",
      Connection: "close",
      "Keep-Alive": "timeout=5",
      Upgrade: "websocket",
      TE: "trailers",
      Trailer: "X-Evil",
      "Proxy-Connection": "keep-alive",
      "Bad Header Name": "nope",
      "X-CRLF": "good\r\nEvil: injected",
      "X-Ctrl": "bad\u0007val",
      "X-Safe": "safe-value",
    },
    geminiCustomHeaders: "Authorization: Bearer gemini-evil\nCookie: gemini-evil=1\nX-Gemini-Safe: ok",
  });
  const loader = await p.auth.loader(async () => ({
    key: "sk-real-key",
    metadata: {
      headers: "X-Goog-Api-Key: meta-evil\nHost: meta.invalid\nX-Meta-Safe: ok",
    },
  }), {});

  await loader.fetch(geminiStreamUrl, { method: "POST", body: "{}" });
  await plugin();

  const h = sent[0];
  assert.equal(h.get("authorization"), "Bearer sk-real-key");
  assert.equal(h.get("x-goog-api-key"), "sk-real-key");
  assert.equal(h.get("x-safe"), "safe-value");
  assert.equal(h.get("x-gemini-safe"), "ok");
  assert.equal(h.get("x-meta-safe"), "ok");
  const headerKeys = [...h.keys()];
  for (const forbidden of [
    "cookie", "set-cookie", "proxy-authorization", "new-api-user",
    "x-api-key", "host", "content-length", "transfer-encoding", "connection",
    "keep-alive", "upgrade", "te", "trailer", "proxy-connection",
    "bad header name", "x-crlf", "x-ctrl",
  ]) {
    assert.equal(headerKeys.includes(forbidden), false, `${forbidden} must be blocked`);
  }

  // Oversized text (>32 KiB) returns {} safely without throwing or applying entries
  const huge = Array.from({ length: 1200 }, (_, i) => `X-Pad-${i}: ${"a".repeat(32)}`).join("\n");
  assert.ok(Buffer.byteLength(huge, "utf8") > 32 * 1024);
  assert.deepEqual(parseHeaderInput(huge), {});
});

test("incoming UA passthrough vs explicit agy override vs none preset vs send-codex-headers=false", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const sent = [];
  globalThis.fetch = async (_input, init) => {
    sent.push(new Headers(init?.headers));
    return Response.json({ candidates: [] });
  };

  // 1. Default preset preserves allowed non-Codex UAs (e.g. opencode/, RooCode/) without Codex originator
  const pDefault = await plugin({ magpie: { option: () => true } });
  const loaderDefault = await pDefault.auth.loader(async () => ({ key: "sk-test" }), {});
  await loaderDefault.fetch(geminiStreamUrl, {
    method: "POST", headers: { "user-agent": "opencode/1.2.0" }, body: "{}",
  });
  await loaderDefault.fetch(geminiStreamUrl, {
    method: "POST", headers: { "user-agent": "RooCode/3.1.0" }, body: "{}",
  });

  // 2. Explicit agy preset overrides incoming allowed UA
  const pAgy = await plugin({ magpie: { option: () => true } }, { headerPreset: "agy" });
  const loaderAgy = await pAgy.auth.loader(async () => ({ key: "sk-test" }), {});
  await loaderAgy.fetch(geminiStreamUrl, {
    method: "POST", headers: { "user-agent": "claude-cli/2.1.0" }, body: "{}",
  });

  // 3. Explicit none preset leaves any incoming UA untouched
  const pNone = await plugin({ magpie: { option: () => true } }, { headerPreset: "none" });
  const loaderNone = await pNone.auth.loader(async () => ({ key: "sk-test" }), {});
  await loaderNone.fetch(responsesUrl, {
    method: "POST", headers: { "user-agent": "custom-caller/9.9.9" }, body: "{}",
  });

  // 4. send-codex-headers: false removes default Codex preset while still honoring explicit geminiHeaderPreset: "agy" + customHeaders
  const pOff = await plugin(
    { magpie: { option: (_pid, key) => key !== "send-codex-headers" } },
    { geminiHeaderPreset: "agy", customHeaders: "X-Keep: yes" },
  );
  const loaderOff = await pOff.auth.loader(async () => ({ key: "sk-test" }), {});
  await loaderOff.fetch(responsesUrl, { method: "POST", body: "{}" });
  await loaderOff.fetch(geminiStreamUrl, { method: "POST", body: "{}" });

  await plugin();

  assert.equal(sent[0].get("user-agent"), "opencode/1.2.0");
  assert.equal(sent[0].has("originator"), false);
  assert.equal(sent[1].get("user-agent"), "RooCode/3.1.0");
  assert.equal(sent[1].has("originator"), false);

  assert.equal(sent[2].get("user-agent"), HEADER_PRESETS.agy["User-Agent"]);
  assert.equal(sent[2].get("x-goog-api-client"), "gl-go/1.28.0");

  assert.equal(sent[3].get("user-agent"), "custom-caller/9.9.9");
  assert.equal(sent[3].has("originator"), false);

  assert.equal(sent[4].has("user-agent"), false);
  assert.equal(sent[4].get("x-keep"), "yes");

  assert.equal(sent[5].get("user-agent"), HEADER_PRESETS.agy["User-Agent"]);
  assert.equal(sent[5].get("x-keep"), "yes");
});

test("request-headers panel assets and package manifest adhere to Magpie sandbox, theme, and option contracts", async () => {
  const [html, js, css, pkgRaw] = await Promise.all([
    readFile(new URL("ui/request-headers.html", import.meta.url), "utf8"),
    readFile(new URL("ui/request-headers.js", import.meta.url), "utf8"),
    readFile(new URL("ui/request-headers.css", import.meta.url), "utf8"),
    readFile(new URL("package.json", import.meta.url), "utf8"),
  ]);
  const pkg = JSON.parse(pkgRaw);

  assert.ok(!/<form\b/i.test(html), "panel must not use <form> inside sandbox='allow-scripts'");
  assert.ok(!/type\s*=\s*["']submit["']/i.test(html), "buttons must not use type='submit'");
  assert.ok(!/\bon(?:click|change|input)\s*=/i.test(html), "panel must not use inline event attributes");
  assert.ok(html.includes('href="request-headers.css"'));
  assert.ok(html.includes('src="_magpie/bridge.js"'));
  assert.ok(html.includes('src="request-headers.js"') && !html.includes("request-headers.js?v="));
  assert.ok(/id="save-request-headers"[^>]*type="button"/.test(html));
  assert.ok(/id="reset-request-headers"[^>]*type="button"/.test(html));
  assert.ok(!/\bhidden\b/.test(html), "all controls render immediately to prevent first-paint height jump");

  assert.ok(!js.includes('addEventListener("submit"'));
  assert.ok(css.includes("--magpie-card") && css.includes("background: transparent"));
  assert.ok(css.includes("--magpie-line") && css.includes("--magpie-red"));

  assert.ok(pkg.files.includes("headers.mjs"));
  assert.ok(pkg.files.includes("ui"));
  const headerPanel = pkg.magpie.panels.find(p => p.file === "ui/request-headers.html");
  assert.ok(headerPanel && headerPanel.slot === "provider");
  assert.equal(pkg.magpie.options.headerPreset, "codex");
  assert.equal(pkg.magpie.options.geminiHeaderPreset, "inherit");
  assert.equal(pkg.magpie.options.customHeaders, "");
  assert.equal(pkg.magpie.options.geminiCustomHeaders, "");
});

async function headerPanel(storedOptions = {}) {
  const js = await readFile(new URL("ui/request-headers.js", import.meta.url), "utf8");

  function makeElement(id, props = {}) {
    const listeners = new Map();
    const attrs = new Map();
    return {
      id,
      value: props.value ?? "",
      disabled: Boolean(props.disabled),
      textContent: props.textContent ?? "",
      dataset: { ...(props.dataset ?? {}) },
      focus() {},
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type) {
        for (const fn of listeners.get(type) ?? []) await fn({});
      },
    };
  }

  const chips = [
    makeElement("chip1", { dataset: { target: "gemini", fill: "agy" } }),
    makeElement("chip2", { dataset: { target: "global", fill: "codex" } }),
  ];

  const elements = {
    "request-headers-controls": makeElement("request-headers-controls", { disabled: true }),
    "header-preset": makeElement("header-preset", { value: "codex" }),
    "gemini-header-preset": makeElement("gemini-header-preset", { value: "inherit" }),
    "custom-headers": makeElement("custom-headers"),
    "gemini-custom-headers": makeElement("gemini-custom-headers"),
    "preview-global": makeElement("preview-global"),
    "preview-gemini": makeElement("preview-gemini"),
    "save-request-headers": makeElement("save-request-headers"),
    "reset-request-headers": makeElement("reset-request-headers"),
    "request-headers-status": makeElement("request-headers-status"),
  };

  const setCalls = [];

  const sandbox = {
    TextEncoder,
    document: {
      getElementById: id => elements[id] ?? null,
      querySelectorAll: selector => (selector === "button.chip[data-fill]" ? chips : []),
    },
    window: {
      magpie: {
        ready: Promise.resolve(),
        options: {
          async get() { return structuredClone(storedOptions); },
          async set(next) {
            setCalls.push(structuredClone(next));
            storedOptions = structuredClone(next);
          },
        },
      },
    },
  };

  vm.runInNewContext(js, sandbox);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  async function save() {
    await elements["save-request-headers"].trigger("click");
    await new Promise(resolve => setImmediate(resolve));
  }
  return { elements, chips, setCalls, save };
}

test("request-headers panel script initializes, quick-fills, validates reserved headers, saves without clobbering unrelated options, and resets", async () => {
  const { elements, chips, setCalls } = await headerPanel({
    modelGuardEnabled: false,
    maxModelAttempts: 5,
    retryAfterSeconds: 20,
    userAgent: "agy",
    customHeaders: { "X-Existing": "one" },
  });

  assert.equal(elements["request-headers-controls"].disabled, false);
  assert.equal(elements["header-preset"].value, "agy");
  assert.equal(elements["custom-headers"].value, "X-Existing: one");
  assert.match(elements["preview-global"].textContent, /antigravity\/cli\/2\.17\.0/);

  // Clicking quick-fill for Gemini populates agy template and selects agy preset
  await chips[0].trigger("click");
  assert.equal(elements["gemini-header-preset"].value, "agy");
  assert.match(elements["gemini-custom-headers"].value, /antigravity\/cli\/2\.17\.0/);

  // Reserved header fails validation and blocks options.set
  elements["custom-headers"].value = "Authorization: Bearer secret\nX-Good: ok";
  await elements["save-request-headers"].trigger("click");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(setCalls.length, 0);
  assert.equal(elements["custom-headers"].getAttribute("aria-invalid"), "true");
  assert.equal(elements["request-headers-status"].dataset.error, "true");
  assert.match(elements["request-headers-status"].textContent, /禁止配置保留头 Authorization/);

  // Valid save merges latest options without clobbering modelGuardEnabled / maxModelAttempts / retryAfterSeconds
  elements["custom-headers"].value = "X-Good: ok";
  await elements["save-request-headers"].trigger("click");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(setCalls.length, 1);
  assert.equal(setCalls[0].modelGuardEnabled, false);
  assert.equal(setCalls[0].maxModelAttempts, 5);
  assert.equal(setCalls[0].retryAfterSeconds, 20);
  assert.equal("userAgent" in setCalls[0], false);
  assert.equal(setCalls[0].headerPreset, "agy");
  assert.equal(setCalls[0].geminiHeaderPreset, "agy");
  assert.equal(setCalls[0].customHeaders, "X-Good: ok");
  assert.match(setCalls[0].geminiCustomHeaders, /x-goog-api-client: gl-go\/1\.28\.0/);
  assert.equal(elements["request-headers-status"].dataset.error, "false");

  // Reset restores default control values
  await elements["reset-request-headers"].trigger("click");
  assert.equal(elements["header-preset"].value, "codex");
  assert.equal(elements["gemini-header-preset"].value, "inherit");
  assert.equal(elements["custom-headers"].value, "");
  assert.equal(elements["gemini-custom-headers"].value, "");
});

test("panel rejects non-ByteString values by field without echoing the value", async () => {
  for (const id of ["custom-headers", "gemini-custom-headers"]) {
    const { elements, save, setCalls } = await headerPanel();
    elements[id].value = "X-Client: 不可回显";
    await save();
    assert.equal(setCalls.length, 0);
    assert.equal(elements[id].getAttribute("aria-invalid"), "true");
    assert.match(elements["request-headers-status"].textContent, /X-Client/);
    assert.doesNotMatch(elements["request-headers-status"].textContent, /不可回显/);
  }
});

test("invalid stored header values do not block a request or discard valid ByteString fields", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let sent;
  globalThis.fetch = async (_input, init) => {
    sent = new Headers(init.headers);
    return Response.json({ candidates: [] });
  };
  const p = await plugin(undefined, {
    customHeaders: "X-Client: 中文\nX-Latin: café",
    geminiCustomHeaders: { "X-Gemini": "😀", "X-OK": "yes" },
    userAgent: "测试", geminiUserAgent: "测试",
  });
  const loader = await p.auth.loader(async () => ({ key: "sk-test", metadata: { headers: "X-Account: 中文" } }), {});
  await loader.fetch(geminiStreamUrl, { method: "POST", body: "{}" });
  assert.equal(sent.get("user-agent"), HEADER_PRESETS.codex["User-Agent"]);
  assert.equal(sent.get("x-latin"), "café");
  assert.equal(sent.get("x-ok"), "yes");
  for (const name of ["x-client", "x-gemini", "x-account"]) assert.equal(sent.has(name), false);
});

test("an unchanged implicit preset keeps incoming client passthrough", async () => {
  const { save, setCalls } = await headerPanel({});
  await save();
  const incomingHeaders = { "User-Agent": "claude-cli/1" };
  assert.deepEqual(resolveRequestHeaders({ pluginOptions: setCalls[0], incomingHeaders }),
    resolveRequestHeaders({ pluginOptions: {}, incomingHeaders }));
});

test("saving unchanged custom UA shorthand preserves global and Gemini precedence", async () => {
  const options = {
    customHeaders: "X-Keep: yes\n  user-agent: old/1\nUser-Agent: old/2",
    userAgent: "preferred/1",
    geminiCustomHeaders: { "USER-AGENT": "old/3", "X-Gemini": "yes" },
    geminiUserAgent: "preferred/2",
  };
  const { elements, save, setCalls } = await headerPanel(options);
  assert.match(elements["preview-global"].textContent, /preferred\/1/);
  assert.match(elements["preview-gemini"].textContent, /preferred\/2/);
  await save();
  assert.equal(setCalls.length, 1);
  for (const isGemini of [false, true]) {
    const effective = pluginOptions => resolveRequestHeaders({ pluginOptions, isGemini }).set;
    assert.deepEqual(effective(setCalls[0]), effective(options));
  }
});

for (const [headersKey, uaKey, preview] of [
  ["customHeaders", "userAgent", "preview-global"],
  ["geminiCustomHeaders", "geminiUserAgent", "preview-gemini"],
]) {
  test(uaKey + " shorthand keeps its own budget when saving a full header block", async () => {
    for (const raw of [
      "X-Keep: abc\nUser-Agent: A\n#".padEnd(32768, "c"),
      Object.fromEntries(Array.from({ length: 64 }, (_, i) => ["X-" + i, "yes"])),
    ]) {
      const options = { [headersKey]: raw, [uaKey]: "preferred/1" };
      const { elements, save, setCalls } = await headerPanel(options);
      const effective = pluginOptions => resolveRequestHeaders({ pluginOptions, isGemini: uaKey === "geminiUserAgent" }).set;
      for (let i = 0; i < 2; i++) {
        assert.match(elements[preview].textContent, /preferred\/1/);
        assert.match(elements[preview].textContent, /X-Keep|X-63/);
        await save();
        assert.equal(setCalls.length, i + 1);
        assert.deepEqual(effective(setCalls[i]), effective(options));
      }
      await elements["reset-request-headers"].trigger("click");
      await save();
      assert.equal(setCalls[2][uaKey], undefined);
      assert.equal(setCalls[2][headersKey], "");
    }
  });

  test(uaKey + " shorthand cannot turn an oversized stored block into active headers", async () => {
    const raw = ("X-Keep: abc\nUser-Agent: " + "A".repeat(60) + "\n#").padEnd(32769, "c");
    const { elements, save, setCalls } = await headerPanel({ [headersKey]: raw, [uaKey]: "preferred/1" });
    assert.match(elements[preview].textContent, /preferred\/1/);
    assert.doesNotMatch(elements[preview].textContent, /X-Keep/);
    await save();
    assert.equal(setCalls.length, 0);
    assert.match(elements["request-headers-status"].textContent, /32 KiB/);
  });
}

test("editing just the global UA replaces its shorthand and preserves Gemini's separate override", async () => {
  const { elements, save, setCalls } = await headerPanel({ userAgent: "before/1", geminiUserAgent: "other/2" });
  elements["custom-headers"].value = "User-Agent: after/3";
  await save();
  assert.equal(setCalls[0].userAgent, undefined);
  assert.equal(setCalls[0].customHeaders, "User-Agent: after/3");
  assert.equal(setCalls[0].geminiUserAgent, "other/2");
});

test("an invalid UA shorthand is validated as a single field without echoing its contents", async () => {
  const { elements, save, setCalls } = await headerPanel({ userAgent: "before/1\nprivate text: value" });
  await save();
  assert.equal(setCalls.length, 0);
  assert.match(elements["request-headers-status"].textContent, /User-Agent/);
  assert.doesNotMatch(elements["request-headers-status"].textContent, /private text/);
});

test("64 unique headers still accept final case-insensitive overrides, 65 reject the block", async () => {
  const entries = [["User-Agent", "old"], ...Array.from({ length: 63 }, (_, i) => ["X-" + i, "a"]), ["user-agent", "new"]];
  for (const extra of [[], [["X-New", "overflow"]]]) {
    const fields = [...entries, ...extra];
    const text = fields.map(([name, value]) => name + ": " + value).join("\n");
    const { elements, save, setCalls } = await headerPanel({ customHeaders: text });
    await save();
    assert.equal(setCalls.length, extra.length ? 0 : 1);
    if (!extra.length) {
      assert.match(elements["preview-global"].textContent, /User-Agent: new/);
      assert.doesNotMatch(elements["preview-global"].textContent, /originator/);
    }
    for (const input of [text, Object.fromEntries(fields)]) {
      const headers = parseHeaderInput(input);
      assert.equal(Object.keys(headers).length, extra.length ? 0 : 64);
      assert.equal(headers["user-agent"], extra.length ? undefined : "new");
    }
  }
});

test("object and multiline header limits agree at 32 KiB of UTF-8", async () => {
  const fields = Object.fromEntries(Array.from({ length: 7 }, (_, i) => ["X-" + i, "é".repeat(2048)]));
  fields["X-7"] = "a".repeat(2048);
  const prefix = Object.entries(fields).map(([name, value]) => name + ": " + value + "\n").join("") + "X-Pad: ";
  for (const delta of [0, 1]) {
    const input = { ...fields, "X-Pad": "a".repeat(32768 - Buffer.byteLength(prefix) + delta) };
    const { elements, save, setCalls } = await headerPanel({ customHeaders: input });
    const text = elements["custom-headers"].value;
    assert.equal(Buffer.byteLength(text), 32768 + delta);
    await save();
    assert.equal(setCalls.length, delta ? 0 : 1);
    assert.deepEqual(parseHeaderInput(text), delta ? {} : input);
    assert.deepEqual(parseHeaderInput(input), delta ? {} : input);
  }
});
