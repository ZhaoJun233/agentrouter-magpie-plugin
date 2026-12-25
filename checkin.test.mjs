import test from "node:test";
import assert from "node:assert/strict";
import plugin from "./index.mjs";

const SITE = "https://agentrouter.org";
const state = "state-for-this-attempt";
const callback = SITE + "/oauth/github?code=fresh-code&state=" + state;
const githubCookie = "user_session=github-secret; logged_in=yes";
const account = { type: "api", key: "sk-inference", metadata: {
  userId: "42", accessToken: "site-secret", cookie: "session=old-site-session", githubCookie,
} };
const json = (data, headers = {}) => new Response(JSON.stringify(data), {headers: {"content-type": "application/json", ...headers}});

async function run(auth, routes = []) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const call = {url: new URL(String(url)), init, headers: new Headers(init.headers)};
    calls.push(call);
    assert.ok(routes.length, "unexpected request: " + call.url.origin + call.url.pathname);
    return routes.shift()(call);
  };
  try {
    const p = await plugin();
    const result = await p.auth.checkin(async () => auth, {});
    assert.equal(routes.length, 0, "all expected requests were made");
    return {result, calls};
  } finally { globalThis.fetch = real; }
}

function start() {
  return [
    ({url, headers}) => {
      assert.equal(url.href, SITE + "/api/status");
      assert.equal(headers.get("cookie"), null);
      assert.equal(headers.get("authorization"), null);
      return json({success: true, data: {github_oauth: true, github_client_id: "ar-app"}});
    },
    ({url, headers}) => {
      assert.equal(url.pathname, "/api/oauth/state");
      assert.equal(url.searchParams.get("mode"), "login");
      assert.equal(headers.get("cookie"), null);
      return json({success: true, data: state}, {"set-cookie": "session=oauth-state-session; Path=/; HttpOnly"});
    },
  ];
}
function redirect(location = callback) {
  return ({url, init, headers}) => {
    assert.equal(url.origin, "https://github.com");
    assert.equal(url.pathname, "/login/oauth/authorize");
    assert.equal(url.searchParams.get("client_id"), "ar-app");
    assert.equal(url.searchParams.get("state"), state);
    assert.equal(headers.get("cookie"), githubCookie);
    assert.equal(headers.get("authorization"), null);
    assert.equal(init.redirect, "manual");
    return new Response(null, {status: 302, headers: {location}});
  };
}
function redeem(data) {
  return ({url, headers, init}) => {
    assert.equal(url.origin, SITE);
    assert.equal(url.pathname, "/api/oauth/github");
    assert.equal(url.searchParams.get("code"), "fresh-code");
    assert.equal(url.searchParams.get("state"), state);
    assert.equal(url.searchParams.get("mode"), "login");
    assert.equal(headers.get("cookie"), "session=oauth-state-session");
    assert.equal(headers.get("authorization"), null);
    assert.equal(init.redirect, "manual");
    return json({success: true, data}, {"set-cookie": "session=new-login; HttpOnly"});
  };
}

test("GitHub-only accounts without a GitHub session are actionable, not successful", async () => {
  const {githubCookie: _, ...metadata} = account.metadata;
  const {result, calls} = await run({...account, metadata});
  assert.equal(result.outcome, "ineligible");
  assert.match(result.message, /GitHub/);
  assert.equal(calls.length, 0);
});

test("a fresh GitHub OAuth login claims only the nested reward marker", async () => {
  const {result} = await run(account, [...start(), redirect(), redeem({id: 42, checked_in: true})]);
  assert.equal(result.outcome, "claimed");
});

test("flat metadata also supports GitHub check-in", async () => {
  const {result} = await run({type: "api", ...account.metadata}, [...start(), redirect(), redeem({id: 42, checked_in: true})]);
  assert.equal(result.outcome, "claimed");
});

test("explicit false reports no new grant, not an invented previous payout", async () => {
  const {result} = await run(account, [...start(), redirect(), redeem({id: 42, checked_in: false})]);
  assert.equal(result.outcome, "done");
  assert.doesNotMatch(result.message, /已发放|已到账/);
});

for (const value of [undefined, "true", 1, null]) {
  test("missing/non-boolean reward marker is not success: " + value, async () => {
    const {result} = await run(account, [...start(), redirect(), redeem({id: 42, checked_in: value})]);
    assert.equal(result.outcome, "failed");
  });
}

