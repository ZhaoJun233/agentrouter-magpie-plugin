import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentRouterAuthPlugin, _internal } from './index.mjs';

const plugin = await AgentRouterAuthPlugin();
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

const apiMethod = (p) => p.auth.methods.find((m) => m.type === 'api');

test('GitHub login requires a system access token before requesting authorization', async () => {
  const method = plugin.auth.methods.find((m) => m.type === 'oauth');
  const result = await method.authorize({ site: 'org', accessToken: '  ' });
  assert.equal(result.type, 'failed');
  assert.match(result.error, /系统访问令牌/);
});

test('GitHub login saves the entered token and never regenerates it', async () => {
  const method = plugin.auth.methods.find((m) => m.type === 'oauth');
  const original = globalThis.fetch;
  const calls = [];
  const responses = [
    json({ success: true, data: 'oauth-state' }),
    json({ data: { github_client_id: 'example', server_address: 'https://agentrouter.org' } }),
    new Response(JSON.stringify({ success: true, data: { id: 123, access_token: 'site-token' } }), {
      headers: { 'Set-Cookie': 'session=example; Path=/; HttpOnly' },
    }),
    json({ success: true, data: { items: [{ status: 1, key: 'sk-example' }] } }),
  ];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), ...init });
    assert.ok(responses.length, `Unexpected request: ${url}`);
    return responses.shift();
  };
  try {
    const authorization = await method.authorize({ site: 'org', accessToken: '  entered-token  ' });
    const result = await authorization.callback('https://agentrouter.org/oauth/github/magpie?code=examplecode&state=oauth-state');
    assert.equal(result.type, 'success');
    assert.equal(result.metadata.accessToken, 'entered-token');
    assert.equal(result.metadata.cookie, 'session=example');
    assert.equal(result.metadata.userId, '123');
    assert.equal(result.key, 'sk-example');
    assert.equal(calls.at(-1).headers.Authorization, 'entered-token');
    assert.ok(calls.every((call) => !call.url.includes('/api/user/token')));
  } finally {
    globalThis.fetch = original;
  }
});

test('Endpoint onboarding is absent and a previously misplaced key stays ignored', async () => {
  assert.deepEqual(apiMethod(plugin).prompts.map(p => p.key), ["site"]);

  const { calls } = await readUsage(
    { key: 'sk-example', metadata: { endpoint: 'sk-example' } },
    [json({ total_usage: 0 })],
  );
  assert.equal(calls[0].url, 'https://agentrouter.org/v1/dashboard/billing/usage');
});

test('The Codex headers are sent unless the provider switch is turned off', async () => {
  // On — and on a host too old to offer the switch — the gateway sees the
  // client it admits. Off, the user's own headers are all that go.
  const withSwitch = (on) => AgentRouterAuthPlugin({ magpie: { option: () => on } });
  try {
    assert.equal(_internal.headersOf({}, {})['User-Agent'], 'codex_cli_rs/0.101.0');
    assert.equal(_internal.headersOf({}, {}).originator, 'codex_cli_rs');

    await withSwitch(false);
    const off = _internal.headersOf({}, {});
    assert.equal(off['User-Agent'], undefined);
    assert.equal(off.originator, undefined);
    assert.equal(off.Accept, 'application/json');
    assert.equal(
      _internal.headersOf({}, { metadata: { headers: 'User-Agent: mine' } })['User-Agent'],
      'mine',
    );

    await withSwitch(true);
    assert.equal(_internal.headersOf({}, {})['User-Agent'], 'codex_cli_rs/0.101.0');
    assert.equal(_internal.headersOf({}, {}).originator, 'codex_cli_rs');

    // A host from before the switch hands over no reader at all.
    await AgentRouterAuthPlugin();
    assert.equal(_internal.headersOf({}, {})['User-Agent'], 'codex_cli_rs/0.101.0');
  } finally {
    await withSwitch(true);
  }
});

test('Allowed incoming Codex and Claude UAs are preserved without clobbering Claude originator', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const sent = [];
  globalThis.fetch = async (_url, init) => { sent.push(new Headers(init.headers)); return Response.json({ output: [] }); };
  const p = await AgentRouterAuthPlugin({ magpie: { option: () => true } });
  const loader = await p.auth.loader(async () => ({ key: 'sk-example' }), {});

  await loader.fetch('https://agentrouter.org/v1/responses', {
    method: 'POST', headers: { 'user-agent': 'codex_cli_rs/0.167.0' }, body: '{}',
  });
  assert.equal(sent[0].get('user-agent'), 'codex_cli_rs/0.167.0');
  assert.equal(sent[0].get('originator'), 'codex_cli_rs');

  await loader.fetch('https://agentrouter.org/v1/messages', {
    method: 'POST', headers: { 'user-agent': 'claude-cli/2.1.0' }, body: '{}',
  });
  assert.equal(sent[1].get('user-agent'), 'claude-cli/2.1.0');
  assert.equal(sent[1].has('originator'), false);
  assert.equal(sent[1].get('x-api-key'), 'sk-example');
});

