import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { Usage, explain, quotaMessage } from "./usage.ts";
export type Profile = { key: string; name: string; home: string };
type Packet = Record<string, any>;
export type Entry = {
  id: string;
  cwd: string;
  name?: string;
  preview?: string;
  updatedAt: number;
};
export type Message = {
  role: "user" | "assistant";
  text: string;
  id?: string;
  failure?: string;
  streaming?: boolean;
};
export const updates = new EventTarget();
export const changed = () => updates.dispatchEvent(new Event("update"));
let streamTimer: number | undefined;
function streamChanged() {
  if (streamTimer !== undefined) return;
  streamTimer = window.setTimeout(() => {
    streamTimer = undefined;
    changed();
  }, 80);
}
export const pick = () => invoke<string | null>("folder");
export const base = (dir: string) =>
  dir.split(/[\\/]/).filter(Boolean).pop() || dir;
export const title = (e: Entry) => e.name || e.preview || "未命名会话";
const normalize = (path: string) =>
  path
    .replace(/^\\\\\?\\/, "")
    .replaceAll("/", "\\")
    .replace(/\\+$/, "")
    .toLowerCase();
export class Conversation {
  id = "";
  name = "新会话";
  draft = "";
  writable = false;
  attached = false;
  owned = false;
  diff = "";
  sendError = "";
  failures = new Map<string, string>();
  messages: Message[] = [];
  constructor(public dir: string) {}
}
export const accounts = new Map<string, Account>();
export const listening = listen<{ key: string; epoch: string; msg: Packet }>(
  "codex",
  ({ payload: p }) => {
    const a = accounts.get(p.key);
    if (a && a.epoch === p.epoch) a.receive(p.msg);
  },
).catch(() => {
  throw Error("请在 Tauri 桌面应用中运行");
});

function verifyIdentity(email: string, target?: Account) {
  if (!email?.trim()) throw Error("未能确认登录邮箱，请重新登录。");
  if (target?.email && target.email.toLowerCase() !== email.toLowerCase())
    throw Error(
      "登录邮箱与原账号不一致。请重新选择原邮箱，或通过「＋」添加其他账号。",
    );
  for (const other of accounts.values()) {
    if (
      other !== target &&
      other.ready &&
      other.email.toLowerCase() === email.toLowerCase()
    )
      throw Error(
        "该账号已在其他标签连接。请在浏览器中切换到另一个 ChatGPT 账号后重试。",
      );
  }
}

