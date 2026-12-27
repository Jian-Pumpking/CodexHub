import { useEffect, useMemo, useState } from "react";
import {
  CalendarDays,
  ChartColumn,
  Cpu,
  Gauge,
  RefreshCw,
  ListChecks,
} from "lucide-react";
import { type Account, accounts as roster } from "./client";
import { Countdown } from "./AccountCenter";
import { colors } from "./Workspace";
import {
  daily,
  type Daily,
  dayKey,
  daysBetween,
  midnight,
  summary,
  periods,
  failureLabels,
  type TaskRecord,
  parseAccountUsage,
} from "./statistics";
type History = { account: Account; record?: TaskRecord };
const ranges = {
  today: "今日",
  week: "本周",
  month: "本月",
  last7: "近 7 天",
  last30: "近 30 天",
};
type Range = keyof typeof ranges;
const number = (n: number) => n.toLocaleString("zh-CN");
const percent = (fraction?: number) =>
  fraction === undefined
    ? "—"
    : (fraction * 100).toFixed(1).replace(/\.0$/, "") + "%";
const color = (a: Account) =>
  colors[[...roster.keys()].indexOf(a.key) % colors.length];
const short = (date: number) => dayKey(date).slice(5).replace("-", "/");
const tokens = (info: ReturnType<typeof summary>) =>
  info.measured === 0 && info.missing
    ? "—"
    : (info.partial || info.missing ? "≥ " : "") + number(info.tokens);
const dayText = (v?: Daily) =>
  !v
    ? "无记录"
    : v.tasks +
      " 个任务 · " +
      (!v.measured
        ? "用量未报告"
        : (v.partial || v.measured < v.tasks ? "≥ " : "") +
          number(v.tokens) +
          " Token");

function Trend({
  accounts,
  byAccount,
  dates,
}: {
  accounts: Account[];
  byAccount: Map<Account, Map<string, Daily>>;
  dates: number[];
}) {
  const [focus, change] = useState("");
  const bars = dates.map((date) => {
    const key = dayKey(date);
    const points = accounts.map((account) => ({
      account,
      day: byAccount.get(account)?.get(key),
    }));
    return {
      date,
      key,
      points,
      total: points.reduce((n, p) => n + (p.day?.tokens ?? 0), 0),
    };
  });
  const max = Math.max(1, ...bars.map((x) => x.total));
  const active = bars.find((x) => x.key === focus) ?? bars.at(-1)!;
  const interval = Math.ceil(dates.length / 8);
  return (
    <section className="trend statBlock">
      <h3>
        <ChartColumn />
        每日 Token 用量
      </h3>
      <div className="barChart" role="group" aria-label="每日 Token 用量">
        {bars.map(({ date, key, points, total }, i) => {
          const label =
            key +
            " · " +
            points
              .map((p) => p.account.profile.name + " " + dayText(p.day))
              .join(" / ");
          return (
            <button
              key={key}
              className={key === active.key ? "barDate active" : "barDate"}
              title={label}
              aria-label={label}
              onMouseEnter={() => change(key)}
              onFocus={() => change(key)}
              onClick={() => change(key)}
            >
              <span className="barSlot">
                {total > 0 && (
                  <span
                    className="bar"
                    style={{ height: Math.max(2, (total * 100) / max) + "%" }}
                  >
                    {points.map((p) =>
                      p.day?.tokens ? (
                        <i
                          key={p.account.key}
                          style={{
                            background: color(p.account),
                            height: (p.day.tokens * 100) / total + "%",
                          }}
                        />
                      ) : null,
                    )}
                  </span>
                )}
              </span>
              <small>
                {i === dates.length - 1 ||
                (i % interval === 0 &&
                  dates.length - i > Math.max(1, interval / 2))
                  ? short(date)
                  : ""}
              </small>
            </button>
          );
        })}
      </div>
      <div className="barDetails">
        <b>{short(active.date)}</b>
        {active.points.map(({ account, day }) => (
          <span key={account.key}>
            <i style={{ background: color(account) }} />
            {account.profile.name} · {dayText(day)}
          </span>
        ))}
      </div>
    </section>
  );
}
function Heatmap({
  today,
  values,
}: {
  today: number;
  values: Map<string, Daily>;
}) {
  const [focus, pick] = useState("");
  const dates = daysBetween(midnight(periods(today).week, -84), today);
  const max = Math.max(
    1,
    ...dates.map((t) => values.get(dayKey(t))?.tokens ?? 0),
  );
  const active = dates.some((d) => dayKey(d) === focus) ? focus : dayKey(today);
  return (
    <section className="statBlock heatmap">
      <h3>
        <CalendarDays />近 13 周热力图
      </h3>
      <div className="heatBody">
        <div className="weekdayNames">
          {["一", "", "三", "", "五", "", "日"].map((label, i) => (
            <small key={i}>{label}</small>
          ))}
        </div>
        <div className="heatGrid" role="group" aria-label="按日查看用量">
          {dates.map((t) => {
            const key = dayKey(t),
              day = values.get(key);
            const level = !day
              ? 0
              : !day.measured
                ? "unknown"
                : day.tokens === 0
                  ? 1
                  : Math.ceil(4 * Math.sqrt(day.tokens / max));
            const label = key + " · " + dayText(day);
            return (
              <button
                className={"heatDay" + (active === key ? " active" : "")}
                data-level={level}
                key={key}
                title={label}
                aria-label={label}
                onFocus={() => pick(key)}
                onClick={() => pick(key)}
                onMouseEnter={() => pick(key)}
              />
            );
          })}
        </div>
      </div>
      <div className="heatFoot">
        <small>
          {active.slice(5)} · {dayText(values.get(active))}
        </small>
        <div aria-hidden="true">
          少
          {[0, 1, 2, 3, 4].map((n) => (
            <i data-level={n} key={n} />
          ))}
          多
        </div>
      </div>
    </section>
  );
}
function Quotas({ accounts }: { accounts: Account[] }) {
  return (
    <section className="statBlock quotaStats">
      <h3>
        <Gauge />
        实时剩余额度 <small>仅供参考，额度恢复以服务端查询为准</small>
      </h3>
      {accounts.map((a) => (
        <div className="quotaLine" key={a.key}>
          <b>
            {a.profile.name}
            {a.quotaBlocked ? " · 已用完" : ""}
          </b>
          <div className="quotaPeriods">
            {a.usage.details.length ? (
              a.usage.details.map((w, i) => (
                <div key={i}>
                  <strong>
                    {w.label} · {w.remaining}%
                    {a.usage.freshness[i]?.carried ? "（上次）" : ""}
                  </strong>
                  <progress
                    value={w.remaining}
                    max={100}
                    aria-label={a.profile.name + w.label + "剩余额度"}
                  />
                  {w.resetsAt ? (
                    <Countdown seconds={w.resetsAt} />
                  ) : (
                    <span>暂无重置时间</span>
                  )}
                </div>
              ))
            ) : (
              <small>{a.quotaChecking ? "正在读取…" : "暂无周期数据"}</small>
            )}
            {a.quotaError && <small>{a.quotaError}</small>}
          </div>
          <button
            title={"刷新" + a.profile.name + "的额度"}
            disabled={a.quotaChecking}
            onClick={() => void a.refreshQuota()}
          >
            <RefreshCw className={a.quotaChecking ? "spin" : ""} />
          </button>
        </div>
      ))}
    </section>
  );
}