test('A retired model is never advertised back, whichever path lists it', async () => {
  // magpie's cached models.dev entry for this vendor still names models the
  // site has retired. The plugin's own list is what it answers with when the
  // vendor's list cannot be read, so those names cannot come back through it.
  const retired = ['claude-opus-5', 'claude-opus-4-8', 'deepseek-v4-flash', 'glm-5.3', 'gpt-5.6-sol', 'gpt-6-astra', 'gpt-6.1-sol'];
  const declared = Object.keys(_internal.declaredModels());
  assert.deepEqual(declared, ['gpt-6.2-sol', 'gpt-6.2-astra']);
  for (const id of retired) assert.ok(!declared.includes(id), `${id} must not be declared`);

  // No account yet: the vendor's list cannot be asked, and the row keeps the
  // plugin's list rather than the row's, marked with magpie.fellBack.
  const row = { models: { 'claude-opus-5': { name: 'x' }, 'gpt-6.2-astra': { name: 'y' } } };
  const listed = await plugin.provider.models(row);
  assert.equal(listed[Symbol.for('magpie.fellBack')], true);
  assert.ok(typeof listed[Symbol.for('magpie.fellBackWhy')] === 'string' && listed[Symbol.for('magpie.fellBackWhy')].length > 0);
  for (const id of retired) assert.ok(!(id in listed), `${id} must not be listed`);

  // The vendor refuses the list: same answer with fellBack symbol, not the row's.
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 500 });
  try {
    const fell = await plugin.provider.models(row, { auth: { key: 'sk-example' } });
    assert.deepEqual(Object.keys(fell), declared);
    assert.equal(fell[Symbol.for('magpie.fellBack')], true);
    assert.match(fell[Symbol.for('magpie.fellBackWhy')], /500/);
  } finally {
    globalThis.fetch = original;
  }

  // Successful live response never sets magpie.fellBack, and respects an aborted host signal.
  globalThis.fetch = async () => Response.json({ data: [{ id: 'gpt-6.2-sol' }] });
  try {
    const live = await plugin.provider.models(row, { auth: { key: 'sk-example' } });
    assert.equal(live[Symbol.for('magpie.fellBack')], undefined);
    const controller = new AbortController();
    controller.abort('stop');
    const aborted = await plugin.provider.models(row, { auth: { key: 'sk-example' }, signal: controller.signal });
    assert.equal(aborted[Symbol.for('magpie.fellBack')], true);
  } finally {
    globalThis.fetch = original;
  }
});

test('model discovery skips invalid IDs and marks a fully invalid list as a fallback', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const data = [null, {}, { id: 3 }, { id: '  ' }];
  globalThis.fetch = async () => json({ data });
  const options = { auth: { key: 'sk-example' } };
  const fallback = await plugin.provider.models({}, options);
  assert.equal(fallback[Symbol.for('magpie.fellBack')], true);
  assert.match(fallback[Symbol.for('magpie.fellBackWhy')], /为空/);
  assert.deepEqual(Object.keys(fallback), Object.keys(_internal.declaredModels()));
  data.push({ id: 'gpt-6.2-sol' });
  const live = await plugin.provider.models({}, options);
  assert.deepEqual(Object.keys(live), ['gpt-6.2-sol']);
  assert.equal(live[Symbol.for('magpie.fellBack')], undefined);
});

test('A content-filter refusal is explained, not left looking like a rate limit', async () => {
  // The vendor's filter answers refused text with 400 content-blocked. Waiting
  // or retrying never clears it, so an agent that reads it as a transient
  // gateway failure burns its budget repeating the same text forever.
  const original = globalThis.fetch;
  const blocked = JSON.stringify({
    error: {
      code: 'content-blocked',
      message: 'content-blocked (request id: abc)',
      type: 'agent_router_api_error',
    },
  });
  globalThis.fetch = async () =>
    new Response(blocked, { status: 400, headers: { 'content-type': 'application/json' } });
  try {
    const p = await AgentRouterAuthPlugin();
    const loader = await p.auth.loader(async () => ({ key: 'sk-example' }), {});
    const res = await loader.fetch('https://agentrouter.org/v1/responses', {
      method: 'POST',
      body: '{}',
    });
    const text = await res.text();
    assert.equal(res.status, 400);
    assert.match(text, /content-blocked/);
    assert.match(text, /内容过滤器/);
    assert.match(text, /改写/);

    // magpie decides "may another provider retry this?" by matching quota /
    // rate-limit words in the body (fallback.go's retryable/quotaWords). If
    // the note reads like one of those, a hard refusal is retried on every
    // account and then fails over — surfacing as another provider's 429.
    // So the note must not contain any of them.
    const quotaWords =
      /quota|insufficient|balance|credit|billing|out of budget|budget (exceeded|exhausted)|exceeded|rate.?limit|usage.?limit|limit.?reached|hit your .*limit|too many requests|overloaded|余额|额度|欠费|限流|频率|套餐|用量|上限/i;
    assert.equal(quotaWords.test(text), false, 'the refusal must not read like a quota error');
  } finally {
    globalThis.fetch = original;
  }
});

