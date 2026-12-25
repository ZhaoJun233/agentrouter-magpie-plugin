// One instance per plugin. Only opaque cache keys and reward facts survive a login.
const beijing = ms => new Date(ms + 8 * 3600_000).toISOString();

// Caller cancellation must also interrupt host reads and non-cancellable key derivation.
export function waitForResult(task, signal, onAbort) {
  if (!signal) return task;
  return new Promise((resolve, reject) => {
    const cancel = () => {
      onAbort?.();
      resolve(undefined);
    };
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve(task).then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

export function createCheckinState({ now = () => Date.now() } = {}) {
  const records = new Map();
  const owners = new Map();
  const pending = new Map();

  function record(key, outcome, source, identity = owners.get(key)) {
    const at = now();
    const changed = identity !== owners.get(key);
    const id = identity ? key + ":" + identity : key;
    const previous = records.get(id);
    const event = { outcome, at, source };
    const claimed = outcome === "claimed" ? event : previous?.claimed;
    let reward = previous?.reward;
    if (claimed && beijing(claimed.at).slice(0, 10) === beijing(at).slice(0, 10)) reward = claimed;
    else if (outcome === "done") reward = event;
    if (identity) owners.set(key, identity);
    records.delete(id);
    records.set(id, { key, identity, last: event, reward, claimed });
    if (records.size > 128) {
      const [oldest, old] = records.entries().next().value;
      records.delete(oldest);
      if (owners.get(old.key) === old.identity) owners.delete(old.key);
    }
    return changed;
  }

  function windowFor(key, identity = owners.get(key)) {
    if (identity !== owners.get(key)) return;
    const entry = records.get(identity ? key + ":" + identity : key);
    if (!entry?.reward) return;
    const today = beijing(now()).slice(0, 10);
    const event = entry.reward;
    const date = beijing(event.at);
    const current = date.startsWith(today);
    const label = event.outcome === "claimed" ? (current ? "今日已确认到账" : "已确认到账") : "本次未新增额度";
    const time = current ? date.slice(11, 16) : date.slice(0, 16).replace("T", " ");
    return { name: "签到奖励", aside: true, display: label + " · " + time };
  }

  // Each waiter has its own deadline. Only the last departure cancels the request.
  function share(key, signal, start) {
    if (signal.aborted) return Promise.resolve(undefined);
    let job = pending.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { controller, count: 0 };
      pending.set(key, job);
      job.result = Promise.resolve().then(() => {
        if (!controller.signal.aborted) return start(controller.signal);
      }).finally(() => {
        if (pending.get(key) === job) pending.delete(key);
      });
    }
    job.count++;
    return waitForResult(job.result, signal, () => {
      if (--job.count === 0 && pending.get(key) === job) {
        pending.delete(key);
        job.controller.abort();
      }
    });
  }

  return { record, windowFor, share };
}
