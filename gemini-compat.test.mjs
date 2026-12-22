import test from "node:test";
import assert from "node:assert/strict";
import plugin, { _internal } from "./index.mjs";
import { prepareRequest } from "./request.mjs";
import { explainResponse } from "./response.mjs";

const SYNTHETIC_MODELS = [
  { id: "gemini-4-neon", object: "model", owned_by: "custom", supported_endpoint_types: ["gemini", "openai"] },
  { id: "gemini-4-carbon", object: "model", owned_by: "custom", supported_endpoint_types: ["gemini", "openai"] },
  { id: "gpt-6.2-sol", object: "model", owned_by: "custom", supported_endpoint_types: ["openai"] },
  { id: "deepseek-v4.1-flash", object: "model", owned_by: "custom", supported_endpoint_types: ["openai", "anthropic"] },
  { id: "claude-opus-5", object: "model", owned_by: "custom", supported_endpoint_types: ["anthropic"] },
];

test("modelsOf maps Gemini models to @ai-sdk/google v1beta with 1M context, vision, and variants while keeping non-Gemini Responses", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: new Headers(init?.headers) });
    return Response.json({ data: SYNTHETIC_MODELS, success: true });
  };

  const p = await plugin();
  const orgModels = await p.provider.models({}, { auth: { key: "sk-synthetic-model-key" } });
  assert.equal(seen[0].url, "https://agentrouter.org/v1/models");
  assert.equal(seen[0].headers.get("authorization"), "Bearer sk-synthetic-model-key");

  const neon = orgModels["gemini-4-neon"];
  assert.deepEqual(neon.api, { id: "gemini-4-neon", url: "https://agentrouter.org/v1beta", npm: "@ai-sdk/google" });
  assert.equal(neon.responses, undefined);
  assert.equal(neon.also, undefined);
  assert.deepEqual(neon.limit, { context: 1048576, output: 65536 });
  assert.equal(neon.capabilities.reasoning, true);
  assert.equal(neon.capabilities.toolcall, true);
  assert.equal(neon.capabilities.input.image, true);
  assert.equal(neon.capabilities.input.pdf, true);
  assert.deepEqual(Object.keys(neon.variants), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(neon.endpoints, ["gemini", "openai"]);

  const carbon = orgModels["gemini-4-carbon"];
  assert.deepEqual(carbon.api, { id: "gemini-4-carbon", url: "https://agentrouter.org/v1beta", npm: "@ai-sdk/google" });
  assert.equal(carbon.responses, undefined);
  assert.deepEqual(carbon.limit, { context: 1048576, output: 32768 });
  assert.deepEqual(Object.keys(carbon.variants), ["low", "medium", "high"]);

  const gpt = orgModels["gpt-6.2-sol"];
  assert.equal(gpt.responses, true);
  assert.equal(gpt.api, undefined);
  assert.equal(gpt.capabilities.reasoning, true);

  const deepseek = orgModels["deepseek-v4.1-flash"];
  assert.equal(deepseek.responses, true);
  assert.equal(deepseek.api, undefined);

  const claude = orgModels["claude-opus-5"];
  assert.deepEqual(claude.api, { id: "claude-opus-5", url: "https://agentrouter.org/v1", npm: "@ai-sdk/anthropic" });
  assert.equal(claude.responses, undefined);
  assert.equal(claude.capabilities.input.pdf, true);

  const airModels = await p.provider.models({}, {
    auth: { key: "sk-synthetic-model-key", metadata: { site: "air", apiBase: "https://ps.air-outer.com/v1" } },
  });
  assert.equal(seen[1].url, "https://ps.air-outer.com/v1/models");
  assert.equal(airModels["gemini-4-neon"].api.url, "https://ps.air-outer.com/v1beta");

  const customModels = await p.provider.models({}, {
    auth: { key: "sk-synthetic-model-key", metadata: { endpoint: "https://relay.example/sub/" } },
  });
  assert.equal(seen[2].url, "https://relay.example/sub/v1/models");
  assert.equal(customModels["gemini-4-carbon"].api.url, "https://relay.example/sub/v1beta");
});

