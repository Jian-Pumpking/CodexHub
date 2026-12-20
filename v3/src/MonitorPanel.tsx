import { useEffect, useState } from "react";
import {
  Activity,
  Check,
  ChevronDown,
  Circle,
  CircleCheck,
  CirclePause,
  CircleAlert,
  Clock3,
  Gauge,
  Layers3,
  ShieldCheck,
} from "lucide-react";
import type { Account } from "./client";
import { elapsed, outcomes, type TurnMonitor } from "./monitor";

export function status(v: Account) {
  if (v.approval.length) return v.deciding ? "正在提交审批" : "待审批";
  if (v.doing) return v.doing;
  if (!v.ready) return v.status;
  if (v.quotaBlocked) return "额度已用完";
  const outcome = v.chat.task?.outcome;
  return outcome ? outcomes[outcome] : v.status;
}

// Only the small timer nodes tick. Long Markdown replies and history stay put.
export function Elapsed({ task }: { task: TurnMonitor }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (task.outcome) return;
    let timer: number | undefined;
    const watch = () => {
      window.clearInterval(timer);
      if (document.hidden) return;
      tick((n) => n + 1);
      timer = window.setInterval(() => tick((n) => n + 1), 1000);
    };
    watch();
    document.addEventListener("visibilitychange", watch);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", watch);
    };
  }, [task, task.outcome]);
  return <time>{elapsed(task.time())}</time>;
}

export function TaskPanel({ account: a }: { account: Account }) {
  const [expanded, toggle] = useState(false);
  const task = a.chat.task;
  if (!task || (a.busy && !a.turn)) {
    return a.doing ? (
      <div className="activity">
        <Activity />
        {a.doing}
      </div>
    ) : null;
  }
  const waiting = a.approval.length > 0;
  const current =
    !task.outcome && task.plan.find((p) => p.status === "inProgress");
  const done = task.plan.filter((p) => p.status === "completed").length;
  const state = waiting ? "waiting" : (task.outcome ?? "running");
  const Icon = {
    completed: CircleCheck,
    interrupted: CirclePause,
    failed: CircleAlert,
    waiting: ShieldCheck,
    running: Activity,
  }[state];
  const summary = waiting
    ? status(a) +
      (a.approval[0].method.includes("fileChange")
        ? " · 修改文件"
        : " · 执行命令")
    : task.outcome
      ? outcomes[task.outcome]
      : current
        ? current.step
        : a.doing;
  return (
    <div className={"taskPanel " + state}>
      <button
        aria-expanded={expanded}
        className="taskSummary"
        onClick={() => toggle(!expanded)}
      >
        <Icon />
        <span className="taskTitle" title={summary} aria-live="polite">
          {summary}
        </span>
        {task.plan.length > 0 && (
          <span className="stepCount" title="计划中标记为已完成的步骤">
            {done}/{task.plan.length} 步
          </span>
        )}
        <span className="duration">
          已用时 <Elapsed task={task} />
        </span>
        <ChevronDown />
      </button>
      {expanded && (
        <div className="taskDetails">
          {task.plan.length > 0 && (
            <ol>
              {task.plan.map(({ step, status }, i) => {
                const active = !task.outcome && status === "inProgress";
                const finished = status === "completed";
                return (
                  <li key={i} className={active ? "currentStep" : ""}>
                    {finished ? <Check /> : active ? <Activity /> : <Circle />}
                    <span>{step}</span>
                    <small>
                      {finished
                        ? "已完成"
                        : active
                          ? waiting
                            ? "待审批"
                            : "进行中"
                          : task.outcome
                            ? "未确认"
                            : "待处理"}
                    </small>
                  </li>
                );
              })}
            </ol>
          )}
          <div>
            {task.recent.length
              ? "最近活动　" + task.recent.join(" · ")
              : "历史记录仅提供任务状态和用时"}
          </div>
        </div>
      )}
    </div>
  );
}

const number = (n?: number) =>
  n === undefined ? "—" : n.toLocaleString("zh-CN");
const percent = (n?: number) => (n === undefined ? "—" : n + "%");
const speed = (task?: TurnMonitor) =>
  task?.speed === undefined ? "—" : task.speed.toFixed(1) + " token/s";

export function Metrics({
  task,
  open,
}: {
  task?: TurnMonitor;
  open: () => void;
}) {
  const used = task?.context;
  return (
    <button className="metrics" title="查看会话用量与计算方式" onClick={open}>
      <span>
        <i
          className="contextRing"
          aria-hidden="true"
          style={{
            background:
              "conic-gradient(" +
              ((used ?? 0) >= 80 ? "var(--warm)" : "var(--accent)") +
              " " +
              (used ?? 0) +
              "%, var(--line) 0)",
          }}
        />
        上下文已用 <b>{percent(used)}</b>
      </span>
      <span>
        缓存命中 <b>{percent(task?.cacheRate)}</b>
      </span>
      <span>
        输出均速 <b>{speed(task)}</b>
      </span>
      <span className="metricTotal">
        <Layers3 />
        Token <b>{number(task?.usage?.total.totalTokens)}</b>
      </span>
      <ChevronDown />
    </button>
  );
}

export function UsageDetails({ task }: { task?: TurnMonitor }) {
  const data = task?.usage,
    last = data?.last,
    total = data?.total;
  return (
    <div className="usageDetails">
      {!data && (
        <p role="status">
          当前任务还没有可用的 Token 记录。旧会话可能只提供用时。
        </p>
      )}
      <h3>
        <Gauge />
        最近一次模型调用
      </h3>
      <dl>
        <dt>上下文已用</dt>
        <dd>
          {percent(task?.context)}　{number(last?.totalTokens)} /{" "}
          {number(data?.modelContextWindow)}
        </dd>
        <dt>缓存命中</dt>
        <dd>
          {percent(task?.cacheRate)}　{number(last?.cachedInputTokens)} /{" "}
          {number(last?.inputTokens)}
        </dd>
        <dt>输出 Token</dt>
        <dd>{number(last?.outputTokens)}</dd>
      </dl>
      <h3>
        <Layers3 />
        会话累计 Token
      </h3>
      <dl>
        <dt>输入</dt>
        <dd>{number(total?.inputTokens)}</dd>
        <dt>其中缓存输入</dt>
        <dd>{number(total?.cachedInputTokens)}</dd>
        <dt>输出</dt>
        <dd>{number(total?.outputTokens)}</dd>
        <dt>其中推理输出</dt>
        <dd>{number(total?.reasoningOutputTokens)}</dd>
        <dt>合计</dt>
        <dd>{number(total?.totalTokens)}</dd>
      </dl>
      <h3>
        <Clock3 />
        本轮输出均速　{speed(task)}
      </h3>
      <p>
        按本轮新增输出 Token
        除以耗时估算，包含工具执行与审批等待。运行中随用量通知更新，结束后按本轮总耗时计算。缺少起始值或用量时显示「—」。
      </p>
      <p>
        以上统计由 Codex
        提供，与账号剩余额度分开计算。上下文为最近一次用量占模型窗口的比例，缓存命中为缓存输入占输入的比例。
      </p>
    </div>
  );
}
