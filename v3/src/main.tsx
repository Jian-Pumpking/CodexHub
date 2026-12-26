import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import {
  memo,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useState,
  useRef,
  useLayoutEffect,
} from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import {
  ArrowUp,
  ArrowDown,
  Blend,
  Square,
  ChevronDown,
  ChevronRight,
  CircleUserRound,
  FolderOpen,
  FolderPlus,
  Plus,
  Search,
  RefreshCw,
  ShieldCheck,
  Cpu,
  GitFork,
  AppWindow,
  FileClock,
  Copy,
  Moon,
  Sun,
  X,
  LogOut,
  LogIn,
  ExternalLink,
  Plug,
  FileDiff,
  PanelsTopLeft,
  Bug,
  ListChecks,
  PanelLeft,
  Pencil,
  Check,
  Trash2,
  MessagesSquare,
  LoaderCircle,
} from "lucide-react";
import {
  Account,
  BrowserLogin,
  importProfile,
  accounts,
  base,
  changed,
  pick,
  sameProject,
  relatedEntry,
  title,
  updates,
  type Entry,
  type Profile,
  type Message,
  profileInfo,
  quotaLevel,
} from "./client";
import {
  AccountCenter,
  ProfileFields,
  QuotaNotice,
  loadLimits,
} from "./AccountCenter";
import {
  Elapsed,
  Metrics,
  TaskPanel,
  UsageDetails,
  status,
} from "./MonitorPanel";
import "./style.css";
import "./center.css";

import { loadProfiles, storeProfiles, ownerHash, preference } from "./profiles";
const config = loadProfiles();
function setPreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    config.warning = "本机存储不可用，本次偏好设置可能无法保留。";
    changed();
  }
}
function flushDrafts() {
  let ok = true;
  for (const v of accounts.values()) if (!v.saveDrafts()) ok = false;
  return ok;
}
function DraftStatus({ account: v }: { account: Account }) {
  if (!v.profile.saveDrafts) return null;
  return (
    <div className="draftStatus">
      {v.draftError && (
        <div role="alert">
          {v.draftError}
          <button
            onClick={() => {
              v.saveDrafts();
              changed();
            }}
          >
            重试保存
          </button>
        </div>
      )}
      {v.draftNotice && <div>{v.draftNotice}</div>}
      {v.draftCopies.length > 0 && (
        <details>
          <summary>本机其他窗口的草稿 · {v.draftCopies.length} 份</summary>
          <p>这些版本不会自动覆盖当前输入。请核对内容和任务状态。</p>
          {v.draftCopies.map((item) => (
            <section key={item.key}>
              <b>
                {base(item.row.dir) || "未选项目"} ·{" "}
                {item.row.id?.slice(-6) || "新会话"} ·{" "}
                {new Date(item.at).toLocaleString("zh-CN")}
              </b>
              {item.row.submitted && (
                <>
                  <div>任务结果未确认，请先核对原会话</div>
                  <pre>{item.row.submitted}</pre>
                </>
              )}
              {item.row.draft && <pre>{item.row.draft}</pre>}
              <button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(
                      item.row.draft || item.row.submitted!,
                    );
                  } catch {
                    alert("请手动选中内容复制。");
                  }
                }}
              >
                复制{item.row.draft ? "草稿" : "提问"}
              </button>
              <button
                onClick={() => {
                  if (confirm("仅删除此本机副本？其他窗口仍可能正在编辑。"))
                    v.discardCopy(item);
                }}
              >
                删除副本
              </button>
            </section>
          ))}
        </details>
      )}
    </div>
  );
}
const profiles = config.rows;
function save() {
  try {
    storeProfiles(
      localStorage,
      [...accounts.values()].map((a) => a.profile),
    );
  } catch {
    config.warning =
      "账号配置保存失败，请检查本机存储空间。重启后可能需要重新核对身份。";
    changed();
  }
}
for (const p of profiles) accounts.set(p.key, new Account(p, save));
const colors = ["#6854db", "#148673", "#c16536", "#456fbb", "#bb578f"];
const letter = (a: Account) =>
  String.fromCharCode(65 + [...accounts.keys()].indexOf(a.key));
function Logo() {
  return (
    <svg width="42" height="42" viewBox="0 0 42 42" fill="none">
      <rect width="42" height="42" rx="13" fill="#6751dc" />
      <path d="M22 8 9 15v13l7 4V19l13-7z" fill="white" />
      <path d="M20 34l13-7V14l-7-4v13l-13 7z" fill="#c6beff" />
    </svg>
  );
}
const ReplyMarkdown = lazy(() =>
  import("./ReplyMarkdown").catch(() => ({
    default: ({ text }: { text: string }) => <>{text}</>,
  })),
);
const Bubble = memo(function Bubble(
  m: Message & { restore: (text: string) => void; disabled: boolean },
) {
  const [copied, set] = useState(false);
  return (
    <article className={m.role}>
      {m.role === "assistant" && (
        <b>
          <Logo />
          Codex
        </b>
      )}
      <section className={m.streaming ? "streaming" : undefined}>
        {m.role === "assistant" && !m.streaming ? (
          <Suspense fallback={m.text}>
            <ReplyMarkdown text={m.text} />
          </Suspense>
        ) : (
          m.text
        )}
      </section>
      {m.failure && (
        <div className="failure" role="status">
          <span>{m.failure}</span>
          <button disabled={m.disabled} onClick={() => m.restore(m.text)}>
            重新编辑
          </button>
        </div>
      )}
      <button
        title="复制消息"
        onClick={async () => {
          await navigator.clipboard.writeText(m.text);
          set(true);
          setTimeout(() => set(false), 1600);
        }}
      >
        {copied ? <Check /> : <Copy />}
      </button>
    </article>
  );
});

function resetTime(seconds?: number) {
  if (!seconds || !Number.isFinite(seconds)) return "";
  return new Date(seconds * 1000).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function QuotaDetails({ account: v }: { account: Account }) {
  const known = v.quota !== undefined;
  return (
    <div className="quotaDetails">
      <div className="quotaSummary">
        <span>
          {v.plan || "ChatGPT"} ·{" "}
          {known
            ? "剩余 " + v.quota + "%"
            : v.quotaChecking
              ? "正在查询额度"
              : "暂无额度数据"}
        </span>
        <button
          title={"刷新" + v.profile.name + "的额度"}
          disabled={v.quotaChecking}
          onClick={() => void v.refreshQuota()}
        >
          <RefreshCw className={v.quotaChecking ? "spin" : ""} />
          刷新额度
        </button>
      </div>
      {v.usage.details.map((w, i) => (
        <div
          key={i}
          className={"quotaRow" + (w.remaining === 0 ? " depleted" : "")}
        >
          <span title={"更新于 " + resetTime(v.usage.freshness[i]?.at / 1000)}>
            {w.label}
            {v.usage.freshness[i]?.carried && " · 上次"}
          </span>
          <progress
            aria-label={w.label + "剩余额度"}
            value={w.remaining}
            max={100}
          />
          <strong>{w.remaining}%</strong>
          <small>
            {w.resetsAt ? resetTime(w.resetsAt) + " 重置" : "未提供重置时间"}
          </small>
        </div>
      ))}
      {v.usage.partial && (
        <small className="quotaHelp">
          查询未返回全部周期，标有“上次”的额度来自此前记录，暂不推荐此账号。
        </small>
      )}
      {(v.quotaBlocked || v.quotaError) && (
        <small role="status" className="quotaHelp">
          {v.quotaBlocked ? "暂不可发送新任务。" : ""}
          {v.quotaError}
        </small>
      )}
    </div>
  );
}

function watchQuotaResets() {
  const check = () => {
    const now = Date.now();
    for (const account of accounts.values()) {
      void account.checkQuotaReset(now);
      void account.pollQuota(now);
    }
  };
  const timer = window.setInterval(check, 15000);
  window.addEventListener("focus", check);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", check);
  };
}

