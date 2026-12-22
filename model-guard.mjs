// Check provider protocol metadata before releasing any answer or tool call.
// Even a matching first event is held: some relays report the real model late.
const MAX_BYTES = 64 * 1024 * 1024;
const INSPECTION_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 3;
const GEMINI_MODEL_ACTION = /^\/models\/([^/:]+(?:\/[^/:]+)*):(?:generateContent|streamGenerateContent)$/;
const guardTerminalResponses = new WeakSet();
const normalize = value => typeof value === "string" ? value.trim().replace(/^models\//, "") : "";

export function modelSuffix(requested, actual, modelNames = []) {
  // Only Google's explicit Gemini namespace is an allowed prefix alias.
  // Main names come from the provider's catalog, not model-specific rules.
  // Suffix values themselves have no allowlist: -es, -ps and new ones work.
  const name = value => {
    const model = normalize(value).replace(/^google\/(?=gemini-)/, "");
    return model && !/[\s\p{Cc}\p{Cf}]/u.test(model) ? model : "";
  };
  const names = [...new Set(modelNames.map(name).filter(Boolean))].sort((a, b) => b.length - a.length);
  const main = model => names.find(candidate => model === candidate || model.startsWith(candidate + "-"));
  const requestedName = name(requested), returned = name(actual);
  if (!requestedName || !returned) return null;
  // Without a catalog entry the full requested name is the main-name anchor;
  // never guess that its last hyphen-delimited word can be removed.
  const base = main(requestedName) ?? requestedName;
  const returnedBase = main(returned);
  if (returnedBase && returnedBase !== base) return null;
  if (returned === base) return "";
  if (!returned.startsWith(base + "-")) return null;
  const suffix = returned.slice(base.length);
  return suffix.length > 1 && !suffix.includes("/") ? suffix : null;
}

export function modelAttemptLimit(value) {
  const parsed = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof parsed !== "number" || !Number.isSafeInteger(parsed)) return DEFAULT_MAX_ATTEMPTS;
  return Math.max(2, parsed);
}

class InspectionError extends Error {}

function stopped(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
}

function terminal(code, message, details = {}) {
  // 400 is intentional: 429 and 5xx invite SDK/gateway retries and failover.
  const response = Response.json({ error: {
    type: "invalid_request_error", code, message, retryable: false, ...details,
  } }, { status: 400 });
  guardTerminalResponses.add(response);
  return response;
}

export function isGuardTerminalResponse(response) {
  return guardTerminalResponses.has(response);
}

async function readBytes(stream, { signal, maxBytes, timeoutMs }) {
  stopped(signal);
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks = [];
  let length = 0, timer, abort;
  const interrupted = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new InspectionError("模型校验读取超时")), timeoutMs);
    abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
  try {
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), interrupted]);
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new InspectionError("模型校验正文超过 64 MiB 上限");
      // Own the bytes: a producer may reuse its buffer on the next read.
      chunks.push(value.slice());
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch (error) {
    // Never await cancellation: an upstream stream may not settle its cancel().
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    try { reader.releaseLock(); } catch {}
  }
}

async function snapshotBody(target, init, limits) {
  const body = init.body ?? (target instanceof Request ? target.body : null);
  if (body == null || typeof body === "string") return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice();
  if (body instanceof Blob || body instanceof URLSearchParams) return body;
  if (typeof body.getReader === "function") return readBytes(body, limits);
  throw new InspectionError("模型校验无法重放该请求正文");
}

async function bodyText(body) {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) {
    try { return new TextDecoder("utf-8", { fatal: true }).decode(body); } catch { return null; }
  }
  if (body instanceof Blob && body.size <= MAX_BYTES) return body.text();
  return null;
}

function requestRoute(target, init) {
  let url;
  try { url = new URL(target instanceof Request ? target.url : target); } catch { return null; }
  if ((init.method ?? (target instanceof Request ? target.method : "GET")).toUpperCase() !== "POST") return null;
  const idx = url.pathname.lastIndexOf("/models/");
  if (idx >= 0) {
    const gemini = GEMINI_MODEL_ACTION.exec(url.pathname.slice(idx));
    if (gemini) {
      try { return { protocol: "gemini", model: normalize(decodeURIComponent(gemini[1])) }; } catch { return null; }
    }
  }
  if (url.pathname.endsWith("/responses")) return { protocol: "responses" };
  if (url.pathname.endsWith("/chat/completions")) return { protocol: "chat" };
  if (url.pathname.endsWith("/messages")) return { protocol: "anthropic" };
  return null;
}

