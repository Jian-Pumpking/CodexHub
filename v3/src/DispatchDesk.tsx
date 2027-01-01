import { useRef, useState } from "react";
import {
  ArrowUp,
  ChevronRight,
  Cpu,
  FolderOpen,
  Link2,
  ListOrdered,
  PanelLeft,
  Route,
  ShieldCheck,
  UsersRound,
  X,
} from "lucide-react";
import { Account, base, changed, pick } from "./client";
import {
  canLink,
  DispatchQueue,
  dispatchModels,
  quotaReady,
  verified,
} from "./dispatch";
import { letter, effortName } from "./Workspace";
import { sameProject } from "./projects";
import { status } from "./MonitorPanel";
import "./dispatch.css";

export function LinkPanel({
  all,
  active,
  queue,
  apply,
  manage,
}: {
  all: Account[];
  active: Account;
  queue?: DispatchQueue;
  apply: (pair?: [Account, Account]) => void;
  manage: () => void;
}) {
  const options = all.filter((a) => !a.removedElsewhere && !a.bindingConflict);
  const linked = queue?.intact ? queue : undefined;
  const [first, setFirst] = useState(
    linked?.pair[0] ?? (options.includes(active) ? active : options[0]),
  );
  const [second, setSecond] = useState(
    linked?.pair[1] ??
      options.find((a) => a !== first && a.ready) ??
      options.find((a) => a !== first),
  );
  const selected = [first, second];
  const ready = canLink(first, second);
  const same = linked?.pair[0] === first && linked.pair[1] === second;
  return (
    <div className="dispatchForm">
      <p>
        关联两个独立登录的账号。新任务自动交给其中一个执行，优先使用项目首选账号。任务和所选目录会发给执行账号。
      </p>
      {queue && (!linked || (queue.dirty && !queue.ready)) && (
        <div role="alert">
          <p>
            {linked
              ? "关联账号未就绪，已暂停自动分发。"
              : "原关联已失效，已停止自动分发。"}
            {queue.dirty && "请复制待发内容后再更改关联。"}
          </p>
          {[queue.draft, ...queue.waiting.map((job) => job.request)].map(
            (r, i) =>
              r.text.trim() && (
                <label key={i}>
                  {i ? "排队任务 " + i : "新任务草稿"} · {r.dir}
                  <textarea
                    readOnly
                    value={r.text}
                    onFocus={(e) => e.currentTarget.select()}
                  />
                </label>
              ),
          )}
        </div>
      )}
      {selected.map((a, i) => (
        <label key={i}>
          {i ? "第二个账号" : "第一个账号"}
          <select
            aria-label={i ? "第二个账号" : "第一个账号"}
            value={a?.key ?? ""}
            onChange={(e) => {
              const next = options.find((v) => v.key === e.target.value)!;
              if (i) setSecond(next);
              else setFirst(next);
            }}
          >
            {!a && <option value="">请选择</option>}
            {options.map((v) => (
              <option
                key={v.key}
                value={v.key}
                disabled={v === selected[1 - i]}
              >
                {letter(v)} · {v.profile.name} ·{" "}
                {verified(v) ? v.email : status(v)}
              </option>
            ))}
          </select>
        </label>
      ))}
      <p>
        原会话默认由原账号继续。仅在确认接力后共享最近的对话。组合保存在本机，两个账号的登录和额度仍独立。
      </p>
      {!ready &&
        (selected.some((a) => !a || a.needsLogin || a.hideHistory) ? (
          <button className="primary" onClick={manage}>
            管理账号并登录
          </button>
        ) : (
          <button
            disabled={selected.some((a) => a?.busy && !a.ready)}
            className="primary"
            onClick={() => {
              for (const a of selected) if (a && !a.ready) void a.connect();
            }}
          >
            连接所选账号
          </button>
        ))}
      {selected.map(
        (a) =>
          a?.error &&
          !a.ready && (
            <p key={a.key} role="alert">
              {a.profile.name} · {a.error}
            </p>
          ),
      )}
      <div className="tools">
        {queue && <button onClick={() => apply()}>取消关联</button>}
        <div className="grow" />
        <button
          className="primary"
          disabled={!ready}
          onClick={() => second && apply([first, second])}
        >
          <Link2 />
          {same ? "进入工作台" : "关联并开启分发"}
        </button>
      </div>
    </div>
  );
}
export function DispatchDesk({
  queue,
  open,
  manage,
  collaborate,
  blocked,
  sidebar,
}: {
  queue: DispatchQueue;
  open: (a: Account) => void;
  manage: () => void;
  collaborate: () => void;
  blocked: boolean;
  sidebar: () => void;
}) {
  const r = queue.draft;
  const input = useRef<HTMLTextAreaElement>(null);
  const [error, setError] = useState("");
  const [picking, setPicking] = useState(false);
  const models = dispatchModels(queue.pair, r.target);
  const model = models.find((m) => m.id === r.model);
  const plan = queue.decide(r);
  const send = () => {
    if (queue.draft !== r || picking || !r.text.trim()) return;
    const decision = queue.submit(r);
    if (decision.account) open(decision.account);
    else if (!decision.queue) setError(decision.reason);
    else {
      setError("");
      input.current?.focus();
    }
  };
  const choose = async () => {
    setPicking(true);
    try {
      const dir = await pick();
      if (dir && queue.draft === r && input.current) {
        if (!sameProject(dir, r.dir)) r.writable = false;
        r.dir = dir;
        changed();
      }
    } catch {
      setError("未能打开目录选择器，请重试。");
    } finally {
      setPicking(false);
    }
  };
  return (
    <div
      className="workspace dispatchDesk"
      inert={blocked}
      aria-label="统一工作台"
      role="region"
    >
      <header>
        <button title="侧栏" onClick={sidebar}>
          <PanelLeft />
        </button>
        <strong>统一工作台</strong>
        <ChevronRight />
        <span>新任务</span>
        <div className="grow" />
        <button onClick={manage}>
          <Link2 />
          关联设置
        </button>
      </header>
      <div className="log">
        <div className="dispatchBody">
          <h2>新任务</h2>
          <p>选择项目，交给空闲账号。继续已有对话请从侧栏打开原记录。</p>
          <div className="dispatchPair">
            {queue.pair.map((a) => (
              <button
                key={a.key}
                onClick={() => open(a)}
                title={a.profile.name + " · " + status(a)}
              >
                <b>{letter(a)}</b>
                <span>
                  <strong>{a.profile.name}</strong>
                  <small>
                    {!a.ready
                      ? "未连接"
                      : a.occupied
                        ? status(a)
                        : quotaReady(a)
                          ? "空闲"
                          : a.quotaBlocked
                            ? "额度已用完"
                            : "待核对额度"}
                  </small>
                </span>
                <small>
                  {a.ready && a.quota !== undefined ? a.quota + "%" : ""}
                </small>
                <ChevronRight />
              </button>
            ))}
          </div>
          <div className="composer">
            <textarea
              autoFocus
              ref={input}
              aria-label="新任务内容"
              placeholder="描述新任务，Enter 发送，Shift + Enter 换行"
              value={r.text}
              onChange={(e) => {
                r.text = e.target.value;
                setError("");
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
                  if (!r.dir && !picking) void choose();
                  else send();
                }
              }}
            />
            <div className="tools dispatchTools">
              <button
                title={r.dir || "选择项目"}
                aria-label="选择任务项目"
                disabled={picking}
                onClick={() => void choose()}
              >
                <FolderOpen />
                <span>{base(r.dir) || "选择项目"}</span>
              </button>
              <label title="项目权限">
                <ShieldCheck />
                <select
                  aria-label="任务权限"
                  value={r.writable ? "write" : "read"}
                  onChange={(e) => {
                    r.writable = e.target.value === "write";
                    changed();
                  }}
                >
                  <option value="read">只读</option>
                  <option value="write">项目可写</option>
                </select>
              </label>
              <label>
                <Cpu />
                <select
                  aria-label="任务模型"
                  value={r.model}
                  onChange={(e) => {
                    r.model = e.target.value;
                    r.effort =
                      models.find((m) => m.id === r.model)?.recommended || "";
                    changed();
                  }}
                >
                  <option value="">默认模型</option>
                  {r.model && !model && (
                    <option value={r.model} disabled>
                      {r.model}（不可用）
                    </option>
                  )}
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>
              {model && (!!model.efforts.length || !!r.effort) && (
                <label>
                  <select
                    aria-label="任务推理强度"
                    value={r.effort}
                    onChange={(e) => {
                      r.effort = e.target.value;
                      changed();
                    }}
                  >
                    <option value="">默认强度</option>
                    {r.effort && !model.efforts.includes(r.effort) && (
                      <option value={r.effort} disabled>
                        {effortName(r.effort)}（不可用）
                      </option>
                    )}
                    {model.efforts.map((e) => (
                      <option key={e} value={e}>
                        {effortName(e)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            <div className="tools dispatchActions">
              <label>
                <Route />
                <select
                  aria-label="分发方式"
                  value={r.target}
                  onChange={(e) => {
                    r.target = e.target.value;
                    const next = dispatchModels(queue.pair, r.target).find(
                      (m) => m.id === r.model,
                    );
                    if (!next?.efforts.includes(r.effort)) r.effort = "";
                    changed();
                  }}
                >
                  <option value="">自动分发</option>
                  {queue.pair.map((a) => (
                    <option key={a.key} value={a.key}>
                      指定 {letter(a)} · {a.profile.name}
                    </option>
                  ))}
                </select>
              </label>
              <span className="grow" role="status" title={plan.reason}>
                {plan.account
                  ? "交给 " +
                    letter(plan.account) +
                    " · " +
                    plan.account.profile.name
                  : plan.reason}
              </span>
              <button
                title="转到双账号协作并确认分工"
                disabled={!r.text.trim() || !r.dir || picking}
                onClick={collaborate}
              >
                <UsersRound />
                协作
              </button>
              <button
                className="primary"
                aria-label={plan.queue ? "加入队列" : "发送任务"}
                disabled={
                  !r.text.trim() || picking || (!plan.account && !plan.queue)
                }
                onClick={send}
              >
                {plan.queue ? <ListOrdered /> : <ArrowUp />}
                {plan.queue ? "排队" : "发送"}
              </button>
            </div>
          </div>
          {error && <p role="alert">{error}</p>}
          <small>
            新任务草稿和等待队列仅在本窗口保留。两个账号都忙时可排队，任务开始后不会自动重发。
          </small>
          {!!queue.waiting.length && (
            <div className="dispatchWaiting">
              <strong>等待队列 · {queue.waiting.length}</strong>
              {queue.waiting.map((job) => (
                <div key={job.id} className="tools">
                  <span title={job.request.dir + " · " + job.request.text}>
                    <strong>{job.request.text}</strong>
                    <small>
                      {base(job.request.dir)} ·{" "}
                      {job.paused || queue.decide(job.request, job).reason}
                    </small>
                  </span>
                  <button
                    title={
                      r.text.trim()
                        ? "请先处理输入框中的内容"
                        : "取回并暂停排队"
                    }
                    disabled={!!r.text.trim() || picking}
                    onClick={() => {
                      queue.take(job.id, true);
                      setError("");
                      input.current?.focus();
                    }}
                  >
                    取回
                  </button>
                  <button
                    aria-label="移除任务"
                    onClick={() => {
                      if (confirm("从等待队列移除此任务？"))
                        queue.take(job.id, false);
                    }}
                  >
                    <X />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
