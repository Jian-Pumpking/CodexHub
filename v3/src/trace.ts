// Persist only projected fields. Never pass a whole request, response or Error
// into storage, even for unsuccessful RPCs.
export const hubVersion = "3.0.0-alpha.27";
type Fields = {
  method?: string;
  request?: number;
  threadId?: string;
  beforeId?: string;
  afterId?: string;
  turnId?: string;
  parentThreadId?: string | null;
  forkedFromId?: string | null;
  count?: number;
  code?: number;
  elapsedMs?: number;
  attached?: boolean;
  includeTurns?: boolean;
  createdAt?: number;
  updatedAt?: number;
  status?: string;
};
const methods = new Set([
  "thread/start",
  "thread/resume",
  "thread/fork",
  "thread/list",
  "thread/read",
  "thread/unsubscribe",
  "turn/start",
  "turn/interrupt",
  "windowsSandbox/readiness",
]);
const id = (v: unknown) =>
  typeof v === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(v) ? v : undefined;
const num = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);
const statuses = new Set([
  "inProgress",
  "completed",
  "failed",
  "interrupted",
  "copy",
  "resume",
  "new",
  "timeout",
  "error",
  "disconnected",
  "more",
  "first",
  "invalid",
  "attached",
  "starting",
  "requested",
  "activated",
  "focused",
  "isolated",
  "blocked",
  "auto",
  "manual",
]);
function project(v: Fields): Fields {
  return {
    method: v.method && methods.has(v.method) ? v.method : undefined,
    request: num(v.request),
    threadId: id(v.threadId),
    beforeId: id(v.beforeId),
    afterId: id(v.afterId),
    turnId: id(v.turnId),
    parentThreadId: id(v.parentThreadId),
    forkedFromId: id(v.forkedFromId),
    count: num(v.count),
    code: num(v.code),
    elapsedMs: num(v.elapsedMs),
    attached: bool(v.attached),
    includeTurns: bool(v.includeTurns),
    createdAt: num(v.createdAt),
    updatedAt: num(v.updatedAt),
    status: v.status && statuses.has(v.status) ? v.status : undefined,
  };
}
type Row = Fields & { time: number; trace: string; event: string };
const events = [
  "dispatch",
  "relay",
  "relay_result",
  "open",
  "native_window",
  "skydive",
  "opened",
  "open_failed",
  "before",
  "before_related",
  "request",
  "response",
  "rpc_failed",
  "thread/started",
  "turn/started",
  "turn/completed",
  "candidate",
  "late_response",
  "turn_conflict",
  "reviewed",
  "accepted",
  "reconciled",
  "after",
  "after_related",
  "refresh",
  "refresh_skipped",
  "send_failed",
  "disconnected",
  "source",
];
const maxEvents = 500;
function readRows(raw: string | null): Row[] {
  const rows: Row[] = [];
  let saved;
  try {
    saved = JSON.parse(raw || "[]");
  } catch {
    return rows;
  }
  if (Array.isArray(saved))
    for (const row of saved.slice(-maxEvents)) {
      if (
        row &&
        events.includes(row.event) &&
        num(row.time) &&
        Math.abs(row.time) <= 8640000000000000 &&
        id(row.trace)
      )
        rows.push({
          ...project(row),
          time: row.time,
          trace: row.trace,
          event: row.event,
        });
    }
  return rows;
}
export class SessionTrace {
  private rows: Row[] = [];
  private retired = false;
  private pending: Row[] = [];
  private clearing = false;
  private latest?: string | null;
  private work?: Promise<void>;
  private storageKey: string;
  volatile = false;
  current: string = crypto.randomUUID();
  private static key(key: string) {
    return "hubTrace12:" + key;
  }
  static async erase(key: string) {
    const name = SessionTrace.key(key);
    const clear = () => localStorage.removeItem(name);
    if (globalThis.navigator?.locks) await navigator.locks.request(name, clear);
    else clear();
  }
  constructor(key: string) {
    this.storageKey = SessionTrace.key(key);
    this.sync(this.storageKey);
  }
  retire() {
    this.retired = true;
    this.rows = [];
    this.pending = [];
  }
  begin() {
    this.current = crypto.randomUUID();
  }
  get count() {
    return this.rows.length;
  }
  async settled() {
    while (this.work) await this.work;
  }
  sync(key: string | null) {
    if (
      this.retired ||
      (key && key !== this.storageKey) ||
      this.pending.length ||
      this.clearing
    )
      return false;
    try {
      this.latest = localStorage.getItem(this.storageKey);
      this.rows = readRows(this.latest);
      this.volatile = false;
      return true;
    } catch {
      this.volatile = true;
      return false;
    }
  }
  // Append only the newly observed events. A full stale in-memory log must
  // never overwrite another writer's entries or resurrect a cleared log.
  private commit() {
    if (this.retired) return;
    try {
      const raw = localStorage.getItem(this.storageKey);
      const next = this.clearing
        ? this.pending
        : raw === this.latest
          ? this.rows
          : [...readRows(raw), ...this.pending].slice(-maxEvents);
      const encoded = next.length ? JSON.stringify(next) : null;
      if (encoded) localStorage.setItem(this.storageKey, encoded);
      else localStorage.removeItem(this.storageKey);
      this.rows = next;
      this.latest = encoded;
      this.pending = [];
      this.clearing = false;
      this.volatile = false;
    } catch {
      this.volatile = true;
    }
  }
  private save() {
    if (this.retired || this.work) return;
    if (typeof document === "undefined" || !globalThis.navigator?.locks) {
      this.commit();
      return;
    }
    this.work = navigator.locks
      .request(this.storageKey, () => this.commit())
      .catch(() => {
        this.volatile = true;
      })
      .finally(() => {
        this.work = undefined;
        if (!this.volatile && (this.pending.length || this.clearing))
          this.save();
      });
  }
  record(event: string, fields: Fields = {}, trace = this.current) {
    if (
      this.retired ||
      !events.includes(event) ||
      (fields.method && !methods.has(fields.method))
    )
      return;
    const row = { time: Date.now(), trace, event, ...project(fields) };
    this.rows.push(row);
    this.pending.push(row);
    if (this.pending.length > maxEvents) this.pending.shift();
    if (this.rows.length > maxEvents) this.rows.shift();
    this.save();
  }
  clear() {
    this.rows = [];
    this.pending = [];
    this.clearing = true;
    this.save();
  }
  export() {
    if (!this.volatile) this.sync(this.storageKey);
    return JSON.stringify(
      {
        version: hubVersion,
        exportedAt: new Date().toISOString(),
        events: this.rows.map((row) => ({
          ...row,
          time: new Date(row.time).toISOString(),
        })),
      },
      null,
      2,
    );
  }
}
