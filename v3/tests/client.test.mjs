import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";

globalThis.window = globalThis;
let write, native;
mockIPC(
  (cmd, args) => {
    if (cmd === "packet") return write(args.data, args.key);
    if (native) return native(cmd, args);
    assert.ok(["connect", "disconnect"].includes(cmd), cmd);
  },
  { shouldMockEvents: true },
);
const { Account, accounts, listening, BrowserLogin, importProfile } =
  await import("../src/client.ts");
await listening;

function account(key = "A") {
  const a = new Account({ key, name: key, home: "~/.test-" + key });
  accounts.set(key, a);
  a.epoch = "epoch-" + key;
  a.ready = true;
  return a;
}

beforeEach(() => {
  accounts.clear();
  native = undefined;
  write = () => {
    throw Error("unexpected packet");
  };
});

test("Ctrl+N and switching projects keep the initial unassigned draft", () => {
  const a = account();
  a.chat.draft = "before selecting a folder";
  a.fresh("");
  assert.equal(a.chat.draft, "before selecting a folder");
  a.fresh("D:/one");
  a.chat.draft = "project draft";
  a.fresh("");
  assert.equal(a.chat.draft, "before selecting a folder");
  a.fresh("D:/one");
  assert.equal(a.chat.draft, "project draft");
});

test("choosing a folder never overwrites an existing draft or hides the unassigned one", () => {
  const a = account();
  a.fresh("D:/project");
  a.chat.draft = "saved";
  a.fresh("");
  a.chat.draft = "new";
  a.fresh("D:/project", true);
  assert.equal(a.chat.draft, "saved");
  assert.equal(a.hasUnassignedDraft, true);
  a.fresh("");
  assert.equal(a.chat.draft, "new");
  a.fresh("D:/other", true);
  assert.equal(a.chat.draft, "new");
  assert.equal(a.hasUnassignedDraft, false);
  a.fresh("");
  assert.equal(a.chat.draft, "");
});

test("disconnect clears write access for all cached chats on that account only", async () => {
  const a = account(),
    b = account("B");
  b.chat.writable = true;
  for (const dir of ["D:/one", "D:/two"]) {
    a.fresh(dir);
    a.chat.writable = a.chat.attached = true;
    a.chat.draft = dir;
  }
  await a.close();
  for (const dir of ["D:/two", "D:/one"]) {
    a.fresh(dir);
    assert.equal(a.chat.writable, false);
    assert.equal(a.chat.attached, false);
    assert.equal(a.chat.draft, dir);
  }
  assert.ok(b.ready && b.chat.writable);
});

test("reconnect requests a read-only sandbox and keeps identity checks", async () => {
  const a = account();
  a.email = "a@example.test";
  a.fresh("D:/one");
  a.chat.writable = true;
  await a.close();
  let email = a.email,
    sandbox;
  write = (p) => {
    if (p.method === "initialized") return;
    if (p.method === "thread/start") {
      sandbox = p.params.sandbox;
      throw Error("stop before sending");
    }
    const result = {
      initialize: {},
      "account/read": { account: { type: "chatgpt", email } },
      "thread/list": { data: [] },
      "account/rateLimits/read": {},
    }[p.method];
    assert.ok(result, p.method);
    a.receive({ id: p.id, result });
  };
  await a.connect();
  assert.ok(a.ready);
  a.chat.draft = "hello";
  await a.send();
  assert.equal(sandbox, "read-only");
  await a.close();
  email = "other@example.test";
  await a.connect();
  assert.equal(a.ready, false);
  assert.equal(a.email, "a@example.test");
});

test("a failed turn keeps the exact submitted text with indentation and blank lines", async () => {
  const a = account();
  a.fresh("D:/one");
  a.chat.id = "thread";
  a.chat.attached = true;
  const draft = "  line 1\n\tline 2  \n\n";
  a.chat.draft = draft;
  let sent;
  write = (p) => {
    sent = p.params.input[0].text;
    throw Error("queue full");
  };
  await a.send();
  assert.equal(a.chat.draft, draft);
  assert.equal(sent, draft);
  assert.deepEqual(a.chat.messages, []);
  assert.equal(a.busy, false);
});

test("whitespace alone is never sent", async () => {
  const a = account();
  a.fresh("D:/one");
  a.chat.draft = "  \n";
  let count = 0;
  write = () => {
    count++;
    throw Error("unexpected");
  };
  await a.send();
  assert.equal(count, 0);
});