test('A token-rate-limit 429 says it is a rate cap with a wait, not a spent account', async () => {
  // The vendor answers its per-minute token cap with 429 and no Retry-After,
  // and says nothing about when it lifts. magpie retries it on every account
  // (each retry spending more of the same counted tokens) and then fails over,
  // so the caller can end up seeing another provider's 429. A configurable
  // Retry-After gives the caller a concrete wait without retrying here.
  const original = globalThis.fetch;
  const capped = JSON.stringify({
    message: 'Your requests to gpt-6.1-sol for gpt-6.1-sol in example-region have exceeded token rate limit.',
    type: 'api_error',
  });
  globalThis.fetch = async () =>
    new Response(capped, { status: 429, headers: { 'content-type': 'application/json' } });
  try {
    const p = await AgentRouterAuthPlugin();
    const loader = await p.auth.loader(async () => ({ key: 'sk-example' }), {});
    const res = await loader.fetch('https://agentrouter.org/v1/responses', {
      method: 'POST',
      body: '{}',
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '10');
    const text = await res.text();
    assert.match(text, /gpt-6\.1-sol/);
    assert.match(text, /10 秒后再试/);
    assert.match(text, /不保证届时已恢复/);
    // still a rate limit, so magpie keeps treating it as one (failRate)
    assert.match(text, /token rate limit/i);
  } finally {
    globalThis.fetch = original;
  }
});

test('A 429 that is not this cap is passed through untouched', async () => {
  const original = globalThis.fetch;
  const body = JSON.stringify({ error: { code: 'insufficient_quota', message: 'out of quota' } });
  globalThis.fetch = async () =>
    new Response(body, { status: 429, headers: { 'content-type': 'application/json' } });
  try {
    const p = await AgentRouterAuthPlugin();
    const loader = await p.auth.loader(async () => ({ key: 'sk-example' }), {});
    const res = await loader.fetch('https://agentrouter.org/v1/responses', {
      method: 'POST',
      body: '{}',
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), null);
    assert.equal(await res.text(), body);
  } finally {
    globalThis.fetch = original;
  }
});

test('Any other refusal is passed through untouched', async () => {
  const original = globalThis.fetch;
  const body = JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad key' } });
  globalThis.fetch = async () =>
    new Response(body, { status: 401, headers: { 'content-type': 'application/json' } });
  try {
    const p = await AgentRouterAuthPlugin();
    const loader = await p.auth.loader(async () => ({ key: 'sk-example' }), {});
    const res = await loader.fetch('https://agentrouter.org/v1/responses', {
      method: 'POST',
      body: '{}',
    });
    assert.equal(res.status, 401);
    assert.equal(await res.text(), body);
  } finally {
    globalThis.fetch = original;
  }
});

async function readUsage(auth, responses, provider = {}, options = undefined, instance = undefined) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, ...init });
    const response = responses.shift();
    assert.ok(response, `Unexpected request: ${url}`);
    return response;
  };
  try {
    const p = instance ?? await AgentRouterAuthPlugin();
    return { usage: await p.auth.usage(async () => auth, provider, options), calls };
  } finally {
    globalThis.fetch = original;
  }
}

test('Cookie-only account reads remaining balance and real consumption', async () => {
  const { usage, calls } = await readUsage(
    { metadata: { cookie: 'session=example', userId: '123' } },
    [json({ success: true, data: { quota: 75000000, used_quota: 25000000 } })],
  );
  assert.equal(calls[0].headers.Cookie, 'session=example');
  assert.equal(calls[0].headers['New-Api-User'], '123');
  assert.equal(usage.balance, '$150.00');
  assert.equal(usage.windows[0].amount, 50);
  assert.equal(usage.windows[0].limit, 200);
  assert.equal(usage.windows[0].used, 25);
});

test('balance percentages use raw quota units even below one cent', async () => {
  for (const [quota, used_quota, remaining] of [[0, 1, 0], [2400, 2600, 48], [1, 2, 33.3], [1999, 1, 99.9]]) {
    const { usage } = await readUsage({ accessToken: 'sample' }, [json({ data: { quota, used_quota } })]);
    const [window] = usage.windows;
    assert.equal(window.remaining, remaining);
    assert.equal(window.used + remaining, 100);
    assert.equal(window.amount, used_quota === 2600 ? 0.01 : 0);
  }
});

test('WAF-blocked balance prefers fast key billing usage and supports stat fallback without key', async () => {
  const { usage, calls } = await readUsage(
    { key: 'sk-example', metadata: { cookie: 'session=example', userId: '123' } },
    [new Response('<!doctype html><html>captcha</html>'), json({ total_usage: 900 })],
  );
  assert.equal(calls.length, 2);
  assert.ok(calls[1].url.endsWith('/v1/dashboard/billing/usage'));
  assert.match(usage.error, /累计消耗 \$9\.00/);
  assert.match(usage.error, /剩余额度未知/);
  assert.equal(usage.balance, undefined);
  assert.deepEqual(usage.windows, []);

  const cookieOnly = await readUsage(
    { metadata: { cookie: 'session=example', userId: '123' } },
    [new Response('<!doctype html><html>captcha</html>'), json({ success: true, data: { quota: 4500000 } })],
  );
  assert.equal(cookieOnly.calls.length, 2);
  assert.ok(cookieOnly.calls[1].url.endsWith('/api/log/self/stat'));
  assert.match(cookieOnly.usage.error, /累计消耗 \$9\.00/);
  assert.equal(cookieOnly.usage.balance, undefined);
  assert.deepEqual(cookieOnly.usage.windows, []);
});

test('Missing quota fields are not zero balance; key usage is converted from cents', async () => {
  const { usage, calls } = await readUsage(
    { key: 'sk-example', metadata: { accessToken: 'example', userId: '123', endpoint: 'https://relay.example' } },
    [json({ success: true, data: {} }), json({ total_usage: 12345.67 })],
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'https://relay.example/v1/dashboard/billing/usage');
  assert.equal(calls[1].headers.Authorization, 'Bearer sk-example');
  assert.match(usage.error, /累计消耗 \$123\.46/);
  assert.equal(usage.balance, undefined);
});

test('Key-only account can report zero consumption without claiming zero balance', async () => {
  const { usage, calls } = await readUsage({ key: 'sk-example' }, [json({ total_usage: 0 })]);
  assert.equal(calls.length, 1);
  assert.match(usage.error, /累计消耗 \$0\.00/);
  assert.equal(usage.balance, undefined);
  assert.deepEqual(usage.windows, []);
});

test('Successful login without quota does not crash or invent balance', async () => {
  const { usage } = await readUsage(
    { metadata: { username: 'example', password: 'example' } },
    [json({ success: true, data: { checked_in: true } })],
  );
  assert.match(usage.error, /没有返回额度字段/);
  assert.equal(usage.balance, undefined);
});

test('Password login supplies balance when user read is blocked', async () => {
  const { usage } = await readUsage(
    { metadata: { accessToken: 'example', username: 'example', password: 'example' } },
    [new Response('<html>captcha</html>'), json({ success: true, data: { quota: 0, used_quota: 500000, username: 'example' } })],
  );
  assert.equal(usage.balance, '$0.00');
  assert.equal(usage.plan, 'example');
  assert.equal(usage.windows[0].used, 100);
});

