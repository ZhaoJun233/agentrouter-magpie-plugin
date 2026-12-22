// Request header presets, validation, and resolution for AgentRouter.
//
// Preserves backward compatibility with send-codex-headers, model/provider/
// account header overrides, and incoming allowed client User-Agent headers,
// while adding built-in Antigravity (agy) / client presets, Gemini-only
// overrides, and user-editable custom header configuration.

export const DEFAULT_HEADERS = Object.freeze({
  "User-Agent": "codex_cli_rs/0.101.0",
  originator: "codex_cli_rs",
  Accept: "application/json",
});

export const HEADER_PRESETS = Object.freeze({
  codex: Object.freeze({
    "User-Agent": "codex_cli_rs/0.101.0",
    originator: "codex_cli_rs",
  }),
  agy: Object.freeze({
    "User-Agent": "antigravity/cli/2.17.0 (aidev_client; os_type=linux; arch=amd64)",
    "x-goog-api-client": "gl-go/1.28.0",
  }),
  "agy-hub": Object.freeze({
    "User-Agent": "antigravity/hub/2.30.0 (auth_method=gateway)",
  }),
  "agy-sdk": Object.freeze({
    "User-Agent": "google-genai-sdk/1.71.0 gl-go/go1.28",
    "x-goog-api-client": "google-genai-sdk/1.71.0 gl-go/go1.28",
  }),
  "claude-code": Object.freeze({
    "User-Agent": "claude-cli/2.1.0 (external, cli)",
  }),
  opencode: Object.freeze({
    "User-Agent": "opencode/1.0.0",
  }),
  none: Object.freeze({}),
});

export const ALLOWED_CLIENT_UA =
  /^(?:codex_cli_rs|claude-cli|claude-code|opencode|openclaw|roocode|kilo-code|cline|factory-cli|qwencode)\//i;
export const CODEX_CLIENT_UA = /^codex_cli_rs\//i;
export const CLAUDE_CLIENT_UA = /^(?:claude-cli|claude-code)\//i;

export const RESERVED_CUSTOM_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "new-api-user",
  "x-api-key",
  "x-goog-api-key",
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "proxy-connection",
]);

export const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
export const CONTROL_CHARS_RE = /[\u0000-\u0008\u000a-\u001f\u007f]/;
export const MAX_CUSTOM_HEADERS_BYTES = 32 * 1024;
export const MAX_CUSTOM_HEADER_ENTRIES = 64;
export const MAX_HEADER_VALUE_LENGTH = 2048;

const encoder = new TextEncoder();

const PRESET_ALIASES = Object.freeze({
  default: "codex",
  codex: "codex",
  codex_cli_rs: "codex",
  "codex-cli": "codex",
  agy: "agy",
  antigravity: "agy",
  "agy-cli": "agy",
  "antigravity-cli": "agy",
  "agy-hub": "agy-hub",
  "antigravity-hub": "agy-hub",
  "antigravity-app": "agy-hub",
  "agy-sdk": "agy-sdk",
  "antigravity-sdk": "agy-sdk",
  "google-genai-sdk": "agy-sdk",
  "claude-code": "claude-code",
  "claude-cli": "claude-code",
  claude: "claude-code",
  opencode: "opencode",
  none: "none",
  off: "none",
  custom: "none",
});

export function normalizeHeaderPreset(value, { allowInherit = false } = {}) {
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase();
  if (allowInherit && (key === "" || key === "inherit" || key === "default")) {
    return "inherit";
  }
  return Object.hasOwn(PRESET_ALIASES, key) ? PRESET_ALIASES[key] : undefined;
}

function isValidHeaderValue(value, allowEmpty) {
  if (value === "") return allowEmpty;
  if (value.length > MAX_HEADER_VALUE_LENGTH) return false;
  // Fetch accepts ByteString values only.
  return !CONTROL_CHARS_RE.test(value) && !/[^\x00-\xff]/.test(value);
}

function setCaseInsensitive(out, name, value) {
  const lower = name.toLowerCase();
  for (const existing of Object.keys(out)) {
    if (existing.toLowerCase() === lower) {
      delete out[existing];
    }
  }
  out[name] = value;
}