export class Account {
  epoch = "";
  email = "";
  plan = "";
  error = "";
  status = "离线";
  ready = false;
  needsLogin = false;
  identityConflict = false;
  busy = false;
  doing = "";
  turn = "";
  unread = false;
  readonly usage = new Usage();
  quotaChecking = false;
  quotaError = "";
  private submitted?: Message;
  private turnError?: Packet;
  private checkedReset?: number;
  get canCompose() {
    return this.ready && (!this.busy || !!(this.submitted && this.turn));
  }
  get quota() {
    return this.usage.remaining;
  }
  get quotaBlocked() {
    return this.usage.blocked;
  }
  get sendBlocked() {
    return this.quotaBlocked || this.quotaChecking;
  }
  list: Entry[] = [];
  cursor = "";
  loading = false;
  search = "";
  approval: Packet[] = [];
  deciding?: Packet;
  approvalError = "";
  chat = new Conversation("");
  cache = new Map<string, Conversation>([["new:", this.chat]]);
  get unlistedDrafts() {
    const listed = new Set(this.list.map((t) => t.id));
    return [...this.cache.values()].filter(
      (c) =>
        c !== this.chat && c.dir && c.draft && (!c.id || !listed.has(c.id)),
    );
  }
  restoreDraft(c: Conversation) {
    if (!this.ready || this.busy || !this.unlistedDrafts.includes(c)) return;
    c.writable = c.attached = false;
    this.chat = c;
    this.error = "";
    changed();
  }
  get hasUnassignedDraft() {
    const initial = this.cache.get("new:");
    return initial !== this.chat && !!initial?.draft;
  }
  private seq = 0;
  private calls = new Map<
    number,
    { resolve: (v: Packet) => void; reject: (e: Error) => void }
  >();
  constructor(public profile: Profile) {}
  get key() {
    return this.profile.key;
  }
  get dirty() {
    return !!this.chat.draft || [...this.cache.values()].some((c) => c.draft);
  }
  private write(data: Packet) {
    return invoke("packet", { key: this.key, epoch: this.epoch, data });
  }
  private async rpc(method: string, params: Packet = {}): Promise<Packet> {
    const id = method === "initialize" ? 0 : ++this.seq;
    let timer: number | undefined;
    try {
      return await new Promise<Packet>((resolve, reject) => {
        this.calls.set(id, { resolve, reject });
        timer = window.setTimeout(
          () => reject(Error(method + " 超时，请刷新历史核对结果")),
          method === "account/rateLimits/read" ? 12000 : 60000,
        );
        this.write({ id, method, params }).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      this.calls.delete(id);
    }
  }
  close(reason = "") {
    const epoch = this.epoch;
    if (this.submitted) {
      const failure = this.turnError
        ? explain(this.turnError).message
        : "连接中断，任务状态未知。请先检查历史，避免重复发送。";
      this.markFailed(failure, this.turn);
    }
    this.epoch = "";
    this.ready = false;
    this.busy = false;
    this.loading = false;
    this.status = "离线";
    this.turn = this.doing = "";
    this.clearApprovals();
    this.error = reason;
    this.quotaChecking = false;
    this.quotaError = "";
    this.submitted = this.turnError = undefined;
    for (const m of this.chat.messages) m.streaming = false;
    for (const c of new Set([this.chat, ...this.cache.values()])) {
      c.attached = false;
      c.writable = false;
    }
    for (const call of this.calls.values()) call.reject(Error("已断开"));
    this.calls.clear();
    changed();
    return invoke("disconnect", { key: this.key, epoch });
  }
  async connect() {
    if (this.busy || this.ready) return;
    this.busy = true;
    this.error = "";
    this.needsLogin = false;
    this.identityConflict = false;
    this.status = "连接中";
    changed();
    const epoch = (this.epoch = crypto.randomUUID());
    try {
      await listening;
      const available = await invoke<boolean>("connect", {
        key: this.key,
        home: this.profile.home,
        epoch,
      });
      if (this.epoch !== epoch) return;
      if (available === false) {
        this.needsLogin = true;
        throw Error("尚未设置此账号，请使用 ChatGPT 登录。");
      }
      await this.rpc("initialize", {
        clientInfo: {
          name: "codex_hub",
          title: "Codex Hub",
          version: "3.0.0-alpha.6",
        },
      });
      await this.write({ method: "initialized", params: {} });
      const { account } = await this.rpc("account/read", {
        refreshToken: false,
      });
      if (this.epoch !== epoch) return;
      if (!account?.email || account.type !== "chatgpt") {
        this.needsLogin = true;
        throw Error("此目录还没有可用的 ChatGPT 登录，请先登录。");
      }
      try {
        verifyIdentity(account.email, this);
      } catch (error) {
        this.identityConflict = true;
        this.needsLogin = true;
        throw error;
      }
      this.email = account.email;
      this.plan = account.planType;
      this.ready = true;
      this.status = "已连接";
      this.busy = false;
      const check = this.refreshQuota();
      void this.refresh();
      await check;
    } catch (e) {
      if (this.epoch === epoch) {
        const failure = explain(e);
        if (failure.message.includes("登录已失效")) this.needsLogin = true;
        await this.close(failure.message);
      }
    }
  }
  async checkQuotaReset(now = Date.now()) {
    const reset = this.usage.resetAt;
    if (
      !this.ready ||
      !this.quotaBlocked ||
      this.quotaChecking ||
      !reset ||
      now < reset * 1000 + 2000 ||
      this.checkedReset === reset
    )
      return;
    // One check per reported deadline, even if the server keeps the old limit.
    this.checkedReset = reset;
    await this.refreshQuota();
  }
  async refreshQuota() {
    if (!this.ready || this.quotaChecking) return;
    const epoch = this.epoch,
      revision = this.usage.revision;
    this.quotaChecking = true;
    this.quotaError = "";
    changed();
    try {
      const r = await this.rpc("account/rateLimits/read");
      if (this.epoch !== epoch) return;
      const snapshot = r.rateLimitsByLimitId?.codex ?? r.rateLimits;
      this.usage.update(
        snapshot,
        r.ordinaryUsageAllowed,
        this.usage.revision === revision,
      );
    } catch (error) {
      if (this.epoch === epoch) {
        if (explain(error).quota) this.usage.exhaust();
        else this.quotaError = "额度读取失败，请刷新额度。";
      }
    } finally {
      if (this.epoch === epoch) {
        this.quotaChecking = false;
        changed();
      }
    }
  }
  releaseIdle() {
    for (const c of this.cache.values()) {
      if (c === this.chat) continue;
      // open() reloads history. Keep drafts, failure labels and ownership.
      if (c.messages.length) c.messages = [];
      c.diff = "";
    }
  }
  async refresh(more = false) {
    if (!this.ready || this.loading) return;
    const epoch = this.epoch;
    this.loading = true;
    changed();
    try {
      const r = await this.rpc("thread/list", {
        archived: false,
        currentAccountOnly: true,
        sortKey: "updated_at",
        limit: 60,
        ...(more ? { cursor: this.cursor } : {}),
      });
      if (epoch !== this.epoch) return;
      this.list = [
        ...new Map<string, Entry>(
          [...(more ? this.list : []), ...r.data].map((e) => [e.id, e]),
        ).values(),
      ];
      this.cursor = r.nextCursor || "";
    } catch (e) {
      if (epoch === this.epoch)
        this.error = "会话列表加载失败。" + explain(e).message;
    } finally {
      if (epoch === this.epoch) {
        this.loading = false;
        changed();
      }
    }
  }
  fresh(dir: string, transferDraft = false) {
    if (this.busy) return;
    const previous = this.chat;
    const k = "new:" + normalize(dir);
    if (!this.cache.has(k)) this.cache.set(k, new Conversation(dir));
    this.chat = this.cache.get(k)!;
    if (
      transferDraft &&
      dir &&
      !previous.dir &&
      !previous.id &&
      !this.chat.draft
    ) {
      this.chat.draft = previous.draft;
      previous.draft = "";
    }
    this.error = "";
    changed();
  }
  async open(e: Entry) {
    if (this.busy || !this.ready) return;
    this.busy = true;
    this.doing = "读取会话";
    this.error = "";
    changed();
    const epoch = this.epoch;
    try {
      const { thread } = await this.rpc("thread/read", {
        threadId: e.id,
        includeTurns: true,
      });
      if (epoch !== this.epoch) return;
      if (thread.id !== e.id) throw Error("会话标识不一致");
      const c = this.cache.get(e.id) || new Conversation(thread.cwd);
      c.id = e.id;
      c.name = title(e);
      c.dir = thread.cwd;
      c.attached = false;
      c.writable = false;
      c.messages = [];
      for (const t of thread.turns || []) {
        if (t.status === "completed" || t.status === "interrupted")
          c.failures.delete(t.id);
        const failure =
          c.failures.get(t.id) ??
          (t.status === "failed" ? explain(t.error).message : undefined);
        for (const item of t.items || []) {
          if (item.type === "agentMessage")
            c.messages.push({
              role: "assistant",
              text: item.text,
              id: item.id,
            });
          if (item.type === "userMessage")
            c.messages.push({
              role: "user",
              failure,
              text: item.content
                .map((v: Packet) => (v.type === "text" ? v.text : "[附件]"))
                .join("\n"),
            });
        }
      }
      this.cache.set(e.id, c);
      this.chat = c;
    } catch (err) {
      if (epoch === this.epoch)
        this.error = "打开会话失败。" + explain(err).message;
    } finally {
      if (epoch === this.epoch) {
        this.busy = false;
        this.doing = "";
        changed();
      }
    }
  }
  async send() {
    const c = this.chat,
      text = c.draft;
    if (!text.trim() || !this.ready || this.busy || !c.dir || this.sendBlocked)
      return;
    const epoch = this.epoch;
    this.busy = true;
    this.doing = "准备会话";
    this.error = "";
    c.diff = "";
    c.sendError = "";
    this.turnError = undefined;
    changed();
    let pending: Message | undefined;
    try {
      if (!c.attached) {
        const method = !c.id
          ? "thread/start"
          : c.owned
            ? "thread/resume"
            : "thread/fork";
        const r = await this.rpc(method, {
          cwd: c.dir,
          sandbox: c.writable ? "workspace-write" : "read-only",
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          ...(c.id ? { threadId: c.id } : {}),
        });
        if (this.epoch !== epoch) return;
        const id = r.thread?.id;
        if (
          !id ||
          normalize(r.cwd) !== normalize(c.dir) ||
          r.sandbox?.type !== (c.writable ? "workspaceWrite" : "readOnly") ||
          r.approvalPolicy !== "on-request" ||
          r.approvalsReviewer !== "user" ||
          (method === "thread/resume" && id !== c.id) ||
          (method === "thread/fork" && id === c.id)
        )
          throw Error("未确认工作目录、权限或会话标识，已取消发送");
        // A quota update may arrive while creating a thread. Leave the editor
        // in the original draft slot until it is safe to start a turn.
        if (this.sendBlocked)
          throw Error(
            this.quotaBlocked ? quotaMessage : "正在查询额度，请稍后再发送。",
          );
        if (!c.id) {
          this.cache.delete("new:" + normalize(c.dir));
          c.name = text.trim().slice(0, 52);
        } else if (!c.owned) {
          const original = Object.assign(new Conversation(c.dir), c, {
            draft: "",
            messages: [...c.messages],
            failures: new Map(c.failures),
            writable: false,
          });
          this.cache.set(c.id, original);
          c.name = "副本 · " + c.name;
        }
        c.id = id;
        c.attached = c.owned = true;
        this.cache.set(id, c);
      }
      if (this.epoch !== epoch) return;
      if (this.sendBlocked)
        throw Error(
          this.quotaBlocked ? quotaMessage : "正在查询额度，请稍后再发送。",
        );
      this.doing = "正在发送";
      pending = this.submitted = { role: "user", text };
      c.messages.push(pending);
      c.draft = "";
      changed();
      const r = await this.rpc("turn/start", {
        threadId: c.id,
        input: [{ type: "text", text }],
      });
      if (this.epoch !== epoch || this.submitted !== pending) return;
      if (!r.turn?.id) throw Error("未收到运行标识");
      if (["failed", "completed", "interrupted"].includes(r.turn.status)) {
        this.finish(r.turn);
        return;
      }
      if (this.busy && !this.turn) {
        this.turn = r.turn.id;
        this.doing = "思考中";
      }
    } catch (e) {
      if (
        pending &&
        this.submitted === pending &&
        !this.turn &&
        this.chat === c &&
        this.busy &&
        this.epoch === epoch
      ) {
        c.messages = c.messages.filter((m) => m !== pending);
        c.draft = text;
      }
      if (epoch === this.epoch && (!pending || this.submitted === pending)) {
        const failure = explain(e);
        if (failure.quota) this.usage.exhaust();
        c.sendError = failure.message;
        if (!this.turn) {
          this.submitted = undefined;
          this.busy = false;
          this.doing = "";
          c.attached = false;
        }
      }
    } finally {
      changed();
    }
  }
  private markFailed(message: string, turnId?: string) {
    const c = this.chat,
      sent = this.submitted;
    if (!sent) {
      c.sendError = message;
      return;
    }
    sent.failure = message;
    if (turnId) c.failures.set(turnId, message);
    if (!c.draft) c.draft = sent.text;
  }
  private finish(turn: Packet) {
    const c = this.chat;
    if (turn.status === "failed") {
      const failure = explain(this.turnError ?? turn.error);
      if (failure.quota) this.usage.exhaust();
      this.markFailed(failure.message, turn.id);
    }
    if (turn.status === "interrupted") this.error = "已停止";
    for (const m of c.messages) m.streaming = false;
    this.submitted = this.turnError = undefined;
    this.turn = this.doing = "";
    this.busy = false;
    this.clearApprovals();
    this.unread = true;
    void this.refresh();
  }
  async stop() {
    if (!this.turn) return;
    const epoch = this.epoch,
      turn = this.turn;
    try {
      await this.rpc("turn/interrupt", {
        threadId: this.chat.id,
        turnId: this.turn,
      });
    } catch (e) {
      if (this.epoch !== epoch || this.turn !== turn) return;
      this.error = "停止任务失败。" + explain(e).message;
      changed();
    }
  }
  private clearApprovals() {
    this.approval = [];
    this.deciding = undefined;
    this.approvalError = "";
  }
  private resolveApproval(req: Packet) {
    if (this.approval[0] === req) {
      this.deciding = undefined;
      this.approvalError = "";
    }
    this.approval = this.approval.filter((item) => item !== req);
  }
  async decide(allow: boolean, req = this.approval[0]) {
    if (!req || req !== this.approval[0] || this.deciding || !this.ready)
      return;
    this.deciding = req;
    this.approvalError = "";
    changed();
    try {
      await this.write({
        id: req.id,
        result: { decision: allow ? "accept" : "decline" },
      });
      if (this.deciding === req) this.resolveApproval(req);
    } catch (e) {
      if (this.deciding === req) {
        this.deciding = undefined;
        this.approvalError =
          "审批回复未送达，请重新选择。 " + explain(e).message;
      }
    } finally {
      changed();
    }
  }
  receive(m: Packet) {
    const p = m.params || {},
      c = this.chat;
    if (!m.method) {
      const call = this.calls.get(m.id);
      if (m.error)
        call?.reject(
          Object.assign(Error(m.error.message), {
            data: m.error.data,
            code: m.error.code,
            codexErrorInfo: m.error.codexErrorInfo,
          }),
        );
      else call?.resolve(m.result);
      return;
    }
    if (m.method === "hub/disconnected") {
      void this.close(p.reason);
      return;
    }
    if (m.method === "account/rateLimits/updated") {
      if (
        !this.ready ||
        (p.rateLimits?.limitId && p.rateLimits.limitId !== "codex")
      )
        return;
      this.usage.update(p.rateLimits);
      changed();
      return;
    }
    if (m.method === "serverRequest/resolved" && p.threadId === c.id) {
      const req = this.approval.find((item) => item.id === p.requestId);
      if (req) {
        this.resolveApproval(req);
        changed();
      }
      return;
    }
    const running = this.busy && (this.submitted || this.turn);
    if (m.id != null) {
      if (
        [
          "item/commandExecution/requestApproval",
          "item/fileChange/requestApproval",
        ].includes(m.method) &&
        running &&
        p.threadId === c.id &&
        (!this.turn || p.turnId === this.turn)
      ) {
        if (this.approval.some((item) => item.id === m.id)) return;
        this.approval.push(m);
        changed();
      } else
        void this.write({
          id: m.id,
          error: { code: -32601, message: "Unsupported request" },
        }).catch(() => {});
      return;
    }
    if (!running || !c.id || c.id !== p.threadId) return;
    const turn = p.turnId || p.turn?.id;
    if (this.turn && turn && this.turn !== turn) return;
    switch (m.method) {
      case "error":
        if (!p.willRetry) {
          this.turnError = p.error;
          if (explain(p.error).quota) this.usage.exhaust();
        }
        break;
      case "turn/started":
        this.turn = turn;
        this.doing = "思考中";
        break;
      case "turn/diff/updated":
        c.diff = p.diff;
        break;
      case "item/started":
        this.doing =
          (
            {
              commandExecution: "执行命令",
              fileChange: "修改文件",
              agentMessage: "正在回复",
            } as Record<string, string>
          )[p.item.type] || "处理中";
        break;
      case "item/agentMessage/delta":
      case "item/completed": {
        if (p.item && p.item.type !== "agentMessage") return;
        const id = p.itemId || p.item?.id;
        let line = c.messages.at(-1);
        if (line?.role !== "assistant" || line.id !== id)
          line = c.messages.find((x) => x.role === "assistant" && x.id === id);
        if (!line) {
          line = { role: "assistant", id, text: "" };
          c.messages.push(line);
        }
        line.text = p.item?.text ?? line.text + p.delta;
        line.streaming = m.method === "item/agentMessage/delta";
        if (line.streaming) {
          streamChanged();
          return;
        }
        break;
      }
      case "turn/completed":
        this.finish(p.turn);
        break;
      default:
        return;
    }
    changed();
  }
}

export async function importProfile(name: string, home: string) {
  if (!home || !name.trim()) throw Error("请填写账号名称并选择目录。");
  await invoke("check_import", {
    home,
    existing: [...accounts.values()].map((a) => a.profile.home),
  });
  const key = crypto.randomUUID();
  const account = new Account({ key, home, name: name.trim() });
  accounts.set(key, account);
  return account;
}

// Keep the preconfigured B slot when it has never been set up. Subsequent
// accounts use generated IDs, never display names, as directory components.
async function newProfile(name: string): Promise<Profile> {
  const b = accounts.get("b");
  if (
    b &&
    b.profile.home === "~/.codex-second" &&
    !b.email &&
    !b.ready &&
    !b.busy &&
    (await invoke<boolean>("home_missing", { home: b.profile.home }))
  ) {
    return { ...b.profile, name };
  }
  const key = crypto.randomUUID();
  return { key, name, home: "~/.codex-hub/accounts/" + key };
}

export class BrowserLogin {
  private ticket = "";
  private cancelling = false;
  private candidate?: Profile;
  get active() {
    return !!this.ticket;
  }
  reset() {
    if (!this.active) this.candidate = undefined;
  }
  async cancel() {
    if (!this.ticket) return;
    this.cancelling = true;
    await invoke("cancel_sign_in", { ticket: this.ticket });
  }
  async run(label: string, target?: Account) {
    if (!label.trim()) throw Error("请输入账号名称。");
    if (this.ticket) throw Error("请先完成当前登录。");
    this.ticket = crypto.randomUUID();
    this.cancelling = false;
    try {
      // Keep the same directory on retry. Even a cancelled CLI login can
      // create .codex-second before the browser has completed authorization.
      const profile =
        target?.profile ?? (this.candidate ??= await newProfile(label.trim()));
      const current = accounts.get(profile.key);
      if (current?.busy || current?.ready)
        throw Error("请先断开该账号，再重新登录。");
      if (this.cancelling) throw Error("已取消登录");
      const email = await invoke<string>("sign_in", {
        ticket: this.ticket,
        home: profile.home,
      });
      if (this.cancelling) throw Error("已取消登录");
      verifyIdentity(email, current);
      const account = current ?? new Account(profile);
      account.email = email;
      if (!current) accounts.set(profile.key, account);
      if (!target) account.profile.name = label.trim();
      this.candidate = undefined;
      return account;
    } finally {
      this.ticket = "";
    }
  }
}