function hasResponsesPartOutput(part) {
  if (!part || typeof part !== "object") return true;
  if (!["output_text", "summary_text", "refusal"].includes(part.type)) return true;
  if (Object.keys(part).some(key => !["type", "text", "refusal", "annotations", "logprobs"].includes(key))) return true;
  return (part.text !== undefined && (typeof part.text !== "string" || part.text.length > 0)) ||
    (part.refusal !== undefined && (typeof part.refusal !== "string" || part.refusal.length > 0)) ||
    (part.annotations !== undefined && (!Array.isArray(part.annotations) || part.annotations.length > 0)) ||
    (part.logprobs !== undefined && (!Array.isArray(part.logprobs) || part.logprobs.length > 0));
}

function hasResponsesItemOutput(item) {
  if (!item || typeof item !== "object") return true;
  if (item.type !== "message" && item.type !== "reasoning") return true;
  if (Object.keys(item).some(key => !["type", "id", "role", "status", "content", "summary"].includes(key))) return true;
  for (const key of ["content", "summary"]) {
    if (item[key] !== undefined && (!Array.isArray(item[key]) || item[key].some(hasResponsesPartOutput))) return true;
  }
  return false;
}

const GEMINI_POLICY_FINISH_REASONS = new Set([
  "SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "RECITATION",
  "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION",
]);

function isPolicyRejection(payload, protocol) {
  if (protocol === "gemini") {
    const reason = payload.promptFeedback?.blockReason;
    return (typeof reason === "string" && reason.length > 0 && reason !== "BLOCK_REASON_UNSPECIFIED") ||
      (Array.isArray(payload.candidates) && payload.candidates.some(item => GEMINI_POLICY_FINISH_REASONS.has(item?.finishReason)));
  }
  if (protocol === "chat") {
    return Array.isArray(payload.choices) && payload.choices.some(choice => choice?.finish_reason === "content_filter");
  }
  return protocol === "responses" && (payload.incomplete_details?.reason === "content_filter" ||
    payload.response?.incomplete_details?.reason === "content_filter");
}

// A relay may send a complete value in the final event without any deltas.
const RESPONSES_FINAL_FIELDS = new Map([
  ["response.output_text.done", "text"],
  ["response.reasoning_summary_text.done", "text"],
  ["response.reasoning_text.done", "text"],
  ["response.refusal.done", "refusal"],
  ["response.function_call_arguments.done", "arguments"],
  ["response.custom_tool_call_input.done", "input"],
  ["response.mcp_call_arguments.done", "arguments"],
  ["response.code_interpreter_call_code.done", "code"],
]);

function hasResponsesFinalOutput(payload, event) {
  const field = RESPONSES_FINAL_FIELDS.get(payload.type ?? event);
  return field !== undefined && typeof payload[field] === "string" && payload[field].length > 0;
}