test("a different GitHub account never marks the configured account as claimed", async () => {
  const {result} = await run(account, [...start(), redirect(), redeem({id: 99, checked_in: true})]);
  assert.equal(result.outcome, "ineligible");
  assert.match(result.message, /账号/);
});

test("missing expected site identity refuses to perform OAuth", async () => {
  const {result} = await run({...account, metadata: {...account.metadata, userId: ""}});
  assert.equal(result.outcome, "ineligible");
});

for (const location of [
  "https://evil.example/oauth/github?code=fresh-code&state=" + state,
  "https://github.com.evil.example/oauth/github?code=fresh-code&state=" + state,
  "http://github.com/login/oauth/authorize?state=" + state,
  SITE + "/oauth/github?code=fresh-code&state=other-state",
  SITE + "/other?code=fresh-code&state=" + state,
  SITE + "/oauth/github?state=" + state,
  "https://user:secret@agentrouter.org/oauth/github?code=fresh-code&state=" + state,
]) {
  test("rejects unsafe/invalid OAuth callback: " + location, async () => {
    const {result, calls} = await run(account, [...start(), redirect(location)]);
    assert.notEqual(result.outcome, "claimed");
    assert.notEqual(result.outcome, "done");
    assert.equal(calls.length, 3);
    assert.doesNotMatch(result.message, /fresh-code|github-secret|site-secret/);
  });
}

test("expired GitHub session returns a manual re-login requirement", async () => {
  const {result} = await run(account, [...start(), redirect("https://github.com/login?return_to=test")]);
  assert.equal(result.outcome, "ineligible");
});

test("only a matching OAuth denial stops retries, without redeeming a code", async () => {
  for (const [query, outcome] of [
    ["state=" + state + "&error=access_denied&error_description=private-detail", "ineligible"],
    ["state=other&error=access_denied", "failed"],
    ["state=" + state + "&error=temporarily_unavailable", "failed"],
    ["state=" + state + "&error=access_denied&code=unexpected", "failed"],
  ]) {
    const { result, calls } = await run(account, [...start(), redirect(SITE + "/oauth/github?" + query)]);
    assert.equal(result.outcome, outcome);
    assert.equal(calls.length, 3);
    assert.doesNotMatch(result.message, /private-detail|unexpected/);
  }
});

test("GitHub consent/2FA HTML is not treated as a completed login", async () => {
  const {result} = await run(account, [...start(), () => new Response("<html>Authorize / 2FA</html>")]);
  assert.equal(result.outcome, "ineligible");
});

test("network failures stay retryable and do not echo cookies", async () => {
  const {result} = await run(account, [() => {throw new Error("network github-secret");}]);
  assert.equal(result.outcome, "failed");
  assert.doesNotMatch(result.message, /github-secret/);
});

test("legacy login also reads data.checked_in", async () => {
  const auth = {metadata: {username: "legacy", ["pass" + "word"]: "test-only"}};
  const {result} = await run(auth, [() => json({success: true, data: {id: 42, checked_in: true}})]);
  assert.equal(result.outcome, "claimed");
});

test("legacy login treats site errors as failures even with a reward or password message", async () => {
  const auth = { metadata: { username: "legacy", password: "test-only" } };
  for (const [status, body] of [
    [500, { success: false, message: "服务器内部错误" }],
    [503, { success: true, data: { checked_in: true } }],
    [200, { success: "false", data: { id: 42, checked_in: true } }],
    [200, { data: { id: 42, checked_in: true } }],
    [500, { success: false, message: "密码错误" }],
    [401, { success: false, message: "unauthorized client detected" }],
    [200, { success: false, message: "服务器内部错误" }],
    [200, { success: false, message: "password login temporarily unavailable" }],
  ]) {
    const { result } = await run(auth, [() => Response.json(body, { status })]);
    assert.equal(result.outcome, "failed");
    assert.equal(result.signIn, undefined);
  }
});

test("legacy login expires only on an explicit credential rejection", async () => {
  const auth = { metadata: { username: "legacy", password: "test-only" } };
  for (const [status, message] of [
    [200, "用户名或密码错误，或用户已被封禁"], [200, "Incorrect password"], [401, "Invalid credentials"],
    [200, "用户名或密码不对"], [200, "密码不匹配"], [200, "Invalid username/password"], [200, "User has been banned"],
  ]) {
    const { result } = await run(auth, [() => Response.json({ success: false, message }, { status })]);
    assert.equal(result.outcome, "ineligible");
    assert.equal(result.signIn, "expired");
  }
});

