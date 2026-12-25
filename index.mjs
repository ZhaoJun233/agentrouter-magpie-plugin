import { createHmac, randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";
import { explainResponse } from "./response.mjs";
import { prepareRequest } from "./request.mjs";
import { loadTextFilter } from "./content-filter.mjs";
import { parseGithubCookie } from "./github-cookie.mjs";
import { createCheckinState, waitForResult } from "./checkin-state.mjs";
import { SessionRepairError } from "./session-repair.mjs";
import { fetchWithModelGuard, isGuardTerminalResponse } from "./model-guard.mjs";
import { createModelMismatchReporter } from "./model-notice.mjs";
import {
  DEFAULT_HEADERS,
  HEADER_PRESETS,
  ALLOWED_CLIENT_UA,
  RESERVED_CUSTOM_HEADERS,
  normalizeHeaderPreset,
  parseHeaders,
  parseHeaderInput,
  filterCustomHeaders,
  mergeHeaderMaps,
  resolveRequestHeaders,
  applyHeaders,
} from "./headers.mjs";

// AgentRouter (agentrouter.org) for magpie / OpenCode.
//
// Three things make this vendor different from a plain OpenAI-compatible
// relay:
//
// 1. Its gateway only answers a client it recognises. A request whose
//    User-Agent is curl's, or a browser's, or anything else off its list is
//    refused with "unauthorized client detected", even when the key is good.
//    So the request headers are not cosmetic here: they are what gets the key
//    through, and the one that works is the vendor's own client's. They are
//    configurable — per provider and per account — and the default is that
//    client's. The provider's own switch turns that default off, for a user
//    who would rather send exactly the headers they named.
//
// 2. It has no daily check-in to call. The site is a New API deployment,
//    and most New API sites put one on GET /api/user/checkin. This one
//    does not: that path falls through to New API's *admin* route
//    /api/user/:id, which answers "权限不足" to every ordinary account —
//    the same answer it gives /api/user/foo or /api/user/zzz. The daily
//    credit is granted at sign-in instead (the site's login response
//    carries checked_in, and its settings keep DailyCheckinQuota), so
//    there is nothing for a plugin to claim after the fact. The check-in
//    hook can renew GitHub OAuth using an explicitly supplied GitHub session.
//    Legacy password login remains available only for sites supporting it.
//
// 3. /api/user/self reports quota and used_quota, but often returns an
//    Aliyun slider-captcha page instead. Try it with an access token or
//    browser session; neither credential guarantees passage through WAF.
//    A password sign-in can also return the current user record and grant
//    the day's credit. GitHub accounts may have no site password.
//
//    Without a password, what is left is the spend: /api/log/self/stat
//    answers a session or an access token with the account's used quota,
//    and /v1/dashboard/billing/usage answers the key with the same figure
//    in cents. Neither carries the credit, so those accounts report what
//    they spent rather than a balance — an invented one would be worse.
//
// Signing in with only the key is allowed. It can read consumption, but
// cannot determine remaining credit or renew a GitHub login for check-in.

const PROVIDER = "agentrouter";

// The request endpoint: where completions and the model list go. This is the
// one the user picked, and it stays what they picked even when the site the
// check-in talks to is the other front door. A site's own API lives under it.
const ENDPOINT = "https://agentrouter.org";

const SITES = {
  // The vendor runs two front doors for the same accounts. `api` is the
  // request endpoint a site serves; `site` is where its web routes are.
  org: { name: "AgentRouter", api: "https://agentrouter.org", site: "https://agentrouter.org" },
  air: { name: "AgentRouter (ps.air-outer.com)", api: "https://ps.air-outer.com", site: "https://ps.air-outer.com" },
};

// Default client headers, presets, and reserved-header rules live in headers.mjs.

// How many model keys one list read covers. A count at the page size means
// the list was cut, not that the account has that many.
const MODEL_KEY_PAGE_SIZE = 50;

// Models are listed by the vendor, so this is only what to show before a
// sign-in and the shape (limits, tool calls) each listed model takes.
const OPENAI_NPM = "@ai-sdk/openai";
const ANTHROPIC_NPM = "@ai-sdk/anthropic";
const GEMINI_NPM = "@ai-sdk/google";

const MODEL_SHAPE = {
  name: undefined,
  limit: { context: 300000, output: 128000 },
  tool_call: true,
  reasoning: true,
};

const GEMINI_INPUT_MODALITIES = { text: true, image: true, audio: true, video: true, pdf: true };
const VISION_INPUT_MODALITIES = { text: true, image: true, audio: false, video: false, pdf: false };
const ANTHROPIC_INPUT_MODALITIES = { text: true, image: true, audio: false, video: false, pdf: true };
const TEXT_OUTPUT_MODALITIES = { text: true, image: false, audio: false, video: false, pdf: false };

const KNOWN_OPENAI_MODELS = {
  "gpt-6.2-sol": {
    name: "GPT-6.2 Sol", context: 1050000, output: 128000, attachment: true,
    input: VISION_INPUT_MODALITIES, variants: ["low", "medium", "high", "xhigh"],
  },
  "gpt-6.2-astra": {
    name: "GPT-6.2 Astra", context: 1050000, output: 128000, attachment: true,
    input: VISION_INPUT_MODALITIES, variants: ["low", "medium", "high", "xhigh"],
  },
};
const ANTHROPIC_FALLBACK_DEFAULTS = {
  context: 200000, output: 64000, attachment: true,
  input: ANTHROPIC_INPUT_MODALITIES, variants: ["low", "medium", "high"],
};

const GEMINI_MODEL_DEFAULTS = {
  "gemini-4-neon": { name: "Gemini 4 Neon", context: 1048576, output: 65536, variants: ["low", "medium", "high", "xhigh"] },
  "gemini-4-carbon": { name: "Gemini 4 Carbon", context: 1048576, output: 32768, variants: ["low", "medium", "high"] },
};
const GEMINI_FALLBACK_DEFAULTS = { context: 1048576, output: 65536, variants: ["low", "medium", "high"] };
const GEMINI_MODEL_ACTION = /^\/models\/[^/:]+(?:\/[^/:]+)*:(?:generateContent|streamGenerateContent)$/;

// The models this plugin itself ships, by the name to show them under. They
// are what the row lists before the vendor's own list arrives — and what it
// falls back to when that list cannot be read.
//
// magpie also keeps a models.dev catalog, and its cached entry for this
// vendor still carries models the site has retired (see README, "模型列表从
// 哪来"). Falling back to the row's current models would re-advertise them,
// so the fallback is built from this table instead: a model shown here is one
// this plugin vouches for.
const DECLARED_MODELS = {
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.2-astra": "GPT-6.2 Astra",
};

// codexHeaders is whether requests are sent as a Codex CLI's, as the
// provider's own switch has it. The switch is the vendor's whitelist made
// optional: off, only the headers the user gave are sent. It is read from the
// host when the plugin loads (magpie hands the reader over as input.magpie),
// and defaults to on — including on a host too old to have the switch, which
// is why the option is checked for rather than assumed.
let codexHeaders = () => true;
let activePluginOptions = () => ({});

const REQUEST_TIMEOUT = 30_000;
const CHECKIN_TIMEOUT = 25_000;
const USAGE_BUDGET_TIMEOUT = 15_000;
const USAGE_STEP_TIMEOUT = 6_000;
const USAGE_STAT_TIMEOUT = 4_000;
const USAGE_BALANCE_CACHE_MS = 5 * 60_000;
const USAGE_WAF_COOLDOWN_MS = 10 * 60_000;
const USAGE_CACHE_MAX_ENTRIES = 128;
const SITE_API_HEADERS = Object.freeze({ Accept: "application/json", "User-Agent": "Mozilla/5.0" });

const siteOf = (id) => SITES[id] ?? SITES.org;

// Both OAuth sign-in methods ask these first, so they are named once.
// The host reads them the way the plugin's own prompts gave them: the site
// pick first, then the system access token that is not a model Key.
const SITE_PROMPT = {
  type: "select",
  key: "site",
  message: "选择账号所在的站点（重复登录同一 Key 可能覆盖已有设置）",
  options: [
    { value: "org", label: "国际站 agentrouter.org" },
    { value: "air", label: "国内站 ps.air-outer.com" },
  ],
};

const MODEL_SITE_PROMPT = { ...SITE_PROMPT, key: "modelSite" };
const MODEL_KEY_PROMPT = {
  type: "password",
  key: "modelKey",
  message: "模型 API Key（读取模型列表成功后自动保存）",
  placeholder: "粘贴站点「令牌」页的完整模型 API Key",
  validate(value) {
    if (!usableModelKey(value) || /[^\x21-\x7e]/.test(value.trim())) {
      return "请粘贴一条完整的模型 API Key，去掉 Bearer 前缀、空格和掩码。";
    }
  },
};

const ACCESS_TOKEN_PROMPT = {
  type: "password",
  key: "accessToken",
  message: "系统访问令牌（个人设置 → 访问令牌，不是模型 API Key）",
  validate: value => {
    const token = String(value ?? "").trim();
    if (!token) return "请输入系统访问令牌。已有模型 Key 可选「API Key 快捷接入」。";
    if (/[\s\x00-\x1f\x7f]/.test(token)) return "请只粘贴一条系统访问令牌，去掉请求头前缀和换行。";
  },
};

function withTimeout(ms) {
  return AbortSignal.timeout(ms);
}

function composeSignal(timeoutMs, outerSignal) {
  const timeout = withTimeout(timeoutMs);
  return outerSignal ? AbortSignal.any([timeout, outerSignal]) : timeout;
}

// headersOf is what a request to the vendor is sent with, delegated to
// resolveRequestHeaders in headers.mjs so presets, plugin options, provider/
// model headers, account headers, and Gemini overrides stay consistent.
function headersOf(provider, auth, routeOpts = {}) {
  return resolveRequestHeaders({
    provider,
    auth,
    pluginOptions: routeOpts.pluginOptions ?? activePluginOptions(),
    codexHeadersEnabled: routeOpts.codexHeadersEnabled ?? codexHeaders(),
    isGemini: routeOpts.isGemini === true,
    incomingHeaders: routeOpts.incomingHeaders ?? null,
    metaReader: meta,
  }).set;
}

// isURLish says whether a value can be a base URL at all: an http(s) address
// without embedded credentials, query string, or fragment.
function isURLish(v) {
  const trimmed = String(v ?? "").trim();
  if (!trimmed || trimmed.includes("?") || trimmed.includes("#") || /[\s\\\u0000-\u001f\u007f]/.test(trimmed)) {
    return false;
  }
  try {
    const u = new URL(trimmed);
    return (u.protocol === "https:" || u.protocol === "http:") && Boolean(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

function isSafeRequestUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? ""));
    return (u.protocol === "https:" || u.protocol === "http:") && Boolean(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

// apiBase is the base completions go to. It follows the account's own
// endpoint when it gave one, and otherwise the endpoint this plugin was built
// for — never the check-in site, so picking ps.air-outer.com for the check-in
// doesn't quietly move requests off agentrouter.org.
//
// A stored endpoint that isn't a URL is ignored rather than used: the
// request then still goes to the vendor, which is what the account wanted
// when it pasted a key there.
function apiBase(provider, auth) {
  const said = String(meta(auth, "endpoint") ?? provider?.endpoint ?? "").trim();
  if (isURLish(said)) return `${said.replace(/\/+$/, "")}/v1`;
  const base = String(meta(auth, "apiBase") ?? "").trim();
  if (base) return base.replace(/\/+$/, "");
  // The native key form saves select answers verbatim. Legacy site alone
  // controls check-in only, so new native sign-ins use a separate field.
  if (meta(auth, "modelSite") === "air") return `${SITES.air.api}/v1`;
  return `${ENDPOINT}/v1`;
}

function positiveNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  return undefined;
}

function isGeminiModel(model) {
  const types = model?.supported_endpoint_types;
  if (Array.isArray(types) && types.length > 0) {
    return types.some(type => String(type ?? "").trim().toLowerCase() === "gemini");
  }
  return /^gemini(?:[-._/]|$)/i.test(String(model?.id ?? "").trim());
}

function isAnthropicOnlyModel(model) {
  const types = model?.supported_endpoint_types;
  if (Array.isArray(types) && types.length > 0) {
    const normalized = types.map(type => String(type ?? "").trim().toLowerCase());
    return normalized.includes("anthropic") && !normalized.includes("openai") && !normalized.includes("gemini");
  }
  return /^claude(?:[-._/]|$)/i.test(String(model?.id ?? "").trim());
}

function isAnthropicMessagesUrl(rawUrl) {
  try { return new URL(String(rawUrl ?? "")).pathname.endsWith("/messages"); }
  catch { return false; }
}

function variantsFromReasoning(model, fallbackVariants) {
  const options = Array.isArray(model?.reasoning_options) ? model.reasoning_options : [];
  const effort = options.find(entry => entry?.type === "effort" && Array.isArray(entry.values))?.values;
  const values = Array.isArray(effort)
    ? [...new Set(effort.map(v => typeof v === "string" ? v.trim() : "").filter(v => /^[a-z][a-z0-9_-]{0,31}$/.test(v) && v !== "default"))]
    : [];
  const selected = values.length ? values : (Array.isArray(fallbackVariants) ? fallbackVariants : []);
  return selected.length ? Object.fromEntries(selected.map(v => [v, { reasoningEffort: v }])) : undefined;
}

function toGeminiBase(v1Base) {
  const clean = String(v1Base ?? "").trim().replace(/\/+$/, "");
  if (!clean) return `${ENDPOINT}/v1beta`;
  const stripped = clean.endsWith("/v1") ? clean.slice(0, -3) : clean;
  if (stripped.endsWith("/v1beta")) return stripped;
  return `${stripped}/v1beta`;
}

function inspectGeminiUrl(rawUrl) {
  const original = String(rawUrl ?? "");
  let u;
  try { u = new URL(original); } catch { return { url: original, isGemini: false }; }
  const idx = u.pathname.lastIndexOf("/models/");
  if (idx < 0) return { url: original, isGemini: false };
  const prefix = u.pathname.slice(0, idx);
  const suffix = u.pathname.slice(idx);
  if (!GEMINI_MODEL_ACTION.test(suffix)) return { url: original, isGemini: false };
  if (prefix.endsWith("/v1/v1beta")) {
    u.pathname = `${prefix.slice(0, -10)}/v1beta${suffix}`;
    return { url: u.href, isGemini: true };
  }
  if (prefix.endsWith("/v1")) {
    u.pathname = `${prefix.slice(0, -3)}/v1beta${suffix}`;
    return { url: u.href, isGemini: true };
  }
  return { url: original, isGemini: true };
}

function resolveGeminiTarget(input, init) {
  const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input ?? "");
  const { url: rewritten, isGemini } = inspectGeminiUrl(rawUrl);
  if (rewritten === rawUrl) return { target: input, isGemini };
  if (!(input instanceof Request)) return { target: rewritten, isGemini };
  const useInputBody = init?.body == null && input.body != null;
  return {
    target: new Request(rewritten, {
      method: input.method,
      headers: input.headers,
      cache: input.cache,
      credentials: input.credentials,
      redirect: input.redirect,
      integrity: input.integrity,
      ...(useInputBody ? { body: input.body, duplex: "half" } : {}),
      signal: input.signal,
    }),
    isGemini,
  };
}

// siteBase is where the site's own web routes are: the balance and the
// check-in. It follows the site the account signed in to, not the request
// endpoint, since a front door's web routes are its own.
function siteBase(provider, auth) {
  const said = String(meta(auth, "siteURL") ?? provider?.siteURL ?? "").trim();
  if (said) return said.replace(/\/+$/, "");
  return siteOf(siteName(auth) || provider?.site).site;
}

// meta reads a field the account keeps, whether magpie hands the auth as the
// flat record ({type, key, accessToken, …}) or with the sign-in's answers
// under metadata ({type, key, metadata: {accessToken, …}}). Both shapes reach
// a hook: the flat one from the store, the nested one from what authorize
// returned, so every reader goes through here.
function meta(auth, name) {
  if (!auth) return undefined;
  const flat = auth[name];
  if (flat !== undefined && flat !== null && String(flat).trim() !== "") return flat;
  const nested = auth.metadata?.[name];
  return nested === undefined || nested === null ? undefined : nested;
}

// userToken is the credential the site's own /api/user routes take: the
// access token from the profile page. An sk- key is not one of those, and
// sending it there is what makes the balance read as "access token 无效".
function userToken(auth) {
  return String(meta(auth, "accessToken") ?? "").trim();
}

// apiKey is the credential completions take.
function apiKey(auth) {
  return String(auth?.key ?? "").trim();
}

// userId is the New-Api-User header's value. A New API site answers 401 to
// a session that is good but doesn't say which user it is, so the account
// keeps the id beside the token.
function userId(auth) {
  return String(meta(auth, "userId") ?? "").trim();
}

// headersText is the account's own header block, if it gave one.
function headersText(auth) {
  return String(meta(auth, "headers") ?? "");
}

// cookieText is the browser cookie the account copied from the site.
// A valid session authenticates user reads. WAF can still challenge those
// reads even when the same Cookie works in a browser.
function cookieText(auth) {
  return String(meta(auth, "cookie") ?? "").trim();
}

// parseCookies turns the text a browser shows for a site ("a=1; b=2", or
// the tab-separated lines of a devtools cookie table) into a Cookie header.
// A name repeated keeps its last value, as the browser's own send would.
function parseCookies(text) {
  const out = [];
  const seen = new Map();
  for (const raw of String(text ?? "").split(/\r?\n|;/)) {
    const s = raw.trim();
    if (!s || s.startsWith("#")) continue;
    // A devtools row is "name<TAB>value<TAB>domain…"; a plain pair is
    // "name=value". Both keep only the first two fields.
    const cols = s.split("\t");
    let name, value;
    if (cols.length > 1) {
      name = cols[0].trim();
      value = (cols[1] ?? "").trim();
    } else {
      const at = s.indexOf("=");
      if (at < 1) continue;
      name = s.slice(0, at).trim();
      value = s.slice(at + 1).trim();
    }
    if (!name) continue;
    if (seen.has(name)) out[seen.get(name)] = `${name}=${value}`;
    else {
      seen.set(name, out.length);
      out.push(`${name}=${value}`);
    }
  }
  return out.join("; ");
}

// siteName is the site the account signed in to.
function siteName(auth) {
  return String(meta(auth, "modelSite") ?? meta(auth, "site") ?? "org");
}

// siteApiHeaders keeps site web calls (/api/user/*, /api/log/*) decoupled
// from model-gateway presets (codex_cli_rs, originator, etc.) while honoring
// non-reserved account-level metadata.headers overrides and explicit unsets.
function siteApiHeaders(auth) {
  const custom = filterCustomHeaders(parseHeaders(headersText(auth), { allowEmpty: true }));
  const h = mergeHeaderMaps(SITE_API_HEADERS, custom);
  for (const existing of Object.keys(h)) {
    const lower = existing.toLowerCase();
    if (h[existing] === "" || lower === "authorization" || lower === "content-type") {
      delete h[existing];
    }
  }
  return h;
}

// userHeaders are what a /api/user call carries: neutral site headers,
// the access token, the user id when the account knows it, and the browser
// cookie that gets past the WAF when the account has one.
function userHeaders(provider, auth, _routeOpts = {}) {
  const h = siteApiHeaders(auth);
  const token = userToken(auth);
  if (token) h.Authorization = token;
  if (userId(auth)) h["New-Api-User"] = userId(auth);
  const cookie = parseCookies(cookieText(auth));
  if (cookie) h.Cookie = cookie;
  return h;
}

// masked keeps a value out of a message: a key or a token never goes into
// an error the user sees or a log line.
function masked(v) {
  const s = String(v ?? "");
  if (s.length <= 8) return s ? "…" : "";
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

async function jsonOrText(res, { maxBytes = 128 * 1024 } = {}) {
  let text;
  if (Object.hasOwn(res, "text") || !res.body || typeof res.body.getReader !== "function") {
    text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return /^\s*<(?:!doctype|html)/i.test(text)
        ? { json: undefined, text: text.slice(0, 256), truncated: true }
        : { json: undefined, text: "", truncated: true };
    }
  } else {
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let bytes = 0;
    text = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          text += decoder.decode();
          break;
        }
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          const preview = text || decoder.decode(value.subarray(0, 256));
          void reader.cancel().catch(() => {});
          return /^\s*<(?:!doctype|html)/i.test(preview)
            ? { json: undefined, text: preview.slice(0, 256), truncated: true }
            : { json: undefined, text: "", truncated: true };
        }
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }
  try {
    return { json: JSON.parse(text), text };
  } catch {
    return { json: undefined, text };
  }
}