export function parseHeaders(text, { allowEmpty = false } = {}) {
  const raw = String(text ?? "");
  if (!raw.trim()) return {};
  if (encoder.encode(raw).byteLength > MAX_CUSTOM_HEADERS_BYTES) return {};
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const at = s.indexOf(":");
    if (at < 1) continue;
    const name = s.slice(0, at).trim();
    const value = s.slice(at + 1).trim();
    if (!HEADER_NAME_RE.test(name)) continue;
    if (!isValidHeaderValue(value, allowEmpty)) continue;
    setCaseInsensitive(out, name, value);
    if (Object.keys(out).length > MAX_CUSTOM_HEADER_ENTRIES) return {};
  }
  return out;
}

export function parseHeaderInput(input, { allowEmpty = false } = {}) {
  if (typeof input === "string") {
    return parseHeaders(input, { allowEmpty });
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }
  const out = {};
  let bytes = 0;
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = String(rawName ?? "").trim();
    if (!HEADER_NAME_RE.test(name)) continue;
    if (rawValue === undefined) continue;
    let value;
    if (rawValue === null || rawValue === "") {
      value = "";
    } else if (typeof rawValue === "string" || typeof rawValue === "number" || typeof rawValue === "boolean") {
      value = String(rawValue).trim();
    } else {
      continue;
    }
    // Count the panel's UTF-8 representation, including LF between entries.
    const line = rawName + (rawValue === null || rawValue === "" ? ":" : ": " + value);
    bytes += (bytes ? 1 : 0) + encoder.encode(line).byteLength;
    if (bytes > MAX_CUSTOM_HEADERS_BYTES) return {};
    if (!isValidHeaderValue(value, allowEmpty)) continue;
    setCaseInsensitive(out, name, value);
    if (Object.keys(out).length > MAX_CUSTOM_HEADER_ENTRIES) return {};
  }
  return out;
}

export function filterCustomHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return out;
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = String(rawName ?? "").trim();
    if (!HEADER_NAME_RE.test(name)) continue;
    if (RESERVED_CUSTOM_HEADERS.has(name.toLowerCase())) continue;
    if (rawValue === undefined) continue;
    const value = rawValue === null ? "" : String(rawValue).trim();
    if (value !== "" && !isValidHeaderValue(value, false)) continue;
    setCaseInsensitive(out, name, value);
  }
  return out;
}

export function mergeHeaderMaps(...maps) {
  const out = {};
  for (const map of maps) {
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    for (const [name, value] of Object.entries(map)) {
      setCaseInsensitive(out, name, value);
    }
  }
  return out;
}

export function formatHeadersText(input) {
  const parsed = parseHeaderInput(input, { allowEmpty: true });
  return Object.entries(parsed)
    .map(([name, value]) => (value === "" ? `${name}:` : `${name}: ${value}`))
    .join("\n");
}

function getCaseInsensitive(map, targetLower) {
  if (!map || typeof map !== "object") return undefined;
  for (const [key, value] of Object.entries(map)) {
    if (key.toLowerCase() === targetLower) return value;
  }
  return undefined;
}

function hasCaseInsensitive(map, targetLower) {
  if (!map || typeof map !== "object") return false;
  return Object.keys(map).some(key => key.toLowerCase() === targetLower);
}

function deleteCaseInsensitive(map, targetLower) {
  if (!map || typeof map !== "object") return;
  for (const key of Object.keys(map)) {
    if (key.toLowerCase() === targetLower) delete map[key];
  }
}

function interpretUserAgentOption(raw) {
  if (typeof raw !== "string") return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const preset = normalizeHeaderPreset(trimmed);
  if (preset) return { preset };
  if (isValidHeaderValue(trimmed, false)) {
    return { customUA: trimmed };
  }
  return {};
}