test("blank saved GitHub Cookies retain the legacy login fallback", async () => {
  for (const githubCookie of [undefined, null, "", "   ", " \t\r\n "]) {
    const metadata = { username: "legacy", ["pass" + "word"]: "test-only" };
    for (const auth of [{ metadata, githubCookie }, { metadata: { ...metadata, githubCookie } }]) {
      const { result, calls } = await run(auth, [() => json({ success: true, data: { id: 42, checked_in: true } })]);
      assert.equal(result.outcome, "claimed");
      assert.equal(calls.length, 1);
      assert.equal(new URL(calls[0].url).pathname, "/api/user/login");
    }
  }
});

test("malformed saved GitHub Cookies cannot fall back to legacy credentials", async () => {
  for (const githubCookie of [123, {}, [], "\r", "\v", " ".repeat(32 * 1024 + 1), "session=site-only"]) {
    const metadata = { username: "legacy", ["pass" + "word"]: "test-only" };
    for (const auth of [{ metadata, githubCookie }, { metadata: { ...metadata, githubCookie } }]) {
      const { result, calls } = await run(auth);
      assert.equal(result.outcome, "ineligible");
      assert.equal(calls.length, 0);
    }
  }
});

test("legacy login without a reward marker is not done", async () => {
  const auth = {metadata: {username: "legacy", ["pass" + "word"]: "test-only"}};
  const {result} = await run(auth, [() => json({success: true, data: {id: 42}})]);
  assert.equal(result.outcome, "failed");
});

test("first login excludes optional GitHub Cookie setup", async () => {
  for (const method of (await plugin()).auth.methods) {
    assert.equal(method.prompts?.some(p => p.key === "githubCookie") ?? false, false);
  }
});

test("GitHub authorization keeps the site session without configuring GitHub cookie", async () => {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push(u.pathname);
    assert.doesNotMatch(JSON.stringify(init), /github-secret/);
    if (u.pathname === "/api/oauth/state") return json({success:true, data:state});
    if (u.pathname === "/api/status") return json({success:true,data:{github_oauth:true,github_client_id:"ar-app",server_address:SITE}});
    if (u.pathname === "/api/oauth/github") return json({success:true,data:{id:42}}, {"set-cookie":"session=site-session"});
    if (u.pathname === "/api/token/") return json({success:true,data:[{status:1,key:"key-for-test"}]});
    throw new Error("unexpected request");
  };
  try {
    const p = await plugin();
    const method = p.auth.methods.find(m => m.type === "oauth");
    const flow = await method.authorize({site:"org",accessToken:"site-token",githubCookie});
    const result = await flow.callback(`${SITE}/oauth/github/magpie?code=fresh-code&state=${state}`);
    assert.equal(result.type, "success");
    assert.equal(Object.hasOwn(result.metadata, "githubCookie"), false);
    assert.equal(result.metadata.cookie, "session=site-session");
    assert.equal(result.metadata.accessToken, "site-token");
    assert.equal(calls.length, 4);
  } finally { globalThis.fetch = real; }
});

test("invalid site-only cookie never initiates OAuth", async () => {
  const {result, calls} = await run({...account,metadata:{...account.metadata,githubCookie:"session=site-only"}});
  assert.equal(result.outcome,"ineligible");
  assert.equal(calls.length,0);
});

test("Cookie JSON exports filter non-GitHub domains", async () => {
  const exported = JSON.stringify([
    {name:"user_session",value:"github-secret",domain:".github.com"},
    {name:"logged_in",value:"yes",domain:"github.com"},
    {name:"session",value:"never-send-to-github",domain:"agentrouter.org"},
  ]);
  const {result} = await run({...account,metadata:{...account.metadata,githubCookie:exported}}, [...start(),redirect(),redeem({id:42,checked_in:true})]);
  assert.equal(result.outcome,"claimed");
});

for (const status of [403,429,500]) {
  test("GitHub HTTP failure stays retryable: " + status, async () => {
    const {result} = await run(account,[...start(),()=>new Response("blocked",{status})]);
    assert.equal(result.outcome,"failed");
  });
}

test("OAuth state without its session is rejected before contacting GitHub", async () => {
  const routes = start();
  routes[1] = () => json({success:true,data:state});
  const {result,calls} = await run(account,routes);
  assert.equal(result.outcome,"failed");
  assert.equal(calls.length,2);
});

