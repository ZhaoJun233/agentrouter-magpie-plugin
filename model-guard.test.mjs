import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import plugin from "./index.mjs";
import { fetchWithModelGuard } from "./model-guard.mjs";

const encoder = new TextEncoder();
const geminiUrl = "https://agentrouter.org/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse";
const responseUrl = "https://agentrouter.org/v1/responses";
const carbon = "gemini-4-carbon";
const flash = "3.1-flash-lite-05-2026";
const event = (value, name) => `${name ? `event: ${name}\n` : ""}data: ${JSON.stringify(value)}\n\n`;
const sse = (text, headers = {}) => new Response(text, {
  headers: { "content-type": "text/event-stream; charset=utf-8", ...headers },
});

async function load(t, replies, { enabled = true, consumeRequest = false, maxAttempts, pluginOptions = {} } = {}) {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init.headers).forEach((value, name) => headers.set(name, value));
    const call = { input, init, headers, url: input instanceof Request ? input.url : String(input) };
    if (consumeRequest) {
      call.body = init.body != null
        ? await new Response(init.body).text()
        : input instanceof Request ? await input.text() : undefined;
    }
    calls.push(call);
    assert.ok(calls.length <= replies.length, "must not issue more upstream requests than expected");
    const reply = replies[calls.length - 1];
    return typeof reply === "function" ? reply(call) : reply;
  };
  const hooks = await plugin({ magpie: { option: () => undefined } }, {
    modelGuardEnabled: enabled,
    ...(maxAttempts === undefined ? {} : { maxModelAttempts: maxAttempts }),
    ...pluginOptions,
  });
  const loader = await hooks.auth.loader(async () => ({ key: "sk-model-guard-fixture" }), {});
  return { loader, calls, hooks };
}

async function assertMismatch(response, requested = carbon, actual = flash, attempts = 3) {
  assert.equal(response.status, 400, "terminal mismatch must not become a retriable 429/5xx");
  const value = await response.json();
  assert.equal(value.error.code, "agentrouter_model_mismatch");
  assert.equal(value.error.requested_model, requested);
  assert.equal(value.error.actual_model, actual);
  assert.equal(value.error.attempts, attempts);
  assert.equal(value.error.actual_models.length, attempts);
  assert.equal(value.error.retryable, false);
  assert.ok(value.error.message.includes(requested));
  assert.ok(value.error.message.includes(actual));
  assert.equal(response.headers.get("retry-after"), null);
  assert.ok(!JSON.stringify(value).includes("sk-model-guard-fixture"));
  return value;
}

test("model guard is enabled with a three-request default when no plugin options are configured", async t => {
  const { calls } = await load(t, Array.from({ length: 3 }, () => () => Response.json({ modelVersion: flash })));
  const hooks = await plugin();
  const loader = await hooks.auth.loader(async () => ({ key: "sk-model-guard-fixture" }), {});
  await assertMismatch(await loader.fetch(geminiUrl, { method: "POST", body: "{}" }));
  assert.equal(calls.length, 3);
  assert.ok(!hooks.auth.options.some(value => value.key === "model-guard"), "native boolean switch is replaced by the plugin options panel");
});

test("Gemini JSON mismatch is discarded and a matching second response passes byte-for-byte", async t => {
  const first = JSON.stringify({ modelVersion: flash, candidates: [{ content: { parts: [{ text: "DISCARD THIS ANSWER" }] } }] });
  const second = JSON.stringify({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: "保留这个回答 🪶" }] } }] }, null, 2);
  const { loader, calls } = await load(t, [
    () => new Response(first, { headers: { "content-type": "application/json", "x-request-id": "discarded" } }),
    () => new Response(second, { headers: { "content-type": "application/json", "x-request-id": "accepted", etag: "original-entity" } }),
  ], { consumeRequest: true });
  const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "你好" }] }] });
  const response = await loader.fetch(geminiUrl.replace(":streamGenerateContent?alt=sse", ":generateContent"), {
    method: "POST", body, headers: { "content-type": "application/json", "x-session-id": "session-fixture" },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, body);
  assert.equal(calls[1].body, body);
  assert.equal(calls[1].url, calls[0].url);
  assert.deepEqual([...calls[0].headers], [...calls[1].headers]);
  assert.equal(response.headers.get("x-request-id"), "accepted");
  assert.equal(response.headers.get("etag"), "original-entity");
  assert.equal(await response.text(), second);
});

test("five Gemini JSON mismatches stop with both model IDs and no sixth request", async t => {
  const { loader, calls } = await load(t, [
    () => Response.json({ modelVersion: "gemini-4-neon", candidates: [] }),
    ...Array.from({ length: 4 }, () => () => Response.json({ modelVersion: flash, candidates: [] }, { headers: { "retry-after": "50" } })),
  ], { maxAttempts: 5 });
  const value = await assertMismatch(await loader.fetch(geminiUrl, { method: "POST", body: "{}" }), carbon, flash, 5);
  assert.deepEqual(value.error.actual_models, ["gemini-4-neon", flash, flash, flash, flash]);
  assert.equal(calls.length, 5);
});