// ---- signing in with GitHub ---------------------------------------------------

// The site's own callback page (/oauth/github) is a route in its single-page
// app, and that route redeems the code the instant it loads — so by the time
// the user has copied the address out of the browser, the code is already
// spent and the exchange here fails with "code is incorrect or expired".
//
// A path *under* that one is not a route, so the app shows its "page not
// found" screen and leaves the code alone, which is what this needs. GitHub
// must allow this exact callback or have wildcard matching enabled for the
// registered parent. Only the owner of the site's OAuth app can configure it.
//
// No other provider gets the same treatment: every other site the vendor
// runs signs in inside its own app, which spends the code on the callback
// route before the address bar can be read (linuxdo-login, verified against
// the real site's bundle). Nothing here redirects to those routes, so a
// browser sign-in hands the code to the app, not to this plugin.
const GITHUB_CALLBACK_PATH = "/oauth/github/magpie";

// Login accepts only a full callback URL belonging to this flow.
function githubCallbackCode(pasted, expectedURL, state) {
  const text = String(pasted ?? "").trim();
  if (!text || text.length > 8192) return "";
  try {
    const url = new URL(text);
    const expected = new URL(expectedURL);
    const params = url.searchParams;
    if (url.origin !== expected.origin || url.pathname !== expected.pathname ||
        url.username || url.password || url.hash || params.has("error") ||
        params.getAll("state").length !== 1 || params.get("state") !== state ||
        params.getAll("code").length !== 1) return "";
    const code = params.get("code");
    return /^[A-Za-z0-9_-]{8,2048}$/.test(code ?? "") ? code : "";
  } catch {
    return "";
  }
}

