import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentRouterAuthPlugin } from './index.mjs';

const encoder = new TextEncoder();
const message = 'Your requests to gpt-6-astra for gpt-6-astra in example-region have exceeded token rate limit.';
const cap = { message, type: 'api_error' };
const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const fail = frame('error', cap);
const created = frame('response.created', { type: 'response.created', response: { output: [] } });
const sse = (body, extra = {}) => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', ...extra } });
async function load(response, auth = {}, options, body = '{}') {
  const old = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    assert.equal(++calls, 1, "loader must never retry an upstream request");
    return response;
  };
  try {
    const p = await AgentRouterAuthPlugin(undefined, options);
    const l = await p.auth.loader(async () => ({ key: 'sk-example', ...auth }), {});
    return await l.fetch('https://example.invalid/v1/responses', { method: 'POST', body });
  } finally { globalThis.fetch = old; }
}

test('A large SSE tail never hides an early error when the model guard joins chunks', async () => {
  for (const modelGuardEnabled of [true, false]) {
    const body = new ReadableStream({ start(c) {
      c.enqueue(encoder.encode(frame('error', { error: { code: 'rate_limit_exceeded' } })));
      c.enqueue(encoder.encode(': ' + 'x'.repeat(64 * 1024) + '\n\n'));
      c.close();
    } });
    const res = await load(sse(body), {}, { modelGuardEnabled }, JSON.stringify({ model: 'gpt-6-astra' }));
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '10');
  }
});

test('Transient type is a fallback only when code is absent or null', async () => {
  for (const code of ['invalid_request_error', '', null, undefined]) {
    const error = { code, type: 'server_error', message: 'fixture' };
    const json = await load(Response.json({ error }, { status: 400 }));
    const stream = await load(sse(frame('error', { error })));
    assert.equal(json.status, code == null ? 500 : 400);
    assert.equal(stream.status, code == null ? 500 : 200);
  }
  const numeric = await load(Response.json({ error: { status: 502, code: 'server_error', type: 'high_demand' } }));
  assert.equal(numeric.status, 502);
});

test('Whitelisted numeric upstream statuses in explicit errors replace false HTTP200 success', async () => {
  for (const status of [429, 500, 502, 503, 504]) {
    for (const field of ['status', 'status_code', 'code']) {
      const error = { [field]: status, message: 'upstream fixture failure' };
      const r = await load(sse(frame('error', { error })));
      assert.equal(r.status, status, field + '=' + status);
      assert.equal((await r.json()).error.type, status === 429
        ? 'agent_router_upstream_rate_limit' : 'agent_router_upstream_error');
      assert.equal(r.headers.get('retry-after'), status === 429 ? '10' : null);
    }
  }
});

test('Whitelisted transient codes map conservatively and retain Retry-After', async () => {
  for (const [code, status, type] of [
    ['rate_limit_exceeded', 429, 'agent_router_upstream_rate_limit'],
    ['server_error', 500, 'agent_router_upstream_error'],
    ['overloaded_error', 503, 'agent_router_upstream_busy'],
    ['high_demand', 503, 'agent_router_upstream_busy'],
  ]) {
    for (const field of ['code', 'type']) {
      const r = await load(sse(frame('response.failed', { response: { error: { [field]: code, message: 'fixture error' } } }), { 'retry-after': '17' }));
      assert.equal(r.status, status, field + '=' + code);
      assert.equal((await r.json()).error.type, type);
      assert.equal(r.headers.get('retry-after'), '17');
    }
  }
});

test('Business errors take precedence over transient status and wording', async () => {
  for (const business of [
    { code: 'invalid_api_key' }, { type: 'authentication_error' }, { code: 'permission_denied' },
    { type: 'insufficient_quota' }, { code: 'insufficient_balance' }, { code: 'content_policy_violation' },
    { message: 'Your account balance is insufficient' }, { message: 'Daily quota exceeded' },
  ]) {
    const error = { status: 429, code: 'server_error', message: 'fixture error', ...business };
    const text = frame('error', { error });
    const r = await load(sse(text));
    assert.equal(r.status, 200, JSON.stringify(business));
    assert.equal(await r.text(), text);
  }
});

test('Nested error envelopes retain outer status and veto business markers at every layer', async () => {
  const transient = { status: 503, error: { message: 'fixture upstream failed' } };
  for (const response of [sse(frame('error', transient)), new Response(JSON.stringify(transient), { headers: { 'content-type': 'application/json' } })]) {
    const r = await load(response);
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.type, 'agent_router_upstream_error');
  }
  for (const envelope of [
    { code: 'insufficient_quota', error: { code: 'server_error' } },
    { error: { code: 'insufficient_quota', message: JSON.stringify({ code: 'server_error', message: 'fixture' }) } },
    { response: { error: { type: 'permission_denied', status: 503 } } },
  ]) {
    const text = frame('error', envelope);
    const r = await load(sse(text));
    assert.equal(r.status, 200);
    assert.equal(await r.text(), text);
  }
});

