type WindowUsage = {
  usedPercent?: number;
  resetsAt?: number;
  windowDurationMins?: number;
};
type QuotaDetail = { label: string; remaining: number; resetsAt?: number };

function windowLabel(minutes: number | undefined, fallback: string) {
  if (!minutes || !Number.isSafeInteger(minutes) || minutes < 0)
    return fallback;
  if (minutes === 10080) return "每周";
  if (minutes % 1440 === 0) return minutes / 1440 + " 天";
  if (minutes % 60 === 0) return minutes / 60 + " 小时";
  return minutes + " 分钟";
}

function quotaDetails(q: Snapshot | null | undefined): QuotaDetail[] {
  const details: QuotaDetail[] = [];
  for (const key of ["primary", "secondary"] as const) {
    const w = q?.[key];
    if (
      typeof w?.usedPercent !== "number" ||
      !Number.isFinite(w.usedPercent) ||
      w.usedPercent < 0
    )
      continue;
    details.push({
      label: windowLabel(
        w.windowDurationMins,
        key === "primary" ? "主要限额" : "次要限额",
      ),
      remaining: Math.max(0, Math.min(100, 100 - w.usedPercent)),
      resetsAt: w.resetsAt,
    });
  }
  const cap = q?.individualLimit;
  if (cap && cap.limit !== "unlimited" && Number.isFinite(cap.remainingPercent))
    details.push({
      label: "个人限额",
      remaining: Math.max(0, Math.min(100, cap.remainingPercent)),
      resetsAt: cap.resetsAt,
    });
  return details;
}
type Snapshot = {
  primary?: WindowUsage | null;
  secondary?: WindowUsage | null;
  individualLimit?: {
    limit: string;
    remainingPercent: number;
    resetsAt?: number;
  } | null;
  rateLimitReachedType?: string | null;
  spendControlReached?: boolean | null;
  limitId?: string | null;
};

export const quotaMessage =
  "当前账号额度已用完，请切换账号或在额度恢复后刷新。";

export const writerConflict = (message: string) =>
  /already has an active writer|thread.*writer lock/i.test(message);
export function explain(error: unknown) {
  const obj = error as {
    message?: string;
    codexErrorInfo?: unknown;
    data?: { codexErrorInfo?: unknown; type?: string };
    code?: unknown;
  };
  const info =
    obj?.codexErrorInfo ??
    obj?.data?.codexErrorInfo ??
    obj?.data?.type ??
    obj?.code;
  const code =
    typeof info === "object" && info
      ? Object.keys(info)[0]
      : String(info ?? "");
  const text = String(obj?.message ?? error ?? "");
  const key = code + " " + text;
  if (
    /usage[_ ]?limit[_ ]?(exceeded|reached)|hit (your |the )?(usage|weekly|daily|plan) limit|insufficient[_ ]quota|out of credits|credits?[_ ](depleted|exhausted)|quota (exhausted|exceeded)|exceeded your (current )?(quota|usage limit)|usage cap|reached (your |the )?(usage|weekly|daily) limit|额度已用完/i.test(
      key,
    )
  )
    return { quota: true, message: quotaMessage };
  let message: string;
  if (writerConflict(key))
    message =
      "另一个窗口正在使用此会话。请稍后刷新原会话，核对历史后再发送。若仍被占用，请确认任务结束后断开原窗口的账号或退出占用的原生客户端。草稿已保留。";
  else if (/no rollout found for thread|thread not found/i.test(key))
    message = "未找到可恢复的会话记录，请刷新历史并核对当前账号。草稿已保留。";
  else if (/spendLimitExceeded|sessionBudgetExceeded|spend limit/i.test(key))
    message = "本次任务或工作区的用量已达上限，请检查预算设置。";
  else if (/rate[_ ]?limit|too many requests|\b429\b/i.test(key))
    message = "请求过于频繁，请稍后重试。";
  else if (/contextWindowExceeded|context window|context length/i.test(key))
    message = "会话内容过长，请精简输入或新建会话。";
  else if (/unauthorized|invalid[_ ]token|login required|\b401\b/i.test(key))
    message = "登录已失效，请重新登录并连接该账号。";
  else if (
    /serverOverloaded|overloaded|internalServerError|\b50[0234]\b/i.test(key)
  )
    message = "服务暂时不可用，请稍后重试。";
  else if (
    /timeout|timed out|connectionFailed|disconnected|network|stream.*(closed|failed)|responseTooManyFailedAttempts/i.test(
      key,
    )
  )
    message = "网络连接中断或请求超时，请先核对会话记录再重试。";
  else if (/modelNotFound|model.*not (found|available)/i.test(key))
    message = "当前账号无法使用该模型，请检查模型配置。";
  else if (/sandboxError|permission denied|access denied/i.test(key))
    message = "操作权限不足，请检查目录和沙箱权限。";
  else if (/[\u4e00-\u9fff]/.test(text)) message = text;
  else message = "任务未完成，请检查连接和账号状态后重试。";
  return { quota: false, message };
}