test("modelsOf honors upstream explicit Gemini token limits and fallback detection rules", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => Response.json({
    data: [
      { id: "gemini-4-neon", context_length: 2000000, max_output_tokens: 16384, supported_endpoint_types: ["GEMINI"] },
      { id: "gemini-future-ultra" },
      { id: "gemini-openai-only", supported_endpoint_types: ["openai"] },
      { id: "gpt-6.2-sol" },
    ],
  });

  const p = await plugin();
  const listed = await p.provider.models({}, { auth: { key: "sk-synthetic-model-key" } });

  assert.deepEqual(listed["gemini-4-neon"].limit, { context: 2000000, output: 16384 });
  assert.equal(listed["gemini-4-neon"].api.npm, "@ai-sdk/google");

  assert.equal(listed["gemini-future-ultra"].api.npm, "@ai-sdk/google");
  assert.deepEqual(listed["gemini-future-ultra"].limit, { context: 1048576, output: 65536 });
  assert.deepEqual(Object.keys(listed["gemini-future-ultra"].variants), ["low", "medium", "high"]);

  assert.equal(listed["gemini-openai-only"].responses, true);
  assert.equal(listed["gemini-openai-only"].api, undefined);

  assert.equal(listed["gpt-6.2-sol"].responses, true);
  assert.equal(listed["gpt-6.2-sol"].api, undefined);

  assert.equal(_internal.isGeminiModel({ id: "gemini-4-neon" }), true);
  assert.equal(_internal.isGeminiModel({ id: "gpt-6.2-sol" }), false);
  assert.equal(_internal.isGeminiModel({ id: "gemini-4-neon", supported_endpoint_types: ["openai"] }), false);
  assert.equal(_internal.toGeminiBase("https://example.test/v1"), "https://example.test/v1beta");
  assert.equal(_internal.toGeminiBase("https://example.test/v1beta/"), "https://example.test/v1beta");
  assert.equal(_internal.toGeminiBase("https://example.test/v1beta/v1"), "https://example.test/v1beta");
  assert.equal(_internal.toGeminiBase("https://example.test/custom"), "https://example.test/custom/v1beta");
  assert.deepEqual(_internal.inspectGeminiUrl("https://example.test/v1/models/google/gemini-2.5-pro:generateContent"), {
    url: "https://example.test/v1beta/models/google/gemini-2.5-pro:generateContent",
    isGemini: true,
  });
});

