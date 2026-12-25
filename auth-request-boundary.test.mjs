import test from "node:test";
import assert from "node:assert/strict";
import plugin, { _internal } from "./index.mjs";

const url = "https://example.test/v1/responses";
const auth = { type: "api", key: "synthetic-model-key", metadata: {
  githubCookieMode: "configure", githubCookie: "user_session=synthetic-github-cookie; logged_in=yes",
  cookie: "session=synthetic-site-cookie", accessToken: "synthetic-access-token", userId: "123",
} };

test("login cookies and site token never enter model requests during inline replay", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (input, init) => { calls.push({input, init}); return Response.json({ output: [] }); };
  for (const enabled of [false, true]) {
    const p = await plugin({ magpie: { option: (_pid, key) => key === "portable-responses" ? enabled : false } });
    const loader = await p.auth.loader(async () => auth, {});
    const body = JSON.stringify({ input: [{ type: "message", id: "msg_resource_a", role: "assistant", content: [
      { type: "output_text", text: "Synthetic response", annotations: [], logprobs: [] },
    ] }] });
    await loader.fetch(url, { method: "POST", body });
    const sent = calls.at(-1).init;
    const headers = new Headers(sent.headers);
    assert.equal(headers.get("authorization"), "Bearer synthetic-model-key");
    assert.equal(headers.has("cookie"), false);
    const wire = JSON.stringify({ headers: [...headers], body: sent.body });
    for (const privateValue of ["synthetic-github-cookie", "synthetic-site-cookie", "synthetic-access-token"])
      assert.equal(wire.includes(privateValue), false);
    assert.equal(JSON.parse(sent.body).input[0].id, enabled ? undefined : "msg_resource_a");
    assert.deepEqual(JSON.parse(sent.body).input[0].content, JSON.parse(body).input[0].content);
  }
  assert.equal(calls.length, 2);
});

for (const [label, item] of [
  ["reasoning", {type:"reasoning",id:"rs_resource_a",summary:[],encrypted_content:"synthetic-opaque"}],
  ["compaction", {type:"compaction",id:"cmp_resource_a",encrypted_content:"synthetic-opaque"}],
  ["attachment", {role:"user",content:[{type:"input_file",file_id:"file_resource_a"}]}],
  ["reference", {type:"item_reference",id:"msg_resource_a"}],
]) test(label + " rejection stays explicit and never retrieves or retries private history", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0, sent;
  globalThis.fetch = async (_input, init) => {
    calls++; sent = JSON.parse(init.body);
    return Response.json({ error: { message: "The requested item was created under a different Azure OpenAI resource. [trace_id=synthetic-trace]" } }, { status: 400 });
  };
  const p = await plugin({ magpie: { option: (_pid, key) => key === "portable-responses" } });
  const loader = await p.auth.loader(async () => auth, {});
  const before = { input: [item] };
  const res = await loader.fetch(url, { method: "POST", body: JSON.stringify(before) });
  assert.equal(calls, 1);
  assert.deepEqual(sent, before);
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.equal(data.error.type, "agent_router_resource_mismatch");
  assert.match(data.error.message, /synthetic-trace/);
});

// Synthetic-only credential-boundary checks (GHSA-gw74-q9fc-vrg4 & URL/header/body bounds).
const credentialFixture = {
  username: "fixture-user",
  ["pass" + "word"]: "fixture-credential-material",
};
const fixtureLeak = "fixture-credential-material fixture-site-token fixture-cookie";

async function credentialMock(t, responder) {
  const original = globalThis.fetch;
  const calls = [];
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({ url, init });
    return responder(url, init);
  };
  return calls;
}

for (const keyId of ["", "17"]) {
  test("system-token key read rejects redirects: " + (keyId || "list"), async t => {
    const calls = await credentialMock(t, (_url, init) => {
      if (init.redirect === "error") throw new TypeError("synthetic redirect refused");
      const key = { id: 17, status: 1, key: "fixture-model-key" };
      const response = Response.json({ success: true, data: keyId ? key : [key] });
      Object.defineProperties(response, {
        redirected: { value: true }, url: { value: "https://foreign.invalid/key" },
      });
      return response;
    });
    const p = await plugin();
    const flow = await p.auth.methods[2].authorize({
      site: "org", userId: "42", accessToken: "fixture-site-token", modelKeyId: keyId,
    });
    assert.equal(flow.method, "auto");
    const result = await flow.callback("");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.pathname, keyId ? "/api/token/" + keyId : "/api/token/");
    assert.equal(calls[0].init.redirect, "error");
    assert.equal(result.type, "failed");
    assert.equal("key" in result, false);
    assert.doesNotMatch(JSON.stringify(result), /fixture-site-token|fixture-model-key/);
  });
}

