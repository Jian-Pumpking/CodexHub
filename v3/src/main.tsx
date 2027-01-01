import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { lazy, Suspense, useEffect, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { TeamPanel } from "./TeamPanel";
import type { TeamRun } from "./collaboration";
import {
  UsersRound,
  Route,
  Blend,
  ChevronDown,
  ChevronRight,
  CircleUserRound,
  FolderOpen,
  FolderPlus,
  Plus,
  Search,
  RefreshCw,
  ShieldCheck,
  FileClock,
  Moon,
  Sun,
  X,
  LogOut,
  LogIn,
  ExternalLink,
  Plug,
  Pencil,
  Check,
  Trash2,
  MessagesSquare,
  LoaderCircle,
  Columns2,
  ListChecks,
  ChartNoAxesCombined,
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
  type Conversation,
  type Profile,
  profileInfo,
  quotaLevel,
} from "./client";
import { AccountCenter, ProfileFields, loadLimits } from "./AccountCenter";
import { Elapsed, UsageDetails, status } from "./MonitorPanel";

import "./style.css";
import "./center.css";
import "./panes.css";
import { Workspace, Logo, colors, letter } from "./Workspace";
import { ProjectLinks, choosePair, normalize } from "./projects";
import {
  DispatchQueue,
  pairKey,
  restorePair,
  verified,
  blank,
} from "./dispatch";
import { DispatchDesk, LinkPanel } from "./DispatchDesk";
import { clearRelayData, relayWorker } from "./relay";
import { DraftStore } from "./drafts";
import { Journal } from "./journal";
import { SessionTrace } from "./trace";
import { clearThreadTickets } from "./threadLock";

import { loadProfiles, ProfileWriter, ownerHash, preference } from "./profiles";
const ActivityCenter = lazy(() => import("./ActivityCenter"));
const config = loadProfiles();
const links = new ProjectLinks();
function loadLinks() {
  try {
    links.load(localStorage);
  } catch {
    config.warning ||= "项目首选账号读取失败，暂时使用当前账号。";
  }
}
loadLinks();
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
const writer = new ProfileWriter(profiles);
function synchronizeProfiles() {
  if (writer.pending) return;
  const disk = loadProfiles();
  if (disk.warning) {
    config.warning = disk.warning;
    changed();
    return;
  }
  const remote = new Map(disk.rows.map((p) => [p.key, p]));
  for (const [key, v] of accounts) {
    const p = remote.get(key);
    if (!p) {
      if (v.removedElsewhere) continue;
      const keep =
        v.occupied ||
        v.dirty ||
        [...v.cache.values()].some((c) => c.pendingCheck);
      v.retireProfile();
      if (!keep) {
        accounts.delete(key);
        void v.close();
      }
      config.warning = "账号列表已在另一窗口更新。";
      continue;
    }
    if (v.removedElsewhere) continue;
    if (
      v.profile.home !== p.home ||
      (v.profile.ownerHash && v.profile.ownerHash !== p.ownerHash)
    ) {
      v.bindingConflict = true;
      v.needsLogin = false;
      v.error = "另一窗口的账号绑定已变化，请关闭并重新打开工作台后核对。";
      if (v.ready || v.busy) void v.close(v.error);
      config.warning = "账号绑定不一致，已暂停该标签。请重新核对账号。";
      continue;
    }
    v.profile.ownerHash = p.ownerHash;
    v.profile.name = p.name;
    v.profile.group = p.group;
    v.profile.note = p.note;
    v.profile.tags = p.tags;
    void v.syncDraftSettings(p.saveDrafts, p.encryptDrafts);
  }
  for (const p of disk.rows)
    if (!accounts.has(p.key)) accounts.set(p.key, new Account(p, save));
  writer.synced(disk.rows);
  changed();
}
async function save() {
  try {
    await writer.write(
      [...accounts.values()]
        .filter((v) => !v.removedElsewhere)
        .map((a) => a.profile),
    );
    synchronizeProfiles();
    return true;
  } catch (e) {
    // A binding may have been written by another page while this one was
    // waiting for the lock. Re-read it before continuing the login.
    await writer.settled;
    synchronizeProfiles();
    config.warning =
      e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)
        ? e.message
        : "账号配置保存失败，请检查本机存储空间。重启后可能需要重新核对身份。";
    changed();
    return false;
  }
}
for (const p of profiles) accounts.set(p.key, new Account(p, save));
let cleanupPending = false;
let cleaning = false;
const cleanupWarning =
  "账号已移除，部分本机数据尚未清理。可重试清理，工作台下次启动时也会继续。";
async function eraseAccountData(key: string, owner?: string) {
  if (owner) {
    await new Journal(changed).clear(owner);
    new DraftStore(localStorage, owner).clear();
    clearThreadTickets(owner, localStorage);
    clearRelayData(owner, localStorage);
    if (preference(pairKey)?.includes(owner)) localStorage.removeItem(pairKey);
    links.load(localStorage);
    links.forget(localStorage, owner);
  }
  await SessionTrace.erase(key);
}
async function retryCleanup() {
  if (cleaning) return;
  cleaning = true;
  try {
    cleanupPending = !(await writer.retryRemovals(eraseAccountData));
  } catch {
    config.warning ||= "无法核对移除记录，请检查本机存储。";
  } finally {
    cleaning = false;
    changed();
  }
}
void retryCleanup();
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

