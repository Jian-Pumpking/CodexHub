import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import {
  memo,
  useCallback,
  useEffect,
  useState,
  useRef,
  useLayoutEffect,
} from "react";
import { createRoot } from "react-dom/client";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import {
  ArrowUp,
  ArrowDown,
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
  Copy,
  Moon,
  Sun,
  X,
  LogOut,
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
  accounts,
  base,
  changed,
  pick,
  title,
  updates,
  type Entry,
  type Profile,
  type Message,
} from "./client";
import "./style.css";

const profiles: Profile[] = JSON.parse(localStorage.hubProfiles || "null") || [
  { key: "a", name: "主账号", home: "~/.codex" },
  { key: "b", name: "副账号", home: "~/.codex-second" },
];
for (const p of profiles) accounts.set(p.key, new Account(p));
const save = () =>
  (localStorage.hubProfiles = JSON.stringify(
    [...accounts.values()].map((a) => a.profile),
  ));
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
          <Markdown
            remarkPlugins={[gfm]}
            components={{
              img: ({ alt }) => <span>{alt || "图片"}</span>,
              a: ({ children, href }) => (
                <span title={href}>
                  {children} {href}
                </span>
              ),
            }}
          >
            {m.text}
          </Markdown>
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
function App() {
  const [, update] = useState(0),
    [key, select] = useState(profiles[0].key);
  const a = accounts.get(key)!,
    c = a.chat,
    all = [...accounts.values()];
  const [dark, theme] = useState(localStorage.hubTheme === "dark"),
    [panel, show] = useState(true);
  const [modal, dialog] = useState(""),
    [edit, form] = useState<Profile>({ name: "", home: "", key: "" });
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
      if (a.busy || a.chat !== c) return;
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
  useEffect(() => {
    if (!a.ready || !a.quotaBlocked || !a.usage.resetAt) return;
    const delay = a.usage.resetAt * 1000 - Date.now();
    if (delay <= 0 || delay > 2147400000) return;
    const handle = window.setTimeout(() => void a.refreshQuota(), delay + 2000);
    return () => window.clearTimeout(handle);
  }, [a, a.ready, a.quotaBlocked, a.usage.resetAt]);
  useEffect(() => {
    const render = () => update((n) => n + 1);
    const win = getCurrentWindow();
    const unlisten = win.onCloseRequested(async (e) => {
      e.preventDefault();
      if (
        [...accounts.values()].some((v) => v.busy || v.dirty) &&
        !confirm("退出会中断进行中的任务并清除草稿，确定退出？")
      )
        return;
      await Promise.allSettled([...accounts.values()].map((v) => v.close()));
      await win.destroy();
    });
    updates.addEventListener("update", render);
    return () => {
      updates.removeEventListener("update", render);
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
  useEffect(() => {
    if (input.current) {
      input.current.style.height = "auto";
      input.current.style.height = input.current.scrollHeight + "px";
    }
  }, [c, c.draft, a.ready]);
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") dialog("");
      if (modal || !e.ctrlKey) return;
      if (e.key === "Tab") {
        e.preventDefault();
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
    if (a.busy) return;
    const dir = await pick();
    if (!dir || !a.ready || a.busy || a.chat !== c) return;
    a.fresh(dir, true);
    input.current?.focus();
  }
  function manage(v?: Account) {
    form(v ? { ...v.profile } : { key: "", name: "", home: "" });
    dialog("账号设置");
  }
  function apply() {
    const name = edit.name.trim(),
      home = edit.home.trim();
    if (!name || !home) return;
    if (edit.key) {
      accounts.get(edit.key)!.profile.name = name;
    } else {
      if (all.some((v) => v.profile.home.toLowerCase() === home.toLowerCase()))
        return alert("该目录已添加");
      const id = crypto.randomUUID();
      accounts.set(id, new Account({ key: id, name, home }));
      select(id);
    }
    save();
    dialog("");
  }
  function remove() {
    const v = accounts.get(edit.key)!;
    if (v.busy || accounts.size === 1) return;
    if (!confirm("移除账号并清除该标签草稿？本地 Codex 文件将保留。")) return;
    void v.close();
    accounts.delete(v.key);
    save();
    if (v === a) select([...accounts.keys()][0]);
    dialog("");
  }
  const approval = a.approval[0];
  const status = (v: Account) =>
    v.approval.length
      ? "待审批"
      : v.doing || (v.ready && v.quotaBlocked ? "额度已用完" : v.status);
  return (
    <main className={dark ? "dark" : ""}>
      <nav>
        <Logo />
        {all.map((v, i) => (
          <button
            key={v.key}
            className={"avatar " + (a === v ? "picked" : "")}
            style={{ background: colors[i % colors.length] }}
            title={v.profile.name + " · " + status(v)}
            onClick={() => {
              v.unread = false;
              select(v.key);
            }}
          >
            {letter(v)}
            <i
              className={
                v.approval.length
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
        <div className="grow" />
        <button
          title="切换主题"
          onClick={() => {
            localStorage.hubTheme = dark ? "light" : "dark";
            theme(!dark);
          }}
        >
          {dark ? <Sun /> : <Moon />}
        </button>
        <button title="账号管理" onClick={() => dialog("账号管理")}>
          <CircleUserRound />
        </button>
      </nav>
      {panel && (
        <aside>
          <button className="identity" onClick={() => dialog("账号管理")}>
            <span>
              <strong>{a.profile.name}</strong>
              <small>{a.email || status(a)}</small>
            </span>
            <ChevronDown />
          </button>
          {a.ready && (
            <div className="quota">
              <span>{a.plan || "ChatGPT"}</span>
              {a.quota !== undefined && (
                <>
                  <progress max="100" value={a.quota} />
                  剩余 {a.quota}%
                </>
              )}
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
            disabled={a.busy}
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
              title="刷新会话"
              disabled={!a.ready || a.loading}
              onClick={() => a.refresh()}
            >
              <RefreshCw className={a.loading ? "spin" : ""} />
            </button>
          </div>
          <div className="tree">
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
                      disabled={a.busy}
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
      <div className="workspace">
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
          <button onClick={() => dialog("账号管理")}>
            <i className={a.ready ? "online" : ""} />
            {a.profile.name} · {status(a)}
          </button>
        </header>
        {(a.error || c.sendError) && (
          <div className="error">
            {a.error || c.sendError}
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
                  : "选择本机已登录的 Codex 账号，连接后继续工作。"}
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
                        <small title={v.profile.home}>{v.profile.home}</small>
                      </span>
                      <button
                        disabled={v.busy && !v.ready}
                        onClick={() => {
                          select(v.key);
                          if (!v.ready) void v.connect();
                        }}
                      >
                        {v.ready ? "进入" : v.busy ? "连接中" : "连接"}
                      </button>
                    </div>
                  ))}
                  <button onClick={() => manage()}>
                    <Plus />
                    添加本地账号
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
                        disabled={a.busy}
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
            {(a.quotaBlocked || a.quotaError) && (
              <div className="quotaAlert" role="status">
                <span>
                  {a.quotaBlocked
                    ? "当前账号额度已用完，可切换账号继续。"
                    : a.quotaError}
                  {a.quotaBlocked &&
                  a.usage.resetAt &&
                  a.usage.resetAt * 1000 > Date.now()
                    ? " 预计恢复时间 " +
                      new Date(a.usage.resetAt * 1000).toLocaleString("zh-CN", {
                        month: "numeric",
                        day: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                      })
                    : ""}
                  {a.quotaBlocked && a.quotaError ? " " + a.quotaError : ""}
                </span>
                <button
                  disabled={a.quotaChecking}
                  onClick={() => a.refreshQuota()}
                >
                  {a.quotaChecking ? "查询中" : "刷新额度"}
                </button>
              </div>
            )}
            {approval && (
              <div className="approval">
                <strong>
                  {approval.method.includes("fileChange")
                    ? "请求修改文件"
                    : "请求执行命令"}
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
            {a.busy && (
              <div className="activity">
                <LoaderCircle className="spin" />
                {a.doing}
              </div>
            )}
            <div className="composer">
              <textarea
                ref={input}
                value={c.draft}
                readOnly={a.busy}
                placeholder="描述任务，或提出问题…"
                onChange={(e) => {
                  c.draft = e.target.value;
                  changed();
                }}
                onKeyDown={(e) => {
                  if (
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
              <div className="tools">
                <button disabled={a.busy} title={c.dir} onClick={choose}>
                  <FolderOpen />
                  <span>{base(c.dir) || "选择项目"}</span>
                  <ChevronDown />
                </button>
                <label>
                  <ShieldCheck />
                  <select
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
                          : "发送"
                    }
                    onClick={() => (c.dir ? a.send() : choose())}
                  >
                    <ArrowUp />
                  </button>
                )}
              </div>
            </div>
            <small>
              {c.id && !c.owned
                ? "首次发送会创建会话副本，仍使用原项目目录"
                : "Enter 发送 · Shift + Enter 换行"}
            </small>
          </footer>
        )}
      </div>
      {modal && (
        <div
          className="shade"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) dialog("");
          }}
        >
          <div className="modal">
            <header>
              <strong>{modal}</strong>
              <div className="grow" />
              <button onClick={() => dialog("")}>
                <X />
              </button>
            </header>
            {modal === "本轮改动" ? (
              <pre>{c.diff}</pre>
            ) : modal === "账号管理" ? (
              <>
                {all.map((v) => (
                  <div className="card" key={v.key}>
                    <span>
                      <strong>
                        {v.profile.name} · {status(v)}
                      </strong>
                      <small>{v.email || v.profile.home}</small>
                    </span>
                    <button title="编辑" onClick={() => manage(v)}>
                      <Pencil />
                    </button>
                    <button
                      disabled={v.busy}
                      title={v.ready ? "断开" : "连接"}
                      onClick={() =>
                        v.ready ? void v.close() : void v.connect()
                      }
                    >
                      {v.ready ? <LogOut /> : <Plug />}
                    </button>
                    <button
                      onClick={() => {
                        select(v.key);
                        dialog("");
                      }}
                    >
                      切换
                    </button>
                  </div>
                ))}
                <button onClick={() => manage()}>
                  <Plus />
                  添加账号
                </button>
              </>
            ) : (
              <>
                <p>账号名称</p>
                <input
                  maxLength={24}
                  value={edit.name}
                  onChange={(e) => form({ ...edit, name: e.target.value })}
                />
                <p>已登录的 CODEX_HOME 目录</p>
                <button
                  disabled={!!edit.key}
                  onClick={async () => {
                    const home = await pick();
                    if (home) form({ ...edit, home });
                  }}
                >
                  <FolderOpen />
                  {edit.home || "选择本地目录"}
                </button>
                <p>仅保存名称和目录。不同账号仍共享 Windows 文件访问权限。</p>
                <div className="tools">
                  {edit.key && (
                    <button
                      disabled={
                        accounts.size === 1 || accounts.get(edit.key)?.busy
                      }
                      onClick={remove}
                    >
                      <Trash2 />
                      移除
                    </button>
                  )}
                  <div className="grow" />
                  <button
                    className="primary"
                    disabled={!edit.name.trim() || !edit.home}
                    onClick={apply}
                  >
                    保存
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