function approval(a, id) {
  a.chat.id = "thread";
  a.busy = true;
  a.turn = "turn";
  const req = {
    id,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread", turnId: "turn" },
  };
  a.receive(req);
  return req;
}

test("failed approval stays first, and retry sends only the chosen decision", async () => {
  const a = account();
  const first = approval(a, 1),
    next = approval(a, 2);
  const sent = [];
  write = (p) => {
    sent.push(p);
    if (sent.length === 1) throw Error("queue full");
  };
  await a.decide(true, first);
  assert.deepEqual(a.approval, [first, next]);
  await a.decide(false, first);
  assert.deepEqual(a.approval, [next]);
  await a.decide(true, first);
  assert.deepEqual(sent, [
    { id: 1, result: { decision: "accept" } },
    { id: 1, result: { decision: "decline" } },
  ]);
});

test("a double click cannot approve the next queued command", async () => {
  const a = account();
  const first = approval(a, 3),
    second = approval(a, 4);
  const delivered = Promise.withResolvers();
  const ids = [];
  write = (p) => {
    ids.push(p.id);
    return delivered.promise;
  };
  const pending = a.decide(true, first);
  const duplicate = a.decide(true, first);
  delivered.resolve();
  await Promise.all([pending, duplicate]);
  assert.deepEqual(ids, [3]);
  assert.deepEqual(a.approval, [second]);
});

test("an already resolved request disappears without replaying its late failure", async () => {
  const a = account();
  const first = approval(a, "request-1"),
    second = approval(a, "request-2");
  const delivered = Promise.withResolvers();
  write = () => delivered.promise;
  const pending = a.decide(true, first);
  a.receive({
    method: "serverRequest/resolved",
    params: { threadId: "thread", requestId: first.id },
  });
  delivered.reject(Error("late failure"));
  await pending;
  assert.deepEqual(a.approval, [second]);
  assert.equal(a.error, "");
  assert.equal(a.approvalError, "");
});

test("stale delivery cannot clear a new approval after reconnect", async () => {
  const a = account();
  const first = approval(a, 5);
  const delivered = Promise.withResolvers();
  write = () => delivered.promise;
  const pending = a.decide(false, first);
  await a.close();
  a.epoch = "new";
  a.ready = true;
  const second = approval(a, 5);
  a.receive({ ...second });
  delivered.resolve();
  await pending;
  assert.deepEqual(a.approval, [second]);
  assert.equal(a.deciding, undefined);
});

test("old connection events cannot disconnect a new session or affect another account", async () => {
  const a = account(),
    b = account("B");
  const msg = { method: "hub/disconnected", params: { reason: "offline" } };
  await emit("codex", { key: a.key, epoch: "old", msg });
  assert.ok(a.ready && b.ready);
  await emit("codex", { key: a.key, epoch: a.epoch, msg });
  assert.ok(!a.ready && b.ready);
});

function prepare(a, text = "  检查这段代码\n") {
  a.fresh("D:/src");
  a.chat.id = "thread";
  a.chat.attached = true;
  a.chat.draft = text;
  a.cache.set("thread", a.chat);
  a.cache.delete("new:d:\\src");
}

function notify(a, method, fields) {
  a.receive({ method, params: { threadId: "thread", ...fields } });
}

test("zero remaining in either window prevents thread and turn creation only for that account", async () => {
  const a = account(),
    b = account("B");
  a.fresh("D:/one");
  a.chat.draft = "keep this";
  const sent = [];
  write = (packet, key) => {
    sent.push(key);
    throw Error("unexpected packet");
  };
  notify(a, "account/rateLimits/updated", {
    rateLimits: {
      primary: { usedPercent: 3 },
      secondary: { usedPercent: 100 },
    },
  });
  assert.equal(a.quota, 0);
  assert.ok(a.sendBlocked && !b.sendBlocked);
  await a.send();
  assert.deepEqual(sent, []);
  assert.equal(a.chat.draft, "keep this");
  prepare(b);
  notify(b, "account/rateLimits/updated", {
    rateLimits: { primary: { usedPercent: 100 } },
  });
  await b.send();
  assert.deepEqual(sent, []);
});

