import {
  readRecord,
  taskRecord,
  type TaskRecord,
  type Failure,
} from "./statistics.ts";
import type { TurnMonitor } from "./monitor.ts";

const limit = 5000;
const table = "tasks";
const keyOf = (thread: string, turn: string) => JSON.stringify([thread, turn]);
const byOwner = (owner: string) => IDBKeyRange.bound([owner], [owner, []]);

let dbPromise: Promise<IDBDatabase> | undefined;
function openDatabase() {
  if (!dbPromise)
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("codex-hub-usage", 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore(table, {
          keyPath: ["owner", "thread", "turn"],
        });
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(Error("数据库被占用"));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = undefined;
        };
        db.onclose = () => {
          dbPromise = undefined;
        };
        resolve(db);
      };
    }).catch((e) => {
      dbPromise = undefined;
      throw e;
    });
  return dbPromise;
}
async function transact<T>(
  mode: IDBTransactionMode,
  action: (table: IDBObjectStore) => T,
) {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(table, mode);
    tx.onabort = () => reject(tx.error);
    const result = action(tx.objectStore(table));
    tx.oncomplete = () => resolve(result);
  });
}

// Each finished turn has its own idempotent record. Transactions from two
// windows cannot overwrite another account's or another turn's history.
export class Journal {
  private rows = new Map<string, TaskRecord>();
  private owner = "";
  private queue = Promise.resolve();
  private unsaved = new Set<string>();
  private loading = false;
  private generation = 0;
  error = "";
  revision = 0;
  constructor(private changed: () => void) {}
  get entries() {
    return [...this.rows.values()];
  }
  get settled() {
    return this.queue;
  }
  get count() {
    return this.rows.size;
  }
  get(thread: string, turn: string) {
    return this.rows.get(keyOf(thread, turn));
  }
  private trim() {
    const retired: TaskRecord[] = [];
    if (this.rows.size > limit) {
      for (const r of this.entries.sort((a, b) => b.end - a.end).slice(limit)) {
        const k = keyOf(r.thread, r.turn);
        this.rows.delete(k);
        this.unsaved.delete(k);
        retired.push(r);
      }
    }
    return retired;
  }
  private enqueue(job: () => Promise<void>) {
    this.queue = this.queue.then(job).catch(() => {
      this.error = "任务历史未能同步到本机，当前窗口的记录仍可查看。";
      this.changed();
    });
    return this.queue;
  }
  load(owner: string) {
    if (!owner || this.loading || (this.owner && this.owner !== owner))
      return this.queue;
    this.owner = owner;
    this.loading = true;
    const generation = this.generation;
    return this.enqueue(async () => {
      try {
        const request = await transact("readonly", (store) =>
          store.getAll(byOwner(owner)),
        );
        if (generation !== this.generation) return;
        const records = new Map<string, TaskRecord>();
        for (const raw of request.result) {
          const row = readRecord(raw);
          if (row && raw.owner === owner)
            records.set(keyOf(row.thread, row.turn), row);
        }
        for (const k of this.unsaved) {
          const r = this.rows.get(k);
          if (r) records.set(k, r);
        }
        this.rows = records;
        const retired = this.trim();
        this.revision++;
        if (retired.length || this.unsaved.size)
          await this.write([...this.unsaved], retired);
        this.error = "";
        this.changed();
      } finally {
        this.loading = false;
      }
    });
  }
  private async write(keys: string[], retired: TaskRecord[]) {
    const owner = this.owner;
    const pending = keys
      .map((k) => this.rows.get(k))
      .filter((r): r is TaskRecord => !!r);
    await transact("readwrite", (store) => {
      for (const r of pending) store.put({ owner, ...r });
      for (const r of retired) store.delete([owner, r.thread, r.turn]);
    });
    for (const r of pending) {
      const key = keyOf(r.thread, r.turn);
      if (this.rows.get(key) === r) this.unsaved.delete(key);
    }
  }
  private put(raw: TaskRecord) {
    const row = readRecord(raw);
    if (!row) return;
    const key = keyOf(row.thread, row.turn);
    this.rows.set(key, row);
    this.unsaved.add(key);
    const retired = this.trim();
    this.revision++;
    if (this.owner) void this.enqueue(() => this.write([key], retired));
  }
  finish(
    thread: string,
    task: TurnMonitor,
    failure?: Failure,
    at = Date.now(),
  ) {
    const record = taskRecord(thread, task, at, failure);
    if (!record) return;
    const prior = this.get(thread, task.id);
    if (prior) {
      if (prior.counts && !record.counts) return;
      if (prior.counts && !prior.partial && record.partial) return;
      record.end = prior.end;
    }
    this.put(record);
  }
  // Only amend a tracked turn. A late usage event for a historical thread
  // opened for reading must not create a task at the current time.
  amend(thread: string, task: TurnMonitor) {
    const prior = this.get(thread, task.id);
    if (!prior || !task.started) return;
    if (
      (prior.cumulative?.totalTokens ?? 0) >
      (task.usage?.total.totalTokens ?? 0)
    )
      return;
    this.finish(thread, task, prior.failure, prior.end);
  }
  clear(owner = this.owner) {
    if (this.owner && owner !== this.owner)
      return Promise.reject(Error("账号不一致"));
    this.generation++;
    const before = new Map(this.rows);
    // Enqueue deletion before later completions. A turn finishing during the
    // transaction belongs to the next generation and must remain visible.
    const pending = this.queue.then(async () => {
      if (owner)
        await transact("readwrite", (store) => store.delete(byOwner(owner)));
      for (const [key, value] of before) {
        if (this.rows.get(key) !== value) continue;
        this.rows.delete(key);
        this.unsaved.delete(key);
      }
      this.error = "";
      this.revision++;
      this.changed();
    });
    this.queue = pending.catch(() => {});
    return pending;
  }
}
