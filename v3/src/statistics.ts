import {
  type Counts,
  type Outcome,
  type TurnMonitor,
  outcomes,
} from "./monitor.ts";

export const failureLabels = {
  quota: "额度不足",
  auth: "登录失效",
  permission: "权限或沙箱",
  network: "网络或超时",
  model: "模型不可用",
  context: "上下文过长",
  rate: "请求过于频繁",
  service: "服务异常",
  other: "其他失败",
};
export type Failure = keyof typeof failureLabels;
export function failureType(message: string): Failure {
  if (/额度|用量已达|预算/.test(message)) return "quota";
  if (/登录/.test(message)) return "auth";
  if (/权限|沙箱/.test(message)) return "permission";
  if (/网络|超时|连接中断/.test(message)) return "network";
  if (/模型/.test(message)) return "model";
  if (/会话内容过长|上下文/.test(message)) return "context";
  if (/频繁/.test(message)) return "rate";
  if (/服务暂时/.test(message)) return "service";
  return "other";
}
export type TaskRecord = {
  ephemeral?: true;
  thread: string;
  turn: string;
  end: number;
  duration?: number;
  outcome: Outcome;
  failure?: Failure;
  model: string;
  counts?: Counts;
  cumulative?: Counts;
  previousTurn?: string;
  baseline?: Counts;
  partial?: boolean;
};
const validCount = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
export const zeroUsage: Counts = Object.freeze({
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
});
const tokenFields = [
  "totalTokens",
  "inputTokens",
  "cachedInputTokens",
  "outputTokens",
] as const;
export function cleanCounts(value?: Counts) {
  if (!validCount(value?.totalTokens)) return;
  const result: Counts = {};
  for (const key of tokenFields)
    if (validCount(value[key]) && value[key] <= value.totalTokens)
      result[key] = value[key];
  if ((result.cachedInputTokens ?? 0) > (result.inputTokens ?? 0))
    delete result.cachedInputTokens;
  return result;
}

// Only consecutive totals with a proven baseline can measure a whole turn.
// A resumed thread's first observation may include months of old work.
// In that case count only the latest call, and mark it as partial.
export function turnUsage(before?: Counts, total?: Counts, last?: Counts) {
  if (
    validCount(total?.totalTokens) &&
    validCount(before?.totalTokens) &&
    total.totalTokens >= before.totalTokens
  ) {
    const counts: Counts = {};
    for (const key of tokenFields) {
      const from = before[key],
        to = total[key];
      if (validCount(from) && validCount(to) && to >= from)
        counts[key] = to - from;
    }
    return { counts: cleanCounts(counts), partial: false };
  }
  const call = cleanCounts(last);
  if (
    call &&
    (!validCount(total?.totalTokens) || call.totalTokens! <= total.totalTokens)
  )
    return { counts: call, partial: true };
  return {};
}
export function modelId(model: unknown) {
  return typeof model === "string" && /^[\w./:+-]{1,128}$/.test(model)
    ? model
    : "";
}
export function taskRecord(
  thread: string,
  task: TurnMonitor,
  end: number,
  failure?: Failure,
): TaskRecord | undefined {
  if (!task.outcome) return;
  return {
    thread,
    turn: task.id,
    ...(task.ephemeral ? { ephemeral: true } : {}),
    end,
    duration: task.duration,
    outcome: task.outcome,
    failure: task.outcome === "failed" ? (failure ?? "other") : undefined,
    model: modelId(task.model),
    previousTurn: task.previousTurn,
    baseline: cleanCounts(task.baseline),
    cumulative: cleanCounts(task.usage?.total),
    ...turnUsage(task.baseline, task.usage?.total, task.usage?.last),
  };
}
// Never round-trip arbitrary fields from local storage into a new record.
export function readRecord(value: unknown): TaskRecord | undefined {
  const r = value as TaskRecord;
  if (
    !r ||
    ![r.thread, r.turn].every(
      (id) =>
        typeof id === "string" &&
        !!id &&
        id.length <= 256 &&
        !/[\u0000-\u001f]/.test(id),
    ) ||
    !validCount(r.end) ||
    !Number.isFinite(new Date(r.end).getTime()) ||
    typeof r.outcome !== "string" ||
    !Object.hasOwn(outcomes, r.outcome)
  )
    return;
  return {
    thread: r.thread,
    turn: r.turn,
    ...(r.ephemeral === true ? { ephemeral: true } : {}),
    end: r.end,
    model: modelId(r.model),
    outcome: r.outcome,
    duration: validCount(r.duration) ? r.duration : undefined,
    failure:
      r.outcome === "failed"
        ? typeof r.failure === "string" &&
          Object.hasOwn(failureLabels, r.failure)
          ? r.failure
          : "other"
        : undefined,
    previousTurn:
      typeof r.previousTurn === "string" &&
      r.previousTurn !== r.turn &&
      /^[a-zA-Z0-9_-]{1,256}$/.test(r.previousTurn)
        ? r.previousTurn
        : undefined,
    baseline: cleanCounts(r.baseline),
    cumulative: cleanCounts(r.cumulative),
    counts: cleanCounts(r.counts),
    partial: r.partial === true,
  };
}