test("a stale quota read cannot undo exhaustion; recovery requires fresh confirmation", async () => {
  const a = account();
  prepare(a);
  let id;
  write = (p) => {
    id = p.id;
  };
  const pending = a.refreshQuota();
  assert.ok(a.sendBlocked);
  notify(a, "account/rateLimits/updated", {
    rateLimits: { primary: { usedPercent: 100, resetsAt: 123 } },
  });
  const positive = { rateLimits: { primary: { usedPercent: 10 } } };
  a.receive({ id, result: { ...positive, ordinaryUsageAllowed: true } });
  await pending;
  assert.ok(a.quotaBlocked);
  notify(a, "account/rateLimits/updated", positive);
  assert.ok(a.quotaBlocked);
  for (const allowed of [false, null, true]) {
    write = (p) =>
      a.receive({
        id: p.id,
        result: { ...positive, ordinaryUsageAllowed: allowed },
      });
    await a.refreshQuota();
    assert.equal(a.quotaBlocked, allowed !== true);
  }
  assert.equal(a.quota, 90);
  assert.equal(a.chat.draft, "  检查这段代码\n");
});

test("quota depletion during thread setup prevents turn/start", async () => {
  const a = account();
  a.fresh("D:/one");
  a.chat.draft = "pending";
  const calls = [];
  write = (p) => {
    calls.push(p.method);
    notify(a, "account/rateLimits/updated", {
      rateLimits: { primary: { usedPercent: 100 } },
    });
    a.receive({
      id: p.id,
      result: {
        thread: { id: "t" },
        cwd: "D:/one",
        sandbox: { type: "readOnly" },
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
      },
    });
  };
  await a.send();
  assert.deepEqual(calls, ["thread/start"]);
  assert.equal(a.chat.draft, "pending");
  a.fresh("D:/one");
  assert.equal(a.chat.draft, "pending");
  assert.equal(a.chat.id, "");
  assert.equal(a.busy, false);
});

test("usage-limit RPC error is localized, preserves the exact draft and blocks automatic resend", async () => {
  const a = account();
  prepare(a);
  let count = 0;
  write = (p) => {
    count++;
    a.receive({
      id: p.id,
      error: { message: "You've hit your usage limit. Upgrade to Plus." },
    });
  };
  await a.send();
  assert.match(a.chat.sendError, /额度已用完/);
  assert.ok(a.quotaBlocked);
  assert.equal(a.chat.draft, "  检查这段代码\n");
  await a.send();
  assert.equal(count, 1);
});

test("a failed streamed turn restores its prompt and keeps a Chinese label after reopening", async () => {
  const a = account();
  prepare(a);
  const question = a.chat.draft;
  write = (p) => {
    if (p.method === "turn/start")
      a.receive({
        id: p.id,
        result: { turn: { id: "t1", status: "inProgress" } },
      });
    else if (p.method === "thread/list")
      a.receive({ id: p.id, result: { data: [] } });
    else if (p.method === "thread/read")
      a.receive({
        id: p.id,
        result: {
          thread: {
            id: "thread",
            cwd: "D:/src",
            turns: [
              {
                id: "t1",
                status: "failed",
                items: [
                  {
                    type: "userMessage",
                    content: [{ type: "text", text: question }],
                  },
                ],
              },
            ],
          },
        },
      });
    else throw Error(p.method);
  };
  await a.send();
  assert.equal(a.chat.draft, "");
  notify(a, "error", {
    turnId: "t1",
    willRetry: false,
    error: { codexErrorInfo: "usageLimitExceeded", message: "Limit exceeded" },
  });
  notify(a, "turn/completed", { turn: { id: "t1", status: "failed" } });
  assert.equal(a.chat.draft, question);
  assert.ok(a.quotaBlocked);
  assert.match(a.chat.messages[0].failure, /额度/);
  a.chat.draft = "manually edited";
  a.fresh("D:/other");
  a.releaseIdle();
  await a.open({ id: "thread", name: "history" });
  assert.equal(a.chat.draft, "manually edited");
  assert.match(a.chat.messages[0].failure, /额度/);
  assert.equal(a.chat.messages[0].text, question);
});

test("a historical failure can be edited without locking the current account", async () => {
  const a = account();
  write = (p) =>
    a.receive({
      id: p.id,
      result: {
        thread: {
          id: "old",
          cwd: "D:/",
          turns: [
            {
              id: "previous",
              status: "failed",
              error: { codexErrorInfo: "usageLimitExceeded" },
              items: [
                {
                  type: "userMessage",
                  content: [{ type: "text", text: "old draft" }],
                },
              ],
            },
          ],
        },
      },
    });
  await a.open({ id: "old" });
  assert.match(a.chat.messages[0].failure, /额度/);
  assert.equal(a.chat.draft, "");
  assert.equal(a.quotaBlocked, false);
});

