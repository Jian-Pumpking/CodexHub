import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowUpRight,
  CircleAlert,
  CircleCheck,
  CirclePause,
  Clock3,
  ListChecks,
  Search,
  ShieldCheck,
  Square,
  Trash2,
  ChartNoAxesCombined,
} from "lucide-react";
import {
  base,
  title,
  type Account,
  type Conversation,
  type Entry,
} from "./client";
import { Elapsed, status } from "./MonitorPanel";
import { NotificationToggle } from "./AccountCenter";
import { elapsed, outcomes, type Outcome } from "./monitor";
import { failureLabels, type TaskRecord } from "./statistics";
import { UsageCenter } from "./UsageCenter";
import "./centers.css";

export type CenterPage = "任务中心" | "用量统计";
type Navigation = (
  account: Account,
  thread: string,
  chat?: Conversation,
) => void;
type Kind = Outcome | "running" | "remote" | "approval" | "pending" | "unsent";
type Row = {
  account: Account;
  thread: string;
  turn?: string;
  kind: Kind;
  chat?: Conversation;
  record?: TaskRecord;
};
type Filter = "全部" | "执行中" | "待审批" | "异常" | "已完成" | "已停止";
const icons = {
  running: Activity,
  remote: Activity,
  approval: ShieldCheck,
  pending: Clock3,
  unsent: CircleAlert,
  completed: CircleCheck,
  failed: CircleAlert,
  interrupted: CirclePause,
};
const labels = {
  running: "执行中",
  remote: "其他窗口处理中",
  approval: "待审批",
  pending: "待核对",
  unsent: "未发送",
  ...outcomes,
};
const tabs: Filter[] = ["全部", "执行中", "待审批", "异常", "已完成", "已停止"];
function category(kind: Kind): Filter {
  if (kind === "failed" || kind === "pending" || kind === "unsent")
    return "异常";
  return kind === "running" || kind === "remote"
    ? "执行中"
    : kind === "approval"
      ? "待审批"
      : kind === "completed"
        ? "已完成"
        : "已停止";
}
function liveRows(group: Account[]) {
  const live: Row[] = [];
  for (const account of group) {
    if (account.hideHistory || account.removedElsewhere) continue;
    const chat = account.chat;
    if (
      account.ready &&
      (account.turn || account.taskSending || account.approval.length) &&
      !chat.pendingCheck
    ) {
      live.push({
        account,
        thread: chat.id,
        chat,
        turn: account.turn,
        kind: account.approval.length ? "approval" : "running",
      });
    }
    for (const c of new Set([chat, ...account.cache.values()])) {
      if (account.ready && c.otherWindow) {
        live.push({ account, thread: c.id, chat: c, kind: "remote" });
        continue;
      }
      if (
        account.ready &&
        c.sendError &&
        !c.pendingCheck &&
        (c === chat ? !account.taskSending && !account.turn : !!c.draft)
      ) {
        live.push({ account, thread: c.id, chat: c, kind: "unsent" });
      }
      if (c.pendingCheck)
        live.push({
          account,
          thread: c.id,
          chat: c,
          turn: c.pendingCheck.turnId,
          kind: "pending",
        });
    }
  }
  return live.sort(
    (a, b) => Number(b.kind === "approval") - Number(a.kind === "approval"),
  );
}
const clock = (t: number) =>
  new Date(t).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
function rowModel(row: Row) {
  if (row.record) return row.record.model;
  if (
    row.account.turn &&
    row.chat === row.account.chat &&
    !row.chat?.pendingCheck
  )
    return row.chat?.task?.model || row.chat?.model || row.chat?.savedModel;
  return row.chat?.model || row.chat?.savedModel;
}
function describe(row: Row, index?: Map<string, Entry>) {
  const { account, chat, thread } = row;
  if (row.record?.ephemeral)
    return { dir: "", name: "临时接力", project: "结果在原会话" };
  if (!account.ready)
    return { dir: "", name: "待核对会话", project: "连接后查看" };
  const current = chat ?? account.cache.get(thread);
  const entry = index
    ? index.get(thread)
    : account.list.find((t) => t.id === thread);
  const dir = current?.dir || entry?.cwd || "";
  const name = entry ? title(entry) : current?.name || "历史会话";
  const project = base(dir) || "项目未加载";
  return { dir, name, project };
}

