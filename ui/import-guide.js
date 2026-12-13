(() => {
  "use strict";

  const routes = {
    quick: ["API Key 快捷接入（推荐）", "选择站点 → 粘贴模型 API Key → 保存"],
    check: ["API Key 检查后保存", "选择站点 → 粘贴模型 API Key → 读取模型列表成功后自动保存"],
    token: ["系统访问令牌导入（需用户 ID）", "选择站点 → 输入系统访问令牌和用户 ID → 如需补选，在 Code 栏填模型 Key ID"],
    github: ["GitHub 授权（需系统访问令牌）", "选择站点 → 输入系统访问令牌 → 在浏览器授权 → 返回登录窗口粘贴完整回调地址。插件从站点授权结果读取用户 ID。"],
    existing: ["请保留原账号", "当前宿主无法将新授权安全合并到指定账号。请勿重新添加同一个 Key，也不要把令牌填入插件设置。"],
  };
  const byId = id => document.getElementById(id);
  const source = byId("source");
  const format = byId("format");
  const file = byId("file");
  const clear = byId("clear");
  const status = byId("status");
  const rows = byId("rows");
  const ready = "支持 UTF-8，最多 256 KiB、500 条记录。";
  let revision = 0;

  function recommend() {
    byId("prefix").textContent = source.value === "existing" ? "" : "添加账号 → ";
    [byId("method").textContent, byId("steps").textContent] = routes[source.value];
  }

  const { inspect, maxBytes } = window.agentRouterImport;

  function reset() {
    revision++;
    file.value = "";
    file.accept = format.value === "csv" ? ".csv" : ".txt";
    clear.disabled = true;
    rows.replaceChildren();
    rows.hidden = true;
    status.textContent = ready;
    status.dataset.error = "false";
  }

  async function preview() {
    const selected = file.files[0];
    if (!selected) return;
    reset();
    const current = revision;
    const mode = format.value;
    clear.disabled = false;
    status.textContent = "正在预检…";
    let report;
    try {
      if (selected.size > maxBytes) report = "文件超过 256 KiB，请拆分文件。";
      else {
        const text = await selected.text();
        if (revision !== current) return;
        report = inspect(text, mode);
      }
    } catch {
      report = "文件读取失败，请重新选择。";
    }
    if (revision !== current) return;
    if (typeof report === "string") {
      status.dataset.error = "true";
      status.textContent = report;
      return;
    }
    const issues = report.filter(row => row.issue).length;
    status.textContent = `共 ${report.length} 条 · 格式通过 ${report.length - issues} 条 · 待处理 ${issues} 条 · 未导入`;
    for (const row of report) {
      const item = document.createElement("li");
      item.dataset.error = String(Boolean(row.issue));
      item.textContent = `第 ${row.line} 行 · ${row.label ? row.label + " · " : ""}${row.issue || "格式通过"}`;
      rows.append(item);
    }
    rows.hidden = false;
  }

  source.addEventListener("change", recommend);
  format.addEventListener("change", reset);
  byId("choose").addEventListener("click", () => file.click());
  clear.addEventListener("click", reset);
  file.addEventListener("change", preview);
  window.addEventListener("pagehide", reset);
  recommend();
  reset();
})();