// Leave both Codex processes alive. Only idle UI resources may be released.
function watchIdle() {
  let idle = false,
    lastActivity = Date.now();
  const setMode = (value: boolean) => {
    if (value === idle) return;
    idle = value;
    void invoke("memory_mode", { low: value }).catch(() => {});
  };
  const active = () => {
    lastActivity = Date.now();
    setMode(false);
  };
  const poll = () => {
    if (Date.now() - lastActivity < 120000) return;
    const clients = [...accounts.values()];
    for (const client of clients) client.releaseIdle();
    if (!document.hasFocus() || document.hidden)
      setMode(!clients.some((client) => client.busy || client.approval.length));
  };
  const wakeIfWorking = () => {
    if (idle && [...accounts.values()].some((client) => client.busy)) active();
  };
  const events = ["focus", "keydown", "pointerdown", "wheel", "pointermove"];
  events.forEach((name) =>
    window.addEventListener(name, active, { passive: true }),
  );
  updates.addEventListener("update", wakeIfWorking);
  const timer = window.setInterval(poll, 15000);
  return () => {
    window.clearInterval(timer);
    events.forEach((name) => window.removeEventListener(name, active));
    updates.removeEventListener("update", wakeIfWorking);
    setMode(false);
  };
}
const effortNames: Record<string, string> = {
  none: "无",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最大",
  ultra: "超高",
  persistent: "持续",
};
const effortName = (level: string) =>
  Object.hasOwn(effortNames, level) ? effortNames[level] : level;
