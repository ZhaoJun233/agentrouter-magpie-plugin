(() => {
  "use strict";

  const maxBytes = 256 * 1024;

  function fields(line) {
    const parts = line.split(",");
    if (parts.length !== 2) return [];
    return parts.map(part => part.trim().replace(/^"([^"\r\n]*)"$/, "$1"));
  }

  // The local duplicate index never leaves the parser.
  function inspect(text, mode) {
    const result = [];
    const seen = new Map();
    let header = mode === "csv";
    const lines = text.split(/\r\n?|\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (header) {
        if (fields(line).join(",").toLowerCase() !== "site,key") return "CSV 首行应为 site,key。";
        header = false;
        continue;
      }
      if (result.length >= 500) return "超过 500 条记录，请拆分文件。";
      const [site, key] = mode === "csv" ? fields(line) : [mode, line];
      const label = site === "org" ? "国际站" : site === "air" ? "国内站" : "";
      const row = { line: i + 1, site: label ? site : null, label, issue: "", duplicate: false };
      if (site === undefined) row.issue = "需要两列";
      else if (!label) row.issue = "站点应为 org 或 air";
      else if (!key || /[^\x21-\x7e]|[,*"<>]|\.\.\./.test(key) || /^(agentrouter|your_api_key)$/i.test(key)) {
        row.issue = "请检查模型 Key 格式";
      } else if (seen.has(key)) {
        const first = seen.get(key);
        row.duplicate = first.site === site;
        if (!row.duplicate) first.issue = "同一 Key 出现在不同站点，请核对";
        row.issue = row.duplicate ? `与第 ${first.line} 行重复` : `与第 ${first.line} 行站点冲突`;
      } else {
        seen.set(key, row);
      }
      result.push(row);
    }
    return result.length ? result : "没有可检查的记录。";
  }

  // Magpie panels load classic scripts inside a sandboxed frame.
  if (typeof module !== "undefined" && module.exports) module.exports = { maxBytes, inspect };
  else window.agentRouterImport = { maxBytes, inspect };
})();
