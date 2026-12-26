export const normalize = (path: string) =>
  path
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\/, "")
    .replaceAll("/", "\\")
    .replace(/\\+$/, "")
    .toLowerCase();
export function sameProject(left: string, right: string) {
  return normalize(left) === normalize(right);
}

export function overlaps(left: string, right: string) {
  const a = normalize(left),
    b = normalize(right);
  return (
    !!a && !!b && (a === b || a.startsWith(b + "\\") || b.startsWith(a + "\\"))
  );
}

const prefix = "hubProject19:";
// Bind to the verified owner rather than a display name or reusable label.
// The directory is stored only on an explicit opt-in for that project.
export class ProjectLinks {
  private byDir = new Map<string, string>();
  load(storage: Storage) {
    const rows = new Map<string, string>();
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (!k?.startsWith(prefix)) continue;
      const owner = storage.getItem(k);
      if (owner && /^[a-f0-9]{64}$/.test(owner))
        rows.set(k.slice(prefix.length), owner);
    }
    this.byDir = rows;
  }
  get(dir: string) {
    return this.byDir.get(normalize(dir));
  }
  bind(storage: Storage, dir: string, owner?: string) {
    const path = normalize(dir);
    if (!path || (owner && !/^[a-f0-9]{64}$/.test(owner)))
      throw Error("未确认目录或身份");
    if (owner) {
      storage.setItem(prefix + path, owner);
      this.byDir.set(path, owner);
    } else {
      storage.removeItem(prefix + path);
      this.byDir.delete(path);
    }
  }
  forget(storage: Storage, owner: string) {
    for (const [path, bound] of this.byDir)
      if (bound === owner) this.bind(storage, path);
  }
  matches(key: string | null) {
    return !key || key.startsWith(prefix);
  }
}
export function choosePair(current: string[], focused: string, next: string) {
  if (!current.length || current.includes(next)) return current;
  return current.map((k) => (k === focused ? next : k));
}