test("idle pruning does not drop a live task, approvals, drafts or streamed text", async () => {
  const a = account();
  a.fresh("D:/other");
  const old = a.chat;
  old.draft = "keep";
  old.messages = [{ role: "assistant", text: "reloadable" }];
  old.diff = "diff";
  prepare(a);
  write = (p) => a.receive({ id: p.id, result: { turn: { id: "turn" } } });
  await a.send();
  notify(a, "error", {
    turnId: "turn",
    willRetry: true,
    error: { message: "network error" },
  });
  notify(a, "item/agentMessage/delta", {
    turnId: "turn",
    itemId: "i",
    delta: "hello",
  });
  const req = approval(a, 7);
  a.releaseIdle();
  assert.ok(a.busy && a.chat.messages.at(-1).streaming);
  assert.deepEqual(a.approval, [req]);
  assert.equal(a.chat.messages.at(-1).text, "hello");
  assert.equal(old.draft, "keep");
  assert.equal(old.diff, "");
  assert.equal(old.messages.length, 0);
  notify(a, "item/completed", {
    turnId: "turn",
    item: { id: "i", type: "agentMessage", text: "hello world" },
  });
  assert.equal(a.chat.messages.at(-1).text, "hello world");
  assert.equal(a.chat.messages.at(-1).streaming, false);
});

test("a progress event does not hide a denial returned by the concurrent quota check", async () => {
  const a = account();
  let pending;
  write = (p) => {
    pending = p.id;
  };
  const result = a.refreshQuota();
  notify(a, "account/rateLimits/updated", {
    rateLimits: { primary: { usedPercent: 40 } },
  });
  a.receive({
    id: pending,
    result: { rateLimits: { primary: { usedPercent: 100 } } },
  });
  await result;
  assert.ok(a.sendBlocked);
  const recovery = a.refreshQuota();
  notify(a, "account/rateLimits/updated", {
    rateLimits: { primary: { usedPercent: 5 } },
  });
  a.receive({
    id: pending,
    result: {
      ordinaryUsageAllowed: true,
      rateLimits: { primary: { usedPercent: 5 } },
    },
  });
  await recovery;
  assert.equal(a.sendBlocked, false);
});

test("two active accounts keep independent output and failures for identical thread IDs", async () => {
  const a = account(),
    b = account("B");
  prepare(a, "first");
  prepare(b, "second");
  write = (p, key) =>
    accounts.get(key).receive({
      id: p.id,
      result:
        p.method === "turn/start" ? { turn: { id: "run" } } : { data: [] },
    });
  await Promise.all([a.send(), b.send()]);
  for (const client of [a, b]) {
    await emit("codex", {
      key: client.key,
      epoch: client.epoch,
      msg: {
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread",
          turnId: "run",
          itemId: "response",
          delta: client.key.repeat(4096),
        },
      },
    });
  }
  notify(b, "turn/completed", {
    turn: {
      id: "run",
      status: "failed",
      error: { codexErrorInfo: "usageLimitExceeded" },
    },
  });
  assert.ok(a.busy && !a.sendBlocked);
  assert.ok(b.quotaBlocked && !b.busy);
  assert.equal(b.chat.draft, "second");
  assert.equal(a.chat.messages.at(-1).text, "A".repeat(4096));
  notify(a, "turn/completed", { turn: { id: "run", status: "completed" } });
  assert.ok(!a.busy && !a.chat.draft);
});
test("failed quota lookup with explicit usage denial blocks both thread and turn creation", async () => {
  const a = account();
  a.fresh("D:/one");
  a.chat.draft = "not sent";
  const methods = [];
  write = (p) => {
    methods.push(p.method);
    a.receive({
      id: p.id,
      error: {
        message: "denied",
        data: { codexErrorInfo: "usageLimitExceeded" },
      },
    });
  };
  await a.refreshQuota();
  await a.send();
  assert.equal(a.quota, 0);
  assert.deepEqual(methods, ["account/rateLimits/read"]);
  assert.equal(a.chat.draft, "not sent");
});

test("disconnect after a terminal error restores the exact prompt and preserves the failure label", async () => {
  const a = account();
  prepare(a);
  const original = a.chat.draft;
  write = (p) => a.receive({ id: p.id, result: { turn: { id: "running" } } });
  await a.send();
  notify(a, "error", {
    turnId: "running",
    willRetry: false,
    error: { codexErrorInfo: "usageLimitExceeded" },
  });
  await a.close("offline");
  assert.equal(a.chat.draft, original);
  assert.match(a.chat.messages[0].failure, /额度/);
  assert.match(a.chat.failures.get("running"), /额度/);
  assert.equal(a.quotaBlocked, true);
});