test("four mismatches followed by a matching fifth response succeed", async t => {
  const accepted = JSON.stringify({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: "fifth attempt accepted" }] } }] });
  const { loader, calls } = await load(t, [
    ...Array.from({ length: 4 }, () => () => Response.json({ modelVersion: flash, candidates: [] })),
    () => new Response(accepted, { headers: { "content-type": "application/json" } }),
  ], { maxAttempts: 5 });
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 5);
  assert.equal(await response.text(), accepted);
});

test("a matching Gemini SSE response retains UTF-8 bytes, comments, CRLF, and headers", async t => {
  const text = ": 心跳 🪶\r\n\r\n" + event({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: "正常文本" }] } }] }).replaceAll("\n", "\r\n") + "data: [DONE]\r\n\r\n";
  const { loader, calls } = await load(t, [() => sse(text, { "x-request-id": "accepted-sse" })]);
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(calls.length, 1);
  assert.equal(response.headers.get("x-request-id"), "accepted-sse");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), encoder.encode(text));
});

test("late Gemini modelVersion rejects the complete first stream before retrying", async t => {
  const discarded = event({ candidates: [{ content: { parts: [{ text: "NEVER EXPOSE THIS" }] } }] }) + event({ modelVersion: flash });
  const accepted = event({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: "correct answer" }] } }] });
  const { loader, calls } = await load(t, [() => sse(discarded), () => sse(accepted)]);
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(calls.length, 2);
  assert.equal(await response.text(), accepted);
});

test("later mismatch cannot escape after earlier matching model metadata", async t => {
  const discarded = event({ modelVersion: carbon }) + event({ candidates: [{ content: { parts: [{ text: "NEVER EXPOSE THIS" }] } }] }) + event({ modelVersion: flash });
  const { loader, calls } = await load(t, [() => sse(discarded), ...Array.from({ length: 4 }, () => () => sse(event({ modelVersion: flash })))], { maxAttempts: 5 });
  await assertMismatch(await loader.fetch(geminiUrl, { method: "POST", body: "{}" }), carbon, flash, 5);
  assert.equal(calls.length, 5);
});

test("matching SSE stays withheld until completion, allowing later model metadata to be checked", async t => {
  let controller;
  const stream = new ReadableStream({ start(value) {
    controller = value;
    value.enqueue(encoder.encode(event({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: "pending answer" }] } }] })));
  } });
  const { loader } = await load(t, [() => new Response(stream, { headers: { "content-type": "text/event-stream" } })]);
  let settled = false;
  const pending = loader.fetch(geminiUrl, { method: "POST", body: "{}" }).then(value => { settled = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  controller.close();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes("pending answer"));
});

test("one-byte SSE chunks preserve split UTF-8 and CRLF while detecting mismatches", async t => {
  const text = ": 注释 🪶\r\n\r\n" + event({ modelVersion: flash }).replaceAll("\n", "\r\n");
  const bytes = encoder.encode(text);
  const makeResponse = () => {
    let offset = 0;
    return new Response(new ReadableStream({ pull(controller) {
      if (offset < bytes.length) controller.enqueue(bytes.slice(offset, ++offset));
      else controller.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  };
  const { loader } = await load(t, Array.from({ length: 5 }, () => makeResponse), { maxAttempts: 5 });
  await assertMismatch(await loader.fetch(geminiUrl, { method: "POST", body: "{}" }), carbon, flash, 5);
});

for (const path of ["/v1/responses", "/v1/chat/completions", "/v1/messages"]) {
  test(`JSON model guard uses request model and retries once: ${path}`, async t => {
    const requested = "gpt-6.1-sol";
    const accepted = JSON.stringify({ model: requested, output: [{ type: "message", content: [{ type: "output_text", text: "kept" }] }] });
    const { loader, calls } = await load(t, [
      () => Response.json({ model: "gpt-6-astra", output: [] }),
      () => new Response(accepted, { headers: { "content-type": "application/json" } }),
    ], { consumeRequest: true });
    const body = JSON.stringify({ model: requested, input: "hello", messages: [{ role: "user", content: "hello" }] });
    const response = await loader.fetch("https://agentrouter.org" + path, { method: "POST", body, headers: { "content-type": "application/json" } });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body, calls[1].body);
    assert.equal(await response.text(), accepted);
  });
}

test("Responses SSE checks nested response.model even when it appears at completion", async t => {
  const requested = "gpt-6.1-sol";
  const first = event({ type: "response.created", response: { model: requested, output: [] } }, "response.created") +
    event({ type: "response.output_text.delta", delta: "discarded" }, "response.output_text.delta") +
    event({ type: "response.completed", response: { model: "gpt-6-astra", output: [{ type: "message", content: [{ type: "output_text", text: "discarded" }] }] } }, "response.completed");
  const accepted = event({ type: "response.created", response: { model: requested, output: [] } }, "response.created") + event({ type: "response.output_text.delta", delta: "accepted" }, "response.output_text.delta");
  const { loader, calls } = await load(t, [() => sse(first), () => sse(accepted)]);
  const response = await loader.fetch(responseUrl, { method: "POST", body: JSON.stringify({ model: requested, input: "hello" }) });
  assert.equal(calls.length, 2);
  assert.equal(await response.text(), accepted);
});

test("Chat SSE top-level model mismatch stops after the fifth response", async t => {
  const requested = "gpt-6.1-sol";
  const actual = "gpt-6-astra";
  const { loader, calls } = await load(t, Array.from({ length: 5 }, (_, index) => () => sse(event({ model: actual, choices: [{ delta: { content: `discarded attempt ${index + 1}` } }] }))), { maxAttempts: 5 });
  await assertMismatch(await loader.fetch("https://agentrouter.org/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: requested, messages: [] }),
  }), requested, actual, 5);
  assert.equal(calls.length, 5);
});

test("UTF-8 byte request bodies provide the requested model and replay identically", async t => {
  const requested = "gpt-6.1-sol";
  const body = encoder.encode(JSON.stringify({ model: requested, input: "你好 🪶" }));
  const { loader, calls } = await load(t, [
    () => Response.json({ model: "gpt-6-astra" }),
    () => Response.json({ model: requested, output: ["accepted"] }),
  ], { consumeRequest: true });
  const response = await loader.fetch(responseUrl, { method: "POST", body, headers: { "content-type": "application/json" } });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, new TextDecoder().decode(body));
  assert.equal(calls[1].body, calls[0].body);
  await response.text();
});

test("Request body is replayable after the first upstream fetch consumes it", async t => {
  const requested = "gpt-6.1-sol";
  const body = JSON.stringify({ model: requested, input: "request-body fixture" });
  const controller = new AbortController();
  const request = new Request(responseUrl, { method: "POST", body, signal: controller.signal, headers: { "content-type": "application/json", "x-request-fixture": "same" } });
  const { loader, calls } = await load(t, [
    () => Response.json({ model: "gpt-6-astra" }),
    () => Response.json({ model: requested, output: ["accepted"] }),
  ], { consumeRequest: true });
  const response = await loader.fetch(request);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, body);
  assert.equal(calls[1].body, body);
  assert.equal(calls[0].headers.get("x-request-fixture"), "same");
  assert.deepEqual([...calls[0].headers], [...calls[1].headers]);
  await response.text();
});