test("GitHub redirect loops are bounded", async () => {
  const location = "https://github.com/login/oauth/authorize?client_id=ar-app&state=" + state;
  const {result,calls} = await run(account,[...start(),...Array.from({length:5},()=>redirect(location))]);
  assert.equal(result.outcome,"failed");
  assert.equal(calls.length,7);
});

test("saved GitHub Cookie validation rejects malformed data before every network call", async () => {
  for (const cookie of [
    "   ", "user_session=", "user_session=synthetic; logged_in=no", "user_session=synthetic\r\nX-Test: injection",
    "Cookie: user_session=" + "x".repeat(32 * 1024),
    JSON.stringify([{ name: "user_session", value: "synthetic\r\nX-Test: injection", domain: ".github.com" }]),
    JSON.stringify([{ name: "user_session", value: "synthetic", domain: "github.com.evil.invalid" }]),
  ]) {
    for (const auth of [{ ...account, githubCookie: cookie }, { ...account, metadata: { ...account.metadata, githubCookie: cookie } }]) {
      const { result, calls } = await run(auth);
      assert.equal(result.outcome, "ineligible");
      assert.equal(calls.length, 0);
      assert.ok(!result.message.includes("synthetic"));
    }
  }
});

test("explicit skip ignores hidden Cookie metadata without attempting OAuth", async () => {
  for (const auth of [
    { ...account, githubCookieMode: "skip", githubCookie: "user_session=synthetic" },
    { ...account, metadata: { ...account.metadata, githubCookieMode: "skip" } },
  ]) {
    const { result, calls } = await run(auth);
    assert.equal(result.outcome, "ineligible");
    assert.equal(calls.length, 0);
  }
});

test("saved GitHub Cookie table and header normalize to the same outgoing value", async () => {
  for (const cookie of [
    "Cookie: " + githubCookie,
    "user_session\tgithub-secret\t.github.com\t/\nlogged_in\tyes\t.github.com\t/\nforeign\tsynthetic-private\tevil.invalid\t/",
  ]) {
    const auth = { ...account, metadata: { ...account.metadata, githubCookie: cookie } };
    const { result } = await run(auth, [...start(), redirect(), redeem({ id: 42, checked_in: true })]);
    assert.equal(result.outcome, "claimed");
  }
});

const legacy = { userId: "42", username: "legacy", password: "test-only" };
const quota = (n, extra = {}) => json({ success: true, data: { id: 42, quota: n * 500000, used_quota: 0, ...extra } });

async function fixture(t, fetch) {
  t.mock.method(globalThis, "fetch", fetch);
  const { auth } = await plugin();
  return {
    check: (a = account, signal) => auth.checkin(async () => a, {}, { signal }),
    usage: (a = account, signal) => auth.usage(async () => a, {}, { signal }),
  };
}

function githubRoutes(markers, self) {
  const routes = markers.flatMap(checked_in => [...start(), redirect(), redeem({ id: 42, checked_in })]);
  return async (url, init) => {
    if (url.endsWith("/api/user/self")) return self();
    return routes.shift()({ url: new URL(url), init, headers: new Headers(init.headers) });
  };
}

test("ten concurrent OAuth calls share one attempt, then manual rechecks run normally", async t => {
  const { check } = await fixture(t, githubRoutes([true, false]));
  const results = await Promise.all(Array.from({ length: 10 }, () => check(structuredClone(account))));
  assert.deepEqual(results.map(r => r.outcome), Array(10).fill("claimed"));
  assert.equal(globalThis.fetch.mock.callCount(), 4);
  assert.equal((await check()).outcome, "done");
});

test("only a confirmed reward refreshes balance, while the aside stays dynamic on cache hits", async t => {
  let reads = 0;
  const { check, usage } = await fixture(t, githubRoutes([false, true, false, undefined], () => quota(++reads)));
  const before = await usage();
  assert.equal(before.windows.length, 1);
  assert.equal((await check()).outcome, "done");
  const done = await usage();
  assert.deepEqual(done.windows[0], before.windows[0]);
  assert.match(done.windows[1].display, /^本次未新增额度 · \d\d:\d\d$/);
  assert.equal(reads, 1);
  assert.equal((await check()).outcome, "claimed");
  const after = await usage();
  assert.equal(after.balance, "$2.00");
  assert.deepEqual(after.windows[1], { name: "签到奖励", aside: true, display: after.windows[1].display });
  assert.match(after.windows[1].display, /^今日已确认到账 · \d\d:\d\d$/);
  after.windows[1].display = "mutated";
  for (const outcome of ["done", "failed"]) {
    assert.equal((await check()).outcome, outcome);
    const current = await usage();
    assert.equal(current.windows.length, 2);
    assert.match(current.windows[1].display, /今日已确认到账/);
    assert.doesNotMatch(JSON.stringify(current), /secret|fresh-code|session/);
  }
  assert.equal(reads, 2);
  for (const change of [{ githubCookie: "user_session=other" }, { userId: "43" }, { site: "air" }, { accessToken: "other" }]) {
    assert.equal((await usage({ ...account.metadata, ...change })).windows.length, 1);
  }
  assert.equal((await (await plugin()).auth.usage(async () => account, {})).windows.length, 1);
});