export function dayKey(at: number) {
  const d = new Date(at);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}
export function midnight(at: number, delta = 0) {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta).getTime();
}
export function periods(now: number) {
  const d = new Date(now);
  return {
    today: midnight(now),
    week: midnight(now, -((d.getDay() + 6) % 7)),
    month: midnight(now, 1 - d.getDate()),
    last7: midnight(now, -6),
    last30: midnight(now, -29),
  };
}
export function daysBetween(start: number, through: number) {
  const dates: number[] = [];
  for (let day = midnight(start); day <= through; day = midnight(day, 1))
    dates.push(day);
  return dates;
}
export function summary(rows: TaskRecord[]) {
  let completed = 0,
    failed = 0,
    interrupted = 0,
    tokens = 0,
    measured = 0,
    partial = 0;
  let cached = 0,
    input = 0,
    output = 0,
    duration = 0;
  const models = new Map<string, number>(),
    reasons = new Map<Failure, number>();
  for (const row of rows) {
    if (row.outcome === "completed") completed++;
    else if (row.outcome === "failed") {
      failed++;
      const reason = row.failure ?? "other";
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    } else interrupted++;
    const t = row.counts;
    if (t?.totalTokens === undefined) continue;
    measured++;
    tokens += t.totalTokens;
    models.set(row.model, (models.get(row.model) ?? 0) + t.totalTokens);
    if (row.partial) partial++;
    if (t.inputTokens && t.cachedInputTokens !== undefined) {
      cached += t.cachedInputTokens;
      input += t.inputTokens;
    }
    if (!row.partial && t.outputTokens !== undefined && row.duration) {
      output += t.outputTokens;
      duration += row.duration;
    }
  }
  return {
    tokens,
    measured,
    partial,
    missing: rows.length - measured,
    completed,
    failed,
    interrupted,
    models,
    reasons,
    success: completed + failed ? completed / (completed + failed) : undefined,
    cache: input ? cached / input : undefined,
    speed: duration ? (output * 1000) / duration : undefined,
  };
}

export type Daily = {
  tasks: number;
  tokens: number;
  measured: number;
  partial: number;
};
export function daily(rows: TaskRecord[]) {
  const result = new Map<string, Daily>();
  for (const r of rows) {
    const day = dayKey(r.end);
    const item = result.get(day) ?? {
      tasks: 0,
      tokens: 0,
      measured: 0,
      partial: 0,
    };
    item.tasks++;
    if (r.counts?.totalTokens !== undefined) {
      item.tokens += r.counts.totalTokens;
      item.measured++;
      if (r.partial) item.partial++;
    }
    result.set(day, item);
  }
  return result;
}

// Account-wide activity is a separate, manual snapshot. Never copy its values
// into per-turn data or store unknown fields returned by a newer server.
export function parseAccountUsage(value: unknown) {
  const result = value as
    | {
        summary?: Record<string, unknown>;
        dailyUsageBuckets?: unknown;
        threadUsage?: unknown;
      }
    | undefined;
  const s = result?.summary;
  if (
    !s ||
    typeof s !== "object" ||
    Array.isArray(s) ||
    result?.threadUsage != null
  )
    return;
  const count = (n: unknown) =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  let latest: { date: string; tokens: number } | undefined;
  if (Array.isArray(result?.dailyUsageBuckets)) {
    for (const b of result.dailyUsageBuckets) {
      const date = b?.startDate,
        tokens = count(b?.tokens);
      if (
        typeof date !== "string" ||
        !/^\d{4}-\d\d-\d\d$/.test(date) ||
        tokens === undefined ||
        (latest && latest.date >= date)
      )
        continue;
      const stamp = Date.parse(date);
      if (
        Number.isFinite(stamp) &&
        new Date(stamp).toISOString().slice(0, 10) === date
      )
        latest = { date, tokens };
    }
  }
  return {
    lifetimeTokens: count(s.lifetimeTokens),
    peakDailyTokens: count(s.peakDailyTokens),
    currentStreakDays: count(s.currentStreakDays),
    longestRunningTurnSec: count(s.longestRunningTurnSec),
    latest,
  };
}