test("normalization accepts models/ and whitespace but does not fuzzy-match model variants", async t => {
  const { loader, calls } = await load(t, [
    () => Response.json({ modelVersion: " models/gemini-4-carbon " }),
    ...Array.from({ length: 5 }, () => () => Response.json({ modelVersion: "gemini-4-carbon-preview" })),
  ], { maxAttempts: 5 });
  const first = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(first.status, 200);
  await first.text();
  const second = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  await assertMismatch(second, carbon, "gemini-4-carbon-preview", 5);
  assert.equal(calls.length, 6);
});

test("model-like strings inside answer text or tool data do not trigger retries", async t => {
  const text = JSON.stringify({ modelVersion: carbon, candidates: [{ content: { parts: [
    { text: JSON.stringify({ modelVersion: flash, model: "wrong" }) },
    { functionCall: { name: "example", args: { model: "wrong", modelVersion: flash } } },
  ] } }] });
  const { loader, calls } = await load(t, [() => new Response(text, { headers: { "content-type": "application/json" } })]);
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(calls.length, 1);
  assert.equal(await response.text(), text);
});

test("missing or malformed returned model metadata passes unchanged without retry", async t => {
  const fixtures = [
    JSON.stringify({ candidates: [{ content: { parts: [{ text: "no reported model" }] } }] }),
    JSON.stringify({ modelVersion: null, candidates: [] }),
    JSON.stringify({ modelVersion: { nested: flash }, candidates: [] }),
    "{not valid JSON",
  ];
  const { loader, calls } = await load(t, fixtures.map(text => () => new Response(text, { headers: { "content-type": "application/json" } })));
  for (const text of fixtures) {
    const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
    assert.equal(await response.text(), text);
  }
  assert.equal(calls.length, fixtures.length);
});

test("upstream HTTP errors retain their business failure and are never mismatch retries", async t => {
  const fixtures = [
    { status: 401, body: { modelVersion: flash, error: { code: "invalid_api_key", message: "invalid API key" } } },
    { status: 403, body: { modelVersion: flash, error: { code: "permission_denied", message: "permission denied" } } },
    { status: 500, body: { modelVersion: flash, error: { code: "server_error", message: "original upstream failed" } } },
  ];
  const { loader, calls } = await load(t, fixtures.map(({ status, body }) => () => Response.json(body, { status })));
  for (const { status, body } of fixtures) {
    const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), body);
  }
  assert.equal(calls.length, fixtures.length);
});

test("HTTP 200 error envelopes with a mismatching model remain errors without a model retry", async t => {
  const body = { modelVersion: flash, error: { code: "invalid_api_key", message: "invalid API key" } };
  const text = JSON.stringify(body);
  const { loader, calls } = await load(t, [() => new Response(text, { headers: { "content-type": "application/json" } })]);
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(calls.length, 1);
  assert.equal(await response.text(), text);
});

test("disabling model guard restores original response and makes only one request", async t => {
  const text = event({ modelVersion: flash, candidates: [{ content: { parts: [{ text: "allowed while disabled" }] } }] });
  const { loader, calls } = await load(t, [() => sse(text)], { enabled: false });
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(calls.length, 1);
  assert.equal(await response.text(), text);
});

test("a network failure is not treated as another model mismatch retry", async t => {
  const failure = new TypeError("fixture network failure");
  const { loader, calls } = await load(t, [
    () => Response.json({ modelVersion: flash }),
    () => { throw failure; },
  ]);
  await assert.rejects(loader.fetch(geminiUrl, { method: "POST", body: "{}" }), error => error === failure);
  assert.equal(calls.length, 2);
});

