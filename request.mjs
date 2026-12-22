import { redactResponsesBody } from "./content-filter.mjs";
import { readCloneText } from "./body-inspection.mjs";
import { isServerReference, repairSessionResources } from "./session-repair.mjs";

// Replay complete items inline instead of asking a load-balanced resource to
// retrieve them by an old item ID. Never remove call_id or opaque contents.
function isInlinePart(part) {
  if (!part || typeof part !== "object") return false;
  if (["input_text", "input_image", "input_file", "input_audio"].includes(part.type)) return true;
  if (part.type !== "output_text" || typeof part.text !== "string") return false;
  // The gateway also emits logprobs: [] on ordinary completed text. Empty
  // probability metadata adds no content; populated or unknown data stays intact.
  return Object.keys(part).every(key => ["type", "text", "annotations", "logprobs"].includes(key)) &&
    (part.annotations == null || Array.isArray(part.annotations) && part.annotations.length === 0) &&
    (!Object.hasOwn(part, "logprobs") || Array.isArray(part.logprobs) && part.logprobs.length === 0);
}

function hasInlineContent(item) {
  if (!item || typeof item !== "object") return false;
  switch (item.type) {
    case undefined:
    case "message":
      return ["user", "assistant", "system", "developer"].includes(item.role) &&
        Object.keys(item).every(key => ["type", "id", "role", "content", "status", "phase"].includes(key)) &&
        (typeof item.content === "string" && item.content.length > 0 ||
          Array.isArray(item.content) && item.content.length > 0 && item.content.every(isInlinePart));
    case "function_call":
      return typeof item.call_id === "string" && item.call_id.length > 0 &&
        typeof item.name === "string" && item.name.length > 0 && typeof item.arguments === "string";
    case "function_call_output":
      return typeof item.call_id === "string" && item.call_id.length > 0 &&
        (typeof item.output === "string" || Array.isArray(item.output));
    case "custom_tool_call":
      return typeof item.call_id === "string" && item.call_id.length > 0 &&
        typeof item.name === "string" && item.name.length > 0 && typeof item.input === "string";
    case "custom_tool_call_output":
      return typeof item.call_id === "string" && item.call_id.length > 0 &&
        (typeof item.output === "string" || Array.isArray(item.output));
    case "additional_tools":
      return Array.isArray(item.tools) && item.tools.every(tool =>
        tool !== null && typeof tool === "object" && !Array.isArray(tool));
    // Reasoning IDs are required by the published input schema; encrypted
    // state has no cross-resource portability guarantee. Preserve it intact.
    case "reasoning":
      return false;
    default:
      return false;
  }
}

const MAX_BODY = 4 * 1024 * 1024;
const RESPONSES_PATH = /\/responses(?:\/(?:compact|input_tokens))?$/;
const GEMINI_GENERATE_PATH = /\/models\/[^/:]+(?:\/[^/:]+)*:(?:generateContent|streamGenerateContent)$/;
const GEMINI_MAX_BODY = 32 * 1024 * 1024;

// Gemini's Schema keeps minItems/maxItems/minLength/... as int64, which proto3
// JSON writes as strings ("12"); Antigravity clients send them so. AgentRouter's
// Carbon channel refuses that ("value at properties.steps.maxItems must be a
// number", HTTP 400) while Neon takes both. Numbers are accepted everywhere, so
// numeric strings of these keywords are sent as numbers. Anything else stays.
const SCHEMA_INTEGER_KEYS = [
  "minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties",
  "min_items", "max_items", "min_length", "max_length", "min_properties", "max_properties",
];
const SCHEMA_NUMBER_KEYS = [
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "exclusive_minimum", "exclusive_maximum", "multiple_of",
];
const SCHEMA_NUMBER_STRING = /"(?:min|max|exclusive_?[Mm]in|exclusive_?[Mm]ax|multiple_?[Oo]f)(?:_?[Ii]tems|_?[Ll]ength|_?[Pp]roperties|imum|)"\s*:\s*"/;
const INTEGER_TEXT = /^-?\d+$/;
const NUMBER_TEXT = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
// Keywords whose values are schemas (one, a list, or a name → schema map).
// Data keywords (default, enum, example, const) are never walked.
const SCHEMA_ONE = ["items", "additionalProperties", "not", "contains", "propertyNames", "unevaluatedItems", "unevaluatedProperties", "if", "then", "else"];
const SCHEMA_LIST = ["anyOf", "oneOf", "allOf", "prefixItems", "items", "any_of", "one_of", "all_of", "prefix_items"];
const SCHEMA_MAP = ["properties", "patternProperties", "$defs", "definitions", "defs", "dependentSchemas"];

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Compare decimal values without converting the significand to a JS number.
function decimalKey(text) {
  const [mantissa, exponent = "0"] = text.split(/[eE]/);
  const [whole, fraction = ""] = mantissa.replace(/^-/, "").split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  const sign = text.startsWith("-") ? "-" : "";
  if (!digits) return sign + "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  return sign + digits.slice(0, end) + "e" + (Number(exponent) - fraction.length + digits.length - end);
}

