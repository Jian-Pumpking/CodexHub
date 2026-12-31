import { useState, useEffect, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { preference } from "./profiles";
import { AppWindow, Plus, RefreshCw, Search, Settings2, X } from "lucide-react";
import {
  type Account,
  type Profile,
  quotaLevel,
  alternative,
  available,
  changed,
} from "./client";

export type Limits = { warning: number; critical: number };
export function loadLimits(): Limits {
  try {
    const { warning, critical } = JSON.parse(localStorage.hubLimits);
    if (
      Number.isInteger(warning) &&
      Number.isInteger(critical) &&
      warning <= 100 &&
      warning > critical &&
      critical >= 1
    )
      return { warning, critical };
  } catch {}
  return { warning: 30, critical: 10 };
}
export function ProfileFields({
  edit,
  form,
  disabled,
}: {
  edit: Profile;
  form: (p: Profile) => void;
  disabled: boolean;
}) {
  return (
    <div className="profileFields">
      {(["group", "tags", "note"] as const).map((field, i) => (
        <div key={field}>
          <label htmlFor={field}>{["分组", "标签", "备注"][i]}</label>
          <input
            id={field}
            disabled={disabled}
            maxLength={[20, 64, 120][i]}
            value={edit[field] || ""}
            placeholder={
              [
                "例如：工作",
                "空格或逗号分隔",
                "仅保存在本机，请勿填写密码或密钥",
              ][i]
            }
            onChange={(e) => form({ ...edit, [field]: e.target.value })}
          />
        </div>
      ))}
    </div>
  );
}
export function Countdown({ seconds }: { seconds?: number }) {
  const [now, set] = useState(Date.now);
  useEffect(() => {
    if (!seconds) return;
    const timer = setInterval(() => set(Date.now()), 30000);
    return () => clearInterval(timer);
  }, [seconds]);
  if (!seconds) return null;
  const mins = Math.ceil((seconds * 1000 - now) / 60000);
  return (
    <span title={new Date(seconds * 1000).toLocaleString("zh-CN")}>
      {mins <= 0
        ? "等待额度确认"
        : "约 " +
          (mins >= 1440 ? Math.floor(mins / 1440) + " 天 " : "") +
          (mins >= 60 ? Math.floor((mins % 1440) / 60) + " 小时 " : "") +
          (mins % 60) +
          " 分钟后重置"}
    </span>
  );
}
export function QuotaNotice({
  account: a,
  limits,
  enter,
  relayHint,
}: {
  account: Account;
  limits: Limits;
  enter: (v: Account) => void;
  relayHint?: string;
}) {
  const level = quotaLevel(a, limits.warning, limits.critical);
  const other = a.quotaBlocked ? alternative(a) : undefined;
  if (!a.ready || (!level && !a.recovered)) return null;
  return (
    <div className={"quotaNotice " + level} role="status">
      {a.quotaBlocked ? (
        <>
          <strong>额度已用完</strong>
          <Countdown seconds={a.usage.resetAt} />
          {relayHint ? (
            <span>{relayHint}</span>
          ) : other ? (
            <button onClick={() => enter(other)}>
              切换到 {other.profile.name} · {other.quota}%
            </button>
          ) : (
            <span>暂无空闲账号</span>
          )}
          <button disabled={a.quotaChecking} onClick={() => a.refreshQuota()}>
            {a.quotaChecking ? "查询中" : "刷新额度"}
          </button>
        </>
      ) : (
        <>
          <span>
            {!level && a.recovered
              ? "额度已恢复"
              : level === "critical"
                ? "额度即将耗尽"
                : "额度偏低"}{" "}
            · 剩余 {a.quota}%
          </span>
          {!level && a.recovered && (
            <button
              title="关闭恢复提醒"
              onClick={() => {
                a.recovered = false;
                changed();
              }}
            >
              <X />
            </button>
          )}
        </>
      )}
    </div>
  );
}
function NativeRow({
  account: v,
  running,
  refresh,
}: {
  account: Account;
  running: boolean | undefined;
  refresh: () => void;
}) {
  const locked = !!v.team || v.nativeOpening || v.nativeAction || !v.ready;
  async function control(action: "focus" | "close" | "restart") {
    if (
      action !== "focus" &&
      !confirm(
        "确定" +
          (action === "restart" ? "重启" : "关闭") +
          "「" +
          v.profile.name +
          "」的原生窗口？请先保存内容并确认原生任务已结束。",
      )
    )
      return;
    await v.controlNative(action);
    refresh();
  }
  return (
    <>
      <div className="nativeRow">
        <AppWindow />
        <span>
          原生窗口 ·{" "}
          {running === undefined
            ? "状态未知"
            : running
              ? "托管进程运行中"
              : v.nativeRequested
                ? "未跟踪到进程"
                : "未托管"}
        </span>
        {running ? (
          <>
            <button disabled={locked} onClick={() => control("focus")}>
              切换窗口
            </button>
            <button
              disabled={locked || v.busy || !!v.approval.length}
              onClick={() => control("restart")}
            >
              重启
            </button>
            <button
              disabled={locked || v.busy || !!v.approval.length}
              onClick={() => control("close")}
            >
              关闭
            </button>
          </>
        ) : (
          <button
            disabled={!!v.nativeWindowBlock}
            title={
              v.nativeWindowBlock || "只启动此账号的原生窗口，返回后将复核会话"
            }
            onClick={async () => {
              await v.openNative(true);
              refresh();
            }}
          >
            {v.nativeOpening ? "启动中…" : "启动原生窗口"}
          </button>
        )}
      </div>
      {v.nativeHint && !v.nativeIssue && (
        <small role="status">{v.nativeHint}</small>
      )}
      {v.nativeIssue && (
        <small className="issue" role="alert">
          {v.nativeIssue}
        </small>
      )}
    </>
  );
}
export function AccountCenter({
  all,
  limits,
  setLimits,
  add,
  card,
}: {
  all: Account[];
  limits: Limits;
  setLimits: (v: Limits) => void;
  add: () => void;
  card: (v: Account, i: number) => ReactNode;
}) {
  const [query, search] = useState(""),
    [group, filter] = useState(""),
    [state, setState] = useState("全部"),
    [sort, setSort] = useState("默认顺序"),
    [settings, toggle] = useState(false);
  const [warning, warn] = useState(String(limits.warning)),
    [critical, urgent] = useState(String(limits.critical));
  const [running, setRunning] = useState<string[]>();
  const [revision, recheck] = useState(0);
  useEffect(() => {
    let live = true;
    let pending = false;
    const check = () => {
      if (document.hidden || pending) return;
      pending = true;
      return invoke<string[]>("native_status")
        .then((keys) => {
          if (live) setRunning(keys);
        })
        .catch(() => {
          if (live) setRunning(undefined);
        })
        .finally(() => {
          pending = false;
        });
    };
    void check();
    document.addEventListener("visibilitychange", check);
    const timer = setInterval(check, 3000);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", check);
      clearInterval(timer);
    };
  }, [revision]);
  const groups = [...new Set(all.map((v) => v.profile.group).filter(Boolean))];
  const states: Record<string, (v: Account) => boolean> = {
    全部: () => true,
    可用: available,
    任务中: (v) => !!v.turn,
    额度提醒: (v) => !!quotaLevel(v, limits.warning, limits.critical),
    离线: (v) => !v.ready && !v.busy,
  };
  const shown = all.filter(
    (v) =>
      states[state](v) &&
      (!group || group === v.profile.group) &&
      [v.profile.name, v.profile.group, v.profile.tags, v.profile.note, v.email]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const online = all.filter((v) => v.ready);
  if (sort !== "默认顺序")
    shown.sort((a, b) => {
      const score = (v: Account) =>
        v.ready && !v.quotaError && !v.usage.partial && v.quota !== undefined
          ? sort === "剩余额度从高到低"
            ? -v.quota
            : v.quota
          : Infinity;
      return score(a) - score(b);
    });
  const valid =
    Number.isInteger(+warning) &&
    Number.isInteger(+critical) &&
    +warning <= 100 &&
    +warning > +critical &&
    +critical >= 1;
  return (
    <div className="center">
      <div className="centerTools">
        <label className="search">
          <Search />
          <input
            aria-label="搜索账号"
            placeholder="搜索账号、标签或备注"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <select
          aria-label="筛选分组"
          value={group}
          onChange={(e) => filter(e.target.value)}
        >
          <option value="">全部分组</option>
          {groups.map((g) => (
            <option key={g}>{g}</option>
          ))}
        </select>
        <button aria-expanded={settings} onClick={() => toggle(!settings)}>
          <Settings2 />
          预警
        </button>
        <button className="primary" onClick={add}>
          <Plus />
          添加账号
        </button>
      </div>
      {settings && (
        <div className="limitSettings">
          <label>
            低额度 ≤{" "}
            <input
              type="number"
              min="2"
              max="100"
              value={warning}
              onChange={(e) => warn(e.target.value)}
            />
            %
          </label>
          <label>
            紧急 ≤{" "}
            <input
              type="number"
              min="1"
              max="99"
              value={critical}
              onChange={(e) => urgent(e.target.value)}
            />
            %
          </label>
          <button
            disabled={!valid}
            onClick={() => {
              const next = { warning: +warning, critical: +critical };
              try {
                localStorage.hubLimits = JSON.stringify(next);
              } catch {
                alert("本机存储不可用，阈值仅在本次窗口生效。");
              }
              setLimits(next);
              toggle(false);
            }}
          >
            保存阈值
          </button>
          {!valid && (
            <small>请输入 1 至 100 的整数，低额度阈值须高于紧急阈值。</small>
          )}
        </div>
      )}
      <div className="centerSummary">
        在线 {online.length}/{all.length}
        {Object.entries(states).map(([name, match]) => (
          <button
            key={name}
            aria-pressed={state === name}
            onClick={() => setState(name)}
          >
            {name} {all.filter(match).length}
          </button>
        ))}
        <select
          aria-label="账号排序"
          value={sort}
          onChange={(e) => setSort(e.target.value)}
        >
          <option>默认顺序</option>
          <option>剩余额度从高到低</option>
          <option>剩余额度从低到高</option>
        </select>
        <button
          disabled={!online.some((v) => !v.quotaChecking)}
          onClick={() => online.forEach((v) => void v.refreshQuota())}
        >
          <RefreshCw />
          刷新全部
        </button>
      </div>
      {shown.map((v) => {
        const level = quotaLevel(v, limits.warning, limits.critical);
        return (
          <section className={"accountBlock " + level} key={v.key}>
            {card(v, all.indexOf(v))}
            {v.ready && !!v.lastQuotaSuccess && (
              <small className="quotaTime">
                {v.usage.partial
                  ? "部分周期未更新 · 查询于"
                  : v.quotaError
                    ? "上次成功查询"
                    : "额度查询于"}{" "}
                {new Date(v.lastQuotaSuccess).toLocaleString("zh-CN", {
                  hour12: false,
                })}
              </small>
            )}
            {(v.profile.group || v.profile.tags || v.profile.note) && (
              <div className="meta">
                {v.profile.group && <b>{v.profile.group}</b>}
                {v.profile.tags
                  ?.split(" ")
                  .filter(Boolean)
                  .map((tag) => (
                    <span key={tag}>#{tag}</span>
                  ))}
                {v.profile.note && <div>{v.profile.note}</div>}
              </div>
            )}
            {level && (
              <div className={"quotaNotice " + level}>
                {level === "empty"
                  ? "额度已用完"
                  : level === "critical"
                    ? "额度即将耗尽"
                    : "额度偏低"}
                <Countdown seconds={v.usage.resetAt} />
              </div>
            )}
            <NativeRow
              account={v}
              running={running?.includes(v.key)}
              refresh={() => recheck((n) => n + 1)}
            />
          </section>
        );
      })}
      {!shown.length && (
        <p>
          没有匹配的账号。
          <button
            onClick={() => {
              filter("");
              search("");
              setState("全部");
            }}
          >
            清除筛选
          </button>
        </p>
      )}
      <NotificationToggle />
      <small className="centerHelp">
        仅管理本次由 Hub
        启动且可确认归属的进程。未托管时，原生客户端仍可能在运行。请先连接对应账号再操作。切换账号不会迁移或重发任务。
      </small>
    </div>
  );
}

export function NotificationToggle() {
  return (
    <button
      className="localDraftOption"
      onClick={async () => {
        try {
          const enable = preference("hubNotify") !== "yes";
          if (
            enable &&
            (typeof Notification === "undefined" ||
              (await Notification.requestPermission()) !== "granted")
          ) {
            alert("系统未允许通知，仍会尝试通过任务栏提醒。");
            return;
          }
          localStorage.setItem("hubNotify", enable ? "yes" : "no");
          changed();
        } catch {
          alert("无法设置系统通知，请检查系统权限与本机存储。");
        }
      }}
    >
      {preference("hubNotify") === "yes" ? "关闭" : "开启"}
      后台任务完成与失败通知
    </button>
  );
}
