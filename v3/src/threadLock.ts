// Web Locks serialize Hub windows sharing this WebView2 profile. Only an
// opaque ticket is stored while dispatched. After a crash the browser drops
// the lock but leaves this ticket, forcing an authoritative history read.
const prefix = "hubThread22:";
export const threadKey = (owner: string, thread: string) =>
  prefix + owner + ":" + thread;
export function changedThread(owner: string, key: string | null) {
  const start = threadKey(owner, "");
  if (key?.startsWith(start)) return key.slice(start.length);
}

export function clearThreadTickets(owner: string, storage: Storage) {
  const start = threadKey(owner, "");
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(start)) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
}

export class ThreadLease {
  private ticket = crypto.randomUUID();
  private held = true;
  constructor(
    readonly name: string,
    private unlock: () => void,
  ) {}
  get interrupted() {
    try {
      return localStorage.getItem(this.name) !== null;
    } catch {
      throw Error("无法读取上次任务状态，请检查本机存储。");
    }
  }
  mark() {
    try {
      localStorage.setItem(this.name, this.ticket);
    } catch {
      throw Error("无法保存跨窗口任务标记，请检查本机存储空间。");
    }
  }
  reviewed() {
    if (this.held) localStorage.removeItem(this.name);
  }
  release(interrupted = false) {
    if (!this.held) return;
    this.held = false;
    try {
      if (!interrupted && localStorage.getItem(this.name) === this.ticket)
        localStorage.removeItem(this.name);
    } catch {
      // A surviving ticket causes another read, never an automatic retry.
    } finally {
      this.unlock();
    }
  }
}

export function claimThread(name: string) {
  if (!globalThis.navigator?.locks)
    throw Error("无法核对其他窗口中的任务，请更新 WebView2 后重试。");
  return new Promise<ThreadLease | null>((resolve, reject) => {
    void navigator.locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null);
          return;
        }
        return new Promise<void>((unlock) =>
          resolve(new ThreadLease(name, unlock)),
        );
      })
      .catch(reject);
  });
}

export async function observeThread(name: string) {
  // A shared waiter also wakes on a crashed or forcibly closed owner.
  await navigator.locks.request(name, { mode: "shared" }, () => {});
}