test("a pre-reward balance probe cannot repopulate the cache after a claim", async t => {
  let release;
  const { usage, check } = await fixture(t, githubRoutes([true], () => release ? quota(2) : new Promise(r => { release = r; })));
  const pending = usage();
  await new Promise(setImmediate);
  assert.equal((await check()).outcome, "claimed");
  release(quota(1));
  const stale = await pending;
  assert.equal(stale.balance, undefined);
  assert.deepEqual(stale.windows, []);
  assert.equal(stale.signIn, "kept");
  assert.equal((await usage()).balance, "$2.00");
});

test("a late self response returns the newer verified login balance and its reward", async t => {
  const auth = { ...legacy, accessToken: "test-token" };
  let started, release;
  const ready = new Promise(resolve => { started = resolve; });
  const { usage, check } = await fixture(t, async url => {
    if (url.endsWith("/login")) return quota(4, { checked_in: true });
    started();
    return new Promise(resolve => { release = resolve; });
  });
  const pending = usage(auth);
  await ready;
  assert.equal((await check(auth)).outcome, "claimed");
  release(quota(1));
  const read = await pending;
  assert.equal(read.balance, "$4.00");
  assert.match(read.windows[1].display, /已确认到账/);
  assert.deepEqual(await usage(auth), read);
  assert.equal(globalThis.fetch.mock.callCount(), 2);
});

test("a failed self read cannot trigger another login after an overlapping claim", async t => {
  const auth = { ...legacy, accessToken: "test-token" };
  let started, release, logins = 0;
  const ready = new Promise(resolve => { started = resolve; });
  const { usage, check } = await fixture(t, async url => {
    if (url.endsWith("/login")) return quota(4, { checked_in: ++logins === 1 });
    started();
    return new Promise(resolve => { release = resolve; });
  });
  const pending = usage(auth);
  await ready;
  assert.equal((await check(auth)).outcome, "claimed");
  release(new Response(null, { status: 503 }));
  const read = await pending;
  assert.equal(read.balance, "$4.00");
  assert.equal(logins, 1);
});

test("a claim preserves an active WAF cooldown and never decorates a failed read", async t => {
  let reads = 0;
  const oauth = githubRoutes([true], () => { reads++; return new Response("<html>challenge</html>"); });
  const { usage, check } = await fixture(t, (url, init) => url.endsWith("/billing/usage") ? json({ total_usage: 1 }) : oauth(url, init));
  assert.equal((await usage()).signIn, "kept");
  assert.equal((await check()).outcome, "claimed");
  const result = await usage();
  assert.equal(result.signIn, "kept");
  assert.deepEqual(result.windows, []);
  assert.equal(reads, 1);
});

test("legacy fallback and ten concurrent check-ins share one login and cache its balance", async t => {
  const { usage, check } = await fixture(t, async () => quota(3, { checked_in: true }));
  const [read, ...checks] = await Promise.all([usage(legacy), ...Array.from({ length: 10 }, () => check({ ...legacy }))]);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  assert.ok(checks.every(r => r.outcome === "claimed"));
  assert.match(read.windows[1].display, /确认到账/);
  assert.equal((await usage(legacy)).balance, "$3.00");
  assert.equal(globalThis.fetch.mock.callCount(), 1);
});

