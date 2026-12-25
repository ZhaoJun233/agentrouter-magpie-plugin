import test from "node:test";
import assert from "node:assert/strict";
import { createCheckinState } from "./checkin-state.mjs";

test("Beijing midnight dates the previous grant and a new day can report no new credit", () => {
  let now = Date.parse("2026-12-25T15:58:00Z");
  const state = createCheckinState({ now: () => now });
  const display = () => state.windowFor("a")?.display;
  state.record("a", "failed", "checkin");
  assert.equal(display(), undefined);
  state.record("a", "claimed", "usage");
  now += 60_000;
  state.record("a", "done", "checkin");
  assert.equal(display(), "今日已确认到账 · 23:58");
  now += 60_000;
  assert.equal(display(), "已确认到账 · 2026-12-25 23:58");
  state.record("a", "done", "checkin");
  assert.equal(display(), "本次未新增额度 · 00:00");
  now += 86400_000;
  state.record("a", "captcha", "checkin");
  assert.equal(display(), "本次未新增额度 · 2026-12-26 00:00");
});

test("returned identities isolate legacy accounts without a configured ID", () => {
  const state = createCheckinState();
  state.record("a", "claimed", "usage", "first");
  state.record("a", "done", "checkin", "other");
  assert.match(state.windowFor("a").display, /未新增/);
  state.record("a", "failed", "usage", "third");
  assert.equal(state.windowFor("a"), undefined);
  state.record("a", "done", "checkin", "first");
  assert.match(state.windowFor("a").display, /已确认到账/);
  assert.equal(state.windowFor("a", "other"), undefined);
});

test("the history limit counts identities and eviction keeps the latest owner", () => {
  const state = createCheckinState();
  for (let i = 0; i <= 128; i++) state.record("a", "claimed", "usage", String(i));
  assert.match(state.windowFor("a").display, /已确认到账/);
  state.record("a", "done", "checkin", "0");
  assert.match(state.windowFor("a").display, /未新增/);
});

test("only the 128 most recently updated records survive", () => {
  const state = createCheckinState();
  for (let i = 0; i < 128; i++) state.record(i, "done", "usage");
  state.record(0, "claimed", "checkin");
  state.record(128, "claimed", "checkin");
  assert.equal(state.windowFor(1), undefined);
  assert.ok(state.windowFor(0));
  assert.ok(state.windowFor(2));
  assert.ok(state.windowFor(128));
});

test("a timed-out flight releases its slot even if a late request ignores cancellation", async () => {
  const state = createCheckinState();
  const signal = new AbortController().signal;
  const timer = AbortSignal.timeout(10);
  let first, release;
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const expired = await state.share("key", timer, shared => {
      first = shared;
      return new Promise(resolve => { release = resolve; });
    });
    assert.equal(expired, undefined);
    assert.equal(first.aborted, true);
    let finish;
    const next = state.share("key", signal, () => new Promise(resolve => { finish = resolve; }));
    release("late");
    await new Promise(setImmediate);
    const joined = state.share("key", signal, () => "unexpected");
    finish("current");
    assert.deepEqual(await Promise.all([next, joined]), ["current", "current"]);
  } finally { clearTimeout(keepAlive); }
});

test("errors propagate to all waiters and a later attempt can succeed", async () => {
  const state = createCheckinState();
  const signal = new AbortController().signal;
  const start = () => state.share("a", signal, () => { throw new Error("offline"); });
  await Promise.all([assert.rejects(start(), /offline/), assert.rejects(start(), /offline/)]);
  assert.equal(await state.share("a", signal, () => "ok"), "ok");
});