test("GitHub model-key read also rejects a redirect", async t => {
  const calls = await credentialMock(t, (url, init) => {
    if (url.pathname === "/api/oauth/state") return Response.json({ success: true, data: "fixture-state" });
    if (url.pathname === "/api/status") return Response.json({ data: { github_client_id: "fixture-client", server_address: "https://agentrouter.org" } });
    if (url.pathname === "/api/oauth/github") return Response.json({ success: true, data: { id: 42 } });
    assert.equal(url.pathname, "/api/token/");
    if (init.redirect === "error") throw new TypeError("synthetic redirect refused");
    return Response.json({ success: true, data: [{ status: 1, key: "fixture-model-key" }] });
  });
  const p = await plugin();
  const flow = await p.auth.methods[1].authorize({ site: "org", accessToken: "fixture-site-token" });
  const callback = new URL(new URL(flow.url).searchParams.get("redirect_uri"));
  callback.searchParams.set("code", "fixture-code");
  callback.searchParams.set("state", "fixture-state");
  const result = await flow.callback(callback.href);
  assert.equal(calls.filter(c => c.url.pathname === "/api/token/").length, 1);
  assert.equal(calls.at(-1).init.redirect, "error");
  assert.equal(result.type, "failed");
  assert.equal("key" in result, false);
});

