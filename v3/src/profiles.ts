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