test("modelsOf handles zero/boolean limits, prototype-key IDs, slash model IDs, /v1beta endpoints, and declared fallback capabilities", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => Response.json({
    data: [
      { id: "gemini-4-neon", context_length: 0, context_window: 2000000, max_output_tokens: 0, max_tokens: 16384, supported_endpoint_types: ["gemini"] },
      { id: "gpt-6.2-sol", context_length: true, context_window: -10, max_output_tokens: "0", max_tokens: 32000, supported_endpoint_types: ["openai"] },
      { id: "custom-openai-model", supported_endpoint_types: ["openai"] },
      { id: "claude-opus-5", supported_endpoint_types: ["anthropic"] },
      { id: "constructor", supported_endpoint_types: ["gemini"] },
      { id: "google/gemini-2.5-pro", supported_endpoint_types: ["gemini"] },
    ],
  });

  const p = await plugin();
  const listed = await p.provider.models({}, {
    auth: { key: "sk-synthetic-model-key", metadata: { endpoint: "https://ps.air-outer.com/v1beta" } },
  });

  assert.deepEqual(listed["gemini-4-neon"].limit, { context: 2000000, output: 16384 });
  assert.equal(listed["gemini-4-neon"].api.url, "https://ps.air-outer.com/v1beta");
  assert.deepEqual(listed["gpt-6.2-sol"].limit, { context: 1050000, output: 32000 });
  assert.equal(listed["gpt-6.2-sol"].capabilities.reasoning, true);
  assert.equal(listed["gpt-6.2-sol"].capabilities.toolcall, true);
  assert.equal(listed["gpt-6.2-sol"].capabilities.attachment, true);
  assert.equal(listed["gpt-6.2-sol"].capabilities.input.image, true);
  assert.deepEqual(Object.keys(listed["gpt-6.2-sol"].variants), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(listed["custom-openai-model"].limit, { context: 300000, output: 128000 });
  assert.deepEqual(listed["custom-openai-model"].capabilities, { reasoning: true, toolcall: true });

  // Anthropic-only model uses @ai-sdk/anthropic
  assert.equal(listed["claude-opus-5"].api.npm, "@ai-sdk/anthropic");
  assert.equal(listed["claude-opus-5"].responses, undefined);
  assert.equal(listed["claude-opus-5"].capabilities.input.pdf, true);

  // Prototype-key model ID does not crash modelsOf and uses safe fallback defaults
  assert.equal(listed.constructor.api.npm, "@ai-sdk/google");
  assert.deepEqual(listed.constructor.limit, { context: 1048576, output: 65536 });
  assert.deepEqual(Object.keys(listed.constructor.variants), ["low", "medium", "high"]);

  // Vendor-prefixed slash model ID stays on Gemini Native route
  assert.equal(listed["google/gemini-2.5-pro"].api.npm, "@ai-sdk/google");
  assert.equal(listed["google/gemini-2.5-pro"].api.url, "https://ps.air-outer.com/v1beta");

  // Fallback declaredModels carry enriched capabilities for plugin-host
  const declared = _internal.declaredModels();
  assert.deepEqual(declared["gpt-6.2-sol"].limit, { context: 1050000, output: 128000 });
  assert.equal(declared["gpt-6.2-sol"].capabilities.input.image, true);
  assert.equal(_internal.isAnthropicOnlyModel({ id: "claude-opus-5", supported_endpoint_types: ["anthropic"] }), true);
  assert.equal(_internal.isAnthropicOnlyModel({ id: "deepseek-v4", supported_endpoint_types: ["openai", "anthropic"] }), false);
});

for (const version of ["v1", "v1beta"]) {
  test("Gemini " + version + " replays the Request body when init.body is null", async t => {
    const p = await plugin({});
    const loader = await p.auth.loader(async () => ({ key: "test-key" }), {});
    const seen = [];
    t.mock.method(globalThis, "fetch", async (input, init) => {
      const wire = new Request(input, init);
      seen.push([wire.redirect, wire.cache, wire.credentials, await wire.text()]);
      return Response.json({ modelVersion: seen.length === 1 ? "other" : "fixture" });
    });
    const body = '{"contents":["原始正文"]}';
    const make = () => new Request("https://example.test/" + version + "/models/fixture:generateContent", {
      method: "POST", redirect: "error", cache: "no-store", credentials: "omit", body,
    });
    await loader.fetch(make(), { body: null });
    await loader.fetch(make(), { redirect: "manual", cache: "reload", body: "override" });
    assert.deepEqual(seen, [["error", "no-store", "omit", body], ["error", "no-store", "omit", body],
      ["manual", "reload", "omit", "override"]]);
  });
}

test("Gemini rewrites preserve the fetch mode and explicit referrer policy", async t => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    seen.push([request.mode, request.referrer, request.referrerPolicy, await request.text()]);
    return Response.json({});
  });
  for (const modelGuardEnabled of [true, false]) {
    const p = await plugin({}, { modelGuardEnabled });
    const loader = await p.auth.loader(async () => ({ key: "test-key" }), {});
    await loader.fetch(new Request("https://example.test/v1/models/m:generateContent", {
      method: "POST", body: "{}", mode: "no-cors", referrer: "https://example.test/from", referrerPolicy: "origin",
    }));
    assert.deepEqual(seen.at(-1), ["no-cors", "https://example.test/from", "origin", "{}"]);
  }
});

test("Gemini direct strings enforce the same UTF-8 byte limit as Request clones", async () => {
  const init = { method: "POST", body: JSON.stringify({ contents: ["字".repeat(11200000)],
    generationConfig: { responseSchema: { maxItems: "2" } } }) };
  const result = await prepareRequest("https://example.test/v1beta/models/m:generateContent", init);
  assert.ok(result === init);
});

