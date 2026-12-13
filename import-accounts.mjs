import { open } from "node:fs/promises";
import { extname } from "node:path";
import { parseArgs } from "node:util";
import format from "./ui/import-format.js";

const replacementWarning = "仅在文件内去重。重新导入已有 Key 可能覆盖原账号的站点、请求头和授权信息。";
const usage = `node import-accounts.mjs <文件.csv>
node import-accounts.mjs <文件.txt> --site org|air
CSV 首行为 site,key。TXT 每行一个模型 API Key，org 为国际站，air 为国内站。
仅支持本地预检。无法保证只新增账号，--apply 会停止并返回退出码 3。
${replacementWarning}`;

async function readInput(path) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return { error: "请选择普通文件。" };
    const tooLarge = { error: "文件超过 256 KiB，请拆分文件。" };
    if (stat.size > format.maxBytes) return tooLarge;
    const bytes = Buffer.alloc(format.maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > format.maxBytes) return tooLarge;
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)) };
  } finally {
    await file.close();
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return 0;
  }
  let path, mode, apply;
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      site: { type: "string", multiple: true }, apply: { type: "boolean" },
    } });
    if (positionals.length === 1) {
      [path] = positionals;
      const ext = extname(path).toLowerCase();
      if (ext === ".csv" && !values.site) mode = "csv";
      if (ext === ".txt" && values.site?.length === 1 && ["org", "air"].includes(values.site[0])) mode = values.site[0];
    }
    apply = values.apply;
  } catch {
    // The argument parser may quote user input in its errors.
  }
  if (!mode) {
    console.error(usage);
    return 2;
  }
  const input = await readInput(path).catch(() => ({ error: "无法读取文件，请检查路径、权限和 UTF-8 编码。" }));
  const rows = input.error || format.inspect(input.text, mode);
  if (typeof rows === "string") {
    console.error(rows);
    return 2;
  }
  const pending = rows.filter(row => !row.issue);
  const duplicates = rows.filter(row => row.duplicate).length;
  const invalid = rows.length - pending.length - duplicates;
  for (const row of rows) {
    console.log(`第 ${row.line} 行 · ${row.label || "站点未知"} · ${row.issue || "格式通过"}`);
  }
  console.log(`格式通过 ${pending.length} 条，重复 ${duplicates} 条，错误 ${invalid} 条。`);
  if (invalid) {
    console.error("请先修正错误，整批未导入。");
    return 2;
  }
  console.log(replacementWarning);
  // Native login can replace an existing account in settle(), even for NewAccount.
  if (apply) {
    console.error("已停止写入。宿主无法保证只新增账号，整批未导入。");
    return 3;
  }
  console.log("仅预检，未导入。");
  return 0;
}

process.exitCode = await main(process.argv.slice(2)).catch(() => {
  console.error("预检中断，整批未导入。");
  return 1;
});
