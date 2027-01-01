import {
  Account,
  Conversation,
  accounts,
  changed,
  updates,
  type Model,
} from "./client.ts";
import { normalize, overlaps } from "./projects.ts";

export const pairKey = "hubDispatch26";

export type Request = {
  text: string;
  dir: string;
  model: string;
  effort: string;
  writable: boolean;
  target: string;
};
export const blank = (dir = ""): Request => ({
  text: "",
  dir,
  model: "",
  effort: "",
  writable: false,
  target: "",
});
export function verified(a: Account) {
  return !!(
    accounts.get(a.key) === a &&
    a.ready &&
    a.epoch &&
    a.profile.ownerHash &&
    a.email.trim() &&
    !a.hideHistory &&
    !a.removedElsewhere &&
    !a.needsLogin &&
    !a.verifyingIdentity
  );
}
export function canLink(a?: Account, b?: Account) {
  return !!(
    a &&
    b &&
    verified(a) &&
    verified(b) &&
    a.profile.ownerHash !== b.profile.ownerHash &&
    normalize(a.profile.home) !== normalize(b.profile.home) &&
    a.email.trim().toLowerCase() !== b.email.trim().toLowerCase()
  );
}
export function restorePair(value: string): [Account, Account] | undefined {
  try {
    const ids = JSON.parse(value);
    if (
      !Array.isArray(ids) ||
      ids.length !== 2 ||
      ids[0] === ids[1] ||
      !ids.every((id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))
    )
      return;
    const [a, b] = ids.map((id) =>
      [...accounts.values()].find((v) => v.profile.ownerHash === id),
    );
    if (a && b) return [a, b];
  } catch {
    /* Invalid preferences must never opt anyone in. */
  }
}

export function supports(a: Account, r: Pick<Request, "model" | "effort">) {
  if (!r.model) return !r.effort;
  const model = a.models.find((m) => m.id === r.model);
  return !!model && (!r.effort || model.efforts.includes(r.effort));
}
// Show every selectable effort, without inheriting another account's
// default when their capability lists differ.
export function dispatchModels(pair: Account[], target: string) {
  const byId = new Map<string, Model>();
  for (const a of pair) {
    if (target && a.key !== target) continue;
    for (const m of a.models) {
      const previous = byId.get(m.id);
      byId.set(
        m.id,
        previous
          ? {
              ...previous,
              efforts: [...new Set([...previous.efforts, ...m.efforts])],
              recommended:
                previous.recommended === m.recommended ? m.recommended : "",
            }
          : m,
      );
    }
  }
  return [...byId.values()];
}

export function quotaReady(a: Account) {
  return (
    !a.quotaBlocked &&
    !a.quotaChecking &&
    !a.quotaError &&
    !a.usage.partial &&
    (a.quota ?? 0) > 0
  );
}

type Waiting = {
  id: string;
  request: Request;
  eligible: Map<Account, string>;
  preference?: string;
  paused: string;
};
export type Decision = { account?: Account; queue?: boolean; reason: string };
function writes(dir: string) {
  return [...accounts.values()].some(
    (v) =>
      (v.occupied && v.chat.writable && overlaps(dir, v.chat.dir)) ||
      [...v.cache.values()].some((c) => c.pendingCheck && overlaps(dir, c.dir)),
  );
}