for (const [first, second] of [["check", "check"], ["usage", "check"], ["check", "usage"]]) {
  test("staggered legacy " + second + " joins the in-flight " + first + " login", async t => {
    let started, release, calls = 0;
    const ready = new Promise(resolve => { started = resolve; });
    const client = await fixture(t, async () => {
      if (++calls > 1) return quota(2, { checked_in: false });
      started();
      return new Promise(resolve => { release = resolve; });
    });
    const one = client[first](legacy);
    await ready;
    const two = client[second]({ ...legacy });
    await new Promise(setImmediate);
    release(quota(3, { checked_in: second !== "usage" }));
    const results = await Promise.all([one, two]);
    assert.equal(calls, 1);
    assert.equal(results[1].outcome ?? results[1].balance, second === "usage" ? "$3.00" : "claimed");
    assert.equal((await client.check(legacy)).outcome, "done");
    assert.equal(calls, 2);
  });
}

test("legacy identity switches isolate cached balances and retain each user's same-day claim", async t => {
  const auth = { ...legacy, userId: "" };
  let id = 42, claimed = true;
  const { usage, check } = await fixture(t, async () => quota(id === 42 ? 1 : 8, {
    id, username: "user" + id, checked_in: claimed,
  }));
  assert.match((await usage(auth)).windows[1].display, /已确认到账/);
  claimed = false;
  id = 88;
  assert.equal((await check(auth)).outcome, "done");
  const other = await usage(auth);
  assert.equal(other.plan, "user88");
  assert.equal(other.balance, "$8.00");
  assert.match(other.windows[1].display, /未新增/);
  id = 42;
  assert.equal((await check(auth)).outcome, "done");
  const original = await usage(auth);
  assert.equal(original.plan, "user42");
  assert.match(original.windows[1].display, /已确认到账/);
});

test("a new legacy identity invalidates an in-flight balance even when no credit is granted", async t => {
  const auth = { ...legacy, userId: "", accessToken: "test-token" };
  let started, release, logins = 0;
  const ready = new Promise(resolve => { started = resolve; });
  const { usage, check } = await fixture(t, async url => {
    if (url.endsWith("/login")) return ++logins === 1 ? quota(0, { checked_in: true }) : quota(8, { id: 88, checked_in: false });
    started();
    return new Promise(resolve => { release = resolve; });
  });
  assert.equal((await check(auth)).outcome, "claimed");
  const pending = usage(auth);
  await ready;
  assert.equal((await check(auth)).outcome, "done");
  release(quota(1, { id: 42 }));
  const current = await pending;
  assert.equal(current.balance, "$8.00");
  assert.match(current.windows[1].display, /未新增/);
  assert.deepEqual(await usage(auth), current);
});

test("a late fallback and a manual grant cannot shorten an established WAF cooldown", async t => {
  const auth = { ...legacy, accessToken: "test-token" };
  let now = 1_800_000_000_000, started, release, reads = 0, logins = 0;
  t.mock.method(Date, "now", () => now);
  const ready = new Promise(resolve => { started = resolve; });
  const { usage, check } = await fixture(t, async url => {
    if (url.endsWith("/user/self")) {
      if (++reads > 1) return new Response("<html>slider</html>");
      started();
      return new Promise(resolve => { release = resolve; });
    }
    if (url.endsWith("/login")) {
      if (++logins === 1) return new Response(null, { status: 503 });
      return quota(4, { checked_in: true });
    }
    return json({ data: { quota: 500000 } });
  });
  const pending = usage(auth);
  await ready;
  assert.equal((await usage(auth)).signIn, "kept");
  assert.match((await usage(auth)).error, /冷却期/);
  release(new Response(null, { status: 503 }));
  assert.equal((await pending).signIn, "kept");
  assert.equal(logins, 1, "do not begin a fallback login during cooldown");
  assert.equal((await check(auth)).outcome, "claimed");
  now += 6 * 60_000;
  const cooled = await usage(auth);
  assert.match(cooled.error, /冷却期/);
  assert.deepEqual(cooled.windows, []);
  assert.equal(reads, 2);
  assert.equal(logins, 2);
  now += 4 * 60_000;
  await usage(auth);
  assert.equal(reads, 3);
});

test("a legacy balance fallback records a grant independently of the manual hook", async t => {
  let attempts = 0;
  const { usage, check } = await fixture(t, async () => quota(4, { checked_in: ++attempts === 1 }));
  const first = await usage(legacy);
  assert.match(first.windows[1].display, /确认到账/);
  assert.equal((await check(legacy)).outcome, "done");
  assert.deepEqual(await usage(legacy), first);
  assert.equal(globalThis.fetch.mock.callCount(), 2);
});