test("legacy credential POST rejects automatic redirects", async t => {
  const calls = await credentialMock(t, (_url, init) => {
    if (init.redirect === "error") throw new TypeError("synthetic redirect refused");
    return Response.json({ success: true, data: { checked_in: true } });
  });
  const p = await plugin();
  const result = await p.auth.checkin(async () => ({ metadata: credentialFixture }), {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(result.outcome, "failed");
});

for (const [label, responder, outcome] of [
  ["network exception", () => { throw new Error("network " + fixtureLeak); }, "failed"],
  ["credential rejection", () => Response.json({ success: false, message: "password rejected " + fixtureLeak }), "ineligible"],
  ["other business rejection", () => Response.json({ success: false, message: "refused " + fixtureLeak }), "failed"],
]) test("legacy public errors do not echo private input: " + label, async t => {
  const calls = await credentialMock(t, responder);
  const p = await plugin();
  const result = await p.auth.checkin(async () => ({ metadata: credentialFixture }), {});
  assert.equal(calls.length, 1);
  assert.equal(result.outcome, outcome);
  assert.doesNotMatch(JSON.stringify(result), /fixture-credential-material|fixture-site-token|fixture-cookie/);
});

for (const [label, responder, outcome] of [
  ["confirmed reward", () => Response.json({ success: true, data: { id: 42, checked_in: true } }), "claimed"],
  ["no new reward", () => Response.json({ success: true, data: { id: 42, checked_in: false } }), "done"],
  ["missing login identity", () => Response.json({ success: true, data: { checked_in: true } }), "failed"],
  ["missing reward marker with valid identity", () => Response.json({ success: true, data: { id: 42 } }), "failed"],
  ["missing reward marker", () => Response.json({ success: true, data: {} }), "failed"],
  ["HTML verification", () => new Response("<!doctype html>" + fixtureLeak, { status: 403 }), "failed"],
  ["non-JSON failure", () => new Response(fixtureLeak, { status: 502 }), "failed"],
]) test("legacy classification remains conservative: " + label, async t => {
  const calls = await credentialMock(t, responder);
  const p = await plugin();
  const result = await p.auth.checkin(async () => ({ metadata: credentialFixture }), {});
  assert.equal(calls.length, 1);
  assert.equal(result.outcome, outcome);
  assert.doesNotMatch(JSON.stringify(result), /fixture-credential-material|fixture-site-token|fixture-cookie/);
});

function failedBodyResponse() {
  const response = Response.json({ success: true, data: {} });
  Object.defineProperty(response, "text", { value: async () => { throw new Error(fixtureLeak); } });
  return response;
}

test("legacy response-body errors also return fixed public failures", async t => {
  const calls = await credentialMock(t, failedBodyResponse);
  const p = await plugin();
  const result = await p.auth.checkin(async () => ({ metadata: credentialFixture }), {});
  assert.equal(calls.length, 1);
  assert.equal(result.outcome, "failed");
  assert.doesNotMatch(JSON.stringify(result), /fixture-credential-material|fixture-site-token|fixture-cookie/);
});

const usageAuth = { metadata: {
  accessToken: "fixture-site-token", userId: "42", cookie: "session=fixture-cookie",
} };

for (const [label, responder] of [
  ["network exception", () => { throw new Error(fixtureLeak); }],
  ["business rejection", () => Response.json({ success: false, message: fixtureLeak })],
  ["non-JSON response", () => new Response(fixtureLeak)],
  ["response-body exception", failedBodyResponse],
]) test("usage failures do not echo private input: " + label, async t => {
  const calls = await credentialMock(t, (url, init) => url.pathname === "/api/user/self"
    ? responder(url, init) : Response.json({ success: false }, { status: 503 }));
  const p = await plugin();
  const result = await p.auth.usage(async () => usageAuth, {});
  assert.equal(calls.filter(c => c.url.pathname === "/api/user/self").length, 1);
  assert.equal(calls.every(c => c.init.redirect === "error"), true);
  assert.deepEqual(result.windows, []);
  assert.doesNotMatch(JSON.stringify(result), /fixture-credential-material|fixture-site-token|fixture-cookie/);
});

test("usage account reads refuse redirects rather than trust redirected quota", async t => {
  const calls = await credentialMock(t, (_url, init) => {
    if (init.redirect === "error") throw new TypeError("synthetic redirect refused");
    const response = Response.json({ success: true, data: { quota: 500000, used_quota: 50000 } });
    Object.defineProperties(response, { redirected: { value: true }, url: { value: "https://foreign.invalid/account" } });
    return response;
  });
  const p = await plugin();
  const result = await p.auth.usage(async () => usageAuth, {});
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.pathname, "/api/user/self");
  assert.equal(calls[1].url.pathname, "/api/log/self/stat");
  assert.equal(calls.every(c => c.init.redirect === "error"), true);
  assert.deepEqual(result.windows, []);
  assert.doesNotMatch(JSON.stringify(result), /fixture-site-token|fixture-cookie/);
});

test("model-key spend fallback also refuses redirects", async t => {
  const calls = await credentialMock(t, (_url, init) => {
    if (init.redirect === "error") throw new TypeError("synthetic redirect refused");
    return Response.json({ total_usage: 125 });
  });
  const p = await plugin();
  const result = await p.auth.usage(async () => ({ type: "api", key: "fixture-model-key" }), {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, "/v1/dashboard/billing/usage");
  assert.equal(calls[0].init.redirect, "error");
  assert.deepEqual(result.windows, []);
  assert.doesNotMatch(result.error, /累计消耗/);
});

test("direct confirmed quota still displays balance", async t => {
  const calls = await credentialMock(t, () => Response.json({ success: true, data: { quota: 500000, used_quota: 50000 } }));
  const p = await plugin();
  const result = await p.auth.usage(async () => usageAuth, {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(result.balance, "$1.00");
  assert.equal(result.windows.length, 1);
});

test("direct confirmed spend remains consumption, not remaining balance", async t => {
  const calls = await credentialMock(t, () => Response.json({ total_usage: 125 }));
  const p = await plugin();
  const result = await p.auth.usage(async () => ({ type: "api", key: "fixture-model-key" }), {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, "error");
  assert.deepEqual(result.windows, []);
  assert.match(result.error, /累计消耗 \$1\.25/);
  assert.match(result.error, /剩余额度未知/);
});

test("loader.fetch rejects invalid URLs and embedded credentials before sending requests", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response("ok"); };
  const p = await plugin();
  const loader = await p.auth.loader(async () => ({ type: "api", key: "synthetic-model-key" }), {});
  for (const bad of ["https://user:pass@agentrouter.org/v1/responses", "ftp://agentrouter.org/v1/responses", "not-a-url"]) {
    assert.equal(_internal.isSafeRequestUrl(bad), false);
    const res = await loader.fetch(bad, { method: "POST", body: "{}" });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, "agentrouter_invalid_request_url");
  }
  assert.equal(calls, 0);
  assert.equal(_internal.isURLish("https://user:pass@agentrouter.org"), false);
  assert.equal(_internal.isURLish("https://agentrouter.org?q=1"), false);
});

test("custom headers block reserved auth/transport headers while keeping safe headers", () => {
  const out = _internal.headersOf({}, {
    metadata: {
      headers: [
        "Cookie: evil=1",
        "Authorization: Bearer evil",
        "Proxy-Authorization: Basic evil",
        "New-Api-User: 999",
        "X-Api-Key: evil",
        "X-Goog-Api-Key: evil",
        "Host: evil.invalid",
        "X-Safe-Header: kept",
      ].join("\n"),
    },
  });
  for (const forbidden of ["Cookie", "Authorization", "Proxy-Authorization", "New-Api-User", "X-Api-Key", "X-Goog-Api-Key", "Host"]) {
    assert.equal(Object.hasOwn(out, forbidden), false);
  }
  assert.equal(out["X-Safe-Header"], "kept");
});

test("usage bounds oversized control-plane bodies and still classifies oversized HTML WAF pages", async t => {
  const p = await plugin();
  // Oversized non-HTML JSON (>128 KiB) fails closed without buffering everything into quota.
  const calls1 = await credentialMock(t, () => new Response("{" + "\"pad\":\"" + "x".repeat(150 * 1024) + "\"}", { status: 200 }));
  const r1 = await p.auth.usage(async () => usageAuth, {});
  assert.equal(r1.balance, undefined);
  assert.equal(calls1.length, 2);

  // Oversized HTML WAF page still classifies as blocked.
  await credentialMock(t, (u) => u.pathname === "/api/user/self"
    ? new Response("<!doctype html><html>" + "x".repeat(150 * 1024) + "</html>")
    : Response.json({ success: false }));
  const r2 = await p.auth.usage(async () => usageAuth, {});
  assert.match(r2.error, /滑动验证码拦截/);
});