test('Malformed account and billing amounts stay unknown', async () => {
  const { usage, calls } = await readUsage(
    { key: 'sk-example', metadata: { cookie: 'session=example', userId: '123' } },
    [json({ success: true, data: { quota: null, used_quota: 1 } }), json({ total_usage: -1 }), json({ data: { quota: null } })],
  );
  assert.ok(calls[1].url.endsWith('/v1/dashboard/billing/usage'));
  assert.ok(calls[2].url.endsWith('/api/log/self/stat'));
  assert.match(usage.error, /没有返回额度字段/);
  assert.equal(usage.balance, undefined);
});

test('WAF-blocked self with placeholder 0/0 login quota falls back to spend without overwriting to $0.00', async () => {
  const { usage, calls } = await readUsage(
    { metadata: { accessToken: 'example', userId: '123456', username: 'github_xxxxxx', password: 'example' } },
    [
      new Response('<!doctype html><meta name="aliyun_waf_aa" content="abc"><html>slider</html>'),
      new Response(
        JSON.stringify({
          success: true,
          data: { id: 123456, username: 'github_xxxxxx', quota: 0, used_quota: 0, request_count: 0 },
        }),
        { headers: { 'Set-Cookie': 'session=fresh-session; Path=/; HttpOnly' } },
      ),
      json({ success: true, data: { quota: 150000000 } }),
    ],
  );
  assert.equal(calls.length, 3);
  assert.ok(calls[0].url.endsWith('/api/user/self'));
  assert.ok(calls[1].url.endsWith('/api/user/login'));
  assert.ok(calls[2].url.endsWith('/api/log/self/stat'));
  assert.equal(usage.balance, undefined);
  assert.deepEqual(usage.windows, []);
  assert.match(usage.error, /累计消耗 \$300\.00/);
  assert.match(usage.error, /滑动验证码拦截/);
  assert.match(usage.error, /登录响应未返回有效额度/);
});

test('WAF-blocked self with placeholder 0/0 login quota and no spend reports WAF without suggesting password login', async () => {
  const { usage, calls } = await readUsage(
    { metadata: { accessToken: 'example', userId: '123456', username: 'github_xxxxxx', password: 'example' } },
    [
      new Response('<!doctype html><html>waf</html>'),
      json({ success: true, data: { id: 123456, username: 'github_xxxxxx', quota: 0, used_quota: 0, request_count: 0 } }),
      json({ success: false }),
    ],
  );
  assert.equal(calls.length, 3);
  assert.equal(usage.balance, undefined);
  assert.deepEqual(usage.windows, []);
  assert.match(usage.error, /滑动验证码拦截/);
  assert.match(usage.error, /未覆写为 \$0\.00/);
  assert.doesNotMatch(usage.error, /可尝试有效的站点用户名密码/);
});

test('Non-WAF placeholder 0/0 login quota uses Set-Cookie session to read /api/user/self', async () => {
  // 1) Password-only (no prior token)
  {
    const { usage, calls } = await readUsage(
      { metadata: { username: 'example', password: 'example' } },
      [
        new Response(
          JSON.stringify({
            success: true,
            data: { id: 123456, username: 'github_xxxxxx', quota: 0, used_quota: 0, request_count: 0 },
          }),
          { headers: { 'Set-Cookie': 'session=fresh-session; Path=/; HttpOnly' } },
        ),
        json({ success: true, data: { quota: 100000000, used_quota: 150000000, username: 'github_xxxxxx' } }),
      ],
    );
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.endsWith('/api/user/login'));
    assert.ok(calls[1].url.endsWith('/api/user/self'));
    assert.equal(calls[1].headers.Cookie, 'session=fresh-session');
    assert.equal(calls[1].headers['New-Api-User'], '123456');
    assert.equal(calls[1].headers.Authorization, undefined);
    assert.equal(usage.balance, '$200.00');
    assert.equal(usage.windows[0].amount, 300);
    assert.equal(usage.windows[0].limit, 500);
  }

  // 2) Expired accessToken (non-WAF failure)
  {
    const { usage, calls } = await readUsage(
      { metadata: { accessToken: 'stale-token', userId: '999', username: 'example', password: 'example' } },
      [
        json({ success: false, message: 'access token 无效' }),
        new Response(
          JSON.stringify({
            success: true,
            data: { id: 123456, username: 'github_xxxxxx', quota: 0, used_quota: 0, request_count: 0 },
          }),
          { headers: { 'Set-Cookie': 'session=fresh-session; Path=/; HttpOnly' } },
        ),
        json({ success: true, data: { quota: 100000000, used_quota: 150000000, username: 'github_xxxxxx' } }),
      ],
    );
    assert.equal(calls.length, 3);
    assert.ok(calls[2].url.endsWith('/api/user/self'));
    assert.equal(calls[2].headers.Cookie, 'session=fresh-session');
    assert.equal(calls[2].headers['New-Api-User'], '123456');
    assert.equal(calls[2].headers.Authorization, undefined);
    assert.equal(usage.balance, '$200.00');
    assert.equal(usage.windows[0].amount, 300);
    assert.equal(usage.windows[0].limit, 500);
  }
});

test('Non-WAF placeholder 0/0 login follow-up /api/user/self hitting WAF falls back to spend', async () => {
  const { usage, calls } = await readUsage(
    { key: 'sk-example', metadata: { username: 'example', password: 'example' } },
    [
      new Response(
        JSON.stringify({
          success: true,
          data: { id: 123456, username: 'github_xxxxxx', quota: 0, used_quota: 0, request_count: 0 },
        }),
        { headers: { 'Set-Cookie': 'session=fresh-session; Path=/; HttpOnly' } },
      ),
      new Response('<!doctype html><meta name="aliyun_waf_aa" content="abc">'),
      json({ total_usage: 12345 }),
    ],
  );
  assert.equal(calls.length, 3);
  assert.ok(calls[0].url.endsWith('/api/user/login'));
  assert.ok(calls[1].url.endsWith('/api/user/self'));
  assert.ok(calls[2].url.endsWith('/v1/dashboard/billing/usage'));
  assert.equal(usage.balance, undefined);
  assert.deepEqual(usage.windows, []);
  assert.match(usage.error, /累计消耗 \$123\.45/);
  assert.match(usage.error, /滑动验证码拦截/);
});