function TaskLine({ row, jump }: { row: Row; jump: Navigation }) {
  const { account: a, kind, thread, turn, record: r, chat } = row;
  const { name, dir, project } = describe(row);
  const Icon = icons[kind];
  const running = kind === "running" || kind === "approval";
  const blocked =
    a.busy && (thread !== a.chat.id || (!!chat && chat !== a.chat));
  const model = rowModel(row);
  const task = running && a.turn ? a.chat.task : undefined;
  const more = r?.failure
    ? failureLabels[r.failure]
    : kind === "pending"
      ? "请核对原会话"
      : kind === "unsent"
        ? chat?.sendError
        : undefined;
  const code = thread ? thread.slice(-6) : "新会话";
  const action = !a.ready
    ? "重新连接"
    : kind === "approval"
      ? "处理审批"
      : kind === "pending"
        ? "去核对"
        : running
          ? "查看任务"
          : "查看会话";
  return (
    <div
      className={"taskLine " + (kind === "approval" ? "waitingApproval" : kind)}
      data-kind={kind}
    >
      <div className="who">
        <b>{a.profile.name}</b>
        <small title={dir}>{project}</small>
      </div>
      <div className="what">
        <b title={name}>{name}</b>
        <small title={"会话 " + thread + (turn ? " · 任务 " + turn : "")}>
          {r ? clock(r.end) + " · " : ""}
          {code}
          {turn ? " / " + turn.slice(-6) : ""}
          {model ? " · " + model : ""}
        </small>
      </div>
      <div className="how">
        <strong>
          <Icon />
          {running ? status(a) : labels[kind]}
        </strong>
        {more && <small title={more}>{more}</small>}
      </div>
      <div className="when">
        {task ? (
          <Elapsed task={task} />
        ) : r?.duration === undefined ? (
          "—"
        ) : (
          elapsed(r.duration)
        )}
        {r?.counts?.totalTokens !== undefined && (
          <small title={r.partial ? "仅最近一次调用" : "本轮新增用量"}>
            {r.partial ? "≥ " : ""}
            {r.counts.totalTokens.toLocaleString()} Token
          </small>
        )}
      </div>
      <div className="rowActions">
        {r?.ephemeral ? (
          <small>仅计入用量</small>
        ) : (
          <button
            disabled={blocked || (!a.ready && a.busy)}
            title={blocked ? "请等待该账号当前任务结束" : action + " · " + code}
            onClick={() => jump(a, thread, chat)}
          >
            {action}
            <ArrowUpRight />
          </button>
        )}
        {running && turn && (
          <button
            className="rowStop"
            aria-label={"停止" + a.profile.name + "任务"}
            title="停止此任务"
            onClick={() => {
              if (
                confirm("停止 " + a.profile.name + " 的当前任务？") &&
                a.turn === turn &&
                a.chat.id === thread
              )
                void a.stop();
            }}
          >
            <Square />
          </button>
        )}
      </div>
    </div>
  );
}

function Tasks({
  group,
  history,
  jump,
}: {
  group: Account[];
  history: Row[];
  jump: Navigation;
}) {
  const [query, search] = useState(""),
    [filter, choose] = useState<Filter>("全部"),
    [page, show] = useState(0);
  const live = liveRows(group);
  const term = query.trim().toLowerCase();
  const threads = term
    ? new Map(group.map((a) => [a, new Map(a.list.map((e) => [e.id, e]))]))
    : undefined;
  const rows = [...live, ...history].filter((r) => {
    if (!term) return true;
    const { name, dir } = describe(r, threads?.get(r.account));
    return [
      r.account.profile.name,
      r.thread,
      r.turn,
      name,
      dir,
      rowModel(r),
      r.record?.failure && failureLabels[r.record.failure],
    ]
      .join(" ")
      .toLowerCase()
      .includes(term);
  });
  const counts: Record<Filter, number> = {
    全部: rows.length,
    执行中: 0,
    待审批: 0,
    异常: 0,
    已完成: 0,
    已停止: 0,
  };
  for (const row of rows) counts[category(row.kind)]++;
  const visible =
    filter === "全部" ? rows : rows.filter((r) => category(r.kind) === filter);
  const size = 20,
    pages = Math.max(1, Math.ceil(visible.length / size)),
    index = Math.min(page, pages - 1);
  return (
    <>
      <div className="taskFilters">
        <div className="filterTabs">
          {tabs.map((label) => (
            <button
              key={label}
              aria-pressed={label === filter}
              onClick={() => {
                choose(label);
                show(0);
              }}
            >
              {label} <b>{counts[label]}</b>
            </button>
          ))}
        </div>
        <label className="taskSearch">
          <Search />
          <input
            aria-label="搜索任务"
            placeholder="项目、会话或 ID"
            title="可搜索账号、项目、会话、模型、失败分类或 ID"
            value={query}
            onChange={(e) => {
              search(e.target.value);
              show(0);
            }}
          />
        </label>
      </div>
      <div className="taskTable">
        <div className="taskLine titles">
          <span>账号 / 项目</span>
          <span>会话 / 结束时间</span>
          <span>状态</span>
          <span>用时 / 用量</span>
          <span>操作</span>
        </div>
        {!visible.length && (
          <div className="noRows">
            <ListChecks />
            <b>
              {term || filter !== "全部" ? "没有匹配的任务" : "暂无任务记录"}
            </b>
            <span>
              {term || filter !== "全部"
                ? "换个关键词或筛选条件试试"
                : "连接账号并提交任务后，可在此查看进度与历史。"}
            </span>
          </div>
        )}
        {visible.slice(index * size, index * size + size).map((r) => (
          <TaskLine
            key={JSON.stringify([
              r.account.key,
              r.thread || r.chat?.dir,
              r.turn,
              r.kind,
            ])}
            row={r}
            jump={jump}
          />
        ))}
      </div>
      <div className="taskBottom">
        <NotificationToggle />
        {pages > 1 && (
          <div className="pages">
            <button disabled={!index} onClick={() => show(index - 1)}>
              上一页
            </button>
            {index + 1} / {pages}
            <button
              disabled={index >= pages - 1}
              onClick={() => show(index + 1)}
            >
              下一页
            </button>
          </div>
        )}
      </div>
    </>
  );
}