function inspectPayload(payload, protocol, result, event = "") {
  if (Array.isArray(payload)) {
    for (const entry of payload) inspectPayload(entry, protocol, result, event);
    return;
  }
  if (!payload || typeof payload !== "object") return;
  let failure = event === "error" || event === "response.failed" || payload.type === "error" ||
      payload.type === "response.failed" || payload.error != null || payload.response?.error != null ||
      (protocol === "responses" && payload.status === "failed") ||
      payload.response?.status === "failed";
  if (failure) result.upstreamFailure = true;
  // Named diagnostic/tool events are not model declarations.
  if (event && event !== "message" && event !== "error" &&
      !(protocol === "responses" && event.startsWith("response.")) &&
      !(protocol === "anthropic" && /^(?:message_|content_block_|ping$)/.test(event))) return;
  if (!failure && typeof payload.type === "string" &&
      ((protocol === "responses" && !payload.type.startsWith("response.")) ||
       (protocol === "anthropic" && !/^(?:message(?:_|$)|content_block_|ping$)/.test(payload.type)))) return;
  if (isPolicyRejection(payload, protocol)) {
    failure = true;
    result.upstreamFailure = true;
  }
  const hasOutput = protocol === "gemini" ? Array.isArray(payload.candidates) && payload.candidates.some(item => item?.content?.parts?.length > 0)
    : protocol === "responses" ? (typeof payload.delta === "string" && payload.delta.length > 0) ||
      hasResponsesFinalOutput(payload, event) ||
      (payload.item != null && hasResponsesItemOutput(payload.item)) ||
      (payload.part != null && hasResponsesPartOutput(payload.part)) ||
      (Array.isArray(payload.output) ? payload.output.some(hasResponsesItemOutput) : payload.output != null) ||
      (Array.isArray(payload.response?.output) ? payload.response.output.some(hasResponsesItemOutput) : payload.response?.output != null)
      : protocol === "anthropic" ? payload.content?.length > 0 || payload.message?.content?.length > 0 ||
        payload.content_block != null || payload.delta != null
        : Array.isArray(payload.choices) && payload.choices.some(choice => {
          const item = choice?.delta ?? choice?.message;
          return item && (item.content || item.refusal || item.reasoning || item.reasoning_content ||
            item.tool_calls?.length > 0 || item.function_call);
        });
  if (hasOutput) result.sawOutput = true;
  const candidates = protocol === "gemini" ? [payload.modelVersion]
    : protocol === "responses" ? [payload.model, payload.response?.model]
      : protocol === "anthropic" ? [payload.model, (payload.type === "message_start" || event === "message_start") ? payload.message?.model : undefined]
        : [payload.model];
  for (const candidate of candidates) {
    const model = normalize(candidate);
    const models = failure ? result.failureModels : result.models;
    if (model && !models.includes(model)) models.push(model);
  }
}

function inspectSse(text, protocol, result) {
  let name = "", data = "", hasData = false;
  function dispatch() {
    if (name === "error" || name === "response.failed") result.upstreamFailure = true;
    if (data && data !== "[DONE]") {
      let payload;
      try { payload = JSON.parse(data); } catch { /* Preserve unknown protocol data. */ }
      inspectPayload(payload, protocol, result, name);
    }
    name = ""; data = ""; hasData = false;
  }
  // Includes CRLF/CR/LF, multiline data, last event field and a final frame
  // without a newline. Comments and text inside tool/answer bodies are ignored.
  function line(line) {
    if (!line) { dispatch(); return; }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") name = value;
    if (field === "data") { data += (hasData ? "\n" : "") + value; hasData = true; }
  }
  const newline = /\r\n|\r|\n/g;
  let start = 0, match;
  while ((match = newline.exec(text))) {
    line(text.slice(start, match.index));
    start = newline.lastIndex;
  }
  if (start < text.length) line(text.slice(start));
  dispatch();
}

