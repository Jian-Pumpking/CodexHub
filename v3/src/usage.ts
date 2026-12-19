type WindowUsage = { usedPercent?: number; resetsAt?: number };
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
  if (/spendLimitExceeded|sessionBudgetExceeded|spend limit/i.test(key))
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
  update(
    q: Snapshot | null | undefined,
    allowed?: boolean | null,
    fromRead = false,
  ) {
    if (allowed === false) this.denied = true;
    if (fromRead && allowed === true) this.denied = false;
    if (q?.spendControlReached === true) this.spendBlocked = true;
    if (fromRead && q?.spendControlReached === false) this.spendBlocked = false;
    const windows = [q?.primary, q?.secondary].filter(
      (w): w is WindowUsage =>
        typeof w?.usedPercent === "number" && Number.isFinite(w.usedPercent),
    );
    const cap = q?.individualLimit;
    if (
      cap &&
      cap.limit !== "unlimited" &&
      Number.isFinite(cap.remainingPercent)
    )
      windows.push({
        usedPercent: 100 - cap.remainingPercent,
        resetsAt: cap.resetsAt,
      });
    const left = windows.length
      ? Math.max(0, 100 - Math.max(0, ...windows.map((w) => w.usedPercent!)))
      : undefined;
    // A concurrent denial must take precedence over a positive read started earlier.
    // Positive progress notifications must not cancel a pending recovery check.
    if (
      q?.rateLimitReachedType ||
      left === 0 ||
      allowed === false ||
      q?.spendControlReached === true
    )
      this.revision++;
    if (q?.rateLimitReachedType || left === 0) this.empty = true;
    else if (
      fromRead &&
      (allowed === true ||
        (allowed === undefined && left !== undefined && left > 0))
    )
      this.empty = false;
    if (this.blocked) {
      this.remaining = 0;
      const resets = windows
        .filter((w) => w.usedPercent! >= 100 && w.resetsAt)
        .map((w) => w.resetsAt!);
      if (resets.length) this.resetAt = Math.max(...resets);
    } else {
      this.resetAt = undefined;
      if (left !== undefined || fromRead) this.remaining = left;
    }
  }
}