test('Positive balance with zero spend from password login remains valid', async () => {
  const { usage } = await readUsage(
    { metadata: { username: 'example', password: 'example' } },
    [json({ success: true, data: { quota: 50000000, used_quota: 0, username: 'fresh_user' } })],
  );
  assert.equal(usage.balance, '$100.00');
  assert.equal(usage.plan, 'fresh_user');
  assert.equal(usage.windows[0].display, '$100.00 / $100.00');
});

test('Usage timeouts stay strictly under Magpie 20s allowance deadline', () => {
  assert.ok(_internal.USAGE_BUDGET_TIMEOUT < 20_000);
  assert.ok(_internal.USAGE_STEP_TIMEOUT < _internal.USAGE_BUDGET_TIMEOUT);
  assert.ok(_internal.USAGE_STAT_TIMEOUT <= _internal.USAGE_STEP_TIMEOUT);
});

test('WAF-blocked balance falls back to /api/log/self/stat when billing endpoint fails', async () => {
  const { usage, calls } = await readUsage(
    { key: 'sk-example', metadata: { accessToken: 'example', userId: '123' } },
    [
      new Response('<!doctype html><html>waf</html>'),
      new Response('billing error', { status: 500 }),
      json({ success: true, data: { quota: 6000000 } }),
    ],
  );
  assert.equal(calls.length, 3);
  assert.ok(calls[0].url.endsWith('/api/user/self'));
  assert.ok(calls[1].url.endsWith('/v1/dashboard/billing/usage'));
  assert.ok(calls[2].url.endsWith('/api/log/self/stat'));
  assert.match(usage.error, /累计消耗 \$12\.00/);
  assert.match(usage.error, /滑动验证码拦截/);
});

test('usageOf respects host AbortSignal before and during requests', async () => {
  const preAborted = new AbortController();
  preAborted.abort('cancelled');
  const first = await readUsage(
    { key: 'sk-example', metadata: { accessToken: 'example', userId: '123' } },
    [],
    {},
    { signal: preAborted.signal },
  );
  assert.equal(first.calls.length, 0);
  assert.match(first.usage.error, /已取消/);

  const original = globalThis.fetch;
  const inFlightController = new AbortController();
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), signal: init?.signal });
    inFlightController.abort('host timeout');
    assert.equal(init?.signal?.aborted, true, 'in-flight fetch signal must abort immediately');
    throw new DOMException('Aborted', 'AbortError');
  };
  try {
    const res = await plugin.auth.usage(
      async () => ({
        key: 'sk-example',
        metadata: { accessToken: 'example', userId: '123', username: 'u', password: 'p' },
      }),
      {},
      { signal: inFlightController.signal },
    );
    assert.equal(seen.length, 1, 'must not issue signIn or spendOf calls after host abort');
    assert.match(res.error, /已取消/);
  } finally {
    globalThis.fetch = original;
  }
});

test('401 unauthorized client detected returns 400 with X-Magpie-Sign-In: kept while real 401 passes through', async (t) => {
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    await AgentRouterAuthPlugin();
  });
  const responses = [
    new Response(JSON.stringify({ error: { message: 'AgentRouter: unauthorized client detected, contact support' } }), {
      status: 401, headers: { 'content-type': 'application/json' },
    }),
    new Response('AgentRouter: unauthorized client detected', {
      status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' },
    }),
    new Response(JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad key' } }), {
      status: 401, headers: { 'content-type': 'application/json' },
    }),
    new Response('AgentRouter: unauthorized client detected', {
      status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' },
    }),
  ];
  globalThis.fetch = async () => responses.shift();
  const p = await AgentRouterAuthPlugin({ magpie: { option: () => false } });
  const loader = await p.auth.loader(async () => ({ key: 'sk-example' }), {});

  const quotaWords =
    /quota|insufficient|balance|credit|billing|out of budget|budget (exceeded|exhausted)|exceeded|rate.?limit|usage.?limit|limit.?reached|hit your .*limit|too many requests|overloaded|余额|额度|欠费|限流|频率|套餐|用量|上限/i;
  const signInGone = /sign-in has (?:expired|lapsed)|sign in again/i;

  for (let i = 0; i < 2; i++) {
    const res = await loader.fetch('https://agentrouter.org/v1/responses', { method: 'POST', body: '{}' });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('x-magpie-sign-in'), 'kept');
    const body = await res.json();
    assert.equal(body.error.code, 'unauthorized_client');
    assert.equal(body.error.type, 'agent_router_unauthorized_client');
    assert.match(body.error.message, /send-codex-headers/);
    assert.equal(quotaWords.test(body.error.message), false, 'must not contain quotaWords that trigger failover');
    assert.equal(signInGone.test(body.error.message), false, 'must not match signInGone');
  }

  const real401 = await loader.fetch('https://agentrouter.org/v1/responses', { method: 'POST', body: '{}' });
  assert.equal(real401.status, 401);
  assert.equal(real401.headers.get('x-magpie-sign-in'), null);
  assert.deepEqual(await real401.json(), { error: { code: 'invalid_api_key', message: 'bad key' } });

  const listed = await p.provider.models({}, { auth: { key: 'sk-example' } });
  assert.equal(listed[Symbol.for('magpie.fellBack')], true);
  assert.match(listed[Symbol.for('magpie.fellBackWhy')], /send-codex-headers/);
});