test("loader.fetch rewrites /v1 Gemini paths to /v1beta across input forms and preserves non-Gemini routes", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const reqUrl = input instanceof Request ? input.url : String(input);
    const reqHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const reqSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const reqBody = init?.body !== undefined
      ? typeof init.body === "string" ? init.body : await new Response(init.body).text()
      : (input instanceof Request && input.body ? await input.text() : undefined);
    calls.push({ url: reqUrl, headers: reqHeaders, body: reqBody, signal: reqSignal });
    return Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
  };

  const auth = {
    type: "api",
    key: "sk-synthetic-model-key",
    metadata: {
      site: "air",
      apiBase: "https://ps.air-outer.com/v1",
      accessToken: "synthetic-access-token",
      cookie: "session=synthetic-site-cookie",
      githubCookieMode: "configure",
      githubCookie: "user_session=synthetic-github-cookie; logged_in=yes",
    },
  };

  const p = await plugin({ magpie: { option: () => true } });
  const loader = await p.auth.loader(async () => auth, {});

  const geminiPayload = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: "hi" }, { thoughtSignature: "opaque-sig" }] }],
    generationConfig: { thinkingConfig: { thinkingLevel: "xhigh" } },
  });

  // 1. string URL with /v1 -> /v1beta + ?alt=sse
  await loader.fetch("https://ps.air-outer.com/v1/models/gemini-4-neon:streamGenerateContent?alt=sse", {
    method: "POST",
    body: geminiPayload,
  });
  // 2. string URL with /v1/models/...:generateContent
  await loader.fetch("https://agentrouter.org/v1/models/gemini-4-neon:generateContent", {
    method: "POST",
    body: geminiPayload,
  });
  // 3. string URL with /v1/v1beta/models/...
  await loader.fetch("https://ps.air-outer.com/v1/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse", {
    method: "POST",
    body: geminiPayload,
  });
  // 4. subpath /proxy/v1/models/...
  await loader.fetch("https://relay.example/proxy/v1/models/gemini-4-neon:generateContent", {
    method: "POST",
    body: geminiPayload,
  });
  // 5. URL object on /v1 -> /v1beta + ?alt=sse, and URL object already on /v1beta
  await loader.fetch(new URL("https://ps.air-outer.com/v1/models/gemini-4-neon:streamGenerateContent?alt=sse"), {
    method: "POST",
    body: geminiPayload,
  });
  await loader.fetch(new URL("https://ps.air-outer.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse"), {
    method: "POST",
    body: geminiPayload,
  });
  // 6. Request object with Request.body, no init.body, and AbortSignal preserved
  const reqAbort = new AbortController();
  await loader.fetch(new Request("https://ps.air-outer.com/v1/models/gemini-4-neon:generateContent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: geminiPayload,
    signal: reqAbort.signal,
  }));
  // 7. Request object with init.body override
  await loader.fetch(new Request("https://ps.air-outer.com/v1/models/gemini-4-carbon:streamGenerateContent?alt=sse", {
    method: "POST",
  }), { body: geminiPayload });
  // 8. Vendor-prefixed slash model ID URL
  await loader.fetch("https://ps.air-outer.com/v1/models/google/gemini-2.5-pro:streamGenerateContent?alt=sse", {
    method: "POST",
    body: geminiPayload,
  });
  // 9. Non-Gemini routes stay untouched and do not receive x-goog-api-key
  await loader.fetch("https://agentrouter.org/v1/models", { method: "GET" });
  await loader.fetch("https://agentrouter.org/v1/responses", {
    method: "POST",
    body: JSON.stringify({ input: "hello" }),
  });
  await loader.fetch("https://agentrouter.org/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
  });

  const expectedGeminiUrls = [
    "https://ps.air-outer.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    "https://agentrouter.org/v1beta/models/gemini-4-neon:generateContent",
    "https://ps.air-outer.com/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse",
    "https://relay.example/proxy/v1beta/models/gemini-4-neon:generateContent",
    "https://ps.air-outer.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    "https://ps.air-outer.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    "https://ps.air-outer.com/v1beta/models/gemini-4-neon:generateContent",
    "https://ps.air-outer.com/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse",
    "https://ps.air-outer.com/v1beta/models/google/gemini-2.5-pro:streamGenerateContent?alt=sse",
  ];

  for (let i = 0; i < expectedGeminiUrls.length; i++) {
    const c = calls[i];
    assert.equal(c.url, expectedGeminiUrls[i], `case ${i}`);
    assert.equal(c.headers.get("x-goog-api-key"), "sk-synthetic-model-key");
    assert.equal(c.headers.get("authorization"), "Bearer sk-synthetic-model-key");
    assert.equal(c.headers.get("user-agent"), "codex_cli_rs/0.101.0");
    assert.equal(c.headers.has("cookie"), false);
    assert.equal(c.body, geminiPayload);
    const wire = JSON.stringify({ url: c.url, headers: [...c.headers], body: c.body });
    for (const secret of ["synthetic-access-token", "synthetic-site-cookie", "synthetic-github-cookie"]) {
      assert.equal(wire.includes(secret), false);
    }
  }

  assert.equal(calls[6].signal.aborted, false);
  reqAbort.abort("cancel-test");
  assert.equal(calls[6].signal.aborted, true);
  assert.equal(calls[6].signal.reason, "cancel-test");

  assert.equal(calls[9].url, "https://agentrouter.org/v1/models");
  assert.equal(calls[9].headers.has("x-goog-api-key"), false);
  assert.equal(calls[10].url, "https://agentrouter.org/v1/responses");
  assert.equal(calls[10].headers.has("x-goog-api-key"), false);
  assert.equal(calls[11].url, "https://agentrouter.org/v1/chat/completions");
  assert.equal(calls[11].headers.has("x-goog-api-key"), false);
});