test('Unknown status, malformed numeric strings and detail-less failures stay byte-identical', async () => {
  for (const error of [{}, { status: 200 }, { status: 418 }, { status: '429x' }, { status: ' 429' }, { status: '0503' }, { code: 'new_error' }, { message: 'busy' }]) {
    const text = frame('error', { error });
    const r = await load(sse(text));
    assert.equal(r.status, 200);
    assert.equal(await r.text(), text);
  }
});

test('Wire HTTP200 event:error with api_error payload becomes explicit 429', async () => {
  const r = await load(sse(fail));
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('retry-after'), '10');
  const j = await r.json();
  assert.equal(j.error.type, 'agent_router_token_rate_limit');
  assert.equal(j.error.upstream, message);
});

test('Configured rate-limit retry wait reaches token and generic JSON/SSE failures', async () => {
  const responses = [
    () => new Response(JSON.stringify(cap), { status: 429, headers: { 'content-type': 'application/json' } }),
    () => new Response(JSON.stringify({ error: cap }), { headers: { 'content-type': 'application/json' } }),
    () => sse(created + fail),
    () => new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded' } }), { status: 429, headers: { 'content-type': 'application/json' } }),
    () => new Response(JSON.stringify({ error: { status: 429, message: 'rate limited' } }), { headers: { 'content-type': 'application/json' } }),
    () => sse(frame('response.failed', { response: { error: { code: 'rate_limit_exceeded' } } })),
  ];
  for (const [auth, wait] of [
    [{}, '10'],
    [{ metadata: { retryAfterSeconds: 37 } }, '37'],
    [{ metadata: { retryAfterSeconds: ' 12 ' } }, '12'],
    [{ retryAfterSeconds: 23, metadata: { retryAfterSeconds: 45 } }, '23'],
    [{ retryAfterSeconds: '', metadata: { retryAfterSeconds: 45 } }, '45'],
  ]) {
    for (const response of responses) {
      const r = await load(response(), auth);
      assert.equal(r.status, 429);
      assert.equal(r.headers.get('retry-after'), wait);
      const error = (await r.json()).error;
      if (error.type === 'agent_router_token_rate_limit') assert.ok(error.message.includes(wait + ' 秒后再试'));
    }
  }
});

test('Native plugin options set the retry wait and account settings can override it', async () => {
  for (const [options, auth, expected] of [
    [{ retryAfterSeconds: 23 }, {}, '23'],
    [{ retryAfterSeconds: ' 17 ' }, {}, '17'],
    [{ retryAfterSeconds: 23 }, { metadata: { retryAfterSeconds: 7 } }, '7'],
    [{ retryAfterSeconds: 23 }, { retryAfterSeconds: 9 }, '9'],
    [{ retryAfterSeconds: 0 }, {}, '10'],
    [null, {}, '10'],
    [{}, {}, '10'],
  ]) {
    for (const response of [sse(fail), Response.json({ error: cap }, { status: 429 })]) {
      const r = await load(response, auth, options);
      assert.equal(r.headers.get('retry-after'), expected);
      await r.text();
    }
  }
});

test('Invalid retry wait configuration falls back to ten seconds', async () => {
  for (const value of [undefined, null, '', ' ', 0, -1, 1.5, true, false, [], {}, NaN, Infinity,
    '0', '-2', '1.5', '1e2', '0x10', 'invalid', Number.MAX_SAFE_INTEGER + 1, '9007199254740992']) {
    const r = await load(sse(fail), { metadata: { retryAfterSeconds: value } });
    assert.equal(r.headers.get('retry-after'), '10', String(value));
    assert.match((await r.json()).error.message, /10 秒后再试/);
  }
});

test('Configured retry wait preserves upstream seconds, dates and millisecond hints', async () => {
  for (const extra of [
    { 'retry-after': '120' },
    { 'retry-after': 'Wed, 04 Nov 2026 08:00:00 GMT' },
    { 'retry-after-ms': '2500' },
    { 'x-ms-retry-after-ms': '7000' },
  ]) {
    for (const error of [cap, { code: 'rate_limit_exceeded' }]) {
      for (const response of [
        sse(frame('error', error), extra),
        new Response(JSON.stringify({ error }), { status: 429, headers: { 'content-type': 'application/json', ...extra } }),
      ]) {
        const r = await load(response, { metadata: { retryAfterSeconds: 5 } });
        assert.equal(r.status, 429);
        assert.equal(r.headers.get('retry-after'), extra['retry-after'] ?? null);
        for (const [name, value] of Object.entries(extra)) assert.equal(r.headers.get(name), value);
        assert.ok(!(await r.json()).error.message.includes('5 秒后再试'));
      }
    }
  }
});