test("a rate limit after one mismatch stops the retry sequence with the upstream error", async t => {
  const { loader, calls } = await load(t, [
    () => Response.json({ modelVersion: flash }),
    () => Response.json({ error: { code: "rate_limit_exceeded", message: "fixture limited" } }, { status: 429, headers: { "retry-after": "37" } }),
  ]);
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(calls.length, 2);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "37");
  assert.equal((await response.json()).error.type, "agent_router_upstream_rate_limit");
});

test("the exact caller signal is carried by both retry attempts", async t => {
  const controller = new AbortController();
  const { loader, calls } = await load(t, [
    () => Response.json({ modelVersion: flash }),
    () => Response.json({ modelVersion: carbon }),
  ]);
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}", signal: controller.signal });
  assert.equal(calls.length, 2);
  for (const call of calls) assert.equal(call.init.signal, controller.signal);
  await response.text();
});

test("abort after the first response prevents a mismatch retry", async t => {
  const controller = new AbortController();
  const { loader, calls } = await load(t, [() => {
    const bytes = encoder.encode(JSON.stringify({ modelVersion: flash }));
    let sent = false;
    return new Response(new ReadableStream({ pull(value) {
      if (!sent) { sent = true; value.enqueue(bytes); }
      else { value.close(); controller.abort(); }
    } }), { headers: { "content-type": "application/json" } });
  }]);
  await assert.rejects(loader.fetch(geminiUrl, { method: "POST", body: "{}", signal: controller.signal }), error => error.name === "AbortError");
  assert.equal(calls.length, 1);
});

test("Anthropic message_start.message.model mismatches stop after five responses", async t => {
  const requested = "claude-opus-4-6";
  const actual = "claude-haiku-4-5";
  const text = event({ type: "message_start", message: { id: "msg-fixture", type: "message", role: "assistant", model: actual, content: [] } }, "message_start") +
    event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "discarded Anthropic answer" } }, "content_block_delta");
  const { loader, calls } = await load(t, Array.from({ length: 5 }, () => () => sse(text)), { maxAttempts: 5 });
  await assertMismatch(await loader.fetch("https://agentrouter.org/v1/messages", {
    method: "POST", body: JSON.stringify({ model: requested, max_tokens: 100, messages: [{ role: "user", content: "hello" }] }),
  }), requested, actual, 5);
  assert.equal(calls.length, 5);
});

test("SSE uses the last event field, multiline data, CR separators, and final unterminated frame", async t => {
  const wire = model => `: 注释 🪶\revent: error\revent: message\rdata: {\rdata: "modelVersion": "${model}"\rdata: }`;
  const accepted = wire(carbon);
  const { loader, calls } = await load(t, [() => sse(wire(flash)), () => sse(accepted)]);
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(calls.length, 2, "the overwritten event:error must not hide model mismatch");
  assert.equal(await response.text(), accepted);
});

test("a failed Responses payload with error:null preserves its failure without a model retry", async t => {
  const text = JSON.stringify({ id: "resp-failed", status: "failed", model: "gpt-6-astra", error: null, output: [] });
  const { loader, calls } = await load(t, [() => new Response(text, { headers: { "content-type": "application/json" } })]);
  const response = await loader.fetch(responseUrl, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol", input: "hello" }) });
  assert.equal(calls.length, 1);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), text);
});

test("a response stream read failure stops with 400 and exposes no buffered answer", async t => {
  const secret = "UNVERIFIED PARTIAL ANSWER MUST STAY PRIVATE";
  let reads = 0;
  const { loader, calls } = await load(t, [() => new Response(new ReadableStream({ pull(controller) {
    if (reads++ === 0) controller.enqueue(encoder.encode(event({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: secret }] } }] })));
    else controller.error(new Error("fixture stream broke after output"));
  } }), { headers: { "content-type": "text/event-stream" } })]);
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  const text = await response.text();
  assert.equal(response.status, 400);
  assert.equal(JSON.parse(text).error.code, "agentrouter_model_inspection_failed");
  assert.equal(JSON.parse(text).error.retryable, false);
  assert.ok(!text.includes(secret));
  assert.equal(calls.length, 1);
});

test("abort while a response read is stalled cancels immediately without retry", { timeout: 2000 }, async t => {
  const controller = new AbortController();
  let cancelled = false;
  let started;
  const reading = new Promise(resolve => { started = resolve; });
  const { loader, calls } = await load(t, [() => new Response(new ReadableStream({
    pull() { started(); return new Promise(() => {}); },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "text/event-stream" } })]);
  const pending = loader.fetch(geminiUrl, { method: "POST", body: "{}", signal: controller.signal });
  const rejected = assert.rejects(pending, error => error.name === "AbortError");
  await reading;
  controller.abort();
  await rejected;
  assert.equal(cancelled, true);
  assert.equal(calls.length, 1);
});

