// Persist only projected fields. Never pass a whole request, response or Error
// into storage, even for unsuccessful RPCs.
export const hubVersion = "3.0.0-alpha.19";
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
    attached: bool(v.attached),
    includeTurns: bool(v.includeTurns),
    createdAt: num(v.createdAt),
    updatedAt: num(v.updatedAt),
    status: v.status && statuses.has(v.status) ? v.status : undefined,
  };
}
type Row = Fields & { time: number; trace: string; event: string };
const events = [
  "open",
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
  "accepted",
  "after",
  "after_related",
  "refresh",
  "refresh_skipped",
  "send_failed",
  "disconnected",
  "source",
];
const maxEvents = 500;
export class SessionTrace {
  private rows: Row[] = [];
  private storageKey: string;
  volatile = false;
  current: string = crypto.randomUUID();
  constructor(key: string) {
    this.storageKey = "hubTrace12:" + key;
    try {
      const saved = JSON.parse(localStorage.getItem(this.storageKey) || "[]");
      if (Array.isArray(saved))
        for (const row of saved.slice(-maxEvents)) {
          if (
            row &&
            events.includes(row.event) &&
            num(row.time) &&
            Math.abs(row.time) <= 8640000000000000 &&
            id(row.trace)
          )
            this.rows.push({
              ...project(row),
              time: row.time,
              trace: row.trace,
              event: row.event,
            });
        }
    } catch {
      this.volatile = true;
    }
  }
  begin() {
    this.current = crypto.randomUUID();
  }
  get count() {
    return this.rows.length;
  }
  private save() {
    try {
      if (this.rows.length)
        localStorage.setItem(this.storageKey, JSON.stringify(this.rows));
      else localStorage.removeItem(this.storageKey);
      this.volatile = false;
    } catch {
      this.volatile = true;
    }
  }
  record(event: string, fields: Fields = {}, trace = this.current) {
    if (
      !events.includes(event) ||
      (fields.method && !methods.has(fields.method))
    )
      return;
    this.rows.push({ time: Date.now(), trace, event, ...project(fields) });
    if (this.rows.length > maxEvents) this.rows.shift();
    this.save();
  }
  clear() {
    this.rows = [];
    this.save();
  }
  export() {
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
