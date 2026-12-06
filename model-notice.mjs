// Magpie's showToast currently writes to its log, not its desktop UI.
// Its public tag API supplies a visible, persistent hint beside the model.
import { modelSuffix } from "./model-guard.mjs";

const safeText = value => typeof value === "string"
  ? [...value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim()].slice(0, 200).join("")
  : "";

function bestEffort(action) {
  try { void Promise.resolve(action()).catch(() => {}); } catch {}
}

export function createModelMismatchReporter(input, { provider = "agentrouter", enabled = true } = {}) {
  if (!enabled) return undefined;
  return details => {
    const requested = safeText(details.requestedModel);
    const actual = safeText(details.actualModel);
    const suffix = details.suffix ?? modelSuffix(details.requestedModel, details.actualModel);
    const allowed = details.allowedSuffix === true;
    const declared = [...new Set((details.actualModels ?? [actual]).map(safeText).filter(Boolean))];
    const returned = declared.join("、") || actual;
    const action = allowed ? (details.upstreamFailure
      ? "已按设置允许此后缀模型；上游同时报告错误，保留原错误，不追加重试。"
      : "已按设置放行此后缀模型，未因后缀重新请求。")
      : details.willRetry ? "已丢弃整条回答，将重新请求。"
      : details.upstreamFailure ? "上游同时报告错误，已丢弃整条回答并停止。"
        : "已丢弃整条回答，已达到最多请求次数并停止。";
    const message = `请求：${requested}；实际：${returned}${suffix ? `（后缀 ${suffix}）` : ""}；第 ${details.attempt}/${details.maxAttempts} 次请求。${action}`;
    const title = allowed ? "AgentRouter 后缀模型已允许" : "AgentRouter 模型错配";
    if (typeof input?.client?.tui?.showToast === "function") {
      bestEffort(() => input.client.tui.showToast({ body: {
        title, message, variant: allowed ? "info" : details.willRetry ? "warning" : "error",
      } }));
    } else if (typeof input?.client?.app?.log === "function") {
      bestEffort(() => input.client.app.log({ body: {
        service: "agentrouter-model-guard", level: allowed ? "info" : "warn", message: `${title}：${message}`,
      } }));
    }
    if (typeof input?.magpie?.tag === "function") {
      const tag = allowed ? (details.upstreamFailure ? "已允许后缀·上游错误"
        : suffix ? `已放行后缀 ${suffix}` : "已放行同名模型")
        : suffix ? `曾转发后缀 ${suffix}` : "曾转发其他模型";
      bestEffort(() => input.magpie.tag(provider, {
        [details.requestedModel]: [...tag].slice(0, 16).join(""),
      }));
    }
  };
}