test("ReadableStream init body is captured once and replayed identically after mismatch", async t => {
  const body = encoder.encode(JSON.stringify({ contents: [{ role: "user", parts: [{ text: "你好 🪶" }] }] }));
  let offset = 0;
  const requestBody = new ReadableStream({ pull(controller) {
    if (offset < body.length) { const end = Math.min(offset + 3, body.length); controller.enqueue(body.slice(offset, end)); offset = end; }
    else controller.close();
  } });
  const { loader, calls } = await load(t, [
    () => Response.json({ modelVersion: flash }),
    () => Response.json({ modelVersion: carbon, candidates: [] }),
  ], { consumeRequest: true });
  const response = await loader.fetch(geminiUrl, { method: "POST", body: requestBody, duplex: "half", headers: { "content-type": "application/json" } });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, new TextDecoder().decode(body));
  assert.equal(calls[1].body, calls[0].body);
  assert.equal(offset, body.length);
  await response.text();
});

test("response byte limit cancels the source and stops without releasing any answer", async t => {
  let cancelled = false;
  const { calls } = await load(t, [() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(event({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: "x".repeat(100) }] } }] }))); },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "text/event-stream" } })]);
  const response = await fetchWithModelGuard(geminiUrl, { method: "POST", body: "{}" }, { maxBytes: 64, timeoutMs: 1000 });
  assert.equal(response.status, 400);
  const value = await response.json();
  assert.equal(value.error.code, "agentrouter_model_inspection_failed");
  assert.equal(value.error.retryable, false);
  assert.equal(cancelled, true);
  assert.equal(calls.length, 1);
});

test("response inspection timeout cancels a stalled source and never retries", { timeout: 2000 }, async t => {
  let cancelled = false;
  const { calls } = await load(t, [() => new Response(new ReadableStream({
    pull() { return new Promise(() => {}); },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "text/event-stream" } })]);
  const response = await fetchWithModelGuard(geminiUrl, { method: "POST", body: "{}" }, { maxBytes: 64, timeoutMs: 20 });
  assert.equal(response.status, 400);
  const value = await response.json();
  assert.equal(value.error.code, "agentrouter_model_inspection_failed");
  assert.equal(value.error.retryable, false);
  assert.equal(cancelled, true);
  assert.equal(calls.length, 1);
});

for (const failureEvent of ["error", "response.failed"]) {
  for (const output of ["answer", "tool"]) {
    test(`mismatching successful metadata and ${output} stay discarded before late ${failureEvent}`, async t => {
      const requested = "gpt-6.1-sol";
      const actual = "gpt-6-astra";
      const privateOutput = "DISCARDED WRONG-MODEL OUTPUT";
      const content = output === "answer"
        ? event({ type: "response.output_text.delta", delta: privateOutput }, "response.output_text.delta")
        : event({ type: "response.output_item.added", item: { type: "function_call", call_id: "call-wrong-model", name: "example", arguments: JSON.stringify({ privateOutput }) } }, "response.output_item.added");
      const failed = failureEvent === "error"
        ? event({ error: { code: "server_error", message: "fixture failure after wrong output" } }, "error")
        : event({ type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "fixture failure after wrong output" } } }, "response.failed");
      const text = event({ type: "response.created", response: { model: actual, output: [] } }, "response.created") + content + failed;
      const { loader, calls } = await load(t, [() => sse(text)]);
      const response = await loader.fetch(responseUrl, { method: "POST", body: JSON.stringify({ model: requested, input: "hello" }) });
      const reply = await response.text();
      assert.equal(response.status, 400);
      const value = JSON.parse(reply);
      assert.equal(value.error.code, "agentrouter_model_mismatch");
      assert.equal(value.error.retryable, false);
      assert.equal(value.error.requested_model, requested);
      assert.equal(value.error.actual_model, actual);
      assert.ok(!reply.includes(privateOutput));
      assert.equal(calls.length, 1, "a late upstream failure must halt without releasing or retrying wrong output");
    });
  }
}

for (const format of ["json", "sse"]) {
  test(`buffered matching ${format} removes transport encoding headers and retains application metadata`, async t => {
    const text = format === "json"
      ? JSON.stringify({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: "已经解压的内容 🪶" }] } }] })
      : event({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: "已经解压的内容 🪶" }] } }] });
    const contentType = format === "json" ? "application/json; charset=utf-8" : "text/event-stream; charset=utf-8";
    const headers = {
      "content-type": contentType,
      "content-encoding": "gzip",
      "content-length": "9876",
      "transfer-encoding": "chunked",
      "x-request-id": "accepted-buffered-fixture",
      "cache-control": "no-cache",
      "etag": "original-entity",
    };
    const { loader, calls } = await load(t, [() => new Response(text, { headers })]);
    const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
    assert.equal(calls.length, 1);
    assert.equal(response.status, 200);
    for (const name of ["content-encoding", "content-length", "transfer-encoding"]) assert.equal(response.headers.get(name), null, name);
    for (const name of ["content-type", "x-request-id", "cache-control", "etag"]) assert.equal(response.headers.get(name), headers[name], name);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), encoder.encode(text));
  });
}

