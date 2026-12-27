import { normalize } from "./projects.ts";

export type DraftProtection = {
  seal: (text: string) => Promise<string>;
  open: (sealed: string) => Promise<string>;
};
export type HistoryBoundary = { count: number; last: string };
export type DraftRow = {
  id: string;
  dir: string;
  draft: string;
  submitted?: string;
  submittedAt?: number;
  turnId?: string;
  boundary?: HistoryBoundary;
  returned?: boolean;
};
export type SavedDraft = { key: string; row: DraftRow; at: number };
export const draftSlot = (r: DraftRow) => r.id || "new:" + normalize(r.dir);

function parse(value: string | null) {
  try {
    return JSON.parse(value ?? "null");
  } catch {
    return null;
  }
}

// Construct the record field by field. A draft cannot grant permissions or
// restore account metadata, even if the local store has been edited.
function decode(value: unknown): DraftRow | undefined {
  if (!value || typeof value !== "object") return;
  const v = value as DraftRow;
  if (
    typeof v.id !== "string" ||
    v.id.startsWith("new:") ||
    typeof v.dir !== "string" ||
    typeof v.draft !== "string"
  )
    return;
  const row: DraftRow = { id: v.id, dir: v.dir, draft: v.draft };
  if (v.id && typeof v.submitted === "string" && v.submitted) {
    row.submitted = v.submitted;
    if (Number.isSafeInteger(v.submittedAt) && v.submittedAt! > 0)
      row.submittedAt = v.submittedAt;
    if (typeof v.turnId === "string" && v.turnId) row.turnId = v.turnId;
    const b = v.boundary;
    if (
      b &&
      Number.isSafeInteger(b.count) &&
      b.count >= 0 &&
      typeof b.last === "string" &&
      Boolean(b.count) === Boolean(b.last)
    )
      row.boundary = { count: b.count, last: b.last };
    if (v.returned === true) row.returned = true;
  }
  if (row.draft || row.submitted) return row;
}
const same = (a: DraftRow, b: DraftRow) =>
  JSON.stringify(a) === JSON.stringify(b);