// A background Hub must not hold an idle CLI writer indefinitely.
function watchIdle(queue: { current?: DispatchQueue }) {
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
    for (const client of clients) {
      client.releaseIdle();
      if (
        (!document.hasFocus() || document.hidden) &&
        !queue.current?.holdsConnection(client)
      )
        void client.releaseIdleWriter();
    }
    if (!document.hasFocus() || document.hidden)
      setMode(
        !clients.some((client) => client.occupied || client.approval.length),
      );
  };
  const wakeIfWorking = () => {
    if (idle && [...accounts.values()].some((client) => client.occupied))
      active();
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
function TraceDialog({ account }: { account: Account }) {
  const trace = account.trace;
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  async function exportFile() {
    setSaving(true);
    setMessage("");
    try {
      await trace.settled();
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
          onClick={async () => {
            if (
              !confirm("清空当前账号的续聊日志？聊天历史和已导出的文件会保留。")
            )
              return;
            trace.clear();
            await trace.settled();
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

function newQueue(pair: [Account, Account]) {
  return new DispatchQueue(
    pair,
    (dir) => links.get(dir),
    () => preference(pairKey),
  );
}

function App() {
  const [deskOpen, setDeskOpen] = useState(false);
  const [deskSearch, setDeskSearch] = useState("");
  const [queueRef] = useState(() => {
    const pair = restorePair(preference(pairKey) ?? "");
    return {
      current: pair ? newQueue(pair) : undefined,
    };
  });
  const queue = queueRef.current;
  useEffect(() => queue?.watch(), [queue]);
  const [teamDir, setTeamDir] = useState<string>();
  const [job, setJob] = useState<TeamRun>();
  const [teamGoal, editGoal] = useState("");
  const [limits, setLimits] = useState(loadLimits);
  const [, update] = useState(0),
    [key, setKey] = useState(profiles[0].key);
  const a = accounts.get(key) ?? [...accounts.values()][0],
    c = a.chat,
    execution = relayWorker(a) ?? a,
    all = [...accounts.values()];
  const [dark, theme] = useState(preference("hubTheme") === "dark"),
    [glow, setGlow] = useState(preference("hubSurface") !== "plain"),
    [panel, show] = useState(true);
  const [detailChat, setDetailChat] = useState<Account["chat"]>();
  const [modal, dialog] = useState(""),
    [edit, form] = useState<Profile>({ name: "", home: "", key: "" });
  const editStart = useRef<Profile | undefined>(undefined);
  const [login] = useState(() => new BrowserLogin());
  const [phase, setPhase] = useState<
    "idle" | "browser" | "cancel" | "import" | "disconnect"
  >("idle");
  const [problem, setProblem] = useState("");
  const [loginEmail, setLoginEmail] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const intent = useRef(0);
  const [pair, setPair] = useState<string[]>([]);
  const split = pair.length === 2 && pair.every((k) => accounts.has(k));
  const unified = !!(
    queue?.intact &&
    (queue.ready || (deskOpen && queue.dirty)) &&
    queue.pair.includes(a) &&
    !split &&
    a.ready
  );
  const desk = unified && deskOpen;
  const inputs = useRef(new Map<Account, HTMLTextAreaElement>());
  const panelBeforeSplit = useRef(true);
  const lastPair = useRef<Account[]>([]);
  const [project, setProject] = useState<{
    dir: string;
    fresh: boolean;
    preferred: Account;
  }>();
  const [owner, setOwner] = useState("");
  function focusInput(v: Account) {
    inputs.current.get(v)?.focus();
  }
  function select(next: string) {
    setDeskOpen(false);
    setKey(next);
    setPair((prev) => choosePair(prev, key, next));
  }
  function toggleSplit() {
    setDeskOpen(false);
    if (split) {
      lastPair.current = pair.map((k) => accounts.get(k)!);
      setPair([]);
      show(panelBeforeSplit.current);
      return;
    }
    const previous = lastPair.current;
    const compatible =
      previous.length === 2 &&
      previous.includes(a) &&
      previous.every(
        (v) =>
          accounts.get(v.key) === v &&
          !v.removedElsewhere &&
          (v === a || v.ready),
      );
    const rest = all.filter((v) => v !== a && !v.removedElsewhere);
    const other = rest.find((v) => v.ready) ?? rest[0];
    if (!other) return manage();
    panelBeforeSplit.current = panel;
    show(false);
    setPair(compatible ? previous.map((v) => v.key) : [a.key, other.key]);
  }
  function hideDrawer() {
    if (split && window.innerWidth < 1140) show(false);
  }
  function link(selected?: [Account, Account]) {
    if (
      (queue && !queue.intact) ||
      queue?.pair[0] !== selected?.[0] ||
      queue?.pair[1] !== selected?.[1]
    ) {
      if (queue?.pair.some((a) => a.relayPeer || a.chat.allocating)) {
        alert("请等接力或分发提交结束后再更改关联。");
        return;
      }
      if (
        queue?.dirty &&
        !confirm("更改关联将清除本窗口的新任务草稿和等待队列，确定继续？")
      )
        return;
      const next = selected && newQueue(selected);
      if (next || queue?.intact) {
        const value = JSON.stringify(next?.owners ?? []);
        setPreference(pairKey, value);
        if (preference(pairKey) !== value) {
          queue?.revoke();
          alert("未能保存关联设置，已暂停分发。请核对本机存储和其他窗口。");
          return;
        }
      }
      queue?.stop();
      queueRef.current = next;
    }
    if (selected) {
      setPair([]);
      show(true);
      setKey(selected[0].key);
    }
    setDeskOpen(!!selected);
    dialog("");
    changed();
  }
  function newTask(dir: string) {
    if (!unified || !queue) return;
    const r = queue.draft;
    if (dir && !sameProject(r.dir, dir)) {
      if (
        r.text.trim() &&
        r.dir &&
        !confirm("新任务还有草稿，带到新项目并切回只读？")
      )
        return;
      r.dir = dir;
      r.writable = false;
    }
    setDeskOpen(true);
    changed();
  }
  const [collapsed, fold] = useState<string[]>([]);
  const projectOwner = (dir: string) =>
    all.find(
      (v) => v.profile.ownerHash && v.profile.ownerHash === links.get(dir),
    );

  useEffect(() => {
    if (!accounts.has(key)) setKey(a.key);
    if (pair.length && !split) {
      setPair([]);
      show(panelBeforeSplit.current);
    }
    if (
      edit.key &&
      !accounts.has(edit.key) &&
      phase === "idle" &&
      (modal === "账号设置" || modal === "登录账号")
    )
      dialog("");
  }, [key, a, pair, split, edit.key, accounts.size, modal]);
  useEffect(() => watchIdle(queueRef), [queueRef]);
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
      if (e.key === "hubProfiles") synchronizeProfiles();
      const linked = queueRef.current;
      if (
        linked &&
        (e.key === pairKey || e.key === null) &&
        !linked.accepts(e.newValue)
      ) {
        linked.revoke();
      }
      if (e.key === "hubUsageCleared21") {
        for (const v of accounts.values()) {
          const owner = v.profile.ownerHash;
          if (v.ready && owner && e.newValue?.startsWith(owner + "."))
            void v.journal.settled.then(() => v.journal.load(owner));
        }
      }
      if (links.matches(e.key)) {
        loadLinks();
        changed();
      }
      for (const v of accounts.values()) {
        if (e.newValue) v.syncThread(e.key);
        v.syncDrafts(e.key);
        if (v.trace.sync(e.key)) changed();
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("pagehide", flushDrafts);
    const unlisten = win.onCloseRequested(async (e) => {
      e.preventDefault();
      if (
        (login.active ||
          queueRef.current?.dirty ||
          [...accounts.values()].some((v) => v.occupied || v.dirty)) &&
        !confirm(
          "退出会中断登录或任务，清除等待队列以及尚未保存的草稿和接力答复，确定退出？",
        )
      )
        return;
      const flushed = flushDrafts();
      await Promise.all([...accounts.values()].map((v) => v.draftsSettled));
      if (
        (!flushed || [...accounts.values()].some((v) => v.draftError)) &&
        !confirm("草稿保存失败，仍要退出吗？")
      ) {
        render();
        return;
      }
      queueRef.current?.stop();
      await Promise.allSettled([
        login.cancel(),
        ...[...accounts.values()].map((v) => v.close()),
        ...[...accounts.values()].map((v) => v.journal.settled),
      ]);
      await Promise.all([...accounts.values()].map((v) => v.draftsSettled));
      await Promise.all([...accounts.values()].map((v) => v.trace.settled()));
      await writer.settled;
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
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
      if (modal || !e.ctrlKey) return;
      if (e.key === "Tab") {
        e.preventDefault();
        intent.current++;
        const next = split
          ? pair.find((id) => id !== key)!
          : all[(all.indexOf(a) + 1) % all.length].key;
        select(next);
        focusInput(accounts.get(next)!);
      }
      if (e.key === "o" && a.ready) {
        e.preventDefault();
        void openProjectPicker();
      }
      if (e.key === "n") {
        e.preventDefault();
        if (unified) newTask(desk ? queue!.draft.dir : c.dir);
        else a.fresh(c.dir);
      }
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  });
  useEffect(() => {
    if (modal !== "会话用量" && modal !== "本轮改动") setDetailChat(undefined);
    else if (detailChat !== execution.chat) dialog("");
    if (
      a.hideHistory &&
      [
        "会话详情",
        "会话用量",
        "本轮改动",
        "续聊日志",
        "项目账号",
        "选择项目账号",
      ].includes(modal)
    )
      dialog("");
  }, [a.hideHistory, modal, detailChat, execution.chat]);
  const scope = unified ? queue!.pair.filter(verified) : [a];
  const search = unified ? deskSearch : a.search;
  const groups = new Map<
    string,
    { dir: string; items: { t: Entry; v: Account }[] }
  >();
  const history = scope.flatMap((v) =>
    (v.hideHistory ? [] : v.list).map((t) => ({ v, t })),
  );
  if (unified) history.sort((x, y) => y.t.updatedAt - x.t.updatedAt);
  for (const { v, t } of history) {
    if (
      !(title(t) + " " + t.cwd + " " + v.profile.name)
        .toLowerCase()
        .includes(search.toLowerCase())
    )
      continue;
    const group = normalize(t.cwd || "");
    if (!groups.has(group)) groups.set(group, { dir: t.cwd, items: [] });
    groups.get(group)!.items.push({ v, t });
  }
  async function openProjectPicker() {
    if (!unified || !queue) return choose();
    if (desk) {
      document
        .querySelector<HTMLButtonElement>(".dispatchTools button")
        ?.click();
      return;
    }
    const seq = ++intent.current;
    const dir = await pick();
    if (
      !dir ||
      seq !== intent.current ||
      queueRef.current !== queue ||
      !queue.ready ||
      a.chat !== c
    )
      return;
    if (c.id && sameProject(dir, c.dir)) {
      focusInput(a);
      return;
    }
    if (
      !c.id ||
      confirm("切换项目将进入统一工作台。原会话和草稿会保留，确定切换？")
    )
      newTask(dir);
  }
  async function choose(v: Account = a) {
    const chat = v.chat;
    if (v.occupied || v.failedOpen || chat.pendingCheck) return;
    const seq = ++intent.current;
    const dir = await pick();
    if (
      !dir ||
      seq !== intent.current ||
      !v.ready ||
      v.occupied ||
      v.chat !== chat ||
      chat.pendingCheck
    )
      return;
    if (chat.id && sameProject(dir, chat.dir)) {
      focusInput(v);
      return;
    }
    if (unified && chat.id) {
      if (confirm("切换项目将进入统一工作台。原会话和草稿会保留，确定切换？"))
        newTask(dir);
      return;
    }
    requestProject(v, dir, false);
  }
  function requestProject(v: Account, dir: string, fresh: boolean) {
    if (!v.ready || v.occupied) return;
    const preferred = projectOwner(dir);
    if (preferred && preferred !== v) {
      select(v.key);
      setProject({ dir, fresh, preferred });
      dialog("选择项目账号");
      return;
    }
    openProject(v, dir, fresh);
  }
  function openProject(v: Account, dir: string, fresh: boolean, other = false) {
    if (!v.ready || v.occupied || !accounts.has(v.key)) return;
    if (other && links.get(dir) !== v.profile.ownerHash) {
      dismiss();
      return;
    }
    if (
      !fresh &&
      v.chat.id &&
      !sameProject(v.chat.dir, dir) &&
      !confirm("切换到其他项目会进入新会话，原会话和草稿将保留。确定切换？")
    )
      return;
    // The unassigned draft may move only within the requesting account.
    flushSync(() => {
      select(v.key);
      dialog("");
      setProject(undefined);
      hideDrawer();
      if (!(other && !fresh && v.chat.id && sameProject(v.chat.dir, dir)))
        v.fresh(dir, !fresh && !other);
      if (other) {
        v.chat.writable = false;
        v.chat.attached = false;
      }
    });
    focusInput(v);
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
    editStart.current = v ? { ...v.profile } : undefined;
    form(v ? { ...v.profile } : { name: "", home: "", key: "" });
    dialog(signIn ? "登录账号" : v ? "账号设置" : "添加账号");
  }
  function dismiss() {
    if (pending) return;
    intent.current++;
    dialog("");
  }
  async function enter(v: Account, verify = false) {
    if (v.removedElsewhere || v.bindingConflict) {
      select(v.key);
      dialog("");
      return;
    }
    const seq = ++intent.current;
    select(v.key);
    dialog("");
    if (v.ready || v.occupied) return;
    if (verify || !v.needsLogin) await v.connect();
    if (
      seq === intent.current &&
      queue?.ready &&
      queue.pair.includes(v) &&
      !v.chat.id &&
      !v.chat.draft &&
      !v.occupied &&
      !v.failedOpen
    )
      setDeskOpen(true);
    if (seq === intent.current && v.needsLogin && accounts.has(v.key))
      manage(v, true);
  }
  async function startLogin() {
    if (pending || !edit.name.trim() || editing?.occupied) return;
    if (editing?.bindingConflict || editing?.removedElsewhere) {
      setProblem("该账号已在另一窗口变化，请关闭并重新打开工作台后核对。");
      return;
    }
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
        if (editing.occupied) throw Error("账号正在执行任务，请稍后重试。");
      }
      if (editing?.ready) {
        setPhase("disconnect");
        await editing.close();
      }
      setPhase("browser");
      const account = await login.run(edit.name, editing);
      if (!editing) Object.assign(account.profile, profileInfo(edit));
      account.persist = save;
      if (!(await save())) throw Error(config.warning);
      if (!accounts.has(account.key) || account.removedElsewhere)
        throw Error("账号已从另一窗口移除，请核对。");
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
      // Only apply fields actually changed since the form opened. A storage
      // event may already have updated other fields in the live profile.
      const start = editStart.current;
      if (
        !start ||
        editing.removedElsewhere ||
        editing.bindingConflict ||
        start.key !== editing.key
      ) {
        setProblem("账号设置已变化，请重新打开工作台后核对。");
        return;
      }
      const prior = profileInfo(start),
        desired = profileInfo(edit),
        live = profileInfo(editing.profile);
      const patch: Partial<Profile> = {};
      for (const field of ["name", "group", "note", "tags"] as const) {
        if (prior[field] === desired[field]) continue;
        if (live[field] !== prior[field] && live[field] !== desired[field]) {
          setProblem("另一窗口也编辑了此项，请重新打开账号设置后核对。");
          return;
        }
        patch[field] = desired[field];
      }
      Object.assign(editing.profile, patch);
      if (!(await save())) {
        setProblem(config.warning);
        return;
      }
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
      if (!(await save())) throw Error(config.warning);
      if (accounts.has(account.key)) void enter(account);
    } catch (e) {
      setProblem(message(e));
    } finally {
      setPhase("idle");
    }
  }
  async function remove() {
    const v = accounts.get(edit.key)!;
    if (
      !v ||
      pending ||
      v.bindingConflict ||
      v.removedElsewhere ||
      v.occupied ||
      v.nativeAction ||
      v.nativeOpening ||
      accounts.size === 1
    )
      return;
    if (queueRef.current?.pair.includes(v) && queueRef.current.dirty) {
      setProblem(
        "关联组合还有未发任务或草稿。请先在自动分发中取回内容，再移除账号。",
      );
      return;
    }
    if (
      !confirm(
        "移除账号并清除该标签的本机草稿、接力记录、项目绑定、任务历史和用量？本地 Codex 文件将保留。",
      )
    )
      return;
    setProblem("");
    setPhase("disconnect");
    try {
      const cleared = await writer.remove(v.profile, async (key, owner) => {
        v.retireProfile();
        await Promise.all([
          v.close(),
          v.draftsSettled,
          v.trace.settled(),
          v.journal.settled,
        ]);
        await eraseAccountData(key, owner);
      });
      if (!cleared) cleanupPending = true;
    } catch (e) {
      setProblem(
        e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)
          ? e.message
          : "账号配置保存失败，未清理本机数据。请检查存储空间后重试。",
      );
      return;
    } finally {
      setPhase("idle");
    }
    accounts.delete(v.key);
    if (queueRef.current?.pair.includes(v)) queueRef.current.revoke();
    synchronizeProfiles();
    if (v === a) setKey([...accounts.keys()][0]);
    if (pair.includes(v.key)) {
      setPair([]);
      show(panelBeforeSplit.current);
    }
    dialog("");
  }
  async function jump(v: Account, thread: string, chat?: Conversation) {
    if (
      !accounts.has(v.key) ||
      v.removedElsewhere ||
      (v.occupied && (thread !== v.chat.id || (chat && chat !== v.chat)))
    )
      return;
    hideDrawer();
    if (!v.ready) {
      const opening = enter(v);
      const seq = intent.current;
      await opening;
      if (
        intent.current !== seq ||
        !v.ready ||
        v.occupied ||
        !accounts.has(v.key)
      )
        return;
    }
    intent.current++;
    select(v.key);
    dialog("");
    if (!thread) {
      if (chat && chat !== v.chat && !chat.id) v.restoreDraft(chat);
      return;
    }
    if (thread === v.chat.id && !v.failedOpen) return;
    // History rows identify their original account and thread, even when two
    // users have identical titles or the target is on a later history page.
    const cached = v.cache.get(thread);
    const entry = v.list.find((t) => t.id === thread) ?? {
      id: thread,
      cwd: cached?.dir ?? "",
      name: cached?.name,
      updatedAt: 0,
    };
    void v.open(entry);
  }
  function teamView(run: TeamRun) {
    setDeskOpen(false);
    intent.current++;
    if (!split) panelBeforeSplit.current = panel;
    setPair([run.spec.lead.key, run.spec.peer.key]);
    setKey(run.spec.lead.key);
    show(false);
    dialog("");
  }
  const center = modal === "任务中心" || modal === "用量统计";
  const waiting = all.reduce((n, v) => n + v.approval.length, 0);
  const running = all.filter((v) => v.turn || v.taskSending).length;
  return (
    <main
      className={[
        dark ? "dark" : "",
        glow ? "glow" : "plain",
        split ? "paired" : "",
        all.indexOf(a) % 2 === 1 ? "jade" : "",
      ].join(" ")}
    >
      <div className="brandBar" inert={!!modal}>
        <Logo />
        <strong>Codex Hub</strong>
        <span className="alpha">Alpha 27</span>
        <div className="grow" />
        <button
          className="dispatchSwitch"
          aria-label="自动分发"
          aria-pressed={!!queue?.ready}
          title={
            queue?.ready
              ? "查看统一工作台 · 设置关联账号"
              : "关联账号并自动分发新任务"
          }
          onClick={() => {
            if (queue?.ready && !desk) link(queue.pair);
            else dialog("自动分发");
          }}
        >
          <Route />
          <span>
            {queue?.ready
              ? desk
                ? "分发已开"
                : "统一工作台"
              : queue?.dirty
                ? "取回待发内容"
                : "自动分发"}
          </span>
          {!!queue?.waiting.length && <b>{queue.waiting.length}</b>}
        </button>
        <button
          className="teamButton"
          aria-label="双账号协作"
          title={job?.phase ?? "双账号协作"}
          onClick={() => {
            setTeamDir(undefined);
            dialog("双账号协作");
          }}
        >
          <UsersRound />
          <span>
            {job?.active ? job.phase : job ? "协作结果" : "双账号协作"}
          </span>
        </button>
        <button
          className="splitSwitch"
          aria-pressed={split}
          onClick={toggleSplit}
          title={
            split
              ? "仅显示当前账号，另一栏的任务继续运行"
              : "并排显示两个独立账号"
          }
        >
          <Columns2 />
          {split ? "单栏" : "双栏"}
        </button>
        <button
          className={"taskButton" + (waiting ? " attention" : "")}
          title="任务中心"
          onClick={() => {
            intent.current++;
            dialog("任务中心");
          }}
        >
          <ListChecks />
          任务中心
          {(waiting > 0 || running > 0) && (
            <b>{waiting ? waiting + " 待审批" : running}</b>
          )}
        </button>
        <button
          className="usageButton"
          title="用量统计"
          onClick={() => {
            intent.current++;
            dialog("用量统计");
          }}
        >
          <ChartNoAxesCombined />
          用量统计
        </button>
        <button
          className="logButton"
          disabled={a.hideHistory}
          title="查看并导出当前账号的续聊日志"
          onClick={() => {
            intent.current++;
            dialog("续聊日志");
          }}
        >
          <FileClock />
          <span>续聊日志</span>
        </button>
        <button
          className={"overviewButton" + (waiting ? " attention" : "")}
          onClick={overview}
          title="账号管理"
        >
          <CircleUserRound />
          账号管理<span>{all.filter((v) => v.ready).length} 在线</span>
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
          <span>{glow ? "柔光主题" : "轻量主题"}</span>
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
            {split && (
              <button title="收起侧栏" onClick={() => show(false)}>
                <X />
              </button>
            )}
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
                  title={[
                    v.profile.name,
                    v.email,
                    !v.hideHistory && v.turn && v.chat.name,
                  ]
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
            disabled={!unified && (!a.ready || a.occupied)}
            onClick={() => {
              if (unified) return newTask(desk ? queue!.draft.dir : c.dir);
              a.fresh(c.dir);
              hideDrawer();
              focusInput(a);
            }}
          >
            <Plus />
            {unified ? "新任务" : "新会话"}
            <kbd>Ctrl N</kbd>
          </button>
          {unified && queue!.dirty && !desk && (
            <button className="queueShortcut" onClick={() => setDeskOpen(true)}>
              <Route /> {queue!.draft.text.trim() ? "新任务草稿" : ""}
              {!!queue!.waiting.length && "等待队列 " + queue!.waiting.length}
            </button>
          )}
          {a.ready && a.hasUnassignedDraft && (
            <button
              disabled={a.occupied}
              onClick={() => {
                setDeskOpen(false);
                a.fresh("");
                hideDrawer();
                focusInput(a);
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
              disabled={a.hideHistory}
              value={a.hideHistory ? "" : search}
              onChange={(e) => {
                if (unified) setDeskSearch(e.target.value);
                else a.search = e.target.value;
                changed();
              }}
            />
          </label>
          <div className="label">
            {unified ? "两个账号的会话" : "项目与会话"}
            <button
              title="重新同步全部已加载的会话页"
              disabled={!a.ready || scope.some((v) => v.loading)}
              onClick={() => scope.forEach((v) => void v.refresh())}
            >
              <RefreshCw className={a.loading ? "spin" : ""} />
            </button>
          </div>
          <div className="tree">
            {scope.filter(verified).flatMap((v) =>
              v.unlistedDrafts.map((draft) => (
                <button
                  key={JSON.stringify([v.key, draft.id, draft.dir])}
                  title={draft.dir}
                  className="thread"
                  disabled={v.occupied}
                  onClick={() => {
                    flushSync(() => {
                      select(v.key);
                      v.restoreDraft(draft);
                      hideDrawer();
                    });
                    focusInput(v);
                  }}
                >
                  {unified ? (
                    <b className="threadOwner">{letter(v)}</b>
                  ) : (
                    <Pencil />
                  )}
                  <span>
                    {draft.pendingCheck ? "待核对" : "草稿"} · {base(draft.dir)}{" "}
                    · {draft.draft.slice(0, 28)}
                  </span>
                </button>
              )),
            )}
            {[...groups].map(([group, { dir, items }]) => (
              <div key={group}>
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
                    disabled={!unified && a.occupied}
                    onClick={() =>
                      unified ? newTask(dir) : requestProject(a, dir, true)
                    }
                  >
                    <Plus />
                  </button>
                </div>
                {!collapsed.includes(dir) &&
                  items.map(({ v, t }) => (
                    <button
                      key={JSON.stringify([v.key, t.id])}
                      disabled={
                        (v.occupied && (!unified || v.chat.id !== t.id)) ||
                        v.nativeOpening
                      }
                      title={
                        unified
                          ? v.profile.name +
                            " · " +
                            title(t) +
                            " · " +
                            t.id.slice(-6)
                          : title(t)
                      }
                      className={
                        "thread " +
                        (!desk && v === a && t.id === c.id ? "active" : "")
                      }
                      onClick={() => {
                        hideDrawer();
                        if (unified) {
                          intent.current++;
                          select(v.key);
                          if (v.occupied) return;
                        }
                        void v.open(t);
                      }}
                    >
                      {unified && <b className="threadOwner">{letter(v)}</b>}
                      <span>
                        {v.cache.get(t.id)?.draft ? "✎ " : ""}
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
                    : search
                      ? "未找到匹配的会话"
                      : "暂无会话"}
              </div>
            )}
            {scope.some((v) => v.cursor) && (
              <button
                disabled={scope.some((v) => v.loading)}
                onClick={() =>
                  scope.forEach((v) => {
                    if (v.cursor) void v.refresh(true);
                  })
                }
              >
                加载更多
              </button>
            )}
          </div>
          <button
            disabled={!unified && (!a.ready || a.occupied)}
            onClick={() => void openProjectPicker()}
          >
            <FolderPlus />
            打开项目<kbd>Ctrl O</kbd>
          </button>
        </aside>
      )}
      {split && panel && !modal && (
        <button
          className="drawerCover"
          aria-label="收起项目侧栏"
          onClick={() => show(false)}
        />
      )}
      <div className="workspaces">
        {desk && queue ? (
          <DispatchDesk
            queue={queue}
            open={(v) => void enter(v)}
            manage={() => dialog("自动分发")}
            blocked={!!modal}
            sidebar={() => show(!panel)}
            collaborate={() => {
              if (job?.active) {
                dialog("双账号协作");
                return;
              }
              if (
                (job || (teamGoal && teamGoal !== queue.draft.text)) &&
                !confirm("替换当前协作面板中的内容？已保存的历史会话将保留。")
              )
                return;
              setJob(undefined);
              setTeamDir(queue.draft.dir);
              editGoal(queue.draft.text);
              dialog("双账号协作");
            }}
          />
        ) : (
          (split ? pair.map((id) => accounts.get(id)!) : [a]).map((v) => (
            <Workspace
              key={v.key}
              account={v}
              queue={queue?.pair.includes(v) ? queue : undefined}
              all={all}
              active={a === v}
              split={split}
              blocked={!!modal}
              panel={panel}
              show={show}
              enter={enter}
              inputMap={inputs.current}
              switchPane={(other) => {
                if (pair.includes(other.key)) setPair([...pair].reverse());
                void enter(other);
              }}
              activate={() => {
                if (v !== a) {
                  intent.current++;
                  select(v.key);
                }
              }}
              warning={
                v === a
                  ? cleanupPending
                    ? cleanupWarning
                    : config.warning
                  : ""
              }
              retryCleanup={
                v === a && cleanupPending ? retryCleanup : undefined
              }
              clearWarning={() => {
                config.warning = "";
                changed();
              }}
              bindName={projectOwner(v.chat.dir)?.profile.name ?? ""}
              choose={() => void choose(v)}
              limits={limits}
              dialog={(name) => {
                intent.current++;
                select(v.key);
                if (name === "会话用量" || name === "本轮改动")
                  setDetailChat((relayWorker(v) ?? v).chat);
                if (name === "添加账号") return manage();
                if (name === "项目账号")
                  setOwner(links.get(v.chat.dir) ?? v.profile.ownerHash ?? "");
                dialog(name);
              }}
            />
          ))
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
            className={
              modal === "双账号协作"
                ? "modal teamDialog"
                : center
                  ? "modal centerDialog"
                  : modal === "账号管理"
                    ? "modal accountOverview"
                    : "modal"
            }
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
            {modal === "自动分发" ? (
              <LinkPanel
                key={JSON.stringify(
                  all
                    .filter((v) => !v.removedElsewhere && !v.bindingConflict)
                    .map((v) => v.key),
                )}
                all={all}
                active={a}
                queue={queue}
                apply={link}
                manage={overview}
              />
            ) : modal === "双账号协作" ? (
              <TeamPanel
                active={a}
                pair={unified ? queue!.pair.map((v) => v.key) : pair}
                initialDir={teamDir}
                job={job}
                goal={teamGoal}
                edit={editGoal}
                manage={() => dialog("账号管理")}
                start={(run) => {
                  if (job?.active) return;
                  setJob(run);
                  editGoal("");
                  if (unified && queue) {
                    if (
                      teamDir &&
                      queue.draft.text === run.spec.goal &&
                      queue.draft.dir === run.spec.dir
                    )
                      queue.draft = blank(teamDir);
                    select(run.spec.lead.key);
                    dialog("");
                  } else teamView(run);
                  void run.start().then(() => {
                    if (run.phase === "未启动")
                      dialog((current) => current || "双账号协作");
                  });
                }}
                back={() => job && teamView(job)}
                reset={() => {
                  if (job && !job.active) {
                    if (job.visible && !job.summary.answer)
                      editGoal(job.spec.goal);
                    setJob(undefined);
                  }
                }}
              />
            ) : center ? (
              <Suspense fallback={<p role="status">正在加载本机记录…</p>}>
                <ActivityCenter
                  accounts={all}
                  page={modal}
                  setPage={dialog}
                  jump={jump}
                />
              </Suspense>
            ) : modal === "项目账号" ? (
              <div className="projectForm">
                <b>{base(c.dir)}</b>
                <p>{c.dir}</p>
                <label>
                  首选账号
                  <select
                    value={owner}
                    aria-label="首选账号"
                    onChange={(e) => setOwner(e.target.value)}
                  >
                    <option value="">不绑定</option>
                    {all
                      .filter((v) => v.profile.ownerHash)
                      .map((v) => (
                        <option
                          disabled={
                            !v.ready && links.get(c.dir) !== v.profile.ownerHash
                          }
                          key={v.key}
                          value={v.profile.ownerHash}
                        >
                          {v.profile.name}
                          {v.ready ? "" : "（未连接）"}
                        </option>
                      ))}
                  </select>
                </label>
                <p>
                  在本机保存目录和账号标识。下次打开项目时先确认账号，历史、草稿和写入权限不跟随切换。
                </p>
                <div className="tools">
                  {links.get(c.dir) && (
                    <button onClick={() => setOwner("")}>解除绑定</button>
                  )}
                  <div className="grow" />
                  <button
                    className="primary"
                    disabled={
                      !!owner &&
                      !all.some((v) => v.ready && v.profile.ownerHash === owner)
                    }
                    onClick={() => {
                      try {
                        links.bind(localStorage, c.dir, owner);
                        dismiss();
                      } catch {
                        alert("项目账号保存失败，请检查本机存储。");
                      }
                    }}
                  >
                    保存设置
                  </button>
                </div>
              </div>
            ) : modal === "选择项目账号" && project ? (
              <div className="projectForm">
                <b>
                  {base(project.dir)} 的首选账号是{" "}
                  {project.preferred.profile.name}
                </b>
                <p>{project.dir}</p>
                <p>
                  当前账号为 {a.profile.name}
                  。切换账号只会打开项目，原会话和草稿留在原账号。
                  {!project.preferred.ready
                    ? "请先连接首选账号。"
                    : project.preferred.occupied
                      ? "首选账号正在处理任务。"
                      : ""}
                </p>
                <div className="tools">
                  <button
                    disabled={a.occupied || !a.ready}
                    onClick={() => openProject(a, project.dir, project.fresh)}
                  >
                    仍用{a.profile.name}
                  </button>
                  <button
                    className="primary"
                    disabled={
                      !project.preferred.ready ||
                      project.preferred.occupied ||
                      !!project.preferred.failedOpen ||
                      !!project.preferred.chat.pendingCheck
                    }
                    onClick={() =>
                      openProject(
                        project.preferred,
                        project.dir,
                        project.fresh,
                        true,
                      )
                    }
                  >
                    使用{project.preferred.profile.name}打开
                  </button>
                </div>
              </div>
            ) : modal === "续聊日志" ? (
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
              <UsageDetails
                task={
                  detailChat !== execution.chat ||
                  (execution.busy && !execution.turn)
                    ? undefined
                    : execution.chat.task
                }
              />
            ) : modal === "本轮改动" ? (
              <pre>{detailChat === execution.chat && execution.chat.diff}</pre>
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
                          disabled={
                            !!v.team ||
                            v.removedElsewhere ||
                            v.bindingConflict ||
                            v.nativeOpening ||
                            v.nativeAction
                          }
                          onClick={() => manage(v)}
                        >
                          <Pencil />
                        </button>
                        <button
                          disabled={
                            v.occupied || v.nativeOpening || v.nativeAction
                          }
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
                      {v.ready && v.recoverableDrafts && (
                        <div className="storageAlert">
                          检测到此账号的本机加密草稿。
                          <button
                            onClick={async () => {
                              await v.syncDraftSettings(true, true);
                              await save();
                            }}
                          >
                            恢复加密草稿
                          </button>
                        </div>
                      )}
                      {v.ready &&
                        !v.removedElsewhere &&
                        !v.recoverableDrafts && (
                          <div className="draftSettings">
                            <label className="localDraftOption">
                              <input
                                type="checkbox"
                                checked={!!v.profile.saveDrafts}
                                onChange={(e) => {
                                  const enabled = e.target.checked;
                                  if (
                                    !confirm(
                                      enabled
                                        ? v.profile.encryptDrafts
                                          ? "使用当前 Windows 用户加密保存此账号的本机草稿与待核对提问。切换 Windows 用户或设备后可能无法恢复。确定开启？"
                                          : "将此账号的草稿和待核对提问以明文保存在本机，重启后恢复。请勿保存敏感信息。"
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
                            <select
                              aria-label={v.profile.name + "草稿保存方式"}
                              disabled={!!v.profile.saveDrafts}
                              title={
                                v.profile.saveDrafts
                                  ? "如需更改保存方式，需先关闭并清除旧副本。"
                                  : "仅在启用自动保存后生效"
                              }
                              value={
                                v.profile.encryptDrafts ? "windows" : "plain"
                              }
                              onChange={(e) => {
                                v.profile.encryptDrafts =
                                  e.target.value === "windows";
                                save();
                                changed();
                              }}
                            >
                              <option value="plain">本机明文</option>
                              <option value="windows">Windows 加密</option>
                            </select>
                          </div>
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
                    editing.occupied ||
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
                  disabled={pending || editing.occupied || editing.ready}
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
                      disabled={editing.occupied || pending}
                      className="reauth"
                      onClick={() => manage(editing, true)}
                    >
                      <LogIn />
                      {editing.email ? "重新登录" : "使用 ChatGPT 登录"}
                    </button>
                    <div className="tools">
                      <button
                        disabled={
                          accounts.size === 1 || editing.occupied || pending
                        }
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