for (const output of ["answer", "tool"]) {
  test(`Responses ${output} before any model metadata is discarded when response.failed reports a wrong model`, async t => {
    const requested = "gpt-6.1-sol";
    const actual = "gpt-6-astra";
    const privateOutput = "WRONG OUTPUT WITH LATE MODEL METADATA";
    const content = output === "answer"
      ? event({ type: "response.output_text.delta", delta: privateOutput }, "response.output_text.delta")
      : event({ type: "response.output_item.added", item: { type: "function_call", call_id: "call-late-model", name: "example", arguments: JSON.stringify({ privateOutput }) } }, "response.output_item.added");
    const failed = event({ type: "response.failed", response: {
      status: "failed", model: actual, error: { code: "server_error", message: "fixture failure reporting actual model late" },
    } }, "response.failed");
    const { loader, calls } = await load(t, [() => sse(content + failed)]);
    const response = await loader.fetch(responseUrl, { method: "POST", body: JSON.stringify({ model: requested, input: "hello" }) });
    const text = await response.text();
    assert.equal(response.status, 400);
    const value = JSON.parse(text);
    assert.equal(value.error.code, "agentrouter_model_mismatch");
    assert.equal(value.error.requested_model, requested);
    assert.equal(value.error.actual_model, actual);
    assert.equal(value.error.retryable, false);
    assert.equal(value.error.upstream_failure, true);
    assert.ok(!text.includes(privateOutput));
    assert.equal(calls.length, 1);
  });
}

test("an error-only Responses SSE event naming a different model preserves the upstream business failure", async t => {
  const text = event({ type: "response.failed", response: {
    status: "failed", model: "gpt-6-astra", error: { code: "invalid_api_key", message: "fixture invalid API key" },
  } }, "response.failed");
  const { loader, calls } = await load(t, [() => sse(text)]);
  const response = await loader.fetch(responseUrl, { method: "POST", body: JSON.stringify({ model: "gpt-6.1-sol", input: "hello" }) });
  assert.equal(calls.length, 1);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), text);
});

for (const protocol of ["gemini", "responses", "chat"]) {
  test(`${protocol} ignores model-like fields in custom named events and accepts later standard metadata`, async t => {
    const requested = protocol === "gemini" ? carbon : "gpt-6.1-sol";
    const custom = event(protocol === "gemini"
      ? { modelVersion: flash, result: "custom tool payload" }
      : { model: "gpt-6-astra", result: "custom tool payload" }, "tool.result");
    const matching = protocol === "gemini"
      ? event({ modelVersion: requested, candidates: [{ content: { parts: [{ text: "accepted" }] } }] })
      : protocol === "responses"
        ? event({ type: "response.created", response: { model: requested, output: [] } }, "response.created") + event({ type: "response.output_text.delta", delta: "accepted" }, "response.output_text.delta")
        : event({ model: requested, choices: [{ delta: { content: "accepted" } }] });
    const text = custom + matching;
    const { loader, calls } = await load(t, [() => sse(text)]);
    const target = protocol === "gemini" ? geminiUrl : protocol === "responses" ? responseUrl : "https://agentrouter.org/v1/chat/completions";
    const response = await loader.fetch(target, { method: "POST", body: JSON.stringify({ model: requested, input: "hello" }) });
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(await response.text(), text);
  });
}

test("compressed non-Gemini request passes through when its requested model is unavailable", async t => {
  const body = gzipSync(JSON.stringify({ model: "gpt-6.1-sol", input: "compressed request" }));
  const text = JSON.stringify({ model: "gpt-6-astra", output: [{ type: "message", content: [{ type: "output_text", text: "unchanged without an identifiable requested model" }] }] });
  const { loader, calls } = await load(t, [() => new Response(text, { headers: { "content-type": "application/json" } })]);
  const response = await loader.fetch(responseUrl, { method: "POST", body, headers: { "content-type": "application/json", "content-encoding": "gzip" } });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("content-encoding"), "gzip");
  assert.deepEqual(Uint8Array.from(calls[0].init.body), Uint8Array.from(body));
  assert.equal(await response.text(), text);
});

test("compressed Gemini request still uses URL model metadata and replays identical compressed bytes", async t => {
  const body = gzipSync(JSON.stringify({ contents: [{ role: "user", parts: [{ text: "compressed native Gemini request" }] }] }));
  const accepted = JSON.stringify({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: "accepted compressed request" }] } }] });
  const { loader, calls } = await load(t, [
    () => Response.json({ modelVersion: flash, candidates: [] }),
    () => new Response(accepted, { headers: { "content-type": "application/json" } }),
  ]);
  const response = await loader.fetch(geminiUrl, { method: "POST", body, headers: { "content-type": "application/json", "content-encoding": "gzip" } });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.headers.get("content-encoding"), "gzip");
    assert.deepEqual(Uint8Array.from(call.init.body), Uint8Array.from(body));
  }
  assert.equal(await response.text(), accepted);
});

test("a configured two-request limit stops after exactly one retry", async t => {
  const { loader, calls } = await load(t, Array.from({ length: 2 }, () => () => Response.json({ modelVersion: flash })), { maxAttempts: 2 });
  await assertMismatch(await loader.fetch(geminiUrl, { method: "POST", body: "{}" }), carbon, flash, 2);
  assert.equal(calls.length, 2);
});

test("a configured seven-request limit stops after exactly seven wrong responses", async t => {
  const { loader, calls } = await load(t, Array.from({ length: 7 }, () => () => Response.json({ modelVersion: flash })), { maxAttempts: 7 });
  await assertMismatch(await loader.fetch(geminiUrl, { method: "POST", body: "{}" }), carbon, flash, 7);
  assert.equal(calls.length, 7);
});