// The queue accepts only explicitly composed new tasks. It never inspects
// account drafts for work or retries a request that reached thread/start.
export class DispatchQueue {
  readonly owners: string[];
  readonly pair: [Account, Account];
  readonly waiting: Waiting[] = [];
  private scheduled = false;
  private last?: Account;
  private active = true;
  private revoked = false;
  draft = blank();
  constructor(
    pair: [Account, Account],
    private preferred: (dir: string) => string | undefined,
    private savedPair?: () => string | null,
  ) {
    this.pair = [...pair];
    this.owners = pair.map((a) => a.profile.ownerHash || "");
  }
  // A storage event may arrive after an await, so also check the binding
  // synchronously before both RPCs. Relinking requires explicit local consent.
  accepts(value: string | null) {
    return value === JSON.stringify(this.owners);
  }
  revoke() {
    this.revoked = true;
    for (const job of this.waiting) job.paused = "关联已变化，请取回核对";
    changed();
  }
  holdsConnection(a: Account) {
    return (
      this.intact &&
      this.pair.includes(a) &&
      this.waiting.some((job) => !job.paused)
    );
  }
  get intact() {
    return (
      this.active &&
      !this.revoked &&
      (!this.savedPair || this.accepts(this.savedPair())) &&
      this.pair.every(
        (a, i) =>
          !!this.owners[i] &&
          accounts.get(a.key) === a &&
          a.profile.ownerHash === this.owners[i] &&
          !a.removedElsewhere &&
          !a.hideHistory,
      )
    );
  }
  get ready() {
    return this.intact && canLink(...this.pair);
  }
  get dirty() {
    return !!(this.waiting.length || this.draft.text.trim());
  }
  watch() {
    updates.addEventListener("update", this.wake);
    this.wake();
    return () => updates.removeEventListener("update", this.wake);
  }
  stop() {
    this.active = false;
    updates.removeEventListener("update", this.wake);
    this.waiting.length = 0;
    this.draft = blank();
  }
  private candidates(r: Request, includeChecking = false) {
    return this.pair.filter(
      (v) =>
        (!r.target || r.target === v.key) &&
        supports(v, r) &&
        (quotaReady(v) ||
          (includeChecking && v.quotaChecking && !v.quotaBlocked)) &&
        (!v.routingHold || (includeChecking && v.readingHistory)),
    );
  }
  decide(r: Request, job?: Waiting): Decision {
    if (!this.ready) return { reason: "请连接并核对两个关联账号" };
    if (!r.dir.trim()) return { reason: "请先选择项目" };
    const preferred = this.preferred(r.dir);
    if (!r.target && preferred && !this.owners.includes(preferred))
      return { reason: "项目首选账号不在组合内，请明确指定执行账号" };
    const candidates = this.candidates(r).filter(
      (a) => !job || job.eligible.get(a) === a.epoch,
    );
    if (!candidates.length) {
      if (
        job &&
        this.candidates(r, true).some((v) => job.eligible.get(v) === v.epoch)
      )
        return { queue: true, reason: "等待读取历史或核对额度" };
      return { reason: "没有可分发的账号，请核对额度、模型和待确认任务" };
    }
    if (r.writable && writes(r.dir))
      return { queue: true, reason: "等待同一项目的写入结束" };
    const free = candidates.filter(
      (v) => !v.occupied && !v.approval.length && !v.turn && !v.deciding,
    );
    // A queued task must not replace an active editor or cover a failed question.
    const idle = job
      ? free.filter((v) => !v.chat.draft && !v.chat.sendError)
      : free;
    if (free.length && !idle.length)
      return { queue: true, reason: "等待处理当前草稿或发送错误" };
    if (!idle.length)
      return {
        queue: true,
        reason: r.target ? "等待指定账号空闲" : "等待账号空闲",
      };
    const account =
      idle.find((v) => v.profile.ownerHash === preferred) ??
      idle.find((v) => v !== this.last) ??
      idle[0];
    return {
      account,
      reason: r.target
        ? "指定账号"
        : account.profile.ownerHash === preferred
          ? "项目首选"
          : preferred
            ? "首选忙碌或不可用"
            : "自动分发",
    };
  }
  submit(r: Request): Decision {
    const decision = this.decide(r);
    if (!r.text.trim()) return { reason: "请输入任务" };
    if (!decision.account && !decision.queue) return decision;
    if (decision.queue && this.waiting.length >= 20)
      return { reason: "队列已满，请先处理等待中的任务" };
    const job: Waiting = {
      id: crypto.randomUUID(),
      request: { ...r },
      paused: "",
      preference: this.preferred(r.dir),
      eligible: new Map(this.candidates(r, true).map((a) => [a, a.epoch])),
    };
    if (r === this.draft) this.draft = blank(r.dir);
    if (decision.account) this.launch(job, decision.account);
    else this.waiting.push(job);
    changed();
    return decision;
  }
  take(id: string, edit: boolean) {
    const i = this.waiting.findIndex((t) => t.id === id);
    if (i < 0 || (edit && this.draft.text.trim())) return false;
    const [job] = this.waiting.splice(i, 1);
    if (edit) this.draft = { ...job.request };
    changed();
    return true;
  }
  private wake = () => {
    if (!this.waiting.length || this.scheduled || !this.active) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.drain();
    });
  };
  drain() {
    if (!this.active) return;
    for (const job of [...this.waiting]) {
      if (job.paused || !this.waiting.includes(job)) continue;
      const r = job.request;
      if (
        !this.ready ||
        this.preferred(r.dir) !== job.preference ||
        [...job.eligible].some(([a, epoch]) => a.epoch !== epoch)
      ) {
        job.paused = "账号连接或项目设置变化，请取回核对";
        changed();
        continue;
      }
      const { account, queue, reason } = this.decide(r, job);
      if (account) {
        this.waiting.splice(this.waiting.indexOf(job), 1);
        this.launch(job, account);
      } else if (
        !queue &&
        ![...job.eligible.keys()].some((a) => a.quotaChecking)
      ) {
        job.paused = reason;
        changed();
      }
    }
  }
  private launch(job: Waiting, a: Account) {
    this.last = a;
    const r = job.request;
    const c = Object.assign(new Conversation(r.dir), {
      draft: r.text,
      writable: r.writable,
      model: r.model,
      effort: r.effort,
    });
    const valid = () =>
      this.ready &&
      a.epoch === job.eligible.get(a) &&
      this.preferred(r.dir) === job.preference &&
      !a.routingHold &&
      !a.approval.length &&
      quotaReady(a) &&
      supports(a, r) &&
      !a.team &&
      c.dir === r.dir &&
      c.model === r.model &&
      c.effort === r.effort &&
      c.writable === r.writable;
    void a.dispatchNew(c, valid, r.target ? "manual" : "auto").finally(() => {
      if (c.id || !this.active) return;
      job.paused = c.sendError || "分发未完成，请取回核对。不会自动重发。";
      this.waiting.push(job);
      changed();
    });
  }
}