function numberOf(text, integer) {
  const trimmed = text.trim();
  if (!(integer ? INTEGER_TEXT : NUMBER_TEXT).test(trimmed)) return undefined;
  const n = Number(trimmed);
  if (integer) return Number.isSafeInteger(n) ? n : undefined;
  return Number.isFinite(n) && decimalKey(trimmed) === decimalKey(String(n)) ? n : undefined;
}

function coerceSchemaNumbers(schema, depth = 0) {
  if (depth > 32 || !isRecord(schema)) return false;
  let changed = false;
  for (const [keys, integer] of [[SCHEMA_INTEGER_KEYS, true], [SCHEMA_NUMBER_KEYS, false]]) {
    for (const key of keys) {
      if (!Object.hasOwn(schema, key) || typeof schema[key] !== "string") continue;
      const n = numberOf(schema[key], integer);
      if (n === undefined) continue;
      schema[key] = n;
      changed = true;
    }
  }
  for (const key of SCHEMA_ONE) {
    if (Object.hasOwn(schema, key) && coerceSchemaNumbers(schema[key], depth + 1)) changed = true;
  }
  for (const key of SCHEMA_LIST) {
    if (!Object.hasOwn(schema, key) || !Array.isArray(schema[key])) continue;
    for (const branch of schema[key]) if (coerceSchemaNumbers(branch, depth + 1)) changed = true;
  }
  for (const key of SCHEMA_MAP) {
    if (!Object.hasOwn(schema, key) || !isRecord(schema[key])) continue;
    for (const value of Object.values(schema[key])) if (coerceSchemaNumbers(value, depth + 1)) changed = true;
  }
  return changed;
}

// The schemas of a generateContent body: each function declaration's
// parameters and response, and the structured-output schema.
export function normalizeGeminiSchemas(body) {
  if (!isRecord(body)) return false;
  let changed = false;
  const visit = schema => { if (coerceSchemaNumbers(schema)) changed = true; };
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (!isRecord(tool)) continue;
      for (const list of [tool.functionDeclarations, tool.function_declarations]) {
        if (!Array.isArray(list)) continue;
        for (const decl of list) {
          if (!isRecord(decl)) continue;
          for (const key of ["parameters", "parametersJsonSchema", "parameters_json_schema", "response", "responseJsonSchema", "response_json_schema"]) {
            if (Object.hasOwn(decl, key)) visit(decl[key]);
          }
        }
      }
    }
  }
  for (const config of [body.generationConfig, body.generation_config]) {
    if (!isRecord(config)) continue;
    for (const key of ["responseSchema", "response_schema", "responseJsonSchema", "response_json_schema"]) {
      if (Object.hasOwn(config, key)) visit(config[key]);
    }
  }
  return changed;
}