test("six wrong responses followed by a matching seventh response succeed", async t => {
  const accepted = JSON.stringify({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: "seventh attempt accepted" }] } }] });
  const { loader, calls } = await load(t, [
    ...Array.from({ length: 6 }, () => () => Response.json({ modelVersion: flash })),
    () => new Response(accepted, { headers: { "content-type": "application/json" } }),
  ], { maxAttempts: 7 });
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(calls.length, 7);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), accepted);
});

for (const [configured, expected] of [[-10, 2], [0, 2], [1, 2], [" 3 ", 3], ["4", 4], ["invalid", 3], [2.5, 3]]) {
  test(`plugin options normalize maxModelAttempts=${JSON.stringify(configured)} to ${expected}`, async t => {
    const { loader, calls } = await load(t, Array.from({ length: expected }, () => () => Response.json({ modelVersion: flash })), {
      pluginOptions: { maxModelAttempts: configured },
    });
    await assertMismatch(await loader.fetch(geminiUrl, { method: "POST", body: "{}" }), carbon, flash, expected);
    assert.equal(calls.length, expected);
  });
}

test("disabling through modelGuardEnabled takes precedence over a configured retry limit", async t => {
  const text = JSON.stringify({ modelVersion: flash, candidates: [] });
  const { loader, calls } = await load(t, [() => new Response(text, { headers: { "content-type": "application/json" } })], {
    pluginOptions: { modelGuardEnabled: false, maxModelAttempts: 7 },
  });
  const response = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(calls.length, 1);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), text);
});

test("attempt configuration stays scoped to each account loader and does not carry counters between calls", async t => {
  const order = [2, 7, 2, 3, 7];
  const { calls } = await load(t, Array.from({ length: order.reduce((sum, attempts) => sum + attempts, 0) }, () => () => Response.json({ modelVersion: flash })));
  const loaders = new Map();
  for (const attempts of [2, 7, 3]) {
    const hooks = await plugin(undefined, { maxModelAttempts: attempts });
    loaders.set(attempts, await hooks.auth.loader(async () => ({ key: "sk-model-guard-fixture" }), {}));
  }
  let consumed = 0;
  for (const attempts of order) {
    await assertMismatch(await loaders.get(attempts).fetch(geminiUrl, { method: "POST", body: "{}" }), carbon, flash, attempts);
    consumed += attempts;
    assert.equal(calls.length, consumed);
  }
});

test("a successful early retry leaves the full configured budget available for the next call", async t => {
  const { loader, calls } = await load(t, [
    () => Response.json({ modelVersion: flash }),
    () => Response.json({ modelVersion: carbon }),
    ...Array.from({ length: 3 }, () => () => Response.json({ modelVersion: flash })),
  ]);
  const first = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
  assert.equal(first.status, 200);
  await first.text();
  assert.equal(calls.length, 2);
  await assertMismatch(await loader.fetch(geminiUrl, { method: "POST", body: "{}" }));
  assert.equal(calls.length, 5);
});

test("direct helper normalizes valid attempt limits and clamps integer limits below two", async t => {
  const cases = [[-8, 2], [0, 2], [1, 2], [2, 2], [3, 3], [7, 7], ["0", 2], ["1", 2], [" 3 ", 3], ["004", 4]];
  const { calls } = await load(t, Array.from({ length: cases.reduce((sum, [, attempts]) => sum + attempts, 0) }, () => () => Response.json({ modelVersion: flash })));
  let consumed = 0;
  for (const [maxAttempts, expected] of cases) {
    await assertMismatch(await fetchWithModelGuard(geminiUrl, { method: "POST", body: "{}" }, { maxAttempts }), carbon, flash, expected);
    consumed += expected;
    assert.equal(calls.length, consumed, `maxAttempts=${JSON.stringify(maxAttempts)}`);
  }
});

test("direct helper falls back to three for malformed, fractional, unsafe, and nonnumeric attempt limits", async t => {
  const values = [undefined, null, "", " ", true, false, [], {}, NaN, Infinity, -Infinity, 2.5, "2.5", "2e1", "0x10", "-1", "+2", "invalid", Number.MAX_SAFE_INTEGER + 1, "9007199254740992"];
  const { calls } = await load(t, Array.from({ length: values.length * 3 }, () => () => Response.json({ modelVersion: flash })));
  for (let index = 0; index < values.length; index++) {
    await assertMismatch(await fetchWithModelGuard(geminiUrl, { method: "POST", body: "{}" }, { maxAttempts: values[index] }));
    assert.equal(calls.length, (index + 1) * 3, `case ${index}: ${String(values[index])}`);
  }
});

