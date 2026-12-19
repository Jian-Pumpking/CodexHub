import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type Profile = { key: string; name: string; home: string };
type Packet = Record<string, any>;
export type Entry = {
  id: string;
  cwd: string;
  name?: string;
  preview?: string;
  updatedAt: number;
};
export type Message = { role: "user" | "assistant"; text: string; id?: string };
export const updates = new EventTarget();
export const changed = () => updates.dispatchEvent(new Event("update"));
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

export class Account {
  epoch = "";
  email = "";
  plan = "";
  error = "";
  status = "离线";
  ready = false;
  busy = false;
  doing = "";
  turn = "";
  unread = false;
  quota?: number;
  list: Entry[] = [];
  cursor = "";
  loading = false;
  search = "";
  approval: Packet[] = [];
  deciding?: Packet;
  approvalError = "";
  chat = new Conversation("");
  cache = new Map<string, Conversation>([["new:", this.chat]]);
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
          60000,
        );
        this.write({ id, method, params }).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      this.calls.delete(id);
    }
  }
  close(reason = "") {
    this.epoch = "";
    this.ready = false;
    this.busy = false;
    this.loading = false;
    this.status = "离线";
    this.turn = this.doing = "";
    this.clearApprovals();
    this.error = reason;
    this.quota = undefined;
    for (const c of new Set([this.chat, ...this.cache.values()])) {
      c.attached = false;
      c.writable = false;
    }
    for (const call of this.calls.values()) call.reject(Error("已断开"));
    this.calls.clear();
    changed();
    return invoke("disconnect", { key: this.key });
  }
  async connect() {
    if (this.busy || this.ready) return;
    this.busy = true;
    this.error = "";
    this.status = "连接中";
    changed();
    const epoch = (this.epoch = crypto.randomUUID());
    try {
      await listening;
      await invoke("connect", {
        key: this.key,
        home: this.profile.home,
        epoch,
      });
      await this.rpc("initialize", {
        clientInfo: { name: "codex_hub", title: "Codex Hub", version: "3.0.0" },
      });
      await this.write({ method: "initialized", params: {} });
      const { account } = await this.rpc("account/read", {
        refreshToken: false,
      });
      if (!account?.email || account.type !== "chatgpt")
        throw Error("请先通过 Codex CLI 登录该目录的 ChatGPT 账号");
      if (this.email && this.email !== account.email)
        throw Error("登录身份已变化，请重新启动工作台，避免混用会话");
      if (
        [...accounts.values()].some(
          (a) =>
            a !== this &&
            a.ready &&
            a.email.toLowerCase() === account.email.toLowerCase(),
        )
      )
        throw Error("该账号已在其他标签连接");
      this.email = account.email;
      this.plan = account.planType;
      this.ready = true;
      this.status = "已连接";
      this.busy = false;
      changed();
      void this.refresh();
      void this.rpc("account/rateLimits/read")
        .then((r) => this.limits(r.rateLimits))
        .catch(() => {});
    } catch (e) {
      if (this.epoch === epoch) await this.close(String(e));
    }
  }
  limits(q: Packet) {
    if (q?.primary) {
      this.quota = Math.max(0, 100 - q.primary.usedPercent);
      changed();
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
      this.list = [
        ...new Map<string, Entry>(
          [...(more ? this.list : []), ...r.data].map((e) => [e.id, e]),
        ).values(),
      ];
      this.cursor = r.nextCursor || "";
    } catch (e) {
      if (epoch === this.epoch) this.error = String(e);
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
      if (thread.id !== e.id) throw Error("会话标识不一致");
      const c = this.cache.get(e.id) || new Conversation(thread.cwd);
      c.id = e.id;
      c.name = title(e);
      c.dir = thread.cwd;
      c.attached = false;
      c.writable = false;
      c.messages = [];
      for (const t of thread.turns || [])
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
              text: item.content
                .map((v: Packet) => (v.type === "text" ? v.text : "[附件]"))
                .join("\n"),
            });
        }
      this.cache.set(e.id, c);
      this.chat = c;
    } catch (err) {
      if (epoch === this.epoch) this.error = String(err);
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
    if (!text.trim() || !this.ready || this.busy || !c.dir) return;
    const epoch = this.epoch;
    this.busy = true;
    this.doing = "准备会话";
    this.error = "";
    c.diff = "";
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
        if (!c.id) {
          this.cache.delete("new:" + normalize(c.dir));
          c.name = text.trim().slice(0, 52);
        } else if (!c.owned) {
          const original = Object.assign(new Conversation(c.dir), c, {
            draft: "",
            messages: [...c.messages],
            writable: false,
          });
          this.cache.set(c.id, original);
          c.name = "副本 · " + c.name;
        }
        c.id = id;
        c.attached = c.owned = true;
        this.cache.set(id, c);
      }
      this.doing = "正在发送";
      pending = { role: "user", text };
      c.messages.push(pending);
      c.draft = "";
      changed();
      const r = await this.rpc("turn/start", {
        threadId: c.id,
        input: [{ type: "text", text }],
      });
      if (!r.turn?.id) throw Error("未收到运行标识");
      if (this.busy && !this.turn) {
        this.turn = r.turn.id;
        this.doing = "思考中";
      }
    } catch (e) {
      if (
        pending &&
        !this.turn &&
        this.chat === c &&
        (this.busy || !this.ready)
      ) {
        c.messages = c.messages.filter((m) => m !== pending);
        c.draft = text;
      }
      if (epoch === this.epoch) {
        this.error = String(e);
        if (!this.turn) {
          this.busy = false;
          this.doing = "";
          c.attached = false;
        }
      }
    } finally {
      changed();
    }
  }
  async stop() {
    if (!this.turn) return;
    try {
      await this.rpc("turn/interrupt", {
        threadId: this.chat.id,
        turnId: this.turn,
      });
    } catch (e) {
      this.error = String(e);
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
        this.approvalError = "审批回复未送达，请重新选择。 " + String(e);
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
      if (m.error) call?.reject(Error(m.error.message));
      else call?.resolve(m.result);
      return;
    }
    if (m.method === "hub/disconnected") {
      void this.close(p.reason);
      return;
    }
    if (m.method === "account/rateLimits/updated") {
      this.limits(p.rateLimits);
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
    if (m.id != null) {
      if (
        [
          "item/commandExecution/requestApproval",
          "item/fileChange/requestApproval",
        ].includes(m.method) &&
        this.busy &&
        this.doing !== "读取会话" &&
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
    if (!this.busy || !c.id || c.id !== p.threadId || this.doing === "读取会话")
      return;
    const turn = p.turnId || p.turn?.id;
    if (this.turn && turn && this.turn !== turn) return;
    switch (m.method) {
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
        let line = c.messages
          .slice()
          .reverse()
          .find((x) => x.role === "assistant" && x.id === id);
        if (!line) {
          line = { role: "assistant", id, text: "" };
          c.messages.push(line);
        }
        line.text = p.item?.text ?? line.text + p.delta;
        break;
      }
      case "turn/completed":
        this.turn = this.doing = "";
        this.busy = false;
        this.clearApprovals();
        this.unread = true;
        if (p.turn.status === "failed")
          this.error = p.turn.error?.message || "任务失败";
        if (p.turn.status === "interrupted") this.error = "已停止";
        void this.refresh();
        break;
      default:
        return;
    }
    changed();
  }
}