test("send-codex-headers toggle, active textFilter isolation, and missing key guard on Gemini paths", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  let lastHeaders;
  globalThis.fetch = async (_input, init) => {
    calls++;
    lastHeaders = new Headers(init?.headers);
    return Response.json({ candidates: [] });
  };

  // Off send-codex-headers removes Codex User-Agent while keeping x-goog-api-key and Bearer
  const pNoCodex = await plugin({ magpie: { option: (_pid, key) => key !== "send-codex-headers" } });
  const loaderNoCodex = await pNoCodex.auth.loader(async () => ({ key: "sk-synthetic-model-key" }), {});
  await loaderNoCodex.fetch("https://agentrouter.org/v1/models/gemini-4-neon:generateContent", {
    method: "POST",
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
  });
  assert.equal(calls, 1);
  assert.equal(lastHeaders.has("user-agent"), false);
  assert.equal(lastHeaders.get("x-goog-api-key"), "sk-synthetic-model-key");
  assert.equal(lastHeaders.get("authorization"), "Bearer sk-synthetic-model-key");

  // prepareRequest leaves Gemini generateContent body untouched even with active textFilter + sessionRepair + portableResponses
  const geminiBody = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: "synthetic-banned-term" }] }],
  });
  const reqInit = { method: "POST", headers: { "content-type": "application/json" }, body: geminiBody };
  const prepared = await prepareRequest(
    "https://agentrouter.org/v1beta/models/gemini-4-neon:generateContent",
    reqInit,
    { portableResponses: true, sessionRepair: true, textFilter: { terms: ["synthetic-banned-term"], caseSensitive: true } },
  );
  assert.equal(prepared, reqInit);

  // Missing/placeholder key rejects locally without hitting upstream
  const missingLoader = await pNoCodex.auth.loader(async () => ({ key: "agentrouter" }), {});
  const missingRes = await missingLoader.fetch("https://agentrouter.org/v1beta/models/gemini-4-neon:generateContent", {
    method: "POST",
    body: geminiBody,
  });
  assert.equal(calls, 1);
  assert.equal(missingRes.status, 400);
  assert.equal((await missingRes.json()).error.code, "agentrouter_missing_api_key");
});