async function inspectResponse(response, protocol, limits) {
  const type = response.headers.get("content-type") ?? "";
  if (response.status !== 200 || !/text\/event-stream|\bjson\b/i.test(type)) return { response };
  const bytes = await readBytes(response.body, limits);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const result = { models: [], failureModels: [], sawOutput: false, upstreamFailure: false };
  if (/text\/event-stream/i.test(type)) inspectSse(text, protocol, result);
  else {
    let payload;
    try { payload = JSON.parse(text); } catch { /* Let the client handle invalid JSON. */ }
    inspectPayload(payload, protocol, result);
  }
  const headers = new Headers(response.headers);
  // fetch may have decoded compression. The reconstructed body has its own
  // framing, so wire encoding/length must not be advertised on the replay.
  for (const name of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(name);
  return {
    ...result,
    response: new Response(bytes, { status: response.status, statusText: response.statusText, headers }),
  };
}

export async function fetchWithModelGuard(target, init = {}, {
  enabled = true, maxAttempts = DEFAULT_MAX_ATTEMPTS, maxBytes = MAX_BYTES, timeoutMs = INSPECTION_MS,
  onMismatch, allowModelSuffixes = false, modelNames = [],
} = {}) {
  if (!enabled) return fetch(target, init);
  const attemptLimit = modelAttemptLimit(maxAttempts);
  const route = requestRoute(target, init);
  if (!route) return fetch(target, init);
  const signal = init.signal ?? (target instanceof Request ? target.signal : undefined);
  const limits = { signal, maxBytes, timeoutMs };
  let prepared = init;
  let sending = false;
  try {
    stopped(signal);
    const headers = new Headers(init.headers ?? (target instanceof Request ? target.headers : undefined));
    // Gemini identifies its model in the URL. Other compressed or non-JSON
    // request bodies have no inspectable requested ID and keep passthrough.
    const encoded = headers.has("content-encoding") && headers.get("content-encoding").toLowerCase() !== "identity";
    if (encoded && !route.model) {
      sending = true;
      return await fetch(target, init);
    }
    const mediaType = headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (!route.model && mediaType && mediaType !== "application/json" && !mediaType.endsWith("+json")) {
      sending = true;
      return await fetch(target, init);
    }
    const body = await snapshotBody(target, init, limits);
    if (body != null) prepared = { ...init, body };
    if (!route.model) {
      const text = await bodyText(body);
      let json;
      if (text != null) {
        try { json = JSON.parse(text); } catch { /* No identifiable model. */ }
      }
      route.model = normalize(json?.model);
    }
    // Missing metadata is inconclusive, never a reason to retry.
    if (!route.model) {
      sending = true;
      return await fetch(target, prepared);
    }
    const actualModels = [];
    for (let attempt = 1; attempt <= attemptLimit; attempt++) {
      stopped(signal);
      sending = true;
      const upstream = await fetch(target, prepared);
      sending = false;
      const inspected = await inspectResponse(upstream, route.protocol, limits);
      stopped(signal);
      const declaredModels = inspected.upstreamFailure
        ? (inspected.sawOutput ? [...(inspected.models ?? []), ...(inspected.failureModels ?? [])] : [])
        : (inspected.models ?? []);
      const differentModels = [...new Set(declaredModels.filter(model => model !== route.model))];
      const mismatch = differentModels.find(model => allowModelSuffixes !== true || modelSuffix(route.model, model, modelNames) === null);
      // Every declaration, including late SSE metadata, must satisfy the rule.
      // An allowed suffix never overrides a different model seen in this body.
      if (!mismatch && !differentModels.length) return inspected.response;
      const allowedSuffix = !mismatch;
      // Reporting is best effort. A missing, throwing or stalled notification
      // bridge must not release a rejected answer or delay the next attempt.
      if (typeof onMismatch === "function") {
        try {
          void Promise.resolve(onMismatch({
            requestedModel: route.model,
            actualModel: mismatch ?? differentModels[0],
            actualModels: differentModels,
            suffix: modelSuffix(route.model, mismatch ?? differentModels[0], modelNames),
            attempt, maxAttempts: attemptLimit,
            allowedSuffix,
            willRetry: !allowedSuffix && !inspected.upstreamFailure && attempt < attemptLimit,
            upstreamFailure: inspected.upstreamFailure === true,
          })).catch(() => {});
        } catch {}
      }
      if (allowedSuffix) return inspected.response;
      actualModels.push(mismatch);
      if (inspected.upstreamFailure) return terminal("agentrouter_model_mismatch",
        `AgentRouter 返回了不匹配的模型（请求 ${route.model}，实际 ${mismatch}），随后上游报告错误。已丢弃整条回答并停止，未继续重试。`,
        { requested_model: route.model, actual_model: mismatch, actual_models: actualModels,
          attempts: attempt, upstream_failure: true });
      // The complete upstream body was consumed and none of its bytes escaped.
      if (attempt === attemptLimit) return terminal("agentrouter_model_mismatch",
        `AgentRouter 连续 ${attemptLimit} 次返回了不匹配的模型：请求 ${route.model}，实际 ${mismatch}。已丢弃全部错配回答并停止。`,
        { requested_model: route.model, actual_model: mismatch, actual_models: actualModels, attempts: attempt });
    }
  } catch (error) {
    stopped(signal);
    if (sending) throw error; // Preserve existing transport-error handling.
    if (!(error instanceof InspectionError)) {
      // Transport/read/decode failures also stop; partial output is never safe.
      return terminal("agentrouter_model_inspection_failed", "AgentRouter 模型校验未能完整读取响应，已丢弃本次回答并停止。");
    }
    return terminal("agentrouter_model_inspection_failed", `${error.message}，已停止，未放行未校验的回答。`);
  }
}