// callbackUrl is where GitHub is asked to send the browser. It has to sit on
// the origin the site's app registered — the site's own web routes, which the
// site reports — because GitHub checks the callback's host, and the code is
// checked against the site's app rather than against anything here.
const callbackUrl = (origin) => `${origin}${GITHUB_CALLBACK_PATH}`;

// oauthState asks the site for the state its GitHub sign-in expects. The site
// issues it and later checks it on the callback, so it can't be made up here.
async function oauthState(base) {
  try {
    const res = await fetch(`${base}/api/oauth/state?mode=login`, {
      redirect: "error",
      headers: DEFAULT_HEADERS,
      signal: withTimeout(REQUEST_TIMEOUT),
    });
    const { json } = await jsonOrText(res);
    const st = typeof json?.data === "string" ? json.data.trim() : "";
    if (!res.ok || json?.success !== true || !st) return { ok: false, why: "站点没有下发 OAuth state" };
    const stateCookie = sessionOf(res);
    return { ok: true, state: st, stateCookie };
  } catch {
    return { ok: false, why: "拿不到 OAuth state" };
  }
}

// siteAuthConfig reads the facts the authorize URL needs out of the site's own
// status: the GitHub app whose callback the site owns, and the origin that
// callback lives on. The origin is not simply the front door the user picked —
// the vendor runs two (org and air) for the same accounts, and GitHub matches
// the callback against the app's registered host, which only the site's own
// `server_address` names.
async function siteAuthConfig(base) {
  try {
    const res = await fetch(`${base}/api/status`, {
      redirect: "error",
      headers: DEFAULT_HEADERS,
      signal: withTimeout(REQUEST_TIMEOUT),
    });
    const { json } = await jsonOrText(res);
    const id = typeof json?.data?.github_client_id === "string" ? json.data.github_client_id.trim() : "";
    if (!res.ok || json?.success === false || json?.data?.github_oauth === false || !id) {
      return { ok: false, why: "站点没有开启 GitHub 登录" };
    }
    const reported = json.data.server_address;
    if (reported != null && typeof reported !== "string") return { ok: false, why: "站点回调地址无效" };
    const url = new URL(String(reported ?? "").trim() || base);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
        !Object.values(SITES).some(site => site.site === url.origin)) {
      return { ok: false, why: "站点回调地址不受信任" };
    }
    return { ok: true, id, origin: url.origin };
  } catch {
    return { ok: false, why: "读不到站点配置" };
  }
}

// sessionOf pulls the site's session cookie out of a response. This site
// answers a sign-in by setting `session` rather than by putting a token in
// the body, and `get("set-cookie")` joins every cookie with ", " — a
// character that also appears inside one (an Expires date) — so the separate
// entries are what get read when the runtime offers them.
function sessionOf(res) {
  let lines = [];
  try {
    if (typeof res.headers.getSetCookie === "function") lines = res.headers.getSetCookie() ?? [];
  } catch {
    lines = [];
  }
  if (!lines.length) {
    const joined = res.headers.get("set-cookie");
    if (joined) lines = [joined];
  }
  for (const line of lines) {
    const m = /(?:^|[;,])\s*session=([^;,\s]+)/.exec(String(line));
    if (m) return m[1];
  }
  return "";
}

// redeemGithub trades the code for the site's sign-in. The answer is the user
// record: `quota` is the balance and `checked_in` says whether this sign-in
// granted the day's credit, and the same response carries the session the
// /api/user routes take. The account keeps this session alongside the
// system access token explicitly entered before authorization.
async function redeemGithub(base, code, state, inputs) {
  const token = String(inputs.accessToken ?? "").trim();
  if (!token) return { type: "failed", error: "缺少系统访问令牌，请重新登录或改用 API Key 接入。" };
  const headers = { ...DEFAULT_HEADERS };
  if (inputs.stateCookie) headers.Cookie = "session=" + inputs.stateCookie;
  const u = new URL(base + "/api/oauth/github");
  u.searchParams.set("code", code);
  u.searchParams.set("state", state);
  u.searchParams.set("mode", "login");
  const res = await fetch(u, { headers, redirect: "manual", signal: withTimeout(REQUEST_TIMEOUT) });
  const session = sessionOf(res);
  const { json } = await jsonOrText(res);
  const d = json?.data;
  const id = positiveId(d?.id);
  if (!res.ok || json?.success !== true || !id) {
    return { type: "failed", error: "GitHub 授权兑换未完成，授权码可能已使用或过期；请重新授权或改用 API Key 接入。" };
  }
  const found = await keyOf(base, token, id);
  if (found.kind !== "found") {
    return { type: "failed", error: keyProblem(found.kind) + "。请改用 API Key 接入，或确认后主动重试。" };
  }
  return {
    type: "success",
    key: found.key,
    metadata: {
      site: base === SITES.air.site ? "air" : "org",
      ...(base === SITES.air.site ? { apiBase: `${SITES.air.api}/v1` } : {}),
      accessToken: token,
      userId: id,
      ...(session ? { cookie: "session=" + session } : {}),
    },
  };
}

function keyProblem(kind) {
  const messages = {
    invalidId: "模型 Key ID 需为纯数字，或留空",
    missing: "未找到启用且完整的模型 Key",
    ambiguous: "存在多个不同的模型 Key，无法确定使用哪一个",
    incomplete: "模型 Key 列表可能不完整，无法确定唯一候选",
    rejected: "站点拒绝读取模型 Key，请检查系统访问令牌及权限",
    blocked: "读取模型 Key 时遇到站点验证页",
    unsupported: "站点返回的模型 Key 列表格式无法确认",
    upstream: "站点暂时无法提供模型 Key 列表",
    network: "读取模型 Key 的网络请求失败或超时",
  };
  return messages[kind] ?? "无法读取模型 Key";
}

function positiveId(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? value : "";
}

function modelKeyIdProblem(value) {
  const id = String(value ?? "").trim();
  return !id || /^[1-9][0-9]*$/.test(id) ? undefined : keyProblem("invalidId");
}

function usableModelKey(value) {
  if (typeof value !== "string") return false;
  const key = value.trim();
  return key !== "" && !["agentrouter", "your_api_key"].includes(key.toLowerCase()) && !/[*…<>]|\.\.\.|\s/.test(key);
}

function activeKey(item) {
  if (item?.status !== 1) return false;
  const expiry = item.expired_time;
  return expiry == null || expiry === -1 || (Number.isFinite(expiry) && expiry > Date.now() / 1000);
}

function enabledModelKey(item) {
  return activeKey(item) && usableModelKey(item.key) ? item.key.trim() : null;
}

function selectModelKey(json, pageSize) {
  const data = json?.data;
  const items = Array.isArray(data) ? data : data?.items;
  if (!Array.isArray(items)) return { kind: "unsupported" };
  const total = Array.isArray(data) ? json.total : data?.total;
  if (total != null && (!Number.isSafeInteger(total) || total < items.length)) return { kind: "unsupported" };
  if (total != null ? total > items.length : items.length >= pageSize) return { kind: "incomplete" };
  const keys = new Set();
  const ids = new Set();
  let maskedListing = false;
  for (const item of items) {
    const key = enabledModelKey(item);
    if (!key) {
      if (activeKey(item) && typeof item.key === "string" && /[*…]|\.\.\./.test(item.key)) maskedListing = true;
      continue;
    }
    keys.add(key);
    const id = positiveId(item.id);
    if (id && id.length <= 19) ids.add(id);
  }
  if (maskedListing) return { kind: "incomplete" };
  if (keys.size === 0) return { kind: "missing" };
  if (keys.size !== 1) return { kind: "ambiguous", ids: [...ids] };
  return { kind: "found", key: keys.values().next().value };
}

async function keyOf(base, token, id) {
  const pageSize = 10;
  try {
    const res = await fetch(base + "/api/token/?p=1&page_size=" + pageSize, {
      redirect: "error",
      headers: { ...DEFAULT_HEADERS, Authorization: token, "New-Api-User": id },
      signal: withTimeout(REQUEST_TIMEOUT),
    });
    const { json, text } = await jsonOrText(res);
    if (!json && /^\s*</.test(text)) return { kind: "blocked" };
    if (res.status === 401 || res.status === 403) return { kind: "rejected" };
    if (!res.ok) return { kind: "upstream" };
    if (json?.success === false) return { kind: "rejected" };
    return selectModelKey(json, pageSize);
  } catch {
    return { kind: "network" };
  }
}

// storedKeyOf is the same read for the sign-in that already holds the system
// token and the user id: no provider code, no login, only the account's own
// keys. A named Key ID reads that one key on its own; otherwise the account
// needs exactly one enabled key to be usable without a choice.
async function storedKeyOf(base, token, id, keyId) {
  const requested = String(keyId ?? "").trim();
  if (modelKeyIdProblem(requested)) return { kind: "invalidId" };
  try {
    const url = requested ? `${base}/api/token/${requested}` : `${base}/api/token/?p=1&page_size=${MODEL_KEY_PAGE_SIZE}`;
    const res = await fetch(url, {
      redirect: "error",
      headers: { ...DEFAULT_HEADERS, Authorization: token, "New-Api-User": id },
      signal: withTimeout(REQUEST_TIMEOUT),
    });
    const { json, text } = await jsonOrText(res);
    if (!json && /^\s*</.test(text)) return { kind: "blocked" };
    if (res.status === 401 || res.status === 403) return { kind: "rejected" };
    if (!res.ok) return { kind: "upstream" };
    // A list that answers a business failure is a credential the site refuses;
    // a named id that answers one simply is not this account's key.
    if (json?.success === false) return requested ? { kind: "missing" } : { kind: "rejected" };
    if (requested) {
      if (json?.data?.id != null && positiveId(json.data.id) !== requested) return { kind: "missing" };
      const key = enabledModelKey(json?.data);
      return key ? { kind: "found", key } : { kind: "missing" };
    }
    return selectModelKey(json, MODEL_KEY_PAGE_SIZE);
  } catch {
    return { kind: "network" };
  }
}

function keyReadFailure(kind) {
  const advice = {
    ambiguous: "请指定模型 Key ID。",
    incomplete: "请在「令牌」页查看目标模型 Key ID。",
    missing: "请在「令牌」页确认该 Key 已启用且未过期。",
    rejected: "请核对站点、用户 ID 和系统访问令牌。",
    blocked: "请在浏览器中完成站点验证后重试。",
    upstream: "请稍后重试。",
    network: "请检查网络后重试。",
  };
  return { type: "failed", error: `${keyProblem(kind)}。${advice[kind] ?? ""}也可改用 API Key 快捷接入。` };
}