test("prepareRequest sends Gemini schema integer strings as numbers and leaves data keywords alone", async () => {
  const url = "https://agentrouter.org/v1beta/models/group/gemini-4-carbon:streamGenerateContent?alt=sse";
  const source = {
    contents: [{ role: "user", parts: [{ text: "\"maxItems\": \"12\" stays text" }] }],
    tools: [{
      functionDeclarations: [{
        name: "update_steps",
        parameters: {
          type: "OBJECT",
          properties: {
            steps: { type: "ARRAY", maxItems: "12", minItems: "0", items: { type: "OBJECT", properties: { title: { type: "STRING", maxLength: "80" } } } },
            maxItems: { type: "INTEGER", minimum: "1", maximum: "1.5e2", default: "7" },
            mode: { anyOf: [{ type: "STRING", minLength: " 2 " }, { type: "STRING", enum: ["12"] }] },
            loose: { type: "STRING", maxLength: "12px", maximum: "9007199254740993", example: { maxItems: "3" } },
          },
          required: ["steps"],
        },
      }],
    }, {
      function_declarations: [{ name: "pick", parameters_json_schema: { type: "array", max_items: "4", prefixItems: [{ type: "integer", multipleOf: "2" }] } }],
    }],
    generationConfig: { responseSchema: { type: "OBJECT", minProperties: "1", properties: { list: { type: "ARRAY", maxItems: "99999999999999999999" } } } },
  };
  const init = { method: "POST", headers: { "content-type": "application/json", "content-length": "1" }, body: JSON.stringify(source) };
  const prepared = await prepareRequest(url, init, { portableResponses: false });
  assert.notEqual(prepared, init);
  assert.equal(new Headers(prepared.headers).has("content-length"), false);
  const body = JSON.parse(prepared.body);
  const props = body.tools[0].functionDeclarations[0].parameters.properties;
  assert.equal(props.steps.maxItems, 12);
  assert.equal(props.steps.minItems, 0);
  assert.equal(props.steps.items.properties.title.maxLength, 80);
  assert.deepEqual(props.maxItems, { type: "INTEGER", minimum: 1, maximum: 150, default: "7" });
  assert.equal(props.mode.anyOf[0].minLength, 2);
  assert.deepEqual(props.mode.anyOf[1].enum, ["12"]);
  assert.deepEqual(props.loose, source.tools[0].functionDeclarations[0].parameters.properties.loose);
  const pick = body.tools[1].function_declarations[0].parameters_json_schema;
  assert.equal(pick.max_items, 4);
  assert.equal(pick.prefixItems[0].multipleOf, 2);
  assert.equal(body.generationConfig.responseSchema.minProperties, 1);
  assert.equal(body.generationConfig.responseSchema.properties.list.maxItems, "99999999999999999999");
  assert.deepEqual(body.contents, source.contents);

  // Already numeric, or not POST, or not JSON: the init goes on as it came.
  const numeric = { method: "POST", body: JSON.stringify({ tools: [{ functionDeclarations: [{ name: "a", parameters: { type: "ARRAY", maxItems: 12 } }] }] }) };
  assert.equal(await prepareRequest(url, numeric), numeric);
  const get = { method: "GET" };
  assert.equal(await prepareRequest(url, get), get);
  const form = { method: "POST", headers: { "content-type": "text/plain" }, body: init.body };
  assert.equal(await prepareRequest(url, form), form);
  const gzip = { method: "POST", headers: { "content-encoding": "gzip" }, body: init.body };
  assert.equal(await prepareRequest(url, gzip), gzip);

  // A Request body is read from a clone and replaced through init.
  const request = new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: init.body });
  const fromRequest = await prepareRequest(request, {});
  assert.equal(JSON.parse(fromRequest.body).tools[0].functionDeclarations[0].parameters.properties.steps.maxItems, 12);
  assert.equal(request.bodyUsed, false);
});

test("loader.fetch sends Carbon tool schemas with numeric maxItems", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const bodies = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(init?.body);
    return Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
  };
  const p = await plugin({ magpie: { option: () => true } });
  const loader = await p.auth.loader(async () => ({ key: "sk-synthetic-model-key" }), {});
  const payload = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    tools: [{ functionDeclarations: [{ name: "update_steps", parameters: { type: "OBJECT", properties: { steps: { type: "ARRAY", maxItems: "12" } } } }] }],
  });
  const res = await loader.fetch("https://magpie.example/v1beta/models/group/gemini-4-carbon:streamGenerateContent?alt=sse", {
    method: "POST", headers: { "content-type": "application/json" }, body: payload,
  });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(bodies[0]).tools[0].functionDeclarations[0].parameters.properties.steps.maxItems, 12);
});