export function resolveHeaderConfig(pluginOptions = {}, auth, metaReader) {
  const opts = pluginOptions && typeof pluginOptions === "object" && !Array.isArray(pluginOptions)
    ? pluginOptions
    : {};
  const readMeta = typeof metaReader === "function" ? metaReader : (record, key) => record?.metadata?.[key];

  const optGlobalUA = interpretUserAgentOption(opts.userAgent);
  const authGlobalUA = interpretUserAgentOption(readMeta(auth, "userAgent"));

  const explicitOptPreset = normalizeHeaderPreset(opts.headerPreset);
  const explicitAuthPreset = normalizeHeaderPreset(readMeta(auth, "headerPreset"));

  let globalPreset = "codex";
  let globalPresetExplicit = false;
  if (explicitOptPreset) {
    globalPreset = explicitOptPreset;
    globalPresetExplicit = true;
  } else if (optGlobalUA.preset) {
    globalPreset = optGlobalUA.preset;
    globalPresetExplicit = true;
  }
  if (explicitAuthPreset) {
    globalPreset = explicitAuthPreset;
    globalPresetExplicit = true;
  } else if (authGlobalUA.preset) {
    globalPreset = authGlobalUA.preset;
    globalPresetExplicit = true;
  }

  const optGeminiUA = interpretUserAgentOption(opts.geminiUserAgent);
  const authGeminiUA = interpretUserAgentOption(readMeta(auth, "geminiUserAgent"));
  const explicitOptGeminiPreset = normalizeHeaderPreset(opts.geminiHeaderPreset, { allowInherit: true });
  const explicitAuthGeminiPreset = normalizeHeaderPreset(readMeta(auth, "geminiHeaderPreset"), { allowInherit: true });

  let geminiPreset = "inherit";
  let geminiPresetExplicit = false;
  if (explicitOptGeminiPreset) {
    geminiPreset = explicitOptGeminiPreset;
    geminiPresetExplicit = explicitOptGeminiPreset !== "inherit";
  } else if (optGeminiUA.preset) {
    geminiPreset = optGeminiUA.preset;
    geminiPresetExplicit = true;
  }
  if (explicitAuthGeminiPreset) {
    geminiPreset = explicitAuthGeminiPreset;
    geminiPresetExplicit = explicitAuthGeminiPreset !== "inherit";
  } else if (authGeminiUA.preset) {
    geminiPreset = authGeminiUA.preset;
    geminiPresetExplicit = true;
  }

  const pluginCustomHeaders = filterCustomHeaders(
    mergeHeaderMaps(
      parseHeaderInput(opts.customHeaders, { allowEmpty: true }),
      optGlobalUA.customUA ? { "User-Agent": optGlobalUA.customUA } : null,
    ),
  );

  const authExtraUA = authGlobalUA.customUA ? { "User-Agent": authGlobalUA.customUA } : null;

  const pluginGeminiHeaders = filterCustomHeaders(
    mergeHeaderMaps(
      parseHeaderInput(opts.geminiCustomHeaders, { allowEmpty: true }),
      optGeminiUA.customUA ? { "User-Agent": optGeminiUA.customUA } : null,
    ),
  );

  const authGeminiHeaders = filterCustomHeaders(
    mergeHeaderMaps(
      parseHeaderInput(readMeta(auth, "geminiHeaders"), { allowEmpty: true }),
      authGeminiUA.customUA ? { "User-Agent": authGeminiUA.customUA } : null,
    ),
  );

  return {
    globalPreset,
    globalPresetExplicit,
    globalCustomUA: authGlobalUA.customUA ?? optGlobalUA.customUA,
    geminiPreset,
    geminiPresetExplicit,
    geminiCustomUA: authGeminiUA.customUA ?? optGeminiUA.customUA,
    pluginCustomHeaders,
    authExtraUA,
    pluginGeminiHeaders,
    authGeminiHeaders,
  };
}

function modelHeadersFromProvider(provider) {
  const models = provider?.models;
  if (!models || typeof models !== "object") return {};
  const out = {};
  for (const model of Object.values(models)) {
    if (model && typeof model.headers === "object" && model.headers && !Array.isArray(model.headers)) {
      Object.assign(out, model.headers);
    }
  }
  return out;
}