async function systemTokenFlow(inputs, interactive) {
  const token = String(inputs?.accessToken ?? "").trim();
  const userId = String(inputs?.userId ?? "").trim();
  const keyId = String(inputs?.modelKeyId ?? "").trim();
  const error = ACCESS_TOKEN_PROMPT.validate(token) || userIdProblem(userId) || modelKeyIdProblem(keyId);
  if (error) return { type: "failed", error };
  const selected = siteOf(inputs?.site);
  const site = selected === SITES.air ? "air" : "org";
  const read = id => storedKeyOf(selected.site, token, userId, id);
  const finish = found => found.kind === "found" ? {
    type: "success",
    key: found.key,
    metadata: {
      site,
      ...(site === "air" ? { apiBase: `${SITES.air.api}/v1` } : {}),
      accessToken: token,
      userId,
    },
  } : keyReadFailure(found.kind);
  const url = `${selected.site}/console/token`;
  // Keep reads inside the host's proxied sign-in, never in prompt discovery.
  if (!interactive || keyId) {
    return {
      url: interactive ? "" : url, method: "auto",
      instructions: "正在读取已有模型 Key，无需浏览器授权。",
      callback: async () => finish(await read(keyId)),
    };
  }
  const found = await read("");
  if (found.kind === "found") {
    return {
      url: "", method: "auto", instructions: "找到一把可用模型 Key，保存后可测试连接。",
      callback: async () => finish(found),
    };
  }
  if (found.kind !== "ambiguous" && found.kind !== "incomplete") return keyReadFailure(found.kind);
  const choices = found.ids?.slice(0, 10).join("、");
  return {
    url, method: "code",
    instructions: [
      keyProblem(found.kind) + "。",
      choices ? `可用 ID${found.ids.length > 10 ? "（前 10 个）" : ""}为 ${choices}。` : "",
      "请在「令牌」页确认名称，在 Code 栏输入目标模型 Key ID（数字）。请勿粘贴密钥。",
    ].join(""),
    callback: async value => {
      const id = String(value ?? "").trim();
      if (!id || modelKeyIdProblem(id)) return { type: "failed", error: "请输入「令牌」页 ID 列的模型 Key ID（正整数）。" };
      return finish(await read(id));
    },
  };
}

function userIdProblem(value) {
  if (!/^[1-9][0-9]*$/.test(String(value ?? "").trim())) return "请填写数字用户 ID，见站点「令牌」页请求头 New-Api-User。";
}

// signIn is one POST to the site's login route, and it handles both the day's
// check-in and (when populated) the balance fallback.
//
// The vendor grants its daily credit at sign-in rather than through a route
// of its own — its front end says "签到成功，新增额度已到账" when the login
// response has checked_in. The login response may also carry quota and
// used_quota, though on deployments that omit quota fields in the login struct
// both return placeholder zero values (`quota: 0, used_quota: 0`), which must
// not be trusted as a `$0.00` balance. When populated, signIn also surfaces the
// response's `session` cookie and `userId` in memory for an optional non-WAF
// `/api/user/self` lookup.
//
// It answers {ok, checkedIn?, balance?, name?, session?, userId?, why?}. The
// caller decides whether a false `ok` is the account's to fix (wrong password)
// or nobody's (the site is down), so the reasons stay distinguishable here.
async function signIn(provider, auth, { signal, timeoutMs = REQUEST_TIMEOUT } = {}) {
  const user = String(meta(auth, "username") ?? "").trim();
  const pass = String(meta(auth, "password") ?? "");
  if (!user || !pass) return { ok: false, why: "no-password" };
  if (signal?.aborted) return { ok: false, why: "unreachable" };
  const h = siteApiHeaders(auth);
  h["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(`${siteBase(provider, auth)}/api/user/login`, {
      method: "POST",
      redirect: "error",
      headers: h,
      body: JSON.stringify({ username: user, password: pass }),
      signal: composeSignal(timeoutMs, signal),
    });
  } catch {
    return { ok: false, why: "unreachable" };
  }
  let json;
  try {
    json = await checkinPayload(res);
  } catch (error) {
    if (error === CAPTCHA) return { ok: false, why: "captcha", blocked: true };
    return { ok: false, why: "unreachable" };
  }
  if (!json) {
    return { ok: false, why: `HTTP ${res.status}` };
  }
  if (!res.ok || (json.success !== undefined && json.success !== true)) {
    const msg = String(json.message ?? json.msg ?? "");
    // A site failure must never expire credentials or grant a reward.
    const rejected = /密码(?:错误|不正确|不对|不匹配|有误|无效)|(?:账号|账户|用户)(?:已)?(?:被)?封禁/.test(msg)
      || /\b(?:invalid|wrong|incorrect) (?:username(?: or |\/))?(?:password|credentials)\b/i.test(msg)
      || /\b(?:password (?:is )?(?:wrong|incorrect|invalid|rejected)|(?:account|user) (?:is |has been )?banned)\b/i.test(msg);
    if (json.success === false && (res.ok || [400, 401, 403].includes(res.status)) && rejected) {
      return { ok: false, why: "bad-password" };
    }
    return { ok: false, why: res.ok ? "refused" : `HTTP ${res.status}` };
  }
  const d = json.data ?? {};
  const quota = quotaNumber(d.quota);
  const used = quotaNumber(d.used_quota);
  const hasUsableQuota =
    Number.isFinite(quota) && Number.isFinite(used) && !(quota === 0 && used === 0);
  const balance =
    hasUsableQuota
      ? { quota, used, name: d.username ?? d.display_name ?? "" }
      : undefined;
  if (balance) balance.total = balance.quota + balance.used;
  const session = sessionOf(res);
  const loginUserId = positiveId(d.id);
  // `checked_in: true` means *this* sign-in granted the day's credit. A false
  // means no new grant; a missing/non-boolean marker proves nothing.
  return {
    ok: true,
    checkedIn: json.success === true ? d.checked_in : undefined,
    balance,
    name: d.username ?? d.display_name ?? "",
    ...(session ? { session } : {}),
    ...(loginUserId ? { userId: loginUserId } : {}),
  };
}

// Try the read-only user endpoint first, then password sign-in. Preserve
// the failure reason when neither returns a complete quota record.
async function balance(provider, auth, { signal, timeoutMs = USAGE_STEP_TIMEOUT, routeOpts, account, probe } = {}) {
  const viaToken = await balanceByToken(provider, auth, { signal, timeoutMs, routeOpts });
  if (viaToken.ok) return viaToken;
  if (signal?.aborted) return viaToken;
  if (!meta(auth, "username") || !meta(auth, "password")) return viaToken;
  if (probe && !probe.canContinue()) return { ok: false, superseded: true };
  const viaLogin = account
    ? await account.password(composeSignal(timeoutMs, signal))
    : await signIn(provider, auth, { signal, timeoutMs });
  if (viaLogin.ok && viaLogin.balance) return { ok: true, balance: viaLogin.balance, userId: viaLogin.userId };
  if (viaLogin.ok) {
    if (viaToken.blocked) return { ...viaToken, loginNoQuota: true };
    if (viaLogin.session && !signal?.aborted) {
      if (probe && !probe.canContinue(account?.loginOrder)) return { ok: false, superseded: true };
      const sessionAuth = {
        metadata: {
          site: siteName(auth),
          siteURL: meta(auth, "siteURL"),
          headers: meta(auth, "headers"),
          cookie: `session=${viaLogin.session}`,
          userId: viaLogin.userId || userId(auth),
        },
      };
      const viaSession = await balanceByToken(provider, sessionAuth, { signal, timeoutMs, routeOpts });
      if (viaSession.ok) return viaSession;
      if (viaSession.blocked) return { ...viaSession, loginNoQuota: true };
    }
    if (viaToken.expired) return { ...viaToken, loginNoQuota: true };
    return { ok: false, why: "no-quota" };
  }
  // Report the reason the user can act on: a wrong password outranks a
  // captcha, and a missing password means the token route's failure is the
  // real one.
  if (viaLogin.why === "bad-password") return { ok: false, why: "expired", expired: true };
  if (viaToken.blocked) return viaToken;
  if (viaLogin.why !== "no-password") return viaLogin;
  return viaToken;
}

// Read /api/user/self with either an access token or a browser session.
async function balanceByToken(provider, auth, { signal, timeoutMs = USAGE_STEP_TIMEOUT, routeOpts } = {}) {
  if (!userToken(auth) && !parseCookies(cookieText(auth))) return { ok: false, why: "no-token" };
  if (signal?.aborted) return { ok: false, why: "unreachable" };
  try {
    const res = await fetch(`${siteBase(provider, auth)}/api/user/self`, {
      redirect: "error",
      headers: userHeaders(provider, auth, routeOpts),
      signal: composeSignal(timeoutMs, signal),
    });
    const { json, text } = await jsonOrText(res);
    // New API answers 200 with success:false for a token it refuses, so the
    // status alone doesn't say; the body does.
    if (json && json.success === false) {
      const msg = String(json.message ?? "");
      if (/access\s*token|token.*(无效|invalid)|未登录/i.test(msg)) return { ok: false, why: "expired", expired: true };
      return { ok: false, why: "refused" };
    }
    if (!res.ok) return { ok: false, why: `HTTP ${res.status}` };
    // The site sits behind a WAF that answers an HTML slider-captcha page
    // with 200 instead of the JSON: saying "<!doctype html>" back to the
    // user hides the real problem, which is that the read was blocked and a
    // sign-in is what gets past it.
    if (!json) {
      if (/^\s*<(?:!doctype|html)/i.test(String(text))) {
        return { ok: false, why: "blocked", blocked: true };
      }
      return { ok: false, why: "invalid-response" };
    }
    const d = json.data ?? {};
    const quota = quotaNumber(d.quota);
    const used = quotaNumber(d.used_quota);
    if (!Number.isFinite(quota) || !Number.isFinite(used)) return { ok: false, why: "no-quota" };
    return {
      ok: true,
      userId: d.id == null ? userId(auth) : positiveId(d.id),
      balance: { quota, used, total: quota + used, name: d.username ?? d.display_name ?? "" },
    };
  } catch {
    return { ok: false, why: "unreachable" };
  }
}

