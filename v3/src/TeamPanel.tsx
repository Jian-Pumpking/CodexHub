import { useState, useEffect } from "react";
import {
  FolderOpen,
  ArrowRight,
  CheckCircle2,
  Copy,
  Play,
  Square,
} from "lucide-react";
import { pick, accounts, type Account } from "./client.ts";
import {
  plan,
  teamBlock,
  TeamRun,
  type TeamPart,
  type TeamMode,
} from "./collaboration.ts";
import { elapsed } from "./monitor.ts";
import "./team.css";

type Props = {
  initialDir?: string;
  active: Account;
  pair: string[];
  job?: TeamRun;
  goal: string;
  edit: (value: string) => void;
  manage: () => void;
  start: (job: TeamRun) => void;
  back: () => void;
  reset: () => void;
};
const modes = [
  ["read", "双方只读"],
  ["lead", "仅主账号可写"],
  ["split", "分目录写入"],
] as const;
function Result({ p, account }: { p: TeamPart; account: Account }) {
  const [copied, setCopied] = useState("");
  const task = p.task,
    total = task?.usage?.total.totalTokens,
    before = task?.baseline?.totalTokens;
  const live = p.status === "执行中" || p.status === "正在提交";
  return (
    <section className="teamResult">
      <div className="teamLine">
        <b>{account.profile.name}</b>
        <span className="grow" />
        {task && (
          <small>
            {elapsed(task.time())}{" "}
            {total !== undefined &&
              " · " +
                (total - (before ?? 0)).toLocaleString() +
                (before === undefined ? " 会话 tokens" : " tokens")}
          </small>
        )}
        <strong>
          {live && account.approval.length ? "等待审批" : p.status}
        </strong>
      </div>
      <div>{p.role}</div>
      {p.error && <div role="alert">{p.error}</div>}
      {p.answer && (
        <>
          <pre>{p.answer}</pre>
          <button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(p.answer);
                setCopied("已复制");
              } catch {
                setCopied("请手动复制");
              }
            }}
          >
            <Copy />
            {copied || "复制结果"}
          </button>
        </>
      )}
    </section>
  );
}
function Progress({ job, back, reset }: Props & { job: TeamRun }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!job.active) return;
    const t = window.setInterval(() => tick((x) => x + 1), 1000);
    return () => window.clearInterval(t);
  }, [job.active]);
  const { lead, peer, goal } = job.spec;
  return (
    <div className="teamForm">
      <div className="teamLine teamStage">
        <strong>{job.cancelled && job.active ? "正在停止" : job.phase}</strong>
        <span title={job.visible ? goal : undefined}>
          {job.visible ? goal : "账号状态变化，结果已隐藏"}
        </span>
      </div>
      {job.visible && (
        <>
          {(job.summary.answer ||
            job.phase === "汇总结果" ||
            job.summary.error) && <Result p={job.summary} account={lead} />}
          <div className="teamGrid">
            {job.parts.map((p, i) => (
              <Result key={i} p={p} account={i ? peer : lead} />
            ))}
          </div>
          {job.parts[1].answer.length > 12000 && (
            <small>汇总仅引用协作答复的前 12,000 个字符。</small>
          )}
          {job.problem && !job.cancelled && (
            <div role="alert">{job.problem}</div>
          )}
        </>
      )}
      <div className="teamLine">
        {job.active ? (
          <button disabled={job.cancelled} onClick={() => job.stop()}>
            <Square />
            停止协作
          </button>
        ) : (
          <button onClick={reset}>新协作</button>
        )}
        <span className="grow" />
        {job.visible && (
          <button className="primary" onClick={back}>
            返回双栏
            <ArrowRight />
          </button>
        )}
      </div>
    </div>
  );
}
export function TeamPanel(props: Props) {
  const { job, active, pair, goal, edit, start, manage } = props;
  const all = [...accounts.values()].filter((a) => !a.removedElsewhere);
  const others = all.filter((a) => a !== active);
  const [lead, setLead] = useState(active);
  const [peer, setPeer] = useState(
    others.find((a) => pair.includes(a.key)) ??
      others.find((a) => a.ready) ??
      others[0],
  );
  const [mode, setMode] = useState<TeamMode>("read");
  const [dir, setDir] = useState(props.initialDir ?? active.chat.dir);
  const [secondDir, setSecond] = useState("");
  const [error, setError] = useState("");
  if (job) return <Progress {...props} job={job} />;
  if (!peer || all.length < 2)
    return (
      <div className="teamForm">
        需要先添加并连接两个独立账号。
        <button className="primary" onClick={manage}>
          管理账号
        </button>
      </div>
    );
  const spec = { lead, peer, goal, dir, mode, secondDir };
  const issue = teamBlock(spec),
    roles = plan(goal, mode);
  const folder = (second: boolean) => {
    const path = second ? secondDir : dir;
    return (
      <button
        className="teamFolder"
        title={path}
        onClick={async () => {
          try {
            const next = await pick();
            if (next) (second ? setSecond : setDir)(next);
            setError("");
          } catch {
            setError("目录选择失败，请重试");
          }
        }}
      >
        <FolderOpen />
        <span>{path || "选择工作目录"}</span>
      </button>
    );
  };
  return (
    <div className="teamForm">
      <textarea
        autoFocus
        aria-label="共同任务"
        placeholder="输入一个共同任务，例如排查导出失败的原因，给出修复方案和回归用例"
        rows={3}
        value={goal}
        onChange={(e) => edit(e.target.value)}
      />
      <div className="teamLine teamModes">
        {modes.map(([id, name]) => (
          <button
            key={id}
            aria-pressed={mode === id}
            onClick={() => setMode(id)}
          >
            {mode === id && <CheckCircle2 />}
            {name}
          </button>
        ))}
      </div>
      {mode !== "split" && folder(false)}
      <div className="teamGrid">
        {[lead, peer].map((a, i) => {
          const title = i ? "协作账号" : "主账号";
          return (
            <section key={i}>
              <div className="teamLine">
                <strong>{title}</strong>
                <span className="grow" />
                <small>
                  {a.ready
                    ? "剩余 " + (a.quota === undefined ? "未知" : a.quota + "%")
                    : "未连接"}
                </small>
              </div>
              <select
                aria-label={title}
                value={a.key}
                onChange={(e) => {
                  const next = accounts.get(e.target.value)!;
                  if (i) {
                    if (next === lead) setLead(peer);
                    setPeer(next);
                  } else {
                    if (next === peer) setPeer(lead);
                    setLead(next);
                  }
                }}
              >
                {all.map((v) => (
                  <option key={v.key} value={v.key}>
                    {v.profile.name}
                  </option>
                ))}
              </select>
              {mode === "split" && folder(!!i)}
              <div>{roles[i]}</div>
            </section>
          );
        })}
      </div>
      <small>
        两个新会话共享任务，各执行一轮。协作账号的最终答复会发给主账号，再用一轮只读汇总。请勿输入敏感信息。
      </small>
      <div className="teamLine teamActions">
        <button onClick={manage}>管理账号</button>
        <span className="grow" />
        <small role="status">{error || issue}</small>
        <button
          className="primary"
          disabled={!!issue}
          onClick={() => start(new TeamRun(spec))}
        >
          <Play />
          开始协作
        </button>
      </div>
    </div>
  );
}
