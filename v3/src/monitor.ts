// The app-server reports a snapshot for the latest model call and a cumulative
// snapshot for the thread. Neither is the account's rate limit.
export type Counts = {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
};
export type Snapshot = {
  last: Counts;
  total: Counts;
  modelContextWindow?: number;
};
export type Step = {
  step: string;
  status: "pending" | "inProgress" | "completed";
};
export type Outcome = "completed" | "interrupted" | "failed";
export const outcomes = {
  completed: "已完成",
  interrupted: "已停止",
  failed: "任务失败",
};
const count = (n: unknown) =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
function counts(raw: Counts): Counts {
  const inputTokens = count(raw?.inputTokens),
    cached = count(raw?.cachedInputTokens);
  return {
    inputTokens,
    cachedInputTokens:
      cached !== undefined && inputTokens !== undefined && cached <= inputTokens
        ? cached
        : undefined,
    outputTokens: count(raw?.outputTokens),
    reasoningOutputTokens: count(raw?.reasoningOutputTokens),
    totalTokens: count(raw?.totalTokens),
  };
}
export function elapsed(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return parts.map((n) => String(n).padStart(2, "0")).join(":");
}
export class TurnMonitor {
  ephemeral = false;
  outcome?: Outcome;
  duration?: number;
  plan: Step[] = [];
  recent: string[] = [];
  usage?: Snapshot;
  baseline?: Counts;
  previousTurn?: string;
  model = "";
  private sampledMs = 0;
  constructor(
    readonly id: string,
    readonly started: number,
    private readonly outputBefore?: number,
  ) {}

  record(label: string) {
    if (this.recent.at(-1) === label) return;
    this.recent = [...this.recent.slice(-5), label];
  }
  setPlan(raw: Step[]) {
    if (!Array.isArray(raw)) return;
    this.plan = raw
      .filter(
        (s) =>
          typeof s?.step === "string" &&
          s.step.trim() &&
          ["pending", "inProgress", "completed"].includes(s.status),
      )
      .slice(0, 100)
      .map(({ step, status }) => ({ step: step.slice(0, 512), status }));
  }
  time(now = Date.now()) {
    return this.duration ?? Math.max(0, now - this.started);
  }
  finish(status: Outcome, durationMs?: number) {
    this.duration = count(durationMs) ?? this.time();
    this.outcome = status;
  }
  snapshot(raw: Snapshot, now = Date.now()) {
    if (!raw?.last || !raw.total) return;
    const last = counts(raw.last),
      total = counts(raw.total);
    if (last.totalTokens === undefined && total.totalTokens === undefined)
      return;
    // Do not regress the baseline for the next turn when a stale snapshot
    // arrives after a final, higher cumulative total.
    if (
      this.usage?.total.totalTokens !== undefined &&
      (total.totalTokens ?? -1) < this.usage.total.totalTokens
    )
      return;
    this.usage = {
      last,
      total,
      modelContextWindow: count(raw.modelContextWindow) || undefined,
    };
    this.sampledMs = this.time(now);
  }
  get context() {
    const used = this.usage?.last.totalTokens,
      size = this.usage?.modelContextWindow;
    if (used !== undefined && size)
      return Math.min(100, Math.round((used * 100) / size));
  }
  get cacheRate() {
    const last = this.usage?.last;
    if (last?.inputTokens && last.cachedInputTokens !== undefined)
      return Math.round((last.cachedInputTokens * 100) / last.inputTokens);
  }
  // Never count a resumed thread's previous output as part of the new turn.
  get speed() {
    const total = this.usage?.total.outputTokens,
      before = this.baseline?.outputTokens ?? this.outputBefore,
      ms = this.duration ?? this.sampledMs;
    if (
      before === undefined ||
      total === undefined ||
      ms <= 0 ||
      total <= before
    )
      return;
    return ((total - before) * 1000) / ms;
  }
}

export function activity(type: string) {
  switch (type) {
    case "commandExecution":
      return "执行命令";
    case "fileChange":
      return "修改文件";
    case "agentMessage":
      return "正在回复";
    case "webSearch":
      return "搜索网页";
    case "reasoning":
      return "思考中";
    case "plan":
      return "制定计划";
    case "imageView":
      return "查看图片";
    case "contextCompaction":
      return "整理上下文";
    case "collabAgentToolCall":
      return "协作处理中";
    case "mcpToolCall":
    case "dynamicToolCall":
      return "调用工具";
    default:
      return "处理中";
  }
}