// These endpoints report cumulative consumption, never remaining credit.
// Prefer the lightweight API key billing endpoint first; /api/log/self/stat can
// take 20-30s+ on high-volume accounts and exceed Magpie's 20s usage deadline.
async function spendOf(provider, auth, { signal, routeOpts } = {}) {
  if (signal?.aborted) return { ok: false };
  const rate = quotaRate(provider);
  const reads = [];
  if (apiKey(auth)) {
    reads.push({
      url: `${apiBase(provider, auth)}/dashboard/billing/usage`,
      headers: { ...headersOf(provider, auth, routeOpts), Authorization: `Bearer ${apiKey(auth)}` },
      field: "total_usage",
      divisor: 100,
      timeoutMs: USAGE_STEP_TIMEOUT,
    });
  }
  if (userToken(auth) || parseCookies(cookieText(auth))) {
    reads.push({
      url: `${siteBase(provider, auth)}/api/log/self/stat`,
      headers: userHeaders(provider, auth, routeOpts),
      field: "quota",
      divisor: rate,
      timeoutMs: USAGE_STAT_TIMEOUT,
    });
  }
  for (const read of reads) {
    if (signal?.aborted) break;
    try {
      const res = await fetch(read.url, {
        redirect: "error",
        headers: read.headers,
        signal: composeSignal(read.timeoutMs, signal),
      });
      const { json } = await jsonOrText(res);
      if (!res.ok || !json || json.success === false) continue;
      const value = (json.data ?? json)[read.field];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
      return { ok: true, spent: value / read.divisor };
    } catch {
      // A failed billing or user read must not prevent the remaining fallback.
    }
  }
  return { ok: false };
}

function quotaNumber(value) {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return NaN;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

function quotaRate(provider) {
  const rate = Number(provider?.quotaPerUnit ?? 500000);
  return Number.isFinite(rate) && rate > 0 ? rate : 500000;
}

function cloneUsageResult(result) {
  if (!result || typeof result !== "object") return result;
  return {
    ...result,
    windows: Array.isArray(result.windows) ? result.windows.map(w => ({ ...w })) : [],
  };
}

const deriveUsageKey = promisify(scrypt);

function createUsageCache({
  now = () => Date.now(),
  balanceTtlMs = USAGE_BALANCE_CACHE_MS,
  wafCooldownMs = USAGE_WAF_COOLDOWN_MS,
  maxEntries = USAGE_CACHE_MAX_ENTRIES,
} = {}) {
  const entries = new Map();
  const probes = new Map();
  const deriving = new Map();
  // Keep credential fingerprints local to the lifetime of this cache.
  const secret = randomBytes(32);
  const limit = Number.isFinite(maxEntries) && maxEntries >= 1 ? Math.floor(maxEntries) : USAGE_CACHE_MAX_ENTRIES;
  const setEntry = (key, value) => {
    if (!entries.has(key) && entries.size >= limit) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    entries.set(key, value);
  };
  return {
    async keyFor(provider, auth, use = key => key, signal) {
      const parts = [
        siteBase(provider, auth),
        quotaRate(provider),
        userId(auth),
        userToken(auth),
        parseCookies(cookieText(auth)),
        String(meta(auth, "username") ?? "").trim(),
      ];
      const context = createHmac("sha256", secret).update(JSON.stringify(parts)).digest();
      const password = String(meta(auth, "password") ?? "");
      if (!password) return use(context.toString("hex"));
      // Keep the derived key available to later callers until the last operation settles.
      const pendingKey = createHmac("sha256", secret).update(context).update(password).digest("hex");
      let pending = deriving.get(pendingKey);
      if (!pending) {
        const task = deriveUsageKey(password, context, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 })
          .then(key => key.toString("hex"));
        pending = { task, users: 0 };
        deriving.set(pendingKey, pending);
      }
      pending.users++;
      try {
        const key = await waitForResult(pending.task, signal);
        if (!signal?.aborted) return await use(key);
      } finally {
        if (--pending.users === 0) deriving.delete(pendingKey);
      }
    },
    fingerprint(...parts) {
      return createHmac("sha256", secret).update(JSON.stringify(parts)).digest("hex");
    },
    refreshBalance(key, usage, owner) {
      const group = probes.get(key);
      if (group) {
        group.written = ++group.issued;
        group.loginProbe = 0;
      }
      // A login never replaces a cooldown. Only a missing balance needs a follow-up write.
      if (this.get(key)?.kind === "waf") return;
      if (usage) return this.setBalance(key, usage, owner);
      entries.delete(key);
      return group?.written;
    },
    get(key) {
      if (!key) return null;
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return null;
      }
      return entry;
    },
    // Overlapping probes may finish out of order. Only newer decisions can supersede a write.
    beginProbe(key) {
      const group = probes.get(key) ?? { pending: 0, issued: 0, written: 0 };
      probes.set(key, group);
      group.pending++;
      const order = ++group.issued;
      const canContinue = loginOrder => (loginOrder ?? order) >= group.written && this.get(key)?.kind !== "waf";
      return {
        canContinue,
        finish(commit, loginOrder) {
          if (--group.pending === 0) probes.delete(key);
          if (!commit || (loginOrder ?? order) < group.written) return false;
          if (loginOrder !== undefined) {
            if (order < group.loginProbe || !canContinue(loginOrder)) return false;
            group.loginProbe = order;
          }
          group.written = loginOrder ?? order;
          return true;
        },
      };
    },
    setBalance(key, usage, owner) {
      if (!key) return;
      setEntry(key, {
        kind: "ok",
        owner,
        usage: cloneUsageResult(usage),
        expiresAt: now() + balanceTtlMs,
      });
    },
    setWaf(key, { loginNoQuota = false } = {}) {
      if (!key) return;
      setEntry(key, {
        kind: "waf",
        loginNoQuota: Boolean(loginNoQuota),
        expiresAt: now() + wafCooldownMs,
      });
    },
    delete(key) {
      if (key) entries.delete(key);
    },
    clear() {
      entries.clear();
    },
    size() {
      return entries.size;
    },
  };
}

async function withAccount(getAuth, provider, options, signal, run) {
  if (signal.aborted) return;
  const auth = await waitForResult(getAuth(), signal);
  if (signal.aborted) return;
  if (!auth || !options?.usageCache) return run(auth);
  return options.usageCache.keyFor(provider, auth, key => {
    const account = options.checkins && checkinAccount(provider, auth, key, options);
    return run(auth, key, account);
  }, signal);
}

async function usageOf(getAuth, provider, options = {}) {
  const budgetSignal = composeSignal(USAGE_BUDGET_TIMEOUT, options?.signal);
  const usage = await withAccount(getAuth, provider, options, budgetSignal, (auth, cacheKey, account) =>
    auth ? usageForAccount(provider, auth, { ...options, budgetSignal, cacheKey, account }) : { windows: [] });
  return usage ?? { error: options?.signal?.aborted ? "AgentRouter：余额查询已取消" : "AgentRouter：余额查询超时", windows: [] };
}

// magpie cannot show a percent-free consumption window. Use its text status
// for partial data so spend never becomes a balance or an invented 0% window.
async function usageForAccount(provider, auth, { usageCache, cacheKey, account, routeOpts, budgetSignal, signal }) {
  const withReward = (usage, owner) => {
    const result = cloneUsageResult(usage);
    const reward = account?.window(owner);
    if (reward) result.windows.push(reward);
    return result;
  };
  const cached = cacheKey ? usageCache.get(cacheKey) : null;
  if (cached?.kind === "ok") {
    return withReward(cached.usage, cached.owner);
  }
  let b, canWrite;
  if (cached?.kind === "waf") {
    b = { ok: false, why: "blocked", blocked: true, loginNoQuota: cached.loginNoQuota, fromCooldown: true };
  } else {
    const probe = cacheKey && usageCache.beginProbe(cacheKey);
    try {
      b = await balance(provider, auth, { signal: budgetSignal, routeOpts, account, probe });
    } finally {
      const usable = b?.blocked || (!budgetSignal.aborted && (b?.ok || b?.expired));
      canWrite = probe?.finish(!signal?.aborted && usable, account?.loginOrder);
    }
  }
  if (signal?.aborted || (budgetSignal.aborted && !b.blocked)) return;
  // Never combine a superseded balance with the reward from a later login.
  if (b.superseded || (b.ok && canWrite === false)) {
    const current = usageCache.get(cacheKey);
    if (current?.kind === "ok") return withReward(current.usage, current.owner);
    if (!current) return { error: "AgentRouter：余额已变更，等待下次刷新", signIn: "kept", windows: [] };
    b = { ok: false, blocked: true, loginNoQuota: current.loginNoQuota, fromCooldown: true };
  }
  if (!b.ok) {
    if (canWrite) {
      if (b.expired) usageCache.delete(cacheKey);
      if (b.blocked) usageCache.setWaf(cacheKey, { loginNoQuota: Boolean(b.loginNoQuota) });
    }
    const spend = await spendOf(provider, auth, { signal: budgetSignal, routeOpts });
    // A spend timeout must not discard a confirmed challenge or the host's last balance.
    if (signal?.aborted || (budgetSignal.aborted && !b.blocked)) return;
    const wafRecovery =
      "不影响模型调用；可在站点控制台查看实时余额，或在浏览器通过站点验证后更新账号 cookie 临时恢复（阿里云 WAF 票据过期后会再次触发）";
    const wafTransient = "WAF challenge, asks again after cooldown";
    if (spend.ok) {
      if (b.blocked) {
        const detailParts = ["余额接口被滑动验证码拦截"];
        if (b.loginNoQuota) detailParts.push("且登录响应未返回有效额度");
        if (b.fromCooldown) detailParts.push("冷却期内暂缓重试");
        const detail = detailParts.join("，");
        return {
          error: `AgentRouter：累计消耗 $${spend.spent.toFixed(2)}；剩余额度未知（${detail}；${wafTransient}）。${wafRecovery}`,
          windows: [],
          signIn: "kept",
        };
      }
      const reason = b.expired ? "站点拒绝了余额查询凭据，请核对访问令牌、Cookie 或用户 ID" : "余额接口未返回可用余额";
      return {
        error: `AgentRouter：累计消耗 $${spend.spent.toFixed(2)}；剩余额度未知（${reason}）。读取余额需有效的 Cookie 或访问令牌与用户 ID；Cookie 不能保证通过验证码`,
        windows: [],
      };
    }
    if (b.blocked) {
      return {
        error: b.loginNoQuota
          ? `AgentRouter：余额接口被滑动验证码拦截，且登录响应未返回有效额度${b.fromCooldown ? "，冷却期内暂缓重试" : ""}，剩余额度未知（未覆写为 $0.00；${wafTransient}）。${wafRecovery}`
          : `AgentRouter：余额接口被滑动验证码拦截${b.fromCooldown ? "（冷却期内暂缓重试）" : ""}，剩余额度未知（${wafTransient}）。${wafRecovery}`,
        windows: [],
        signIn: "kept",
      };
    }
    const why =
      b.expired
        ? "AgentRouter：站点拒绝了凭据，请核对访问令牌、Cookie 或用户 ID"
        : b.why === "no-token"
          ? "AgentRouter：账号里没有访问令牌，也没有浏览器 Cookie，无法读取余额（个人设置 → 访问令牌）"
          : b.why === "no-quota"
            ? "AgentRouter：站点没有返回额度字段"
            : `AgentRouter：无法读取余额（${b.why}）`;
    return { error: why, windows: [] };
  }
  const result = balanceUsage(provider, b.balance);
  const owner = account?.ownerFor(b.userId);
  if (canWrite) usageCache.setBalance(cacheKey, result, owner);
  return withReward(result, owner);
}