test('usage caches successful balance within 5-minute TTL and re-fetches after expiry', async () => {
  const auth = { key: 'sk-cache', metadata: { accessToken: 'tok-cache', userId: '101' } };
  let nowMs = 1_000_000;
  const usageCache = _internal.createUsageCache({ now: () => nowMs });
  const original = globalThis.fetch;
  const calls = [];
  const replies = [
    json({ success: true, data: { quota: 50000000, used_quota: 25000000, username: 'alice' } }),
    json({ success: true, data: { quota: 40000000, used_quota: 35000000, username: 'alice' } }),
  ];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), ...init });
    return replies.shift();
  };
  try {
    const first = await _internal.usageOf(async () => auth, {}, { usageCache });
    assert.equal(first.balance, '$100.00');
    assert.equal(calls.length, 1);

    // Mutate caller copy and advance 4 minutes: cache hit returns fresh clone without hitting network.
    first.windows[0].amount = 9999;
    nowMs += _internal.USAGE_BALANCE_CACHE_MS - 60_000;
    const second = await _internal.usageOf(async () => auth, {}, { usageCache });
    assert.equal(second.balance, '$100.00');
    assert.equal(second.windows[0].amount, 50);
    assert.equal(calls.length, 1);

    // Advance past 5-minute TTL: re-fetches /api/user/self.
    nowMs += 60_001;
    const third = await _internal.usageOf(async () => auth, {}, { usageCache });
    assert.equal(third.balance, '$80.00');
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = original;
  }
});

test('WAF block enters 10-minute cooldown, skips /api/user/self & login, and keeps querying spend', async () => {
  const p = await AgentRouterAuthPlugin();
  const auth = {
    key: 'sk-waf',
    metadata: { cookie: 'session=s1; acw_tc=expired', accessToken: 'tok-1', userId: '202', username: 'u', password: 'p' },
  };
  const first = await readUsage(
    auth,
    [
      new Response('<!doctype html><meta name="aliyun_waf_aa" content="abc">'),
      json({ success: true, data: { id: 202, username: 'u', quota: 0, used_quota: 0 } }),
      json({ total_usage: 51192 }),
    ],
    {},
    undefined,
    p,
  );
  assert.equal(first.calls.length, 3);
  assert.equal(first.usage.signIn, 'kept');
  assert.match(first.usage.error, /累计消耗 \$511\.92/);

  // Second call within cooldown skips /api/user/self and /api/user/login, reads /v1/dashboard/billing/usage only.
  const second = await readUsage(auth, [json({ total_usage: 52050 })], {}, undefined, p);
  assert.equal(second.calls.length, 1);
  assert.ok(second.calls[0].url.endsWith('/v1/dashboard/billing/usage'));
  assert.equal(second.usage.signIn, 'kept');
  assert.match(second.usage.error, /累计消耗 \$520\.50/);
  assert.match(second.usage.error, /冷却期内暂缓重试/);
  assert.match(second.usage.error, /登录响应未返回有效额度/);
});

test('password login ignores quota from an HTTP error response', async () => {
  const { usage } = await readUsage(
    { metadata: { username: 'example', password: 'sample' } },
    [json({ success: true, data: { quota: 500000, used_quota: 0 } }, 503)],
  );
  assert.equal(usage.balance, undefined);
  assert.match(usage.error, /HTTP 503/);
});

test('a failed password fallback preserves the self WAF cooldown', async () => {
  const p = await AgentRouterAuthPlugin();
  const auth = { key: 'sk-test', metadata: { accessToken: 'sample', username: 'example', password: 'sample' } };
  const first = await readUsage(auth, [
    new Response('<html>challenge</html>'),
    json({ success: false }, 503),
    json({ total_usage: 100 }),
  ], {}, undefined, p);
  assert.equal(first.usage.balance, undefined);
  assert.equal(first.usage.signIn, 'kept');
  assert.match(first.usage.error, /WAF challenge/);
  const next = await readUsage(auth, [json({ total_usage: 200 })], {}, undefined, p);
  assert.equal(next.calls.length, 1);
  assert.ok(next.calls[0].url.endsWith('/dashboard/billing/usage'));
  assert.match(next.usage.error, /冷却期内暂缓重试/);
});

for (const cancelled of [false, true]) {
  test('a confirmed WAF survives a spend timeout but respects explicit cancellation: ' + cancelled, async t => {
    const budget = new AbortController();
    const outer = new AbortController();
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', ms => ms === _internal.USAGE_BUDGET_TIMEOUT ? budget.signal : timeout(ms));
    const p = await AgentRouterAuthPlugin();
    const getAuth = async () => ({ userId: '42', accessToken: 'sample' });
    let reads = 0;
    t.mock.method(globalThis, 'fetch', async url => {
      if (url.endsWith('/user/self')) {
        reads++;
        return new Response('<html>slider</html>');
      }
      (cancelled ? outer : budget).abort();
      throw new Error('aborted');
    });
    const result = await p.auth.usage(getAuth, {}, { signal: outer.signal });
    assert.deepEqual(result.windows, []);
    if (cancelled) {
      assert.match(result.error, /已取消/);
      assert.equal(result.signIn, undefined);
    } else {
      assert.match(result.error, /WAF challenge, asks again/);
      assert.equal(result.signIn, 'kept');
    }
    t.mock.restoreAll();
    const next = await readUsage(await getAuth(), [json({data: {quota: 500000}})], {}, undefined, p);
    assert.equal(reads, 1);
    assert.match(next.usage.error, /冷却期/);
    assert.equal(next.calls.length, 1);
    assert.ok(next.calls[0].url.endsWith('/api/log/self/stat'));
  });
}