// Each write gets its own immutable key. A window may retire only a revision
// it actually loaded or wrote. Two overlapping edits therefore leave two
// recoverable copies, even if both tabs initially saw the same revision.
export class DraftStore {
  private own = new Map<string, SavedDraft>();
  private prefix: string;
  private legacy: string;
  private off: string;
  copies: SavedDraft[] = [];
  notice = "";
  constructor(
    private storage: Storage,
    owner: string,
    private protection?: DraftProtection,
  ) {
    this.prefix = "hubDraft18:" + owner + ":";
    this.legacy = "hubDraft17:" + owner;
    this.off = "hubDraftOff18:" + owner;
  }
  get disabled() {
    const state = this.storage.getItem(this.off);
    return this.protection ? state !== "windows" : !!state;
  }
  enable() {
    if (
      this.disabled &&
      (this.keys().length ||
        this.storage.getItem(this.legacy) ||
        this.storage.getItem(this.legacy + ":damaged"))
    )
      throw Error("请先检查并清除原保存方式的本机副本。");
    if (this.protection) this.storage.setItem(this.off, "windows");
    else this.storage.removeItem(this.off);
  }
  matches(key: string | null) {
    return !key || key === this.off || key.startsWith(this.prefix);
  }
  private keys() {
    const keys: string[] = [];
    for (let i = 0; i < this.storage.length; i++) {
      const key = this.storage.key(i);
      if (key?.startsWith(this.prefix)) keys.push(key);
    }
    return keys;
  }
  clear() {
    this.storage.setItem(this.off, "1");
    this.storage.removeItem(this.legacy);
    this.storage.removeItem(this.legacy + ":damaged");
    for (const key of this.keys()) this.storage.removeItem(key);
    this.own.clear();
    this.prepared.clear();
    this.decrypted.clear();
    this.copies = [];
    this.notice = "";
  }
  // Only protect the canonical row. The timestamp and random revision key
  // are used to display concurrent versions without storing the draft text.
  private decrypted = new Map<string, DraftRow>();
  private prepared = new Map<string, string>();
  private record(key: string) {
    const data = parse(this.storage.getItem(key));
    const row = this.protection
      ? this.decrypted.get(data?.sealed)
      : decode(data?.row);
    return { row, at: data?.at };
  }
  async unlock() {
    if (!this.protection || this.disabled) return;
    const wanted = new Set<string>();
    for (const key of this.keys()) {
      const data = parse(this.storage.getItem(key));
      if (typeof data?.sealed === "string" && data.sealed)
        wanted.add(data.sealed);
    }
    for (const sealed of this.decrypted.keys())
      if (!wanted.has(sealed)) this.decrypted.delete(sealed);
    for (const sealed of wanted) {
      if (this.decrypted.has(sealed)) continue;
      try {
        const row = decode(parse(await this.protection.open(sealed)));
        if (row) this.decrypted.set(sealed, row);
      } catch {
        // The mirror or other independent drafts can still be usable.
        this.notice = "部分草稿无法解密，请核对原 Windows 用户。";
      }
    }
  }
  async saveProtected(rows: DraftRow[], current: () => boolean) {
    if (!this.protection || this.disabled || !current()) return;
    try {
      for (const source of rows) {
        const row = decode(source);
        if (!row) continue;
        const prior = this.own.get(draftSlot(row));
        if (prior && same(prior.row, row)) continue;
        const plain = JSON.stringify(row);
        const sealed = await this.protection.seal(plain);
        if (!current() || this.disabled) return;
        if (!sealed?.startsWith("hub20.")) throw Error("加密失败");
        this.prepared.set(plain, sealed);
        this.decrypted.set(sealed, row);
      }
      if (current() && !this.disabled) this.save(rows);
    } finally {
      this.prepared.clear();
      // Forget decrypted copies once their immutable revision has retired.
      const retained = new Set(
        this.keys().map((k) => parse(this.storage.getItem(k))?.sealed),
      );
      for (const sealed of this.decrypted.keys())
        if (!retained.has(sealed)) this.decrypted.delete(sealed);
    }
  }
  private write(row: DraftRow): SavedDraft {
    const key = this.prefix + crypto.randomUUID();
    const at = Date.now();
    const sealed = this.protection
      ? this.prepared.get(JSON.stringify(row))
      : undefined;
    if (this.protection && !sealed) throw Error("草稿加密未完成");
    const data = JSON.stringify(this.protection ? { sealed, at } : { row, at });
    this.storage.setItem(key, data);
    try {
      this.storage.setItem(key + ":copy", data);
      if (this.disabled) throw Error("本机草稿已关闭");
    } catch (e) {
      this.storage.removeItem(key);
      this.storage.removeItem(key + ":copy");
      throw e;
    }
    return { key, row, at };
  }
  private scan() {
    const found: SavedDraft[] = [];
    const keys = new Set(this.keys().map((k) => k.replace(/:copy$/, "")));
    for (const key of keys) {
      let recovered = false;
      let data = this.record(key);
      let row = data.row;
      if (!row) {
        data = this.record(key + ":copy");
        row = data.row;
        recovered = true;
      }
      if (row)
        found.push({
          key,
          row,
          at: Number.isSafeInteger(data.at) ? data.at : 0,
        });
      if (!row) this.notice = "有损坏的草稿已跳过，其他草稿仍可保存。";
      else if (recovered) this.notice ||= "部分本机草稿已从备份恢复。";
    }
    return found.sort(
      (a, b) =>
        Number(!!b.row.submitted) - Number(!!a.row.submitted) ||
        b.at - a.at ||
        a.key.localeCompare(b.key),
    );
  }
  load() {
    if (this.disabled) return [];
    const found = this.scan();
    const raw = this.protection ? null : this.storage.getItem(this.legacy);
    if (raw !== null) {
      const rows = parse(raw);
      let damaged = !Array.isArray(rows);
      // Migrate only after verified login and opt-in. On a partial write,
      // retries find the copies already made before retiring the old array.
      if (Array.isArray(rows))
        for (const candidate of rows) {
          const row = decode(candidate);
          if (!row) {
            damaged = true;
            continue;
          }
          if (!found.some((v) => same(v.row, row))) found.push(this.write(row));
        }
      if (damaged) {
        this.notice = "旧版草稿部分损坏，已隔离无效内容。";
        this.storage.setItem(this.legacy + ":damaged", raw);
      }
      if (this.storage.getItem(this.legacy) === raw)
        this.storage.removeItem(this.legacy);
    }
    this.own.clear();
    this.copies = [];
    for (const value of found) {
      const slot = draftSlot(value.row);
      if (!this.own.has(slot)) this.own.set(slot, value);
      else this.copies.push(value);
    }
    return [...this.own.values()].map((v) => v.row);
  }
  keepCopy(row: DraftRow) {
    const slot = draftSlot(row);
    const previous = this.own.get(slot);
    if (previous) this.copies.push(previous);
    this.own.delete(slot);
  }
  private retire(key: string) {
    this.storage.removeItem(key + ":copy");
    this.storage.removeItem(key);
  }
  discard(copy: SavedDraft) {
    if (!this.copies.includes(copy)) return;
    this.retire(copy.key);
    this.refresh();
  }
  refresh() {
    this.copies = this.scan().filter(
      (v) => this.own.get(draftSlot(v.row))?.key !== v.key,
    );
  }
  save(rows: DraftRow[]) {
    if (this.disabled) return;
    const missing = new Set(this.own.keys());
    let changed = false;
    let failure;
    for (const source of rows) {
      const row = decode(source);
      if (!row) continue;
      const slot = draftSlot(row);
      missing.delete(slot);
      const prior = this.own.get(slot);
      if (prior && same(prior.row, row)) continue;
      try {
        const next = this.write(row);
        this.own.set(slot, next);
        if (prior) this.retire(prior.key);
        changed = true;
      } catch (e) {
        failure = e;
      }
    }
    // A project draft may have moved to a thread. Never drop the old slot
    // while writing the new one failed.
    if (failure) throw failure;
    for (const slot of missing) {
      this.retire(this.own.get(slot)!.key);
      this.own.delete(slot);
      changed = true;
    }
    if (changed) this.refresh();
  }
}