export function resolveRequestHeaders({
  provider,
  auth,
  pluginOptions = {},
  codexHeadersEnabled = true,
  isGemini = false,
  incomingHeaders = null,
  metaReader,
} = {}) {
  const readMeta = typeof metaReader === "function" ? metaReader : (record, key) => record?.metadata?.[key];
  const cfg = resolveHeaderConfig(pluginOptions, auth, readMeta);

  let activePreset = cfg.globalPreset;
  let activePresetExplicit = cfg.globalPresetExplicit;
  if (isGemini && cfg.geminiPresetExplicit) {
    activePreset = cfg.geminiPreset;
    activePresetExplicit = true;
  }

  let basePresetHeaders;
  if (activePresetExplicit) {
    basePresetHeaders = activePreset === "codex" && !codexHeadersEnabled
      ? {}
      : { ...(HEADER_PRESETS[activePreset] ?? {}) };
  } else {
    basePresetHeaders = codexHeadersEnabled ? { ...HEADER_PRESETS.codex } : {};
  }

  const presetIsCodex = activePreset === "codex" &&
    (activePresetExplicit ? codexHeadersEnabled : codexHeadersEnabled);

  const providerModelLayer = filterCustomHeaders(parseHeaderInput(modelHeadersFromProvider(provider), { allowEmpty: true }));
  const providerLayer = filterCustomHeaders(parseHeaders(provider?.headers, { allowEmpty: true }));
  const authHeadersLayer = filterCustomHeaders(
    mergeHeaderMaps(
      parseHeaders(readMeta(auth, "headers"), { allowEmpty: true }),
      cfg.authExtraUA,
    ),
  );

  const customLayers = [
    cfg.pluginCustomHeaders,
    providerModelLayer,
    providerLayer,
    authHeadersLayer,
  ];
  if (isGemini) {
    customLayers.push(cfg.pluginGeminiHeaders, cfg.authGeminiHeaders);
  }

  const customMerged = mergeHeaderMaps(...customLayers);
  const customSetUA = hasCaseInsensitive(customMerged, "user-agent");
  const customSetOriginator = hasCaseInsensitive(customMerged, "originator");

  const combined = mergeHeaderMaps(
    { Accept: DEFAULT_HEADERS.Accept },
    basePresetHeaders,
    customMerged,
  );

  // If the default Codex preset injected originator: codex_cli_rs, but a custom
  // layer replaced User-Agent with a non-Codex UA without setting originator,
  // suppress the default Codex originator so non-Codex UAs don't leak it.
  if (presetIsCodex && !customSetOriginator) {
    const resolvedUA = getCaseInsensitive(combined, "user-agent");
    if (typeof resolvedUA === "string" && resolvedUA !== "" && !CODEX_CLIENT_UA.test(resolvedUA)) {
      deleteCaseInsensitive(combined, "originator");
    }
  }

  // Incoming allowed-UA passthrough: only when default codex preset is active
  // (not explicitly overridden to another preset) and no custom UA is configured.
  if (incomingHeaders && presetIsCodex && !activePresetExplicit && !customSetUA) {
    const incoming = new Headers(incomingHeaders);
    const incomingUA = incoming.get("user-agent") ?? "";
    if (ALLOWED_CLIENT_UA.test(incomingUA)) {
      deleteCaseInsensitive(combined, "user-agent");
      if ((!CODEX_CLIENT_UA.test(incomingUA) || incoming.has("originator")) && !customSetOriginator) {
        deleteCaseInsensitive(combined, "originator");
      }
    }
  }

  const unset = new Set();
  const set = {};
  for (const [name, value] of Object.entries(combined)) {
    if (value === "" || value === null || value === undefined) {
      unset.add(name.toLowerCase());
    } else {
      set[name] = value;
    }
  }

  return { set, unset, activePreset };
}

export function applyHeaders(h, extra, unset) {
  if (unset && typeof unset[Symbol.iterator] === "function") {
    for (const k of unset) {
      if (typeof k === "string" && k) h.delete(k);
    }
  }
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (v === undefined || v === null || v === "") h.delete(k);
    else h.set(k, String(v));
  }
  return h;
}