test("panel assets avoid sandbox-blocked form submission and use Magpie theme variables", async () => {
  const [html, js, css] = await Promise.all([
    readFile(new URL("ui/model-guard.html", import.meta.url), "utf8"),
    readFile(new URL("ui/model-guard.js", import.meta.url), "utf8"),
    readFile(new URL("ui/model-guard.css", import.meta.url), "utf8"),
  ]);
  assert.ok(!/<form\b/i.test(html), "panel must not rely on <form> inside sandbox='allow-scripts'");
  assert.ok(!/type\s*=\s*["']submit["']/i.test(html), "save button must use type='button'");
  assert.ok(/id="save-model-guard"[^>]*type="button"/.test(html));
  assert.ok(js.includes('save.addEventListener("click"'));
  assert.ok(js.includes('attempts.addEventListener("keydown"'));
  assert.ok(!js.includes('addEventListener("submit"'));
  assert.ok(css.includes("--magpie-line") && css.includes("--magpie-red"));
  assert.ok(!css.includes("--magpie-border") && !css.includes("--magpie-danger"));
});

test("Gemini route parsing uses the final /models/ action segment and ignores malformed percent encoding", async t => {
  const proxyUrl = "https://agentrouter.org/models/proxy/v1beta/models/gemini-4-carbon:generateContent";
  const malformedUrl = "https://agentrouter.org/v1beta/models/gemini%ZZ:generateContent";
  const accepted = JSON.stringify({ modelVersion: carbon, candidates: [{ content: { parts: [{ text: "ok" }] } }] });
  const malformedReply = JSON.stringify({ modelVersion: flash, candidates: [] });
  const { loader, calls } = await load(t, [
    () => Response.json({ modelVersion: flash }),
    () => new Response(accepted, { headers: { "content-type": "application/json" } }),
    () => new Response(malformedReply, { headers: { "content-type": "application/json" } }),
  ]);
  const proxyRes = await loader.fetch(proxyUrl, { method: "POST", body: "{}" });
  assert.equal(proxyRes.status, 200);
  assert.equal(await proxyRes.text(), accepted);
  assert.equal(calls.length, 2);

  const malformedRes = await loader.fetch(malformedUrl, { method: "POST", body: "{}" });
  assert.equal(malformedRes.status, 200);
  assert.equal(await malformedRes.text(), malformedReply);
  assert.equal(calls.length, 3);
});

test("non-JSON and invalid UTF-8 request bodies pass through without triggering model inspection errors", async t => {
  const badUtf8 = new Uint8Array([0xff, 0xfe, 0x00, 0x01]);
  const { loader, calls } = await load(t, [
    () => Response.json({ model: "gpt-6-astra" }),
    () => Response.json({ model: "gpt-6-astra" }),
  ]);
  const plainRes = await loader.fetch(responseUrl, {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6.1-sol" }),
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
  assert.equal(plainRes.status, 200);
  const badUtf8Res = await loader.fetch(responseUrl, {
    method: "POST",
    body: badUtf8,
    headers: { "content-type": "application/json" },
  });
  assert.equal(badUtf8Res.status, 200);
  assert.equal(calls.length, 2);
});

test("zero-output prelude mismatch followed by upstream error preserves upstream rate limit or business error", async t => {
  const requested = "gpt-6.1-sol";
  const actual = "gpt-6-astra";
  const prelude = event({ type: "response.created", response: { model: actual, output: [] } }, "response.created") +
    event({ type: "response.output_item.added", item: { type: "message", role: "assistant", status: "in_progress", content: [] } }, "response.output_item.added") +
    event({ type: "response.content_part.added", part: { type: "output_text", text: "", annotations: [], logprobs: [] } }, "response.content_part.added");
  const rateFailed = prelude + event({ type: "response.failed", response: {
    status: "failed", model: actual, error: { code: "rate_limit_exceeded", message: "fixture rate limited" },
  } }, "response.failed");
  const authFailed = prelude + event({ type: "response.failed", response: {
    status: "failed", model: actual, error: { code: "invalid_api_key", message: "fixture invalid key" },
  } }, "response.failed");
  const { loader, calls } = await load(t, [
    () => sse(rateFailed, { "retry-after": "29" }),
    () => sse(authFailed),
  ]);
  const rateRes = await loader.fetch(responseUrl, { method: "POST", body: JSON.stringify({ model: requested, input: "hello" }) });
  assert.equal(rateRes.status, 429);
  assert.equal(rateRes.headers.get("retry-after"), "29");
  assert.equal((await rateRes.json()).error.type, "agent_router_upstream_rate_limit");

  const authRes = await loader.fetch(responseUrl, { method: "POST", body: JSON.stringify({ model: requested, input: "hello" }) });
  assert.equal(authRes.status, 200);
  assert.equal(await authRes.text(), authFailed);
  assert.equal(calls.length, 2);
});

test("Anthropic event: message_start without payload.type still checks message.model", async t => {
  const requested = "claude-opus-4-6";
  const actual = "claude-haiku-4-5";
  const wire = event({ message: { id: "msg-fixture", role: "assistant", model: actual, content: [] } }, "message_start") +
    event({ index: 0, delta: { type: "text_delta", text: "discarded" } }, "content_block_delta");
  const { loader, calls } = await load(t, Array.from({ length: 3 }, () => () => sse(wire)));
  await assertMismatch(await loader.fetch("https://agentrouter.org/v1/messages", {
    method: "POST",
    body: JSON.stringify({ model: requested, max_tokens: 100, messages: [{ role: "user", content: "hello" }] }),
  }), requested, actual, 3);
  assert.equal(calls.length, 3);
});

test("pathological modelVersion strings never turn terminal 400 mismatch errors into 429 or 503", async t => {
  for (const weirdModel of ["currently experiencing high demand", "exceeded token rate limit"]) {
    const { loader, calls } = await load(t, Array.from({ length: 2 }, () => () => Response.json({ modelVersion: weirdModel })), {
      maxAttempts: 2,
    });
    const res = await loader.fetch(geminiUrl, { method: "POST", body: "{}" });
    assert.equal(calls.length, 2);
    await assertMismatch(res, carbon, weirdModel, 2);
  }
});