test('Retry wait configuration stays scoped to each account loader', async t => {
  const old = globalThis.fetch;
  t.after(() => { globalThis.fetch = old; });
  let calls = 0;
  globalThis.fetch = async () => { calls++; return sse(fail); };
  const p = await AgentRouterAuthPlugin();
  const loaders = await Promise.all([4, 19, undefined].map(retryAfterSeconds =>
    p.auth.loader(async () => ({ key: 'sk-example', metadata: { retryAfterSeconds } }), {})));
  for (const index of [1, 0, 2, 1]) {
    const r = await loaders[index].fetch('https://example.invalid/v1/responses', { method: 'POST', body: '{}' });
    assert.equal(r.headers.get('retry-after'), String([4, 19, 10][index]));
    await r.json();
  }
  assert.equal(calls, 4, 'each call sends exactly one upstream request');
});

test('Configured retry wait leaves non-rate errors and unknown HTTP429 bodies unchanged', async () => {
  for (const [status, error, expectedStatus] of [
    [429, { code: 'insufficient_quota', message: 'out of quota' }, 429],
    [429, { code: 'unknown_error', message: 'unknown failure' }, 429],
    [400, { code: 'content-blocked', message: 'content-blocked' }, 400],
    [200, { code: 'server_error', message: 'service failure' }, 500],
    [200, { code: 'high_demand', message: 'busy' }, 503],
  ]) {
    const body = JSON.stringify({ error });
    const r = await load(new Response(body, { status, headers: { 'content-type': 'application/json' } }),
      { metadata: { retryAfterSeconds: 5 } });
    assert.equal(r.status, expectedStatus);
    assert.equal(r.headers.get('retry-after'), null);
    if (status === 429) assert.equal(await r.text(), body);
    else await r.text();
  }
});

test('Nested JSON message in response.failed after metadata is recognized', async () => {
  const data = { type: 'response.failed', response: { error: { message: JSON.stringify(cap) } } };
  const r = await load(sse(created + frame('response.failed', data)));
  assert.equal(r.status, 429);
  assert.equal((await r.json()).error.upstream, message);
});

test('A JSON error in HTTP200 is recognized without matching successful output text', async () => {
  const r = await load(new Response(JSON.stringify({ error: cap }), { headers: { 'content-type': 'application/json' } }));
  assert.equal(r.status, 429);
  const ok = JSON.stringify({ output: [{ text: message }] });
  const success = await load(new Response(ok, { headers: { 'content-type': 'application/json' } }));
  assert.equal(success.status, 200);
  assert.equal(await success.text(), ok);
});

test('Rate errors preserve upstream wait and request id, remove stale entity metadata', async () => {
  const r = await load(sse(fail, { 'retry-after': '120', 'x-request-id': 'req-fixture', 'content-length': '999', 'content-encoding': 'gzip', etag: 'old' }));
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('retry-after'), '120');
  assert.equal(r.headers.get('x-request-id'), 'req-fixture');
  for (const h of ['content-length', 'content-encoding', 'etag']) assert.equal(r.headers.get(h), null);
});

test('An HTTP-date Retry-After is retained verbatim', async () => {
  const wait = 'Wed, 04 Nov 2026 08:00:00 GMT';
  const r = await load(sse(fail, { 'retry-after': wait }));
  assert.equal(r.headers.get('retry-after'), wait);
});

test('Explicit streamed content refusal becomes 400, not 429', async () => {
  const r = await load(sse(frame('error', { error: { code: 'content-blocked', message: 'request id: ABC123' } })));
  assert.equal(r.status, 400);
  assert.equal(r.headers.get('retry-after'), null);
  assert.equal((await r.json()).error.code, 'content-blocked');
});

test('Tiny byte chunks, UTF8 comments, CRLF and metadata cannot hide an early failure', async () => {
  const text = (': 中文🪶\n\n' + created + fail).replaceAll('\n', '\r\n');
  const bytes = encoder.encode(text);
  let i = 0;
  const r = await load(sse(new ReadableStream({
    pull(c) { if (i < bytes.length) c.enqueue(bytes.slice(i, ++i)); else c.close(); },
  })));
  assert.equal(r.status, 429);
});

