import type { Profile } from "./client.ts";

export const defaults = (): Profile[] => [
  { key: "a", name: "主账号", home: "~/.codex" },
  { key: "b", name: "副账号", home: "~/.codex-second" },
];

function decode(raw: string | null): Profile[] | undefined {
  if (!raw) return;
  try {
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows) || !rows.length) return;
    const keys = new Set<string>();
    for (const row of rows) {
      if (
        !row ||
        ![row.key, row.name, row.home].every(
          (x) => typeof x === "string" && x.trim(),
        ) ||
        keys.has(row.key) ||
        (row.saveDrafts !== undefined && typeof row.saveDrafts !== "boolean") ||
        (row.encryptDrafts !== undefined &&
          typeof row.encryptDrafts !== "boolean") ||
        ![row.group, row.note, row.tags].every(
          (x) => x === undefined || typeof x === "string",
        ) ||
        (row.ownerHash !== undefined &&
          (typeof row.ownerHash !== "string" ||
            !/^[a-f0-9]{64}$/.test(row.ownerHash)))
      )
        return;
      keys.add(row.key);
    }
    return rows;
  } catch {
    return;
  }
}

export function preference(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
export function loadProfiles(storage?: Storage) {
  try {
    return readProfiles(storage ?? localStorage);
  } catch {
    return {
      rows: defaults(),
      warning:
        "无法读取本机存储，当前使用默认入口。请核对账号目录，设置可能无法保存。",
    };
  }
}
function readProfiles(storage: Storage) {
  const raw = storage.getItem("hubProfiles");
  const valid = decode(raw);
  if (valid) return { rows: valid, warning: "" };
  const backup =
    decode(storage.getItem("hubProfilesPending")) ??
    decode(storage.getItem("hubProfilesBackup"));
  if (raw === null && !backup) return { rows: defaults(), warning: "" };
  return {
    rows: backup ?? defaults(),
    warning: backup
      ? "账号配置异常，已载入本机备份。连接前请核对账号目录。"
      : "账号配置损坏，已使用默认入口。可重新导入已有账号目录，本地 Codex 文件未修改。",
  };
}

export function storeProfiles(storage: Storage, rows: Profile[]) {
  const data = JSON.stringify(rows);
  if (!decode(data)) throw Error("账号配置不完整");
  const prior = storage.getItem("hubProfiles");
  if (prior !== null && !decode(prior))
    storage.setItem("hubProfilesDamaged", prior);
  // Keep the new generation available if updating the mirror is interrupted.
  // A valid primary always takes precedence over an uncommitted journal.
  storage.setItem("hubProfilesPending", data);
  storage.setItem("hubProfiles", data);
  storage.setItem("hubProfilesBackup", data);
  if (storage.removeItem) storage.removeItem("hubProfilesPending");
  else storage.setItem("hubProfilesPending", "null");
}

export async function ownerHash(profile: Profile, email: string) {
  const bytes = new TextEncoder().encode(
    JSON.stringify([profile.key, email.trim().toLowerCase()]),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

function copyProfiles(rows: Profile[]) {
  return rows.map((row) => ({ ...row }));
}

// Only commit fields changed by this window. A stale snapshot cannot add a
// removed account back or drop an email binding established by another window.
export function mergeProfiles(
  base: Profile[],
  edited: Profile[],
  disk: Profile[],
) {
  const before = new Map(base.map((v) => [v.key, v]));
  const after = new Map(edited.map((v) => [v.key, v]));
  const result = new Map(copyProfiles(disk).map((v) => [v.key, v]));
  for (const [key, prior] of before) {
    const local = after.get(key),
      current = result.get(key);
    if (!current) continue;
    if (
      prior.home !== current.home ||
      (prior.ownerHash && prior.ownerHash !== current.ownerHash)
    )
      throw Error("账号绑定已变化，请重新核对。");
    if (!local) {
      if (current.ownerHash !== prior.ownerHash)
        throw Error("账号身份已更新，请重新核对后移除。");
      result.delete(key);
      continue;
    }
    if (
      local.home !== prior.home ||
      (local.ownerHash &&
        current.ownerHash &&
        local.ownerHash !== current.ownerHash)
    )
      throw Error("登录身份与另一窗口不一致，未覆盖账号。");
    if (local.ownerHash && !current.ownerHash)
      current.ownerHash = local.ownerHash;
    for (const field of ["name", "group", "note", "tags"] as const) {
      if (local[field] === prior[field]) continue;
      if (current[field] !== prior[field] && current[field] !== local[field])
        throw Error("另一窗口已更新该账号，请核对后再编辑。");
      const value = local[field];
      if (value !== undefined) current[field] = value;
      else if (field !== "name") delete current[field];
    }
    if (
      local.saveDrafts !== prior.saveDrafts ||
      local.encryptDrafts !== prior.encryptDrafts
    ) {
      if (
        (current.saveDrafts !== prior.saveDrafts ||
          current.encryptDrafts !== prior.encryptDrafts) &&
        (current.saveDrafts !== local.saveDrafts ||
          current.encryptDrafts !== local.encryptDrafts)
      )
        throw Error("另一窗口已调整草稿设置，请核对后重试。");
      current.saveDrafts = local.saveDrafts;
      current.encryptDrafts = local.encryptDrafts;
    }
  }
  for (const [key, row] of after) {
    if (before.has(key)) continue;
    if (
      result.has(key) ||
      [...result.values()].some(
        (v) => v.home.toLowerCase() === row.home.toLowerCase(),
      )
    )
      throw Error("另一窗口已添加同一账号目录，请先核对账号。");
    result.set(key, { ...row });
  }
  if (!result.size) throw Error("至少保留一个账号。");
  return [...result.values()];
}

export class ProfileWriter {
  private base: Profile[];
  private queue = Promise.resolve();
  private writing = 0;
  constructor(initial: Profile[]) {
    this.base = copyProfiles(initial);
  }
  get settled() {
    return this.queue;
  }
  get pending() {
    return this.writing > 0;
  }
  synced(rows: Profile[]) {
    if (!this.pending) this.base = copyProfiles(rows);
  }
  write(rows: Profile[], storage?: Storage) {
    const desired = copyProfiles(rows);
    this.writing++;
    const commit = () => {
      const target = storage ?? localStorage;
      const latest = readProfiles(target);
      const merged = mergeProfiles(this.base, desired, latest.rows);
      storeProfiles(target, merged);
      this.base = desired;
    };
    const job = this.queue
      .then(() =>
        globalThis.navigator?.locks
          ? navigator.locks.request("codex-hub-profiles", commit)
          : commit(),
      )
      .finally(() => {
        this.writing--;
      });
    this.queue = job.catch(() => {});
    return job;
  }
}