for (const firstToFinish of [0, 1]) {
  test('a newer balance wins over an older WAF response when request ' + (firstToFinish + 1) + ' finishes first', async t => {
    const p = await AgentRouterAuthPlugin();
    const getAuth = async () => ({ key: 'sk-test', metadata: { accessToken: 'sample' } });
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    const pending = [];
    globalThis.fetch = async url => {
      if (url.endsWith('/dashboard/billing/usage')) return json({ total_usage: 100 });
      return new Promise(resolve => pending.push(resolve));
    };
    const requests = [p.auth.usage(getAuth, {}), p.auth.usage(getAuth, {})];
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pending.length, 2);
    const responses = [new Response('<html>challenge</html>'), json({ data: { quota: 500000, used_quota: 0 } })];
    for (const i of [firstToFinish, 1 - firstToFinish]) {
      pending[i](responses[i]);
      await requests[i];
    }
    assert.equal((await requests[0]).signIn, 'kept');
    assert.equal((await requests[1]).balance, '$1.00');
    const cached = await readUsage(await getAuth(), [], {}, undefined, p);
    assert.equal(cached.usage.balance, '$1.00');
    assert.equal(cached.calls.length, 0);
  });
}

test('usage keys are stable only within one cache and preserve credential field boundaries', async () => {
  const cache = _internal.createUsageCache();
  const auth = { metadata: { username: 'example', password: 'sample' } };
  const key = await cache.keyFor({}, auth);
  assert.equal(await cache.keyFor({}, structuredClone(auth)), key);
  assert.notEqual(await _internal.createUsageCache().keyFor({}, auth), key);
  assert.notEqual(await cache.keyFor({ quotaPerUnit: 100 }, auth), key);
  assert.notEqual(
    await cache.keyFor({}, { metadata: { username: 'a\0b', password: 'c' } }),
    await cache.keyFor({}, { metadata: { username: 'a', password: 'b\0c' } }),
  );
});

test('changing a password invalidates the cached balance for the same user', async () => {
  const p = await AgentRouterAuthPlugin();
  const auth = { metadata: { username: 'example', password: 'first' } };
  const balance = quota => json({ success: true, data: { quota, used_quota: 0, username: 'example' } });
  const initial = await readUsage(auth, [balance(500000)], {}, undefined, p);
  assert.equal(initial.usage.balance, '$1.00');
  const cached = await readUsage(structuredClone(auth), [], {}, undefined, p);
  assert.equal(cached.calls.length, 0);
  assert.equal(cached.usage.balance, '$1.00');
  auth.metadata.password = 'second';
  const refreshed = await readUsage(auth, [balance(1000000)], {}, undefined, p);
  assert.equal(refreshed.calls.length, 1);
  assert.equal(refreshed.usage.balance, '$2.00');
});

test('Updating cookie, accessToken, userId, or site invalidates WAF cooldown immediately', async () => {
  const p = await AgentRouterAuthPlugin();
  const baseAuth = { key: 'sk-1', metadata: { cookie: 'session=old', accessToken: 'tok-1', userId: '303', site: 'org' } };
  await readUsage(baseAuth, [new Response('<!doctype html><html>waf</html>'), json({ total_usage: 1000 })], {}, undefined, p);

  const variants = [
    { ...baseAuth, metadata: { ...baseAuth.metadata, cookie: 'session=fresh; acw_tc=good' } },
    { ...baseAuth, metadata: { ...baseAuth.metadata, accessToken: 'tok-2' } },
    { ...baseAuth, metadata: { ...baseAuth.metadata, userId: '304' } },
    { ...baseAuth, metadata: { ...baseAuth.metadata, site: 'air' } },
  ];
  for (const nextAuth of variants) {
    const res = await readUsage(
      nextAuth,
      [json({ success: true, data: { quota: 25000000, used_quota: 5000000, username: 'recovered' } })],
      {},
      undefined,
      p,
    );
    assert.equal(res.calls.length, 1);
    assert.ok(res.calls[0].url.endsWith('/api/user/self'));
    assert.equal(res.usage.balance, '$50.00');
  }
});

test('Advancing past 10-minute WAF cooldown re-probes /api/user/self and clears cooldown on recovery', async () => {
  const auth = { key: 'sk-recover', metadata: { cookie: 'session=s', userId: '404' } };
  let nowMs = 5_000_000;
  const usageCache = _internal.createUsageCache({ now: () => nowMs });
  const original = globalThis.fetch;
  const calls = [];
  const replies = [
    new Response('<!doctype html><html>waf</html>'),
    json({ total_usage: 100 }),
    json({ total_usage: 200 }),
    json({ success: true, data: { quota: 60000000, used_quota: 10000000, username: 'back' } }),
  ];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return replies.shift();
  };
  try {
    const blocked = await _internal.usageOf(async () => auth, {}, { usageCache });
    assert.equal(blocked.signIn, 'kept');
    assert.equal(calls.length, 2);

    nowMs += _internal.USAGE_WAF_COOLDOWN_MS - 1_000;
    const cooled = await _internal.usageOf(async () => auth, {}, { usageCache });
    assert.match(cooled.error, /累计消耗 \$2\.00/);
    assert.equal(calls.length, 3);

    nowMs += 1_001;
    const recovered = await _internal.usageOf(async () => auth, {}, { usageCache });
    assert.equal(recovered.balance, '$120.00');
    assert.equal(calls.length, 4);
    assert.ok(calls[3].endsWith('/api/user/self'));

    // Now cached as success, not WAF.
    const cached = await _internal.usageOf(async () => auth, {}, { usageCache });
    assert.equal(cached.balance, '$120.00');
    assert.equal(calls.length, 4);
  } finally {
    globalThis.fetch = original;
  }
});