// Rewriting other fields must not round numeric literals in tool data. Older
// engines cannot emit raw JSON, so skip the rewrite if a number would change.
function parseForRewrite(text) {
  if (!/[\[:,]\s*(?:-?\d{16}|-?\d+[.eE]|-0\b)/.test(text)) return JSON.parse(text);
  if (typeof JSON.rawJSON === "function") {
    return JSON.parse(text, (_, value, context) =>
      typeof value === "number" && context.source !== String(value) ? JSON.rawJSON(context.source) : value);
  }
  const parsed = JSON.parse(text);
  let quoted = false;
  for (const [token] of text.matchAll(/"|\\.|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token === '"') quoted = !quoted;
    else if (!quoted) {
      const n = Number(token);
      if (!Number.isFinite(n) || (String(n) !== token && decimalKey(token) !== decimalKey(String(n)))) return null;
    }
  }
  return parsed;
}

function isPlainJson(headers) {
  if (headers.has("content-encoding") && headers.get("content-encoding").toLowerCase() !== "identity") return false;
  const mediaType = headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  return !mediaType || mediaType === "application/json" || mediaType.endsWith("+json");
}

function withBody(init, headers, body) {
  for (const name of ["content-length", "content-md5", "digest", "content-digest"]) headers.delete(name);
  return { ...init, body: JSON.stringify(body), headers };
}

async function prepareGeminiRequest(request, init) {
  if ((init.method ?? request?.method ?? "GET").toUpperCase() !== "POST") return init;
  const headers = new Headers(init.headers ?? request?.headers);
  if (!isPlainJson(headers)) return init;
  let text = init.body;
  if (text == null && request) text = await readCloneText(request, {
    maxBytes: GEMINI_MAX_BODY, timeoutMs: 2000, signal: init.signal ?? request.signal,
  });
  // A cheap look first: most requests carry no numeric string to fix.
  if (typeof text !== "string" || text.length > GEMINI_MAX_BODY || !SCHEMA_NUMBER_STRING.test(text) ||
      Buffer.byteLength(text) > GEMINI_MAX_BODY) return init;
  let body;
  try { body = parseForRewrite(text); } catch { return init; }
  if (!normalizeGeminiSchemas(body)) return init;
  return withBody(init, headers, body);
}

const COMPOSED_SCHEMA = ["$ref", "$dynamicRef", "$recursiveRef", "anyOf", "oneOf", "allOf", "if", "then", "else",
  "dependentSchemas", "dependencies", "patternProperties", "unevaluatedProperties"];

function pruneSchemaRequired(schema, depth = 0) {
  if (depth > 16 || !schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  if (COMPOSED_SCHEMA.some(key => Object.hasOwn(schema, key))) return false;
  const properties = schema.properties !== null && typeof schema.properties === "object" && !Array.isArray(schema.properties)
    ? schema.properties
    : undefined;
  const declared = properties ? new Set(Object.keys(properties)) : undefined;
  let changed = false;
  if (Array.isArray(schema.required) && declared !== undefined) {
    const valid = schema.required.filter(name => typeof name === "string" && declared.has(name));
    if (valid.length !== schema.required.length) {
      schema.required = valid;
      changed = true;
    }
    if (schema.required.length === 0) {
      delete schema.required;
      changed = true;
    }
  }
  if (properties) {
    for (const value of Object.values(properties)) {
      if (pruneSchemaRequired(value, depth + 1)) changed = true;
    }
  }
  if (schema.items) {
    const items = Array.isArray(schema.items) ? schema.items : [schema.items];
    for (const item of items) {
      if (pruneSchemaRequired(item, depth + 1)) changed = true;
    }
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object" && !Array.isArray(schema.additionalProperties)) {
    if (pruneSchemaRequired(schema.additionalProperties, depth + 1)) changed = true;
  }
  return changed;
}

export function patchToolSchemas(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.tools)) return false;
  let changed = false;
  for (const tool of body.tools) {
    if (!tool || typeof tool !== "object" || tool.strict === true) continue;
    const target = tool.function !== null && typeof tool.function === "object" ? tool.function : tool;
    if (target.strict !== true && pruneSchemaRequired(target.parameters)) changed = true;
  }
  return changed;
}

export async function prepareResponsesRequest(input, init = {}) {
  return prepareRequest(input, init);
}

export async function prepareRequest(input, init = {}, { portableResponses = true, textFilter = null, sessionRepair = false } = {}) {
  const request = input instanceof Request ? input : null;
  let pathname;
  try { pathname = new URL(request ? request.url : input).pathname; } catch { return init; }
  // Gemini bodies only get the schema number fix; no text filter or replay.
  if (GEMINI_GENERATE_PATH.test(pathname)) return prepareGeminiRequest(request, init);
  if (!portableResponses && !textFilter && !sessionRepair) return init;
  if (!RESPONSES_PATH.test(pathname) || (init.method ?? request?.method ?? "GET").toUpperCase() !== "POST") return init;
  const headers = new Headers(init.headers ?? request?.headers);
  if (!isPlainJson(headers)) return init;
  let text = init.body;
  if (text == null && request) text = await readCloneText(request, {
    maxBytes: MAX_BODY, timeoutMs: 2000, signal: init.signal ?? request.signal,
  });
  if (typeof text !== "string" || text.length > MAX_BODY || Buffer.byteLength(text) > MAX_BODY) return init;
  let body;
  try { body = parseForRewrite(text); } catch { return init; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return init;
  const repaired = sessionRepair === true ? repairSessionResources(body) : { body, changed: false };
  body = repaired.body;
  const filtered = redactResponsesBody(body, textFilter);
  body = filtered.body;
  const replayed = portableResponses && replayInline(body);
  const toolsPatched = portableResponses && patchToolSchemas(body);
  if (!repaired.changed && !filtered.replacements && !replayed && !toolsPatched) return init;
  if ((repaired.changed || replayed) && pathname.endsWith("/responses")) body.store = false;
  return withBody(init, headers, body);
}

function replayInline(body) {
  // Pointers carry context we cannot retrieve. Filtering visible prose must not
  // silently discard that context or turn a continuation into a new conversation.
  if (!Array.isArray(body.input) || body.previous_response_id || body.conversation ||
      body.input.some(isServerReference)) return false;
  let changed = false;
  for (const item of body.input) {
    if (!hasInlineContent(item) || !Object.hasOwn(item, "id")) continue;
    delete item.id;
    if (item.type === "message" || item.type == null) {
      // Output-message input objects require an ID. Convert to the supported
      // EasyInputMessage form, preserving phase and every actual text segment.
      // Assistant history keeps output_text and its metadata; other roles use input_text.
      delete item.status;
      if (item.role !== "assistant" && Array.isArray(item.content)) item.content = item.content.map(part =>
        part.type === "output_text" ? { type: "input_text", text: part.text } : part);
    }
    changed = true;
  }
  return changed;
}