function ModelPicker({ account: a }: { account: Account }) {
  const c = a.chat,
    model = a.activeModel,
    defaultModel = a.models.find((m) => m.isDefault);
  const implicit = c.id
    ? c.savedModel
      ? "沿用 · " + c.savedModel
      : "沿用会话"
    : "默认模型";
  const disabled = a.busy || a.modelsLoading;
  const stale = c.model && !model;
  return (
    <>
      <label
        className="models"
        title={
          c.model ||
          (c.id
            ? implicit
            : "跟随 Codex 配置" +
              (defaultModel ? " · 推荐 " + defaultModel.label : ""))
        }
      >
        <Cpu />
        <select
          aria-label="选择模型"
          value={c.model}
          disabled={disabled}
          onChange={(e) => a.selectModel(e.target.value)}
        >
          <option value="">{a.modelsLoading ? "加载模型…" : implicit}</option>
          {stale && (
            <option value={c.model} disabled>
              {c.model}（不可用）
            </option>
          )}
          {a.models.map((m) => (
            <option value={m.id} key={m.id}>
              {m.label}
              {m.isDefault ? " · 推荐" : ""}
            </option>
          ))}
        </select>
      </label>
      {model && model.efforts.length > 0 && (
        <label className="effort" title="推理强度">
          <select
            aria-label="推理强度"
            disabled={disabled}
            value={c.effort}
            onChange={(e) => a.selectEffort(e.target.value)}
          >
            {!c.model || !model.recommended ? (
              <option value="">
                {c.savedEffort
                  ? "沿用 · " + effortName(c.savedEffort)
                  : "默认强度"}
              </option>
            ) : null}
            {c.effort && !model.efforts.includes(c.effort) && (
              <option disabled value={c.effort}>
                不可用
              </option>
            )}
            {model.efforts.map((e) => (
              <option value={e} key={e}>
                {effortName(e)}
                {e === model.recommended ? " · 默认" : ""}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  );
}

function TraceDialog({ account }: { account: Account }) {
  const trace = account.trace;
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  async function exportFile() {
    setSaving(true);
    setMessage("");
    try {
      const saved = await invoke<boolean>("export_trace", {
        data: trace.export(),
      });
      setMessage(
        saved ? "已保存 JSON 日志，可将文件发回排查。" : "已取消导出。",
      );
    } catch (error) {
      setMessage(String(error));
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="loginForm">
      <strong>
        {account.profile.name} · {trace.count} 条事件
      </strong>
      <p>自动记录当前账号最近 500 条会话事件。复现后，等侧栏刷新再导出。</p>
      <p>
        包含时间、会话和轮次
        ID、接口名称、执行结果及相关记录的创建与更新时间。日志保存在本机，不含聊天正文、标题、项目路径、邮箱或登录凭据。
      </p>
      {trace.volatile && (
        <div role="alert" className="error">
          本机存储不可用，日志可能无法保存或清除。请在关闭窗口前导出。
        </div>
      )}
      <div className="tools">
        <button
          disabled={saving || !trace.count}
          onClick={() => {
            if (
              !confirm("清空当前账号的续聊日志？聊天历史和已导出的文件会保留。")
            )
              return;
            trace.clear();
            setMessage(
              trace.volatile
                ? "已清空内存中的日志。"
                : "已清空当前账号的日志。",
            );
          }}
        >
          清空日志
        </button>
        <div className="grow" />
        <button
          className="primary"
          disabled={saving || !trace.count}
          onClick={exportFile}
        >
          {saving ? "正在导出…" : "导出 JSON 日志"}
        </button>
      </div>
      {message && <p role="status">{message}</p>}
    </div>
  );
}

function App() {
  const [limits, setLimits] = useState(loadLimits);
  const [, update] = useState(0),
    [key, select] = useState(profiles[0].key);
  const a = accounts.get(key)!,
    c = a.chat,
    all = [...accounts.values()];
  const [dark, theme] = useState(preference("hubTheme") === "dark"),
    [glow, setGlow] = useState(preference("hubSurface") !== "plain"),
    [panel, show] = useState(true);
  const [modal, dialog] = useState(""),
    [edit, form] = useState<Profile>({ name: "", home: "", key: "" });
  const [login] = useState(() => new BrowserLogin());
  const [phase, setPhase] = useState<
    "idle" | "browser" | "cancel" | "import" | "disconnect"
  >("idle");
  const [problem, setProblem] = useState("");
  const [loginEmail, setLoginEmail] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const intent = useRef(0);
  const [collapsed, fold] = useState<string[]>([]),
    [jump, setJump] = useState(false);
  const [pages, setPages] = useState({ chat: c, count: 60 });
  const start = Math.max(
    0,
    c.messages.length - (pages.chat === c ? pages.count : 60),
  );
  const scrollAnchor = useRef<number | null>(null);
  const log = useRef<HTMLDivElement>(null),
    input = useRef<HTMLTextAreaElement>(null);
  const restore = useCallback(
    (text: string) => {
      if (a.busy || a.failedOpen || c.pendingCheck || a.chat !== c) return;
      if (
        c.draft &&
        c.draft !== text &&
        !confirm("用这条提问替换输入框中的草稿？")
      )
        return;
      c.draft = text;
      changed();
      input.current?.focus();
    },
    [a, c],
  );
  useEffect(watchIdle, []);
  useLayoutEffect(() => {
    if (scrollAnchor.current !== null && log.current)
      log.current.scrollTop = log.current.scrollHeight - scrollAnchor.current;
    scrollAnchor.current = null;
  }, [pages]);
  useEffect(watchQuotaResets, []);
  useEffect(() => {
    let timer: number | undefined;
    const render = () => {
      update((n) => n + 1);
      if (timer === undefined)
        timer = window.setTimeout(() => {
          timer = undefined;
          const wasFailed = [...accounts.values()].some((v) => !!v.draftError);
          if (!flushDrafts() || wasFailed) update((n) => n + 1);
        }, 400);
    };
    const win = getCurrentWindow();
    const finished = (event: Event) => {
      const { account, status } = (event as CustomEvent).detail;
      if (document.hasFocus() || status === "interrupted") return;
      void win
        .requestUserAttention(UserAttentionType.Informational)
        .catch(() => {});
      if (
        typeof Notification !== "undefined" &&
        Notification.permission === "granted" &&
        preference("hubNotify") === "yes"
      ) {
        try {
          new Notification(
            "Codex Hub · " + (status === "completed" ? "任务完成" : "任务失败"),
            { body: account.profile.name },
          );
        } catch {}
      }
    };
    updates.addEventListener("task-finished", finished);
    const onStorage = (e: StorageEvent) => {
      for (const v of accounts.values()) v.syncDrafts(e.key);
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("pagehide", flushDrafts);
    const unlisten = win.onCloseRequested(async (e) => {
      e.preventDefault();
      if (
        (login.active ||
          [...accounts.values()].some((v) => v.busy || v.dirty)) &&
        !confirm("退出会中断登录或任务。未启用本机保存的草稿将清除，确定退出？")
      )
        return;
      if (!flushDrafts() && !confirm("草稿保存失败，仍要退出吗？")) {
        render();
        return;
      }
      await Promise.allSettled([
        login.cancel(),
        ...[...accounts.values()].map((v) => v.close()),
      ]);
      await win.destroy();
    });
    updates.addEventListener("update", render);
    return () => {
      updates.removeEventListener("update", render);
      clearTimeout(timer);
      updates.removeEventListener("task-finished", finished);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pagehide", flushDrafts);
      void unlisten.then((fn) => fn());
    };
  }, []);
  useEffect(() => {
    a.unread = false;
  }, [a, a.unread]);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
    setJump(false);
  }, [a, c, c.messages]);
  useEffect(() => {
    if (!jump && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [c.messages.length, c.messages.at(-1)?.text]);
  useLayoutEffect(() => {
    const el = log.current;
    if (jump || !el) return;
    // Expanding a plan or receiving an approval changes the reading area
    // without necessarily adding a message. Follow only when at the end.
    const resize = new ResizeObserver(() => {
      el.scrollTop = el.scrollHeight;
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, [jump]);
  useEffect(() => {
    if (input.current) {
      input.current.style.height = "auto";
      input.current.style.height = input.current.scrollHeight + "px";
    }
  }, [c, c.draft, a.ready]);
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
      if (modal || !e.ctrlKey) return;
      if (e.key === "Tab") {
        e.preventDefault();
        intent.current++;
        select(all[(all.indexOf(a) + 1) % all.length].key);
      }
      if (e.key === "o" && a.ready) {
        e.preventDefault();
        void choose();
      }
      if (e.key === "n") {
        e.preventDefault();
        a.fresh(c.dir);
      }
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  });
  const groups = new Map<string, Entry[]>();
  for (const t of a.list) {
    if (
      !(title(t) + " " + t.cwd).toLowerCase().includes(a.search.toLowerCase())
    )
      continue;
    if (!groups.has(t.cwd)) groups.set(t.cwd, []);
    groups.get(t.cwd)!.push(t);
  }
  async function choose() {
    if (a.busy || a.failedOpen) return;
    const dir = await pick();
    if (!dir || !a.ready || a.busy || a.chat !== c) return;
    if (
      c.id &&
      !sameProject(dir, c.dir) &&
      !confirm("切换到其他项目会进入新会话，原会话和草稿将保留。确定切换？")
    )
      return;
    // Commit the new project's controlled input before focus or typing can
    // reach the previous conversation after the asynchronous folder picker.
    flushSync(() => a.fresh(dir, true));
    input.current?.focus();
  }
  const editing = accounts.get(edit.key);
  const pending = phase !== "idle";
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
  function overview() {
    intent.current++;
    dialog("账号管理");
  }
  function manage(v?: Account, signIn = false) {
    setLoginEmail("");
    intent.current++;
    login.reset();
    setProblem("");
    setAdvanced(false);
    form(v ? { ...v.profile } : { name: "", home: "", key: "" });
    dialog(signIn ? "登录账号" : v ? "账号设置" : "添加账号");
  }
  function dismiss() {
    if (pending) return;
    intent.current++;
    dialog("");
  }
  async function enter(v: Account) {
    const seq = ++intent.current;
    select(v.key);
    dialog("");
    if (v.ready || v.busy) return;
    if (!v.needsLogin) await v.connect();
    if (seq === intent.current && v.needsLogin && accounts.has(v.key))
      manage(v, true);
  }
  async function startLogin() {
    if (pending || !edit.name.trim() || editing?.busy) return;
    setProblem("");
    try {
      if (editing?.profile.ownerHash) {
        setPhase("disconnect");
        if (
          (await ownerHash(editing.profile, loginEmail)) !==
          editing.profile.ownerHash
        )
          throw Error(
            "邮箱与绑定身份不符，未启动授权。请使用原邮箱或添加新账号。",
          );
        const managed = await invoke<string[]>("native_status");
        if (managed.includes(editing.key))
          throw Error("请先关闭此账号的托管原生窗口，再重新授权。");
        if (editing.busy) throw Error("账号正在执行任务，请稍后重试。");
      }
      if (editing?.ready) {
        setPhase("disconnect");
        await editing.close();
      }
      setPhase("browser");
      const account = await login.run(edit.name, editing);
      if (!editing) Object.assign(account.profile, profileInfo(edit));
      save();
      select(account.key);
      dialog("");
      void account.connect();
    } catch (e) {
      setProblem(message(e));
    } finally {
      setPhase("idle");
    }
  }
  async function cancelLogin() {
    if (phase !== "browser") return;
    setPhase("cancel");
    try {
      await login.cancel();
    } catch {
      setProblem("取消请求未送达，请等待登录超时。");
    }
  }
  async function apply() {
    if (pending || !edit.name.trim()) return;
    if (editing) {
      Object.assign(editing.profile, profileInfo(edit));
      save();
      dialog("");
      return;
    }
    if (!edit.home) return;
    setPhase("import");
    setProblem("");
    try {
      const account = await importProfile(edit.name, edit.home);
      account.persist = save;
      Object.assign(account.profile, profileInfo(edit));
      save();
      void enter(account);
    } catch (e) {
      setProblem(message(e));
    } finally {
      setPhase("idle");
    }
  }
  function remove() {
    const v = accounts.get(edit.key)!;
    if (v.busy || v.nativeAction || v.nativeOpening || accounts.size === 1)
      return;
    if (!confirm("移除账号并清除该标签草稿？本地 Codex 文件将保留。")) return;
    try {
      if (v.profile.saveDrafts) v.clearDrafts();
    } catch {
      setProblem("无法清除本机草稿，请检查存储。");
      return;
    }
    void v.close();
    v.trace.clear();
    accounts.delete(v.key);
    save();
    if (v === a) select([...accounts.keys()][0]);
    dialog("");
  }
  const approval = a.approval[0];
  const waiting = all.reduce((n, v) => n + v.approval.length, 0);
  const running = all.filter((v) => v.turn).length;
  return (
    <main
      className={[
        dark ? "dark" : "",
        glow ? "glow" : "plain",
        all.indexOf(a) % 2 === 1 ? "jade" : "",
      ].join(" ")}
    >
      <div className="brandBar" inert={!!modal}>
        <Logo />
        <strong>Codex Hub</strong>
        <span className="alpha">Alpha 18</span>
        <div className="grow" />
        <button
          title="查看并导出当前账号的续聊日志"
          onClick={() => {
            intent.current++;
            dialog("续聊日志");
          }}
        >
          <FileClock />
          续聊日志
        </button>
        <button
          className={"overviewButton" + (waiting ? " attention" : "")}
          onClick={overview}
          title="账号管理"
        >
          <CircleUserRound />
          账号管理 · {all.filter((v) => v.ready).length} 个在线
          {running > 0 && " · " + running + " 个任务"}
          {waiting > 0 && " · " + waiting + " 项待审批"}
        </button>
        <button
          className="surfaceSwitch"
          aria-pressed={glow}
          title={glow ? "切换到轻量主题" : "切换到柔光主题"}
          onClick={() => {
            setPreference("hubSurface", glow ? "plain" : "glow");
            setGlow(!glow);
          }}
        >
          <Blend />
          {glow ? "柔光主题" : "轻量主题"}
        </button>
        <button
          title={dark ? "切换到浅色" : "切换到深色"}
          onClick={() => {
            setPreference("hubTheme", dark ? "light" : "dark");
            theme(!dark);
          }}
        >
          {dark ? <Sun /> : <Moon />}
        </button>
      </div>
      {!panel && (
        <nav inert={!!modal}>
          {all.map((v, i) => (
            <button
              key={v.key}
              className={"avatar " + (a === v ? "picked" : "")}
              style={{ background: colors[i % colors.length] }}
              title={
                v.profile.name +
                " · " +
                status(v) +
                (v.ready && v.quota !== undefined
                  ? " · 剩余 " + v.quota + "%"
                  : "")
              }
              onClick={() => {
                v.unread = false;
                void enter(v);
              }}
            >
              {letter(v)}
              <i
                className={
                  v.approval.length || (v.ready && v.quotaBlocked)
                    ? "warn"
                    : v.busy
                      ? "busy"
                      : v.ready
                        ? "online"
                        : ""
                }
              />
              {v.unread && a !== v && <em />}
            </button>
          ))}
          <button title="添加账号" onClick={() => manage()}>
            <Plus />
          </button>
        </nav>
      )}
      {panel && (
        <aside inert={!!modal}>
          <div className="label accountsTitle">
            账号与任务
            <button title="添加账号" onClick={() => manage()}>
              <Plus />
            </button>
          </div>
          <div className="profiles" role="group" aria-label="切换账号">
            {all.map((v, i) => {
              const alert =
                v.approval.length > 0 ||
                (v.ready &&
                  (v.quotaBlocked || v.chat.task?.outcome === "failed"));
              return (
                <button
                  key={v.key}
                  className={"profile" + (i % 2 ? " jade" : " indigo")}
                  aria-pressed={a === v}
                  title={[v.profile.name, v.email, v.turn && v.chat.name]
                    .filter(Boolean)
                    .join(" · ")}
                  onClick={() => void enter(v)}
                >
                  <b
                    className="avatar"
                    style={{ background: colors[i % colors.length] }}
                  >
                    {letter(v)}
                    {v.unread && a !== v && <em />}
                  </b>
                  <span className="profileName">
                    <strong>{v.profile.name}</strong>
                    {a === v && <Check />}
                  </span>
                  <small
                    className={
                      "profileQuota " +
                      quotaLevel(v, limits.warning, limits.critical)
                    }
                  >
                    {!v.ready
                      ? v.email || (v.needsLogin ? "点击登录" : "点击连接")
                      : v.quota !== undefined
                        ? (v.recovered &&
                          !quotaLevel(v, limits.warning, limits.critical)
                            ? "额度已恢复 "
                            : quotaLevel(v, limits.warning, limits.critical)
                              ? "额度提醒 "
                              : "额度剩余 ") +
                          v.quota +
                          "%"
                        : v.quotaChecking
                          ? "查询额度…"
                          : v.plan || "暂无额度"}
                  </small>
                  <span
                    className={
                      "taskState " +
                      (alert
                        ? "attention"
                        : v.busy
                          ? "working"
                          : v.ready
                            ? "connected"
                            : "")
                    }
                  >
                    <i />
                    <span>{status(v)}</span>
                    {v.ready && v.chat.task && (!v.busy || v.turn) && (
                      <>
                        {" "}
                        · <Elapsed task={v.chat.task} />
                      </>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
          {a.ready && (
            <div className="quota">
              <button
                className="quotaOpen"
                onClick={overview}
                title="查看所有账号的额度与重置时间"
              >
                <span>{a.email || a.plan || "ChatGPT"}</span>
                额度详情
                <ChevronDown />
              </button>
              <button
                title="刷新额度"
                aria-label="刷新额度"
                disabled={a.quotaChecking}
                onClick={() => a.refreshQuota()}
              >
                <RefreshCw className={a.quotaChecking ? "spin" : ""} />
              </button>
            </div>
          )}
          <button
            className="new"
            disabled={!a.ready || a.busy}
            onClick={() => {
              a.fresh(c.dir);
              input.current?.focus();
            }}
          >
            <Plus />
            新会话<kbd>Ctrl N</kbd>
          </button>
          {a.ready && a.hasUnassignedDraft && (
            <button
              disabled={a.busy}
              onClick={() => {
                a.fresh("");
                input.current?.focus();
              }}
            >
              <Pencil />
              恢复未选项目的草稿
            </button>
          )}
          <label className="search">
            <Search />
            <input
              placeholder="搜索会话或项目"
              value={a.search}
              onChange={(e) => {
                a.search = e.target.value;
                changed();
              }}
            />
          </label>
          <div className="label">
            项目与会话
            <button
              title="重新同步全部已加载的会话页"
              disabled={!a.ready || a.loading}
              onClick={() => a.refresh()}
            >
              <RefreshCw className={a.loading ? "spin" : ""} />
            </button>
          </div>
          <div className="tree">
            {a.ready &&
              a.unlistedDrafts.map((draft) => (
                <button
                  key={draft.id || draft.dir}
                  title={draft.dir}
                  className="thread"
                  disabled={a.busy}
                  onClick={() => {
                    a.restoreDraft(draft);
                    input.current?.focus();
                  }}
                >
                  <Pencil />
                  <span>
                    {draft.pendingCheck ? "待核对" : "草稿"} · {base(draft.dir)}{" "}
                    · {draft.draft.slice(0, 28)}
                  </span>
                </button>
              ))}
            {[...groups].map(([dir, items]) => (
              <div key={dir}>
                <div className="folder">
                  <button
                    title={dir}
                    onClick={() =>
                      fold(
                        collapsed.includes(dir)
                          ? collapsed.filter((d) => d !== dir)
                          : [...collapsed, dir],
                      )
                    }
                  >
                    {collapsed.includes(dir) ? (
                      <ChevronRight />
                    ) : (
                      <ChevronDown />
                    )}
                    <FolderOpen />
                    <strong>{base(dir) || "无目录"}</strong>
                  </button>
                  <button
                    title="在该项目新建"
                    disabled={a.busy}
                    onClick={() => a.fresh(dir)}
                  >
                    <Plus />
                  </button>
                </div>
                {!collapsed.includes(dir) &&
                  items.map((t) => (
                    <button
                      key={t.id}
                      disabled={a.busy || a.nativeOpening}
                      title={title(t)}
                      className={"thread " + (t.id === c.id ? "active" : "")}
                      onClick={() => a.open(t)}
                    >
                      <span>
                        {a.cache.get(t.id)?.draft ? "✎ " : ""}
                        {title(t)}
                      </span>
                      <small>
                        {new Date(t.updatedAt * 1000).toLocaleDateString(
                          "zh-CN",
                          { month: "numeric", day: "numeric" },
                        )}
                      </small>
                    </button>
                  ))}
              </div>
            ))}
            {!groups.size && (
              <div className="empty">
                <MessagesSquare />
                {a.loading
                  ? "正在读取会话"
                  : !a.ready
                    ? "连接后显示项目与历史"
                    : a.search
                      ? "未找到匹配的会话"
                      : "暂无会话"}
              </div>
            )}
            {a.cursor && (
              <button disabled={a.loading} onClick={() => a.refresh(true)}>
                加载更多
              </button>
            )}
          </div>
          <button disabled={!a.ready || a.busy} onClick={choose}>
            <FolderPlus />
            打开项目<kbd>Ctrl O</kbd>
          </button>
        </aside>
      )}
      <div className="workspace" inert={!!modal}>
        <header>
          <button title="侧栏" onClick={() => show(!panel)}>
            <PanelLeft />
          </button>
          <span title={c.dir}>{base(c.dir) || "Codex Hub"}</span>
          <ChevronRight />
          <strong>{c.name}</strong>
          <div className="grow" />
          {c.diff && (
            <button onClick={() => dialog("本轮改动")}>
              <FileDiff />
              查看改动
            </button>
          )}
          <button
            className="nativeButton"
            disabled={
              !a.ready ||
              !!a.failedOpen ||
              !!c.pendingCheck ||
              a.nativeOpening ||
              a.nativeAction ||
              (a.busy && !a.turn)
            }
            title={
              !a.ready
                ? "请先连接账号"
                : a.busy
                  ? "任务进行中，仅打开原生窗口"
                  : "使用当前账号打开原生 Codex 窗口，可在其中使用 Dot"
            }
            onClick={() => void a.openNative()}
          >
            {a.nativeOpening ? (
              <LoaderCircle className="spin" />
            ) : (
              <AppWindow />
            )}{" "}
            原生窗口
          </button>
          {!panel && (
            <button onClick={overview}>
              <i className={a.ready ? "online" : ""} />
              <span>
                {a.profile.name} · {status(a)}
              </span>
            </button>
          )}
        </header>
        {a.nativeThread !== null &&
          (!a.nativeThread || c.id === a.nativeThread) && (
            <div className="notice" role="status">
              <span>
                已请求打开原生窗口，请核对账号。
                {a.nativeThread
                  ? "请勿在两边同时发送，返回后可刷新会话。"
                  : "如需使用 Dot，请在原生窗口操作。"}
              </span>
              {a.nativeThread && (
                <button
                  disabled={a.busy}
                  onClick={() => void a.reloadCurrent()}
                >
                  刷新会话
                </button>
              )}
              <button
                aria-label="关闭原生窗口提示"
                onClick={() => {
                  a.nativeThread = null;
                  changed();
                }}
              >
                <X />
              </button>
            </div>
          )}
        {config.warning && (
          <div className="targetWarning" role="alert">
            <div>{config.warning}</div>
            <button
              onClick={() => {
                config.warning = "";
                changed();
              }}
            >
              知道了
            </button>
          </div>
        )}
        {c.pendingCheck && a.ready && !a.failedOpen && (
          <div className="targetWarning" role="alert">
            <div>
              <strong>
                任务状态待确认 · {c.id.slice(-6)}
                {c.pendingCheck.turnId
                  ? " / " + c.pendingCheck.turnId.slice(-6)
                  : ""}
              </strong>
              <span>{c.pendingCheck.note}</span>
            </div>
            <button
              disabled={c.pendingCheck.checking}
              onClick={() => void a.checkSubmission()}
            >
              核对状态
            </button>
            {c.pendingCheck.idle && (
              <button
                disabled={!!a.approval.length}
                onClick={() => {
                  if (
                    confirm(
                      "将重新核对原任务。已完成的提问不会再次填入输入框，其他草稿会保留。",
                    )
                  )
                    void a.reviewSubmission();
                }}
              >
                查看历史并解除暂停
              </button>
            )}
          </div>
        )}
        {a.failedOpen && a.ready && !a.busy && (
          <div className="targetWarning" role="alert">
            <div>
              <strong>
                未打开「{title(a.failedOpen)}」 · {a.failedOpen.id.slice(-6)}
              </strong>
              <span>
                {a.error.startsWith("打开会话失败。")
                  ? a.error.slice(7)
                  : "下方仍是之前的会话。"}{" "}
                已暂停发送。
              </span>
            </div>
            <button
              disabled={a.busy || a.nativeOpening}
              onClick={() => void a.open(a.failedOpen!)}
            >
              重新打开
            </button>
            <button
              disabled={a.busy}
              onClick={() => a.fresh(a.failedOpen!.cwd || "")}
            >
              新建会话
            </button>
          </div>
        )}
        {!(a.ready && a.failedOpen && a.error.startsWith("打开会话失败。")) &&
          (a.error || c.sendError) && (
            <div className="error">
              {a.error || c.sendError}
              {!a.ready && !a.busy && (
                <button onClick={() => void enter(a)}>
                  {a.needsLogin ? "登录账号" : "重新连接"}
                </button>
              )}
              <button
                onClick={() => {
                  if (a.error) a.error = "";
                  else c.sendError = "";
                  changed();
                }}
              >
                <X />
              </button>
            </div>
          )}
        <div
          className="log"
          ref={log}
          onScroll={(e) => {
            const el = e.currentTarget;
            setJump(el.scrollHeight - el.scrollTop - el.clientHeight > 90);
          }}
        >
          {!c.messages.length ? (
            <div className="welcome">
              <Logo />
              <h1>{a.ready ? "今天想完成什么？" : "欢迎使用 Codex Hub"}</h1>
              <p>
                {a.ready
                  ? c.dir || "选择工作目录，开始新的编码会话"
                  : "选择一个账号连接，或添加新的 ChatGPT 账号。"}
              </p>
              {!a.ready ? (
                <div className="cards">
                  {all.map((v, i) => (
                    <div className="card" key={v.key}>
                      <b style={{ background: colors[i % colors.length] }}>
                        {letter(v)}
                      </b>
                      <span>
                        <strong>{v.profile.name}</strong>
                        <small title={v.profile.home}>
                          {v.email ||
                            (v.needsLogin ? "请先登录" : v.profile.home)}
                        </small>
                      </span>
                      <button
                        disabled={v.busy && !v.ready}
                        onClick={() => {
                          void enter(v);
                        }}
                      >
                        {v.ready
                          ? "进入"
                          : v.busy
                            ? "连接中"
                            : v.needsLogin
                              ? "登录"
                              : "连接 / 登录"}
                      </button>
                    </div>
                  ))}
                  <button onClick={() => manage()}>
                    <Plus />
                    添加账号
                  </button>
                </div>
              ) : (
                <div className="suggest">
                  {[
                    [
                      PanelsTopLeft,
                      "了解项目",
                      "阅读这个项目，梳理核心模块和启动流程。",
                    ],
                    [Bug, "排查问题", "检查当前项目，定位可能导致异常的代码。"],
                    [
                      ListChecks,
                      "制定计划",
                      "请先分析需求，给出分步实现计划：",
                    ],
                  ].map(([Icon, label, text]) => {
                    const Glyph = Icon as typeof Bug;
                    return (
                      <button
                        key={String(label)}
                        disabled={a.busy || !!a.failedOpen || !!c.pendingCheck}
                        onClick={() => {
                          c.draft += String(text);
                          changed();
                          input.current?.focus();
                        }}
                      >
                        <Glyph />
                        {String(label)}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="messages">
              {start > 0 && (
                <button
                  className="earlier"
                  onClick={() => {
                    if (log.current)
                      scrollAnchor.current =
                        log.current.scrollHeight - log.current.scrollTop;
                    setPages({
                      chat: c,
                      count: c.messages.length - start + 60,
                    });
                  }}
                >
                  显示更早的消息（还有 {start} 条）
                </button>
              )}
              {c.messages.slice(start).map((m, i) => (
                <Bubble
                  key={key + "-" + c.id + "-" + (i + start)}
                  {...m}
                  restore={restore}
                  disabled={!!m.failure && a.busy}
                />
              ))}
            </div>
          )}
        </div>
        {!a.ready &&
          !a.busy &&
          !a.error &&
          !c.sendError &&
          c.messages.length > 0 && (
            <footer className="reconnect">
              <span>
                当前账号已断开{c.draft ? "，草稿已保留在本次窗口中" : ""}
              </span>
              <button className="primary" onClick={() => void enter(a)}>
                {a.needsLogin ? "登录账号" : "重新连接"}
              </button>
            </footer>
          )}
        {a.ready && (
          <footer>
            {jump && (
              <button
                className="down"
                onClick={() => {
                  if (log.current)
                    log.current.scrollTop = log.current.scrollHeight;
                }}
              >
                <ArrowDown />
              </button>
            )}
            <QuotaNotice account={a} limits={limits} enter={enter} />
            {a.draftError && (
              <div className="draftError" role="alert">
                {a.draftError}
                <button
                  onClick={() => {
                    a.saveDrafts();
                    changed();
                  }}
                >
                  重试保存
                </button>
              </div>
            )}
            {a.usage.partial && (
              <div className="draftError">
                部分额度沿用上次记录
                <button
                  disabled={a.quotaChecking}
                  onClick={() => void a.refreshQuota()}
                >
                  刷新额度
                </button>
              </div>
            )}
            {a.quotaError && (
              <div className="quotaAlert" role="status">
                <span>{a.quotaError}</span>
                {!a.quotaBlocked && (
                  <button
                    disabled={a.quotaChecking}
                    onClick={() => a.refreshQuota()}
                  >
                    {a.quotaChecking ? "查询中" : "刷新额度"}
                  </button>
                )}
              </div>
            )}
            {approval && (
              <div className="approval">
                <strong title={a.email}>
                  {approval.method.includes("fileChange")
                    ? "请求修改文件"
                    : "请求执行命令"}
                  {" · " + a.profile.name}
                  {a.approval.length > 1 &&
                    "（共 " + a.approval.length + " 项）"}
                </strong>
                <pre>
                  {[
                    approval.params.cwd,
                    approval.params.command,
                    approval.params.reason,
                    approval.params.grantRoot,
                  ]
                    .filter(Boolean)
                    .join("\n") || "请核对当前任务"}
                </pre>
                {a.approvalError && (
                  <div role="alert" className="error">
                    {a.approvalError}
                  </div>
                )}
                <button
                  disabled={!!a.deciding}
                  onClick={(e) => {
                    if (e.detail <= 1) void a.decide(false, approval);
                  }}
                >
                  拒绝
                </button>
                <button
                  className="primary"
                  disabled={!!a.deciding}
                  onClick={(e) => {
                    if (e.detail <= 1) void a.decide(true, approval);
                  }}
                >
                  允许本次
                </button>
              </div>
            )}
            <TaskPanel account={a} key={key + ":" + c.id + ":" + c.task?.id} />
            {!a.modelsLoading && (a.modelsError || a.modelUnavailable) && (
              <div role="status" className="quotaAlert">
                <span>
                  {a.modelUnavailable
                    ? "所选模型或推理强度已不可用，请重新选择。"
                    : a.modelsError + " 仍可使用默认配置。"}
                </span>
                <button
                  disabled={a.busy}
                  onClick={() => void a.refreshModels()}
                >
                  刷新模型
                </button>
              </div>
            )}
            <div className="composer">
              <textarea
                ref={input}
                value={c.draft}
                readOnly={!a.canCompose}
                placeholder={
                  a.turn
                    ? "可以先写下一条提问，任务结束后手动发送…"
                    : "描述任务，或提出问题…"
                }
                onChange={(e) => {
                  c.draft = e.target.value;
                  changed();
                }}
                onKeyDown={(e) => {
                  if (
                    !a.busy &&
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229
                  ) {
                    e.preventDefault();
                    if (a.sendBlocked) return;
                    if (c.dir) void a.send();
                    else void choose();
                  }
                }}
              />
              <div className="tools composerTools">
                <button
                  className="chooseDir"
                  disabled={a.busy || !!a.failedOpen || !!c.pendingCheck}
                  title={c.dir}
                  onClick={choose}
                >
                  <FolderOpen />
                  <span>{base(c.dir) || "选择项目"}</span>
                  <ChevronDown />
                </button>
                <label
                  className="permissions"
                  title="项目可写允许 Codex 修改项目文件，仍需按提示审批"
                >
                  <ShieldCheck />
                  <select
                    aria-label="项目权限"
                    disabled={a.busy}
                    value={c.writable ? "write" : "read"}
                    onChange={(e) => {
                      c.writable = e.target.value === "write";
                      c.attached = false;
                      changed();
                    }}
                  >
                    <option value="read">只读</option>
                    <option value="write">项目可写</option>
                  </select>
                </label>
                <ModelPicker account={a} />
                <div className="grow" />
                {a.busy ? (
                  <button
                    className="primary"
                    disabled={!a.turn}
                    title="停止"
                    onClick={() => a.stop()}
                  >
                    <Square />
                  </button>
                ) : (
                  <button
                    className="primary"
                    disabled={!c.draft.trim() || a.sendBlocked}
                    title={
                      a.quotaBlocked
                        ? "额度已用完"
                        : a.quotaChecking
                          ? "正在确认额度"
                          : a.modelUnavailable
                            ? "请重新选择模型"
                            : "发送"
                    }
                    onClick={() => (c.dir ? a.send() : choose())}
                  >
                    <ArrowUp />
                  </button>
                )}
              </div>
            </div>
            <Metrics
              task={a.busy && !a.turn ? undefined : c.task}
              open={() => dialog("会话用量")}
            />
            <div className="sendHint">
              {c.id && (
                <button
                  title="核对会话 ID、来源和最近一次发送目标"
                  onClick={() => dialog("会话详情")}
                >
                  {a.busy ? "会话详情" : "继续原会话"} · {c.id.slice(-6)}
                </button>
              )}
              {c.id && !a.busy && (
                <button
                  disabled={!c.draft.trim() || a.sendBlocked}
                  title="仅本次在副本中发送，会新增一条记录"
                  onClick={() => {
                    const id = c.id;
                    if (
                      confirm(
                        "将创建一条新的会话记录，并把本次提问发送到副本。确定创建？",
                      )
                    )
                      void a.sendCopy(id);
                  }}
                >
                  <GitFork />
                  另建副本并发送
                </button>
              )}
              <span>
                {a.profile.saveDrafts && !a.draftError && (
                  <>
                    {a.draftCopies.length
                      ? "有其他草稿 · 见账号管理"
                      : "本机自动保存"}{" "}
                    ·{" "}
                  </>
                )}
                {a.turn
                  ? "当前任务进行中 · 草稿不会自动发送"
                  : "Enter 发送 · Shift + Enter 换行"}
              </span>
            </div>
          </footer>
        )}
      </div>
      {modal && (
        <div
          className="shade"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) dismiss();
          }}
        >
          <div
            className={modal === "账号管理" ? "modal accountOverview" : "modal"}
            role="dialog"
            aria-modal="true"
            aria-label={modal}
          >
            <header>
              <strong>{modal}</strong>
              <div className="grow" />
              <button aria-label="关闭" disabled={pending} onClick={dismiss}>
                <X />
              </button>
            </header>
            {modal === "续聊日志" ? (
              <TraceDialog account={a} />
            ) : modal === "会话详情" ? (
              <div className="sessionInfo">
                <p>当前会话 ID　{c.id}</p>
                {c.lastSend && (
                  <p>
                    本窗口最近一次提交
                    <br />
                    {c.lastSend.method}　{c.lastSend.original || "新会话"}
                    <br />
                    turn/start　{c.lastSend.target}
                    <br />
                    {c.lastSend.turnId && "本轮 ID　" + c.lastSend.turnId}
                    <br />
                    {c.lastSend.original === c.lastSend.target &&
                      "本次发送沿用原会话 ID"}
                  </p>
                )}
                {a.list
                  .filter((t) => relatedEntry(t, c))
                  .map((t) => (
                    <section key={t.id}>
                      <b>
                        {t.id === c.id
                          ? "当前记录"
                          : t.forkedFromId === c.id
                            ? "分支记录"
                            : c.forkedFromId === t.id
                              ? "原记录"
                              : "相关记录"}{" "}
                        · {t.originator || "来源未知"}
                      </b>
                      <div>ID　{t.id}</div>
                      {c.lastSend && (
                        <div>
                          {c.lastSend.seen.has(t.id)
                            ? "本次发送前已在列表中"
                            : t.createdAt && t.createdAt < c.lastSend.at
                              ? "创建于本次发送之前"
                              : "发送前未在相关列表中，需核对创建时间"}
                        </div>
                      )}
                      {t.forkedFromId && <div>副本来源　{t.forkedFromId}</div>}
                      {t.parentThreadId && (
                        <div>父任务　{t.parentThreadId}</div>
                      )}
                      {t.createdAt && (
                        <div>
                          创建于{" "}
                          {new Date(t.createdAt * 1000).toLocaleString("zh-CN")}
                        </div>
                      )}
                      <div>
                        更新于{" "}
                        {new Date(t.updatedAt * 1000).toLocaleString("zh-CN")}
                      </div>
                    </section>
                  ))}
              </div>
            ) : modal === "会话用量" ? (
              <UsageDetails task={a.busy && !a.turn ? undefined : c.task} />
            ) : modal === "本轮改动" ? (
              <pre>{c.diff}</pre>
            ) : modal === "账号管理" ? (
              <>
                <AccountCenter
                  all={all}
                  limits={limits}
                  setLimits={setLimits}
                  add={() => manage()}
                  card={(v, i) => (
                    <>
                      <div className="card">
                        <b style={{ background: colors[i % colors.length] }}>
                          {letter(v)}
                        </b>
                        <span title={v.email || v.profile.home}>
                          <strong>
                            {v.profile.name} · {status(v)}
                          </strong>
                          <small>{v.email || v.profile.home}</small>
                        </span>
                        <button
                          title="编辑"
                          disabled={v.nativeOpening || v.nativeAction}
                          onClick={() => manage(v)}
                        >
                          <Pencil />
                        </button>
                        <button
                          disabled={v.busy || v.nativeOpening || v.nativeAction}
                          title={v.ready ? "断开" : "连接"}
                          onClick={() =>
                            v.ready ? void v.close() : void enter(v)
                          }
                        >
                          {v.ready ? <LogOut /> : <Plug />}
                        </button>
                        <button
                          onClick={() => {
                            void enter(v);
                          }}
                        >
                          {v === a && v.ready ? "返回" : "切换"}
                        </button>
                      </div>
                      {v.ready && <QuotaDetails account={v} />}
                      {v.ready && (
                        <label className="localDraftOption">
                          <input
                            type="checkbox"
                            checked={!!v.profile.saveDrafts}
                            onChange={(e) => {
                              const enabled = e.target.checked;
                              if (
                                !confirm(
                                  enabled
                                    ? "将此账号的草稿和待核对提问以明文保存在本机，重启后恢复。请勿保存敏感信息。"
                                    : "关闭并删除此账号保存的本机草稿？当前窗口中的内容将保留。",
                                )
                              )
                                return;
                              try {
                                if (enabled) v.enableDrafts();
                                else v.clearDrafts();
                                save();
                                flushDrafts();
                                changed();
                              } catch {
                                alert("本机草稿设置失败，请检查存储。");
                              }
                            }}
                          />
                          在本机自动保存草稿
                        </label>
                      )}
                      {v.ready && <DraftStatus account={v} />}
                    </>
                  )}
                />
              </>
            ) : phase === "browser" || phase === "cancel" ? (
              <div className="loginWait" role="status">
                <div className="loginIcon">
                  <LoaderCircle className="spin" />
                </div>
                <h2>
                  {phase === "cancel" ? "正在取消登录" : "请在浏览器中完成登录"}
                </h2>
                <p>
                  正在为「{edit.name}」等待 ChatGPT 授权。
                  {editing?.email
                    ? "请选择 " + editing.email + "。"
                    : "请确认选择的是要添加的账号。"}
                  授权成功后工作台会自动连接。
                </p>
                <small>
                  如果浏览器没有打开，请检查默认浏览器，取消后重试。5
                  分钟后自动超时。
                </small>
                {problem && (
                  <div role="alert" className="error">
                    {problem}
                  </div>
                )}
                <button disabled={phase === "cancel"} onClick={cancelLogin}>
                  取消登录
                </button>
              </div>
            ) : modal === "登录账号" && editing ? (
              <div className="loginForm">
                <div className="loginSummary">
                  <b
                    style={{
                      background: colors[all.indexOf(editing) % colors.length],
                    }}
                  >
                    {letter(editing)}
                  </b>
                  <div>
                    <strong>{editing.profile.name}</strong>
                    <small>{editing.email || "等待登录"}</small>
                  </div>
                </div>
                <p>
                  {editing.email
                    ? "登录会更新此目录的登录状态，请使用上方邮箱。要使用其他账号，请通过「＋」添加。"
                    : "继续后将打开官方授权页。请确认浏览器选中了正确的 ChatGPT 账号。"}
                </p>
                {editing.needsLogin && editing.identityConflict && !problem && (
                  <div role="alert" className="error">
                    {editing.error}
                  </div>
                )}
                {editing.profile.ownerHash && (
                  <>
                    <label htmlFor="boundEmail">核对原账号邮箱</label>
                    <input
                      type="email"
                      id="boundEmail"
                      value={loginEmail}
                      placeholder="请输入原账号邮箱"
                      autoComplete="off"
                      onChange={(e) => setLoginEmail(e.target.value)}
                    />
                    <small>
                      请关闭此账号的原生窗口，在浏览器中选择同一邮箱。选错后请用原邮箱重新登录以恢复目录的登录状态。
                    </small>
                  </>
                )}
                {editing.ready && (
                  <p>继续会先断开这个标签，其他账号不受影响。</p>
                )}
                {editing.profile.home === "~/.codex" && (
                  <p>主账号与本机默认 Codex 共用登录状态。</p>
                )}
                {editing.profile.home === "~/.codex-second" && (
                  <p>
                    副账号与经典版的 B
                    共用登录状态。首次使用会自动创建独立目录。
                  </p>
                )}
                {!editing.profile.home.startsWith("~/") && (
                  <p>授权将更新导入目录中的登录状态。</p>
                )}
                {problem && (
                  <div role="alert" className="error">
                    {problem}
                  </div>
                )}
                <button
                  className="primary signIn"
                  disabled={
                    editing.busy ||
                    pending ||
                    (!!editing.profile.ownerHash && !loginEmail.trim())
                  }
                  onClick={startLogin}
                >
                  <LogIn />
                  使用 ChatGPT 登录
                  <ExternalLink />
                </button>
                <button
                  className="linkButton"
                  disabled={pending || editing.busy || editing.ready}
                  onClick={() => {
                    editing.needsLogin = false;
                    void enter(editing);
                  }}
                >
                  已完成登录，重新连接
                </button>
              </div>
            ) : (
              <div className="loginForm">
                <label htmlFor="profileName">账号名称</label>
                <input
                  id="profileName"
                  autoFocus
                  placeholder="例如：工作账号"
                  maxLength={24}
                  disabled={pending}
                  value={edit.name}
                  onChange={(e) => form({ ...edit, name: e.target.value })}
                />
                <ProfileFields edit={edit} form={form} disabled={pending} />
                {problem && (
                  <div role="alert" className="error">
                    {problem}
                  </div>
                )}
                {editing ? (
                  <>
                    <p>账号目录</p>
                    <div className="accountPath">{edit.home}</div>
                    <button
                      disabled={editing.busy || pending}
                      className="reauth"
                      onClick={() => manage(editing, true)}
                    >
                      <LogIn />
                      {editing.email ? "重新登录" : "使用 ChatGPT 登录"}
                    </button>
                    <div className="tools">
                      <button
                        disabled={accounts.size === 1 || editing.busy}
                        onClick={remove}
                      >
                        <Trash2 />
                        移除
                      </button>
                      <div className="grow" />
                      <button
                        className="primary"
                        disabled={!edit.name.trim()}
                        onClick={apply}
                      >
                        保存
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <p>授权后自动连接，已有账号会保持在线。</p>
                    <button
                      className="primary signIn"
                      disabled={pending || !edit.name.trim()}
                      onClick={startLogin}
                    >
                      <LogIn />
                      使用 ChatGPT 登录
                      <ExternalLink />
                    </button>
                    <div className="loginNote">
                      <ShieldCheck />
                      <div>
                        自动创建独立的登录目录。请只在官方授权页输入密码。各账号共用当前
                        Windows 用户的文件权限。
                      </div>
                    </div>
                    <button
                      className="advanced"
                      disabled={pending}
                      aria-expanded={advanced}
                      onClick={() => {
                        setAdvanced(!advanced);
                        setProblem("");
                      }}
                    >
                      {advanced ? <ChevronDown /> : <ChevronRight />}高级选项 ·
                      导入已有登录
                    </button>
                    {advanced && (
                      <>
                        <button
                          disabled={pending}
                          className="accountPath"
                          onClick={async () => {
                            const home = await pick();
                            if (home) {
                              form({ ...edit, home });
                              setProblem("");
                            }
                          }}
                        >
                          <FolderOpen />
                          {edit.home || "选择已登录的 CODEX_HOME 目录"}
                        </button>
                        <button
                          className="linkButton"
                          disabled={pending || !edit.home || !edit.name.trim()}
                          onClick={apply}
                        >
                          导入并连接
                        </button>
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