test("response.mjs passes through valid Gemini JSON/SSE and normalizes Gemini 429 error envelopes conservatively", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  // Normal Gemini JSON & SSE pass through byte-identically
  const okJson = JSON.stringify({ candidates: [{ content: { parts: [{ text: "Hi!" }] } }] });
  const okJsonRes = await explainResponse(new Response(okJson, { headers: { "content-type": "application/json" } }));
  assert.equal(okJsonRes.status, 200);
  assert.equal(await okJsonRes.text(), okJson);

  const okSse = 'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"thinking"}]}}]}\r\n\r\n' +
    'data: {"candidates":[{"content":{"parts":[{"text":"Hello"}]}}]}\r\n\r\n';
  const okSseRes = await explainResponse(new Response(okSse, { headers: { "content-type": "text/event-stream" } }));
  assert.equal(okSseRes.status, 200);
  assert.equal(await okSseRes.text(), okSse);

  // Object and single-element array Gemini 429 envelopes become 429 with configured Retry-After
  const rateErrObj = { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Resource has been exhausted" } };
  for (const [payload, status, ct] of [
    [JSON.stringify(rateErrObj), 429, "application/json"],
    [JSON.stringify([rateErrObj]), 429, "application/json"],
    [JSON.stringify([rateErrObj]), 200, "application/json"],
    [`data: ${JSON.stringify([rateErrObj])}\n\n`, 200, "text/event-stream"],
  ]) {
    const res = await explainResponse(
      new Response(payload, { status, headers: { "content-type": ct } }),
      { retryAfterSeconds: 15 },
    );
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "15");
    const body = await res.json();
    assert.equal(body.error.type, "agent_router_upstream_rate_limit");
    assert.equal(body.error.upstream, "Resource has been exhausted");
  }

  // Upstream Retry-After header takes precedence
  const explicitWait = await explainResponse(
    new Response(JSON.stringify([rateErrObj]), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "42" },
    }),
    { retryAfterSeconds: 15 },
  );
  assert.equal(explicitWait.status, 429);
  assert.equal(explicitWait.headers.get("retry-after"), "42");

  // Business-vetoed Gemini errors are NOT rewritten into transient failures
  for (const [status, biz] of [
    [429, [{ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "You exceeded your current quota" } }]],
    [400, [{ error: { code: 400, status: "INVALID_ARGUMENT", message: "invalid api key" } }]],
  ]) {
    const raw = JSON.stringify(biz);
    const res = await explainResponse(new Response(raw, { status, headers: { "content-type": "application/json" } }));
    assert.equal(res.status, status);
    assert.equal(await res.text(), raw);
  }

  // Empty, multi-element, or non-error arrays stay untouched
  for (const arr of [[], [rateErrObj, rateErrObj], [{ candidates: [] }]]) {
    const raw = JSON.stringify(arr);
    const res = await explainResponse(new Response(raw, { status: 200, headers: { "content-type": "application/json" } }));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), raw);
  }

  // End-to-end single-fetch invariant through loader.fetch
  let upstreamCalls = 0;
  globalThis.fetch = async () => {
    upstreamCalls++;
    return new Response(JSON.stringify([rateErrObj]), { status: 429, headers: { "content-type": "application/json" } });
  };
  const p = await plugin(undefined, { retryAfterSeconds: 12 });
  const loader = await p.auth.loader(async () => ({ key: "sk-synthetic-model-key" }), {});
  const endRes = await loader.fetch("https://agentrouter.org/v1/models/gemini-4-neon:generateContent", {
    method: "POST",
    body: "{}",
  });
  assert.equal(upstreamCalls, 1);
  assert.equal(endRes.status, 429);
  assert.equal(endRes.headers.get("retry-after"), "12");
});