// Keep a denial until a fresh usage read confirms recovery. A reset time
// or a sparse account/rateLimits/updated event alone is not permission.
export class Usage {
  // A different window, a reset timestamp or a push alone cannot lift a denial.
  private exhausted: Snapshot = {};
  // Slots can change after a plan/routing refresh. An explicit different
  // duration must not silently grant recovery of a previously denied period.
  private displaced = new Map<number, { window: WindowUsage; at: number }>();
  private periods: Snapshot = {};
  // Both reads and pushes may report only one period. Keep the other
  // periods and their observation times until there is evidence for each.
  private observed = new Map<string, number>();
  private carried = new Set<string>();
  freshness: { at: number; carried: boolean }[] = [];
  get partial() {
    return this.freshness.some((w) => w.carried);
  }
  private mergeWindows(base: Snapshot, patch: Snapshot): Snapshot {
    const merged = { ...base };
    for (const key of ["primary", "secondary"] as const) {
      const next = patch[key];
      if (next && Number.isFinite(next.usedPercent) && next.usedPercent! >= 0) {
        const old = base[key];
        merged[key] =
          next.windowDurationMins &&
          old?.windowDurationMins &&
          next.windowDurationMins !== old.windowDurationMins
            ? { ...next }
            : { ...old, ...next };
      }
    }
    const cap = patch.individualLimit;
    if (
      cap &&
      (cap.limit === "unlimited" || Number.isFinite(cap.remainingPercent))
    )
      merged.individualLimit = cap;
    return merged;
  }
  // A progress notification or a read may refer to the previous cycle of
  // the same duration. Ignore its balance even if the server moved the slot.
  private currentPeriods(q: Snapshot): Snapshot {
    const current = { ...q };
    for (const key of ["primary", "secondary"] as const) {
      const sample = q[key];
      if (!sample || sample.resetsAt == null) continue;
      const duration = sample.windowDurationMins;
      const old = duration
        ? [
            this.displaced.get(duration)?.window,
            this.periods.primary,
            this.periods.secondary,
          ].filter((w) => w?.windowDurationMins === duration)
        : [this.periods[key]];
      const reset = Math.max(0, ...old.map((w) => w?.resetsAt ?? 0));
      if (
        sample.resetsAt < reset ||
        !Number.isFinite(sample.resetsAt) ||
        (duration &&
          sample.resetsAt * 1000 < Date.now() - 60000 &&
          this.blocked)
      ) {
        if ((sample.usedPercent ?? 0) < 100) delete current[key];
        else if (reset && duration)
          current[key] = { ...sample, resetsAt: reset };
      }
    }
    const cap = q.individualLimit;
    if (
      cap &&
      cap.resetsAt != null &&
      cap.resetsAt < (this.periods.individualLimit?.resetsAt ?? 0) &&
      (cap.limit === "unlimited" || cap.remainingPercent > 0)
    )
      delete current.individualLimit;
    return current;
  }
  // A read can complete after one or more newer progress events.
  private progress?: Snapshot;
  beginRead() {
    this.progress = {};
  }
  finishRead(
    snapshot: Snapshot | undefined,
    allowed: boolean | null | undefined,
    revision: number,
  ) {
    const newer = this.progress;
    this.progress = undefined;
    if (snapshot?.limitId != null && snapshot.limitId !== "codex") return false;
    if (snapshot) snapshot = this.currentPeriods(snapshot);
    const denial =
      allowed === false ||
      snapshot?.spendControlReached ||
      snapshot?.rateLimitReachedType ||
      quotaDetails(snapshot).some((w) => w.remaining === 0);
    const current = this.revision === revision;
    if (!current && !denial) return false;
    // A progress event cannot supply the missing evidence for recovery.
    if (
      !denial &&
      !quotaDetails(snapshot).length &&
      !(
        this.exhausted.individualLimit &&
        snapshot?.individualLimit?.limit === "unlimited"
      )
    )
      return false;
    if (current) this.confirmPeriods(snapshot);
    this.update(
      denial ? snapshot : this.mergeWindows(snapshot ?? {}, newer ?? {}),
      allowed,
      current,
      true,
    );
    return true;
  }
  details: QuotaDetail[] = [];
  remaining?: number;
  resetAt?: number;
  revision = 0;
  private denied = false;
  private spendBlocked = false;
  private empty = false;
  get blocked() {
    return this.denied || this.spendBlocked || this.empty;
  }
  exhaust() {
    this.revision++;
    this.empty = true;
    this.remaining = 0;
  }
  private confirmPeriods(q?: Snapshot | null) {
    for (const key of ["primary", "secondary"] as const) {
      const sample = q?.[key],
        used = sample?.usedPercent;
      if (
        typeof used !== "number" ||
        !Number.isFinite(used) ||
        used < 0 ||
        used >= 100
      )
        continue;
      const duration = sample?.windowDurationMins;
      if (duration) this.displaced.delete(duration);
      for (const oldKey of ["primary", "secondary"] as const) {
        const old = this.exhausted[oldKey];
        if (!old) continue;
        const samePeriod = old.windowDurationMins
          ? duration === old.windowDurationMins
          : oldKey === key;
        if (!samePeriod) continue;
        delete this.exhausted[oldKey];
        if (oldKey !== key) delete this.periods[oldKey];
      }
    }
    const cap = q?.individualLimit;
    if (
      cap &&
      (cap.limit === "unlimited" ||
        (cap.remainingPercent > 0 && cap.remainingPercent <= 100))
    )
      delete this.exhausted.individualLimit;
  }
  update(
    q: Snapshot | null | undefined,
    allowed?: boolean | null,
    fromRead = false,
    alreadyConfirmed = false,
  ) {
    if (q?.limitId != null && q.limitId !== "codex") return;
    if (q && !alreadyConfirmed) q = this.currentPeriods(q);
    if (fromRead && !alreadyConfirmed) this.confirmPeriods(q);
    if (this.progress && !fromRead && q)
      this.progress = this.mergeWindows(this.progress, q);
    for (const key of ["primary", "secondary"] as const) {
      const old = this.exhausted[key],
        duration = old?.windowDurationMins;
      const next = q?.[key];
      if (
        old &&
        duration &&
        next?.windowDurationMins &&
        next.windowDurationMins !== duration &&
        Number.isFinite(next.usedPercent) &&
        next.usedPercent! >= 0
      ) {
        this.displaced.set(duration, {
          window: old,
          at: this.observed.get(key) ?? 0,
        });
        delete this.exhausted[key];
      }
    }
    this.periods = this.mergeWindows(this.periods, q ?? {});
    const incoming = quotaDetails(q);
    for (const key of ["primary", "secondary"] as const) {
      const w = this.periods[key];
      if (w && (w.usedPercent ?? 0) >= 100) {
        const prior = this.exhausted[key]?.windowDurationMins;
        this.exhausted[key] =
          prior && !w.windowDurationMins
            ? { ...w, windowDurationMins: prior }
            : w;
      }
    }
    const cap = this.periods.individualLimit;
    if (cap && cap.limit !== "unlimited" && cap.remainingPercent <= 0)
      this.exhausted.individualLimit = cap;
    this.periods = { ...this.periods, ...this.exhausted };
    if (allowed === false) this.denied = true;
    if (fromRead && allowed === true) this.denied = false;
    if (q?.spendControlReached === true) this.spendBlocked = true;
    if (fromRead && q?.spendControlReached === false) this.spendBlocked = false;
    const windows = quotaDetails(this.periods);
    this.freshness = [];
    for (const key of ["primary", "secondary", "individualLimit"] as const) {
      if (!quotaDetails({ [key]: this.periods[key] }).length) {
        this.carried.delete(key);
        this.observed.delete(key);
        continue;
      }
      const sample = quotaDetails({ [key]: q?.[key] })[0];
      if (sample && (!this.exhausted[key] || sample.remaining === 0)) {
        this.observed.set(key, Date.now());
        this.carried.delete(key);
      } else if (fromRead) this.carried.add(key);
      this.freshness.push({
        at: this.observed.get(key) ?? 0,
        carried: this.carried.has(key),
      });
    }
    for (const [duration, held] of this.displaced) {
      if (
        [this.exhausted.primary, this.exhausted.secondary].some(
          (w) => w?.windowDurationMins === duration,
        )
      )
        continue;
      windows.push(...quotaDetails({ primary: held.window }));
      this.freshness.push({ at: held.at, carried: true });
    }
    const left = windows.length
      ? Math.min(...windows.map((w) => w.remaining))
      : undefined;
    // A concurrent denial must take precedence over a positive read started earlier.
    // Positive progress notifications must not cancel a pending recovery check.
    if (
      q?.rateLimitReachedType ||
      incoming.some((w) => w.remaining === 0) ||
      allowed === false ||
      q?.spendControlReached === true
    )
      this.revision++;
    if (q?.rateLimitReachedType || left === 0) this.empty = true;
    else if (
      fromRead &&
      (allowed === true ||
        (allowed === undefined &&
          ((left !== undefined && left > 0) ||
            q?.individualLimit?.limit === "unlimited")))
    )
      this.empty = false;
    if (this.blocked) {
      this.remaining = 0;
      const resets = windows
        .filter((w) => w.remaining === 0 && w.resetsAt)
        .map((w) => w.resetsAt!);
      // Partial events can omit another exhausted window. Only a fresh
      // snapshot may move its deadline earlier or remove it.
      if (fromRead) this.resetAt = undefined;
      if (resets.length) this.resetAt = Math.max(this.resetAt ?? 0, ...resets);
      this.details = windows;
    } else {
      this.resetAt = undefined;
      if (left !== undefined || fromRead) {
        this.remaining = left;
        this.details = windows;
      }
    }
  }
}