for (const cancel of ["usage", "checkin"]) {
  test("cancelling " + cancel + " leaves the other legacy login waiter running", async t => {
    let release, started, shared;
    const ready = new Promise(resolve => { started = resolve; });
    const { usage, check } = await fixture(t, (url, init) => {
      shared = init.signal;
      started();
      return new Promise(resolve => { release = resolve; });
    });
    const controller = new AbortController();
    const read = usage(legacy, cancel === "usage" ? controller.signal : undefined);
    const action = check(legacy, cancel === "checkin" ? controller.signal : undefined);
    await ready;
    await new Promise(setImmediate);
    controller.abort();
    assert.equal(shared.aborted, false);
    release(quota(4, { checked_in: true }));
    if (cancel === "usage") {
      assert.match((await read).error, /取消/);
      assert.equal((await action).outcome, "claimed");
    } else {
      assert.equal((await action).outcome, "failed");
      assert.match((await read).windows[1].display, /确认到账/);
    }
    assert.equal(globalThis.fetch.mock.callCount(), 1);
  });
}

test("a fallback claim without quota still caches the self WAF cooldown", async t => {
  const auth = { ...legacy, accessToken: "test-token" };
  const paths = [];
  const { usage } = await fixture(t, async url => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === "/api/user/self") return new Response("<html>slider</html>");
    if (path === "/api/user/login") return quota(0, { checked_in: true });
    return json({ data: { quota: 500000 } });
  });
  assert.deepEqual((await usage(auth)).windows, []);
  assert.match((await usage(auth)).error, /冷却期/);
  assert.deepEqual(paths, ["/api/user/self", "/api/user/login", "/api/log/self/stat", "/api/log/self/stat"]);
});

test("distinct sites, user IDs and GitHub credentials never share an attempt", async t => {
  const { check } = await fixture(t, async () => new Response("temporary", { status: 503 }));
  const inputs = [{}, { site: "air" }, { userId: "43" }, { githubCookie: "user_session=other" }];
  const attempts = await Promise.all(inputs.map(change => check({ ...account.metadata, ...change })));
  assert.ok(attempts.every(r => r.outcome === "failed"));
  assert.equal(globalThis.fetch.mock.callCount(), 4);
  await check();
  assert.equal(globalThis.fetch.mock.callCount(), 5);
});

test("mismatched legacy login can still supply balance but cannot earn a reward for this account", async t => {
  const { usage, check } = await fixture(t, async () => quota(4, { checked_in: true, id: 88 }));
  const read = await usage(legacy);
  assert.equal(read.balance, "$4.00");
  assert.equal(read.windows.length, 1);
  assert.equal((await check(legacy)).outcome, "ineligible");
  assert.equal((await usage(legacy)).windows.length, 1);
});

test("a mismatched balance never displays an existing reward for the configured ID", async t => {
  let calls = 0;
  const { usage, check } = await fixture(t, async () => ++calls === 1
    ? quota(0, { checked_in: true })
    : quota(4, { id: 88, checked_in: false }));
  assert.equal((await check(legacy)).outcome, "claimed");
  const read = await usage(legacy);
  assert.equal(read.balance, "$4.00");
  assert.equal(read.windows.length, 1);
  assert.deepEqual(await usage(legacy), read);
});

test("unverified legacy IDs cannot confirm rewards", async () => {
  for (const id of [undefined, 0, 1.5, [42], " 42 ", 2 ** 53]) {
    const { result } = await run(legacy, [() => quota(1, { id, checked_in: true })]);
    assert.equal(result.outcome, "failed");
  }
});

test("a legacy claim caches only the new session read when login omits quota", async t => {
  const { usage } = await fixture(t, async url => url.endsWith("/login")
    ? json({ success: true, data: { id: 42, checked_in: true } }, { "set-cookie": "session=test-only; HttpOnly" })
    : quota(3));
  const read = await usage(legacy);
  assert.equal(read.balance, "$3.00");
  assert.match(read.windows[1].display, /确认到账/);
  assert.deepEqual(await usage(legacy), read);
  assert.equal(globalThis.fetch.mock.callCount(), 2);
});

test("legacy quota without a success flag stays readable but cannot confirm a grant", async t => {
  const { usage } = await fixture(t, async () => json({ data: { id: 42, checked_in: true, quota: 500000, used_quota: 0 } }));
  const read = await usage(legacy);
  assert.equal(read.balance, "$1.00");
  assert.equal(read.windows.length, 1);
});