test('A completed empty output with zero input/output is 502, never a fabricated cap', async () => {
  const r = await load(sse(created + frame('response.completed', { type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 0, output_tokens: 0 } } })));
  assert.equal(r.status, 502);
  assert.equal(r.headers.get('retry-after'), null);
  assert.equal((await r.json()).error.type, 'agent_router_empty_response');
});

test('Missing usage or nonempty tool output must not count as an empty completion', async () => {
  for (const response of [
    { status: 'completed', output: [] },
    { status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 0 } },
    { status: 'completed', output: [{ type: 'function_call', name: 'example' }], usage: { input_tokens: 0, output_tokens: 0 } },
  ]) {
    const text = frame('response.completed', { type: 'response.completed', response });
    const r = await load(sse(text));
    assert.equal(r.status, 200);
    assert.equal(await r.text(), text);
  }
});

test('A healthy answer quoting rate-limit words remains byte-identical', async () => {
  const text = created + frame('response.output_text.delta', { type: 'response.output_text.delta', delta: '中文🪶 ' + message }) + 'data: [DONE]\n\n';
  const r = await load(sse(text));
  assert.equal(r.status, 200);
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), encoder.encode(text));
});

test('A live answer is released at first content, without waiting for stream completion', { timeout: 2000 }, async () => {
  let source;
  const first = frame('response.output_text.delta', { type: 'response.output_text.delta', delta: 'hello' });
  const r = await load(sse(new ReadableStream({ start(c) { source = c; c.enqueue(encoder.encode(created + first)); } })));
  assert.equal(r.status, 200);
  const reader = r.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), created + first);
  source.enqueue(encoder.encode('data: [DONE]\n\n')); source.close();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: [DONE]\n\n');
  assert.equal((await reader.read()).done, true);
});

test('Late errors after reasoning, refusal or tool call are preserved, not retried', async () => {
  const outputs = [
    ['response.reasoning_summary_text.delta', { delta: 'thinking' }],
    ['response.refusal.delta', { delta: 'cannot comply' }],
    ['response.output_item.added', { item: { type: 'function_call', name: 'tool', call_id: 'call1', arguments: '' } }],
    ['message', { choices: [{ delta: { tool_calls: [{ id: 'call1', function: { name: 'tool' } }] } }] }],
  ];
  for (const [type, data] of outputs) {
    const text = created + frame(type, { type, ...data }) + fail;
    const r = await load(sse(text));
    assert.equal(r.status, 200);
    assert.equal(await r.text(), text);
  }
});

test('Unknown and non-text semantic events release before any later error', async () => {
  const firstEvents = [
    'event: unknown\n\n',
    frame('unknown', { choices: [] }),
    frame('unknown', { type: 'response.created', response: { output: [] } }),
    frame('response.output_item.added', { type: 'response.output_item.added', item: { type: 'message', content: [{ type: 'output_audio', data: 'audio' }] } }),
    frame('response.output_item.added', { type: 'response.output_item.added', item: { type: 'reasoning', encrypted_content: 'opaque' } }),
    frame('response.content_part.added', { type: 'response.content_part.added', part: { type: 'image', url: 'https://example.invalid/image' } }),
    frame('message', { choices: [{ delta: { audio: { data: 'audio' } } }] }),
    frame('message', { choices: [{ delta: { future_field: 'opaque' } }] }),
  ];
  for (const first of firstEvents) {
    const text = created + first + fail;
    const r = await load(sse(text));
    assert.equal(r.status, 200, first);
    assert.deepEqual(new Uint8Array(await r.arrayBuffer()), encoder.encode(text));
  }
});

test('Mixed SSE newlines, multiline data and byte-split UTF8 still classify early failure', async () => {
  const text = ': 中文🪶\r\ndata: {"error":\rdata: {"code":"server_error","message":"fixture"}}\n\r\n';
  const bytes = encoder.encode(text);
  let i = 0;
  const r = await load(sse(new ReadableStream({
    pull(c) { if (i < bytes.length) c.enqueue(bytes.slice(i, ++i)); else c.close(); },
  })));
  assert.equal(r.status, 500);
  assert.equal((await r.json()).error.type, 'agent_router_upstream_error');
});

test('Unknown errors and truncated preludes remain unchanged', async () => {
  for (const text of [frame('error', { error: { code: 'insufficient_quota', message: 'out of quota' } }), created, 'event: error\ndata: {', '']) {
    const r = await load(sse(text));
    assert.equal(r.status, 200);
    assert.equal(await r.text(), text);
  }
});