test("unknown result after a disconnect is not resent and an unlisted draft stays reachable", async () => {
  const a = account();
  prepare(a, "save me");
  const calls = [];
  write = (p) => {
    calls.push(p.method);
    a.receive({ id: p.id, result: { turn: { id: "turn" } } });
  };
  await a.send();
  await a.close("offline");
  assert.match(a.chat.messages[0].failure, /状态未知/);
  a.ready = true;
  a.fresh("D:/another");
  const saved = a.unlistedDrafts[0];
  assert.ok(saved);
  a.restoreDraft(saved);
  assert.equal(a.chat.draft, "save me");
  assert.deepEqual(calls, ["turn/start"]);
});

test("first-time B needs browser authorization without starting a thread", async () => {
  const b = account("b");
  b.ready = false;
  native = (cmd) => (cmd === "connect" ? false : undefined);
  await b.connect();
  assert.ok(b.needsLogin && !b.ready && !b.busy);
  assert.match(b.error, /登录/);
});

test("adding the second login fills an unused B and keeps the active A task running", async () => {
  const a = account("a");
  a.busy = true;
  a.turn = "long";
  a.email = "a@example.test";
  const b = account("b");
  b.ready = false;
  b.profile.home = "~/.codex-second";
  let home;
  native = (cmd, args) => {
    if (cmd === "home_missing") return true;
    if (cmd === "sign_in") home = args.home;
    if (cmd === "connect") return true;
  };
  const v = await new BrowserLogin().run("工作账号");
  assert.equal(home, b.profile.home);
  assert.equal(v, b);
  assert.equal(v.profile.name, "工作账号");
  write = (p) => {
    if (p.method === "initialized") return;
    const result = {
      initialize: {},
      "account/read": {
        account: { type: "chatgpt", email: "b@example.test", planType: "plus" },
      },
      "thread/list": { data: [] },
      "account/rateLimits/read": {
        rateLimits: { primary: { usedPercent: 20 } },
      },
    }[p.method];
    b.receive({ id: p.id, result });
  };
  await v.connect();
  assert.ok(v.ready && a.busy && a.ready);
  assert.equal(v.email, "b@example.test");
  assert.equal(v.quota, 80);
  assert.equal(a.turn, "long");
});

test("additional accounts never use the label as their home or overwrite a saved B", async () => {
  const b = account("b");
  b.ready = false;
  b.profile.home = "~/.codex-second";
  native = (cmd) => (cmd === "home_missing" ? false : undefined);
  const v = await new BrowserLogin().run("../custom");
  assert.ok(v !== b);
  assert.equal(v.profile.home, "~/.codex-hub/accounts/" + v.key);
  assert.equal(b.profile.home, "~/.codex-second");
});

test("cancelling browser authorization creates no account even on late completion", async () => {
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  let ticket;
  native = (cmd, args) => {
    if (cmd === "sign_in") {
      ticket = args.ticket;
      started.resolve();
      return gate.promise;
    }
    if (cmd === "cancel_sign_in") {
      assert.equal(args.ticket, ticket);
      gate.resolve();
    }
  };
  const flow = new BrowserLogin();
  const auth = flow.run("new");
  await started.promise;
  await flow.cancel();
  await assert.rejects(auth, /取消/);
  assert.equal(accounts.size, 0);
});

test("the same email cannot be connected twice after returning from the browser", async () => {
  const a = account("a");
  a.email = "first@example.test";
  const b = account("b");
  b.ready = false;
  write = (p) => {
    if (p.method !== "initialized")
      b.receive({
        id: p.id,
        result:
          p.method === "initialize"
            ? {}
            : { account: { type: "chatgpt", email: "First@example.test" } },
      });
  };
  await b.connect();
  assert.equal(b.ready, false);
  assert.match(b.error, /其他标签/);
  assert.equal(a.ready, true);
});

test("import checks native folder identity against all aliases before adding the profile", async () => {
  const b = account("b");
  b.profile.home = "~/.codex-second";
  native = (cmd, args) => {
    assert.equal(cmd, "check_import");
    assert.deepEqual(args.existing, ["~/.codex-second"]);
    throw Error("此目录已有账号标签");
  };
  await assert.rejects(
    importProfile("duplicate", "C:/Users/test/.codex-second"),
    /已有账号/,
  );
  assert.equal(accounts.size, 1);
});