test('WAF error message matches Magpie passing & recovery contract without signInGone or password hint', async () => {
  const passing = /asks again/i;
  const readDeferred = /not read yet|doesn't read a saved account|isn't read|is left alone/i;
  const signInGone = /sign-in has (?:expired|lapsed)|sign in again/i;

  for (const replies of [
    [new Response('<!doctype html><html>waf</html>'), json({ total_usage: 51192 })],
    [new Response('<!doctype html><html>waf</html>'), new Response('err', { status: 500 })],
  ]) {
    const { usage } = await readUsage(
      { key: replies.length === 2 && replies[1].status === 200 ? 'sk-1' : undefined, metadata: { cookie: 'session=x', userId: '1' } },
      replies,
    );
    assert.equal(usage.signIn, 'kept');
    assert.match(usage.error, /滑动验证码拦截/);
    assert.match(usage.error, passing);
    assert.doesNotMatch(usage.error, readDeferred);
    assert.doesNotMatch(usage.error, signInGone);
    assert.doesNotMatch(usage.error, /站点用户名密码/);
    assert.match(usage.error, /控制台/);
    assert.match(usage.error, /cookie/i);
  }
});

test('Expired credential evicts cached balance, avoids cooldown, and stays non-transient', async () => {
  const auth = { key: 'sk-exp', metadata: { accessToken: 'tok-exp', userId: '505' } };
  let nowMs = 9_000_000;
  const usageCache = _internal.createUsageCache({ now: () => nowMs });
  const original = globalThis.fetch;
  const calls = [];
  const replies = [
    json({ success: true, data: { quota: 10000000, used_quota: 0, username: 'ok' } }),
    json({ success: false, message: 'access token 无效' }),
    json({ total_usage: 500 }),
    json({ success: false, message: 'access token 无效' }),
    json({ total_usage: 600 }),
  ];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return replies.shift();
  };
  try {
    const okRes = await _internal.usageOf(async () => auth, {}, { usageCache });
    assert.equal(okRes.balance, '$20.00');
    assert.equal(usageCache.size(), 1);

    nowMs += _internal.USAGE_BALANCE_CACHE_MS + 1;
    const exp1 = await _internal.usageOf(async () => auth, {}, { usageCache });
    assert.equal(exp1.signIn, undefined);
    assert.doesNotMatch(exp1.error, /asks again/i);
    assert.match(exp1.error, /站点拒绝了余额查询凭据/);
    assert.equal(usageCache.size(), 0);

    // Must not enter WAF cooldown: next call retries /api/user/self immediately.
    const exp2 = await _internal.usageOf(async () => auth, {}, { usageCache });
    assert.equal(exp2.signIn, undefined);
    assert.equal(calls.filter(u => u.endsWith('/api/user/self')).length, 3);
  } finally {
    globalThis.fetch = original;
  }
});

test('userHeaders and signIn omit Codex headers by default while honoring safe account overrides', async () => {
  const defaultHeaders = _internal.userHeaders({}, { metadata: { accessToken: 'tok', userId: '99', cookie: 'session=s' } });
  assert.equal(defaultHeaders['User-Agent'], 'Mozilla/5.0');
  assert.equal(defaultHeaders.Accept, 'application/json');
  assert.equal(defaultHeaders.originator, undefined);
  assert.equal(defaultHeaders.Authorization, 'tok');
  assert.equal(defaultHeaders['New-Api-User'], '99');
  assert.equal(defaultHeaders.Cookie, 'session=s');

  const customHeaders = _internal.userHeaders({}, {
    metadata: {
      accessToken: 'tok',
      userId: '99',
      cookie: 'session=real',
      headers: [
        'User-Agent: CustomBrowser/1.0',
        'X-Custom-Site: 1',
        'Cookie: evil=1',
        'Authorization: Bearer evil',
        'New-Api-User: 0',
      ].join('\n'),
    },
  });
  assert.equal(customHeaders['User-Agent'], 'CustomBrowser/1.0');
  assert.equal(customHeaders['X-Custom-Site'], '1');
  assert.equal(customHeaders.Cookie, 'session=real');
  assert.equal(customHeaders.Authorization, 'tok');
  assert.equal(customHeaders['New-Api-User'], '99');
  assert.equal(customHeaders.originator, undefined);

  // Verify signIn also omits codex_cli_rs / originator and preserves non-reserved metadata.headers.
  const { calls } = await readUsage(
    { metadata: { username: 'u', password: 'p', headers: 'X-Login-Trace: ok\noriginator:' } },
    [json({ success: true, data: { quota: 500000, used_quota: 0, username: 'u' } })],
  );
  assert.equal(calls[0].headers['User-Agent'], 'Mozilla/5.0');
  assert.equal(calls[0].headers.originator, undefined);
  assert.equal(calls[0].headers['X-Login-Trace'], 'ok');
});

test('probes sharing a grant keep their start order and cannot overwrite a later balance', () => {
  const cache = _internal.createUsageCache();
  const earlier = cache.beginProbe('account');
  const later = cache.beginProbe('account');
  const grant = cache.refreshBalance('account');
  assert.equal(later.finish(true, grant), true);
  assert.equal(earlier.finish(true, grant), false);
  const shared = cache.beginProbe('account');
  const next = cache.refreshBalance('account');
  assert.equal(cache.beginProbe('account').finish(true), true);
  assert.equal(shared.finish(true, next), false);
});

test('createUsageCache evicts the oldest entry when reaching maxEntries', () => {
  let nowMs = 1_000;
  const cache = _internal.createUsageCache({ now: () => nowMs, maxEntries: 3 });
  cache.setBalance('k1', { balance: '$1.00', windows: [] });
  cache.setWaf('k2');
  cache.setBalance('k3', { balance: '$3.00', windows: [] });
  assert.equal(cache.size(), 3);

  cache.setBalance('k4', { balance: '$4.00', windows: [] });
  assert.equal(cache.size(), 3);
  assert.equal(cache.get('k1'), null);
  assert.equal(cache.get('k2')?.kind, 'waf');
  assert.equal(cache.get('k3')?.usage.balance, '$3.00');
  assert.equal(cache.get('k4')?.usage.balance, '$4.00');
});