export default function ActivityCenter({
  accounts,
  page,
  setPage,
  jump,
}: {
  accounts: Account[];
  page: CenterPage;
  setPage: (name: CenterPage) => void;
  jump: Navigation;
}) {
  const [selected, select] = useState(""),
    [busy, setBusy] = useState(false);
  const group = accounts.filter((a) => !selected || a.key === selected);
  const connected = group.filter((a) => a.ready && !a.removedElsewhere);
  const changes = JSON.stringify(
    connected.map((a) => [a.key, a.journal.revision]),
  );
  const history = useMemo<Row[]>(
    () =>
      connected
        .flatMap((account) =>
          account.journal.entries.map((record) => ({
            account,
            record,
            thread: record.thread,
            turn: record.turn,
            kind: record.outcome,
          })),
        )
        .sort((a, b) => b.record!.end - a.record!.end),
    [changes],
  );
  useEffect(() => {
    // Refresh other windows' committed records when opening either center.
    for (const v of accounts)
      if (v.ready && v.profile.ownerHash)
        void v.journal.load(v.profile.ownerHash);
  }, []);
  async function clear() {
    if (
      !connected.length ||
      busy ||
      !confirm(
        "清除" +
          (selected ? connected[0].profile.name : "所有已连接账号") +
          "在本机的任务历史和用量统计？原会话、草稿和运行中的任务均保留。",
      )
    )
      return;
    setBusy(true);
    try {
      const results = await Promise.allSettled(
        connected.map((v) => v.journal.clear()),
      );
      if (results.some((r) => r.status === "rejected"))
        alert("部分账号的本机记录未能清除，请检查本机存储后重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="activityCenter">
      <div className="centerNav">
        <div className="viewTabs">
          <button
            aria-pressed={page === "任务中心"}
            onClick={() => setPage("任务中心")}
          >
            <ListChecks />
            任务
          </button>
          <button
            aria-pressed={page === "用量统计"}
            onClick={() => setPage("用量统计")}
          >
            <ChartNoAxesCombined />
            用量
          </button>
        </div>
        <div className="grow" />
        <select
          aria-label="统计账号"
          value={selected}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">全部账号</option>
          {accounts.map((a) => (
            <option key={a.key} value={a.key}>
              {a.profile.name}
              {a.ready ? "" : " · 未连接"}
            </option>
          ))}
        </select>
        <button
          title="清除所选已连接账号的任务历史与用量"
          disabled={busy || !history.length}
          onClick={clear}
        >
          <Trash2 />
          清除记录
        </button>
      </div>
      {group
        .filter((a) => a.journal.error)
        .map((a) => (
          <div role="alert" className="storageAlert" key={a.key}>
            {a.profile.name} · {a.journal.error}
            <button
              disabled={!a.ready}
              onClick={() => void a.journal.load(a.profile.ownerHash!)}
            >
              重试同步
            </button>
          </div>
        ))}
      {page === "任务中心" ? (
        <Tasks key={selected} group={group} history={history} jump={jump} />
      ) : (
        <UsageCenter accounts={connected} history={history} />
      )}
      <small className="privacyLine">
        仅显示已验证连接的账号历史。每账号在本机保留最近 5,000
        条任务的标识、时间、模型、结果和用量，不保存提问、回复、命令或项目路径。
      </small>
    </div>
  );
}
