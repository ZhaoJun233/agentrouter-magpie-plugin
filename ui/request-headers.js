(() => {
  "use strict";

  const PRESETS = {
    codex: { "User-Agent": "codex_cli_rs/0.101.0", originator: "codex_cli_rs" },
    agy: { "User-Agent": "antigravity/cli/2.17.0 (aidev_client; os_type=linux; arch=amd64)", "x-goog-api-client": "gl-go/1.28.0" },
    "agy-hub": { "User-Agent": "antigravity/hub/2.30.0 (auth_method=gateway)" },
    "agy-sdk": { "User-Agent": "google-genai-sdk/1.71.0 gl-go/go1.28", "x-goog-api-client": "google-genai-sdk/1.71.0 gl-go/go1.28" },
    "claude-code": { "User-Agent": "claude-cli/2.1.0 (external, cli)" },
    opencode: { "User-Agent": "opencode/1.0.0" },
    none: {},
  };

  const QUICK_FILL = {
    agy: "User-Agent: antigravity/cli/2.17.0 (aidev_client; os_type=linux; arch=amd64)\nx-goog-api-client: gl-go/1.28.0",
    "agy-sdk": "User-Agent: google-genai-sdk/1.71.0 gl-go/go1.28\nx-goog-api-client: google-genai-sdk/1.71.0 gl-go/go1.28",
    codex: "User-Agent: codex_cli_rs/0.101.0\noriginator: codex_cli_rs",
    clear: "",
  };

  const PRESET_ALIASES = {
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
  };

  const RESERVED = new Set([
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

  const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
  const CONTROL_CHARS_RE = /[\u0000-\u0008\u000a-\u001f\u007f]/;
  const MAX_BYTES = 32 * 1024;
  const MAX_ENTRIES = 64;
  const MAX_VALUE_LEN = 2048;

  const controls = document.getElementById("request-headers-controls");
  const headerPreset = document.getElementById("header-preset");
  const geminiPreset = document.getElementById("gemini-header-preset");
  const customHeaders = document.getElementById("custom-headers");
  const geminiHeaders = document.getElementById("gemini-custom-headers");
  const previewGlobal = document.getElementById("preview-global");
  const previewGemini = document.getElementById("preview-gemini");
  const save = document.getElementById("save-request-headers");
  const reset = document.getElementById("reset-request-headers");
  const status = document.getElementById("request-headers-status");
  const chips = document.querySelectorAll("button.chip[data-fill]");

  let ready = false;
  let saving = false;
  const encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

  const optionObject = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};

  function normalizePreset(value, allowInherit = false) {
    if (typeof value !== "string") return undefined;
    const key = value.trim().toLowerCase();
    if (allowInherit && (key === "" || key === "inherit" || key === "default")) return "inherit";
    return Object.hasOwn(PRESET_ALIASES, key) ? PRESET_ALIASES[key] : undefined;
  }

  const originalHeaders = new Map();

  function loadHeaders(field, value, fallbackUA) {
    let text = "";
    if (typeof value === "string") {
      text = value;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      text = Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => v === null || v === "" ? `${k}:` : `${k}: ${String(v).trim()}`)
        .join("\n");
    }
    const ua = typeof fallbackUA === "string" && !normalizePreset(fallbackUA) ? fallbackUA.trim() : "";
    if (ua) {
      const other = text.split(/\r?\n/).filter(line => !/^\s*user-agent\s*:/i.test(line));
      field.value = [...other, `User-Agent: ${ua}`].join("\n").trim();
    } else field.value = text;
    // Runtime limits the original block before applying the separate UA option.
    originalHeaders.set(field, { text, ua, display: field.value });
  }

  function valueError(value, field) {
    if (/[^\x00-\xff]/.test(value)) return `${field} 值包含不支持的字符，请使用 Latin-1 字符。`;
    if (value.length > MAX_VALUE_LEN || CONTROL_CHARS_RE.test(value)) {
      return `${field} 值包含控制字符或超过 ${MAX_VALUE_LEN} 字符。`;
    }
  }

  function validateHeaderText(rawText, label) {
    const raw = String(rawText ?? "");
    const byteLen = encoder ? encoder.encode(raw).byteLength : raw.length;
    if (byteLen > MAX_BYTES) {
      return { error: `${label}超过 32 KiB 大小限制。` };
    }
    const headers = {};
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i].trim();
      if (!s || s.startsWith("#")) continue;
      const at = s.indexOf(":");
      if (at < 1) {
        return { error: `${label}第 ${i + 1} 行缺少冒号分隔符（应为 Name: value）。` };
      }
      const name = s.slice(0, at).trim();
      const value = s.slice(at + 1).trim();
      if (!HEADER_NAME_RE.test(name)) {
        return { error: `${label}第 ${i + 1} 行的请求头名称“${name}”包含非法字符或过长。` };
      }
      const lower = name.toLowerCase();
      if (RESERVED.has(lower)) {
        return { error: `${label}第 ${i + 1} 行禁止配置保留头 ${name}。` };
      }
      const error = valueError(value, `${label}第 ${i + 1} 行的 ${name}`);
      if (error) return { error };
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === lower) delete headers[existing];
      }
      headers[lower === "user-agent" ? "User-Agent" : name] = value;
      if (Object.keys(headers).length > MAX_ENTRIES) {
        return { error: `${label}最多允许 ${MAX_ENTRIES} 条请求头。` };
      }
    }
    return { headers, text: raw.trim() };
  }

  function mergeCaseInsensitive(base, extra) {
    const out = { ...base };
    for (const [k, v] of Object.entries(extra)) {
      const lower = k.toLowerCase();
      for (const existing of Object.keys(out)) {
        if (existing.toLowerCase() === lower) delete out[existing];
      }
      if (v === "") delete out[k];
      else out[k] = v;
    }
    return out;
  }

  function summarizeHeaders(map) {
    const entries = Object.entries(map);
    if (!entries.length) return "不附加客户端头（保持来路原样）";
    const uaEntry = entries.find(([k]) => k.toLowerCase() === "user-agent");
    const extras = entries.filter(([k]) => k.toLowerCase() !== "user-agent").map(([k]) => k);
    const parts = [];
    if (uaEntry) parts.push(`User-Agent: ${uaEntry[1]}`);
    else parts.push("未固定 User-Agent");
    if (extras.length) parts.push(`+ ${extras.join(", ")}`);
    return parts.join(" · ");
  }

  function readHeaders(field, label = "") {
    const original = originalHeaders.get(field);
    if (!original || field.value !== original.display) return validateHeaderText(field.value, label);
    const result = validateHeaderText(original.text, label);
    if (!original.ua) return result;
    const error = valueError(original.ua, label + "的 User-Agent");
    if (error) return { error };
    return { ...result, ua: original.ua, headers: { ...result.headers, "User-Agent": original.ua } };
  }

  function updatePreview() {
    const gPresetKey = headerPreset.value || "codex";
    const gemKey = geminiPreset.value === "inherit" ? gPresetKey : (geminiPreset.value || gPresetKey);
    const globalParsed = readHeaders(customHeaders).headers ?? {};
    const geminiParsed = readHeaders(geminiHeaders).headers ?? {};
    const globalMap = mergeCaseInsensitive(PRESETS[gPresetKey] ?? {}, globalParsed);
    const geminiMap = mergeCaseInsensitive(PRESETS[gemKey] ?? {}, { ...globalParsed, ...geminiParsed });
    if (gPresetKey === "codex" && globalMap["User-Agent"] && !/^codex_cli_rs\//i.test(globalMap["User-Agent"]) && !Object.keys(globalParsed).some(k => k.toLowerCase() === "originator")) {
      delete globalMap.originator;
    }
    if (gemKey === "codex" && geminiMap["User-Agent"] && !/^codex_cli_rs\//i.test(geminiMap["User-Agent"]) && !Object.keys({ ...globalParsed, ...geminiParsed }).some(k => k.toLowerCase() === "originator")) {
      delete geminiMap.originator;
    }
    previewGlobal.textContent = summarizeHeaders(globalMap);
    previewGemini.textContent = summarizeHeaders(geminiMap);
  }

  function message(text, error = false) {
    status.dataset.error = String(error);
    status.setAttribute("role", error ? "alert" : "status");
    status.setAttribute("aria-live", error ? "assertive" : "polite");
    status.textContent = text;
  }

  function render() {
    controls.disabled = !ready || saving;
    save.textContent = saving ? "正在保存…" : "保存设置";
    updatePreview();
  }

  function markDirty() {
    customHeaders.removeAttribute("aria-invalid");
    geminiHeaders.removeAttribute("aria-invalid");
    message("设置尚未保存。");
    updatePreview();
  }

  headerPreset.addEventListener("change", markDirty);
  geminiPreset.addEventListener("change", markDirty);
  customHeaders.addEventListener("input", markDirty);
  geminiHeaders.addEventListener("input", markDirty);

  for (const chip of chips) {
    chip.addEventListener("click", () => {
      if (!ready || saving) return;
      const fill = QUICK_FILL[chip.dataset.fill] ?? "";
      if (chip.dataset.target === "gemini") {
        geminiHeaders.value = fill;
        if (chip.dataset.fill === "agy" || chip.dataset.fill === "agy-sdk") {
          geminiPreset.value = chip.dataset.fill;
        } else if (chip.dataset.fill === "clear") {
          geminiPreset.value = "inherit";
        }
      } else {
        customHeaders.value = fill;
        if (chip.dataset.fill === "agy" || chip.dataset.fill === "codex") {
          headerPreset.value = chip.dataset.fill;
        }
      }
      markDirty();
    });
  }

  reset.addEventListener("click", () => {
    if (!ready || saving) return;
    headerPreset.value = "codex";
    geminiPreset.value = "inherit";
    customHeaders.value = "";
    geminiHeaders.value = "";
    customHeaders.removeAttribute("aria-invalid");
    geminiHeaders.removeAttribute("aria-invalid");
    message("已恢复默认值，请点击“保存设置”生效。");
    updatePreview();
  });

  async function saveSettings() {
    if (!ready || saving) return;
    const globalCheck = readHeaders(customHeaders, "全局自定义请求头");
    if (globalCheck.error) {
      customHeaders.setAttribute("aria-invalid", "true");
      message(globalCheck.error, true);
      customHeaders.focus();
      return;
    }
    const geminiCheck = readHeaders(geminiHeaders, "Gemini 自定义请求头");
    if (geminiCheck.error) {
      geminiHeaders.setAttribute("aria-invalid", "true");
      message(geminiCheck.error, true);
      geminiHeaders.focus();
      return;
    }

    saving = true;
    message("正在保存设置…");
    render();
    try {
      const latest = optionObject(await window.magpie.options.get());
      const next = { ...latest };
      if (globalCheck.ua) next.userAgent = globalCheck.ua;
      else delete next.userAgent;
      if (geminiCheck.ua) next.geminiUserAgent = geminiCheck.ua;
      else delete next.geminiUserAgent;
      const preset = normalizePreset(headerPreset.value) ?? "codex";
      // An implicit Codex default also allows recognized incoming clients.
      if (preset !== "codex" || normalizePreset(latest.headerPreset) || normalizePreset(latest.userAgent)) {
        next.headerPreset = preset;
      }
      next.geminiHeaderPreset = normalizePreset(geminiPreset.value, true) ?? "inherit";
      next.customHeaders = globalCheck.text;
      next.geminiCustomHeaders = geminiCheck.text;
      await window.magpie.options.set(next);
      loadHeaders(customHeaders, next.customHeaders, next.userAgent);
      loadHeaders(geminiHeaders, next.geminiCustomHeaders, next.geminiUserAgent);
      customHeaders.removeAttribute("aria-invalid");
      geminiHeaders.removeAttribute("aria-invalid");
      message("设置已保存，下一次请求生效。");
    } catch {
      message("保存失败，设置尚未生效。请稍后再点击“保存设置”。", true);
    } finally {
      saving = false;
      render();
    }
  }

  save.addEventListener("click", () => {
    void saveSettings();
  });

  async function initialize() {
    try {
      const bridge = window.magpie;
      if (!bridge || !bridge.ready || typeof bridge.options?.get !== "function" ||
          typeof bridge.options?.set !== "function") {
        throw new Error("Panel bridge unavailable");
      }
      await bridge.ready;
      const options = optionObject(await bridge.options.get());
      headerPreset.value = normalizePreset(options.headerPreset) ?? normalizePreset(options.userAgent) ?? "codex";
      geminiPreset.value = normalizePreset(options.geminiHeaderPreset, true) ?? normalizePreset(options.geminiUserAgent) ?? "inherit";
      loadHeaders(customHeaders, options.customHeaders, options.userAgent);
      loadHeaders(geminiHeaders, options.geminiCustomHeaders, options.geminiUserAgent);
      ready = true;
      message("修改后点击“保存设置”，下一次请求生效。");
    } catch {
      message("无法读取设置。请在 Magpie 的 AgentRouter 编辑页打开此面板，或重新加载插件后再试。", true);
    }
    render();
  }

  render();
  void initialize();
})();
