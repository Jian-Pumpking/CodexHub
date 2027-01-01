import { approvalInfo, fileTargets } from "./approval.ts";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import {
  DraftStore,
  draftSlot,
  type DraftRow,
  type HistoryBoundary,
  type SavedDraft,
} from "./drafts.ts";
import { Usage, explain, quotaMessage, writerConflict } from "./usage.ts";
import { activity, TurnMonitor, outcomes, type Counts } from "./monitor.ts";
import { Journal } from "./journal.ts";
import { failureType, zeroUsage, parseAccountUsage } from "./statistics.ts";
import { SessionTrace, hubVersion } from "./trace.ts";
import { ownerHash } from "./profiles.ts";
import {
  threadKey,
  changedThread,
  claimWriter,
  claimThread,
  observeThread,
  type ThreadLease,
} from "./threadLock.ts";
import { normalize, sameProject, overlaps } from "./projects.ts";
export { sameProject } from "./projects.ts";
export type Profile = {
  ownerHash?: string;
  saveDrafts?: boolean;
  encryptDrafts?: boolean;
  key: string;
  name: string;
  home: string;
  group?: string;
  tags?: string;
  note?: string;
};
export function profileInfo(p: Profile) {
  return {
    name: p.name.trim(),
    group: p.group?.trim() || "",
    note: p.note?.trim() || "",
    tags: [...new Set((p.tags || "").split(/[,，、\s]+/).filter(Boolean))].join(
      " ",
    ),
  };
}
export function quotaLevel(a: Account, warning = 30, critical = 10) {
  if (!a.ready) return "";
  if (a.quotaBlocked) return "empty";
  if (a.quota === undefined) return "";
  return a.quota <= critical ? "critical" : a.quota <= warning ? "warning" : "";
}
export function available(a: Account) {
  return (
    a.ready &&
    !a.busy &&
    !a.approval.length &&
    !a.sendBlocked &&
    !a.quotaError &&
    !a.usage.partial &&
    (a.quota ?? 0) > 0
  );
}
export function alternative(a: Account) {
  return [...accounts.values()]
    .filter((b) => b !== a && available(b))
    .sort((x, y) => y.quota! - x.quota!)[0];
}
type Packet = Record<string, any>;
class ReplyTimeout extends Error {
  constructor(
    public request: number,
    method: string,
  ) {
    super(method + " 超时，请刷新历史核对结果");
  }
}
export type Entry = {
  id: string;
  cwd: string;
  name?: string;
  preview?: string;
  updatedAt: number;
  createdAt?: number;
  parentThreadId?: string | null;
  originator?: string | null;
  forkedFromId?: string | null;
};
export type Message = {
  role: "user" | "assistant";
  text: string;
  id?: string;
  failure?: string;
  streaming?: boolean;
  commentary?: boolean;
  incomplete?: boolean;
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
export const title = (e: Entry) => {
  const name = e.name || e.preview || "未命名会话";
  return e.forkedFromId && !name.startsWith("副本 · ")
    ? "副本 · " + name
    : name;
};
export type Model = {
  id: string;
  label: string;
  efforts: string[];
  recommended: string;
  isDefault: boolean;
};
const validOption = (s: unknown): s is string =>
  typeof s === "string" &&
  !!s.trim() &&
  s.length <= 256 &&
  !/[\u0000-\u001f\u007f]/.test(s);
export function parseModel(raw: Packet): Model | undefined {
  if (
    !raw ||
    raw.hidden ||
    !validOption(raw.model) ||
    (Array.isArray(raw.inputModalities) &&
      !raw.inputModalities.includes("text"))
  )
    return;
  const efforts = [
    ...new Set<string>(
      (Array.isArray(raw.supportedReasoningEfforts)
        ? raw.supportedReasoningEfforts
        : []
      )
        .map((o: Packet) => o?.reasoningEffort)
        .filter(validOption),
    ),
  ];
  return {
    id: raw.model,
    label: validOption(raw.displayName) ? raw.displayName : raw.model,
    efforts,
    recommended: efforts.includes(raw.defaultReasoningEffort)
      ? raw.defaultReasoningEffort
      : "",
    isDefault: raw.isDefault === true,
  };
}
function historyKey(e: Entry) {
  const label = (e.name || e.preview || "").replace(/^副本 · /, "").trim();
  return label && JSON.stringify([normalize(e.cwd || ""), label]);
}
export function relatedEntry(t: Entry, c: Conversation) {
  return (
    t.id === c.id ||
    t.forkedFromId === c.id ||
    t.parentThreadId === c.id ||
    c.forkedFromId === t.id ||
    (sameProject(t.cwd, c.dir) &&
      title(t).replace(/^副本 · /, "") === c.name.replace(/^副本 · /, ""))
  );
}
function historyBoundary(
  turns: Packet[] | undefined,
): HistoryBoundary | undefined {
  if (!Array.isArray(turns)) return;
  const last = turns.at(-1)?.id;
  if (!turns.length) return { count: 0, last: "" };
  if (typeof last === "string" && last) return { count: turns.length, last };
}

// Similar text and time only identify a possible match. A candidate must
// never authorize approval, interruption, accounting or draft removal.
function candidateTurn(
  turns: Packet[],
  before: HistoryBoundary | undefined,
  text: string,
  submittedAt?: number,
) {
  if (
    !before ||
    turns.length !== before.count + 1 ||
    (before.count && turns[before.count - 1]?.id !== before.last)
  )
    return;
  const last = turns.at(-1)!;
  if (
    typeof last?.id !== "string" ||
    !last.id ||
    turns.slice(0, -1).some((t) => t.id === last.id)
  )
    return;
  if (submittedAt && Number.isSafeInteger(last.startedAt)) {
    // Some versions report seconds, others milliseconds. Only compare at
    // the precision actually provided by the server.
    const began = last.startedAt;
    if (began < (began < 1e12 ? Math.floor(submittedAt / 1000) : submittedAt))
      return;
  }
  const prompts = last.items?.filter(
    (item: Packet) => item.type === "userMessage",
  );
  const content = prompts?.[0]?.content;
  if (
    prompts?.length === 1 &&
    content?.length === 1 &&
    content[0]?.type === "text" &&
    content[0].text === text
  )
    return last;
}

type TurnObserver = (
  status: string,
  task?: TurnMonitor,
  answer?: string,
) => void;
function terminalText(turn: Packet) {
  if (!Array.isArray(turn?.items)) return "";
  for (let i = turn.items.length - 1; i >= 0; i--) {
    const item = turn.items[i];
    if (
      item?.type === "agentMessage" &&
      item.phase !== "commentary" &&
      typeof item.text === "string" &&
      item.text.trim()
    )
      return item.text;
  }
  return "";
}
// Merge final snapshots only into this turn. Never use an item ID from a
// previous turn to replace text, and never promote commentary to a reply.
function mergeTerminal(c: Conversation, start: number, turn: Packet) {
  if (!Array.isArray(turn.items)) return;
  const tail = c.messages.slice(start + 1);
  const seen = new Set<Message>();
  for (const item of turn.items) {
    if (
      item?.type !== "agentMessage" ||
      typeof item.text !== "string" ||
      !item.text.trim()
    )
      continue;
    const commentary = item.phase === "commentary";
    const match = tail.find(
      (m) =>
        m.role === "assistant" &&
        !seen.has(m) &&
        ((item.id && m.id === item.id) ||
          ((!item.id || !m.id) &&
            !!m.commentary === commentary &&
            (m.text === item.text ||
              (m.streaming && item.text.startsWith(m.text))))),
    );
    if (match) {
      match.streaming = false;
      match.text = item.text;
      match.commentary = commentary;
      seen.add(match);
    } else if (!commentary) {
      c.messages.push({ role: "assistant", text: item.text, id: item.id });
    }
  }
}

type SubmissionCheck = {
  recheck?: boolean;
  notify?: TurnObserver;
  trace?: string;
  candidate?: string;
  conflict?: boolean;
  priorIds?: Set<string>;
  invalidReceipt?: boolean;
  terminal?: boolean;
  quotaChecked?: string;
  dir: string;
  boundary?: HistoryBoundary;
  returned?: boolean;
  restoredVersion?: number;
  submittedAt?: number;
  turnId?: string;
  request: number;
  checking: boolean;
  idle: boolean;
  note: string;
  text: string;
};

function hasRunningTurn(thread: Packet) {
  return (
    thread?.status?.type === "active" ||
    (Array.isArray(thread?.turns) &&
      thread.turns.some((t: Packet) => t?.status === "inProgress"))
  );
}

function fullHistory(thread: Packet) {
  return (
    Array.isArray(thread?.turns) &&
    thread.turns.every(
      (t: Packet) =>
        Array.isArray(t?.items) && (!t.itemsView || t.itemsView === "full"),
    )
  );
}

function promptText(item: Packet) {
  return item.content
    .map((v: Packet) => (v.type === "text" ? v.text : "[附件]"))
    .join("\n");
}

// Match the exact ordered text and role at each native turn boundary.
// A matching tail alone cannot establish what will be sent to the peer.
function matchesRelayHistory(c: Conversation, turns: Packet[]) {
  let i = 0;
  const ends = c.messageEnds.entries();
  for (const turn of turns) {
    const entry = ends.next().value;
    if (!entry || entry[0] !== turn.id) return false;
    for (const item of turn.items) {
      if (item.type !== "agentMessage" && item.type !== "userMessage") continue;
      const m = c.messages[i++];
      const agent = item.type === "agentMessage";
      if (
        !m ||
        m.streaming ||
        m.role !== (agent ? "assistant" : "user") ||
        m.text !== (agent ? item.text : promptText(item)) ||
        !!m.commentary !== (agent && item.phase === "commentary") ||
        !!m.incomplete !== (turn.status !== "completed")
      )
        return false;
    }
    if (entry[1] !== i) return false;
  }
  return i === c.messages.length && ends.next().done;
}

export class Conversation {
  messageEnds = new Map<string, number>();
  relayUnsaved = false;
  ephemeral = false;
  // A dispatched task has no draft slot until Codex allocates an ID.
  // "new:<dir>" may already contain a different, unsent question.
  allocating = false;
  boundary?: HistoryBoundary;
  // Neither a dismissed banner nor another conversation can clear this flag.
  needsHistorySync = false;
  otherWindow = false;
  lease?: ThreadLease;
  releaseWriter?: () => void;
  syncRevision = 0;
  historyActive = false;
  requireSync() {
    this.needsHistorySync = true;
    this.firstTurnUnused = false;
    this.attached = false;
    this.syncRevision++;
  }
  // A verified local allocation, not inferred from an empty history read.
  firstTurnUnused = false;
  tailStatus?: string;
  tailStart?: number;
  changedTail(turn?: Packet) {
    if (!turn?.id || turn.id !== this.boundary?.last) return false;
    if (this.tailStatus && turn.status && this.tailStatus !== turn.status)
      return true;
    if (this.tailStart === undefined || !Array.isArray(turn.items))
      return false;
    let i = this.tailStart;
    for (const item of turn.items) {
      if (item.type !== "agentMessage" && item.type !== "userMessage") continue;
      const previous = this.messages[i++];
      if (!previous) return true;
      if (item.type === "agentMessage") {
        if (previous.role !== "assistant" || previous.text !== item.text)
          return true;
      } else if (previous.role !== "user" || previous.text !== promptText(item))
        return true;
    }
    return i !== this.messages.length;
  }
  // Sparse resumes may omit history. Still reject delayed notifications for
  // turns observed before the current submission.
  previousTurns = new Set<string>();
  rememberTurns(turns?: Packet[]) {
    if (!Array.isArray(turns)) return;
    this.previousTurns = new Set(turns.map((t) => t?.id).filter(Boolean));
  }
  seenTurn(id: string) {
    return (
      !!id &&
      (this.previousTurns.has(id) ||
        this.boundary?.last === id ||
        this.task?.id === id)
    );
  }
  pendingCheck?: SubmissionCheck;
  deferredChecks: SubmissionCheck[] = [];
  id = "";
  forkedFromId?: string;
  name = "新会话";
  private draftText = "";
  draftVersion = 0;
  get draft() {
    return this.draftText;
  }
  set draft(value: string) {
    this.draftText = value;
    this.draftVersion++;
  }
  writable = false;
  attached = false;
  lastSend?: {
    method: string;
    original: string;
    target: string;
    at: number;
    seen: Set<string>;
    turnId?: string;
  };
  model = "";
  effort = "";
  savedModel = "";
  savedEffort = "";
  diff = "";
  task?: TurnMonitor;
  sendError = "";
  failures = new Map<string, string>();
  messages: Message[] = [];
  constructor(public dir: string) {}
}
// A reservation belongs to one dedicated conversation. It is never persisted
// or inferred from a prompt, a display name or a server-provided title.
export type TeamSeat = {
  relay?: { owner: Account; prompt: string };
  chat: Conversation;
  label: string;
  valid: () => boolean;
  detached?: boolean;
  interrupted?: boolean;
  settled?: boolean;
  onUncertain?: () => void;
  notify?: TurnObserver;
  answer?: { turnId: string; text: string };
};

export const accounts = new Map<string, Account>();
// Only signal a verified writer conflict. No prompt, credentials or project
// path crosses windows, and the requesting window never retries a submission.
let handoff: BroadcastChannel | undefined;
if (
  typeof document !== "undefined" &&
  typeof BroadcastChannel !== "undefined"
) {
  try {
    handoff = new BroadcastChannel("codex-hub-idle-writer");
  } catch {
    /* Idle release and manual disconnect remain available. */
  }
}
if (handoff)
  handoff.onmessage = ({ data }) => {
    if (typeof data !== "string") return;
    for (const a of accounts.values()) void a.releaseIdleWriter(data);
  };
export const listening = listen<{ key: string; epoch: string; msg: Packet }>(
  "codex",
  ({ payload: p }) => {
    const a = accounts.get(p.key);
    if (a && a.epoch === p.epoch) a.receive(p.msg);
  },
).catch(() => {
  throw Error("请在 Tauri 桌面应用中运行");
});

function verifyIdentity(email: string, target?: Account, hash?: string) {
  if (target?.bindingConflict || target?.removedElsewhere)
    throw Error("账号设置已在另一窗口变化，请重新打开工作台后核对。");
  if (!email?.trim()) throw Error("未能确认登录邮箱，请重新登录。");
  if (
    (target?.profile.ownerHash && target.profile.ownerHash !== hash) ||
    (target?.email &&
      target.email.trim().toLowerCase() !== email.trim().toLowerCase())
  )
    throw Error(
      "登录邮箱与原账号不一致。请重新选择原邮箱，或通过「＋」添加其他账号。",
    );
  for (const other of accounts.values()) {
    if (
      other !== target &&
      (other.ready || other.verifyingIdentity) &&
      other.email.trim().toLowerCase() === email.trim().toLowerCase()
    )
      throw Error(
        "该账号已在其他标签连接。请在浏览器中切换到另一个 ChatGPT 账号后重试。",
      );
  }
}

export class Account {
  relayPeer?: Account;
  team?: TeamSeat;
  get occupied() {
    return this.busy || !!this.team || !!this.relayPeer;
  }
  epoch = "";
  email = "";
  plan = "";
  error = "";
  status = "离线";
  ready = false;
  needsLogin = false;
  identityConflict = false;
  bindingConflict = false;
  verifyingIdentity = false;
  removedElsewhere = false;
  private applyingDraftSettings = false;
  get recoverableDrafts() {
    if (
      !this.ready ||
      !this.profile.ownerHash ||
      this.profile.saveDrafts ||
      this.removedElsewhere
    )
      return false;
    try {
      return (
        localStorage.getItem("hubDraftOff18:" + this.profile.ownerHash) ===
        "windows"
      );
    } catch {
      return false;
    }
  }
  async syncDraftSettings(enabled?: boolean, encrypted?: boolean) {
    if (
      this.profile.saveDrafts === enabled &&
      this.profile.encryptDrafts === encrypted
    )
      return;
    this.profile.saveDrafts = enabled;
    this.profile.encryptDrafts = encrypted;
    this.drafts = undefined;
    this.lastCheckpoint = "";
    this.restoredDrafts = false;
    this.draftError = "";
    if (!enabled || !this.ready || !this.profile.ownerHash) return;
    this.applyingDraftSettings = true;
    try {
      await this.draftWork;
      if (!this.ready || !this.profile.saveDrafts || this.removedElsewhere)
        return;
      await this.unlockDrafts();
      if (this.ready && this.profile.saveDrafts && !this.removedElsewhere)
        this.restoreLocalDrafts();
    } catch {
      this.draftError = "无法恢复另一窗口的草稿设置，请核对后重连。";
    } finally {
      this.applyingDraftSettings = false;
      changed();
    }
  }
  retireProfile() {
    this.removedElsewhere = true;
    void this.syncDraftSettings(false, this.profile.encryptDrafts);
    this.trace.retire();
    this.journal.retire();
    this.error =
      "此账号已从另一窗口移除。请先保留当前内容，任务结束后关闭窗口。";
  }
  private identityChanged = false;
  get hideHistory() {
    return (
      this.bindingConflict || this.identityChanged || this.identityConflict
    );
  }
  busy = false;
  doing = "";
  turn = "";
  unread = false;
  readonly usage = new Usage();
  readonly journal = new Journal(changed);
  quotaChecking = false;
  quotaError = "";
  models: Model[] = [];
  modelsLoading = false;
  modelsError = "";
  private preference = { model: "", effort: "" };
  // The app-server keeps an exclusive writer even for idle loaded threads.
  // Rotate only this idle account when handing it off or changing its sandbox.
  private loaded = new Map<string, boolean>();
  private idleSince = 0;
  private get unresolved() {
    return (
      !!this.submitted ||
      !!this.dispatchPending ||
      [this.chat, ...this.cache.values()].some(
        (c) =>
          c.pendingCheck ||
          c.deferredChecks.length ||
          c.lease ||
          c.releaseWriter ||
          (this.loaded.has(c.id) && c.historyActive),
      )
    );
  }
  async releaseIdleWriter(ticket?: string) {
    const owner = this.profile.ownerHash;
    if (
      !owner ||
      !this.loaded.size ||
      !this.ready ||
      this.occupied ||
      this.turn ||
      this.approval.length ||
      this.unresolved ||
      this.lateRequests.size > 0 ||
      this.nativeOpening ||
      this.nativeAction ||
      this.applyingDraftSettings ||
      this.hideHistory ||
      this.removedElsewhere ||
      this.failedOpen ||
      this.quotaChecking ||
      this.verifyingIdentity
    )
      return false;
    if (ticket !== undefined) {
      const thread = changedThread(owner, ticket);
      if (!thread || !this.loaded.has(thread)) return false;
    } else if (Date.now() - this.idleSince < 120000) return false;
    for (const c of new Set([this.chat, ...this.cache.values()]))
      if (this.loaded.has(c.id)) c.requireSync();
    return this.connect(true);
  }
  private restarting = false;
  nativeLaunch: "window" | "skydive" | null = null;
  get nativeOpening() {
    return !!this.nativeLaunch;
  }
  nativeAction = false;
  nativeRequested = false;
  nativeIssue = "";
  async controlNative(action: "focus" | "close" | "restart") {
    const close = action !== "focus";
    if (
      !this.ready ||
      this.nativeOpening ||
      this.relayPeer ||
      this.team ||
      this.nativeAction ||
      (close && (this.busy || this.approval.length))
    )
      return;
    const epoch = this.epoch;
    this.nativeAction = true;
    this.clearNativeFeedback();
    changed();
    try {
      if (action !== "close") this.invalidateNativeChats();
      await invoke("control_native", { key: this.key, epoch, close });
      if (this.epoch !== epoch || !this.ready) return;
      if (close) this.nativeRequested = false;
      if (action === "restart" && !this.busy) {
        await invoke("open_native", { key: this.key, epoch, threadId: null });
        if (this.epoch === epoch) this.nativeRequested = true;
      }
    } catch (e) {
      if (this.epoch === epoch) this.nativeIssue = explain(e).message;
    } finally {
      this.nativeAction = false;
      changed();
    }
  }
  nativeThread: string | null = null;
  get activeModel() {
    return this.models.find(
      (m) => m.id === (this.chat.model || this.chat.savedModel),
    );
  }
  get modelUnavailable() {
    const { model, effort } = this.chat;
    return (
      (!!model && !this.activeModel) ||
      (!!effort && !this.activeModel?.efforts.includes(effort))
    );
  }
  selectModel(id: string) {
    if (!this.ready || this.occupied || this.modelsLoading) return;
    const model = this.models.find((m) => m.id === id);
    if (id && !model) return;
    this.chat.model = id;
    this.chat.effort = model?.recommended || "";
    if (!this.chat.id)
      this.preference = { model: id, effort: this.chat.effort };
    changed();
  }
  selectEffort(value: string) {
    if (
      !this.ready ||
      this.occupied ||
      this.modelsLoading ||
      (value && !this.activeModel?.efforts.includes(value))
    )
      return;
    this.chat.effort = value;
    if (!this.chat.id)
      this.preference = { model: this.chat.model, effort: value };
    changed();
  }
  async refreshModels() {
    if (!this.ready || this.modelsLoading || this.busy) return;
    const epoch = this.epoch,
      models = new Map<string, Model>(),
      seen = new Set<string>();
    this.modelsLoading = true;
    this.modelsError = "";
    changed();
    try {
      let cursor = "";
      do {
        const page = await this.rpc("model/list", {
          limit: 80,
          includeHidden: false,
          ...(cursor ? { cursor } : {}),
        });
        if (epoch !== this.epoch) return;
        if (!Array.isArray(page.data)) throw Error("模型列表响应异常");
        for (const item of page.data) {
          const m = parseModel(item);
          if (m && !models.has(m.id)) models.set(m.id, m);
        }
        cursor = page.nextCursor || "";
        if (
          cursor &&
          (typeof cursor !== "string" || seen.has(cursor) || seen.size >= 50)
        )
          throw Error("模型列表分页异常");
        seen.add(cursor);
      } while (cursor);
      this.models = [...models.values()];
      if (!this.models.length) this.modelsError = "当前账号未返回可选模型。";
    } catch {
      if (epoch === this.epoch) this.modelsError = "模型列表读取失败，请重试。";
    } finally {
      if (epoch === this.epoch) {
        this.modelsLoading = false;
        changed();
      }
    }
  }
  get nativeWindowBlock() {
    if (this.relayPeer || this.team?.relay) return "请等待接力结束";
    if (!this.ready) return "请先连接账号";
    if (this.removedElsewhere || this.bindingConflict) return "请先核对账号";
    if (this.team) return "协作期间请在当前工作区处理任务";
    if (this.nativeOpening || this.nativeAction) return "正在处理原生窗口";
    if (this.busy && !this.turn) return "正在准备或核对任务";
    if (!this.busy && this.loaded.size && this.unresolved)
      return "请先核对待确认的任务";
    return "";
  }
  get nativeThreadBlock() {
    return (
      this.nativeWindowBlock ||
      (this.chat.otherWindow
        ? "另一窗口正在处理此会话，请等任务结束后重试"
        : this.failedOpen
          ? "请先重新打开会话"
          : this.chat.pendingCheck
            ? "请先核对待确认的任务"
            : "")
    );
  }
  nativeHint = "";
  private clearNativeFeedback() {
    if (this.error === this.nativeIssue) this.error = "";
    this.nativeIssue = this.nativeHint = "";
    this.nativeThread = null;
  }
  private invalidateNativeChats() {
    for (const c of new Set([this.chat, ...this.cache.values()])) {
      // Unloaded entries without a draft are always read anew by open().
      if (
        c.id &&
        (c === this.chat ||
          c.attached ||
          c.draft ||
          c.firstTurnUnused ||
          c.pendingCheck ||
          c.writable ||
          this.loaded.has(c.id))
      )
        c.requireSync();
    }
  }
  async openSkydive() {
    if (this.nativeWindowBlock) return;
    if (
      !window.confirm(
        "Skydive 使用官方 ChatGPT 当前账号和工作区，请先核对身份。独立账号将打开对应原生窗口，需在侧栏进入 Skydive。\n\n启动后可能开始监听并消耗用量。继续打开？",
      )
    )
      return;
    await this.launchNative("skydive");
  }
  openNative(launchOnly = false) {
    return this.launchNative(launchOnly ? "home" : "thread");
  }
  openSkydiveGuide() {
    return this.launchNative("guide");
  }
  private async launchNative(target: "home" | "thread" | "guide" | "skydive") {
    const launchOnly = target !== "thread",
      skydive = target === "skydive";
    if (launchOnly ? this.nativeWindowBlock : this.nativeThreadBlock) return;
    this.clearNativeFeedback();
    const c = this.chat,
      threadId = (!launchOnly && !this.busy && c.id) || null;
    const event = skydive ? "skydive" : "native_window";
    const started = Date.now(),
      trace = crypto.randomUUID();
    this.trace.record(event, { status: "starting" }, trace);
    if (!this.busy && this.loaded.size && !(await this.connect(true))) {
      this.trace.record(event, { status: "blocked" }, trace);
      return;
    }
    if (
      this.chat !== c ||
      (launchOnly ? this.nativeWindowBlock : this.nativeThreadBlock)
    ) {
      this.trace.record(event, { status: "blocked" }, trace);
      return;
    }
    const epoch = this.epoch;
    this.nativeLaunch = skydive ? "skydive" : "window";
    // A timeout or a short-lived launcher may still have transferred control.
    this.invalidateNativeChats();
    changed();
    try {
      const args = { key: this.key, epoch };
      let result = skydive ? await invoke<string>("open_skydive", args) : "";
      if (this.epoch !== epoch || !this.ready || this.removedElsewhere) return;
      if (skydive && result !== "isolated" && result !== "activated")
        throw Error("无法确认 Skydive 入口。请从官方 ChatGPT 侧栏打开。");
      const isolated = result === "isolated";
      if (!skydive || isolated) {
        result = await invoke<string>("open_native", { ...args, threadId });
        if (epoch !== this.epoch) return;
        this.nativeRequested = true;
      }
      if (threadId) c.writable = false;
      const status = isolated
        ? "isolated"
        : skydive
          ? "activated"
          : result === "focused"
            ? "focused"
            : "requested";
      this.trace.record(
        event,
        { status, elapsedMs: Date.now() - started },
        trace,
      );
      this.nativeHint = isolated
        ? "请在独立窗口核对账号，再点左下角的 Skydive。未切换系统默认账号。"
        : skydive
          ? "Windows 已接受 Skydive 请求。请核对官方账号。若未弹出，请从 ChatGPT 侧栏底部进入，或检查应用更新和用量。"
          : target === "guide"
            ? "已请求打开官方窗口。核对账号后，请在左下角选择 Skydive。"
            : status === "focused"
              ? "已请求切换至原生窗口，请核对账号。"
              : "";
      if (target !== "home") this.nativeThread = threadId ?? "";
    } catch (e) {
      if (epoch === this.epoch) {
        this.nativeIssue = explain(e).message;
        const code = /0x([0-9a-f]{8})/i.exec(this.nativeIssue)?.[1];
        this.trace.record(
          event,
          {
            status: this.nativeIssue.includes("超时") ? "timeout" : "error",
            code: code ? parseInt(code, 16) : undefined,
            elapsedMs: Date.now() - started,
          },
          trace,
        );
        if (target !== "home") {
          this.nativeThread = null;
          this.error = this.nativeIssue;
        }
      }
    } finally {
      if (epoch === this.epoch) {
        this.nativeLaunch = null;
        changed();
      }
    }
  }
  async reloadCurrent() {
    const c = this.chat;
    if (!c.id || this.occupied || !this.ready) return;
    await this.open(
      this.list.find((t) => t.id === c.id) ?? {
        id: c.id,
        name: c.name,
        cwd: c.dir,
        updatedAt: 0,
      },
    );
    if (!this.error && this.chat === c) {
      this.nativeThread = null;
      void this.refresh();
    }
  }
  private submitted?: Message;
  private submittedAt = 0;
  private dispatchPending = false;
  private baseline?: Counts;
  private priorTurn?: string;
  private alignUsage(thread: string, task: TurnMonitor) {
    if (!task.previousTurn) return;
    const baseline = this.journal.get(thread, task.previousTurn)?.cumulative;
    const total = task.usage?.total.totalTokens;
    if (
      baseline?.totalTokens !== undefined &&
      total !== undefined &&
      baseline.totalTokens <= total &&
      baseline.totalTokens >= (task.baseline?.totalTokens ?? 0)
    )
      task.baseline = baseline;
  }
  get taskSending() {
    return !!(this.busy && (this.submitted || this.doing === "准备会话"));
  }
  get taskStarted() {
    return this.submitted ? this.submittedAt : undefined;
  }
  private earlyPackets: Packet[] = [];
  // Do not spend the progress buffer on terminal signals or let a burst of
  // progress hide the only completion. Unrelated turns remain bounded too.
  private earlyResults = new Map<string, { error?: Packet; end?: Packet }>();
  private earlyOverflow = false;
  // Request numbers are unique within this connection. Keep the original
  // thread across manual review, selection changes and cache eviction.
  private lateRequests = new Map<
    number,
    { thread: string; state: SubmissionCheck }
  >();
  private approvalEpochs = new WeakMap<Packet, string>();
  private discardEarly(acceptedTurn?: string) {
    const packets = this.earlyPackets;
    const final = acceptedTurn
      ? this.earlyResults.get(acceptedTurn)
      : undefined;
    const overflow = this.earlyOverflow;
    this.earlyPackets = [];
    this.earlyResults.clear();
    this.earlyOverflow = false;
    for (const packet of packets) {
      const turn = packet.params?.turnId || packet.params?.turn?.id;
      if (
        acceptedTurn &&
        this.turn === acceptedTurn &&
        turn === acceptedTurn &&
        !(packet.id != null && (overflow || final?.end))
      )
        this.receive(packet, true);
      else if (packet.id != null && this.ready) this.rejectRequest(packet.id);
    }
    if (!acceptedTurn || this.turn !== acceptedTurn) return;
    if (overflow) this.fileOperations.clear();
    if (final?.error) this.receive(final.error, true);
    if (final?.end) this.receive(final.end, true);
    else if (overflow) void this.recoverOverflow(acceptedTurn);
  }
  private async recoverOverflow(turn: string) {
    const c = this.chat,
      epoch = this.epoch;
    const current = () =>
      this.epoch === epoch && this.chat === c && this.turn === turn;
    try {
      const { thread } = await this.rpc("thread/read", {
        threadId: c.id,
        includeTurns: true,
      });
      if (!current()) return;
      if (
        thread?.id !== c.id ||
        !thread.cwd ||
        !sameProject(c.dir, thread.cwd) ||
        !Array.isArray(thread.turns)
      )
        throw Error();
      const known = thread.turns.find((t: Packet) => t.id === turn);
      if (known?.status === "inProgress") return;
      if (!known || !Object.hasOwn(outcomes, known.status)) throw Error();
      for (const item of known.items ?? [])
        if (
          item?.type === "agentMessage" &&
          item.id &&
          typeof item.text === "string"
        )
          this.receive(
            {
              method: "item/completed",
              params: { threadId: c.id, turnId: turn, item },
            },
            true,
          );
      this.finish(known);
    } catch {
      if (current())
        this.error = "任务事件过多，暂时无法确认进度，请核对原会话。";
    } finally {
      changed();
    }
  }
  private rejectRequest(id: string | number) {
    void this.write({
      id,
      error: { code: -32601, message: "Unsupported or stale request" },
    }).catch(() => {});
  }
  private holdEarly(m: Packet) {
    if (m.id != null && this.earlyPackets.some((q) => q.id === m.id)) return;
    const turn = m.params.turnId || m.params.turn?.id;
    if (
      (m.method === "turn/completed" &&
        m.params.turn?.id &&
        Object.hasOwn(outcomes, m.params.turn.status)) ||
      (m.method === "error" && !m.params.willRetry)
    ) {
      let result = this.earlyResults.get(turn);
      if (!result) {
        if (this.earlyResults.size >= 64) {
          this.earlyResults.delete(this.earlyResults.keys().next().value!);
          this.earlyOverflow = true;
        }
        result = {};
        this.earlyResults.set(turn, result);
      }
      if (m.method === "error") result.error = m;
      else result.end ??= m;
      return;
    }
    if (
      m.method === "turn/plan/updated" ||
      m.method === "turn/diff/updated" ||
      m.method === "turn/started" ||
      m.method === "thread/tokenUsage/updated"
    ) {
      const previous = this.earlyPackets.findIndex(
        (p) =>
          p.method === m.method &&
          (p.params?.turnId || p.params?.turn?.id) === turn,
      );
      if (previous >= 0) {
        if (m.method === "thread/tokenUsage/updated") {
          const prior =
            this.earlyPackets[previous].params.tokenUsage?.total?.totalTokens;
          if (
            Number.isSafeInteger(prior) &&
            (m.params.tokenUsage?.total?.totalTokens ?? -1) < prior
          )
            return;
        }
        this.earlyPackets.splice(previous, 1);
      }
    }
    const prev = this.earlyPackets.at(-1);
    if (
      m.method === "item/agentMessage/delta" &&
      prev?.method === m.method &&
      prev?.params?.turnId === m.params.turnId &&
      prev?.params?.itemId === m.params.itemId &&
      typeof prev?.params?.delta === "string" &&
      typeof m.params.delta === "string" &&
      prev.params.delta.length < 65536
    ) {
      this.earlyPackets[this.earlyPackets.length - 1] = {
        ...m,
        params: { ...m.params, delta: prev.params.delta + m.params.delta },
      };
      return;
    }
    if (this.earlyPackets.length >= 256) {
      if (m.id != null) this.rejectRequest(m.id);
      this.earlyOverflow = true;
      this.error = "收到大量未确认的任务事件，请在任务结束后刷新历史核对。";
      return;
    }
    this.earlyPackets.push(m);
  }
  private turnError?: Packet;
  private checkedReset?: number;
  get canCompose() {
    return (
      !this.relayPeer &&
      !this.team &&
      this.ready &&
      !this.failedOpen &&
      !this.chat.pendingCheck &&
      (!this.busy || !!(this.submitted && this.turn))
    );
  }
  get quota() {
    return this.usage.remaining;
  }
  get quotaBlocked() {
    return this.usage.blocked;
  }
  get sendBlocked() {
    return !!this.team || !!this.relayPeer || this.dispatchBlocked;
  }
  readingHistory = false;
  get routingHold() {
    return (
      this.applyingDraftSettings ||
      !!this.draftError ||
      !!this.failedOpen ||
      this.chat.otherWindow ||
      this.chat.historyActive ||
      this.nativeOpening ||
      this.nativeAction ||
      this.verifyingIdentity ||
      [...this.cache.values()].some(
        (c) => c.pendingCheck || c.deferredChecks.length,
      )
    );
  }
  private get dispatchBlocked() {
    return (
      this.removedElsewhere ||
      this.applyingDraftSettings ||
      !!this.failedOpen ||
      !!this.chat.pendingCheck ||
      this.chat.otherWindow ||
      this.quotaBlocked ||
      this.quotaChecking ||
      this.modelUnavailable ||
      this.nativeOpening ||
      this.nativeAction
    );
  }
  list: Entry[] = [];
  private lineage = new Map<string, string | null>();
  private rememberSource(id: string, source?: string | null) {
    if (!source && this.lineage.has(id)) return;
    this.lineage.set(id, source || null);
    if (!source) return;
    const entry = this.list.find((t) => t.id === id);
    if (entry) entry.forkedFromId = source;
    const chat = this.cache.get(id);
    if (chat) {
      chat.forkedFromId = source;
      if (entry) chat.name = title(entry);
    }
  }
  // CLI 0.179 can omit forkedFromId in thread/list even when thread/read
  // returns the parent. Never infer a branch from a matching title.
  private async checkSources(epoch: string) {
    const keys = new Map<string, number>();
    for (const t of this.list) {
      const key = historyKey(t);
      if (key) keys.set(key, (keys.get(key) || 0) + 1);
      if (t.forkedFromId) this.lineage.set(t.id, t.forkedFromId);
      else t.forkedFromId = this.lineage.get(t.id) ?? null;
    }
    const candidates = this.list
      .filter(
        (t) => !this.lineage.has(t.id) && (keys.get(historyKey(t)) || 0) > 1,
      )
      .slice(0, 12);
    for (const t of candidates) {
      if (!this.ready || this.epoch !== epoch) return;
      try {
        const { thread } = await this.rpc("thread/read", {
          threadId: t.id,
          includeTurns: false,
        });
        if (this.epoch !== epoch) return;
        if (thread?.id === t.id) this.rememberSource(t.id, thread.forkedFromId);
      } catch {
        // A metadata lookup must not prevent opening or continuing a chat.
      }
    }
    if (candidates.length && this.epoch === epoch) changed();
  }
  cursor = "";
  loading = false;
  private queuedRefresh = false;
  private pagesLoaded = 1;
  failedOpen?: Entry;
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
        !c.ephemeral &&
        c !== this.chat &&
        c.dir &&
        (c.draft || c.pendingCheck) &&
        (!c.id || !listed.has(c.id)),
    );
  }
  restoreDraft(c: Conversation) {
    if (!this.ready || this.occupied || !this.unlistedDrafts.includes(c))
      return;
    this.failedOpen = undefined;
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
  readonly trace: SessionTrace;
  constructor(
    public profile: Profile,
    public persist?: () => void | Promise<boolean>,
  ) {
    this.trace = new SessionTrace(profile.key);
  }
  get key() {
    return this.profile.key;
  }
  get dirty() {
    return (
      !!this.chat.draft ||
      [...this.cache.values()].some((c) => c.draft || c.relayUnsaved)
    );
  }
  private draftWork = Promise.resolve();
  private lastCheckpoint = "";
  private draftLoading = false;
  get draftsSettled() {
    return this.draftWork;
  }
  private async unlockDrafts() {
    if (
      !this.profile.encryptDrafts ||
      !this.profile.saveDrafts ||
      this.draftLoading
    )
      return;
    this.draftLoading = true;
    try {
      const store = this.draftStore();
      await store.unlock();
      if (store === this.drafts && this.restoredDrafts) store.refresh();
    } finally {
      this.draftLoading = false;
    }
  }
  private protectRows(store: DraftStore, rows: DraftRow[]) {
    const signature = JSON.stringify(rows);
    if (this.lastCheckpoint === signature) return !this.draftError;
    this.lastCheckpoint = signature;
    const current = () => this.drafts === store && !!this.profile.saveDrafts;
    this.draftWork = this.draftWork.then(async () => {
      if (!current()) return;
      try {
        await store.saveProtected(rows, current);
        if (current() && this.draftError) {
          this.draftError = "";
          changed();
        }
      } catch {
        if (!current()) return;
        this.lastCheckpoint = "";
        const error =
          "Windows 草稿加密保存失败。未改用明文，请检查本机存储并重试。";
        if (this.draftError !== error) {
          this.draftError = error;
          changed();
        }
      }
    });
    return true;
  }
  private restoredDrafts = false;
  private drafts?: DraftStore;
  draftError = "";
  get draftNotice() {
    return this.drafts?.notice || "";
  }
  get draftCopies() {
    return this.drafts?.copies ?? [];
  }
  discardCopy(copy: SavedDraft) {
    try {
      this.drafts?.discard(copy);
    } catch {
      this.draftError = "无法删除本机副本，请检查存储。";
    }
    changed();
  }
  private draftStore() {
    const owner = this.profile.ownerHash!;
    return (this.drafts ??= new DraftStore(
      localStorage,
      owner,
      this.profile.encryptDrafts
        ? {
            seal: (data) => invoke<string>("protect_draft", { owner, data }),
            open: (sealed) =>
              invoke<string>("restore_draft", { owner, sealed }),
          }
        : undefined,
    ));
  }
  clearDrafts() {
    if (this.profile.ownerHash) this.draftStore().clear();
    this.drafts = undefined;
    this.lastCheckpoint = "";
    this.profile.saveDrafts = false;
    this.draftError = "";
    this.restoredDrafts = false;
  }
  enableDrafts() {
    if (!this.ready || !this.profile.ownerHash || this.removedElsewhere) return;
    if (this.recoverableDrafts) throw Error("请先恢复已有的加密草稿。");
    this.drafts = undefined;
    this.lastCheckpoint = "";
    this.draftStore().enable();
    this.profile.saveDrafts = true;
    this.saveDrafts();
  }
  syncDrafts(key: string | null) {
    if (!this.profile.saveDrafts || !this.drafts?.matches(key)) return;
    try {
      if (this.drafts.disabled) {
        this.profile.saveDrafts = false;
        this.drafts = undefined;
        this.draftError = "";
        this.restoredDrafts = false;
      } else if (this.profile.encryptDrafts && this.ready) {
        const store = this.drafts;
        this.draftWork = this.draftWork
          .then(async () => {
            await store.unlock();
            if (this.drafts !== store) return;
            store.refresh();
            changed();
          })
          .catch(() => {
            this.draftError = "无法同步加密草稿，请重试。";
            changed();
          });
      } else if (!this.profile.encryptDrafts) this.drafts.refresh();
    } catch {
      this.draftError = "无法同步本机草稿，请重试。";
    }
    changed();
  }
  saveDrafts() {
    if (
      !this.profile.saveDrafts ||
      !this.profile.ownerHash ||
      this.draftLoading ||
      this.applyingDraftSettings ||
      this.removedElsewhere
    )
      return true;
    try {
      if (!this.restoredDrafts && this.ready) this.restoreLocalDrafts();
      if (!this.restoredDrafts) return !this.draftError;
      const rows: DraftRow[] = [];
      for (const c of new Set([this.chat, ...this.cache.values()])) {
        // A new team prompt has no stable draft key until thread/start.
        // Keep an unrelated unsent "new:<project>" draft intact.
        if (c.ephemeral || ((this.team?.chat === c || c.allocating) && !c.id))
          continue;
        const pending =
          c.pendingCheck ??
          (this.chat === c && this.submitted
            ? {
                text: this.submitted.text,
                turnId: this.turn || undefined,
                boundary: c.boundary,
                submittedAt: this.submittedAt,
                returned: false,
              }
            : undefined);
        if (!c.draft && !pending) continue;
        rows.push({
          id: c.id,
          dir: c.pendingCheck?.dir ?? c.dir,
          draft: c.draft,
          submitted: pending?.text,
          turnId: pending?.turnId,
          boundary: pending?.boundary,
          submittedAt: pending?.submittedAt,
          returned: pending?.returned,
        });
      }
      if (this.profile.encryptDrafts)
        return this.protectRows(this.draftStore(), rows);
      this.draftStore().save(rows);
      this.draftError = "";
      return true;
    } catch {
      this.draftError = "本机草稿保存失败，请检查可用空间。退出前请复制草稿。";
      return false;
    }
  }
  private restoreLocalDrafts() {
    if (
      this.restoredDrafts ||
      !this.profile.ownerHash ||
      !this.profile.saveDrafts
    )
      return;
    try {
      const store = this.draftStore();
      if (store.disabled) {
        this.profile.saveDrafts = false;
        return;
      }
      for (const row of store.load()) {
        const key = draftSlot(row);
        const c = this.cache.get(key) ?? new Conversation(row.dir);
        if (c.dir && !sameProject(c.dir, row.dir)) {
          store.keepCopy(row);
          continue;
        }
        if (
          c.pendingCheck ||
          (c === this.chat && this.submitted) ||
          (c.draft && c.draft !== row.draft)
        ) {
          store.keepCopy(row);
          if (
            !row.submitted ||
            c.pendingCheck ||
            (c === this.chat && this.submitted)
          )
            continue;
        }
        c.id = row.id;
        if (!c.draft) c.draft = row.draft;
        if (c.id && row.submitted) {
          c.pendingCheck = {
            request: -1,
            dir: row.dir,
            text: row.submitted,
            turnId: row.turnId,
            boundary: row.boundary,
            submittedAt: row.submittedAt,
            returned: row.returned,
            checking: false,
            idle: false,
            note: "上次任务结果未确认，请核对原会话。",
          };
        }
        this.cache.set(key, c);
      }
      this.restoredDrafts = true;
      this.draftError = "";
    } catch {
      this.draftError = "本机草稿读取失败，请检查存储后重试。";
    }
  }
  private write(data: Packet) {
    return invoke("packet", { key: this.key, epoch: this.epoch, data });
  }
  private async rpc(method: string, params: Packet = {}): Promise<Packet> {
    const id = method === "initialize" ? 0 : ++this.seq;
    const trace = this.trace.current;
    const request = {
      method,
      request: id,
      threadId: params.threadId,
      turnId: params.turnId,
      includeTurns: params.includeTurns,
    };
    let timedOut = false;
    let timer: number | undefined;
    try {
      const result = await new Promise<Packet>((resolve, reject) => {
        this.calls.set(id, { resolve, reject });
        timer = window.setTimeout(
          () => {
            timedOut = true;
            reject(new ReplyTimeout(id, method));
          },
          method === "account/rateLimits/read" ||
            method === "account/usage/read" ||
            method === "model/list" ||
            method === "windowsSandbox/readiness"
            ? 12000
            : 60000,
        );
        this.trace.record("request", request, trace);
        this.write({ id, method, params }).catch(reject);
      });
      this.trace.record(
        "response",
        {
          ...request,
          afterId: result?.thread?.id,
          turnId: result?.turn?.id ?? params.turnId,
          forkedFromId: result?.thread?.forkedFromId,
          parentThreadId: result?.thread?.parentThreadId,
          status: result?.turn?.status,
          count: result?.data?.length,
        },
        trace,
      );
      return result;
    } catch (error) {
      this.trace.record(
        "rpc_failed",
        {
          ...request,
          code: (error as Packet)?.code,
          status: timedOut ? "timeout" : "error",
        },
        trace,
      );
      throw error;
    } finally {
      clearTimeout(timer);
      this.calls.delete(id);
    }
  }
  close(reason = "") {
    const notify = this.turnWatch?.notify;
    this.stopWatch();
    if (this.team) this.team.detached = true;
    const epoch = this.epoch;
    for (const c of new Set([this.chat, ...this.cache.values()])) {
      if (c.pendingCheck)
        c.pendingCheck = {
          ...c.pendingCheck,
          checking: false,
          idle: false,
          note: "连接已变化，请重新核对任务。",
        };
    }
    // While the encrypted checkpoint is pending, turn/start has not left
    // this client. Keep the prompt editable without an uncertain submission.
    if (this.dispatchPending && this.submitted) {
      const pending = this.submitted;
      this.chat.messages = this.chat.messages.filter((m) => m !== pending);
      this.chat.draft = pending.text;
      this.chat.sendError = "保存草稿期间连接中断，提问尚未发送。";
      this.submitted = undefined;
    }
    if (this.submitted || this.turn)
      this.trace.record("disconnected", {
        afterId: this.chat.id,
        turnId: this.turn,
      });
    if (this.submitted) {
      if ((this.turn || !this.turnError) && !this.chat.pendingCheck) {
        this.chat.pendingCheck = {
          turnId: this.turn || undefined,
          notify,
          dir: this.chat.dir,
          boundary: this.chat.boundary,
          submittedAt: this.submittedAt,
          returned: !this.chat.draft,
          request: -1,
          checking: false,
          idle: false,
          note: "发送期间连接中断，请核对任务状态。",
          text: this.submitted.text,
        };
      }
      const failure = this.turnError
        ? explain(this.turnError).message
        : "连接中断，任务状态未知。请先检查历史，避免重复发送。";
      if (this.chat.pendingCheck && !this.chat.draft)
        this.chat.pendingCheck.returned = true;
      this.markFailed(failure, this.turn);
    }
    this.checkDeferred(this.chat);
    for (const c of new Set([this.chat, ...this.cache.values()])) {
      // The owner connection may disappear before the temporary worker
      // stops. Only endRelay can release the original conversation then.
      if (this.relayPeer && c === this.chat) continue;
      this.releaseThread(c, true);
    }
    this.epoch = "";
    this.verifyingIdentity = false;
    if (this.identityConflict || reason.includes("登录状态已变化"))
      this.identityChanged = true;
    this.lateRequests.clear();
    this.earlyPackets = [];
    this.earlyResults.clear();
    this.earlyOverflow = false;
    this.dispatchPending = false;
    this.lineage.clear();
    this.loaded.clear();
    this.restarting = false;
    this.ready = false;
    this.busy = false;
    this.readingHistory = false;
    this.loading = false;
    this.queuedRefresh = false;
    this.models = [];
    this.modelsLoading = false;
    this.modelsError = "";
    this.nativeLaunch = null;
    this.nativeThread = null;
    this.nativeHint = "";
    this.status = "离线";
    this.turn = this.doing = "";
    this.clearApprovals();
    this.error = reason;
    this.quotaChecking = false;
    this.recheckDenial = false;
    this.quotaError = "";
    this.recovered = false;
    this.checkedReset = undefined;
    this.lastQuotaSuccess = 0;
    this.nativeIssue = "";
    this.submitted = this.turnError = undefined;
    for (const m of this.chat.messages) m.streaming = false;
    for (const c of new Set([this.chat, ...this.cache.values()])) {
      c.attached = false;
      c.writable = false;
      c.firstTurnUnused = false;
      c.task = undefined;
    }
    for (const call of this.calls.values()) call.reject(Error("已断开"));
    this.calls.clear();
    this.saveDrafts();
    changed();
    return invoke("disconnect", { key: this.key, epoch }).catch(() => {});
  }
  async connect(restart = false) {
    if (
      this.relayPeer ||
      this.team?.relay ||
      this.busy ||
      (restart && this.unresolved) ||
      this.removedElsewhere ||
      this.bindingConflict ||
      this.ready !== restart ||
      this.turn ||
      this.approval.length
    )
      return false;
    const old = this.epoch;
    this.busy = true;
    this.restarting = restart;
    if (restart) this.doing = "正在释放会话并核对账号";
    this.error = "";
    this.needsLogin = false;
    this.identityConflict = false;
    this.status = "连接中";
    changed();
    const epoch = (this.epoch = crypto.randomUUID());
    try {
      if (restart) {
        for (const call of this.calls.values())
          call.reject(Error("正在重新连接"));
        this.calls.clear();
        this.loaded.clear();
        for (const c of new Set([this.chat, ...this.cache.values()]))
          c.attached = false;
        this.loading = this.modelsLoading = this.quotaChecking = false;
        this.queuedRefresh = false;
        await invoke("disconnect", { key: this.key, epoch: old });
      }
      await listening;
      if (this.epoch !== epoch) return false;
      const available = await invoke<boolean>("connect", {
        key: this.key,
        home: this.profile.home,
        epoch,
      });
      if (this.epoch !== epoch) return false;
      if (available === false) {
        this.needsLogin = true;
        throw Error("尚未设置此账号，请使用 ChatGPT 登录。");
      }
      await this.rpc("initialize", {
        clientInfo: {
          name: "codex_hub",
          title: "Codex Hub",
          version: hubVersion,
        },
      });
      if (this.epoch !== epoch) return false;
      await this.write({ method: "initialized", params: {} });
      if (this.epoch !== epoch) return false;
      const { account } = await this.rpc("account/read", {
        refreshToken: false,
      });
      if (this.epoch !== epoch) return false;
      if (!account?.email || account.type !== "chatgpt") {
        this.needsLogin = true;
        throw Error("此目录还没有可用的 ChatGPT 登录，请先登录。");
      }
      const hash = await ownerHash(this.profile, account.email);
      if (this.epoch !== epoch) return false;
      try {
        verifyIdentity(account.email, this, hash);
      } catch (error) {
        this.identityConflict = true;
        this.needsLogin = true;
        throw error;
      }
      // Reserve the email synchronously across the draft decryption await.
      this.email = account.email.trim();
      this.verifyingIdentity = true;
      if (!this.profile.ownerHash) {
        this.profile.ownerHash = hash;
        const bound = await this.persist?.();
        if (this.epoch !== epoch) return false;
        if (this.removedElsewhere) throw Error("该账号已在另一窗口移除。");
        if (bound === false) {
          this.profile.ownerHash = undefined;
          throw Error("账号绑定未保存，请检查本机设置后重新连接。");
        }
      }
      this.plan = account.planType;
      if (this.profile.encryptDrafts && this.profile.saveDrafts) {
        try {
          await this.unlockDrafts();
        } catch {
          this.draftError = "加密草稿读取失败，请检查本机存储。";
        }
        if (this.epoch !== epoch) return false;
      }
      verifyIdentity(this.email, this, hash);
      this.verifyingIdentity = false;
      this.identityChanged = false;
      this.ready = true;
      void this.journal.load(hash);
      this.restoreLocalDrafts();
      this.status = "已连接";
      this.restarting = false;
      if (restart) {
        await this.refreshQuota(this.unconfirmedDenial);
        if (this.epoch !== epoch) return false;
        this.doing = "";
        this.busy = false;
        changed();
        return true;
      }
      this.busy = false;
      const check = this.refreshQuota(this.unconfirmedDenial);
      if (this.chat.pendingCheck) void this.checkSubmission();
      void this.refresh();
      void this.refreshModels();
      await check;
      return this.epoch === epoch && this.ready;
    } catch (e) {
      if (this.epoch === epoch) {
        const failure = explain(e);
        if (failure.message.includes("登录已失效")) this.needsLogin = true;
        await this.close(failure.message);
      }
      return false;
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
    await this.refreshQuota(this.unconfirmedDenial);
  }
  private lastQuotaRead = 0;
  lastQuotaSuccess = 0;
  async pollQuota(now = Date.now()) {
    if (!this.ready || this.quotaChecking || this.busy || this.restarting)
      return;
    if (now - this.lastQuotaRead >= (this.quotaError ? 60000 : 300000))
      await this.refreshQuota(this.unconfirmedDenial);
  }
  recovered = false;
  async readAccountUsage() {
    const epoch = this.epoch;
    const current = () =>
      epoch &&
      epoch === this.epoch &&
      this.ready &&
      !this.removedElsewhere &&
      !this.hideHistory;
    if (!current()) return;
    let result;
    try {
      result = await this.rpc("account/usage/read");
    } catch (err) {
      if (!current()) return;
      if ((err as Packet)?.code === -32601)
        throw Error(
          "当前 Codex 服务不支持账号用量，请更新 CLI 后重试。本机统计不受影响。",
        );
      throw Error("账号用量暂时不可用，请稍后重试或检查 CLI 版本。");
    }
    if (!current()) return;
    const usage = parseAccountUsage(result);
    if (!usage) throw Error("当前 Codex 服务没有返回可用的账号统计。");
    return usage;
  }
  private recheckDenial = false;
  private unconfirmedDenial = false;
  private verifyRecoveredQuota() {
    this.unconfirmedDenial = true;
    this.usage.exhaust();
    this.recovered = false;
    // An already running read predates the newly discovered rejection.
    if (this.quotaChecking) this.recheckDenial = true;
    else void this.refreshQuota(true);
  }
  async refreshQuota(afterDenial = false) {
    if (!this.ready || this.restarting || this.quotaChecking) return;
    this.lastQuotaRead = Date.now();
    const wasBlocked = this.quotaBlocked;
    const epoch = this.epoch,
      revision = this.usage.revision;
    this.usage.beginRead();
    this.quotaChecking = true;
    this.quotaError = "";
    changed();
    try {
      const r = await this.rpc("account/rateLimits/read");
      if (this.epoch !== epoch) return;
      const limits = r.rateLimitsByLimitId;
      const unclassified =
        limits &&
        Object.keys(limits).length > 0 &&
        r.rateLimits?.limitId !== "codex";
      const snapshot =
        limits?.codex ?? (unclassified ? undefined : r.rateLimits);
      // Do not let another service's allowance or an unqualified progress
      // snapshot override a newly discovered Codex denial. Legacy CLIs can
      // still supply a fresh period via an explicit subsequent refresh.
      const allowed = afterDenial
        ? (r.ordinaryUsageAllowed ?? null)
        : r.ordinaryUsageAllowed;
      if (!this.usage.finishRead(snapshot, allowed, revision)) {
        if (revision === this.usage.revision) {
          this.quotaError = "未收到有效额度数据，请刷新额度。";
          this.recovered = false;
        }
        return;
      }
      if (afterDenial && this.quotaBlocked && allowed == null)
        this.quotaError = "已核对到额度拒绝，请稍后刷新确认可用额度。";
      this.lastQuotaSuccess = Date.now();
      if (!this.quotaBlocked) {
        this.checkedReset = undefined;
        this.unconfirmedDenial = false;
      }
      this.recovered =
        wasBlocked && !this.quotaBlocked && (this.quota ?? 0) > 0;
    } catch (error) {
      if (this.epoch === epoch) {
        this.recovered = false;
        if (explain(error).quota) this.usage.exhaust();
        else this.quotaError = "额度读取失败，请刷新额度。";
      }
    } finally {
      if (this.epoch === epoch) {
        this.quotaChecking = false;
        if (this.recheckDenial) {
          this.recheckDenial = false;
          void this.refreshQuota(true);
        }
        changed();
      }
    }
  }
  releaseIdle() {
    // The temporary worker borrows the peer's editor and restores it when
    // done. Do not discard the messages underneath it during a long run.
    if (this.team?.relay || this.chat.allocating) return;
    for (const [request, { thread, state }] of this.lateRequests)
      if (
        this.cache.get(thread)?.pendingCheck !== state &&
        Date.now() - (state.submittedAt ?? 0) > 30 * 60_000
      )
        this.lateRequests.delete(request);
    for (const [key, c] of this.cache) {
      if (c === this.chat || c.relayUnsaved) continue;
      // open() reloads history. Keep drafts, model choices and failure labels.
      if (c.messages.length) c.messages = [];
      if (!c.pendingCheck && !c.attached && !c.needsHistorySync)
        c.previousTurns = new Set();
      c.diff = "";
      if (
        this.cache.size > 32 &&
        !c.draft &&
        !c.sendError &&
        !c.failures.size &&
        !c.model &&
        !c.effort &&
        !c.pendingCheck &&
        !c.needsHistorySync &&
        !c.firstTurnUnused &&
        !c.writable &&
        (!c.task || !!c.task.outcome)
      )
        this.cache.delete(key);
    }
  }
  private relatedTrace(
    event: "before_related" | "after_related",
    chat: Conversation,
    trace: string,
  ) {
    const entries = this.list.filter((t) => relatedEntry(t, chat));
    for (const t of entries.slice(0, 12))
      this.trace.record(
        event,
        {
          threadId: t.id,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
          parentThreadId: t.parentThreadId,
          forkedFromId: t.forkedFromId,
          count: entries.length,
        },
        trace,
      );
  }
  async refresh(more = false) {
    if (this.removedElsewhere) return;
    const epoch = this.epoch,
      trace = this.trace.current,
      chat = this.chat;
    if (!this.ready || this.restarting || this.loading) {
      if (!more && this.ready && !this.restarting && this.loading)
        this.queuedRefresh = true;
      this.trace.record("refresh_skipped", { threadId: chat.id }, trace);
      return;
    }
    this.loading = true;
    changed();
    try {
      // Publish one coherent snapshot. Never reuse old rows merely because
      // the new first page has a continuation cursor.
      const page = new Map<string, Entry>();
      if (more) for (const row of this.list) page.set(row.id, row);
      let cursor = more ? this.cursor : "",
        count = 0;
      const seenCursors = new Set<string>();
      do {
        seenCursors.add(cursor);
        const r = await this.rpc("thread/list", {
          archived: false,
          currentAccountOnly: true,
          sortKey: "updated_at",
          limit: 60,
          ...(cursor ? { cursor } : {}),
        });
        if (epoch !== this.epoch) return;
        if (!Array.isArray(r.data)) throw Error("历史列表响应无效");
        for (const row of r.data)
          if (row.id && (more || !page.has(row.id))) page.set(row.id, row);
        count++;
        cursor = r.nextCursor || "";
        if (cursor && seenCursors.has(cursor))
          throw Error("历史分页游标重复，请重试。");
      } while (!more && cursor && count < this.pagesLoaded);
      this.list = [...page.values()];
      this.cursor = cursor;
      this.pagesLoaded = more ? this.pagesLoaded + 1 : count;
      if (this.error.startsWith("会话列表加载失败。")) this.error = "";
      void this.checkSources(epoch);
      this.trace.record(
        "refresh",
        {
          threadId: chat.id,
          count: this.list.length,
          status: more ? "more" : "first",
        },
        trace,
      );
      if (chat.id) this.relatedTrace("after_related", chat, trace);
    } catch (e) {
      if (epoch === this.epoch)
        this.error = "会话列表加载失败。" + explain(e).message;
    } finally {
      if (epoch === this.epoch) {
        this.loading = false;
        if (this.queuedRefresh) {
          this.queuedRefresh = false;
          void this.refresh();
        }
        changed();
      }
    }
  }
  fresh(dir: string, transferDraft = false) {
    if (this.occupied) return;
    if (this.failedOpen && transferDraft) return;
    this.failedOpen = undefined;
    const previous = this.chat;
    // Reselecting the project in the composer is not a New Chat action.
    if (transferDraft && previous.id && sameProject(previous.dir, dir)) return;
    const k = "new:" + normalize(dir);
    if (!this.cache.has(k))
      this.cache.set(k, Object.assign(new Conversation(dir), this.preference));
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
    if (this.occupied || !this.ready || this.removedElsewhere) return;
    if (this.nativeOpening) {
      this.failedOpen = { ...e };
      this.error = "打开会话失败。原生窗口正在启动，请稍后重新打开。";
      changed();
      return;
    }
    this.trace.begin();
    this.trace.record("open", { beforeId: this.chat.id, threadId: e.id });
    // Keep the target locked even if a disconnect invalidates this read's epoch.
    this.failedOpen = { ...e };
    this.busy = true;
    this.readingHistory = true;
    this.doing = "读取会话";
    this.error = "";
    changed();
    const epoch = this.epoch;
    try {
      const read = await this.rpc("thread/read", {
        threadId: e.id,
        includeTurns: true,
      });
      if (epoch !== this.epoch) return;
      const thread = read.thread;
      if (!e.id || thread.id !== e.id) throw Error("会话标识不一致");
      if (read.turnsBackwardsCursor || read.itemsBackwardsCursor)
        throw Error("原会话历史尚未读全，已保留原草稿，请刷新后重试。");
      const existing = this.cache.get(e.id);
      const transfer = !!(
        existing?.draft &&
        !existing.relayUnsaved &&
        existing.dir &&
        !existing.pendingCheck &&
        !existing.needsHistorySync &&
        thread.cwd &&
        !sameProject(existing.dir, thread.cwd) &&
        typeof window.confirm === "function" &&
        window.confirm(
          "这条会话的项目目录已变化。\n原目录  " +
            existing.dir +
            "\n新目录  " +
            thread.cwd +
            "\n\n将草稿移到新目录并以只读模式打开？取消会保留原草稿并暂停发送。",
        )
      );
      this.applyHistory(e, thread, transfer);
    } catch (err) {
      this.trace.record("open_failed", {
        threadId: e.id,
        afterId: this.chat.id,
      });
      if (epoch === this.epoch)
        this.error = "打开会话失败。" + explain(err).message;
    } finally {
      if (epoch === this.epoch) {
        this.readingHistory = false;
        this.busy = false;
        changed();
      }
    }
  }
  private applyHistory(e: Entry, thread: Packet, transfer = false) {
    const c = this.cache.get(e.id) || new Conversation(thread.cwd);
    if (c.relayUnsaved && (!thread.cwd || !sameProject(thread.cwd, c.dir)))
      throw Error("接力答复尚未保存，不能转移会话目录。请先重试保存。");
    if (
      c.pendingCheck &&
      (!thread.cwd || !sameProject(thread.cwd, c.pendingCheck.dir))
    )
      throw Error(
        "原会话目录与提交时不一致，已保留原草稿并暂停发送。请核对项目后重新打开。",
      );
    if (
      c.draft &&
      c.dir &&
      !transfer &&
      (!thread.cwd || !sameProject(thread.cwd, c.dir))
    )
      throw Error(
        "草稿的原项目目录与当前会话不一致，未转移草稿。请核对目录后重新打开。",
      );
    if (
      c.needsHistorySync &&
      (!fullHistory(thread) ||
        (c.boundary && thread.turns.length < c.boundary.count) ||
        !thread.cwd ||
        !sameProject(thread.cwd, c.dir))
    )
      throw Error("原会话的最新内容尚未确认，请稍后刷新。");
    c.needsHistorySync = false;
    c.historyActive = hasRunningTurn(thread);
    c.firstTurnUnused = false;
    c.id = e.id;
    this.rememberSource(e.id, thread.forkedFromId || e.forkedFromId);
    c.forkedFromId = this.lineage.get(e.id) || undefined;
    c.name = title({
      ...e,
      forkedFromId: c.forkedFromId,
    });
    c.savedModel = thread.model ?? c.savedModel;
    c.savedEffort = thread.reasoningEffort ?? c.savedEffort;
    // Preserve unsent per-conversation choices when revisiting a draft.
    if (!c.draft) {
      c.model = "";
      c.effort = "";
    }
    c.dir = c.pendingCheck?.dir ?? (thread.cwd || e.cwd || c.dir);
    c.attached = false;
    c.writable = false;
    c.messages = [];
    c.messageEnds.clear();
    c.rememberTurns(thread.turns);
    c.boundary = historyBoundary(thread.turns);
    const last = thread.turns?.at(-1);
    c.tailStatus = last?.status;
    c.tailStart = undefined;
    if (c.task && (last?.id !== c.task.id || last.status !== c.task.outcome))
      c.task = undefined;
    if (
      !c.task &&
      last?.id &&
      Object.hasOwn(outcomes, last.status) &&
      Number.isSafeInteger(last.durationMs) &&
      last.durationMs >= 0
    ) {
      c.task = new TurnMonitor(last.id, 0);
      c.task.finish(last.status, last.durationMs);
    }
    for (const t of thread.turns || []) {
      if (t === last && Array.isArray(t.items)) c.tailStart = c.messages.length;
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
            ...(item.phase === "commentary" && { commentary: true }),
            ...(t.status !== "completed" && { incomplete: true }),
          });
        if (item.type === "userMessage")
          c.messages.push({
            role: "user",
            failure,
            ...(t.status !== "completed" && { incomplete: true }),
            text: promptText(item),
          });
      }
      if (t.id) c.messageEnds.set(t.id, c.messages.length);
    }
    this.cache.set(e.id, c);
    this.failedOpen = undefined;
    this.chat = c;
    if (typeof document !== "undefined" && this.profile.ownerHash) {
      const key = threadKey(this.profile.ownerHash, c.id);
      try {
        if (localStorage.getItem(key)) this.syncThread(key);
      } catch {
        // The submission guard also verifies the lock before dispatch.
      }
    }
    this.trace.record("opened", {
      afterId: c.id,
      count: thread.turns?.length,
      forkedFromId: c.forkedFromId,
    });
    this.doing = "";
  }
  async checkSubmission(review = false) {
    const c = this.chat,
      state = c.pendingCheck,
      epoch = this.epoch;
    if (c.ephemeral) {
      if (state)
        state.note =
          "临时接力未收到确认，不能从普通历史回读。请等待回执或停止接力，勿重复发送。";
      changed();
      return;
    }
    if (
      !state ||
      !this.ready ||
      state.checking ||
      c.otherWindow ||
      !c.id ||
      (review && !state.idle)
    )
      return;
    state.checking = true;
    state.recheck = false;
    state.idle = false;
    state.note = "正在核对原会话的任务状态…";
    changed();
    try {
      const read = await this.rpc("thread/read", {
        threadId: c.id,
        includeTurns: true,
      });
      const { thread } = read;
      if (state.recheck) return;
      if (read.turnsBackwardsCursor || read.itemsBackwardsCursor) throw Error();
      if (
        this.epoch !== epoch ||
        c.pendingCheck !== state ||
        c.otherWindow ||
        this.chat !== c ||
        this.turn ||
        this.failedOpen
      )
        return;
      if (
        thread?.id !== c.id ||
        !Array.isArray(thread.turns) ||
        !sameProject(c.dir, state.dir) ||
        !thread.cwd ||
        !sameProject(thread.cwd, state.dir)
      )
        throw Error();
      const last = thread.turns.at(-1);
      const position = state.turnId
        ? thread.turns.findIndex((t: Packet) => t.id === state.turnId)
        : -1;
      // Even an exact response ID cannot settle a request with a turn from
      // before its submission. This check also covers restored checkpoints.
      if (
        state.turnId &&
        (state.priorIds?.has(state.turnId) ||
          state.boundary?.last === state.turnId ||
          (position >= 0 &&
            state.boundary &&
            position < state.boundary.count &&
            thread.turns[state.boundary.count - 1]?.id === state.boundary.last))
      ) {
        state.invalidReceipt = state.conflict = true;
        state.turnId = undefined;
      }
      const known =
        state.turnId && position >= 0 ? thread.turns[position] : undefined;
      const candidate = !state.turnId
        ? candidateTurn(
            thread.turns,
            state.boundary,
            state.text,
            state.submittedAt,
          )
        : undefined;
      if (candidate && state.candidate !== candidate.id) {
        state.candidate = candidate.id;
        this.trace.record(
          "candidate",
          {
            threadId: c.id,
            request: state.request,
            turnId: candidate.id,
            status: candidate.status,
          },
          state.trace,
        );
      }
      const latest = known ?? candidate;
      if (
        latest &&
        latest === last &&
        latest.status === "failed" &&
        explain(latest.error).quota &&
        state.quotaChecked !== latest.id
      ) {
        state.quotaChecked = latest.id;
        this.verifyRecoveredQuota();
      }
      if (known && this.finishConflict(state, known)) return;
      if (
        known?.status === "inProgress" &&
        !state.terminal &&
        !thread.turns.some(
          (t: Packet) => t !== known && t.status === "inProgress",
        ) &&
        known.id &&
        state.request >= 0 &&
        this.submitted &&
        !this.turn &&
        !this.chat.seenTurn(known.id) &&
        this.busy &&
        known === last
      ) {
        this.beginTurn(known.id);
        return;
      }
      if (hasRunningTurn(thread) || this.approval.length) {
        state.note = state.terminal
          ? "原任务已结束，历史中仍有任务运行。请稍后核对这条会话，可先使用其他会话。"
          : state.conflict
            ? "任务回执与候选 ID 不一致，已暂停审批和停止。请稍后核对原任务。"
            : candidate
              ? "发现相同提问，尚未确认任务归属。已暂停审批、停止和重发。"
              : "原会话有任务进行中，暂不可重发。请等待任务完成后核对。";
      } else if (
        state.turnId &&
        (!known || !Object.hasOwn(outcomes, known.status))
      ) {
        state.note = "未查到原任务的结束状态，仍暂停发送。请稍后核对。";
      } else if (
        (!last || Object.hasOwn(outcomes, last.status)) &&
        (thread.status?.type === "idle" ||
          ((known || candidate) && thread.status?.type === "notLoaded"))
      ) {
        const same = last?.items?.some(
          (i: Packet) =>
            i.type === "userMessage" &&
            i.content?.some(
              (x: Packet) => x.type === "text" && x.text === state.text,
            ),
        );
        // Repeated prompts (especially “继续”) are common. An old matching
        // message alone cannot establish that this request was accepted.
        const completed = known?.status === "completed";
        if (review) {
          const entry = this.list.find((t) => t.id === c.id) ?? {
            id: c.id,
            cwd: c.dir,
            name: c.name,
            updatedAt: 0,
          };
          if (
            known &&
            state.submittedAt &&
            Object.hasOwn(outcomes, known.status) &&
            !this.journal.get(c.id, known.id)
          ) {
            const task = new TurnMonitor(known.id, state.submittedAt);
            task.outcome = known.status;
            if (Number.isSafeInteger(known.durationMs) && known.durationMs >= 0)
              task.duration = known.durationMs;
            task.model = c.model || c.savedModel;
            const end = Number.isSafeInteger(known.completedAt)
              ? known.completedAt * (known.completedAt < 1e12 ? 1000 : 1)
              : state.submittedAt + (task.duration ?? 0);
            this.journal.finish(
              c.id,
              task,
              failureType(explain(known.error).message),
              end,
            );
          }
          this.applyHistory(entry, thread);
          if (
            known &&
            state.notify &&
            !state.invalidReceipt &&
            !state.conflict &&
            Object.hasOwn(outcomes, known.status)
          ) {
            state.notify(
              known.status,
              c.task?.id === known.id ? c.task : undefined,
              terminalText(known),
            );
            state.notify = undefined;
          }
          if (completed && state.returned && c.draft === state.text)
            c.draft = "";
          else if (!completed && !c.draft) {
            c.draft = state.text;
            state.restoredVersion = c.draftVersion;
          }
          this.trace.record(
            "reviewed",
            {
              threadId: c.id,
              request: state.request,
              turnId: known?.id,
              status: known?.status,
            },
            state.trace,
          );
          c.pendingCheck = undefined;
          this.checkDeferred(c);
          this.discardEarly();
          this.submitted = this.turnError = undefined;
          this.busy = false;
          this.error = "";
          this.releaseThread(c);
          this.saveDrafts();
          void this.refresh();
          return;
        }
        state.idle = true;
        state.note = state.invalidReceipt
          ? "回执引用了提交前的旧任务，未计为完成。请查看历史，原提问会保留。"
          : completed
            ? "已找到完成记录，查看历史后不会重新填入原提问。"
            : same
              ? "有相同提问，但无法确认是本次发送。将保留草稿，请核对历史后再决定。"
              : "未发现运行中的任务，仍需检查历史确认是否已执行。";
      } else state.note = "服务尚未确认空闲，请稍后重新核对。";
    } catch {
      state.note = "核对失败，仍暂停发送。请稍后重试。";
    } finally {
      state.checking = false;
      if (
        state.recheck &&
        this.epoch === epoch &&
        this.chat === c &&
        c.pendingCheck === state &&
        !this.turn
      ) {
        state.idle = false;
        void this.checkSubmission();
      }
      changed();
    }
  }
  async reviewSubmission() {
    const c = this.chat,
      state = c.pendingCheck;
    if (
      !state?.idle ||
      state.checking ||
      this.approval.length ||
      this.turn ||
      !this.ready ||
      c.otherWindow
    )
      return;
    // Reopening a crashed window loses its Web Lock. Serialize the final
    // review with any other sender and consume the crash ticket only on a
    // successful, idle read. An active timeout already owns the lock.
    if (
      typeof document !== "undefined" &&
      !c.lease &&
      !(await this.reserveCheck(c, state))
    )
      return;
    if (this.chat === c && c.pendingCheck === state)
      await this.checkSubmission(true);
  }
  private async reserveCheck(c: Conversation, state: SubmissionCheck) {
    const epoch = this.epoch,
      owner = this.profile.ownerHash;
    if (!owner || !this.ready || this.removedElsewhere) return false;
    const key = threadKey(owner, c.id);
    let lease: ThreadLease | null = null;
    try {
      lease = await claimThread(key);
      if (
        this.epoch !== epoch ||
        c.pendingCheck !== state ||
        this.removedElsewhere ||
        this.profile.ownerHash !== owner
      ) {
        lease?.release();
        return false;
      }
      if (!lease) {
        if (!c.lease) this.syncThread(key);
        return false;
      }
      c.lease = lease;
      // Replace the previous ticket while holding the lock, so observers
      // can distinguish this recheck from an abandoned window.
      lease.mark();
      return true;
    } catch {
      if (lease && c.lease === lease) this.releaseThread(c, true);
      state.note = "暂时无法核对其他窗口的状态。请检查本机存储后重试。";
      changed();
      return false;
    }
  }
  private releaseThread(c: Conversation, interrupted = false) {
    if (c.pendingCheck && !interrupted) return;
    c.releaseWriter?.();
    c.releaseWriter = undefined;
    c.lease?.release(interrupted);
    c.lease = undefined;
  }
  syncThread(key: string | null) {
    const owner = this.profile.ownerHash;
    if (!owner || !key) return;
    const id = changedThread(owner, key);
    const c = id && this.cache.get(id);
    if (!c || c.lease || c.otherWindow || !globalThis.navigator?.locks) return;
    c.otherWindow = true;
    c.requireSync();
    changed();
    void observeThread(key)
      .catch(() => {})
      .finally(() => {
        c.otherWindow = false;
        // The user may have reopened the conversation during the other write.
        c.requireSync();
        changed();
      });
  }
  private async claim(c: Conversation, epoch: string, text: string) {
    const owner = this.profile.ownerHash;
    if (!owner) throw Error("尚未确认账号身份，请重新连接后再发送。");
    const id = c.id;
    const key = threadKey(owner, id);
    const lease = await claimThread(key);
    if (this.epoch !== epoch) {
      lease?.release();
      return false;
    }
    if (!lease) {
      this.syncThread(key);
      throw Error(
        "另一窗口正在处理这条会话，请等任务结束并核对历史。草稿已保留。",
      );
    }
    c.lease = lease;
    if (
      this.chat !== c ||
      c.id !== id ||
      c.draft !== text ||
      c.pendingCheck ||
      this.profile.ownerHash !== owner ||
      !this.ready ||
      this.removedElsewhere
    )
      throw Error("会话或账号已变化，请核对草稿后再发送。");
    if (lease.interrupted) {
      c.firstTurnUnused = false;
      c.attached = false;
      c.needsHistorySync = true;
      const { thread } = await this.rpc("thread/read", {
        threadId: id,
        includeTurns: true,
      });
      if (this.epoch !== epoch) return false;
      if (
        this.chat !== c ||
        c.id !== id ||
        c.pendingCheck ||
        thread?.id !== id ||
        !thread.cwd ||
        !sameProject(c.dir, thread.cwd) ||
        !fullHistory(thread) ||
        !["idle", "notLoaded"].includes(thread.status?.type) ||
        thread.turns.some((t: Packet) => !Object.hasOwn(outcomes, t.status))
      )
        throw Error(
          "上个窗口的任务状态尚未确认，已暂停发送。请稍后刷新原会话。",
        );
      this.applyHistory({ id, cwd: c.dir, name: c.name, updatedAt: 0 }, thread);
      lease.reviewed();
      throw Error("已重新读取上个窗口中断的会话，请核对历史后再次发送。");
    }
    return true;
  }
  private writeAttempt = 0;
  get otherWriters() {
    if (!this.chat.writable || !this.chat.dir) return [];
    return [...accounts.values()].filter(
      (v) =>
        v !== this &&
        ((v.chat.writable &&
          (v.turn ||
            v.submitted ||
            v.doing === "准备会话" ||
            v.approval.length) &&
          overlaps(this.chat.dir, v.chat.dir)) ||
          [...v.cache.values()].some(
            (c) => c.pendingCheck && overlaps(this.chat.dir, c.dir),
          )),
    );
  }
  send() {
    if (this.team || this.relayPeer) return Promise.resolve();
    return this.submit(false);
  }
  async dispatchNew(
    c: Conversation,
    valid: () => boolean,
    mode: "auto" | "manual",
  ) {
    if (
      this.occupied ||
      !this.ready ||
      this.routingHold ||
      !valid() ||
      !c.dir ||
      !c.draft.trim() ||
      c.id ||
      c.attached ||
      c.messages.length ||
      c.pendingCheck ||
      c.allocating ||
      [...this.cache.values()].includes(c)
    )
      return;
    const previous = this.chat;
    c.allocating = true;
    this.chat = c;
    try {
      await this.submit(false, undefined, valid, mode);
    } finally {
      // After allocation, even a failed first turn belongs to this exact ID.
      if (!c.id && this.chat === c) this.chat = previous;
      c.allocating = false;
      changed();
    }
  }
  async sendCopy(expectedId: string) {
    if (
      this.team ||
      this.relayPeer ||
      this.chat.relayUnsaved ||
      !expectedId ||
      expectedId !== this.chat.id
    )
      return;
    await this.submit(true);
  }
  async sendTeam(seat: TeamSeat, text: string) {
    if (
      this.team !== seat ||
      seat.chat !== this.chat ||
      !seat.valid() ||
      this.busy ||
      this.chat.draft ||
      this.dispatchBlocked
    )
      return;
    this.chat.draft = text;
    seat.answer = undefined;
    await this.submit(false, seat);
  }
  // Relay takes the *original* writer lease. Only a confirmed idle, unchanged
  // history can be shared. Never resume an original under another profile.
  async reserveRelay(peer: Account, valid: () => boolean) {
    const c = this.chat,
      epoch = this.epoch;
    if (this.occupied || this.routingHold) return false;
    this.relayPeer = peer;
    this.busy = true;
    if (!valid()) return false;
    this.doing = "正在核对原会话";
    c.sendError = "";
    changed();
    if (
      typeof document !== "undefined" &&
      !(await this.claim(c, epoch, c.draft))
    )
      return false;
    if (!valid() || this.epoch !== epoch) return false;
    const r = await this.rpc("thread/read", {
      threadId: c.id,
      includeTurns: true,
    });
    if (!valid() || this.epoch !== epoch) return false;
    const t = r.thread,
      tail = t?.turns?.at(-1);
    if (
      t?.id !== c.id ||
      !t.cwd ||
      !sameProject(t.cwd, c.dir) ||
      !["idle", "notLoaded"].includes(t.status?.type) ||
      !fullHistory(t) ||
      r.turnsBackwardsCursor ||
      r.itemsBackwardsCursor ||
      !tail?.id ||
      tail.id !== c.boundary?.last ||
      t.turns.length !== c.boundary?.count ||
      c.changedTail(tail) ||
      !matchesRelayHistory(c, t.turns) ||
      t.turns.some(
        (v: Packet) =>
          !v.id || !c.seenTurn(v.id) || !Object.hasOwn(outcomes, v.status),
      )
    ) {
      c.requireSync();
      throw Error("原会话正在运行或历史有变化，请重新打开原记录核对后再接力。");
    }
    c.lease?.mark();
    this.doing = peer.profile.name + " 接力中";
    return true;
  }
  endRelay(peer: Account, c: Conversation) {
    if (this.relayPeer !== peer) return;
    this.releaseThread(c);
    this.relayPeer = undefined;
    if (!this.ready) c.requireSync();
    this.doing = "";
    this.busy = false;
    this.saveDrafts();
    changed();
  }
  releaseTemporary(c: Conversation) {
    if (!c.ephemeral || !c.id || this.cache.get(c.id) !== c) return;
    this.cache.delete(c.id);
    if (this.ready)
      void this.rpc("thread/unsubscribe", { threadId: c.id }).catch(() => {});
  }
  private async submit(
    copy: boolean,
    seat?: TeamSeat,
    route?: () => boolean,
    mode?: "auto" | "manual",
  ) {
    const blocked = () =>
      this.dispatchBlocked ||
      (!!route && !route()) ||
      (!!seat && (this.team !== seat || !seat.valid()));
    const c = this.chat,
      original = c.id,
      freshThread = !original,
      text = c.draft;
    let method = "已连接";
    if (freshThread && (c.messages.length || c.attached)) {
      c.sendError = "原会话缺少标识，请重新打开历史记录。";
      changed();
      return;
    }
    if (!text.trim() || !this.ready || this.busy || !c.dir || blocked()) return;
    this.trace.begin();
    const trace = this.trace.current;
    if (route) this.trace.record("dispatch", { status: mode }, trace);
    this.trace.record("before", {
      beforeId: original,
      attached: c.attached,
      status: copy ? "copy" : original ? "resume" : "new",
    });
    if (original) this.relatedTrace("before_related", c, trace);
    if (
      c.id &&
      !copy &&
      this.loaded.has(c.id) &&
      this.loaded.get(c.id) !== c.writable
    ) {
      if (this.unresolved) {
        c.sendError = "请先核对该账号的其他任务，再切换会话权限。草稿已保留。";
        changed();
        return;
      }
      if (!(await this.connect(true))) {
        this.trace.record(
          "send_failed",
          { beforeId: original, afterId: c.id, status: "disconnected" },
          trace,
        );
        return;
      }
      if (
        !this.ready ||
        this.busy ||
        this.chat !== c ||
        c.id !== original ||
        c.draft !== text ||
        blocked()
      )
        return;
    }
    const acknowledged = new Map<Account, number>();
    const checkWriters = () => {
      const others = this.otherWriters.filter(
        (v) => acknowledged.get(v) !== v.writeAttempt,
      );
      if (!others.length) return true;
      if (seat || route) {
        if (route) {
          c.sendError = "其他账号正在写入此项目，已暂停分发。";
          return false;
        }
        c.sendError = "其他账号有重叠的写入任务，协作写入已取消。";
        return false;
      }
      const names = others.map((v) => v.profile.name).join("、");
      if (
        typeof window.confirm !== "function" ||
        !window.confirm(
          names +
            " 在相同目录或其上下级目录中有可写或待核对任务。并行写入可能覆盖文件。\n\n" +
            c.dir +
            "\n\n仍允许 " +
            this.profile.name +
            " 本次写入？取消可保留草稿并切换为只读。",
        )
      )
        return false;
      for (const other of others) acknowledged.set(other, other.writeAttempt);
      return true;
    };
    if (!checkWriters()) return;
    if (c.writable) this.writeAttempt++;
    const epoch = this.epoch;
    this.busy = true;
    this.doing = "准备会话";
    const at = Math.floor(Date.now() / 1000);
    const seen = new Set(
      this.list.filter((t) => relatedEntry(t, c)).map((t) => t.id),
    );
    this.error = "";
    c.diff = "";
    c.sendError = "";
    this.turnError = undefined;
    changed();
    let pending: Message | undefined;
    const revision = c.syncRevision;
    try {
      if (
        typeof document !== "undefined" &&
        original &&
        !copy &&
        !(await this.claim(c, epoch, text))
      )
        return;
      if (typeof document !== "undefined" && c.writable) {
        const writer = await claimWriter(c.dir);
        if (
          this.epoch !== epoch ||
          this.chat !== c ||
          this.removedElsewhere ||
          !this.ready ||
          blocked()
        ) {
          writer.release();
          if (this.epoch !== epoch) return;
          throw Error("账号或会话已变化，请核对草稿后重试。");
        }
        c.releaseWriter = writer.release;
        if (route && writer.conflict)
          throw Error("另一窗口正在写入该项目，已暂停分发。");
        if (seat && writer.conflict)
          throw Error("另一窗口正在写入该项目，协作写入已取消。");
        if (
          writer.conflict &&
          !window.confirm(
            "另一窗口正在写入相同项目或其上下级目录。并行修改可能覆盖文件。\n\n" +
              c.dir +
              "\n\n仍允许本次写入？取消后可改为只读。",
          )
        )
          throw Error("已取消并行写入，草稿已保留。可改为只读后重试。");
      }
      if (!c.attached || copy) {
        // Reopen by server ID, including after a restart. Only an explicit
        // request for a copy may create a second history record.
        method = freshThread
          ? "thread/start"
          : copy
            ? "thread/fork"
            : "thread/resume";
        if (c.writable) {
          // Legacy CLIs may lack this diagnostic. The returned sandbox is
          // always checked again before a prompt is dispatched.
          const readiness = await this.rpc("windowsSandbox/readiness").catch(
            () => null,
          );
          if (this.epoch !== epoch) return;
          if (
            readiness?.status === "notConfigured" ||
            readiness?.status === "updateRequired"
          )
            throw Error(
              "Windows 沙箱" +
                (readiness.status === "notConfigured"
                  ? "尚未配置"
                  : "需要更新") +
                "，请在原生窗口完成设置后重新连接，或切回只读。草稿已保留。",
            );
          if (blocked())
            throw Error(
              this.quotaBlocked
                ? quotaMessage
                : "正在核对账号状态，请稍后再发送。",
            );
        }
        if (
          seat?.relay &&
          (!freshThread ||
            method !== "thread/start" ||
            !c.ephemeral ||
            blocked())
        )
          throw Error("接力状态已变化，未发送。");
        const r = await this.rpc(method, {
          ...(seat?.relay ? { ephemeral: true } : {}),
          ...(c.model ? { model: c.model } : {}),
          cwd: c.dir,
          sandbox: c.writable ? "workspace-write" : "read-only",
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          ...(original ? { threadId: original } : {}),
        });
        if (this.epoch !== epoch) return;
        if (c.pendingCheck) throw Error("收到了原任务的回执，请先核对原会话。");
        const id = r.thread?.id;
        if (
          seat?.relay &&
          (r.thread?.ephemeral !== true ||
            r.thread.path ||
            id === seat.relay.owner.chat.id)
        )
          throw Error("CLI 未确认独立临时会话，未发送接力内容。");
        if (
          (seat || route) &&
          freshThread &&
          (typeof id !== "string" ||
            this.cache.has(id) ||
            this.list.some((t) => t.id === id) ||
            r.thread?.turns?.length ||
            hasRunningTurn(r.thread) ||
            r.thread?.forkedFromId ||
            r.thread?.parentThreadId)
        )
          throw Error(
            route
              ? "无法确认独立的新会话，任务未发送。"
              : "无法确认独立的协作会话，任务未发送。",
          );
        if (
          id &&
          !c.ephemeral &&
          (r.sandbox?.type === "readOnly" ||
            r.sandbox?.type === "workspaceWrite")
        ) {
          this.loaded.set(id, r.sandbox.type === "workspaceWrite");
          this.idleSince = Date.now();
        }
        if (c.writable && r.sandbox?.type === "readOnly")
          throw Error(
            "Codex 只授予了只读权限，未发送提问。请检查 Windows 沙箱和项目权限，或切换为只读。",
          );
        if (
          !id ||
          normalize(r.cwd) !== normalize(c.dir) ||
          (r.thread.cwd && normalize(r.thread.cwd) !== normalize(c.dir)) ||
          r.sandbox?.type !== (c.writable ? "workspaceWrite" : "readOnly") ||
          r.approvalPolicy !== "on-request" ||
          r.approvalsReviewer !== "user" ||
          (method === "thread/resume" && id !== original) ||
          (method === "thread/fork" && id === original)
        )
          throw Error("未确认工作目录、权限或会话标识，已取消发送");
        if (method === "thread/resume" && hasRunningTurn(r.thread)) {
          c.historyActive = true;
          throw Error("原会话仍有任务进行中，请等任务结束后刷新会话。");
        }
        // A verified new thread is already allocated. Preserve its ID even
        // if sending the first turn must wait for a quota refresh.
        if (blocked() && method === "thread/resume")
          throw Error(
            this.quotaBlocked ? quotaMessage : "正在查询额度，请稍后再发送。",
          );
        // The native window may have advanced this thread since it was read.
        // Show the new context before dispatching a prompt written against old history.
        if (method === "thread/resume") {
          const tail = r.thread.turns?.at(-1);
          const remoteTail = tail?.id;
          const handoff = c.needsHistorySync || this.nativeThread === id;
          const moved =
            remoteTail && c.boundary && c.boundary.last !== remoteTail;
          const partial =
            !remoteTail ||
            r.turnsBackwardsCursor ||
            r.itemsBackwardsCursor ||
            !fullHistory(r.thread) ||
            (c.boundary && r.thread.turns.length < c.boundary.count) ||
            (remoteTail === c.boundary?.last &&
              !tail?.items?.length &&
              c.tailStart !== undefined &&
              c.tailStart < c.messages.length);
          const revised = !partial && c.changedTail(tail);
          if (
            moved ||
            revised ||
            (handoff &&
              (partial ||
                !c.boundary ||
                c.boundary.count !== r.thread.turns.length)) ||
            (partial &&
              (c.historyActive ||
                c.tailStatus === "inProgress" ||
                (!!remoteTail &&
                  !!c.boundary &&
                  r.thread.turns.length < c.boundary.count) ||
                r.turnsBackwardsCursor ||
                r.itemsBackwardsCursor))
          ) {
            let actual = r.thread;
            if (partial) {
              const read = await this.rpc("thread/read", {
                threadId: id,
                includeTurns: true,
              });
              if (this.epoch !== epoch) return;
              if (read.turnsBackwardsCursor || read.itemsBackwardsCursor)
                throw Error("原会话历史尚未读全，请先刷新。提问尚未发送。");
              actual = read.thread;
            }
            const latest = actual?.turns?.at(-1);
            if (
              actual?.id !== id ||
              !actual.cwd ||
              !sameProject(actual.cwd, c.dir) ||
              !fullHistory(actual) ||
              (c.boundary && actual.turns.length < c.boundary.count) ||
              (!latest?.id &&
                (actual.turns.length || c.boundary?.count || moved)) ||
              (moved && latest?.id === c.boundary?.last) ||
              (revised &&
                latest?.id === c.boundary?.last &&
                !c.changedTail(latest))
            )
              throw Error(
                "原会话的最新内容尚未确认，请先刷新历史。提问尚未发送。",
              );
            if (hasRunningTurn(actual))
              throw Error("原会话仍有任务进行中，请等任务结束后刷新会话。");
            if (
              !c.boundary ||
              c.boundary.last !== (latest?.id ?? "") ||
              c.boundary.count !== actual.turns.length ||
              c.changedTail(latest)
            ) {
              const entry = this.list.find((t) => t.id === id) ?? {
                id,
                name: c.name,
                cwd: c.dir,
                updatedAt: 0,
              };
              this.applyHistory(entry, actual);
              this.nativeThread = null;
              throw Error(
                "原会话已有新消息，已同步并保留草稿。请核对后再次发送。",
              );
            }
            // From this point the verified full read is authoritative for
            // ID guards, accounting and the next submission boundary.
            r.thread = actual;
          }
          c.historyActive = false;
          c.needsHistorySync = false;
          if (this.nativeThread === id) this.nativeThread = null;
        }
        if (!c.id) {
          const slot = "new:" + normalize(c.dir);
          if (this.cache.get(slot) === c) this.cache.delete(slot);
          c.name = text.trim().slice(0, 52);
        } else if (method === "thread/fork") {
          const original = Object.assign(new Conversation(c.dir), c, {
            messageEnds: new Map(c.messageEnds),
            draft: "",
            attached: false,
            model: "",
            effort: "",
            messages: [...c.messages],
            failures: new Map(c.failures),
            writable: false,
            releaseWriter: undefined,
          });
          this.cache.set(c.id, original);
          c.task = undefined;
          if (!c.name.startsWith("副本 · ")) c.name = "副本 · " + c.name;
        } else if (
          r.thread.turns?.length &&
          r.thread.turns.at(-1).id !== c.task?.id
        ) {
          // A native client may have added turns while Hub was away.
          c.task = undefined;
        }
        if (freshThread || copy) {
          if (copy) c.messageEnds.clear();
          c.needsHistorySync = false;
          c.tailStart = c.tailStatus = undefined;
          c.firstTurnUnused =
            freshThread &&
            !r.thread.turns?.length &&
            r.thread.status?.type !== "active";
        } else if (r.thread.turns?.length) c.firstTurnUnused = false;
        if (freshThread || copy || r.thread.turns?.length)
          c.rememberTurns(r.thread.turns ?? []);
        c.boundary =
          method === "thread/resume" && !r.thread.turns?.length
            ? c.boundary
            : (historyBoundary(r.thread.turns) ??
              (freshThread ? { count: 0, last: "" } : undefined));
        c.id = id;
        c.savedModel = r.model ?? c.savedModel;
        c.savedEffort = r.reasoningEffort ?? c.savedEffort;
        c.attached = true;
        this.cache.set(id, c);
        if (copy || r.thread.forkedFromId)
          this.rememberSource(id, copy ? original : r.thread.forkedFromId);
      }
      if (this.epoch !== epoch) return;
      if (
        typeof document !== "undefined" &&
        !c.ephemeral &&
        (freshThread || copy) &&
        !(await this.claim(c, epoch, text))
      )
        return;
      if (blocked())
        throw Error(
          this.quotaBlocked ? quotaMessage : "正在查询额度，请稍后再发送。",
        );
      if (!copy && revision !== c.syncRevision)
        throw Error("会话已在其他窗口更新，请先核对历史。提问尚未发送。");
      if (!c.id || (!copy && original && c.id !== original))
        throw Error("续聊目标变化，未发送。请重新打开原会话。");
      // Another account can begin writing while the server attaches.
      if (!checkWriters()) throw Error("已取消并行写入，草稿已保留。");
      c.lastSend = { method, original, target: c.id, at, seen };
      this.doing = "正在发送";
      this.submittedAt = Date.now();
      // Only the preceding turn of this exact thread can be a baseline.
      // Forks and sparse resumes can include arbitrary prior consumption.
      const priorId =
        c.boundary?.last || (method === "已连接" ? c.task?.id : undefined);
      this.priorTurn = !copy && !freshThread ? priorId : undefined;
      this.baseline = c.firstTurnUnused
        ? zeroUsage
        : !copy && priorId
          ? ((c.task?.id === priorId ? c.task.usage?.total : undefined) ??
            this.journal.get(c.id, priorId)?.cumulative)
          : undefined;
      this.dispatchPending = true;
      pending = this.submitted = { role: "user", text };
      c.messages.push(pending);
      c.draft = "";
      const persistBeforeSend = !c.ephemeral && !!this.profile.saveDrafts;
      const checkpoint = this.saveDrafts();
      changed();
      if (persistBeforeSend && !checkpoint)
        throw Error(
          "本机草稿未保存，未发送提问。请重试保存或手动关闭自动保存后再次发送。",
        );
      if (persistBeforeSend && this.profile.encryptDrafts) {
        await this.draftWork;
        if (
          this.epoch !== epoch ||
          this.submitted !== pending ||
          this.chat !== c
        )
          return;
        if (
          this.draftError ||
          !this.profile.saveDrafts ||
          this.drafts?.disabled
        )
          throw Error(
            "加密草稿未保存或设置已变化，未发送提问。请核对保存设置后重试。",
          );
        if (blocked() || !checkWriters())
          throw Error("账号或项目状态已变化，已取消发送。");
      }
      if (
        persistBeforeSend &&
        (!this.restoredDrafts ||
          !this.profile.saveDrafts ||
          this.drafts?.disabled)
      )
        throw Error("本机草稿设置已变化，未发送。请先核对保存设置。");
      if (!copy && revision !== c.syncRevision)
        throw Error("会话已在其他窗口更新，请先核对历史。提问尚未发送。");
      // Check again after thread setup, lock acquisition and any encrypted
      // checkpoint. A cancelled or rebound pair must never send a later stage.
      if (seat && (this.team !== seat || !seat.valid() || seat.chat !== c))
        throw Error("协作已停止或账号状态变化，未提交本轮。");
      if (
        route &&
        (!route() || this.chat !== c || this.team || this.dispatchBlocked)
      )
        throw Error("分发条件已变化，未提交本轮。");
      c.lease?.mark();
      this.dispatchPending = false;
      c.firstTurnUnused = false;
      const r = await this.rpc("turn/start", {
        threadId: c.id,
        input: [{ type: "text", text: seat?.relay?.prompt ?? text }],
        ...(c.model ? { model: c.model } : {}),
        ...(c.effort ? { effort: c.effort } : {}),
      });
      if (this.epoch !== epoch || this.submitted !== pending) return;
      if (
        typeof r.turn?.id !== "string" ||
        !r.turn.id ||
        (!this.turn && c.seenTurn(r.turn.id))
      )
        throw Error("未收到运行标识");
      if (this.turn && this.turn !== r.turn.id) return;
      this.beginTurn(r.turn.id);
      if (this.turn !== r.turn.id || this.submitted !== pending) return;
      if (c.model) c.savedModel = c.model;
      if (c.effort) c.savedEffort = c.effort;
      if (["failed", "completed", "interrupted"].includes(r.turn.status)) {
        this.finish(r.turn);
        return;
      }
    } catch (e) {
      this.trace.record(
        "send_failed",
        { beforeId: original, afterId: c.id, turnId: this.turn },
        trace,
      );
      if (
        pending &&
        this.submitted === pending &&
        epoch === this.epoch &&
        !this.turn &&
        (e instanceof ReplyTimeout ||
          (e instanceof Error && e.message === "未收到运行标识"))
      ) {
        c.pendingCheck = {
          trace,
          notify: seat?.notify,
          dir: c.dir,
          boundary: c.boundary,
          priorIds: new Set(c.previousTurns),
          submittedAt: this.submittedAt,
          request: e instanceof ReplyTimeout ? e.request : -1,
          checking: false,
          idle: false,
          note: "",
          text,
        };
        if (e instanceof ReplyTimeout) {
          this.lateRequests.set(e.request, {
            thread: c.id,
            state: c.pendingCheck,
          });
          if (this.lateRequests.size > 64)
            this.lateRequests.delete(this.lateRequests.keys().next().value!);
        }
        this.doing = "任务状态待确认";
        void this.checkSubmission();
        return;
      }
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
        this.dispatchPending = false;
        const failure = explain(e);
        if (failure.quota) this.usage.exhaust();
        c.sendError = failure.message;
        if (
          method === "thread/resume" &&
          !pending &&
          original &&
          this.profile.ownerHash &&
          writerConflict(String((e as Packet)?.message ?? e))
        ) {
          c.requireSync();
          handoff?.postMessage(threadKey(this.profile.ownerHash, original));
        }
        if (!this.turn) {
          this.submitted = undefined;
          this.checkDeferred(c);
          this.discardEarly();
          this.releaseThread(c);
          this.busy = false;
          this.doing = "";
          if (!pending && method !== "thread/start") c.attached = false;
        }
      }
    } finally {
      this.saveDrafts();
      changed();
    }
  }
  // Only a checked turn ID can settle a run. Silence, idle notifications and
  // interrupt acknowledgements are hints to read history, never outcomes.
  private lastProgress = 0;
  private turnWatch?: {
    epoch: string;
    owner?: string;
    chat: Conversation;
    dir: string;
    thread: string;
    task: TurnMonitor;
    due: number;
    timer?: number;
    reading: boolean;
    again: boolean;
    failures: number;
    notify?: TurnObserver;
  };
  turnNotice = "";
  private stopWatch() {
    this.turnNotice = "";
    clearTimeout(this.turnWatch?.timer);
    this.turnWatch = undefined;
  }
  private scheduleRead(delay = 45000) {
    const w = this.turnWatch;
    if (!w) return;
    if (w.reading) {
      if (delay < 45000) w.again = true;
      return;
    }
    const due = Date.now() + delay;
    if (w.timer !== undefined && w.due <= due) return;
    clearTimeout(w.timer);
    w.due = due;
    w.timer = window.setTimeout(() => {
      if (this.turnWatch !== w) return;
      w.timer = undefined;
      if (
        delay === 45000 &&
        Date.now() - this.lastProgress < 45000 &&
        !w.failures
      ) {
        this.scheduleRead();
        return;
      }
      void this.verifyRunning();
    }, delay);
    (w.timer as unknown as { unref?: () => void }).unref?.();
  }
  async verifyRunning() {
    const w = this.turnWatch;
    if (!w || w.reading) return;
    const c = w.chat;
    const current = () =>
      this.turnWatch === w &&
      this.ready &&
      this.busy &&
      this.epoch === w.epoch &&
      accounts.get(this.key) === this &&
      this.profile.ownerHash === w.owner &&
      !this.hideHistory &&
      this.chat === c &&
      c.id === w.thread &&
      sameProject(c.dir, w.dir) &&
      this.turn === w.task.id &&
      c.task === w.task &&
      !c.pendingCheck &&
      !c.otherWindow &&
      !!this.submitted;
    clearTimeout(w.timer);
    w.timer = undefined;
    if (!current()) return;
    w.reading = true;
    try {
      if (c.ephemeral) {
        const { thread } = await this.rpc("thread/read", {
          threadId: c.id,
          includeTurns: false,
        });
        if (!current()) return;
        if (
          thread?.id !== c.id ||
          thread?.ephemeral !== true ||
          thread.status?.type !== "active"
        )
          throw Error();
        w.failures = 0;
        this.turnNotice = "";
        return;
      }
      const result = await this.rpc("thread/read", {
        threadId: w.thread,
        includeTurns: true,
      });
      if (!current()) return;
      const thread = result?.thread;
      if (
        thread?.id !== w.thread ||
        !thread.cwd ||
        !sameProject(thread.cwd, w.dir) ||
        !Array.isArray(thread.turns) ||
        result.turnsBackwardsCursor ||
        result.itemsBackwardsCursor
      )
        throw Error();
      const last = thread.turns.at(-1);
      if (
        last?.id !== w.task.id ||
        thread.turns.filter((t: Packet) => t?.id === w.task.id).length !== 1
      )
        throw Error();
      if (last.status === "inProgress") {
        w.failures = 0;
        this.turnNotice = "";
        if (this.doing === "正在核对任务状态") this.doing = "任务仍在运行";
        return;
      }
      if (
        !["idle", "notLoaded"].includes(thread.status?.type) ||
        hasRunningTurn(thread) ||
        !Object.hasOwn(outcomes, last.status) ||
        !fullHistory(thread) ||
        (c.boundary &&
          (thread.turns.length !== c.boundary.count + 1 ||
            (c.boundary.count > 0 &&
              thread.turns.at(-2)?.id !== c.boundary.last)))
      )
        throw Error();
      // Do not infer a completed write from a different prompt or a stale page.
      const input = last.items.find((i: Packet) => i.type === "userMessage");
      if (input && promptText(input) !== this.submitted?.text) throw Error();
      this.trace.record("reconciled", {
        threadId: w.thread,
        turnId: w.task.id,
        status: last.status,
      });
      this.finish(last);
    } catch {
      if (!current()) return;
      w.failures++;
      this.doing = "正在核对任务状态";
      this.turnNotice = "尚未确认任务已结束，已保留当前任务，请勿重复发送。";
      if (w.failures >= 2) this.team?.onUncertain?.();
    } finally {
      w.reading = false;
      if (current()) {
        const again = w.again;
        w.again = false;
        this.scheduleRead(
          again
            ? 1500
            : w.failures
              ? Math.min(60000, w.failures * 15000)
              : 45000,
        );
      }
      changed();
    }
  }
  private beginTurn(id: string, review?: SubmissionCheck) {
    if (!id || this.turn || !this.submitted) return;
    const notify = this.chat.pendingCheck?.notify;
    this.chat.pendingCheck = review;
    this.turn = id;
    this.trace.record("accepted", { afterId: this.chat.id, turnId: id });
    if (this.chat.lastSend) this.chat.lastSend.turnId = id;
    this.doing = "思考中";
    const task = new TurnMonitor(
      id,
      this.submittedAt,
      this.baseline?.outputTokens,
    );
    task.baseline = this.baseline;
    task.ephemeral = this.chat.ephemeral;
    task.previousTurn = this.priorTurn;
    task.model = this.chat.model || this.chat.savedModel;
    task.record(this.doing);
    this.chat.task = task;
    this.stopWatch();
    this.lastProgress = Date.now();
    this.turnWatch = {
      epoch: this.epoch,
      owner: this.profile.ownerHash,
      chat: this.chat,
      dir: this.chat.dir,
      thread: this.chat.id,
      task,
      reading: false,
      due: 0,
      again: false,
      failures: 0,
      notify,
    };
    notify?.("inProgress", task);
    this.scheduleRead();
    this.saveDrafts();
    this.discardEarly(id);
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
    this.beginTurn(turn.id);
    if (this.turn !== turn.id || !this.submitted) return;
    const observer = this.turnWatch?.notify;
    this.stopWatch();
    if (this.error.startsWith("停止任务失败。")) this.error = "";
    this.trace.record("after", {
      beforeId: c.lastSend?.original,
      afterId: c.id,
      turnId: turn.id,
      status: turn.status,
    });
    if (c.task && c.task.id === turn.id)
      c.task.finish(turn.status, turn.durationMs);
    if (turn.status === "failed") {
      const failure = explain(this.turnError ?? turn.error);
      if (failure.quota) this.usage.exhaust();
      this.markFailed(failure.message, turn.id);
    }
    if (c.task?.id === turn.id && c.task) {
      if (typeof turn.model === "string") c.task.model = turn.model;
      this.journal.finish(
        c.id,
        c.task,
        turn.status === "failed"
          ? failureType(explain(this.turnError ?? turn.error).message)
          : undefined,
      );
    }
    if (turn.status === "interrupted") this.error = "已停止";
    c.tailStatus = turn.status;
    c.tailStart = this.submitted
      ? c.messages.indexOf(this.submitted)
      : undefined;
    if (
      turn.status === "completed" &&
      c.tailStart !== undefined &&
      c.tailStart >= 0
    ) {
      mergeTerminal(c, c.tailStart, turn);
      if (
        (observer || this.team?.chat === c) &&
        c.lastSend?.turnId === turn.id
      ) {
        const lastReply = c.messages
          .slice(c.tailStart + 1)
          .reverse()
          .find(
            (m) =>
              m.role === "assistant" &&
              !m.streaming &&
              !m.commentary &&
              m.text?.trim(),
          );
        const answer = (terminalText(turn) || lastReply?.text || "").trim();
        if (this.team?.chat === c)
          this.team.answer = { turnId: turn.id, text: answer };
        observer?.(turn.status, c.task, answer);
      }
    } else {
      if (c.tailStart !== undefined && c.tailStart >= 0)
        for (const m of c.messages.slice(c.tailStart)) m.incomplete = true;
      observer?.(turn.status, c.task);
    }
    for (const m of c.messages) m.streaming = false;
    this.submitted = this.turnError = undefined;
    this.turn = this.doing = "";
    this.busy = false;
    this.idleSince = Date.now();
    this.clearApprovals();
    this.checkDeferred(c);
    if (c.boundary) c.boundary = { count: c.boundary.count + 1, last: turn.id };
    c.previousTurns.add(turn.id);
    c.messageEnds.set(turn.id, c.messages.length);
    this.saveDrafts();
    this.releaseThread(c);
    this.unread = true;
    updates.dispatchEvent(
      new CustomEvent("task-finished", {
        detail: { account: this, status: turn.status },
      }),
    );
    void this.refresh();
  }
  async stop() {
    if (!this.turn) return;
    if (this.team) this.team.interrupted = true;
    this.team?.onUncertain?.();
    this.scheduleRead(1500);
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
      this.scheduleRead(500);
      changed();
    }
  }
  // A queued request can change between pointer-down and click. Advance even
  // when a patch changes back to its previous paths. Never retain diff text.
  approvalRevision = 0;
  private fileOperations = new Map<string, string>();
  approvalAction(req: Packet) {
    return approvalInfo(req, this.fileOperations.get(req.params?.itemId));
  }
  private rememberChanges(itemId: unknown, changes: unknown) {
    if (typeof itemId !== "string" || !itemId) return;
    const head = this.approval[0];
    if (
      head?.method === "item/fileChange/requestApproval" &&
      head.params?.itemId === itemId
    )
      this.approvalRevision++;
    const paths = fileTargets(changes);
    if (paths) this.fileOperations.set(itemId, paths);
    else this.fileOperations.delete(itemId);
  }
  private clearApprovals() {
    this.fileOperations.clear();
    this.approval = [];
    this.deciding = undefined;
    this.approvalError = "";
  }
  private resolveApproval(req: Packet) {
    if (this.approval[0] === req) {
      this.approvalRevision++;
      this.deciding = undefined;
      this.approvalError = "";
    }
    this.approval = this.approval.filter((item) => item !== req);
  }
  async decide(
    allow: boolean,
    req = this.approval[0],
    reviewedDetails?: string,
    revision = this.approvalRevision,
  ) {
    if (!req || req !== this.approval[0] || this.deciding || !this.ready)
      return;
    if (
      revision !== this.approvalRevision ||
      this.approvalEpochs.get(req) !== this.epoch ||
      !this.turn ||
      !this.busy ||
      req.params?.threadId !== this.chat.id ||
      req.params?.turnId !== this.turn ||
      (reviewedDetails !== undefined &&
        reviewedDetails !== this.approvalAction(req).details) ||
      (allow && !this.approvalAction(req).allowed)
    ) {
      this.approvalError = "未能确认操作内容或任务归属，未发送审批决定。";
      changed();
      return;
    }
    this.deciding = req;
    this.approvalError = "";
    changed();
    try {
      await this.write({
        id: req.id,
        result: { decision: allow ? "accept" : "decline" },
      });
      if (this.deciding === req) {
        this.chat.task?.record(allow ? "已允许本次" : "已拒绝本次");
        this.resolveApproval(req);
      }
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
  private receiveLate(m: Packet) {
    const pending = this.lateRequests.get(m.id);
    if (!pending || !this.ready || this.removedElsewhere) return;
    this.lateRequests.delete(m.id);
    const { thread, state } = pending;
    const late = m.result?.turn;
    this.trace.record(
      "late_response",
      {
        method: "turn/start",
        request: m.id,
        threadId: thread,
        turnId: late?.id,
        status: m.error ? "error" : late?.status,
      },
      state.trace,
    );
    if (m.error) {
      if (explain(m.error).quota) {
        this.usage.exhaust();
        this.recovered = false;
        changed();
      }
      return;
    }
    if (typeof late?.id !== "string" || !late.id) return;
    const c = this.cache.get(thread) ?? new Conversation(state.dir);
    c.id = thread;
    this.cache.set(thread, c);
    const current =
      c === this.chat &&
      c.pendingCheck === state &&
      this.busy &&
      this.submitted &&
      !this.turn;
    const historical =
      state.priorIds?.has(late.id) ||
      state.boundary?.last === late.id ||
      !!(current && c.seenTurn(late.id));
    const conflict =
      !!(state.candidate && state.candidate !== late.id) ||
      historical ||
      !sameProject(c.dir, state.dir);
    const terminal = Object.hasOwn(outcomes, late.status);
    if (conflict)
      this.trace.record(
        "turn_conflict",
        {
          request: m.id,
          threadId: thread,
          turnId: late.id,
        },
        state.trace,
      );
    if (current && !conflict) {
      this.beginTurn(late.id);
      if (this.turn === late.id && terminal) this.finish(late);
      changed();
      return;
    }
    // Replace the check object so an in-flight idle read cannot race the
    // official response. Never adopt a late turn over a newer live send.
    const next: SubmissionCheck = {
      ...state,
      turnId: historical ? undefined : late.id,
      invalidReceipt: historical,
      conflict,
      terminal,
      checking: false,
      idle: false,
      returned:
        !current &&
        c.draft === state.text &&
        c.draftVersion === state.restoredVersion,
      note: conflict
        ? "回执与候选任务不一致，已暂停操作。请核对原会话。"
        : "已收到上次发送的迟到回执，请先核对原任务，避免重复发送。",
    };
    if (
      !current &&
      (c.pendingCheck ||
        (c === this.chat && this.submitted && !this.dispatchPending))
    ) {
      c.deferredChecks.push(next);
    } else {
      c.pendingCheck = next;
      c.attached = false;
      if (!current && typeof document !== "undefined" && !c.lease)
        void this.reserveCheck(c, next);
    }
    if (!historical && late.status === "failed" && explain(late.error).quota) {
      next.quotaChecked = late.id;
      this.verifyRecoveredQuota();
    }
    if (current) {
      if (historical) this.discardEarly();
      else this.discardUnrelated(late.id);
      const ended = this.earlyResults.get(late.id)?.end?.params?.turn ?? late;
      if (!this.finishConflict(next, ended)) void this.checkSubmission();
    } else this.unread = true;
    this.saveDrafts();
    changed();
  }
  // The authoritative request ID plus its exact terminal event can settle
  // our task even while history still describes somebody else's active turn.
  // Leave the thread locked for review, but let the account open other chats.
  private finishConflict(state: SubmissionCheck, turn?: Packet) {
    const c = this.chat;
    if (
      !state.conflict ||
      c.pendingCheck !== state ||
      !this.submitted ||
      !this.busy ||
      this.turn ||
      !turn?.id ||
      turn.id !== state.turnId ||
      c.seenTurn(turn.id) ||
      !sameProject(c.dir, state.dir) ||
      !Object.hasOwn(outcomes, turn.status)
    )
      return false;
    const review: SubmissionCheck = {
      ...state,
      checking: false,
      idle: false,
      terminal: true,
    };
    this.holdEarly({
      method: "turn/completed",
      params: { threadId: c.id, turn },
    });
    // discardEarly ignores held approvals when a final result is present.
    this.beginTurn(turn.id, review);
    void this.checkSubmission();
    return true;
  }
  private discardUnrelated(turnId: string) {
    this.earlyPackets = this.earlyPackets.filter((packet) => {
      if ((packet.params?.turnId || packet.params?.turn?.id) === turnId)
        return true;
      if (packet.id != null) this.rejectRequest(packet.id);
      return false;
    });
  }
  private checkDeferred(c: Conversation) {
    if (!c.pendingCheck && c.deferredChecks.length) {
      c.pendingCheck = c.deferredChecks.shift();
      c.attached = false;
    }
  }
  receive(m: Packet, replay = false) {
    const p = m.params || {},
      c = this.chat;
    if (!m.method) {
      const call = this.calls.get(m.id);
      if (!call) {
        this.receiveLate(m);
        return;
      }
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
    if (m.method === "thread/started" && this.busy) {
      this.trace.record(m.method, {
        threadId: p.thread?.id,
        forkedFromId: p.thread?.forkedFromId,
        parentThreadId: p.thread?.parentThreadId,
      });
    }
    if (
      !replay &&
      (m.method === "turn/started" || m.method === "turn/completed") &&
      (this.submitted || this.turn)
    ) {
      this.trace.record(m.method, {
        threadId: p.threadId,
        turnId: p.turn?.id,
        status: p.turn?.status,
      });
    }
    if (
      (m.method === "turn/started" || m.method === "turn/completed") &&
      p.threadId
    ) {
      const other = this.cache.get(p.threadId);
      const id = p.turn?.id ?? p.turnId;
      const external =
        other !== c ||
        this.dispatchPending ||
        (!this.submitted &&
          (other?.attached || !this.busy || m.method === "turn/started"));
      if (
        other &&
        (other.firstTurnUnused || (external && id && !other.seenTurn(id)))
      )
        other.requireSync();
    }
    if (
      p.threadId === c.id &&
      this.turn &&
      m.method === "thread/status/changed" &&
      ["idle", "notLoaded"].includes(p.status?.type)
    ) {
      this.scheduleRead(1200);
      return;
    }
    if (m.method === "thread/closed" && p.threadId) {
      if (p.threadId === c.id && this.turn) this.scheduleRead(500);
      this.loaded.delete(p.threadId);
      const closed = this.cache.get(p.threadId);
      if (closed) {
        closed.attached = false;
        closed.firstTurnUnused = false;
      }
      return;
    }
    if (m.method === "account/rateLimits/updated") {
      if (
        !this.ready ||
        (p.rateLimits?.limitId && p.rateLimits.limitId !== "codex")
      )
        return;
      this.usage.update(p.rateLimits);
      if (
        this.quotaBlocked ||
        p.rateLimits?.primary ||
        p.rateLimits?.secondary ||
        p.rateLimits?.individualLimit
      )
        this.recovered = false;
      changed();
      return;
    }
    if (m.method === "serverRequest/resolved" && p.threadId === c.id) {
      this.earlyPackets = this.earlyPackets.filter(
        (item) => item.id !== p.requestId,
      );
      const req = this.approval.find((item) => item.id === p.requestId);
      if (req) {
        this.resolveApproval(req);
        changed();
      }
      return;
    }
    const running =
      !this.dispatchPending && this.busy && (this.submitted || this.turn);
    const turn = p.turnId || p.turn?.id;
    if (p.turnId && p.turn?.id && p.turnId !== p.turn.id) return;
    if (m.id != null) {
      const approval =
        m.method === "item/commandExecution/requestApproval" ||
        m.method === "item/fileChange/requestApproval";
      if (approval && running && c.id && p.threadId === c.id && p.turnId) {
        if (
          !this.turn &&
          !c.seenTurn(p.turnId) &&
          (!c.pendingCheck?.turnId || c.pendingCheck.turnId === p.turnId)
        )
          return this.holdEarly(m);
        if (this.turn === p.turnId) {
          if (this.approval.some((item) => item.id === m.id)) return;
          this.approvalEpochs.set(m, this.epoch);
          if (!this.approval.length) this.approvalRevision++;
          this.approval.push(m);
          c.task?.record("等待审批");
          changed();
          return;
        }
      }
      this.rejectRequest(m.id);
      if (
        !approval &&
        running &&
        p.threadId === c.id &&
        (!this.turn || this.turn === p.turnId)
      ) {
        this.error =
          "当前版本无法处理此交互请求，未授权。请在原生窗口核对任务。";
        changed();
      }
      return;
    }
    if (
      running &&
      c.id &&
      p.threadId === c.id &&
      !this.turn &&
      turn &&
      !c.seenTurn(turn)
    ) {
      // A notification is not an acknowledgement. It can belong to a prior
      // timed-out attempt, even when both attempts share a thread and text.
      if (
        m.method === "turn/completed" &&
        c.pendingCheck &&
        this.finishConflict(c.pendingCheck, p.turn)
      )
        return;
      this.holdEarly(m);
      if (
        c.pendingCheck &&
        (m.method === "turn/started" || m.method === "turn/completed")
      ) {
        if (!c.pendingCheck.checking) void this.checkSubmission();
        else if (m.method === "turn/completed") c.pendingCheck.recheck = true;
      }
      return;
    }
    if (m.method === "thread/tokenUsage/updated") {
      // Correct both neighbors if the preceding turn's final sample arrives
      // late. Do not route a historical snapshot into the active task.
      if (!this.ready || !p.threadId || !p.turnId) return;
      const target = c.id === p.threadId ? c : this.cache.get(p.threadId);
      const task = target?.task;
      if (!task || task.id !== p.turnId || !task.started) {
        this.journal.amendSnapshot(p.threadId, p.turnId, p.tokenUsage);
        if (task && task.previousTurn === p.turnId)
          this.alignUsage(p.threadId, task);
        changed();
        return;
      }
      task.snapshot(p.tokenUsage);
      this.alignUsage(p.threadId, task);
      if (task.outcome) this.journal.amend(p.threadId, task);
      if (target === c || task.outcome) changed();
      return;
    }
    if (
      !running ||
      !c.id ||
      c.id !== p.threadId ||
      !this.turn ||
      turn !== this.turn
    )
      return;
    if (m.method?.startsWith("item/") || m.method === "turn/plan/updated")
      this.lastProgress = Date.now();
    switch (m.method) {
      case "error":
        if (p.willRetry) {
          this.doing = "正在重试";
          if (this.turn) c.task?.record(this.doing);
        } else {
          this.turnError = p.error;
          this.scheduleRead(1500);
          if (explain(p.error).quota) this.usage.exhaust();
        }
        break;
      case "turn/started":
        this.beginTurn(turn);
        break;
      case "turn/plan/updated":
        if (!this.turn || turn !== this.turn) return;
        c.task?.setPlan(p.plan);
        break;
      case "turn/diff/updated":
        c.diff = p.diff;
        break;
      case "item/fileChange/patchUpdated":
        this.rememberChanges(p.itemId, p.changes);
        break;
      case "item/started":
        if (p.item?.type === "fileChange")
          this.rememberChanges(p.item.id, p.item.changes);
        this.doing = activity(p.item?.type);
        if (this.turn) c.task?.record(this.doing);
        break;
      case "item/agentMessage/delta":
      case "item/completed": {
        if (p.item?.type === "fileChange") {
          this.fileOperations.delete(p.item.id);
          for (const req of this.approval)
            if (
              req.method === "item/fileChange/requestApproval" &&
              p.item.id &&
              req.params.itemId === p.item.id
            )
              this.resolveApproval(req);
          break;
        }
        if (p.item && p.item.type !== "agentMessage") return;
        const id = p.itemId || p.item?.id;
        let line = c.messages.at(-1);
        if (line?.role !== "assistant" || line.id !== id)
          line = c.messages.find((x) => x.role === "assistant" && x.id === id);
        if (!line) {
          line = { role: "assistant", id, text: "" };
          c.messages.push(line);
        }
        if (p.item?.phase) line.commentary = p.item.phase === "commentary";
        line.text = p.item?.text ?? line.text + p.delta;
        line.streaming = m.method === "item/agentMessage/delta";
        if (line.streaming) {
          this.doing = "正在回复";
          if (this.turn) c.task?.record(this.doing);
          streamChanged();
          return;
        }
        break;
      }
      case "turn/completed":
        if (!p.turn?.id || !Object.hasOwn(outcomes, p.turn.status)) return;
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
      if (
        current?.removedElsewhere ||
        current?.bindingConflict ||
        (target && target !== current)
      )
        throw Error("账号设置已变化，请重新打开工作台后核对。");
      if (current?.busy || current?.ready)
        throw Error("请先断开该账号，再重新登录。");
      if (this.cancelling) throw Error("已取消登录");
      const email = await invoke<string>("sign_in", {
        ticket: this.ticket,
        home: profile.home,
      });
      if (this.cancelling) throw Error("已取消登录");
      const hash = await ownerHash(profile, email);
      if (accounts.get(profile.key) !== current)
        throw Error("账号已变化，未恢复旧标签。请核对账号列表。");
      if (this.cancelling) throw Error("已取消登录");
      try {
        verifyIdentity(email, current, hash);
      } catch (e) {
        if (current?.profile.ownerHash) {
          current.needsLogin = current.identityConflict = true;
          current.error =
            "登录身份不符，已停止连接。原账号目录可能已更新，请使用原账号邮箱重新授权恢复。";
          changed();
          throw Error(current.error);
        }
        throw e;
      }
      const account = current ?? new Account(profile);
      account.profile.ownerHash = hash;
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