function balanceUsage(provider, bal) {
  // The site counts in 1/500000 dollars unless it says otherwise.
  const rate = quotaRate(provider);
  const dollars = (n) => Math.round((n / rate) * 100) / 100;

  // New API's fields, as the site's own dashboard labels them:
  //   quota      the balance left now      ("当前余额")
  //   used_quota what has been spent       ("历史消耗")
  //   both       the credit the account was given
  // magpie's window wants Used and Remaining as *percent*, with the counts
  // beside them in Amount/Limit/Unit — putting the dollars into Used is what
  // can make a positive balance read as "0% left" when a dollar count is
  // taken for a percentage. The percent is computed here; dollars go where
  // magpie shows counts.
  const left = dollars(bal.quota);
  const spent = dollars(bal.used);
  const whole = dollars(bal.total);
  const usedTenths = bal.total > 0 ? Math.round(Math.min(1, Math.max(0, bal.used / bal.total)) * 1000) : 0;

  return {
    plan: bal.name || undefined,
    balance: `$${left.toFixed(2)}`,
    windows: [
      {
        name: "Balance",
        used: usedTenths / 10,
        remaining: (1000 - usedTenths) / 10,
        amount: spent,
        limit: whole,
        unit: "usd",
        display: `$${left.toFixed(2)} / $${whole.toFixed(2)}`,
      },
    ],
  };
}

// A completed login and a confirmed reward are different results.
function checkinResult(checkedIn) {
  if (checkedIn === true) return { outcome: "claimed", message: "AgentRouter：站点确认本次登录签到成功，新增额度已到账" };
  if (checkedIn === false) return { outcome: "done", message: "AgentRouter：已完成登录，站点返回本次未新增签到额度（checked_in=false）" };
  return { outcome: "failed", message: "AgentRouter：登录成功但站点未返回有效签到标记，无法确认额度发放" };
}

const CAPTCHA = Symbol("captcha");

async function checkinPayload(response) {
  const { json, text } = await jsonOrText(response);
  if (response.ok ? json?.success === true : ![400, 401, 403].includes(response.status)) return json;
  const message = json ? json.message ?? json.msg ?? "" : text;
  if (!/验证码|滑块验证|人机验证|\b(?:captcha|hcaptcha|recaptcha)\b|cf-turnstile|aliyunCaptcha|aliyun_waf_aa/i.test(message)) return json;
  // A verification service outage cannot be resolved by a manual challenge.
  if (/(?:验证码|滑块验证|人机验证)(?:服务|接口|系统)?(?:当前|暂时?)?(?:不可用|故障|维护|异常|繁忙|超时|加载失败)/.test(message)
      || /\b(?:captcha|hcaptcha|recaptcha)(?: service| provider| server)?(?: is)?(?: temporarily| currently)? (?:unavailable|not available|offline|down|unreachable|under maintenance|timed out)\b/i.test(message)) {
    throw new Error("captcha-service-unavailable");
  }
  throw CAPTCHA;
}

function captchaResult() {
  return { outcome: "captcha", message: "AgentRouter：需要验证码，请在浏览器完成验证后手动签到" };
}

function checkinAccount(provider, auth, cacheKey, { usageCache, checkins }) {
  // An explicit skip wins over hidden Cookie metadata. Malformed input must not fall back.
  const parsed = parseGithubCookie(meta(auth, "githubCookieMode") === "skip" ? "" :
    auth.githubCookie ?? auth.metadata?.githubCookie ?? "");
  const key = usageCache.fingerprint(cacheKey, parsed.cookie, parsed.error);
  const expectedId = userId(auth);
  const ownerFor = id => id ? usageCache.fingerprint(id) : undefined;

  function attempt(method, signal, source) {
    return checkins.share(method + key, signal, async shared => {
      const login = method === "password" ? await signIn(provider, auth, { signal: shared }) : undefined;
      const result = login ? passwordResult(login, expectedId) : await githubCheckin(provider, auth, parsed, shared);
      if (shared.aborted) return;
      const owner = ownerFor(expectedId || login?.userId);
      const changed = checkins.record(key, result.outcome, source, owner);
      const current = usageCache.get(cacheKey);
      const switched = !expectedId && owner && (current?.kind === "ok" ? current.owner !== owner : changed);
      let loginOrder;
      if (result.outcome === "claimed" || switched) {
        const fresh = login?.balance && (result.outcome === "claimed" || result.outcome === "done");
        loginOrder = usageCache.refreshBalance(cacheKey, fresh ? balanceUsage(provider, login.balance) : undefined, owner);
      }
      return { result, login, loginOrder };
    });
  }

  let loginOrder;
  return {
    get loginOrder() { return loginOrder; },
    ownerFor,
    window: owner => owner && checkins.windowFor(key, owner),
    async password(signal) {
      const response = await attempt("password", signal, "usage");
      loginOrder = response?.loginOrder;
      return response?.login ?? { ok: false, why: "unreachable" };
    },
    check: signal => attempt(parsed.cookie === "" ? "password" : "github", signal, "checkin"),
  };
}

// GitHub's session is NOT the AgentRouter session. Start a fresh OAuth login
// without the old site's identity; otherwise New API may bind instead of login.
// No automatic redirects, form submissions, or forwarding cookies across sites.
async function githubCheckin(provider, auth, parsed, signal) {
  const expectedId = userId(auth);
  if (!/^[1-9][0-9]*$/.test(expectedId)) {
    return { outcome: "ineligible", message: "AgentRouter：GitHub 自动签到需要本站用户 ID，以校验登录账号" };
  }
  if (parsed.error || !parsed.cookie) {
    return { outcome: "ineligible", message: "AgentRouter：" + (parsed.error || "GitHub 自动签到需要 GitHub 登录 Cookie，可稍后重新配置") };
  }
  const githubCookie = parsed.cookie;
  const manual = { outcome: "ineligible", message: "AgentRouter：GitHub 登录态失效或需要授权/二次验证；请在浏览器完成 GitHub 登录并更新 githubCookie" };
  let stage = "获取站点配置";
  try {
    const base = new URL(siteBase(provider, auth));
    if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
      return { outcome: "ineligible", message: "AgentRouter：自动签到要求可信的 HTTPS 站点根地址" };
    }
    const publicHeaders = { Accept: "application/json", "User-Agent": "Mozilla/5.0" };
    const siteJSON = async (path, cookie = "") => {
      const response = await fetch(base.origin + path, {
        headers: { ...publicHeaders, ...(cookie ? { Cookie: cookie } : {}) },
        redirect: "manual", signal,
      });
      const payload = await checkinPayload(response);
      if (!response.ok) throw new Error("site-http");
      if (payload?.success !== true) throw new Error("site-rejected");
      return { payload, cookie: sessionOf(response) };
    };
    const { payload: config } = await siteJSON("/api/status");
    if (!config.data?.github_oauth || !config.data?.github_client_id) {
      return { outcome: "ineligible", message: "AgentRouter：当前站点未启用 GitHub OAuth" };
    }
    stage = "建立 OAuth 登录状态";
    const { payload: init, cookie: stateCookie } = await siteJSON("/api/oauth/state?mode=login");
    if (typeof init.data !== "string" || !init.data || !stateCookie) throw new Error("no-state");
    const state = init.data;
    let url = new URL("https://github.com/login/oauth/authorize");
    url.search = new URLSearchParams({client_id: String(config.data.github_client_id), state, scope: "user:email"}).toString();
    stage = "GitHub 重新授权";
    let callback;
    for (let hops = 0; hops < 5; hops++) {
      const response = await fetch(url.href, {
        headers: { Accept: "text/html", "User-Agent": "Mozilla/5.0", Cookie: githubCookie },
        redirect: "manual", signal,
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        await checkinPayload(response);
        if (response.status === 200) return manual;
        throw new Error("github-http");
      }
      const location = response.headers.get("location");
      if (!location) throw new Error("no-location");
      const next = new URL(location, url);
      if (next.protocol !== "https:" || next.username || next.password || next.hash) throw new Error("unsafe-location");
      if (next.origin === base.origin) {
        const params = next.searchParams;
        if (next.pathname !== "/oauth/github" || params.getAll("state").length !== 1 || params.get("state") !== state) {
          throw new Error("invalid-callback");
        }
        if (params.get("error") === "access_denied" && params.getAll("error").length === 1 && !params.has("code")) {
          return { outcome: "ineligible", message: "AgentRouter：GitHub 授权已拒绝，请在浏览器中确认授权后重试" };
        }
        if (params.has("error") || params.getAll("code").length !== 1 || !params.get("code")) throw new Error("invalid-callback");
        callback = next;
        break;
      }
      if (next.origin !== "https://github.com") throw new Error("unexpected-origin");
      if (next.pathname !== "/login/oauth/authorize") return manual;
      if (next.searchParams.get("client_id") !== String(config.data.github_client_id) || next.searchParams.get("state") !== state) {
        throw new Error("changed-oauth-request");
      }
      url = next;
    }
    if (!callback) throw new Error("redirect-limit");
    stage = "兑换 OAuth 登录结果";
    const query = new URLSearchParams({code: callback.searchParams.get("code"), state, mode: "login"});
    const { payload: login } = await siteJSON("/api/oauth/github?" + query, "session=" + stateCookie);
    if (positiveId(login.data?.id) !== expectedId || login.message === "bind") {
      return { outcome: "ineligible", message: "AgentRouter：GitHub 登录结果与当前账号用户 ID 不符，未将当前账号标记为已签到；请核对每个账号的 githubCookie" };
    }
    return checkinResult(login.data?.checked_in);
  } catch (error) {
    if (error === CAPTCHA) return captchaResult();
    // Exception text can contain cookies or one-time codes; never echo it.
    return { outcome: "failed", message: "AgentRouter：" + stage + "失败（网络、站点响应或验证码异常），未确认签到，稍后重试" };
  }
}

// checkinOf claims the day's credit the only way this site grants one: by
// signing in. The site has no /api/user/checkin — that path falls through to
// New API's admin route /api/user/:id and answers every ordinary account
// "权限不足", the same as /api/user/foo would — and its front end says
// "签到成功，新增额度已到账" when a login response carries checked_in. So
// signing in *is* the check-in. GitHub-only accounts need a GitHub session;
// their site access token or site session cannot repeat the OAuth login.
//
// What comes back is `claimed` when this sign-in granted the day, and `done`
// when the site explicitly reports no new grant (not proof of an earlier one). A
// wrong password is the account's to fix and settles for the day; a site
// that is down is retried, as magpie retries any `failed`.
async function checkinOf(getAuth, provider, options) {
  const signal = composeSignal(CHECKIN_TIMEOUT, options.signal);
  const result = await withAccount(getAuth, provider, options, signal, async (auth, key, account) => {
    if (!auth) return { outcome: "ineligible", message: "AgentRouter：尚未登录" };
    const attempt = await account.check(signal);
    if (attempt) return { ...attempt.result };
  });
  return result ?? { outcome: "failed", message: "AgentRouter：签到已取消或超时，未确认到账" };
}