test("a late login after all waiters cancel cannot grant or seed the balance cache", async t => {
  const controller = new AbortController();
  let release, calls = 0;
  const { check, usage } = await fixture(t, async () => {
    if (++calls > 1) return quota(2, { checked_in: false });
    controller.abort();
    return new Promise(resolve => { release = resolve; });
  });
  assert.equal((await check(legacy, controller.signal)).outcome, "failed");
  release(quota(1, { checked_in: true }));
  const read = await usage(legacy);
  assert.equal(read.balance, "$2.00");
  assert.match(read.windows[1].display, /未新增/);
});

test("GitHub captcha and consent are distinct, and an invalid ID never confirms a reward", async () => {
  const blocked = await run(account, [...start(), () => new Response("<html>captcha required</html>")]);
  assert.equal(blocked.result.outcome, "captcha");
  const invalid = await run(account, [...start(), redirect(), redeem({ id: [42], checked_in: true })]);
  assert.equal(invalid.result.outcome, "ineligible");
});

test("GitHub authorization recognizes explicit captcha on client errors only", async () => {
  for (const status of [400, 401, 403, 429, 503]) {
    const { result, calls } = await run(account, [...start(), () => Response.json({
      success: false, message: "captcha required private-detail",
    }, { status })]);
    assert.equal(result.outcome, status === 429 || status === 503 ? "failed" : "captcha");
    assert.doesNotMatch(result.message, /private-detail/);
    assert.equal(calls.length, 3);
  }
});

test("temporary captcha outages are retryable and do not create a slider cooldown", async t => {
  const offline = () => json({ success: false, message: "验证码服务暂不可用，请稍后重试" });
  const { check, usage } = await fixture(t, offline);
  assert.equal((await check(legacy)).outcome, "failed");
  assert.equal((await check(account)).outcome, "failed");
  for (let i = 0; i < 2; i++) assert.doesNotMatch((await usage(legacy)).error, /验证码|冷却期/);
  assert.equal(globalThis.fetch.mock.callCount(), 4);
  for (const status of [200, 403]) {
    const { result } = await run(account, [...start(), () => new Response("captcha service temporarily unavailable", { status })]);
    assert.equal(result.outcome, "failed");
  }
});

test("cancelling one caller during key derivation does not interrupt a second caller", async t => {
  const { usage, check } = await fixture(t, async () => quota(4, { checked_in: true }));
  const controller = new AbortController();
  const pending = check(legacy, controller.signal);
  const other = usage(legacy);
  await new Promise(setImmediate);
  controller.abort();
  const stopped = await Promise.race([pending, new Promise(resolve => setImmediate(resolve))]);
  assert.equal(stopped?.outcome, "failed");
  assert.equal((await other).balance, "$4.00");
  assert.equal(globalThis.fetch.mock.callCount(), 1);
});

for (const cause of ["abort", "deadline"]) {
  test("check-in " + cause + " interrupts pending auth and ignores its late response", async t => {
    const controller = new AbortController();
    const { auth } = await plugin();
    t.mock.method(globalThis, "fetch", async () => quota(1, { checked_in: true }));
    if (cause === "deadline") {
      t.mock.method(AbortSignal, "timeout", ms => {
        assert.equal(ms, 25_000);
        return controller.signal;
      });
    }
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    const pending = auth.checkin(() => waiting, {}, cause === "abort" ? { signal: controller.signal } : {});
    controller.abort();
    const early = await Promise.race([pending, new Promise(resolve => setImmediate(resolve))]);
    release(cause === "abort" ? null : legacy);
    assert.equal(early?.outcome, "failed");
    assert.match(early.message, /取消或超时/);
    assert.deepEqual(await pending, early);
    assert.equal(globalThis.fetch.mock.callCount(), 0);
  });
}

test("explicit captcha stops the attempt while generic HTML and temporary failures remain retryable", async () => {
  for (const auth of [legacy, account]) {
    for (const [status, body, expected] of [
      [200, "<html>滑动验证码 private-data</html>", "captcha"],
      [403, JSON.stringify({ success: false, message: "captcha required private-data" }), "captcha"],
      [200, "<html>Maintenance</html>", "failed"],
      [429, "<html>captcha</html>", "failed"], [503, "<html>验证码</html>", "failed"],
    ]) {
      const { result } = await run(auth, [() => new Response(body, { status })]);
      assert.equal(result.outcome, expected);
      assert.doesNotMatch(result.message, /private-data/);
    }
  }
});
