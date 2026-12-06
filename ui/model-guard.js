(() => {
  "use strict";

  const controls = document.getElementById("model-guard-controls");
  const enabled = document.getElementById("model-guard-enabled");
  const attemptsRow = document.getElementById("model-guard-attempts-row");
  const attempts = document.getElementById("max-model-attempts");
  const summary = document.getElementById("attempts-summary");
  const noticeRow = document.getElementById("model-notice-row");
  const noticeEnabled = document.getElementById("model-notice-enabled");
  const suffixRow = document.getElementById("model-suffix-row");
  const suffixEnabled = document.getElementById("model-suffix-enabled");
  const save = document.getElementById("save-model-guard");
  const status = document.getElementById("model-guard-status");
  let ready = false;
  let saving = false;
  let lastValidAttempts = 3;

  const validAttempts = value => Number.isSafeInteger(value) && value >= 2;
  const optionObject = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};

  // Keep the saved-option display in sync with the runtime's modelAttemptLimit.
  // This normalization is only for stored values; invalid user edits are rejected.
  function storedAttempts(value) {
    const parsed = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
    return typeof parsed === "number" && Number.isSafeInteger(parsed) ? Math.max(2, parsed) : 3;
  }

  function readAttempts() {
    const text = attempts.value.trim();
    if (!/^\d+$/.test(text)) return null;
    const value = Number(text);
    return validAttempts(value) ? value : null;
  }

  function message(text, error = false) {
    status.dataset.error = String(error);
    status.setAttribute("role", error ? "alert" : "status");
    status.setAttribute("aria-live", error ? "assertive" : "polite");
    status.textContent = text;
  }

  function render() {
    controls.disabled = !ready || saving;
    attemptsRow.hidden = !enabled.checked;
    noticeRow.hidden = !enabled.checked;
    suffixRow.hidden = !enabled.checked;
    attempts.disabled = !enabled.checked || !ready || saving;
    attempts.required = enabled.checked;
    const value = readAttempts();
    summary.textContent = value === null
      ? "请输入不小于 2 的整数。"
      : `当前设置为 ${value} 次，即首次请求加最多 ${value - 1} 次重试。`;
    save.textContent = saving ? "正在保存…" : "保存设置";
  }

  enabled.addEventListener("change", () => {
    if (!enabled.checked) attempts.removeAttribute("aria-invalid");
    message("设置尚未保存。");
    render();
  });

  attempts.addEventListener("input", () => {
    const value = readAttempts();
    if (value !== null) lastValidAttempts = value;
    attempts.removeAttribute("aria-invalid");
    message("设置尚未保存。");
    render();
  });

  noticeEnabled.addEventListener("change", () => message("设置尚未保存。"));
  suffixEnabled.addEventListener("change", () => message("设置尚未保存。"));

  // Magpie frames panels with sandbox="allow-scripts" (no allow-forms) and
  // form-action 'none', so use explicit click/Enter handlers instead of form submit.
  async function saveSettings() {
    if (!ready || saving) return;
    const requestedAttempts = readAttempts();
    if (enabled.checked && requestedAttempts === null) {
      attempts.setAttribute("aria-invalid", "true");
      message("最多请求次数必须是不小于 2 的整数。", true);
      attempts.focus();
      return;
    }
    const nextEnabled = enabled.checked;
    const nextNoticeEnabled = noticeEnabled.checked;
    const nextAllowSuffixes = suffixEnabled.checked;
    // Turning the feature off must remain possible with an invalid hidden field.
    const nextAttempts = requestedAttempts ?? lastValidAttempts;
    saving = true;
    message("正在保存设置…");
    render();
    try {
      const latest = optionObject(await window.magpie.options.get());
      await window.magpie.options.set({
        ...latest,
        modelGuardEnabled: nextEnabled,
        modelMismatchNotifications: nextNoticeEnabled,
        allowModelSuffixes: nextAllowSuffixes,
        maxModelAttempts: nextAttempts,
      });
      lastValidAttempts = nextAttempts;
      attempts.value = String(nextAttempts);
      attempts.removeAttribute("aria-invalid");
      message("设置已保存，下一次请求生效。");
    } catch {
      // Preserve the user's values so a failed save can be retried.
      message("保存失败，设置尚未生效。请稍后再点击“保存设置”。", true);
    } finally {
      saving = false;
      render();
    }
  }

  save.addEventListener("click", () => {
    void saveSettings();
  });

  attempts.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    if (!event.repeat) void saveSettings();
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
      enabled.checked = options.modelGuardEnabled !== false;
      noticeEnabled.checked = options.modelMismatchNotifications !== false;
      suffixEnabled.checked = options.allowModelSuffixes === true;
      lastValidAttempts = storedAttempts(options.maxModelAttempts);
      attempts.value = String(lastValidAttempts);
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