function passwordResult(r, expectedId) {
  if (!r.ok) {
    if (r.why === "no-password") {
      return {
        outcome: "ineligible",
        message:
          "AgentRouter：GitHub 自动签到需要额外配置 githubCookie（GitHub 登录态）；现有站点 Cookie/访问令牌不能重新完成 GitHub 登录",
      };
    }
    if (r.why === "bad-password") {
      return {
        outcome: "ineligible",
        message: "AgentRouter：站点拒绝了账号密码登录，请在站点页面核对用户名、密码及账号状态",
        signIn: "expired",
      };
    }
    if (r.blocked) return captchaResult();
    return { outcome: "failed", message: `AgentRouter：登录失败（${r.why}）` };
  }
  if (!r.userId) {
    return { outcome: "failed", message: "AgentRouter：登录响应缺少有效用户 ID，无法确认签到归属" };
  }
  if (expectedId && r.userId !== expectedId) {
    return { outcome: "ineligible", message: "AgentRouter：登录用户 ID 与当前账号不符，请核对登录账号" };
  }
  return checkinResult(r.checkedIn);
}

// declaredModels is the models this plugin vouches for, in the shape magpie
// wants: a fresh object each time, because magpie edits what it is given.
function declaredModels() {
  const out = {};
  for (const [id, name] of Object.entries(DECLARED_MODELS)) {
    const known = Object.hasOwn(KNOWN_OPENAI_MODELS, id) ? KNOWN_OPENAI_MODELS[id] : null;
    const variants = known ? variantsFromReasoning({}, known.variants) : undefined;
    out[id] = {
      ...MODEL_SHAPE,
      name,
      ...(known ? { limit: { context: known.context, output: known.output } } : {}),
      capabilities: known
        ? {
          reasoning: true,
          toolcall: true,
          attachment: known.attachment,
          input: { ...known.input },
          output: { ...TEXT_OUTPUT_MODALITIES },
        }
        : { reasoning: true, toolcall: true },
      ...(variants ? { variants } : {}),
    };
  }
  return out;
}

function fellBackModels(why) {
  const models = declaredModels();
  models[Symbol.for("magpie.fellBack")] = true;
  if (why) models[Symbol.for("magpie.fellBackWhy")] = why;
  return models;
}

// Sign-in needs the live result before catalog discovery adds its fallback.
async function liveModelList(provider, auth, routeOpts, signal) {
  const v1Base = apiBase(provider, auth);
  const res = await fetch(`${v1Base}/models`, {
    redirect: "error",
    headers: applyHeaders(new Headers(), { ...headersOf(provider, auth, routeOpts), Authorization: `Bearer ${apiKey(auth)}` }),
    signal,
  });
  const { json, text } = await jsonOrText(res, { maxBytes: 1024 * 1024 });
  if (!res.ok) {
    if (res.status === 401 && /unauthorized\s+client\s+detected/i.test(String(text))) {
      return { error: "客户端标识被拒（请开启 send-codex-headers，或在「自定义请求头」面板调整预设 / User-Agent）" };
    }
    return { error: `HTTP ${res.status}`, status: res.status };
  }
  if (!Array.isArray(json?.data) || json.error || json.success === false) return { error: "模型列表格式无效" };
  return { v1Base, data: json.data.filter(m => typeof m?.id === "string" && m.id.trim()) };
}

async function checkedKeySignIn(inputs, routeOpts, signal) {
  const modelSite = inputs?.modelSite;
  const fail = reason => ({ type: "failed", error: `未保存账号。${reason}` });
  if (!MODEL_SITE_PROMPT.options.some(o => o.value === modelSite)) return fail("请重新选择账号所在站点。");
  const problem = MODEL_KEY_PROMPT.validate(inputs?.modelKey);
  if (problem) return fail(problem);
  const auth = { type: "api", key: inputs.modelKey.trim(), metadata: { modelSite } };
  const check = composeSignal(10_000, signal);
  try {
    check.throwIfAborted();
    const { data, error, status } = await liveModelList(undefined, auth, routeOpts, check);
    check.throwIfAborted();
    if (status === 401 || status === 403) return fail(`${error}，请核对站点、模型 API Key 和访问权限。`);
    if (status === 429) return fail("站点限流，请稍后重试。");
    if (error) return fail(`无法读取模型列表（${error}）。`);
    if (!data.length) return fail("未找到可用模型，请检查 Key 的模型权限。");
    return { type: "success", key: auth.key, metadata: auth.metadata };
  } catch {
    if (signal?.aborted) return fail("已取消检查。");
    return fail(check.aborted ? "检查超时，请稍后重试。" : "无法读取模型列表，请检查网络和站点后重试。");
  }
}

// modelsOf asks the vendor for the models this account has. It is the same
// list every agent sees, and the vendor keeps it current.
async function modelsOf(provider, { auth, signal, routeOpts } = {}) {
  // The fallback is this plugin's own list, never the row's: the row may
  // still carry models a cached models.dev catalog gave it, and handing those
  // back would advertise models the site no longer serves.
  if (!auth) return fellBackModels("尚未登录 AgentRouter");
  if (!apiKey(auth)) return fellBackModels("缺少模型 API Key");
  if (signal?.aborted) return fellBackModels("模型列表请求已取消");
  try {
    const { v1Base, data, error } = await liveModelList(provider, auth, routeOpts, composeSignal(REQUEST_TIMEOUT, signal));
    if (error) return fellBackModels(error);
    const v1betaBase = toGeminiBase(v1Base);
    const out = {};
    for (const m of data) {
      const name = m.name ?? m.display_name;
      const endpoints = m.supported_endpoint_types?.length ? { endpoints: m.supported_endpoint_types } : {};
      const limitOf = (defaults) => {
        const input = positiveNumber(m.max_input_tokens);
        return {
          context: positiveNumber(m.context_length) ?? positiveNumber(m.context_window) ?? defaults.context,
          output: positiveNumber(m.max_output_tokens) ?? positiveNumber(m.max_tokens) ?? defaults.output,
          ...(input !== undefined ? { input } : {}),
        };
      };
      if (isGeminiModel(m)) {
        const spec = Object.hasOwn(GEMINI_MODEL_DEFAULTS, m.id) ? GEMINI_MODEL_DEFAULTS[m.id] : GEMINI_FALLBACK_DEFAULTS;
        out[m.id] = {
          id: m.id,
          name: name ?? spec.name ?? m.id,
          api: { id: m.id, url: v1betaBase, npm: GEMINI_NPM },
          limit: limitOf(spec),
          capabilities: {
            temperature: true,
            reasoning: true,
            attachment: true,
            toolcall: true,
            input: { ...GEMINI_INPUT_MODALITIES },
            output: { ...TEXT_OUTPUT_MODALITIES },
          },
          variants: Object.fromEntries(spec.variants.map(v => [v, {}])),
          tool_call: true,
          reasoning: true,
          ...endpoints,
        };
        continue;
      }
      if (isAnthropicOnlyModel(m)) {
        const variants = variantsFromReasoning(m, ANTHROPIC_FALLBACK_DEFAULTS.variants);
        out[m.id] = {
          id: m.id,
          name: name ?? m.id,
          api: { id: m.id, url: v1Base, npm: ANTHROPIC_NPM },
          limit: limitOf(ANTHROPIC_FALLBACK_DEFAULTS),
          capabilities: {
            temperature: true,
            reasoning: true,
            attachment: true,
            toolcall: true,
            input: { ...ANTHROPIC_INPUT_MODALITIES },
            output: { ...TEXT_OUTPUT_MODALITIES },
          },
          ...(variants ? { variants } : {}),
          tool_call: true,
          reasoning: true,
          ...endpoints,
        };
        continue;
      }
      const known = Object.hasOwn(KNOWN_OPENAI_MODELS, m.id) ? KNOWN_OPENAI_MODELS[m.id] : null;
      const variants = variantsFromReasoning(m, known?.variants);
      out[m.id] = {
        ...MODEL_SHAPE,
        name: name ?? known?.name ?? m.id,
        limit: limitOf(known ?? MODEL_SHAPE.limit),
        capabilities: known
          ? {
            reasoning: true,
            toolcall: true,
            attachment: known.attachment,
            input: { ...known.input },
            output: { ...TEXT_OUTPUT_MODALITIES },
          }
          : {
            reasoning: true,
            toolcall: true,
          },
        ...(variants ? { variants } : {}),
        ...endpoints,
        // The vendor says "openai" for what is its Responses API; the gateway
        // reads that as the protocol the model speaks.
        responses: true,
      };
    }
    return Object.keys(out).length ? out : fellBackModels("模型列表为空");
  } catch {
    return fellBackModels("无法读取模型列表");
  }
}