function AccountActivity({ account: a }: { account: Account }) {
  const [data, setData] = useState<ReturnType<typeof parseAccountUsage>>(),
    [loading, pending] = useState(false),
    [failure, fail] = useState("");
  const read = async () => {
    if (loading) return;
    pending(true);
    fail("");
    try {
      setData(await a.readAccountUsage());
    } catch (err) {
      setData(undefined);
      fail(err instanceof Error ? err.message : "暂时无法读取，请稍后重试。");
    } finally {
      pending(false);
    }
  };
  const metric = (n?: number, unit = "") =>
    n === undefined ? "—" : number(n) + unit;
  return (
    <div className="accountActivity">
      <div>
        <b>{a.profile.name}</b>
        <button
          aria-label={"读取" + a.profile.name + "的账号用量"}
          disabled={loading}
          onClick={() => void read()}
        >
          <RefreshCw className={loading ? "spin" : ""} />
          {loading
            ? "正在读取…"
            : failure
              ? "重试"
              : data
                ? "重新读取"
                : "读取账号用量"}
        </button>
      </div>
      {failure && <small role="status">{failure}</small>}
      {data && (
        <div className="remoteStats" role="status">
          <span>
            累计 Token<b>{metric(data.lifetimeTokens)}</b>
          </span>
          <span>
            单日最高 Token<b>{metric(data.peakDailyTokens)}</b>
          </span>
          <span>
            连续使用<b>{metric(data.currentStreakDays, " 天")}</b>
          </span>
          <span>
            最长单轮<b>{metric(data.longestRunningTurnSec, " 秒")}</b>
          </span>
          {data.latest && (
            <span>
              {data.latest.date}
              <b>{metric(data.latest.tokens, " Token")}</b>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
export function UsageCenter({
  accounts,
  history,
}: {
  accounts: Account[];
  history: History[];
}) {
  const [range, pick] = useState<Range>("last7");
  const [today, setToday] = useState(() => midnight(Date.now()));
  useEffect(() => {
    const timer = window.setInterval(
      () => setToday(midnight(Date.now())),
      30000,
    );
    return () => window.clearInterval(timer);
  }, []);
  const data = useMemo(() => {
    const anchors = periods(today);
    const until = midnight(today, 1);
    const all = history.flatMap((row) =>
      row.record && row.record.end < until ? [row.record] : [],
    );
    const within = (r: Range) =>
      summary(all.filter((v) => v.end >= anchors[r]));
    const totals = {
      today: within("today"),
      week: within("week"),
      month: within("month"),
    };
    const byAccount = new Map(
      accounts.map((v) => [
        v,
        daily(
          history.flatMap((h) =>
            h.account === v && h.record ? [h.record] : [],
          ),
        ),
      ]),
    );
    return {
      totals,
      byAccount,
      values: daily(all),
      dates: daysBetween(anchors[range], today),
      current: within(range),
    };
  }, [history, today, range]);
  const info = data.current;
  if (!accounts.length)
    return (
      <div className="noRows">
        <Gauge />
        <b>请先连接账号</b>
        <span>验证登录身份后才会加载该账号的本机用量。</span>
      </div>
    );
  return (
    <div className="usageCenter">
      <div className="timeCards">
        {(["today", "week", "month"] as const).map((r) => (
          <button
            key={r}
            className="timeCard"
            data-period={r}
            aria-pressed={range === r}
            onClick={() => pick(r)}
          >
            <span>{ranges[r]} Token</span>
            <b>{tokens(data.totals[r])}</b>
            <small>
              {data.totals[r].measured} /{" "}
              {data.totals[r].measured + data.totals[r].missing}{" "}
              个任务有用量记录
            </small>
          </button>
        ))}
      </div>
      <div className="statRange">
        <div className="filterTabs">
          {(Object.keys(ranges) as Range[]).map((r) => (
            <button key={r} aria-pressed={range === r} onClick={() => pick(r)}>
              {ranges[r]}
            </button>
          ))}
        </div>
        <span>
          {short(data.dates[0])} 至 {short(today)} · {tokens(info)} Token
        </span>
      </div>
      {(info.partial > 0 || info.missing > 0 || !history.length) && (
        <p className="statHint" role="status">
          {!history.length
            ? "从本机开始记录后的首个已结束任务起统计。暂无历史用量。"
            : "有 " +
              info.partial +
              " 个任务只统计了最近一次调用，" +
              info.missing +
              " 个未收到用量。≥ 表示已确认的最低用量。"}
        </p>
      )}
      <div className="plotGrid">
        <Trend
          accounts={accounts}
          byAccount={data.byAccount}
          dates={data.dates}
        />
        <Heatmap values={data.values} today={today} />
      </div>
      <div className="statMetrics">
        <div>
          <span>输入缓存命中率</span>
          <b>{percent(info.cache)}</b>
        </div>
        <div>
          <span>输出均速</span>
          <b>
            {info.speed === undefined
              ? "—"
              : info.speed.toFixed(1) + " token/s"}
          </b>
        </div>
        <div>
          <span>任务成功率</span>
          <b>{percent(info.success)}</b>
        </div>
      </div>
      <div className="plotGrid">
        <section className="statBlock modelsUsed">
          <h3>
            <Cpu />
            模型用量占比
          </h3>
          {!info.tokens && <small>暂无可分配的 Token</small>}
          {[...info.models]
            .sort((a, b) => b[1] - a[1])
            .map(([name, value]) =>
              value > 0 ? (
                <div className="modelShare" key={name}>
                  <span title={name || "未报告模型"}>
                    {name || "未报告模型"}
                  </span>
                  <progress value={value} max={info.tokens} />
                  <b>{percent(value / info.tokens)}</b>
                  <small>{number(value)}</small>
                </div>
              ) : null,
            )}
        </section>
        <section className="statBlock resultStats">
          <h3>
            <ListChecks />
            任务结果
          </h3>
          <div>
            <span>完成 {info.completed}</span>
            <span>失败 {info.failed}</span>
            <span>停止 {info.interrupted}</span>
          </div>
          {[...info.reasons].map(([reason, n]) => (
            <small key={reason}>
              {failureLabels[reason]} · {n} 次
            </small>
          ))}
        </section>
      </div>
      <Quotas accounts={accounts} />
      <section className="statBlock remoteUsage">
        <h3>
          <ChartColumn />
          账号侧用量
        </h3>
        <small>
          按需从 Codex
          服务读取，不计入上方本机统计。日期以服务返回为准，未报告的数值显示为
          —。
        </small>
        {accounts.map((a) => (
          <AccountActivity key={a.key + ":" + a.epoch} account={a} />
        ))}
      </section>
      <details className="methodNote">
        <summary>查看统计方式</summary>
        <p>
          按本机日期和任务结束时间归集，周一为每周起点。仅统计本机工作台确认结束的任务。优先使用会话累计量之差。缺少可靠起点时只计入最后一次模型调用。灰色斜纹表示有任务但缺少用量。
        </p>
        <p>
          命中率按有记录的缓存输入量除以对应输入量计算。输出均速为完整记录中新增输出量除以对应任务总秒数，包含等待和审批时间。成功率为完成数除以完成与失败数之和，不含手动停止。模型占比按已知
          Token 计算。
        </p>
      </details>
    </div>
  );
}