export const AgentRouterAuthPlugin = async (input, options = {}) => {
  // The host hands over its reader for the provider's switches; an older one
  // has none, and the Codex headers stay on there (README, "为什么需要自定义
  // 请求头"). Reading it through a closure keeps headersOf's own signature —
  // provider and account — which every caller already passes.
  const instanceOptions = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const instanceCodexHeaders = () => input?.magpie?.option?.(PROVIDER, "send-codex-headers") !== false;
  codexHeaders = instanceCodexHeaders;
  activePluginOptions = () => instanceOptions;
  const routeOpts = () => ({ pluginOptions: instanceOptions, codexHeadersEnabled: instanceCodexHeaders() });
  const usageCache = createUsageCache();
  const checkins = createCheckinState();
  const portableResponses = () => input?.magpie?.option?.(PROVIDER, "portable-responses") !== false;
  const textFilterEnabled = () => input?.magpie?.option?.(PROVIDER, "text-filter") !== false;
  const sessionRepairEnabled = () => input?.magpie?.option?.(PROVIDER, "codex-session-repair") === true;
  // Provider panels save typed plugin options; auth.options only supports
  // booleans in Magpie. Keep the panel's toggle and count in one settings store.
  const modelGuardEnabled = () => options?.modelGuardEnabled !== false;
  const reportModelMismatch = createModelMismatchReporter(input, {
    provider: PROVIDER, enabled: options?.modelMismatchNotifications !== false,
  });
  return {
    // The provider before anyone signs in: the models the vendor serves, so the
    // row has something to show, and the shape each listed one takes.
    //
    // The vendor's models answer the Responses API only: a chat-completions
    // request is refused with "does not support /v1/chat/completions, please use
    // /v1/responses", whatever the key. So the provider speaks Responses, and
    // the gateway translates an agent's Chat or Anthropic request into it.
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "AgentRouter",
        npm: OPENAI_NPM,
        api: `${ENDPOINT}/v1`,
        models: declaredModels(),
      };
    },

    auth: {
      provider: PROVIDER,
      website: ENDPOINT,

      // Both credentials, because the vendor splits them: the key makes the
      // requests, and the site account signs in to claim the day and read the
      // balance.
      methods: [
        {
          type: "api",
          label: "API Key 快捷接入（推荐）",
          placeholder: "粘贴站点「令牌」页的模型 API Key",
          // Magpie skips native key entry for methods with prompts + authorize.
          prompts: [input?.magpie ? MODEL_SITE_PROMPT : SITE_PROMPT],
        },
        {
          type: "oauth",
          label: "GitHub 授权（需系统访问令牌）",
          authorize: async (inputs) => {
            const token = String(inputs?.accessToken ?? "").trim();
            const error = ACCESS_TOKEN_PROMPT.validate(token);
            if (error) return { type: "failed", error };
            const selected = siteOf(inputs?.site);
            let state, cfg;
            let stateCookie = "";
            try {
              const st = await oauthState(selected.site);
              if (!st.ok || typeof st.state !== "string" || !st.state.trim()) throw new Error("invalid OAuth state");
              state = st.state;
              stateCookie = st.stateCookie ?? "";
              cfg = await siteAuthConfig(selected.site);
              if (!cfg.ok || !cfg.id) return { type: "failed", error: `${cfg.why}，请核对站点或改用 API Key 接入。` };
            } catch {
              return { type: "failed", error: "无法获取 GitHub 授权配置，请检查网络或站点验证后重试，也可改用 API Key 接入。" };
            }
            const u = new URL("https://github.com/login/oauth/authorize");
            const redirectUri = callbackUrl(cfg.origin);
            u.searchParams.set("client_id", cfg.id);
            u.searchParams.set("redirect_uri", redirectUri);
            u.searchParams.set("scope", "user:email");
            u.searchParams.set("state", state);
            return {
              url: u.href,
              method: "code",
              instructions: "若未自动打开浏览器，请手动打开链接并完成 GitHub 授权。最终页面可能显示「页面未找到」，请勿刷新；复制地址栏的完整回调地址并粘贴回来，保留 code 和 state。授权码一次有效，失效后请重新登录。插件只查找已有模型 Key；失败时可改用 API Key 接入。请勿将回调地址发到聊天或日志。",
              callback: async (value) => {
                let cb;
                try {
                  if (typeof value !== "string" || !value.trim().startsWith("https://")) throw new Error("full callback required");
                  cb = githubCallbackCode(value, redirectUri, state);
                  if (!cb) throw new Error("invalid callback");
                } catch {
                  return { type: "failed", error: "回调地址无效或 state 不匹配。请重新登录获得新链接，再粘贴完整回调地址。" };
                }
                try {
                  return await redeemGithub(selected.site, cb, state, { accessToken: token, stateCookie });
                } catch {
                  return { type: "failed", error: "GitHub 授权兑换请求失败或超时，请重新授权重试或改用 API Key 接入。" };
                }
              },
            };
          },
          prompts: [SITE_PROMPT, ACCESS_TOKEN_PROMPT],
        },
        {
          type: "oauth",
          label: "系统访问令牌导入（需用户 ID）",
          authorize: inputs => systemTokenFlow(inputs, Boolean(input?.magpie)),
          prompts: [SITE_PROMPT, ACCESS_TOKEN_PROMPT, {
            type: "text",
            key: "userId",
            message: "用户 ID（站点「令牌」页请求头 New-Api-User 的纯数字值）",
            placeholder: "填写用户 ID，多把模型 Key 时再选 ID",
            validate: userIdProblem,
          }, ...(input?.magpie ? [] : [{
            type: "text",
            key: "modelKeyId",
            message: "模型 Key ID（可选：站点「令牌」页 ID 列的纯数字值）",
            validate: modelKeyIdProblem,
          }])],
        },
        ...(input?.magpie ? [{
          type: "api",
          label: "API Key 检查后保存",
          // Magpie's keyAsked skips the native key field for this method.
          prompts: [MODEL_SITE_PROMPT, MODEL_KEY_PROMPT],
          authorize: (inputs, { signal } = {}) => checkedKeySignIn(inputs, routeOpts(), signal),
        }] : []),
      ],

      // Inline replay avoids resource-local item lookups when complete contents
      // are present. Server-only references and unknown kinds stay untouched.
      // Only explicit model mismatches retry, up to the user's attempt limit.
      async loader(getAuth, provider) {
        const auth = (await getAuth()) ?? {};
        const textFilter = textFilterEnabled() ? await loadTextFilter() : null;
        const base = apiBase(provider, auth);
        const modelNames = [...new Set([
          ...Object.keys(DECLARED_MODELS), ...Object.keys(GEMINI_MODEL_DEFAULTS),
          ...Object.entries(provider?.models ?? {}).flatMap(([id, model]) => [id, model?.id, model?.api?.id]),
        ].filter(id => typeof id === "string" && id))];
        return {
          baseURL: base,
          apiKey: apiKey(auth) || "agentrouter",
          async fetch(input, init = {}) {
            const key = apiKey(auth);
            if (!usableModelKey(key)) {
              return Response.json({ error: {
                type: "invalid_request_error",
                code: "agentrouter_missing_api_key",
                message: "尚未配置模型 API Key，请使用 API Key 入口补充。系统访问令牌和 GitHub Cookie 不能用于模型调用。",
              } }, { status: 400 });
            }
            const { target, isGemini } = resolveGeminiTarget(input, init);
            const targetUrl = target instanceof Request ? target.url : target instanceof URL ? target.href : String(target ?? "");
            if (!isSafeRequestUrl(targetUrl)) {
              return Response.json({ error: {
                type: "invalid_request_error",
                code: "agentrouter_invalid_request_url",
                message: "请求地址不是有效的 HTTP(S) URL，或包含嵌入凭据；未发送请求。",
              } }, { status: 400 });
            }
            const h = new Headers(input instanceof Request ? input.headers : undefined);
            new Headers(init.headers ?? {}).forEach((v, k) => h.set(k, v));
            const resolvedHeaders = resolveRequestHeaders({
              provider,
              auth,
              pluginOptions: instanceOptions,
              codexHeadersEnabled: instanceCodexHeaders(),
              isGemini,
              incomingHeaders: h,
              metaReader: meta,
            });
            applyHeaders(h, resolvedHeaders.set, resolvedHeaders.unset);
            if (key) {
              h.set("Authorization", `Bearer ${key}`);
              if (isGemini) h.set("x-goog-api-key", key);
              if (isAnthropicMessagesUrl(targetUrl)) h.set("x-api-key", key);
            }
            const requestInit = { ...init, headers: h };
            if (input instanceof Request && input !== target) {
              // Fetch rejects no-cors and keepalive on an intermediate stream.
              for (const field of ["mode", "keepalive", "referrer", "referrerPolicy"]) {
                if (requestInit[field] === undefined) requestInit[field] = input[field];
              }
            }
            let prepared;
            try {
              prepared = await prepareRequest(target, requestInit, {
                portableResponses: portableResponses(),
                textFilter: textFilterEnabled() ? textFilter : null,
                sessionRepair: sessionRepairEnabled(),
              });
            } catch (error) {
              if (!(error instanceof SessionRepairError)) throw error;
              return Response.json({ error: {
                type: "invalid_request_error", code: error.code, message: error.message,
              } }, { status: 400 });
            }
            if (!modelGuardEnabled() && target !== input && target instanceof Request &&
                prepared.mode === "no-cors" && prepared.body == null && target.body) {
              prepared.body = await target.blob();
            }
            const guarded = await fetchWithModelGuard(target, prepared, {
              enabled: modelGuardEnabled(), maxAttempts: options?.maxModelAttempts,
              allowModelSuffixes: options?.allowModelSuffixes === true,
              modelNames,
              onMismatch: reportModelMismatch,
            });
            if (isGuardTerminalResponse(guarded)) return guarded;
            return explainResponse(guarded, {
              retryAfterSeconds: meta(auth, "retryAfterSeconds") ?? options?.retryAfterSeconds,
            });
          },
        };
      },

      usage: (getAuth, provider, opts) => usageOf(getAuth, provider, { ...opts, routeOpts: routeOpts(), usageCache, checkins }),
      checkin: (getAuth, provider, opts) => checkinOf(getAuth, provider, { signal: opts?.signal, usageCache, checkins }),

      // Switches the user can turn on the provider's editor.
      options: [
        {
          key: "text-filter",
          label: "发送前替换本地词表中的文字",
          default: true,
          description: "使用 content-filter.local.json 中自行配置的词表，不猜测拦截词。保留可识别的 Markdown 代码、工具数据和加密状态；修改词表后需重新加载插件。",
        },
        {
          key: "portable-responses",
          label: "内联发送完整的 Responses 历史",
          description: "仅在内容完整可内联时移除资源绑定的条目 ID，保留 call_id 和加密内容。只有引用的历史仍依赖原资源；关闭只停用无损内联，文字替换和有损会话清理各自独立。",
          default: true,
        },
        {
          key: "send-codex-headers",
          label: "发送 Codex 客户端请求头",
          description:
            "默认开启（推荐）。AgentRouter 仅接受受认可的客户端标识；关闭后若未在「自定义请求头」面板配置可用预设或白名单 User-Agent，请求会被站点以 401 unauthorized client detected 拒绝。",
          default: true,
        },
        {
          key: "codex-session-repair",
          label: "清理 Codex 会话的旧资源绑定（有损）",
          description: "默认关闭。发送前清理旧资源 ID、加密/压缩历史及仅引用条目，保留明文消息和工具关联。可能丢失压缩上下文；不修改本地会话文件或数据库，与无损内联和文字替换独立。",
          confirm: "开启后会丢弃发送副本中的加密、压缩及仅引用历史，可能丢失上下文。不会修复本地日志或数据库；关闭后下一次请求恢复原有处理。确认开启？",
          default: false,
        },
      ],
    },

    provider: {
      id: PROVIDER,
      models: (provider, opts) => modelsOf(provider, { ...opts, routeOpts: routeOpts() }),
    },

    // A conversation's turns reach the vendor under one id, so its cache sees
    // them as one conversation.
    "chat.headers": async (input, output) => {
      if (input?.model?.providerID !== PROVIDER && input?.provider?.info?.id !== PROVIDER) return;
      if (input.sessionID) output.headers["x-session-id"] = input.sessionID;
    },
  };
};

export default AgentRouterAuthPlugin;
export const _internal = {
  PROVIDER,
  SITES,
  DEFAULT_HEADERS,
  HEADER_PRESETS,
  DECLARED_MODELS,
  parseHeaders,
  parseHeaderInput,
  parseCookies,
  filterCustomHeaders,
  normalizeHeaderPreset,
  resolveRequestHeaders,
  headersOf,
  applyHeaders,
  apiBase,
  toGeminiBase,
  isGeminiModel,
  isAnthropicOnlyModel,
  inspectGeminiUrl,
  isSafeRequestUrl,
  siteBase,
  userHeaders,
  createUsageCache,
  usageOf,
  masked,
  isURLish,
  declaredModels,
  USAGE_BUDGET_TIMEOUT,
  USAGE_STEP_TIMEOUT,
  USAGE_STAT_TIMEOUT,
  USAGE_BALANCE_CACHE_MS,
  USAGE_WAF_COOLDOWN_MS,
  USAGE_CACHE_MAX_ENTRIES,
  SITE_API_HEADERS,
};
