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
const { Account, accounts, listening, BrowserLogin, importProfile, title } =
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

test("profile metadata trims notes and deduplicates labels without modifying login details", async () => {
  const { profileInfo } = await import("../src/client.ts");
  assert.deepEqual(
    profileInfo({
      name: " Primary ",
      tags: "工作，代码 工作、技术",
      note: " 演示 ",
      group: " 团队 ",
      key: "a",
      home: "secret",
    }),
    { name: "Primary", tags: "工作 代码 技术", note: "演示", group: "团队" },
  );
});

test("quota warnings respect thresholds and recommend only ready idle accounts", async () => {
  const { quotaLevel, alternative } = await import("../src/client.ts");
  const a = account(),
    b = account("b"),
    c = account("c");
  assert.equal(quotaLevel(a), "");
  for (const [used, expected] of [
    [69, ""],
    [70, "warning"],
    [90, "critical"],
    [100, "empty"],
  ]) {
    a.usage.update({ primary: { usedPercent: used } }, true, true);
    assert.equal(quotaLevel(a), expected);
  }
  b.usage.update({ primary: { usedPercent: 20 } }, true, true);
  c.usage.update({ primary: { usedPercent: 45 } }, true, true);
  assert.equal(quotaLevel(c, 60, 20), "warning");
  assert.equal(alternative(a), b);
  b.busy = true;
  assert.equal(alternative(a), c);
  c.quotaError = "unknown";
  assert.equal(alternative(a), undefined);
  assert.ok(a.quotaBlocked);
});

test("idle recovery is confirmed once and periodic checks skip active tasks", async () => {
  const a = account();
  a.usage.exhaust();
  const calls = replyOn(a, () => ({
    rateLimits: { primary: { usedPercent: 15 } },
    ordinaryUsageAllowed: true,
  }));
  a.busy = true;
  await a.pollQuota();
  assert.equal(calls.length, 0);
  a.busy = false;
  await a.pollQuota();
  await a.pollQuota();
  assert.equal(calls.length, 1);
  assert.equal(a.quota, 85);
  assert.ok(a.recovered);
});

test("partial exhaustion notices cannot shorten another window's deadline", () => {
  const a = account();
  for (const resetsAt of [300, 100]) {
    notify(a, "account/rateLimits/updated", {
      rateLimits: { primary: { usedPercent: 100, resetsAt } },
    });
  }
  assert.equal(a.usage.resetAt, 300);
  a.usage.update({ primary: { usedPercent: 100, resetsAt: 120 } }, false, true);
  assert.equal(a.usage.resetAt, 120);
  assert.ok(a.quotaBlocked);
});

test("fresh warnings and disconnect retire recovery reminders", async () => {
  const a = account();
  a.usage.exhaust();
  replyOn(a, () => ({
    rateLimits: { primary: { usedPercent: 10 } },
    ordinaryUsageAllowed: true,
  }));
  await a.refreshQuota();
  assert.ok(a.recovered && a.lastQuotaSuccess);
  notify(a, "account/rateLimits/updated", {
    rateLimits: { primary: { usedPercent: 99 } },
  });
  assert.equal(a.recovered, false);
  assert.equal(a.quota, 1);
  a.recovered = true;
  await a.close();
  assert.equal(a.recovered, false);
  assert.equal(a.lastQuotaSuccess, 0);
});

test("idle retry after read failure preserves the last success and skips running tasks", async () => {
  const a = account();
  let calls = 0;
  write = (p) => {
    calls++;
    a.receive({ id: p.id, error: { message: "timeout" } });
  };
  a.lastQuotaSuccess = 123;
  await a.refreshQuota();
  assert.ok(a.quotaError);
  assert.equal(a.lastQuotaSuccess, 123);
  await a.pollQuota(Date.now() + 30000);
  a.busy = true;
  await a.pollQuota(Date.now() + 61000);
  assert.equal(calls, 1);
  a.busy = false;
  await a.pollQuota(Date.now() + 61000);
  assert.equal(calls, 2);
});

test("accounts awaiting approval are not suggested for new work", async () => {
  const { available, alternative } = await import("../src/client.ts");
  const a = account(),
    b = account("b");
  b.usage.update({ primary: { usedPercent: 10 } }, true, true);
  assert.ok(available(b));
  b.approval.push({ id: 1 });
  assert.equal(available(b), false);
  assert.equal(alternative(a), undefined);
});

test("instance control never closes a busy account or restarts after a stale close", async () => {
  const a = account();
  const calls = [];
  native = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "control_native" && args.close) a.epoch = "different";
  };
  a.busy = true;
  await a.controlNative("close");
  await a.controlNative("restart");
  assert.equal(calls.length, 0);
  a.busy = false;
  await a.controlNative("restart");
  assert.deepEqual(calls, [
    ["control_native", { key: a.key, epoch: "epoch-A", close: true }],
  ]);
  assert.ok(!a.nativeAction);
});

test("instance start and confirmed restart never pass the selected thread", async () => {
  const a = account();
  prepare(a);
  const calls = [];
  native = (cmd, args) => calls.push([cmd, args]);
  await a.openNative(true);
  await a.controlNative("restart");
  assert.deepEqual(
    calls.map(([cmd]) => cmd),
    ["open_native", "control_native", "open_native"],
  );
  assert.equal(calls[0][1].threadId, null);
  assert.equal(calls[2][1].threadId, null);
  assert.equal(a.chat.id, "thread");
  assert.ok(!a.chat.attached && a.chat.needsHistorySync);
  assert.equal(a.chat.draft, "  检查这段代码\n");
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
      "model/list": { data: [] },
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
    params: { threadId: "thread", turnId: "turn", command: "echo mock" },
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

const { TurnMonitor, elapsed } = await import("../src/monitor.ts");
function snapshot(outputTokens = 200, totalTokens = 3600) {
  const last = {
    inputTokens: 1000,
    cachedInputTokens: 820,
    outputTokens: 100,
    reasoningOutputTokens: 40,
    totalTokens,
  };
  return {
    last,
    total: { ...last, outputTokens, totalTokens: outputTokens + 5000 },
    modelContextWindow: 10000,
  };
}
function tokens(a, id, data, threadId = "thread") {
  notify(a, "thread/tokenUsage/updated", {
    threadId,
    turnId: id,
    tokenUsage: data,
  });
}

test("context and cache use the latest call, output speed uses only this turn, and clocks freeze", () => {
  const task = new TurnMonitor("new", 1000, 100);
  task.snapshot(snapshot(), 3000);
  assert.equal(task.context, 36);
  assert.equal(task.cacheRate, 82);
  assert.equal(task.speed, 50);
  task.snapshot(snapshot(), 3000);
  assert.equal(task.usage.total.outputTokens, 200);
  assert.equal(task.usage.total.totalTokens, 5200);
  assert.equal(elapsed(task.time(62000)), "01:01");
  assert.equal(elapsed(task.time(3662000)), "01:01:01");
  task.finish("completed", 4000);
  assert.equal(task.time(99000), 4000);
  assert.equal(task.speed, 25);
  task.snapshot(snapshot(220), 200000);
  assert.equal(task.speed, 30);
});

test("unknown, invalid and zero denominators never produce invented percentages or an infinite speed", () => {
  const task = new TurnMonitor("id", 1000, 100);
  task.snapshot(null);
  assert.equal(task.usage, undefined);
  task.snapshot(
    {
      last: { inputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
      total: { outputTokens: 900 },
      modelContextWindow: null,
    },
    1000,
  );
  assert.equal(task.context, undefined);
  assert.equal(task.cacheRate, undefined);
  assert.equal(task.speed, undefined);
  task.snapshot(
    {
      last: { inputTokens: 210, cachedInputTokens: 220, totalTokens: -4 },
      total: { totalTokens: 1000, outputTokens: 25 },
      modelContextWindow: 0,
    },
    2000,
  );
  assert.equal(task.cacheRate, undefined);
  assert.equal(task.context, undefined);
  assert.equal(task.speed, undefined);
  task.snapshot(snapshot(900, 20000), 2500);
  assert.equal(task.context, 100);
  task.snapshot({ last: {}, total: {} });
  assert.equal(task.context, 100);
});

test("equal thread and turn ids stay independent across accounts, approvals, plans and stale epochs", async () => {
  const a = account(),
    b = account("B");
  prepare(a);
  prepare(b);
  write = (p, key) =>
    accounts.get(key).receive({
      id: p.id,
      result:
        p.method === "turn/start" ? { turn: { id: "turn" } } : { data: [] },
    });
  await Promise.all([a.send(), b.send()]);
  a.usage.update({ primary: { usedPercent: 32 } }, true, true);
  tokens(a, "turn", snapshot());
  tokens(b, "turn", snapshot(340, 8400));
  notify(a, "turn/plan/updated", {
    turnId: "turn",
    plan: [
      { status: "completed", step: "read" },
      { status: "inProgress", step: "verify" },
      null,
      { status: "fake", step: "ignore" },
    ],
  });
  notify(a, "item/started", {
    turnId: "turn",
    item: { type: "commandExecution", command: "not part of the timeline" },
  });
  approval(b, 10);
  notify(a, "turn/plan/updated", { turnId: "stale", plan: [] });
  tokens(a, "stale", snapshot(900, 9800));
  tokens(a, "turn", snapshot(900, 9800), "other");
  await emit("codex", {
    key: a.key,
    epoch: "stale",
    msg: {
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread",
        turnId: "turn",
        tokenUsage: snapshot(900, 9800),
      },
    },
  });
  assert.equal(a.quota, 68);
  assert.equal(a.chat.task.context, 36);
  assert.equal(b.chat.task.context, 84);
  assert.deepEqual(
    a.chat.task.plan.map((p) => p.step),
    ["read", "verify"],
  );
  assert.deepEqual(b.chat.task.plan, []);
  assert.deepEqual(a.chat.task.recent, ["思考中", "执行命令"]);
  assert.equal(b.chat.task.recent.at(-1), "等待审批");
  assert.equal(a.approval.length, 0);
  notify(a, "turn/completed", {
    turn: { id: "turn", status: "completed", durationMs: 134000 },
  });
  assert.equal(a.chat.task.outcome, "completed");
  assert.equal(b.chat.task.outcome, undefined);
  assert.equal(b.approval.length, 1);
  await b.close();
  assert.equal(b.chat.task, undefined);
  assert.equal(a.chat.task.duration, 134000);
});

test("fresh turns, early start notifications and late usage use one clock and reset the plan per turn", async () => {
  const a = account();
  a.fresh("D:/src");
  a.chat.draft = "one";
  let id = "one";
  replyOn(a, (p) => {
    if (p.method === "thread/start") return setupThread("thread");
    if (p.method === "turn/start") {
      notify(a, "turn/started", { turn: { id } });
      notify(a, "turn/plan/updated", {
        turnId: id,
        plan: [{ step: id, status: "inProgress" }],
      });
      return { turn: { id } };
    }
    return { data: [] };
  });
  await a.send();
  notify(a, "turn/completed", {
    turn: { id, status: "completed", durationMs: 5000 },
  });
  tokens(a, id, snapshot(100));
  assert.equal(a.chat.task.speed, 20);
  assert.equal(a.chat.task.plan[0].step, "one");
  a.chat.draft = "two";
  id = "two";
  await a.send();
  tokens(a, "one", snapshot(8900));
  assert.equal(a.chat.task.usage, undefined);
  assert.deepEqual(a.chat.task.plan, [{ step: "two", status: "inProgress" }]);
  tokens(a, "two", snapshot(130));
  notify(a, "turn/completed", {
    turn: { id, status: "interrupted", durationMs: 2000 },
  });
  assert.equal(a.chat.task.speed, 15);
  assert.equal(a.chat.task.outcome, "interrupted");
  const old = a.chat;
  a.fresh("D:/second");
  tokens(a, "two", snapshot(140));
  assert.equal(old.task.speed, 20);
  assert.equal(a.chat.task, undefined);
});

test("usage and plan arriving before turn/start only bind to the acknowledged id", async () => {
  for (const id of ["expected", "other"]) {
    const a = account(id);
    prepare(a);
    replyOn(a, () => {
      tokens(a, id, snapshot());
      notify(a, "turn/plan/updated", {
        turnId: id,
        plan: [{ step: "read", status: "pending" }],
      });
      assert.equal(a.chat.task, undefined);
      return { turn: { id: "expected" } };
    });
    await a.send();
    assert.equal(a.chat.task.context, id === "expected" ? 36 : undefined);
    assert.equal(a.chat.task.plan.length, id === "expected" ? 1 : 0);
    assert.equal(a.chat.task.speed, undefined);
  }
});

test("forked and externally changed history never inherits the original output baseline", async () => {
  const a = account();
  prepare(a, "branch");
  const old = new TurnMonitor("old", 0, 0);
  old.snapshot(snapshot(100), 1000);
  old.finish("completed", 1000);
  a.chat.task = old;
  replyOn(a, (p) => {
    if (p.method === "thread/fork") return setupThread("copy");
    if (p.method === "turn/start") return { turn: { id: "new" } };
    if (p.method === "thread/read")
      return {
        thread: {
          id: "copy",
          cwd: "D:/src",
          turns: [
            {
              id: "external",
              status: "completed",
              durationMs: 3010,
              items: [],
            },
          ],
        },
      };
    return { data: [] };
  });
  await a.sendCopy("thread");
  assert.equal(a.cache.get("thread").task, old);
  assert.notEqual(a.chat.task, old);
  tokens(a, "new", snapshot(300), "copy");
  notify(a, "turn/completed", {
    threadId: "copy",
    turn: { id: "new", status: "completed", durationMs: 2000 },
  });
  assert.equal(a.chat.task.speed, undefined);
  assert.equal(a.chat.task.usage.total.outputTokens, 300);
  await a.open({ id: "copy" });
  assert.equal(a.chat.task.id, "external");
  assert.equal(a.chat.task.duration, 3010);
  assert.equal(a.chat.task.usage, undefined);
});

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
  assert.equal(a.chat.id, "t");
  a.fresh("D:/one");
  assert.equal(a.chat.id, "");
  assert.equal(a.unlistedDrafts[0].draft, "pending");
  assert.equal(a.unlistedDrafts[0].id, "t");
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
    if (cmd === "sign_in") {
      home = args.home;
      return "b@example.test";
    }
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
      "model/list": { data: [] },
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
  native = (cmd) => (cmd === "home_missing" ? false : "new@example.test");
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

test("cancel and retry keeps B even after the login service creates its folder", async () => {
  const b = account("b");
  b.ready = false;
  b.profile.home = "~/.codex-second";
  const homes = [];
  native = (cmd, args) => {
    if (cmd === "home_missing") return homes.length === 0;
    assert.equal(cmd, "sign_in");
    homes.push(args.home);
    if (homes.length === 1) throw Error("已取消登录");
    return "b@example.test";
  };
  const flow = new BrowserLogin();
  await assert.rejects(flow.run("初次尝试"), /取消/);
  assert.equal(b.profile.name, "b");
  assert.equal(await flow.run("重试后名称"), b);
  assert.equal(b.profile.name, "重试后名称");
  assert.deepEqual(homes, ["~/.codex-second", "~/.codex-second"]);
  assert.equal(accounts.size, 1);
});

test("wrong browser account cannot create a duplicate tab and the next try uses the same home", async () => {
  const a = account("a");
  a.email = "a@example.test";
  a.chat.draft = "stay";
  const flow = new BrowserLogin(),
    homes = [];
  native = (cmd, args) => {
    assert.equal(cmd, "sign_in");
    homes.push(args.home);
    return homes.length === 1 ? "A@example.test" : "other@example.test";
  };
  await assert.rejects(flow.run("work"), /其他标签/);
  assert.equal(accounts.size, 1);
  assert.equal(flow.active, false);
  const b = await flow.run("work");
  assert.equal(homes[0], homes[1]);
  assert.equal(b.email, "other@example.test");
  assert.equal(accounts.size, 2);
  assert.ok(a.ready);
  assert.equal(a.chat.draft, "stay");
});

test("a different identity during reauthorization keeps the original account offline", async () => {
  const a = account("a");
  a.ready = false;
  a.email = "old@example.test";
  a.chat.draft = "old text";
  native = () => "other@example.test";
  await assert.rejects(new BrowserLogin().run("a", a), /原账号/);
  assert.equal(a.email, "old@example.test");
  assert.equal(a.ready, false);
  assert.equal(a.chat.draft, "old text");
});

test("the connected account must match the email verified just after browser login", async () => {
  native = (cmd) => (cmd === "sign_in" ? "authorized@example.test" : true);
  const a = await new BrowserLogin().run("new");
  const methods = [];
  write = (p) => {
    methods.push(p.method);
    if (p.method !== "initialized")
      a.receive({
        id: p.id,
        result: { account: { type: "chatgpt", email: "changed@example.test" } },
      });
  };
  await a.connect();
  assert.equal(a.ready, false);
  assert.equal(a.needsLogin, true);
  assert.equal(a.email, "authorized@example.test");
  assert.deepEqual(methods, ["initialize", "initialized", "account/read"]);
});

test("quota details show actual periods and an independent personal cap", () => {
  const a = account();
  a.usage.update({
    primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: 80 },
    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 110 },
    individualLimit: { limit: "limited", remainingPercent: 32, resetsAt: 140 },
  });
  assert.deepEqual(a.usage.details, [
    { label: "5 小时", remaining: 85, resetsAt: 80 },
    { label: "每周", remaining: 60, resetsAt: 110 },
    { label: "个人限额", remaining: 32, resetsAt: 140 },
  ]);
  assert.equal(a.quota, 32);
  a.usage.update(
    {
      primary: { usedPercent: 10 },
      secondary: { usedPercent: 5 },
      individualLimit: { limit: "unlimited", remainingPercent: 0 },
    },
    true,
    true,
  );
  assert.deepEqual(
    a.usage.details.map((v) => v.label),
    ["5 小时", "每周"],
  );
  assert.equal(a.quota, 90);
});

test("quota recovery checks each connected account once at its own latest deadline", async () => {
  const a = account("a"),
    b = account("b"),
    offline = account("c");
  offline.ready = false;
  for (const v of accounts.values())
    v.usage.update({
      primary: { usedPercent: 100, resetsAt: 10 },
      secondary: { usedPercent: 100, resetsAt: 20 },
    });
  a.busy = true;
  a.turn = "keep-running";
  const calls = [];
  write = (p, key) => {
    assert.equal(p.method, "account/rateLimits/read");
    calls.push(key);
    accounts.get(key).receive({
      id: p.id,
      result: {
        rateLimits: {
          primary: { usedPercent: key === "b" ? 20 : 100, resetsAt: 20 },
          secondary: { usedPercent: key === "b" ? 30 : 100, resetsAt: 20 },
        },
      },
    });
  };
  const tick = (now) =>
    Promise.all([...accounts.values()].map((v) => v.checkQuotaReset(now)));
  await tick(21000);
  assert.deepEqual(calls, []);
  await tick(22000);
  await tick(60000);
  assert.deepEqual(calls, ["a", "b"]);
  assert.ok(a.quotaBlocked && !b.quotaBlocked && offline.quotaBlocked);
  assert.equal(a.turn, "keep-running");
});

test("drafting during generation never auto-sends or overwrites the next question", async () => {
  for (const end of ["completed", "failed", "interrupted", "disconnect"]) {
    const a = account(end);
    prepare(a, "first");
    const calls = [];
    write = (p) => {
      calls.push(p.method);
      a.receive({
        id: p.id,
        result:
          p.method === "turn/start" ? { turn: { id: "r" } } : { data: [] },
      });
    };
    const pending = a.send();
    assert.ok(!a.canCompose);
    await pending;
    assert.ok(a.canCompose);
    a.chat.draft = "  next question\n";
    await a.send();
    if (end === "disconnect") await a.close();
    else notify(a, "turn/completed", { turn: { id: "r", status: end } });
    assert.equal(a.chat.draft, "  next question\n");
    assert.equal(a.chat.messages[0].text, "first");
    if (end === "failed" || end === "disconnect")
      assert.ok(a.chat.messages[0].failure);
    assert.equal(calls.filter((m) => m === "turn/start").length, 1);
  }
});

test("a final result in turn/start does not leave the composer busy", async () => {
  const a = account();
  prepare(a);
  write = (p) =>
    a.receive({
      id: p.id,
      result:
        p.method === "turn/start"
          ? { turn: { id: "r", status: "completed" } }
          : { data: [] },
    });
  await a.send();
  assert.ok(a.canCompose && !a.busy && !a.turn);
});

test("a stale turn completion during thread resume does not unlock the composer", async () => {
  const a = account();
  prepare(a, "resume");
  a.chat.attached = false;
  write = (p) => {
    if (p.method === "thread/resume") {
      notify(a, "turn/completed", { turn: { id: "old", status: "completed" } });
      assert.equal(a.busy, true);
      a.receive({
        id: p.id,
        result: {
          thread: { id: "thread" },
          cwd: "D:/src",
          sandbox: { type: "readOnly" },
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
        },
      });
    } else a.receive({ id: p.id, result: { turn: { id: "new" } } });
  };
  await a.send();
  assert.equal(a.turn, "new");
  assert.equal(a.busy, true);
});

test("history can confirm that a task with unknown state finished successfully", async () => {
  const a = account();
  prepare(a, "first");
  write = (p) => a.receive({ id: p.id, result: { turn: { id: "r" } } });
  await a.send();
  await a.close();
  a.ready = true;
  a.epoch = "new";
  write = (p) =>
    a.receive({
      id: p.id,
      result: {
        thread: {
          id: "thread",
          cwd: "D:/src",
          turns: [
            {
              id: "r",
              status: "completed",
              items: [
                {
                  type: "userMessage",
                  content: [{ type: "text", text: "first" }],
                },
              ],
            },
          ],
        },
      },
    });
  await a.open({ id: "thread" });
  assert.equal(a.chat.messages[0].failure, undefined);
  assert.ok(!a.chat.failures.has("r"));
  assert.equal(a.chat.draft, "first");
});

const sampleModel = (id) => ({
  id: "display-" + id,
  model: id,
  displayName: "Model " + id,
  hidden: false,
  defaultReasoningEffort: "low",
  supportedReasoningEfforts: [
    { reasoningEffort: "low" },
    { reasoningEffort: "high" },
  ],
});
function setupThread(id, overrides = {}) {
  return {
    thread: { id, cwd: "D:/src", status: { type: "idle" }, turns: [] },
    cwd: "D:/src",
    sandbox: { type: "readOnly" },
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    ...overrides,
  };
}
function replyOn(a, fn) {
  const calls = [];
  write = (p, key) => {
    calls.push(p);
    const result = fn(p, key);
    if (result) a.receive({ id: p.id, result });
  };
  return calls;
}

test("on reconnect the visible model list is paged and scoped to the signed-in account", async () => {
  const a = account(),
    b = account("B"),
    queries = [];
  write = (p, key) => {
    queries.push([key, p.method, p.params]);
    const data = p.params.cursor
      ? [sampleModel("A2"), sampleModel("A")]
      : [
          sampleModel(key),
          { ...sampleModel("hidden"), hidden: true },
          { model: "" },
        ];
    accounts.get(key).receive({
      id: p.id,
      result: {
        data,
        nextCursor: key === "A" && !p.params.cursor ? "next" : null,
      },
    });
  };
  await Promise.all([a.refreshModels(), b.refreshModels()]);
  assert.deepEqual(
    a.models.map((m) => m.id),
    ["A", "A2"],
  );
  assert.deepEqual(
    b.models.map((m) => m.id),
    ["B"],
  );
  assert.ok(
    queries.every(
      ([, method, params]) =>
        method === "model/list" && params.includeHidden === false,
    ),
  );
  a.selectModel("A2");
  assert.equal(a.chat.effort, "low");
  a.selectEffort("high");
  a.selectEffort("imaginary");
  b.selectModel("A2");
  assert.equal(b.chat.model, "");
  a.fresh("D:/src", true);
  assert.equal(a.chat.model, "A2");
  assert.equal(a.chat.effort, "high");
});

test("thread setup and each turn use actual model slugs, allowing switches on one ID", async () => {
  const a = account();
  const calls = replyOn(
    a,
    (p) =>
      ({
        "model/list": { data: [sampleModel("first"), sampleModel("next")] },
        "thread/start": setupThread("thread"),
        "turn/start": {
          turn: { id: p.params.model === "next" ? "running-2" : "running" },
        },
        "thread/list": { data: [] },
      })[p.method],
  );
  await a.refreshModels();
  a.selectModel("first");
  a.selectEffort("high");
  a.fresh("D:/src", true);
  a.chat.draft = "hello";
  await a.send();
  a.selectModel("next");
  assert.equal(a.chat.model, "first");
  notify(a, "turn/completed", { turn: { id: "running", status: "completed" } });
  a.selectModel("next");
  a.chat.draft = "second";
  await a.send();
  assert.equal(a.turn, "running-2");
  assert.equal(calls.filter((p) => p.method === "thread/start").length, 1);
  assert.equal(
    calls.find((p) => p.method === "thread/start").params.model,
    "first",
  );
  assert.deepEqual(
    calls
      .filter((p) => p.method === "turn/start")
      .map((p) => [p.params.threadId, p.params.model, p.params.effort]),
    [
      ["thread", "first", "high"],
      ["thread", "next", "low"],
    ],
  );
});

test("an unavailable selection blocks submission until explicitly changed", async () => {
  const a = account();
  prepare(a, "keep");
  let data = [sampleModel("original")];
  const calls = replyOn(a, (p) =>
    p.method === "model/list" ? { data } : { turn: { id: "t" } },
  );
  await a.refreshModels();
  a.selectModel("original");
  data = [sampleModel("other")];
  await a.refreshModels();
  await a.send();
  assert.ok(a.sendBlocked && a.modelUnavailable);
  assert.equal(a.chat.draft, "keep");
  a.selectModel("");
  await a.send();
  assert.deepEqual(
    calls.map((p) => p.method),
    ["model/list", "model/list", "turn/start"],
  );
  assert.deepEqual(calls.at(-1).params, {
    threadId: "thread",
    input: [{ type: "text", text: "keep" }],
  });
});

test("catalog failure is recoverable, and late responses do not populate a disconnected account", async () => {
  const a = account();
  write = () => {
    throw Error("offline");
  };
  await a.refreshModels();
  assert.ok(a.modelsError && a.ready && !a.modelsLoading);
  replyOn(a, () => ({ data: [sampleModel("ok")] }));
  await a.refreshModels();
  assert.equal(a.modelsError, "");
  const read = a.refreshModels();
  await a.close();
  await read;
  assert.deepEqual(a.models, []);
});

test("a list refresh with missing fork metadata preserves the actual parent on direct continuation", async () => {
  const a = account();
  const row = {
    cwd: "D:/personal",
    name: "推荐轻量虚拟机方案",
    updatedAt: 100,
  };
  const list = () => [
    { ...row, id: "child", forkedFromId: null },
    { ...row, id: "parent", forkedFromId: null },
  ];
  const calls = replyOn(a, (p) => {
    if (p.method === "thread/list") return { data: list() };
    if (p.method === "thread/read")
      return {
        thread: {
          ...row,
          id: p.params.threadId,
          forkedFromId: p.params.threadId === "child" ? "parent" : null,
          turns: [],
        },
      };
    if (p.method === "thread/resume")
      return setupThread("child", {
        cwd: row.cwd,
        thread: { ...row, id: "child" },
      });
    if (p.method === "turn/start") return { turn: { id: "turn" } };
    throw Error(p.method);
  });
  await a.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(title(a.list[0]), "副本 · " + row.name);
  assert.equal(title(a.list[1]), row.name);
  await a.open(a.list[0]);
  a.chat.draft = "继续";
  await a.send();
  notify(a, "turn/completed", {
    threadId: "child",
    turn: { id: "turn", status: "completed" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(a.list.length, 2);
  assert.equal(a.list[0].forkedFromId, "parent");
  assert.deepEqual([...a.chat.lastSend.seen], ["child", "parent"]);
  assert.equal(a.chat.lastSend.turnId, "turn");
  assert.deepEqual(
    calls
      .filter((p) => p.method === "thread/read" && !p.params.includeTurns)
      .map((p) => p.params.threadId),
    ["child", "parent"],
  );
  assert.deepEqual(
    calls
      .filter((p) =>
        ["thread/start", "thread/fork", "thread/resume", "turn/start"].includes(
          p.method,
        ),
      )
      .map((p) => [p.method, p.params.threadId]),
    [
      ["thread/resume", "child"],
      ["turn/start", "child"],
    ],
  );
});

test("unrelated titles stay independent and mismatched metadata is ignored", async () => {
  const a = account();
  const calls = replyOn(a, (p) =>
    p.method === "thread/list"
      ? {
          data: ["x", "y", "z"].map((id, i) => ({
            id,
            cwd: i === 2 ? "D:/other" : "D:/personal",
            name: "same",
          })),
        }
      : { thread: { id: "wrong", forkedFromId: "x" } },
  );
  await a.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(a.list.map(title), ["same", "same", "same"]);
  assert.deepEqual(
    calls.slice(1).map((p) => p.params.threadId),
    ["x", "y"],
  );
});

test("trace links actual resume, turn, completion and refreshed related IDs without message content", async () => {
  const a = account();
  const entry = {
    id: "original",
    cwd: "D:/src",
    name: "secret title",
    createdAt: 123,
    updatedAt: 234,
  };
  a.list = [entry];
  const calls = replyOn(
    a,
    (p) =>
      ({
        "thread/read": {
          thread: { ...entry, id: p.params.threadId, turns: [] },
        },
        "thread/resume": setupThread("original"),
        "turn/start": { turn: { id: "turn-1" } },
        "thread/list": {
          data: [entry, { ...entry, id: "new-id", forkedFromId: "original" }],
        },
      })[p.method],
  );
  await a.open(entry);
  a.chat.draft = "private message";
  await a.send();
  notify(a, "turn/completed", {
    threadId: "original",
    turn: { id: "turn-1", status: "completed" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const dump = a.trace.export();
  assert.doesNotMatch(dump, /secret title|private message|D:\/src|\.test-A/);
  const rows = JSON.parse(dump).events;
  assert.deepEqual(
    rows.filter((r) => r.event === "request").map((r) => [r.request, r.method]),
    calls.map((p) => [p.id, p.method]),
  );
  const before = rows.find((r) => r.event === "before");
  const after = rows.find((r) => r.event === "after");
  assert.equal(before.beforeId, "original");
  assert.equal(after.afterId, "original");
  assert.equal(after.trace, before.trace);
  assert.equal(after.turnId, "turn-1");
  assert.deepEqual(
    rows.filter((r) => r.event === "after_related").map((r) => r.threadId),
    ["original", "new-id"],
  );
  assert.equal(
    rows.find((r) => r.event === "after_related" && r.threadId === "new-id")
      .forkedFromId,
    "original",
  );
});

test("attached send logs turn/start alone, including safe error data and disconnects", async () => {
  const a = account();
  prepare(a, "sensitive prompt");
  write = (p) =>
    a.receive({
      id: p.id,
      error: { code: -32123, message: "sensitive error with token" },
    });
  await a.send();
  const first = JSON.parse(a.trace.export()).events;
  assert.deepEqual(
    first.filter((r) => r.event === "request").map((r) => r.method),
    ["turn/start"],
  );
  assert.equal(first.find((r) => r.event === "rpc_failed").code, -32123);
  write = (p) => a.receive({ id: p.id, result: { turn: { id: "active" } } });
  await a.send();
  await a.close();
  const dump = a.trace.export();
  assert.doesNotMatch(dump, /sensitive|token/);
  assert.equal(JSON.parse(dump).events.at(-1).event, "disconnected");
});

test("log persists per profile, is bounded and clearable, and handles storage failures", async () => {
  const { SessionTrace } = await import("../src/trace.ts");
  const store = new Map();
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k) => store.get(k),
        setItem: (k, v) => store.set(k, v),
        removeItem: (k) => store.delete(k),
      },
    });
    const a = new SessionTrace("a");
    for (let i = 0; i < 505; i++) a.record("before", { beforeId: "a-" + i });
    const restored = new SessionTrace("a");
    assert.equal(restored.count, 500);
    assert.equal(JSON.parse(restored.export()).events[0].beforeId, "a-5");
    assert.equal(new SessionTrace("b").count, 0);
    restored.clear();
    assert.equal(new SessionTrace("a").count, 0);
    localStorage.setItem = () => {
      throw Error("full");
    };
    restored.record("before", {
      beforeId: "safe",
      threadId: "D:/private",
      status: "email@example.com",
      prompt: "private",
    });
    assert.equal(restored.volatile, true);
    assert.equal(restored.count, 1);
    assert.doesNotMatch(restored.export(), /private|email/);
  } finally {
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else delete globalThis.localStorage;
  }
});

test("opening a historical chat after restart resumes its exact id without a duplicate", async () => {
  for (let round = 0; round < 2; round++) {
    const a = account();
    const entry = { id: "old", name: "查看聊天并确认腾讯文档", cwd: "D:/src" };
    const calls = replyOn(
      a,
      (p) =>
        ({
          "thread/read": {
            thread: {
              ...entry,
              model: "existing",
              reasoningEffort: "medium",
              turns: [],
            },
          },
          "model/list": { data: [sampleModel("override")] },
          "thread/resume": setupThread("old"),
          "turn/start": { turn: { id: "turn" } },
        })[p.method],
    );
    await a.open(entry);
    assert.equal(a.chat.savedModel, "existing");
    if (round) {
      await a.refreshModels();
      a.selectModel("override");
    }
    a.chat.draft = "continue";
    await a.send();
    assert.deepEqual(
      calls.filter((p) => p.method !== "model/list").map((p) => p.method),
      ["thread/read", "thread/resume", "turn/start"],
    );
    for (const p of calls.slice(-2)) {
      assert.equal(p.params.threadId, "old");
      assert.equal(p.params.model, round ? "override" : undefined);
    }
    assert.equal(a.chat.id, "old");
    assert.equal(a.chat.lastSend.original, a.chat.lastSend.target);
  }
});

test("a refused, busy, or mismatched resume never falls back to forking", async () => {
  for (const result of [
    null,
    setupThread("other"),
    setupThread("thread", { cwd: "D:/else" }),
    setupThread("thread", {
      thread: { id: "thread", status: { type: "active" } },
    }),
  ]) {
    const a = account();
    prepare(a, "recover");
    a.chat.attached = false;
    const calls = replyOn(a, () => {
      if (!result) throw Error("busy");
      return result;
    });
    await a.send();
    assert.deepEqual(
      calls.map((p) => p.method),
      ["thread/resume"],
    );
    assert.equal(a.chat.id, "thread");
    assert.ok(a.chat.sendError && !a.busy);
    assert.equal(a.chat.draft, "recover");
  }
});

test("choosing the same Windows project keeps history and draft; New Chat remains explicit", async () => {
  const a = account();
  prepare(a, "keep");
  const chat = a.chat;
  a.fresh("d:\\SRC\\", true);
  assert.equal(a.chat, chat);
  assert.equal(a.chat.draft, "keep");
  const calls = replyOn(a, () => ({ turn: { id: "same" } }));
  await a.send();
  assert.deepEqual(
    calls.map((p) => p.method),
    ["turn/start"],
  );
  assert.equal(calls[0].params.threadId, "thread");
  notify(a, "turn/completed", { turn: { id: "same", status: "completed" } });
  a.fresh("D:/src");
  assert.equal(a.chat.id, "");
});

test("failed copy requests cannot change a normal retry to thread/fork", async () => {
  const a = account();
  prepare(a, "retry");
  const calls = replyOn(a, (p) => {
    if (p.method === "thread/fork") throw Error("copy not available");
    if (p.method === "thread/resume") return setupThread("thread");
    return { turn: { id: "next" } };
  });
  await a.sendCopy("another");
  assert.equal(calls.length, 0);
  await a.sendCopy("thread");
  assert.equal(a.chat.draft, "retry");
  await a.send();
  assert.deepEqual(
    calls.map((p) => p.method),
    ["thread/fork", "thread/resume", "turn/start"],
  );
  assert.equal(calls.at(-1).params.threadId, "thread");
});

test("missing id with loaded messages never creates another record", async () => {
  const a = account();
  prepare(a);
  a.chat.id = "";
  a.chat.attached = false;
  a.chat.messages = [{ role: "assistant", text: "history" }];
  const calls = replyOn(a, () => ({}));
  await a.send();
  assert.equal(calls.length, 0);
  assert.match(a.chat.sendError, /缺少标识/);
});

test("choosing a copy forks once even on an attached chat and preserves the original", async () => {
  const a = account();
  prepare(a, "new branch");
  const calls = replyOn(a, (p) =>
    p.method === "thread/fork" ? setupThread("copy") : { turn: { id: "turn" } },
  );
  await a.sendCopy("thread");
  assert.deepEqual(
    calls.map((p) => p.method),
    ["thread/fork", "turn/start"],
  );
  assert.equal(calls[0].params.threadId, "thread");
  assert.equal(calls[1].params.threadId, "copy");
  assert.equal(a.chat.lastSend.method, "thread/fork");
  assert.equal(a.cache.get("thread").id, "thread");
  assert.equal(a.cache.get("thread").messages.length, 0);
  assert.equal(title({ name: "同名" }), "同名");
  assert.equal(title({ name: "同名", forkedFromId: "thread" }), "副本 · 同名");
});

test("a quota interruption after an explicit fork never duplicates that copy on retry", async () => {
  const a = account();
  prepare(a, "later");
  const calls = replyOn(a, (p) => {
    if (p.method === "thread/fork") {
      a.usage.exhaust();
      return setupThread("copy");
    }
    if (p.method === "thread/resume") return setupThread("copy");
    return { turn: { id: "turn" } };
  });
  await a.sendCopy("thread");
  assert.equal(a.chat.id, "copy");
  assert.equal(a.chat.draft, "later");
  assert.equal(a.chat.draft, "later");
  a.usage.update({ primary: { usedPercent: 50 } }, true, true);
  await a.send();
  assert.deepEqual(
    calls.map((p) => p.method),
    ["thread/fork", "thread/resume", "turn/start"],
  );
});

test("native launch carries only the live account handle and thread, never prompt or credentials", async () => {
  const b = account("b");
  prepare(b, "private");
  b.chat.writable = true;
  const calls = [];
  native = (cmd, args) => {
    calls.push({ cmd, args });
  };
  await b.openNative();
  assert.deepEqual(calls, [
    {
      cmd: "open_native",
      args: { key: "b", epoch: "epoch-b", threadId: "thread" },
    },
  ]);
  assert.equal(b.chat.draft, "private");
  assert.ok(!b.chat.writable && !b.chat.attached);
  b.busy = true;
  b.turn = "run";
  await b.openNative();
  assert.equal(calls[1].args.threadId, null);
  assert.equal(b.turn, "run");
  b.ready = false;
  await b.openNative();
  assert.equal(calls.length, 2);
});

function mockLive(a, identity = "a@example.test") {
  a.email = "a@example.test";
  const events = [];
  native = (cmd, args) => {
    events.push([cmd, args]);
    return true;
  };
  write = (p) => {
    events.push([p.method, p.params]);
    if (p.method === "initialized") return;
    const result = {
      initialize: {},
      "account/read": { account: { type: "chatgpt", email: identity } },
      "account/rateLimits/read": {
        rateLimits: { primary: { usedPercent: 40 } },
      },
      "thread/start": setupThread("thread"),
      "thread/resume": setupThread("thread", {
        sandbox: {
          type:
            p.params.sandbox === "workspace-write"
              ? "workspaceWrite"
              : "readOnly",
        },
      }),
      "windowsSandbox/readiness": { status: "ready" },
      "turn/start": {
        turn: { id: "run-" + events.length, status: "completed" },
      },
      "thread/list": { data: [] },
    }[p.method];
    a.receive({ id: p.id, result });
  };
  a.fresh("D:/src");
  a.chat.draft = "first";
  return events;
}

test("native handoff releases only the idle writer and rechecks the same identity first", async () => {
  const a = account("a"),
    b = account("b");
  b.busy = true;
  b.turn = "long";
  const events = mockLive(a);
  await a.send();
  const first = a.epoch;
  a.chat.draft = "next";
  await a.openNative();
  const cmds = events.map((e) => e[0]);
  assert.ok(
    cmds.indexOf("disconnect") > 0 &&
      cmds.indexOf("connect") > cmds.indexOf("disconnect"),
  );
  assert.ok(cmds.indexOf("open_native") > cmds.indexOf("account/read"));
  assert.notEqual(a.epoch, first);
  assert.equal(a.chat.draft, "next");
  assert.ok(b.ready && b.busy && b.turn === "long");
  assert.equal(events.filter((e) => e[0] === "turn/start").length, 1);
});

test("a different identity after releasing the writer blocks native launch", async () => {
  const a = account("a");
  const events = mockLive(a, "other@example.test");
  await a.send();
  a.chat.draft = "keep";
  await a.openNative();
  assert.ok(!a.ready && a.identityConflict);
  assert.ok(!events.some((e) => e[0] === "open_native"));
  assert.equal(a.chat.draft, "keep");
});

test("switching permission reopens a loaded session under verified settings without duplicating it", async () => {
  const a = account("a"),
    events = mockLive(a);
  await a.send();
  for (const write of [true, false]) {
    a.chat.attached = false;
    a.chat.writable = write;
    a.chat.draft = "more";
    await a.send();
    assert.equal(a.chat.id, "thread");
    assert.equal(a.chat.sendError, "");
    assert.ok(!a.busy && !a.chat.pendingCheck);
  }
  assert.deepEqual(
    events.filter((e) => e[0] === "thread/resume").map((e) => e[1].sandbox),
    ["workspace-write", "read-only"],
  );
  assert.equal(events.filter((e) => e[0] === "thread/start").length, 1);
  assert.equal(events.filter((e) => e[0] === "turn/start").length, 3);
});

test("missing sandbox setup prevents a write request before any history is created", async () => {
  for (const status of ["notConfigured", "updateRequired"]) {
    const a = account();
    a.fresh("D:/src");
    a.chat.writable = true;
    a.chat.draft = "private";
    const calls = replyOn(a, () => ({ status }));
    await a.send();
    assert.deepEqual(
      calls.map((p) => p.method),
      ["windowsSandbox/readiness"],
    );
    assert.equal(a.chat.draft, "private");
    assert.match(a.chat.sendError, /Windows 沙箱/);
    assert.equal(a.chat.id, "");
  }
});

test("the returned sandbox is checked even if readiness was positive", async () => {
  const a = account();
  a.fresh("D:/src");
  a.chat.writable = true;
  a.chat.draft = "private";
  const calls = replyOn(a, (p) =>
    p.method === "windowsSandbox/readiness"
      ? { status: "ready" }
      : setupThread("new"),
  );
  await a.send();
  assert.equal(calls.length, 2);
  assert.equal(a.chat.id, "");
  assert.match(a.chat.sendError, /只读权限/);
  assert.equal(a.chat.draft, "private");
});

test("another client's writer lock keeps the original ID and draft with an actionable warning", async () => {
  const a = account();
  prepare(a, "pending");
  a.chat.attached = false;
  const calls = replyOn(a, () => {
    throw Error("thread test already has an active writer");
  });
  await a.send();
  assert.equal(calls.length, 1);
  assert.equal(a.chat.id, "thread");
  assert.match(a.chat.sendError, /另一个窗口/);
  assert.equal(a.chat.draft, "pending");
});
test("failed history selection blocks both new and attached sends, including copies, until retry", async () => {
  for (const attached of [false, true]) {
    const a = account();
    a.fresh("D:/one");
    if (attached) prepare(a);
    const old = a.chat;
    old.draft = "keep";
    const target = { id: "wanted", cwd: "D:/one", name: "wanted" };
    const calls = [];
    write = (p) => {
      calls.push(p.method);
      a.receive({ id: p.id, error: { message: "network" } });
    };
    await a.open(target);
    a.error = "";
    assert.equal(a.canCompose, false);
    assert.equal(a.sendBlocked, true);
    a.fresh("D:/else", true);
    await a.send();
    await a.sendCopy(old.id);
    await a.openNative();
    assert.deepEqual(calls, ["thread/read"]);
    assert.equal(old.draft, "keep");
    assert.equal(a.chat, old);
    write = (p) =>
      a.receive({
        id: p.id,
        result: { thread: { id: "wanted", cwd: target.cwd, turns: [] } },
      });
    await a.open(a.failedOpen);
    assert.equal(a.chat.id, "wanted");
    assert.ok(!a.failedOpen && a.canCompose);
  }
});

test("explicit new chat releases a failed-open guard only for that account", async () => {
  const a = account(),
    b = account("b");
  write = (p) => a.receive({ id: p.id, result: { thread: { id: "wrong" } } });
  await a.open({ id: "wanted" });
  assert.ok(a.sendBlocked && !b.sendBlocked);
  a.fresh("D:/explicit");
  assert.equal(a.sendBlocked, false);
});

test("old usage read keeps newer window percentages and fills other windows", async () => {
  const a = account();
  let id;
  write = (p) => {
    id = p.id;
  };
  const read = a.refreshQuota();
  for (const usedPercent of [30, 95])
    notify(a, "account/rateLimits/updated", {
      rateLimits: { primary: { usedPercent } },
    });
  a.receive({
    id,
    result: {
      rateLimits: {
        primary: { usedPercent: 10 },
        secondary: { usedPercent: 20 },
      },
    },
  });
  await read;
  assert.equal(a.quota, 5);
  assert.deepEqual(
    a.usage.details.map((x) => x.remaining),
    [5, 80],
  );
});

test("concurrent refresh requests coalesce into one fresh first page even after errors", async () => {
  for (const failed of [false, true]) {
    const a = account();
    const calls = [];
    write = (p) => {
      calls.push(p);
    };
    a.cursor = "next";
    const first = a.refresh(true);
    await a.refresh();
    await a.refresh();
    assert.equal(calls.length, 1);
    a.receive({
      id: calls[0].id,
      ...(failed
        ? { error: { message: "timeout" } }
        : { result: { data: [] } }),
    });
    await first;
    assert.equal(calls.length, 2);
    assert.ok(!calls[1].params.cursor);
    a.receive({
      id: calls[1].id,
      result: { data: [{ id: "latest", cwd: "D:/one" }] },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(a.list[0].id, "latest");
    assert.ok(!a.loading);
  }
});

test("profile recovery validates records, preserves damaged input and uses a backup", async () => {
  const { loadProfiles, storeProfiles, defaults } =
    await import("../src/profiles.ts");
  const map = new Map();
  const storage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
  };
  assert.equal(loadProfiles(storage).warning, "");
  const rows = defaults();
  rows[0].name = "work";
  storeProfiles(storage, rows);
  for (const invalid of [
    "[",
    "[]",
    "null",
    JSON.stringify([rows[0], rows[0]]),
    JSON.stringify([{ ...rows[0], ownerHash: "bad" }]),
  ]) {
    map.set("hubProfiles", invalid);
    const loaded = loadProfiles(storage);
    assert.ok(loaded.warning);
    assert.deepEqual(loaded.rows, rows);
    storeProfiles(storage, loaded.rows);
    assert.equal(map.get("hubProfilesDamaged"), invalid);
  }
});

test("a restarted profile rejects a changed login before loading history", async () => {
  const { ownerHash } = await import("../src/profiles.ts");
  const a = account();
  a.ready = false;
  a.profile.ownerHash = await ownerHash(a.profile, "A@example.test");
  assert.equal(
    await ownerHash(a.profile, "a@example.test"),
    a.profile.ownerHash,
  );
  const calls = [];
  write = (p) => {
    calls.push(p.method);
    if (p.id !== undefined)
      a.receive({
        id: p.id,
        result:
          p.method === "account/read"
            ? { account: { type: "chatgpt", email: "other@example.test" } }
            : {},
      });
  };
  assert.equal(await a.connect(), false);
  assert.ok(a.identityConflict && !a.ready);
  assert.ok(!calls.includes("thread/list"));
});

test("idle cleanup evicts surplus empty chats without losing drafts or current chat", () => {
  const a = account();
  a.fresh("D:/draft");
  const draft = a.chat;
  draft.draft = "save";
  for (let i = 0; i < 70; i++) a.fresh("D:/" + i);
  const active = a.chat;
  a.releaseIdle();
  assert.equal(a.cache.size, 32);
  assert.ok([...a.cache.values()].includes(draft));
  assert.ok([...a.cache.values()].includes(active));
});
test("disconnect during a pending history read keeps the old draft locked on reconnect", async () => {
  const a = account();
  a.fresh("D:/one");
  a.chat.draft = "keep";
  write = () => {};
  const pending = a.open({ id: "wanted", cwd: "D:/one" });
  await a.close();
  await pending;
  a.ready = true;
  a.epoch = "second";
  assert.ok(a.sendBlocked && !a.canCompose);
  assert.equal(a.failedOpen.id, "wanted");
  assert.equal(a.chat.draft, "keep");
});
test("history clicks during native launch cannot silently redirect a send", async () => {
  const a = account();
  a.fresh("D:/one");
  a.chat.draft = "keep";
  let release;
  native = () => new Promise((ok) => (release = ok));
  const pending = a.openNative();
  const calls = replyOn(a, () => ({}));
  await a.open({ id: "target", cwd: "D:/two" });
  release();
  await pending;
  await a.send();
  assert.ok(a.sendBlocked);
  assert.equal(a.failedOpen.id, "target");
  assert.equal(a.chat.draft, "keep");
  assert.equal(calls.length, 0);
});

test("partial quota updates retain restrictive windows and cap until a complete read", () => {
  const a = account();
  a.usage.update(
    {
      primary: { usedPercent: 25 },
      secondary: { usedPercent: 98, windowDurationMins: 10080, resetsAt: 200 },
      individualLimit: { limit: "limited", remainingPercent: 10 },
    },
    true,
    true,
  );
  notify(a, "account/rateLimits/updated", {
    rateLimits: { primary: { usedPercent: 26 } },
  });
  assert.equal(a.quota, 2);
  assert.equal(a.usage.details.length, 3);
  notify(a, "account/rateLimits/updated", {
    rateLimits: { secondary: { usedPercent: 15 } },
  });
  assert.equal(a.usage.details[1].resetsAt, 200);
  assert.equal(a.quota, 10);
});

test("empty read plus positive event cannot recover an exhausted account", async () => {
  for (const result of [
    {},
    { rateLimits: {} },
    { ordinaryUsageAllowed: true },
  ]) {
    const a = account();
    a.usage.exhaust();
    write = (p) => {
      notify(a, "account/rateLimits/updated", {
        rateLimits: { primary: { usedPercent: 15 } },
      });
      a.receive({ id: p.id, result });
    };
    await a.refreshQuota();
    assert.ok(a.quotaBlocked && !a.recovered && a.quotaError);
    assert.equal(a.lastQuotaSuccess, 0);
  }
});

test("a queued refresh updates first page without losing older IDs or rewinding cursor", async () => {
  const a = account();
  a.list = [{ id: "one" }];
  a.cursor = "two";
  let p;
  write = (req) => {
    p = req;
  };
  const load = a.refresh(true);
  await a.refresh();
  a.receive({
    id: p.id,
    result: { data: [{ id: "two" }], nextCursor: "three" },
  });
  await load;
  a.receive({
    id: p.id,
    result: {
      data: [{ id: "new" }, { id: "one", name: "fresh" }],
      nextCursor: "two",
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(p.params.cursor, "two");
  a.receive({
    id: p.id,
    result: { data: [{ id: "two" }], nextCursor: "three" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    a.list.map((t) => t.id),
    ["new", "one", "two"],
  );
  assert.equal(a.list[1].name, "fresh");
  assert.equal(a.cursor, "three");
});

async function expireSubmission(a, thread, before) {
  prepare(a, "once");
  if (before) {
    a.applyHistory(
      { id: "thread", cwd: "D:/src" },
      { id: "thread", cwd: "D:/src", turns: before },
    );
    a.chat.attached = true;
  }
  const calls = replyOn(a, (p) =>
    p.method === "thread/read"
      ? { thread }
      : p.method === "thread/list"
        ? { data: [] }
        : undefined,
  );
  const timer = window.setTimeout;
  let expire;
  try {
    window.setTimeout = (fn, ms) => {
      expire = fn;
      return 0;
    };
    const pending = a.send();
    window.setTimeout = timer;
    expire();
    await pending;
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    window.setTimeout = timer;
  }
  return calls;
}

test("a late start notification stays tentative until its RPC reply reattaches the exact turn", async () => {
  for (const event of [true, false]) {
    const a = account();
    const history = {
      id: "thread",
      cwd: "D:/src",
      status: { type: "active" },
      turns: [],
    };
    const calls = await expireSubmission(a, history, []);
    assert.ok(a.sendBlocked && a.busy && !a.chat.pendingCheck.idle);
    await a.reviewSubmission();
    await a.send();
    const turn = { id: "late", status: "inProgress" };
    if (event) {
      history.turns = [
        {
          ...turn,
          items: [
            { type: "userMessage", content: [{ type: "text", text: "once" }] },
          ],
        },
      ];
      notify(a, "turn/started", { turn });
      assert.equal(a.turn, "");
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(a.chat.pendingCheck.candidate, "late");
      assert.equal(a.turn, "");
      assert.ok(a.sendBlocked);
      await a.stop();
    }
    a.receive({ id: calls[0].id, result: { turn } });
    assert.equal(a.turn, "late");
    assert.ok(!a.chat.pendingCheck);
    await a.send();
    assert.deepEqual(
      calls.map((p) => p.method),
      ["turn/start", "thread/read", ...(event ? ["thread/read"] : [])],
    );
    notify(a, "turn/completed", { turn: { id: "late", status: "completed" } });
    assert.ok(!a.busy);
  }
});

test("timeout needs confirmed idle history and a manual decision before editing", async () => {
  const a = account();
  const history = {
    id: "thread",
    cwd: "D:/src",
    turns: [],
    status: { type: "idle" },
  };
  const calls = await expireSubmission(a, history);
  assert.ok(a.chat.pendingCheck.idle && !a.canCompose);
  await a.send();
  await a.reviewSubmission();
  assert.ok(!a.busy && !a.sendBlocked);
  assert.equal(a.chat.draft, "once");
  assert.equal(calls.filter((p) => p.method === "turn/start").length, 1);
});

test("unknown or mismatched history after timeout never unlocks resending", async () => {
  const a = account();
  await expireSubmission(a, { id: "other", turns: [] });
  await a.reviewSubmission();
  assert.ok(a.sendBlocked);
  await a.close();
  assert.ok(a.chat.pendingCheck && !a.chat.pendingCheck.idle);
});

test("idle cleanup evicts completed used sessions but keeps unsent drafts", () => {
  const a = account();
  for (let i = 0; i < 60; i++) {
    a.fresh("D:/" + i);
    a.chat.lastSend = { target: String(i) };
    a.chat.attached = true;
    a.chat.task = new TurnMonitor("task" + i, 1);
    a.chat.task.finish("completed", 5);
    if (i === 0) a.chat.draft = "keep";
  }
  a.releaseIdle();
  assert.equal(a.cache.size, 32);
  assert.ok([...a.cache.values()].some((c) => c.draft === "keep"));
});
test("disconnect after acceptance requires the original turn, then removes only the completed prompt", async () => {
  for (const next of ["", "next draft", "original"]) {
    const a = account();
    prepare(a, "original");
    replyOn(a, () => ({ turn: { id: "sent", status: "inProgress" } }));
    await a.send();
    a.chat.draft = next;
    await a.close("offline");
    a.epoch = "new";
    a.ready = true;
    assert.equal(a.chat.pendingCheck.turnId, "sent");
    const thread = {
      id: "thread",
      cwd: "D:/src",
      status: { type: "idle" },
      turns: [{ id: "other", status: "completed", items: [] }],
    };
    const calls = replyOn(a, (p) =>
      p.method === "thread/read" ? { thread } : { data: [] },
    );
    await a.send();
    await a.checkSubmission();
    assert.equal(a.chat.pendingCheck.idle, false);
    thread.turns.unshift({ id: "sent", status: "completed", items: [] });
    await a.checkSubmission();
    assert.ok(a.chat.pendingCheck.idle);
    await a.reviewSubmission();
    assert.equal(a.chat.draft, next);
    assert.ok(!a.sendBlocked && !a.busy);
    assert.ok(calls.every((p) => p.method !== "turn/start"));
  }
});

test("review must not unlock when final read is active, stale, missing or failed", async () => {
  for (const result of [
    { id: "thread", cwd: "D:/src", turns: [], status: { type: "active" } },
    { id: "wrong", cwd: "D:/src", turns: [], status: { type: "idle" } },
    { id: "thread", cwd: "D:/src", turns: [] },
    { id: "thread", turns: [], status: { type: "idle" } },
    null,
  ]) {
    const a = account();
    await expireSubmission(a, {
      id: "thread",
      cwd: "D:/src",
      turns: [],
      status: { type: "idle" },
    });
    assert.ok(a.chat.pendingCheck.idle);
    write = (p) =>
      a.receive({
        id: p.id,
        ...(result
          ? { result: { thread: result } }
          : { error: { message: "network" } }),
      });
    await a.reviewSubmission();
    assert.ok(a.sendBlocked && !a.chat.pendingCheck.idle);
    assert.equal(a.chat.pendingCheck.text, "once");
  }
});

test("an exhausted quota window needs its own fresh evidence even after a positive push", async () => {
  const a = account();
  a.usage.update(
    {
      primary: { usedPercent: 10 },
      secondary: { usedPercent: 100, resetsAt: 123 },
      individualLimit: { limit: "limited", remainingPercent: 0 },
    },
    true,
    true,
  );
  const data = { primary: { usedPercent: 31 } };
  replyOn(a, () => ({ rateLimits: data, ordinaryUsageAllowed: true }));
  notify(a, "account/rateLimits/updated", {
    rateLimits: { secondary: { usedPercent: 45 } },
  });
  await a.refreshQuota();
  assert.ok(a.quotaBlocked && !a.recovered);
  assert.equal(a.usage.resetAt, 123);
  data.secondary = { usedPercent: 45 };
  await a.refreshQuota();
  assert.ok(a.quotaBlocked);
  data.individualLimit = { limit: "unlimited" };
  await a.refreshQuota();
  assert.equal(a.quota, 55);
  assert.ok(a.recovered);
});

test("refresh replays expanded pages with new cursors and drops disappeared entries atomically", async () => {
  const a = account();
  const page = (ids, nextCursor) => ({
    data: ids.map((id) => ({ id })),
    nextCursor,
  });
  const pages = [
    page(["a", "gone"], "old"),
    page(["c"], "old2"),
    page(["new", "a"], "next"),
    page(["c"], "last"),
  ];
  const calls = replyOn(a, () => pages.shift());
  await a.refresh();
  await a.refresh(true);
  await a.refresh();
  assert.equal(calls[3].params.cursor, "next");
  assert.deepEqual(
    a.list.map((x) => x.id),
    ["new", "a", "c"],
  );
  assert.equal(a.cursor, "last");
  const before = a.list;
  replyOn(a, () => page(["bad"], "loop"));
  await a.refresh();
  assert.equal(a.list, before);
  assert.equal(a.cursor, "last");
});

test("blocked storage falls back and interrupted mirror writes cannot resurrect a removed custom account", async () => {
  const { defaults, loadProfiles, storeProfiles } =
    await import("../src/profiles.ts");
  const map = new Map();
  let fail = false;
  const store = {
    getItem: (k) => map.get(k) ?? null,
    removeItem: (k) => map.delete(k),
    setItem: (k, v) => {
      if (fail && k === "hubProfilesBackup") throw Error("quota");
      map.set(k, v);
    },
  };
  storeProfiles(store, [
    ...defaults(),
    { key: "removed", name: "X", home: "dummy" },
  ]);
  fail = true;
  assert.throws(() => storeProfiles(store, [defaults()[0]]));
  map.set("hubProfiles", "[");
  assert.deepEqual(loadProfiles(store).rows, [defaults()[0]]);
  assert.ok(
    loadProfiles({
      getItem() {
        throw Error("disabled");
      },
    }).warning,
  );
});

test("draft storage is opt-in, owner-scoped, and restores pending turn locks without write access", async () => {
  const original = globalThis.localStorage;
  const map = new Map();
  globalThis.localStorage = {
    get length() {
      return map.size;
    },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };
  try {
    const a = account();
    a.profile.ownerHash = "owner";
    a.restoreLocalDrafts();
    prepare(a, "sample");
    a.chat.writable = true;
    a.saveDrafts();
    assert.ok(!map.has("hubDraft17:owner"));
    a.profile.saveDrafts = true;
    replyOn(a, () => ({ turn: { id: "one", status: "inProgress" } }));
    await a.send();
    a.chat.draft = "next";
    a.saveDrafts();
    const b = account("b");
    b.profile.saveDrafts = true;
    b.profile.ownerHash = "other";
    b.restoreLocalDrafts();
    assert.ok(!b.cache.has("thread"));
    const c = new Account({ ...a.profile });
    c.restoreLocalDrafts();
    const restored = c.cache.get("thread");
    assert.equal(restored.draft, "next");
    assert.equal(restored.pendingCheck.turnId, "one");
    assert.ok(!restored.writable && !restored.attached);
    c.clearDrafts();
    assert.ok(!map.has("hubDraft17:owner"));
  } finally {
    if (original === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = original;
  }
});
test("terminal error notifications alone cannot authorize a disconnected retry", async () => {
  const a = account();
  prepare(a, "original");
  replyOn(a, () => ({ turn: { id: "accepted", status: "inProgress" } }));
  await a.send();
  notify(a, "error", {
    turnId: "accepted",
    willRetry: false,
    error: { message: "network" },
  });
  await a.close("offline");
  assert.equal(a.chat.pendingCheck.turnId, "accepted");
  assert.ok(a.sendBlocked);
});

test("the same ID under another project cannot unlock a pending submission", async () => {
  const a = account();
  const thread = {
    id: "thread",
    cwd: "D:/src",
    turns: [],
    status: { type: "idle" },
  };
  await expireSubmission(a, thread);
  assert.ok(a.chat.pendingCheck.idle);
  thread.cwd = "D:/other";
  await a.reviewSubmission();
  assert.ok(a.sendBlocked && !a.chat.pendingCheck.idle);
});

function fakeStorage() {
  const map = new Map();
  return {
    map,
    get length() {
      return map.size;
    },
    key(i) {
      return [...map.keys()][i] ?? null;
    },
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };
}
const { DraftStore } = await import("../src/drafts.ts");
const saved = (draft, id = "thread") => ({ id, dir: "D:/src", draft });

test("two windows preserve disjoint drafts and both versions of overlapping edits", () => {
  const storage = fakeStorage();
  const a = new DraftStore(storage, "owner"),
    b = new DraftStore(storage, "owner");
  a.load();
  b.load();
  a.save([saved("a")]);
  b.save([saved("b", "second")]);
  assert.deepEqual(
    new DraftStore(storage, "owner")
      .load()
      .map((x) => x.draft)
      .sort(),
    ["a", "b"],
  );
  a.load();
  b.load();
  a.save([saved("edit-1"), saved("b", "second")]);
  b.save([saved("edit-2"), saved("b", "second")]);
  const c = new DraftStore(storage, "owner");
  const loaded = c.load();
  assert.equal(c.copies.length, 1);
  assert.deepEqual([...loaded, c.copies[0].row].map((x) => x.draft).sort(), [
    "b",
    "edit-1",
    "edit-2",
  ]);
  c.discard(c.copies[0]);
  assert.equal(c.copies.length, 0);
  assert.equal(new DraftStore(storage, "owner").load().length, 2);
  c.clear();
  b.save([saved("stale window")]);
  assert.equal(new DraftStore(storage, "owner").load().length, 0);
});
test("a malformed array or individual record cannot disable later saves; mirrors are independent", () => {
  const storage = fakeStorage();
  storage.setItem("hubDraft17:owner", "[");
  const a = new DraftStore(storage, "owner");
  assert.deepEqual(a.load(), []);
  assert.match(a.notice, /损坏/);
  a.save([saved("written"), saved("other", "other")]);
  const keys = [...storage.map.keys()].filter(
    (k) => k.startsWith("hubDraft18:") && !k.endsWith(":copy"),
  );
  assert.equal(keys.length, 2);
  storage.setItem(keys[0], "{");
  const b = new DraftStore(storage, "owner");
  assert.equal(b.load().length, 2);
  assert.match(b.notice, /备份/);
  storage.setItem(keys[0] + ":copy", "[");
  assert.deepEqual(b.load(), [saved("other", "other")]);
  b.save([saved("new"), saved("other", "other")]);
  assert.equal(new DraftStore(storage, "owner").load().length, 2);
  b.clear();
  assert.deepEqual([...storage.map.keys()], ["hubDraftOff18:owner"]);
});
test("legacy opt-in drafts migrate without restoring permissions or arbitrary fields", () => {
  const storage = fakeStorage();
  storage.setItem(
    "hubDraft17:owner",
    JSON.stringify([
      { ...saved("ok"), writable: true, password: "irrelevant" },
      {},
    ]),
  );
  const a = new DraftStore(storage, "owner");
  assert.deepEqual(a.load(), [saved("ok")]);
  assert.equal(storage.getItem("hubDraft17:owner"), null);
  assert.match(a.notice, /损坏/);
  assert.deepEqual(a.load(), [saved("ok")]);
  a.save([]);
  assert.deepEqual(a.load(), []);
});
test("failed replacement writes keep the old revision, retry saves the new one", () => {
  const storage = fakeStorage(),
    a = new DraftStore(storage, "owner");
  a.save([saved("old")]);
  const set = storage.setItem;
  storage.setItem = (k, v) => {
    if (k.endsWith(":copy")) throw Error("storage full");
    set(k, v);
  };
  assert.throws(() => a.save([saved("new", "moved")]));
  assert.deepEqual(new DraftStore(storage, "owner").load(), [saved("old")]);
  storage.setItem = set;
  a.save([saved("new", "moved")]);
  assert.deepEqual(new DraftStore(storage, "owner").load(), [
    saved("new", "moved"),
  ]);
});
test("a failure for one account does not interrupt other drafts or the acceptance checkpoint", async () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = fakeStorage();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage,
  });
  try {
    const a = account("a"),
      b = account("b");
    for (const v of [a, b]) {
      v.profile.ownerHash = v.key;
      v.profile.saveDrafts = true;
      v.restoreLocalDrafts();
      prepare(v, "continue");
      v.chat.boundary = { count: 1, last: "before" };
    }
    const set = storage.setItem;
    storage.setItem = (k, v) => {
      if (k.startsWith("hubDraft18:a:")) throw Error();
      set(k, v);
    };
    assert.equal(a.saveDrafts(), false);
    assert.match(a.draftError, /保存失败/);
    assert.equal(b.saveDrafts(), true);
    let during;
    replyOn(b, (p) => {
      if (p.method === "turn/start") {
        during = new DraftStore(storage, "b").load()[0];
        return { turn: { id: "new", status: "inProgress" } };
      }
      return { data: [] };
    });
    await b.send();
    assert.equal(during.submitted, "continue");
    assert.deepEqual(during.boundary, { count: 1, last: "before" });
    assert.equal(during.turnId, undefined);
    assert.equal(new DraftStore(storage, "b").load()[0].turnId, "new");
    notify(b, "turn/completed", { turn: { id: "new", status: "completed" } });
    assert.deepEqual(new DraftStore(storage, "b").load(), []);
    storage.setItem = set;
    assert.equal(a.saveDrafts(), true);
    assert.equal(a.draftError, "");
  } finally {
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else delete globalThis.localStorage;
  }
});
test("positive weekly quota and personal cap survive sparse reads and retain observation times", async () => {
  const { available } = await import("../src/client.ts");
  const a = account();
  a.usage.update(
    {
      primary: { usedPercent: 25 },
      secondary: { usedPercent: 98, windowDurationMins: 10080 },
      individualLimit: { limit: "limited", remainingPercent: 7 },
    },
    true,
    true,
  );
  const time = a.usage.freshness[1].at;
  replyOn(a, () => ({
    rateLimits: { primary: { usedPercent: 26 }, secondary: null },
  }));
  await a.refreshQuota();
  assert.equal(a.quota, 2);
  assert.deepEqual(
    a.usage.freshness.map((x) => x.carried),
    [false, true, true],
  );
  assert.equal(a.usage.freshness[1].at, time);
  assert.equal(available(a), false);
  a.usage.update({ secondary: { usedPercent: 15 } });
  assert.equal(a.quota, 7);
  assert.equal(a.usage.partial, true);
  a.usage.update({ individualLimit: { limit: "unlimited" } });
  assert.equal(a.quota, 74);
  assert.equal(available(a), true);
});

test("a single new matching prompt after timeout is only a candidate and cannot consume the draft", async () => {
  const turn = (id) => ({
    id,
    status: "completed",
    items: [{ type: "userMessage", content: [{ type: "text", text: "once" }] }],
  });
  const old = turn("old"),
    fresh = turn("fresh");
  for (const [turns, candidate] of [
    [[old], false],
    [[turn("different"), fresh], false],
    [[old, old], false],
    [[old, turn("intervening"), fresh], false],
    [[old, { ...fresh, items: [...fresh.items, ...fresh.items] }], false],
    [[old, fresh], true],
  ]) {
    const a = account();
    await expireSubmission(
      a,
      {
        id: "thread",
        cwd: "D:/src",
        status: { type: "idle" },
        turns,
      },
      [old],
    );
    notify(a, "turn/completed", { turn: old });
    assert.ok(a.chat.pendingCheck.idle);
    assert.equal(
      a.chat.pendingCheck.candidate,
      candidate ? "fresh" : undefined,
    );
    assert.doesNotMatch(a.chat.pendingCheck.note, /已找到完成记录/);
    await a.reviewSubmission();
    assert.equal(a.chat.draft, "once");
    assert.equal(a.journal.count, 0);
  }
});
test("an old pending record with no baseline cannot consume a matching prompt", async () => {
  const a = account();
  await expireSubmission(a, {
    id: "thread",
    cwd: "D:/src",
    status: { type: "idle" },
    turns: [
      {
        id: "old",
        status: "completed",
        items: [
          { type: "userMessage", content: [{ type: "text", text: "once" }] },
        ],
      },
    ],
  });
  assert.doesNotMatch(a.chat.pendingCheck.note, /已找到完成记录/);
  await a.reviewSubmission();
  assert.equal(a.chat.draft, "once");
});

test("a sparse resume does not make a historical completion look like a new turn", async () => {
  const a = account();
  const entry = { id: "thread", cwd: "D:/src" };
  a.applyHistory(entry, {
    ...entry,
    turns: [
      { id: "older", status: "completed" },
      { id: "old", status: "completed" },
    ],
  });
  a.chat.draft = "once";
  replyOn(a, (p) => {
    if (p.method === "thread/resume") return setupThread("thread");
    if (p.method === "turn/start") {
      notify(a, "turn/started", { turn: { id: "old" } });
      notify(a, "turn/completed", {
        turn: { id: "older", status: "completed" },
      });
      return { turn: { id: "current" } };
    }
    return { data: [] };
  });
  await a.send();
  assert.equal(a.turn, "current");
  assert.ok(a.busy);
});

const { overlaps, choosePair, ProjectLinks } =
  await import("../src/projects.ts");

test("split focus keeps the other pane and never attaches two editors to one account", () => {
  assert.deepEqual(choosePair(["a", "b"], "b", "a"), ["a", "b"]);
  assert.deepEqual(choosePair(["a", "b"], "a", "c"), ["c", "b"]);
  assert.deepEqual(choosePair(["c", "b"], "b", "a"), ["c", "a"]);
  assert.deepEqual(choosePair([], "b", "a"), []);
});
test("project bindings are optional and match a verified owner across Windows path aliases", () => {
  const owner = "a".repeat(64),
    other = "b".repeat(64);
  const storage = fakeStorage(),
    links = new ProjectLinks();
  links.bind(storage, "D:/Team/Project/", owner);
  links.bind(storage, "D:/Team/Project2", other);
  const saved = new ProjectLinks();
  saved.load(storage);
  assert.equal(saved.get("d:\\team\\project"), owner);
  assert.equal(saved.get("D:/team"), undefined);
  assert.throws(() => saved.bind(storage, "D:/Team/Project", "account-name"));
  saved.forget(storage, owner);
  links.load(storage);
  assert.equal(links.get("D:/Team/Project"), undefined);
  assert.equal(links.get("D:/Team/Project2"), other);
  assert.ok(overlaps("D:/Team/", "d:\\team\\project"));
  assert.ok(overlaps("\\\\?\\UNC\\host\\Team\\project", "//host/team"));
  assert.ok(!overlaps("D:/Team/Project", "D:/Team/Project2"));
  assert.ok(!overlaps("D:/Team/Project", ""));
});
test("overlapping project writes require approval for both ordinary sends and explicit forks", async () => {
  const first = account(),
    second = account("b");
  prepare(first, "first");
  first.chat.writable = true;
  first.turn = "running";
  first.busy = true;
  prepare(second, "second");
  second.chat.dir = "D:/SRC/child";
  second.chat.writable = true;
  let prompts = 0,
    packets = 0;
  const orig = window.confirm;
  try {
    window.confirm = () => {
      prompts++;
      return false;
    };
    write = () => {
      packets++;
    };
    await second.send();
    await second.sendCopy("thread");
    assert.equal(prompts, 2);
    assert.equal(packets, 0);
    assert.equal(second.chat.draft, "second");
    assert.ok(!second.busy && first.busy);
    second.chat.writable = false;
    replyOn(second, () => ({ turn: { id: "bIndependent" } }));
    await second.send();
    assert.equal(prompts, 2);
    assert.equal(second.turn, "bIndependent");
    assert.equal(first.turn, "running");
  } finally {
    window.confirm = orig;
  }
});
test("a writer starting during attachment is checked again before turn/start", async () => {
  const first = account(),
    second = account("b");
  prepare(first);
  first.chat.writable = true;
  prepare(second, "held");
  second.chat.writable = true;
  second.chat.attached = false;
  const orig = window.confirm;
  try {
    window.confirm = () => false;
    const calls = replyOn(second, (p) => {
      if (p.method === "windowsSandbox/readiness") return { status: "ready" };
      first.turn = "new";
      first.busy = true;
      return setupThread("thread", { sandbox: { type: "workspaceWrite" } });
    });
    await second.send();
    assert.deepEqual(
      calls.map((p) => p.method),
      ["windowsSandbox/readiness", "thread/resume"],
    );
    assert.equal(second.chat.draft, "held");
    assert.match(second.chat.sendError, /并行写入/);
    window.confirm = () => true;
    replyOn(second, (p) =>
      p.method === "turn/start"
        ? { turn: { id: "new-b" } }
        : p.method === "windowsSandbox/readiness"
          ? { status: "ready" }
          : setupThread("thread", { sandbox: { type: "workspaceWrite" } }),
    );
    await second.send();
    assert.equal(second.turn, "new-b");
  } finally {
    window.confirm = orig;
  }
});

test("server timing that predates the send disqualifies even a seemingly new repeated prompt", async () => {
  const a = account();
  const old = { id: "old", status: "completed", items: [] };
  const next = {
    id: "new",
    status: "completed",
    startedAt: Math.floor(Date.now() / 1000) - 60,
    items: [{ type: "userMessage", content: [{ type: "text", text: "once" }] }],
  };
  await expireSubmission(
    a,
    {
      id: "thread",
      cwd: "D:/src",
      status: { type: "idle" },
      turns: [old, next],
    },
    [old],
  );
  await a.reviewSubmission();
  assert.equal(a.chat.draft, "once");
});

const {
  turnUsage,
  summary,
  taskRecord,
  readRecord,
  zeroUsage,
  dayKey,
  periods,
  daysBetween,
  daily,
  failureType,
} = await import("../src/statistics.ts");
const { Journal } = await import("../src/journal.ts");
const sampleCounts = (
  totalTokens,
  outputTokens = 100,
  cachedInputTokens = 120,
) => ({
  totalTokens,
  outputTokens,
  inputTokens: totalTokens - outputTokens,
  cachedInputTokens,
});
const sampleUsage = (totalTokens, outputTokens = 100, cached = 120) => ({
  total: sampleCounts(totalTokens, outputTokens, cached),
  last: sampleCounts(320, 65),
  modelContextWindow: 120000,
});

test("only attributable new tokens are counted, missing or reset baselines are marked partial", () => {
  const prior = sampleCounts(6000, 500, 500),
    total = sampleCounts(7100, 700, 800);
  const delta = turnUsage(prior, total, sampleCounts(500));
  assert.deepEqual(delta.counts, sampleCounts(1100, 200, 300));
  assert.equal(delta.partial, false);
  assert.deepEqual(turnUsage(zeroUsage, total).counts, total);
  for (const start of [undefined, sampleCounts(8800, 500)]) {
    assert.deepEqual(turnUsage(start, total, sampleCounts(500)), {
      counts: sampleCounts(500),
      partial: true,
    });
  }
  assert.deepEqual(turnUsage(undefined, total, undefined), {});
  assert.deepEqual(turnUsage(undefined, total, sampleCounts(12000)), {});
  assert.equal(
    turnUsage(zeroUsage, { totalTokens: Infinity }).counts,
    undefined,
  );
  assert.equal(
    turnUsage(zeroUsage, {
      totalTokens: 30,
      inputTokens: 20,
      cachedInputTokens: 60,
    }).counts.cachedInputTokens,
    undefined,
  );
});
test("outcomes, cache, model shares and output speed have independent weighted denominators", () => {
  const rows = [
    {
      outcome: "completed",
      model: "a",
      counts: sampleCounts(1100, 100, 500),
      duration: 1000,
    },
    {
      outcome: "failed",
      failure: "network",
      model: "b",
      counts: sampleCounts(500, 200, 150),
      duration: 9000,
    },
    {
      outcome: "interrupted",
      model: "a",
      counts: sampleCounts(550, 50, 250),
      duration: 7000,
      partial: true,
    },
    { outcome: "completed", model: "b" },
  ];
  const stats = summary(rows);
  assert.equal(stats.tokens, 2150);
  assert.equal(stats.measured, 3);
  assert.equal(stats.partial, 1);
  assert.equal(stats.missing, 1);
  assert.equal(stats.cache, 0.5);
  assert.equal(stats.speed, 30);
  assert.equal(stats.success, 2 / 3);
  assert.equal(stats.models.get("a"), 1650);
  assert.equal(stats.reasons.get("network"), 1);
  for (const key of ["success", "cache", "speed"])
    assert.equal(summary([])[key], undefined);
});
test("local calendar weeks start Monday, ranges cross months and year boundaries without UTC drift", () => {
  const sunday = new Date(2026, 0, 4, 18, 45).getTime();
  const dates = periods(sunday);
  assert.equal(dayKey(dates.week), "2025-12-29");
  assert.equal(dayKey(dates.month), "2026-01-01");
  assert.equal(dayKey(dates.today), "2026-01-04");
  assert.equal(daysBetween(dates.last30, sunday).length, 30);
  assert.equal(daysBetween(dates.last7, sunday).length, 7);
  const observed = daily([
    { end: dates.today - 1, counts: sampleCounts(900) },
    { end: sunday, counts: sampleCounts(650), partial: true },
    { end: sunday },
  ]);
  assert.deepEqual(observed.get("2026-01-04"), {
    tasks: 2,
    partial: 1,
    measured: 1,
    tokens: 650,
  });
  assert.equal(observed.get("2026-01-03").tokens, 900);
});
test("an activity record is an allowed field set, excludes prompts and repairs corrupt local records", () => {
  const task = new TurnMonitor("turn", 500);
  task.setPlan([{ step: "private plan", status: "inProgress" }]);
  task.model = "test-model";
  task.baseline = zeroUsage;
  task.snapshot(sampleUsage(1500));
  task.finish("failed", 2000);
  const data = taskRecord("thread", task, 5000, failureType("网络连接中断"));
  assert.equal(data.failure, "network");
  const cleaned = readRecord({
    ...data,
    plan: task.plan,
    error: "raw exception",
    text: "private prompt",
    cwd: "D:/secret",
    model: "private text",
  });
  assert.doesNotMatch(JSON.stringify(cleaned), /private|secret|raw exception/);
  assert.equal(readRecord({ ...data, outcome: "__proto__" }), undefined);
  assert.equal(readRecord({ ...data, turn: null }), undefined);
  assert.equal(readRecord({ ...data, end: 0 / 0 }), undefined);
  assert.equal(readRecord({ ...data, duration: -1 }).duration, undefined);
  assert.equal(
    readRecord({ ...data, counts: { totalTokens: "900" } }).counts,
    undefined,
  );
});
test("history uses exact thread and turn IDs, tolerates late snapshots, and never re-adds cleared rows", async () => {
  const log = new Journal(() => {});
  const task = new TurnMonitor("same", 500);
  task.baseline = zeroUsage;
  task.finish("completed", 2000);
  log.finish("alpha", task, undefined, 2500);
  log.finish("bravo", task, undefined, 3000);
  assert.equal(log.count, 2);
  task.snapshot(sampleUsage(1500));
  log.amend("alpha", task);
  log.amend("alpha", task);
  assert.equal(log.count, 2);
  assert.equal(log.get("alpha", "same").end, 2500);
  assert.equal(log.get("alpha", "same").counts.totalTokens, 1500);
  assert.equal(log.get("bravo", "same").counts, undefined);
  task.snapshot(sampleUsage(1400));
  log.amend("alpha", task);
  assert.equal(log.get("alpha", "same").counts.totalTokens, 1500);
  await log.clear();
  log.amend("alpha", task);
  assert.equal(log.count, 0);
});
test("a fresh turn and two followups count only per-turn deltas, even after closing the history cache", async () => {
  const a = account();
  a.fresh("D:/src");
  let i = 0;
  replyOn(a, (p) => {
    if (p.method === "thread/start")
      return setupThread("thread", { model: "actual-model" });
    if (p.method === "turn/start") return { turn: { id: "t" + ++i } };
    if (p.method === "thread/resume")
      return setupThread("thread", {
        thread: {
          id: "thread",
          turns: [
            { id: "t1", status: "completed" },
            { id: "t2", status: "completed" },
          ],
        },
      });
    return { data: [] };
  });
  for (const [num, total] of [
    [1, 1100],
    [2, 1800],
    [3, 2050],
  ]) {
    a.chat.draft = "private message";
    if (num === 3) {
      a.chat.attached = false;
      a.chat.task = undefined;
    }
    await a.send();
    const id = "t" + num;
    tokens(a, id, sampleUsage(total, 100 * num, 120 * num));
    notify(a, "turn/completed", {
      turn: { id, status: "completed", durationMs: 1200 },
    });
  }
  assert.deepEqual(
    a.journal.entries.map((r) => r.counts.totalTokens),
    [1100, 700, 250],
  );
  assert.equal(summary(a.journal.entries).tokens, 2050);
  assert.equal(a.journal.entries[0].model, "actual-model");
  assert.doesNotMatch(JSON.stringify(a.journal.entries), /private|src/);
});
test("opening historical messages never fabricates an activity or charges old tokens to a new turn", async () => {
  const a = account();
  const thread = {
    id: "thread",
    cwd: "D:/src",
    turns: [
      { id: "external", status: "completed", durationMs: 2000, items: [] },
    ],
  };
  replyOn(a, (p) =>
    p.method === "thread/read"
      ? { thread }
      : p.method === "thread/resume"
        ? setupThread("thread", { thread })
        : p.method === "turn/start"
          ? { turn: { id: "new" } }
          : { data: [] },
  );
  await a.open({ id: "thread", cwd: "D:/src" });
  assert.equal(a.journal.count, 0);
  a.chat.draft = "hello";
  await a.send();
  tokens(a, "new", sampleUsage(905000, 12000));
  notify(a, "turn/completed", {
    turn: {
      id: "new",
      status: "failed",
      error: { message: "usage limit exceeded" },
    },
  });
  const r = a.journal.get("thread", "new");
  assert.equal(r.partial, true);
  assert.equal(r.counts.totalTokens, 320);
  assert.equal(r.failure, "quota");
  assert.equal(summary(a.journal.entries).speed, undefined);
});

test("protected draft revisions and mirrors contain only opaque payloads and never fall back to plaintext", async () => {
  const storage = fakeStorage();
  const sealed = new Map();
  const codec = {
    seal: async (text) => {
      const id = "hub20." + crypto.randomUUID();
      sealed.set(id, text);
      return id;
    },
    open: async (id) => sealed.get(id),
  };
  const a = new DraftStore(storage, "owner", codec);
  a.enable();
  const row = {
    ...saved("private-draft"),
    submitted: "private-prompt",
    turnId: "t1",
    boundary: { last: "t0", count: 1 },
  };
  await a.saveProtected([row], () => true);
  const values = JSON.stringify([...storage.map.values()]);
  assert.doesNotMatch(values, /private|D:|thread|t1/);
  assert.equal(
    [...storage.map.keys()].filter((k) => k.startsWith("hubDraft18:")).length,
    2,
  );
  assert.ok(new DraftStore(storage, "owner").disabled);
  const b = new DraftStore(storage, "owner", codec);
  await b.unlock();
  assert.deepEqual(b.load(), [row]);
  const stale = new DraftStore(storage, "owner", codec);
  await stale.unlock();
  stale.load();
  codec.seal = async () => {
    throw Error("unavailable");
  };
  await assert.rejects(() =>
    a.saveProtected([saved("secret-new")], () => true),
  );
  assert.deepEqual(b.load(), [row]);
  assert.doesNotMatch(JSON.stringify([...storage.map.values()]), /secret/);
  b.clear();
  assert.ok(stale.disabled);
  assert.deepEqual([...storage.map.keys()], ["hubDraftOff18:owner"]);
});
test("disabling drafts while Windows protection is pending cannot resurrect data", async () => {
  const storage = fakeStorage();
  let done;
  const a = new DraftStore(storage, "owner", {
    seal: () =>
      new Promise((resolve) => {
        done = resolve;
      }),
    open: async () => "",
  });
  a.enable();
  const job = a.saveProtected([saved("erase")], () => true);
  a.clear();
  done("hub20.payload");
  await job;
  assert.deepEqual([...storage.map.keys()], ["hubDraftOff18:owner"]);
});
test("the protected checkpoint precedes dispatch and a protection failure keeps the prompt local", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  const storage = fakeStorage();
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
  });
  try {
    const a = account();
    a.profile.ownerHash = "a".repeat(64);
    a.profile.encryptDrafts = true;
    a.enableDrafts();
    prepare(a, "first protected");
    const encrypted = new Map();
    let fail = true;
    native = (cmd, args) => {
      if (cmd === "protect_draft") {
        if (fail) throw Error("DPAPI error");
        const key = "hub20." + crypto.randomUUID();
        encrypted.set(key, args.data);
        return key;
      }
      if (cmd === "restore_draft") return encrypted.get(args.sealed);
    };
    let calls = 0;
    write = (p) => {
      calls++;
      const entry = [...storage.map.values()].find((v) => v.includes("hub20."));
      assert.ok(entry);
      assert.equal(
        JSON.parse(encrypted.get(JSON.parse(entry).sealed)).submitted,
        "first protected",
      );
      a.receive({
        id: p.id,
        result: { turn: { id: "one", status: "inProgress" } },
      });
    };
    await a.send();
    await a.draftsSettled;
    assert.equal(calls, 0);
    assert.ok(a.draftError);
    assert.equal(a.chat.draft, "first protected");
    fail = false;
    await a.send();
    await a.draftsSettled;
    assert.equal(calls, 1);
    assert.equal(a.draftError, "");
    assert.doesNotMatch(
      JSON.stringify([...storage.map.values()]),
      /first protected/,
    );
    // The session trace stores IDs for diagnosis. Draft bodies and their
    // mirrors must be opaque, including their embedded thread IDs.
    const revisions = [...storage.map].filter(([k]) =>
      k.startsWith("hubDraft18:"),
    );
    assert.equal(revisions.length, 2);
    assert.doesNotMatch(JSON.stringify(revisions), /thread|first protected/);
    const b = new Account({ ...a.profile });
    await b.unlockDrafts();
    b.restoreLocalDrafts();
    assert.equal(b.cache.get("thread").pendingCheck.turnId, "one");
    b.clearDrafts();
  } finally {
    if (descriptor)
      Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
});

test("clearing local history keeps turns that finish while deletion is pending", async () => {
  const journal = new Journal(() => {});
  const task = new TurnMonitor("prior", 1);
  task.finish("completed", 100);
  journal.finish("same", task);
  const clearing = journal.clear();
  const later = new TurnMonitor("later", 2);
  later.finish("completed", 100);
  journal.finish("same", later);
  await clearing;
  assert.deepEqual(
    journal.entries.map((r) => r.turn),
    ["later"],
  );
});
test("a late smaller snapshot does not lower the next round's token baseline", () => {
  const task = new TurnMonitor("done", 10);
  task.snapshot(sampleUsage(7000, 900));
  task.finish("completed", 100);
  task.snapshot(sampleUsage(6200, 600));
  assert.equal(task.usage.total.totalTokens, 7000);
});

// Alpha 21. Exercise the order the desktop may actually receive IPC packets.
async function withMemoryStorage(run) {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  const data = fakeStorage();
  Object.defineProperty(globalThis, "localStorage", {
    value: data,
    configurable: true,
  });
  try {
    await run(data);
  } finally {
    if (descriptor)
      Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const approvalFor = (turnId, id) => ({
  id,
  method: "item/commandExecution/requestApproval",
  params: {
    threadId: "thread",
    turnId,
    itemId: "op" + id,
    startedAtMs: Date.now(),
    command: "echo mock",
  },
});

test("only the acknowledged turn may display, approve or finish an early request", async () => {
  const a = account();
  prepare(a);
  const sent = replyOn(a, (p) =>
    p.method === "thread/list" ? { data: [] } : undefined,
  );
  const task = a.send();
  await tick();
  const first = sent[0];
  notify(a, "turn/started", { turn: { id: "late-previous" } });
  a.receive(approvalFor("late-previous", 201));
  a.receive(approvalFor("current", 202));
  a.receive(approvalFor("current", 203));
  notify(a, "serverRequest/resolved", { requestId: 203 });
  notify(a, "item/agentMessage/delta", {
    turnId: "late-previous",
    itemId: "m",
    delta: "old",
  });
  notify(a, "item/agentMessage/delta", {
    turnId: "current",
    itemId: "m",
    delta: "new",
  });
  notify(a, "turn/completed", {
    turn: { id: "late-previous", status: "completed" },
  });
  const early = a.approval.length;
  a.receive({
    id: first.id,
    result: { turn: { id: "current", status: "inProgress" } },
  });
  await task;
  assert.equal(early, 0);
  assert.equal(a.turn, "current");
  assert.deepEqual(
    a.approval.map((q) => q.id),
    [202],
  );
  assert.deepEqual(
    a.chat.messages.filter((m) => m.role === "assistant").map((m) => m.text),
    ["new"],
  );
  await a.decide(true);
  assert.deepEqual(
    sent.filter((p) => p.result?.decision === "accept").map((p) => p.id),
    [202],
  );
  notify(a, "turn/completed", { turn: { id: "current", status: "completed" } });
  assert.ok(!a.busy && !a.turn);
  assert.equal(a.journal.count, 1);
});
test("an early approval stays hidden until the real turn id, and is rechecked on click", async () => {
  const a = account();
  prepare(a);
  const sent = replyOn(a, () => undefined);
  const task = a.send();
  await tick();
  a.receive(approvalFor("wrong", 1));
  a.receive(approvalFor("ok", 2));
  const before = a.approval.length;
  a.receive({ id: sent[0].id, result: { turn: { id: "ok" } } });
  await task;
  assert.equal(before, 0);
  assert.deepEqual(
    a.approval.map((p) => p.id),
    [2],
  );
  a.epoch = "other";
  await a.decide(true);
  assert.equal(sent.filter((p) => p.result?.decision === "accept").length, 0);
});
test("a late denial of the original request blocks another send even after reviewing", async () => {
  for (const delay of [false, true]) {
    const a = account();
    const calls = await expireSubmission(a, {
      id: "thread",
      cwd: "D:/src",
      status: { type: "idle" },
      turns: [],
    });
    if (delay) await a.reviewSubmission();
    a.receive({ id: calls[0].id, error: { message: "usage limit exceeded" } });
    if (!delay) await a.reviewSubmission();
    assert.ok(a.quotaBlocked && a.sendBlocked);
  }
});
test("a verified email stays reserved while another account is decrypting drafts", async () => {
  await withMemoryStorage(async (s) => {
    const { ownerHash } = await import("../src/profiles.ts");
    const a = account("alpha"),
      b = account("beta");
    a.ready = b.ready = false;
    const email = "shared@example.test",
      owner = await ownerHash(a.profile, email);
    Object.assign(a.profile, {
      ownerHash: owner,
      encryptDrafts: true,
      saveDrafts: true,
    });
    s.setItem("hubDraftOff18:" + owner, "windows");
    s.setItem(
      "hubDraft18:" + owner + ":sample",
      JSON.stringify({ at: 1, sealed: "hub20.test" }),
    );
    const hold = Promise.withResolvers(),
      started = Promise.withResolvers();
    native = (cmd) => {
      if (cmd === "restore_draft") {
        started.resolve();
        return hold.promise;
      }
      return true;
    };
    write = (p, key) => {
      if (p.method === "initialized") return;
      const result = {
        initialize: {},
        "account/read": { account: { type: "chatgpt", email } },
        "thread/list": { data: [] },
        "model/list": { data: [] },
        "account/rateLimits/read": {
          rateLimits: { primary: { usedPercent: 20 } },
        },
      }[p.method];
      accounts.get(key).receive({ id: p.id, result });
    };
    const opening = a.connect();
    await started.promise;
    await b.connect();
    hold.resolve(JSON.stringify(saved("mock")));
    await opening;
    assert.deepEqual([a.ready, b.ready], [true, false]);
    assert.equal(b.profile.ownerHash, undefined);
    await a.close();
    await b.connect();
    assert.ok(b.ready);
  });
});
test("reopening a recovered pending chat cannot replace its trusted project before review", async () => {
  await withMemoryStorage(async (s) => {
    const a = account();
    a.profile.ownerHash = "a".repeat(64);
    a.enableDrafts();
    prepare(a, "original");
    replyOn(a, () => ({ turn: { id: "t1", status: "inProgress" } }));
    await a.send();
    await a.close();
    const b = new Account({ ...a.profile });
    b.ready = true;
    b.epoch = "restored";
    b.restoreLocalDrafts();
    const held = b.cache.get("thread");
    const thread = {
      id: "thread",
      cwd: "D:/else",
      status: { type: "idle" },
      turns: [{ id: "t1", status: "completed", items: [] }],
    };
    const req = replyOn(b, (p) =>
      p.method === "thread/read" ? { thread } : { data: [] },
    );
    await b.open({ id: "thread", cwd: "D:/else" });
    await b.checkSubmission();
    await b.reviewSubmission();
    assert.equal(held.dir, "D:/src");
    assert.equal(held.draft, "original");
    assert.ok(held.pendingCheck && b.sendBlocked);
    assert.ok(new DraftStore(s, a.profile.ownerHash).load()[0].submitted);
    thread.cwd = "d:\\SRC\\";
    await b.open({ id: "thread", cwd: "D:/src" });
    await b.checkSubmission();
    await b.reviewSubmission();
    assert.ok(!b.sendBlocked && !held.pendingCheck);
    assert.equal(held.draft, "");
    assert.ok(req.every((p) => p.method !== "turn/start"));
  });
});
test("failed plain-draft checkpoint prevents dispatch and remains retryable", async () => {
  await withMemoryStorage(async (s) => {
    const a = account();
    a.profile.ownerHash = "a".repeat(64);
    a.enableDrafts();
    prepare(a, "keep");
    const set = s.setItem;
    s.setItem = (k, v) => {
      if (k.startsWith("hubDraft18:")) throw Error("full");
      set(k, v);
    };
    const calls = replyOn(a, () => ({ turn: { id: "accepted" } }));
    await a.send();
    assert.equal(calls.length, 0);
    assert.equal(a.chat.draft, "keep");
    assert.ok(a.draftError);
    s.setItem = set;
    await a.send();
    assert.equal(a.turn, "accepted");
    assert.equal(calls.length, 1);
  });
});
test("a different duration cannot clear an exhausted window that changed slot", async () => {
  const a = account();
  a.usage.update(
    {
      primary: {
        usedPercent: 100,
        windowDurationMins: 10080,
        resetsAt: 2100000000,
      },
    },
    true,
    true,
  );
  const snapshot = {
    primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1900000000 },
  };
  replyOn(a, () => ({ ordinaryUsageAllowed: true, rateLimits: snapshot }));
  await a.refreshQuota();
  assert.ok(a.quotaBlocked);
  assert.equal(a.usage.resetAt, 2100000000);
  snapshot.secondary = { usedPercent: 20, windowDurationMins: 10080 };
  await a.refreshQuota();
  assert.ok(!a.quotaBlocked);
  assert.equal(a.quota, 80);
});
test("a verified new thread survives exhaustion and retry without a second start", async () => {
  const a = account();
  a.fresh("D:/src");
  a.chat.draft = "keep";
  let n = 0;
  const calls = replyOn(a, (p) => {
    if (p.method === "thread/start") {
      if (++n === 1)
        notify(a, "account/rateLimits/updated", {
          rateLimits: { primary: { usedPercent: 100 } },
        });
      return setupThread("id" + n);
    }
    if (p.method === "account/rateLimits/read")
      return {
        rateLimits: { primary: { usedPercent: 25 } },
        ordinaryUsageAllowed: true,
      };
    return { turn: { id: "ack" } };
  });
  await a.send();
  assert.ok(a.quotaBlocked && !a.turn);
  await a.refreshQuota();
  await a.send();
  assert.deepEqual(
    calls.map((p) => p.method),
    ["thread/start", "account/rateLimits/read", "turn/start"],
  );
  assert.equal(calls.at(-1).params.threadId, "id1");
  tokens(a, "ack", sampleUsage(1500, 300, 320), "id1");
  notify(a, "turn/completed", {
    threadId: "id1",
    turn: { id: "ack", status: "completed" },
  });
  assert.equal(a.journal.entries[0].counts.totalTokens, 1500);
  assert.ok(!a.journal.entries[0].partial);
});

test("cross-window field merges preserve another tab's binding, encryption and removals", async () => {
  const { defaults, ProfileWriter, loadProfiles, storeProfiles } =
    await import("../src/profiles.ts");
  const s = fakeStorage(),
    source = defaults();
  storeProfiles(s, source);
  const first = new ProfileWriter(source),
    second = new ProfileWriter(source);
  const current = defaults();
  Object.assign(current[0], {
    ownerHash: "a".repeat(64),
    encryptDrafts: true,
    saveDrafts: true,
  });
  const stale = defaults();
  stale[1].name = "B2";
  await Promise.all([first.write(current, s), second.write(stale, s)]);
  let disk = loadProfiles(s).rows;
  assert.deepEqual(disk, [current[0], stale[1]]);
  await first.write([current[0]], s);
  stale[0].name = "new-name";
  await second.write(stale, s);
  disk = loadProfiles(s).rows;
  assert.deepEqual(disk, [{ ...current[0], name: "new-name" }]);
  const other = new ProfileWriter(disk);
  await assert.rejects(() =>
    other.write([{ ...disk[0], ownerHash: "b".repeat(64) }], s),
  );
  assert.equal(loadProfiles(s).rows[0].ownerHash, current[0].ownerHash);
});
test("two writers append session logs without bringing back cleared events", async () => {
  await withMemoryStorage(async () => {
    const { SessionTrace } = await import("../src/trace.ts");
    const a = new SessionTrace("a"),
      b = new SessionTrace("a");
    a.record("before", { threadId: "one" });
    b.record("before", { threadId: "two" });
    await Promise.all([a.settled(), b.settled()]);
    assert.deepEqual(
      JSON.parse(a.export()).events.map((r) => r.threadId),
      ["one", "two"],
    );
    a.clear();
    await a.settled();
    b.record("after", { threadId: "new" });
    await b.settled();
    assert.deepEqual(
      JSON.parse(a.export()).events.map((r) => r.threadId),
      ["new"],
    );
  });
});
test("a later sample corrects both sides of the boundary without changing the total or timestamps", async () => {
  for (const late of ["running", "completed", "first-missing"]) {
    const a = account();
    a.fresh("D:/src");
    let n = 0;
    replyOn(a, (p) =>
      p.method === "thread/start"
        ? setupThread("thread")
        : p.method === "turn/start"
          ? { turn: { id: "t" + ++n } }
          : { data: [] },
    );
    const done = (id) =>
      notify(a, "turn/completed", {
        turn: { id, status: "completed", durationMs: 1000 },
      });
    a.chat.draft = "one";
    await a.send();
    if (late !== "first-missing") tokens(a, "t1", sampleUsage(600, 120));
    done("t1");
    const prior = a.journal.get("thread", "t1");
    a.chat.draft = "two";
    await a.send();
    if (late === "running") tokens(a, "t1", sampleUsage(900, 150));
    tokens(a, "t2", sampleUsage(1400, 230));
    tokens(a, "t2", sampleUsage(1100, 180));
    done("t2");
    if (late !== "running") tokens(a, "t1", sampleUsage(900, 150));
    tokens(a, "t1", sampleUsage(800, 140));
    tokens(a, "t1", sampleUsage(1700, 240));
    assert.equal(a.journal.get("thread", "t1").end, prior.end);
    assert.deepEqual(
      a.journal.entries.map((r) => r.counts.totalTokens),
      [900, 500],
    );
    assert.equal(summary(a.journal.entries).tokens, 1400);
    assert.equal(a.chat.task.speed, 80);
    assert.deepEqual(
      a.journal.entries.map((r) => r.partial),
      [false, false],
    );
    await a.journal.clear();
    tokens(a, "t1", sampleUsage(950));
    tokens(a, "t2", sampleUsage(1700));
    assert.equal(a.journal.count, 0);
  }
});
test("new native turns load before a reviewed manual send on the same thread", async () => {
  const a = account(),
    entry = { id: "thread", cwd: "D:/src", name: "name", updatedAt: 0 };
  const old = { id: "old", status: "completed", items: [] };
  const latest = {
    id: "newer",
    status: "completed",
    items: [{ id: "i", type: "agentMessage", text: "native reply" }],
  };
  const calls = replyOn(a, (p) => {
    if (p.method === "thread/read")
      return { thread: { ...entry, turns: [old] } };
    if (p.method === "thread/resume")
      return setupThread("thread", {
        thread: { ...entry, turns: [old, latest] },
      });
    return { turn: { id: "fresh" } };
  });
  await a.open(entry);
  a.chat.draft = "next";
  await a.send();
  assert.equal(a.chat.messages.at(-1).text, "native reply");
  assert.equal(a.chat.draft, "next");
  assert.equal(a.turn, "");
  assert.equal(calls.filter((c) => c.method === "turn/start").length, 0);
  await a.send();
  assert.equal(calls.at(-1).method, "turn/start");
  assert.equal(calls.at(-1).params.threadId, "thread");
});
test("network, terminal and file requests expose their targets and reject incomplete messages", async () => {
  const { approvalInfo } = await import("../src/approval.ts");
  const req = approvalFor("t1", 4);
  req.params.command = null;
  assert.equal(approvalInfo(req).allowed, false);
  req.params.networkApprovalContext = {
    host: "demo.invalid",
    protocol: "https",
  };
  const info = approvalInfo(req);
  assert.equal(info.allowed, true);
  assert.match(info.details, /https.*demo.invalid/);
  delete req.params.networkApprovalContext;
  req.params.command = "stdin text";
  req.params.kind = "writeStdin";
  assert.match(approvalInfo(req).label, /终端/);
  assert.equal(
    approvalInfo({
      method: "item/fileChange/requestApproval",
      params: { grantRoot: "D:/src" },
    }).accept,
    "允许目录授权",
  );
});

test("account usage is an opt-in summary, never a per-turn estimate or local journal entry", async () => {
  const a = account();
  const calls = replyOn(a, () => ({
    summary: {
      lifetimeTokens: 0,
      peakDailyTokens: 321,
      currentStreakDays: null,
      longestRunningTurnSec: 10,
    },
    dailyUsageBuckets: [
      { startDate: "2026-12-25", tokens: 120 },
      { startDate: "2026-12-24", tokens: 280 },
      { startDate: "2026-12-28", tokens: -1 },
      { startDate: "2027-02-29", tokens: 10 },
    ],
  }));
  assert.deepEqual(await a.readAccountUsage(), {
    lifetimeTokens: 0,
    peakDailyTokens: 321,
    currentStreakDays: undefined,
    longestRunningTurnSec: 10,
    latest: { date: "2026-12-25", tokens: 120 },
  });
  assert.deepEqual(
    calls.map((c) => [c.method, c.params]),
    [["account/usage/read", {}]],
  );
  assert.equal(a.journal.count, 0);
  const { parseAccountUsage } = await import("../src/statistics.ts");
  for (const value of [
    {},
    { summary: null },
    { summary: [] },
    { summary: {}, threadUsage: { threadId: "other" } },
  ])
    assert.equal(parseAccountUsage(value), undefined);
  const invalid = parseAccountUsage({
    summary: {
      lifetimeTokens: -1,
      currentStreakDays: 0.5,
      peakDailyTokens: "2",
      longestRunningTurnSec: Infinity,
    },
  });
  assert.ok(Object.values(invalid).every((v) => v === undefined));
});
test("usage read handles older servers and discards old results after disconnect", async () => {
  const a = account();
  write = (p) =>
    a.receive({
      id: p.id,
      error: { code: -32601, message: "mock private message" },
    });
  await assert.rejects(() => a.readAccountUsage(), /不支持账号用量/);
  const calls = replyOn(a, () => undefined);
  const request = a.readAccountUsage();
  await a.close();
  a.receive({ id: calls[0].id, result: { summary: { lifetimeTokens: 9981 } } });
  assert.equal(await request, undefined);
  assert.equal(await a.readAccountUsage(), undefined);
  assert.equal(calls.length, 1);
});
test("disconnect while protecting a draft keeps it unsent without a review lock", async () => {
  await withMemoryStorage(async (storage) => {
    const a = account();
    a.profile.ownerHash = "b".repeat(64);
    a.profile.encryptDrafts = true;
    const sealed = new Map();
    let resume;
    const gate = new Promise((resolve) => {
      resume = resolve;
    });
    native = async (cmd, args) => {
      if (cmd === "protect_draft") {
        await gate;
        const key = "hub20." + crypto.randomUUID();
        sealed.set(key, args.data);
        return key;
      }
      if (cmd === "restore_draft") return sealed.get(args.sealed);
    };
    a.enableDrafts();
    prepare(a, "before dispatch");
    const calls = replyOn(a, () => ({ turn: { id: "unexpected" } }));
    const sending = a.send();
    await tick();
    await a.close();
    resume();
    await sending;
    await a.draftsSettled;
    assert.equal(calls.length, 0);
    assert.equal(a.chat.pendingCheck, undefined);
    assert.equal(a.chat.draft, "before dispatch");
    assert.ok(!a.chat.messages.some((m) => m.text === "before dispatch"));
    const restored = new Account({ ...a.profile });
    await restored.unlockDrafts();
    restored.restoreLocalDrafts();
    const current = restored.cache.get("thread");
    assert.equal(current.draft, "before dispatch");
    assert.equal(current.pendingCheck, undefined);
    assert.doesNotMatch(
      JSON.stringify([...storage.map.values()]),
      /before dispatch/,
    );
  });
});

test("late counts preserve local day, week and month boundaries and the model on each turn", () => {
  const j = new Journal(() => {});
  // Monday, June 1 starts a day, week and month in every local time zone.
  const midnight = new Date(2026, 5, 1).getTime();
  const first = new TurnMonitor("t1", midnight - 2000);
  first.model = "model-a";
  first.baseline = zeroUsage;
  first.snapshot(sampleUsage(600, 120));
  first.finish("completed", 1000);
  j.finish("thread", first, undefined, midnight - 1000);
  const second = new TurnMonitor("t2", midnight + 1000);
  second.model = "model-b";
  second.previousTurn = first.id;
  second.baseline = first.usage.total;
  second.snapshot(sampleUsage(1400, 230));
  second.finish("completed", 1000);
  j.finish("thread", second, undefined, midnight + 2000);
  j.amendSnapshot("thread", "t1", sampleUsage(900, 150));
  const values = daily(j.entries),
    times = periods(midnight + 3000);
  assert.equal(values.get("2026-05-31").tokens, 900);
  assert.equal(values.get("2026-06-01").tokens, 500);
  for (const key of ["today", "week", "month"])
    assert.equal(
      summary(j.entries.filter((r) => r.end >= times[key])).tokens,
      500,
    );
  assert.deepEqual(
    [...summary(j.entries).models],
    [
      ["model-a", 900],
      ["model-b", 500],
    ],
  );
  assert.equal(summary(j.entries).tokens, 1400);
});

test("after a native handoff a sparse resume reads history before sending the stored prompt", async () => {
  const a = account();
  const entry = { id: "thread", cwd: "D:/src", name: "prior", updatedAt: 0 };
  const old = { id: "prev", status: "completed", items: [] };
  const remote = {
    id: "native",
    status: "completed",
    items: [{ id: "i", type: "agentMessage", text: "remote text" }],
  };
  a.applyHistory(entry, { ...entry, turns: [old] });
  a.nativeThread = "thread";
  const calls = replyOn(a, (p) => {
    if (p.method === "thread/resume")
      return setupThread("thread", {
        thread: { id: "thread", cwd: entry.cwd },
      });
    if (p.method === "thread/read")
      return { thread: { ...entry, turns: [old, remote] } };
    return { turn: { id: "new" } };
  });
  a.chat.draft = "my draft";
  await a.send();
  assert.deepEqual(
    calls.map((p) => p.method),
    ["thread/resume", "thread/read"],
  );
  assert.equal(a.chat.messages.at(-1).text, "remote text");
  assert.equal(a.chat.draft, "my draft");
  assert.equal(a.nativeThread, null);
  assert.ok(!a.chat.writable);
  await a.send();
  assert.equal(calls.at(-1).params.threadId, "thread");
  assert.equal(a.turn, "new");
});

test("a binding changed by another window cannot be bypassed by reconnecting the stale profile", async () => {
  const a = account();
  a.ready = false;
  const calls = replyOn(a, (p) =>
    p.method === "account/read"
      ? { account: { email: "a@example.test", type: "chatgpt" } }
      : { data: [] },
  );
  a.bindingConflict = true;
  assert.equal(await a.connect(), false);
  assert.equal(calls.length, 0);
  assert.ok(a.hideHistory);
});

test("unknown interactive requests prompt a manual check and never grant permission", async () => {
  const a = account();
  prepare(a);
  const calls = replyOn(a, (p) =>
    p.method === "turn/start" ? { turn: { id: "t1" } } : undefined,
  );
  await a.send();
  for (const method of [
    "item/permissions/requestApproval",
    "item/tool/requestUserInput",
  ]) {
    a.receive({ method, id: 47, params: { turnId: "t1", threadId: "thread" } });
    assert.equal(calls.at(-1).error?.code, -32601);
    assert.equal(a.approval.length, 0);
    assert.match(a.error, /未授权/);
  }
});

test("file approvals use current item paths and cannot accept a stale file list", async () => {
  const a = account();
  prepare(a);
  const calls = replyOn(a, (p) =>
    p.method === "turn/start" ? { turn: { id: "t1" } } : undefined,
  );
  await a.send();
  const request = {
    method: "item/fileChange/requestApproval",
    id: 61,
    params: {
      threadId: "thread",
      turnId: "t1",
      itemId: "x",
      reason: "need write access",
    },
  };
  a.receive(request);
  await a.decide(true);
  assert.equal(a.approvalAction(request).allowed, false);
  const changes = [
    { kind: { type: "delete" }, path: "D:/src/first", diff: "private diff" },
  ];
  notify(a, "item/fileChange/patchUpdated", {
    turnId: "other",
    itemId: "x",
    changes,
  });
  notify(a, "item/fileChange/patchUpdated", {
    turnId: "t1",
    itemId: "y",
    changes,
  });
  assert.equal(a.approvalAction(request).allowed, false);
  notify(a, "item/started", {
    turnId: "t1",
    item: { id: "x", type: "fileChange", changes },
  });
  const old = a.approvalAction(request);
  assert.ok(old.allowed);
  assert.match(old.details, /删除.*first/);
  assert.doesNotMatch(old.details, /private diff/);
  notify(a, "item/fileChange/patchUpdated", {
    turnId: "t1",
    itemId: "x",
    changes: [
      {
        kind: { type: "update", move_path: "D:/src/second" },
        path: "D:/src/first",
      },
    ],
  });
  await a.decide(true, request, old.details);
  assert.equal(
    calls.some((p) => p.result?.decision),
    false,
  );
  const updated = a.approvalAction(request);
  assert.match(updated.details, /first.*→.*second/);
  await a.decide(true, request, updated.details);
  assert.equal(calls.at(-1).result.decision, "accept");
  notify(a, "item/completed", {
    turnId: "t1",
    item: { id: "x", type: "fileChange", changes: [] },
  });
  assert.equal(a.approvalAction(request).allowed, false);
});

test("a changed then restored approval invalidates both decisions made against the original version", async () => {
  const a = account();
  prepare(a);
  const calls = replyOn(a, (p) =>
    p.method === "turn/start" ? { turn: { id: "t" } } : undefined,
  );
  await a.send();
  const patch = (path) =>
    notify(a, "item/fileChange/patchUpdated", {
      turnId: "t",
      itemId: "file",
      changes: [{ kind: { type: "add" }, path }],
    });
  patch("D:/src/a");
  const req = {
    id: 711,
    method: "item/fileChange/requestApproval",
    params: { threadId: "thread", turnId: "t", itemId: "file" },
  };
  a.receive(req);
  const revision = a.approvalRevision,
    details = a.approvalAction(req).details;
  patch("D:/src/b");
  patch("D:/src/a");
  assert.equal(a.approvalAction(req).details, details);
  for (const allow of [true, false])
    await a.decide(allow, req, details, revision);
  assert.equal(calls.length, 1);
  await a.decide(false, req, details, a.approvalRevision);
  assert.equal(calls.at(-1).result.decision, "decline");
});

const pendingHistory = (turns = [], type = "idle") => ({
  id: "thread",
  cwd: "D:/src",
  status: { type },
  turns,
});
const matchingTurn = (id, status = "inProgress") => ({
  id,
  status,
  items: [{ type: "userMessage", content: [{ type: "text", text: "once" }] }],
});
test("a conflicting late receipt suspends control and rechecks the exact ID before replaying any approvals", async () => {
  await withMemoryStorage(async () => {
    const a = account(),
      other = matchingTurn("other-window"),
      own = matchingTurn("confirmed");
    const history = pendingHistory([other], "active");
    const calls = await expireSubmission(a, history, []);
    const id = calls[0].id;
    assert.equal(a.chat.pendingCheck.candidate, other.id);
    a.receive(approvalFor(other.id, 901));
    await a.decide(true);
    await a.stop();
    assert.equal(a.turn, "");
    a.receive({ id, result: { turn: own } });
    a.receive(approvalFor(own.id, 902));
    await tick();
    assert.equal(a.chat.pendingCheck.conflict, true);
    assert.equal(a.chat.pendingCheck.turnId, own.id);
    assert.equal(a.approval.length, 0);
    assert.equal(calls.filter((p) => p.method === "thread/read").length, 2);
    assert.ok(calls.some((p) => p.id === 901 && p.error?.code === -32601));
    await a.decide(true);
    await a.stop();
    await a.send();
    assert.ok(
      !calls.some((p) => p.method === "turn/interrupt" || p.result?.decision),
    );
    history.turns.push(own);
    await a.checkSubmission();
    assert.equal(a.turn, "");
    other.status = "completed";
    await a.checkSubmission();
    assert.equal(a.turn, own.id);
    assert.deepEqual(
      a.approval.map((r) => r.id),
      [902],
    );
    await a.decide(true);
    write = (p) => {
      calls.push(p);
      if (p.method) a.receive({ id: p.id, result: { data: [] } });
    };
    await a.stop();
    assert.equal(calls.at(-1).params.turnId, own.id);
    notify(a, "turn/completed", { turn: { ...own, status: "completed" } });
    await tick();
    assert.ok(!a.busy);
    assert.deepEqual(
      calls.filter((p) => p.result?.decision).map((p) => p.id),
      [902],
    );
    assert.equal(calls.filter((p) => p.method === "turn/start").length, 1);
    const output = a.trace.export();
    assert.doesNotMatch(output, /once|echo mock|D:\/src/);
    const rows = JSON.parse(output).events;
    for (const [event, turnId] of [
      ["candidate", other.id],
      ["late_response", own.id],
      ["turn_conflict", own.id],
      ["accepted", own.id],
      ["after", own.id],
    ])
      assert.ok(
        rows.some((row) => row.event === event && row.turnId === turnId),
        event,
      );
    assert.ok(
      !rows.some((row) => row.event === "accepted" && row.turnId === other.id),
    );
  });
});
test("late success after review locks the original chat, including after switching, and preserves edits", async () => {
  for (const next of ["once", "edited draft"])
    for (const switched of [true, false]) {
      const a = account(),
        b = account("B"),
        history = pendingHistory();
      const calls = await expireSubmission(a, history, []);
      const c = a.chat;
      await a.reviewSubmission();
      assert.equal(c.draft, "once");
      if (next !== "once") c.draft = next;
      if (switched) a.fresh("D:/another");
      const late = matchingTurn("late");
      a.receive({ id: calls[0].id, result: { turn: late } });
      assert.equal(c.pendingCheck.turnId, "late");
      assert.equal(c.draft, next);
      assert.ok(!b.sendBlocked);
      history.turns = [late];
      if (switched) {
        assert.ok(!a.sendBlocked && a.chat !== c);
        await a.open({ id: c.id, cwd: c.dir });
      }
      assert.ok(a.sendBlocked);
      await a.send();
      await a.checkSubmission();
      assert.equal(c.pendingCheck.idle, false);
      late.status = "completed";
      await a.checkSubmission();
      await a.reviewSubmission();
      assert.ok(!a.sendBlocked);
      assert.equal(c.draft, next === "once" ? "" : next);
      assert.equal(calls.filter((p) => p.method === "turn/start").length, 1);
    }
});
test("a stale idle result cannot release a submission after the matching late response", async () => {
  const a = account(),
    history = pendingHistory();
  const calls = await expireSubmission(a, history, []);
  let unblock;
  write = (p) => {
    unblock = () => a.receive({ id: p.id, result: { thread: history } });
  };
  const review = a.reviewSubmission();
  a.receive({ id: calls[0].id, result: { turn: matchingTurn("mine") } });
  unblock();
  await review;
  assert.ok(a.busy && a.turn === "mine" && !a.chat.pendingCheck);
});
test("a late response received while another task runs never takes it over", async () => {
  const a = account(),
    history = pendingHistory();
  const calls = await expireSubmission(a, history, []);
  await a.reviewSubmission();
  replyOn(a, (p) =>
    p.method === "thread/resume"
      ? setupThread("thread")
      : p.method === "turn/start"
        ? { turn: matchingTurn("next") }
        : { data: [] },
  );
  a.chat.draft = "next";
  await a.send();
  a.receive({ id: calls[0].id, result: { turn: matchingTurn("older") } });
  assert.equal(a.turn, "next");
  notify(a, "turn/completed", { turn: matchingTurn("next", "completed") });
  assert.ok(!a.busy && a.sendBlocked && a.chat.pendingCheck.turnId === "older");
});
test("recovered latest usage denial triggers a new quota read and ignores an unconfirmed balance", async () => {
  for (const confirmed of [true, false]) {
    const a = account(),
      history = pendingHistory();
    a.usage.update({ primary: { usedPercent: 32 } }, true, true);
    const calls = await expireSubmission(a, history, []);
    const denied = {
      ...matchingTurn("denied", "failed"),
      error: { codexErrorInfo: "usageLimitExceeded" },
    };
    if (confirmed)
      a.receive({ id: calls[0].id, result: { turn: matchingTurn("denied") } });
    if (confirmed) {
      await a.close();
      a.ready = true;
      a.epoch = "new";
    }
    history.turns = [denied];
    let allowed;
    const check = replyOn(a, (p) =>
      p.method === "thread/read"
        ? { thread: history }
        : p.method === "account/rateLimits/read"
          ? {
              ordinaryUsageAllowed: allowed,
              rateLimits: { primary: { usedPercent: 32 } },
            }
          : { data: [] },
    );
    await a.checkSubmission();
    await tick();
    assert.ok(a.quotaBlocked);
    await a.reviewSubmission();
    await a.send();
    assert.equal(
      check.filter((p) => p.method === "account/rateLimits/read").length,
      1,
    );
    assert.ok(a.quotaBlocked && a.sendBlocked);
    assert.equal(a.chat.draft, "once");
    assert.equal(
      a.journal.entries[0]?.failure,
      confirmed ? "quota" : undefined,
    );
    assert.ok(!check.some((p) => p.method === "turn/start"));
    await a.pollQuota(Date.now() + 301000);
    assert.ok(
      a.quotaBlocked,
      "an unqualified periodic balance is still not confirmation",
    );
    allowed = true;
    await a.refreshQuota();
    assert.equal(a.quota, 68);
    assert.ok(!a.sendBlocked);
  }
});
test("a named Codex period cannot recover through a different service or missing duration", async () => {
  const a = account();
  const snap = (limitId, windowDurationMins, usedPercent = 30) => ({
    limitId,
    primary: { windowDurationMins, usedPercent },
  });
  a.usage.update(snap("codex", 10080, 100), true, true);
  replyOn(a, () => ({
    rateLimits: snap(undefined, 10080),
    rateLimitsByLimitId: { other: snap("other", 10080) },
    ordinaryUsageAllowed: true,
  }));
  await a.refreshQuota();
  assert.ok(a.quotaBlocked && a.quotaError);
  for (const data of [
    snap("other", 10080),
    snap("codex", null),
    snap("codex", undefined),
    snap("codex", 300),
  ]) {
    replyOn(a, () => ({ rateLimits: data, ordinaryUsageAllowed: true }));
    await a.refreshQuota();
    assert.ok(a.quotaBlocked && a.quota === 0);
  }
  replyOn(a, () => ({
    rateLimits: snap("other", 10080),
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex",
        primary: { windowDurationMins: 300, usedPercent: 20 },
        secondary: { windowDurationMins: 10080, usedPercent: 30 },
      },
    },
    ordinaryUsageAllowed: true,
  }));
  await a.refreshQuota();
  assert.equal(a.quota, 70);
});

test("an empty historical thread or a native takeover never implies a zero token baseline", async () => {
  for (const takeover of [true, false]) {
    const a = account();
    const entry = { id: "thread", cwd: "D:/src" };
    const history = { ...entry, turns: [], status: { type: "idle" } };
    const calls = replyOn(a, (p) => {
      if (p.method === "thread/start") {
        a.usage.exhaust();
        return setupThread("thread");
      }
      if (p.method === "thread/resume") return setupThread("thread");
      if (p.method === "thread/read") return { thread: history };
      if (p.method === "turn/start") return { turn: { id: "mine" } };
      return { data: [] };
    });
    if (takeover) {
      a.fresh(entry.cwd);
      a.chat.draft = "first";
      await a.send();
      assert.ok(a.chat.firstTurnUnused);
      a.usage.update({ primary: { usedPercent: 10 } }, true, true);
      notify(a, "thread/closed", {});
      native = () => {};
      await a.openNative();
      assert.ok(!a.chat.firstTurnUnused);
    } else a.applyHistory(entry, history);
    a.chat.draft = "ready";
    await a.send();
    assert.equal(a.turn, "mine");
    tokens(a, "mine", sampleUsage(1500, 300, 320));
    notify(a, "turn/completed", { turn: { id: "mine", status: "completed" } });
    assert.ok(a.journal.entries[0].partial);
    assert.equal(a.journal.entries[0].counts.totalTokens, 320);
    assert.equal(
      calls.filter((p) => p.method === "thread/start").length,
      +takeover,
    );
  }
});
test("dismissing the native banner does not erase a per-thread requirement to read missing history", async () => {
  const a = account(),
    entry = { id: "thread", cwd: "D:/src" };
  const old = { id: "old", status: "completed", items: [] },
    reply = {
      id: "native",
      status: "completed",
      items: [{ id: "out", type: "agentMessage", text: "added" }],
    };
  a.applyHistory(entry, { ...entry, turns: [old] });
  native = () => {};
  await a.openNative();
  const c = a.chat;
  a.nativeThread = null;
  assert.ok(c.needsHistorySync);
  c.draft = "keep";
  const calls = replyOn(a, (p) =>
    p.method === "thread/resume"
      ? setupThread("thread")
      : { thread: { ...entry, turns: [old, reply] } },
  );
  await a.send();
  assert.deepEqual(
    calls.map((p) => p.method),
    ["thread/resume", "thread/read"],
  );
  assert.equal(c.messages.at(-1).text, "added");
  assert.equal(c.draft, "keep");
  assert.ok(!c.needsHistorySync);
});
test("same tail ID with a changed status or visible reply must be reviewed before sending", async () => {
  for (const [status, text] of [
    ["inProgress", "final"],
    ["completed", "partial"],
    ["inProgress", "partial"],
  ]) {
    const a = account(),
      entry = { id: "thread", cwd: "D:/src" };
    const tail = (s, x) => ({
      id: "tail",
      status: s,
      items: [{ id: "item", type: "agentMessage", text: x }],
    });
    a.applyHistory(entry, { ...entry, turns: [tail(status, text)] });
    a.chat.draft = "next";
    const calls = replyOn(a, (p) =>
      p.method === "thread/resume"
        ? setupThread("thread", {
            thread: { ...entry, turns: [tail("completed", "final")] },
          })
        : { turn: { id: "followup" } },
    );
    await a.send();
    assert.equal(a.turn, "");
    assert.equal(a.chat.messages.at(-1).text, "final");
    assert.equal(a.chat.draft, "next");
    assert.match(a.chat.sendError, /已同步/);
    await a.send();
    assert.equal(a.turn, "followup");
    assert.equal(calls.filter((p) => p.method === "turn/start").length, 1);
  }
});
test("pre-ack progress bursts cannot displace a terminal result, quota error or revocation", async () => {
  for (const n of [255, 256, 257, 2500])
    for (const coalesce of [true, false]) {
      const a = account();
      prepare(a);
      const calls = replyOn(a, (p) =>
        p.method === "thread/list" ? { data: [] } : undefined,
      );
      const sending = a.send();
      await tick();
      a.receive(approvalFor("mine", 234));
      notify(a, "serverRequest/resolved", { requestId: 234 });
      for (let i = 0; i < n; i++) {
        if (coalesce)
          notify(a, "turn/plan/updated", {
            turnId: "mine",
            plan: [{ step: String(i), status: "pending" }],
          });
        else
          notify(a, "item/started", {
            turnId: "mine",
            item: { type: "commandExecution", id: "step-" + i },
          });
      }
      assert.ok(a.earlyPackets.length <= (coalesce ? 1 : 256));
      const result = { id: "mine", status: "failed" };
      notify(a, "error", {
        turnId: "mine",
        willRetry: false,
        error: { codexErrorInfo: "usageLimitExceeded" },
      });
      notify(a, "turn/completed", { turn: result });
      a.receive({
        id: calls[0].id,
        result: { turn: { id: "mine", status: "inProgress" } },
      });
      await sending;
      notify(a, "turn/completed", { turn: result });
      assert.equal(a.approval.length, 0);
      assert.ok(!a.busy && a.quotaBlocked);
      assert.equal(a.journal.count, 1);
      assert.equal(a.journal.entries[0].failure, "quota");
      assert.equal(calls.filter((p) => p.method === "thread/list").length, 1);
      assert.equal(a.earlyPackets.length + a.earlyResults.size, 0);
      assert.ok(!calls.some((p) => p.id === 234));
    }
});
test("bounded overflow rechecks only the acknowledged ID and tolerates a simultaneous completion", async () => {
  for (const raced of [true, false]) {
    const a = account();
    prepare(a);
    const calls = replyOn(a, (p) =>
      p.method === "thread/list" ? { data: [] } : undefined,
    );
    const sending = a.send();
    await tick();
    for (let i = 0; i < 300; i++)
      notify(a, "item/started", {
        turnId: "ack",
        item: { type: "commandExecution", id: String(i) },
      });
    notify(a, "turn/completed", {
      turn: { id: "foreign", status: "completed" },
    });
    a.receive({
      id: calls[0].id,
      result: { turn: { id: "ack", status: "inProgress" } },
    });
    await sending;
    const read = calls.find((p) => p.method === "thread/read");
    assert.equal(read.params.threadId, "thread");
    assert.ok(a.busy && a.turn === "ack");
    const turn = {
      id: "ack",
      status: "completed",
      items: [{ id: "ans", type: "agentMessage", text: "hello" }],
    };
    if (raced) notify(a, "turn/completed", { turn });
    a.receive({ id: read.id, result: { thread: pendingHistory([turn]) } });
    await tick();
    if (!raced) assert.equal(a.chat.messages.at(-1).text, "hello");
    assert.ok(!a.busy);
    assert.equal(a.journal.count, 1);
    assert.equal(calls.filter((p) => p.method === "thread/list").length, 1);
  }
});

test("profile removal rolls back each staging failure and does not start cleanup", async () => {
  const { ProfileWriter, defaults, loadProfiles, storeProfiles } =
    await import("../src/profiles.ts");
  for (const key of [
    "hubRemoved22:b",
    "hubProfilesPending",
    "hubProfilesBackup",
    "hubProfiles",
  ]) {
    const s = fakeStorage(),
      profiles = defaults();
    profiles[1].ownerHash = "b".repeat(64);
    storeProfiles(s, profiles);
    const writer = new ProfileWriter(profiles);
    const set = s.setItem,
      old = [...s.map.entries()];
    const called = [];
    s.setItem = (k, v) => {
      if (k === key) throw Error("full");
      set(k, v);
    };
    await assert.rejects(
      () => writer.remove(profiles[1], async (...args) => called.push(args), s),
      /full/,
    );
    assert.deepEqual(loadProfiles(s).rows, profiles);
    assert.deepEqual([...s.map.entries()], old);
    assert.deepEqual(called, []);
    s.setItem = set;
    assert.ok(
      await writer.remove(
        profiles[1],
        async (...args) => {
          assert.deepEqual(loadProfiles(s).rows, [profiles[0]]);
          assert.equal(
            s.getItem("hubProfiles"),
            s.getItem("hubProfilesBackup"),
          );
          called.push(args);
        },
        s,
      ),
    );
    assert.deepEqual(called, [["b", profiles[1].ownerHash]]);
    assert.equal(s.getItem("hubRemoved22:b"), null);
  }
});
test("an interrupted removal resumes under the same owner, never a reused label or the last account", async () => {
  const { ProfileWriter, defaults, loadProfiles, storeProfiles } =
    await import("../src/profiles.ts");
  for (const reused of [false, true]) {
    const s = fakeStorage(),
      profiles = defaults(),
      owner = "b".repeat(64);
    profiles[1].ownerHash = owner;
    storeProfiles(s, profiles);
    const writer = new ProfileWriter(profiles);
    assert.equal(
      await writer.remove(
        profiles[1],
        async () => {
          throw Error("database unavailable");
        },
        s,
      ),
      false,
    );
    assert.equal(s.getItem("hubRemoved22:b"), owner);
    const remaining = loadProfiles(s).rows;
    assert.deepEqual(remaining, [profiles[0]]);
    await assert.rejects(
      () => writer.remove(profiles[0], async () => assert.fail(), s),
      /至少保留/,
    );
    await assert.rejects(() => writer.write(profiles, s), /清理/);
    if (reused)
      storeProfiles(s, [
        profiles[0],
        { ...profiles[1], ownerHash: "c".repeat(64) },
      ]);
    const next = new ProfileWriter(loadProfiles(s).rows);
    const cleaned = [];
    for (let i = 0; i < 2; i++)
      assert.ok(
        await next.retryRemovals(async (...args) => cleaned.push(args), s),
      );
    assert.deepEqual(cleaned, reused ? [] : [["b", owner]]);
    assert.equal(s.getItem("hubRemoved22:b"), null);
  }
});
test("a profile removal cannot follow an identity change or undo another window's edits", async () => {
  const { ProfileWriter, defaults, loadProfiles, storeProfiles } =
    await import("../src/profiles.ts");
  const s = fakeStorage(),
    profiles = defaults(),
    writer = new ProfileWriter(profiles);
  const newer = defaults();
  newer[0].name = "renamed";
  newer[1].ownerHash = "b".repeat(64);
  storeProfiles(s, newer);
  await assert.rejects(
    () => writer.remove(profiles[1], async () => assert.fail(), s),
    /身份/,
  );
  assert.deepEqual(loadProfiles(s).rows, newer);
  await writer.remove(newer[1], async () => {}, s);
  assert.deepEqual(loadProfiles(s).rows, [newer[0]]);
});

test("a manually retyped identical prompt after release survives a late success", async () => {
  const a = account(),
    history = pendingHistory();
  const calls = await expireSubmission(a, history, []);
  await a.reviewSubmission();
  a.chat.draft = "revised";
  a.chat.draft = "once";
  const turn = matchingTurn("late", "completed");
  history.turns = [turn];
  a.receive({ id: calls[0].id, result: { turn } });
  await a.checkSubmission();
  await a.reviewSubmission();
  assert.equal(a.chat.draft, "once");
  assert.ok(!a.sendBlocked);
});

test("an exact terminal receipt frees only the account while conflicting history is active", async () => {
  for (const order of [
    "event-before",
    "event-after",
    "terminal-reply",
    "history-only",
  ]) {
    const a = account(),
      candidate = matchingTurn("foreign"),
      own = matchingTurn("mine", "completed");
    const history = pendingHistory([candidate], "active");
    const calls = await expireSubmission(a, history, []);
    const end = () => notify(a, "turn/completed", { turn: own });
    a.receive(approvalFor("mine", 906));
    if (order === "event-before") end();
    if (order === "history-only") history.turns.push(own);
    a.receive({
      id: calls[0].id,
      result: { turn: order === "terminal-reply" ? own : matchingTurn("mine") },
    });
    if (order === "event-after") end();
    await tick();
    assert.ok(!a.busy && !a.turn && a.sendBlocked, order);
    assert.equal(a.approval.length, 0);
    assert.equal(a.chat.pendingCheck.turnId, "mine");
    assert.ok(!a.chat.pendingCheck.idle);
    assert.equal(a.journal.count, 1);
    assert.equal(a.journal.entries[0].turn, "mine");
    await a.decide(true);
    await a.stop();
    await a.send();
    assert.ok(
      !calls.some((p) => p.result?.decision || p.method === "turn/interrupt"),
    );
    assert.equal(calls.filter((p) => p.method === "turn/start").length, 1);
    const original = a.chat;
    a.fresh("D:/other");
    assert.ok(!a.busy && !a.sendBlocked);
    history.turns = [{ ...candidate, status: "completed" }, own];
    history.status.type = "idle";
    await a.open({ id: original.id, cwd: original.dir });
    await a.checkSubmission();
    await a.reviewSubmission();
    assert.ok(!a.sendBlocked);
    assert.equal(a.journal.count, 1);
  }
});

// Alpha 23: the native app, other windows and RPC replies can progress independently.
test("Skydive uses only the active handle and never forwards a thread or a prompt", async () => {
  await withMemoryStorage(async () => {
    for (const mode of [
      "activated",
      "isolated",
      "failure",
      "timeout",
      "cancel",
    ]) {
      const a = account(mode);
      prepare(a, "personal prompt");
      const seen = [];
      const prev = window.confirm;
      try {
        window.confirm = () => mode !== "cancel";
        native = (name, args) => {
          seen.push([name, args]);
          if (name === "open_skydive") {
            if (mode === "failure")
              throw Error(
                "Windows 未能激活 Skydive（0x80070490），请检查更新。",
              );
            if (mode === "timeout")
              throw Error("Skydive 启动超时，请先查看任务栏。");
            return mode;
          }
          return "requested";
        };
        await a.openSkydive();
        const base = { key: a.key, epoch: a.epoch };
        assert.deepEqual(
          seen,
          mode === "cancel"
            ? []
            : mode === "isolated"
              ? [
                  ["open_skydive", base],
                  ["open_native", { ...base, threadId: null }],
                ]
              : [["open_skydive", base]],
        );
        assert.equal(a.chat.draft, "personal prompt");
        assert.equal(a.nativeOpening, false);
        if (mode === "cancel") {
          assert.ok(a.chat.attached);
          continue;
        }
        assert.ok(!a.chat.attached && a.chat.needsHistorySync);
        if (mode === "failure" || mode === "timeout")
          assert.match(a.error, /Skydive/);
        else assert.match(a.nativeHint, /Skydive/);
        const exported = a.trace.export();
        assert.doesNotMatch(
          exported,
          /personal prompt|D:\/src|test-|Windows|任务栏/,
        );
        const row = JSON.parse(exported).events.at(-1);
        assert.equal(row.event, "skydive");
        assert.equal(row.status, mode === "failure" ? "error" : mode);
        if (mode === "failure") assert.equal(row.code, 0x80070490);
      } finally {
        window.confirm = prev;
      }
    }
  });
});
test("remote occupancy blocks thread handoff with an explanation until release", async () => {
  const a = account();
  prepare(a);
  a.chat.otherWindow = true;
  let opened = 0;
  native = () => {
    opened++;
  };
  assert.match(a.nativeThreadBlock, /另一窗口/);
  await a.openNative();
  assert.equal(opened, 0);
  a.chat.otherWindow = false;
  await a.openNative();
  assert.equal(opened, 1);
});
test("native home or unsolicited progress forces a new check before continuing", async () => {
  for (const mode of ["home", "started", "completed", "direct"]) {
    const a = account("a");
    const events = mockLive(a);
    await a.send();
    await tick();
    events.length = 0;
    const c = a.chat;
    c.draft = "next";
    const remote = matchingTurn(
      "remote",
      mode === "completed" ? "completed" : "inProgress",
    );
    if (mode === "home" || mode === "direct") {
      await a.openNative(mode === "home");
      assert.ok(events.some((e) => e[0] === "account/read"));
      assert.equal(
        events.find((e) => e[0] === "open_native")[1].threadId,
        mode === "home" ? null : "thread",
      );
    } else notify(a, "turn/" + mode, { turn: remote });
    assert.ok(c.needsHistorySync && !c.attached, mode);
    const h = pendingHistory(
      [matchingTurn(c.boundary.last, "completed"), remote],
      mode === "completed" ? "idle" : "active",
    );
    const calls = replyOn(a, (p) =>
      p.method === "thread/resume"
        ? setupThread("thread", { thread: h })
        : p.method === "thread/read"
          ? { thread: h }
          : { turn: matchingTurn("unexpected") },
    );
    await a.send();
    await tick();
    assert.ok(calls.some((p) => p.method === "thread/resume"));
    assert.equal(
      calls.filter((p) => p.method === "turn/start").length,
      0,
      mode,
    );
    assert.equal(c.draft, "next");
  }
});
const qaEntry = { id: "thread", cwd: "D:/src", name: "prior" };
const qaHistory = () =>
  pendingHistory(
    ["past", "last"].map((id) => ({
      id,
      status: "completed",
      items: [{ type: "agentMessage", text: "old " + id }],
    })),
  );
test("full history wins over a truncated resume even if the last ID matches", async () => {
  for (const mode of [
    "full",
    "partial",
    "new",
    "still-partial",
    "ordinary",
    "empty",
  ]) {
    const a = account(),
      h = qaHistory();
    a.applyHistory(qaEntry, h);
    a.chat.draft = "new";
    native = () => true;
    if (mode !== "ordinary") await a.openNative();
    const short = pendingHistory(mode === "empty" ? [] : [h.turns[1]]);
    const calls = replyOn(a, (p) => {
      if (p.method === "thread/resume")
        return setupThread("thread", { thread: mode === "full" ? h : short });
      if (p.method === "thread/read")
        return { thread: mode === "still-partial" ? short : h };
      if (p.method === "turn/start")
        return { turn: matchingTurn(mode === "new" ? "fresh" : "past") };
      if (p.method) return { data: [] };
    });
    await a.send();
    await tick();
    a.receive(approvalFor("past", 800));
    await tick();
    assert.equal(a.chat.boundary.count, 2, mode);
    assert.ok(a.chat.seenTurn("past"), mode);
    assert.equal(a.approval.length, 0, mode);
    assert.equal(a.turn, mode === "new" ? "fresh" : "", mode);
    if (mode !== "new") {
      await a.stop();
      assert.ok(!calls.some((p) => p.method === "turn/interrupt"));
    }
    if (mode === "still-partial") {
      assert.ok(!calls.some((p) => p.method === "turn/start"));
      assert.equal(a.chat.draft, "new");
    }
  }
});
test("in-progress turns before the last one prevent ordinary and native sends", async () => {
  for (const sparse of [false, true]) {
    const a = account(),
      history = qaHistory();
    a.applyHistory(qaEntry, history);
    a.chat.draft = "keep";
    native = () => true;
    if (sparse) await a.openNative();
    const h = qaHistory();
    h.turns[0].status = "inProgress";
    delete h.status;
    const calls = replyOn(a, (p) =>
      p.method === "thread/resume"
        ? setupThread("thread", { thread: sparse ? pendingHistory() : h })
        : p.method === "thread/read"
          ? { thread: h }
          : { turn: matchingTurn("unexpected") },
    );
    await a.send();
    assert.ok(!calls.some((p) => p.method === "turn/start"));
    assert.equal(a.chat.draft, "keep");
    assert.match(a.chat.sendError, /任务进行中/);
  }
});
test("changing a draft's directory needs explicit transfer and resets write access", async () => {
  const prev = window.confirm;
  try {
    for (const choice of ["decline", "accept", "alias"]) {
      const a = account();
      a.applyHistory(qaEntry, qaHistory());
      a.chat.draft = "original";
      a.chat.writable = true;
      let prompts = 0;
      window.confirm = () => {
        prompts++;
        return choice === "accept";
      };
      const target = choice === "alias" ? "d:\\SRC\\" : "D:/another";
      const h = { ...qaHistory(), cwd: target };
      const calls = replyOn(a, (p) =>
        p.method === "thread/read"
          ? { thread: h }
          : p.method === "thread/resume"
            ? setupThread("thread", { thread: h, cwd: target })
            : { turn: matchingTurn("unexpected") },
      );
      await a.open(qaEntry);
      assert.equal(prompts, choice === "alias" ? 0 : 1);
      assert.equal(a.chat.draft, "original");
      if (choice === "decline") {
        await a.send();
        assert.ok(a.failedOpen && a.sendBlocked);
        assert.equal(a.chat.dir, qaEntry.cwd);
      } else {
        assert.equal(a.chat.dir, target);
        assert.ok(!a.chat.writable && !a.failedOpen);
      }
      assert.deepEqual(
        calls.map((p) => p.method),
        ["thread/read"],
      );
    }
  } finally {
    window.confirm = prev;
  }
});
test("historical IDs in late receipts never consume a new question or count it as done", async () => {
  for (const after of [false, true]) {
    const a = account(),
      h = qaHistory();
    const calls = await expireSubmission(a, h, h.turns);
    if (after) await a.reviewSubmission();
    a.receive({ id: calls[0].id, result: { turn: h.turns[0] } });
    await tick();
    await a.checkSubmission();
    assert.match(a.chat.pendingCheck.note, /旧任务/);
    await a.reviewSubmission();
    await tick();
    assert.ok(!a.sendBlocked && !a.busy);
    assert.equal(a.chat.draft, "once");
    assert.equal(a.journal.count, 0);
    assert.equal(calls.filter((p) => p.method === "turn/start").length, 1);
  }
});
test("a stale balance cannot clear exhaustion after a slot change or a manual refresh", async () => {
  for (const mode of ["same", "swapped", "displaced", "cap"]) {
    const a = account();
    prepare(a, "draft");
    const now = Math.floor(Date.now() / 1000);
    const sample = (usedPercent, resetsAt) => ({
      usedPercent,
      resetsAt,
      windowDurationMins: 10080,
    });
    const data = (used, reset) =>
      mode === "cap"
        ? {
            individualLimit: {
              limit: "limited",
              remainingPercent: 100 - used,
              resetsAt: reset,
            },
          }
        : mode === "swapped" && used !== 100
          ? { secondary: sample(used, reset) }
          : { primary: sample(used, reset) };
    let snapshot = data(100, now + 50000);
    const calls = replyOn(a, (p) =>
      p.method === "account/rateLimits/read"
        ? { rateLimits: snapshot, ordinaryUsageAllowed: true }
        : { turn: matchingTurn("wrong") },
    );
    await a.refreshQuota();
    assert.ok(a.quotaBlocked);
    if (mode === "displaced") {
      snapshot = { primary: { usedPercent: 20, windowDurationMins: 300 } };
      await a.refreshQuota();
    }
    for (const reset of [now - 1000, now + 2000]) {
      snapshot = data(7, reset);
      await a.refreshQuota();
      await a.send();
      assert.ok(a.quotaBlocked, mode);
      assert.equal(a.chat.draft, "draft");
      assert.ok(!calls.some((p) => p.method === "turn/start"));
    }
    snapshot = data(7, now + 100000);
    await a.refreshQuota();
    assert.ok(!a.quotaBlocked, mode);
  }
});
test("project writer fingerprints compare Windows paths without revealing paths or blocking siblings", async () => {
  const { projectFingerprints: fp, conflictingPath: matches } =
    await import("../src/threadLock.ts");
  const root = await fp("D:/Team"),
    child = await fp("d:\\team\\Work\\");
  assert.ok(matches(root, child) && matches(child, root));
  assert.ok(matches(child, await fp("D:/team/WORK")));
  assert.ok(!matches(child, await fp("D:/team/other")));
  assert.ok(!matches(root, await fp("D:/TeamX")));
  assert.ok(!JSON.stringify(child).includes("team"));
});

test("fetching a shorter page cannot replace a known native handoff history", async () => {
  for (const cursor of [true, false]) {
    const a = account();
    const h = qaHistory();
    a.applyHistory(qaEntry, h);
    a.chat.draft = "keep";
    native = () => true;
    await a.openNative();
    replyOn(a, () =>
      cursor
        ? { thread: h, turnsBackwardsCursor: "previous-page" }
        : { thread: pendingHistory(h.turns.slice(-1)) },
    );
    await a.open(qaEntry);
    assert.ok(a.failedOpen && a.sendBlocked && a.chat.needsHistorySync);
    assert.equal(a.chat.boundary.count, 2);
    assert.ok(a.chat.seenTurn("past"));
    assert.equal(a.chat.draft, "keep");
    replyOn(a, () => ({ thread: h }));
    await a.open(qaEntry);
    assert.ok(!a.failedOpen && !a.chat.needsHistorySync);
    assert.equal(a.chat.draft, "keep");
  }
});

test("opening the desktop guide leaves a live task running and never retries a failed activation", async () => {
  const a = account();
  prepare(a, "first");
  const calls = replyOn(a, (p) =>
    p.method === "turn/start" ? { turn: matchingTurn("live") } : { data: [] },
  );
  await a.send();
  await tick();
  a.chat.draft = "second";
  const commands = [];
  native = (command, args) => {
    commands.push([command, args.threadId]);
    return "requested";
  };
  await a.openSkydiveGuide();
  assert.deepEqual(commands, [["open_native", null]]);
  assert.ok(a.busy && a.turn === "live" && a.chat.needsHistorySync);
  notify(a, "turn/completed", { turn: matchingTurn("live", "completed") });
  assert.equal(a.chat.draft, "second");
  assert.equal(a.busy, false);
  assert.equal(calls.filter((p) => p.method === "turn/start").length, 1);
  assert.ok(!calls.some((p) => p.method === "turn/interrupt"));
});

const { TeamRun, plan, teamBlock, summaryPrompt } =
  await import("../src/collaboration.ts");
async function collaboration(mode = "read", override = () => undefined) {
  const { ownerHash } = await import("../src/profiles.ts");
  const lead = account("A"),
    peer = account("B"),
    calls = [];
  for (const a of [lead, peer]) {
    a.email = a.key + "@example.test";
    a.profile.ownerHash = await ownerHash(a.profile, a.email);
    a.usage.update({ primary: { usedPercent: 20 } }, true, true);
    a.chat.draft = "private-" + a.key;
  }
  const spec = {
    lead,
    peer,
    mode,
    dir: "D:/src",
    secondDir: "D:/api",
    goal: "排查保存异常",
  };
  native = () => true;
  write = (p, key) => {
    const a = accounts.get(key),
      id = "team-" + key;
    calls.push({ ...p, key });
    if (override(p, a)) return;
    const result = {
      initialize: {},
      "account/read": { account: { type: "chatgpt", email: a.email } },
      "account/rateLimits/read": {
        rateLimits: { primary: { usedPercent: 40 } },
      },
      "thread/list": { data: [] },
      "windowsSandbox/readiness": { status: "ready" },
      "thread/start": setupThread(id, {
        thread: { id, cwd: p.params?.cwd, turns: [] },
        cwd: p.params?.cwd,
        sandbox: {
          type:
            p.params?.sandbox === "workspace-write"
              ? "workspaceWrite"
              : "readOnly",
        },
      }),
      "thread/resume": setupThread(id, {
        thread: {
          id,
          cwd: "D:/src",
          turns: [
            {
              id: "A1",
              status: "completed",
              items: [
                {
                  type: "userMessage",
                  content: [
                    {
                      type: "text",
                      text: calls.find(
                        (c) => c.key === key && c.method === "turn/start",
                      )?.params.input[0].text,
                    },
                  ],
                },
                { type: "agentMessage", text: "result-A" },
              ],
            },
          ],
        },
      }),
      "turn/start": {
        turn: {
          id:
            key +
            calls.filter((c) => c.key === key && c.method === "turn/start")
              .length,
          status: "inProgress",
        },
      },
      "turn/interrupt": {},
    }[p.method];
    if (result) a.receive({ id: p.id, result });
  };
  const complete = (a, status = "completed", text = "result-" + a.key) => {
    const id = a.turn;
    if (status === "completed")
      notify(a, "item/completed", {
        threadId: a.chat.id,
        turnId: id,
        item: { id: "answer-" + id, type: "agentMessage", text },
      });
    notify(a, "turn/completed", {
      threadId: a.chat.id,
      turnId: id,
      turn: {
        id,
        status,
        items: [
          { type: "commandExecution", text: "private-log" },
          { type: "agentMessage", text },
          {
            type: "agentMessage",
            phase: "commentary",
            text: "private-progress",
          },
        ],
      },
    });
  };
  return {
    lead,
    peer,
    spec,
    run: new TeamRun(spec),
    calls,
    complete,
    sent: () => calls.filter((c) => c.method === "turn/start"),
  };
}
test("team plans depend on intent and bound the untrusted summary input", () => {
  assert.notDeepEqual(plan("修复崩溃", "read"), plan("调研选型", "read"));
  assert.notDeepEqual(plan("页面", "read"), plan("撰写文章", "read"));
  assert.match(summaryPrompt("x".repeat(12000) + "secret"), /已截断/);
  assert.doesNotMatch(summaryPrompt("x".repeat(12000) + "secret"), /secret/);
});
test("team sends concurrently, preserves drafts and summarizes only confirmed final output once", async () => {
  const { lead, peer, run, complete, sent, calls } = await collaboration();
  const original = lead.chat,
    other = peer.chat;
  const done = run.start();
  await run.start();
  await tick();
  assert.equal(sent().length, 2);
  assert.notEqual(
    sent()[0].params.input[0].text,
    sent()[1].params.input[0].text,
  );
  assert.equal(lead.canCompose, false);
  lead.fresh("D:/x");
  await peer.send();
  assert.equal(lead.chat.dir, "D:/src");
  complete(peer);
  await tick();
  assert.equal(sent().length, 2);
  assert.ok(peer.occupied);
  complete(lead);
  await tick();
  assert.equal(sent().length, 3);
  const summary = sent()[2];
  assert.equal(summary.key, "A");
  assert.equal(summary.params.threadId, "team-A");
  assert.match(summary.params.input[0].text, /result-B/);
  assert.doesNotMatch(JSON.stringify(sent()), /private-/);
  assert.deepEqual(
    calls
      .filter((p) => p.method === "thread/start")
      .map((c) => c.params.sandbox),
    ["read-only", "read-only"],
  );
  complete(lead, "completed", "final");
  await done;
  assert.equal(run.summary.answer, "final");
  assert.equal(run.phase, "已汇总");
  assert.equal(original.draft, "private-A");
  assert.equal(other.draft, "private-B");
  assert.ok(!lead.occupied && !peer.occupied);
});
test("team blocks identical identities, missing quota, busy accounts and overlapping directories", async () => {
  const { lead, peer, spec, run, sent } = await collaboration("split");
  assert.match(teamBlock({ ...spec, secondDir: spec.dir + "/child" }), /包含/);
  const email = peer.email;
  peer.email = lead.email.toLowerCase();
  assert.match(teamBlock(spec), /独立/);
  peer.email = email;
  lead.busy = true;
  assert.ok(teamBlock(spec));
  lead.busy = false;
  peer.usage.exhaust();
  await run.start();
  assert.match(run.problem, /额度/);
  assert.equal(sent().length, 0);
});
test("team rejects alias directories and rechecks account availability after path validation", async () => {
  for (const pass of [true, false]) {
    const { run, peer, calls } = await collaboration("split");
    native = (cmd) => {
      assert.equal(cmd, "separate_projects");
      if (pass) peer.busy = true;
      return pass;
    };
    await run.start();
    assert.ok(run.problem);
    assert.equal(calls.length, 0);
    assert.equal(peer.chat.draft, "private-B");
  }
});
test("team stops only the outstanding turn and never sends a cancelled summary", async () => {
  const { run, lead, peer, complete, sent, calls } = await collaboration();
  const done = run.start();
  await tick();
  complete(peer);
  await tick();
  run.stop();
  run.stop();
  await tick();
  assert.deepEqual(
    calls.filter((c) => c.method === "turn/interrupt").map((c) => c.key),
    ["A"],
  );
  complete(lead, "interrupted");
  await done;
  assert.equal(run.phase, "已停止");
  assert.equal(sent().length, 2);
  assert.equal(run.parts[1].answer, "result-B");
});
test("team never summarizes a failed, missing, detached or identity-changed response", async () => {
  for (const state of ["failed", "blank", "detached", "identity"]) {
    const { lead, peer, run, sent, complete } = await collaboration();
    const done = run.start();
    await tick();
    if (state === "detached") await peer.close();
    else
      complete(
        peer,
        state === "failed" ? "failed" : "completed",
        state === "blank" ? "" : "peer",
      );
    await tick();
    if (state === "identity") peer.profile.ownerHash = "changed";
    complete(lead);
    await done;
    assert.equal(sent().length, 2, state);
    assert.equal(run.phase, "未汇总", state);
    assert.equal(run.visible, state !== "identity");
    assert.ok(!lead.team && !peer.team);
  }
});
test("team denies recycled thread IDs and preserves the original conversation", async () => {
  const { lead, peer, run, complete, sent } = await collaboration();
  lead.list.push({ id: "team-A", cwd: "D:/src" });
  const done = run.start();
  await tick();
  complete(peer);
  await done;
  assert.deepEqual(
    sent().map((p) => p.key),
    ["B"],
  );
  assert.equal(lead.chat.draft, "private-A");
});
test("team writable modes switch the same primary thread to read-only before synthesis", async () => {
  for (const mode of ["lead", "split"]) {
    const { lead, peer, run, sent, calls, complete } =
      await collaboration(mode);
    const done = run.start();
    await tick();
    assert.equal(lead.chat.writable, true);
    assert.equal(peer.chat.writable, mode === "split");
    assert.equal(peer.chat.dir, mode === "split" ? "D:/api" : "D:/src");
    complete(lead);
    complete(peer);
    for (let i = 0; i < 50 && !lead.turn; i++)
      await new Promise((r) => setTimeout(r, 2));
    assert.equal(
      sent().length,
      3,
      JSON.stringify([
        run.problem,
        run.summary.error,
        lead.error,
        calls.map((c) => c.method),
      ]),
    );
    const resumed = calls.find((p) => p.method === "thread/resume");
    assert.equal(resumed.params.threadId, "team-A");
    assert.equal(resumed.params.sandbox, "read-only");
    complete(lead);
    await done;
    assert.equal(run.phase, "已汇总");
    assert.ok(!lead.chat.writable && !peer.chat.writable);
  }
});

test("team splits explicit lists without dropping items or splitting sequential steps", () => {
  const list = "逐项调研\n1. 安装\n2. 升级\n3. 兼容性\n4. 维护";
  const [a, b] = plan(list, "read");
  assert.match(a, /第 1、3 项/);
  assert.match(b, /第 2、4 项/);
  assert.doesNotMatch(plan("依次完成以下步骤：" + list, "read")[0], /清单第/);
});
test("stop while both turn acknowledgements are pending interrupts only after verified replies", async () => {
  const waiting = [];
  const { lead, peer, run, calls, complete } = await collaboration(
    "read",
    (p, a) => {
      if (p.method !== "turn/start") return;
      waiting.push(() =>
        a.receive({
          id: p.id,
          result: { turn: { id: a.key + "-late", status: "inProgress" } },
        }),
      );
      return true;
    },
  );
  const done = run.start();
  await tick();
  assert.equal(waiting.length, 2);
  run.stop();
  assert.equal(calls.filter((c) => c.method === "turn/interrupt").length, 0);
  waiting.forEach((f) => f());
  await tick();
  assert.deepEqual(
    calls
      .filter((c) => c.method === "turn/interrupt")
      .map((c) => c.params.turnId)
      .sort(),
    ["A-late", "B-late"],
  );
  complete(lead, "interrupted");
  complete(peer, "interrupted");
  await done;
  assert.equal(run.phase, "已停止");
});
test("cancelled setup cannot start a task when a thread allocation arrives late", async () => {
  const waiting = [];
  const { run, sent } = await collaboration("read", (p, a) => {
    if (p.method !== "thread/start") return;
    waiting.push(() =>
      a.receive({ id: p.id, result: setupThread("new-" + a.key) }),
    );
    return true;
  });
  const done = run.start();
  await tick();
  assert.equal(waiting.length, 2);
  run.stop();
  waiting.forEach((f) => f());
  await done;
  assert.equal(sent().length, 0);
});
test("team does not transfer a streaming fragment, commentary or a foreign receipt", async () => {
  const { run, lead, peer, complete, sent } = await collaboration();
  const done = run.start();
  await tick();
  const fields = { threadId: peer.chat.id, turnId: peer.turn };
  notify(peer, "item/completed", {
    ...fields,
    item: {
      type: "agentMessage",
      phase: "commentary",
      id: "note",
      text: "private",
    },
  });
  notify(peer, "item/agentMessage/delta", {
    ...fields,
    itemId: "draft",
    delta: "partial",
  });
  notify(peer, "turn/completed", {
    ...fields,
    turn: {
      id: "unrelated",
      status: "completed",
      items: [{ type: "agentMessage", text: "other" }],
    },
  });
  assert.ok(peer.turn);
  notify(peer, "turn/completed", {
    ...fields,
    turn: { id: peer.turn, status: "completed", items: [] },
  });
  complete(lead);
  await done;
  assert.equal(sent().length, 2);
  assert.equal(run.parts[1].answer, "");
});
test("quota exhaustion while waiting for the peer prevents the third call", async () => {
  const { run, lead, peer, complete, sent } = await collaboration();
  const done = run.start();
  await tick();
  complete(lead);
  lead.usage.exhaust();
  complete(peer);
  await done;
  assert.equal(sent().length, 2);
  assert.match(run.problem, /额度/);
  assert.ok(run.parts.every((p) => p.answer));
});

function confirmedHistory(id = "thread", turn = "t1", text = "recovered") {
  const h = setupThread(id);
  h.thread.turns = [
    {
      id: turn,
      status: "completed",
      items: [
        { type: "agentMessage", id: "item1", phase: "final_answer", text },
      ],
    },
  ];
  return h;
}
test("an idle hint or silence recovers an exact terminal turn once for both starts and resumes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1800000000000 });
  for (const route of ["start", "resume"]) {
    const a = account();
    let running = false;
    const calls = replyOn(a, (p) => {
      if (p.method === "turn/start") running = true;
      return {
        "thread/read": running ? confirmedHistory() : setupThread("thread"),
        "thread/start": setupThread("thread"),
        "thread/resume": setupThread("thread"),
        "turn/start": { turn: { id: "t1", status: "inProgress" } },
        "thread/list": { data: [] },
      }[p.method];
    });
    if (route === "resume")
      await a.open({ id: "thread", cwd: "D:/src", name: "old" });
    else a.fresh("D:/src");
    a.chat.draft = "continue";
    await a.send();
    assert.equal(a.turn, "t1");
    a.chat.draft = "next";
    if (route === "resume")
      notify(a, "thread/status/changed", { status: { type: "idle" } });
    t.mock.timers.tick(route === "resume" ? 1300 : 45001);
    await tick();
    assert.equal(a.busy, false);
    assert.equal(a.chat.id, "thread");
    assert.equal(a.chat.draft, "next");
    assert.equal(a.chat.task.outcome, "completed");
    notify(a, "turn/completed", { turn: { id: "t1", status: "completed" } });
    assert.deepEqual(
      a.chat.messages.filter((m) => m.role === "assistant").map((m) => m.text),
      ["recovered"],
    );
    assert.equal(calls.filter((p) => p.method === "turn/start").length, 1);
    assert.equal(calls.filter((p) => p.method === "thread/fork").length, 0);
    assert.equal(
      calls.filter((p) => p.method === "thread/read").length,
      route === "resume" ? 2 : 1,
    );
  }
});
test("active, mismatched, truncated and stale readbacks never unlock a running task", async () => {
  const a = account();
  prepare(a);
  let history;
  const calls = replyOn(a, (p) =>
    p.method === "turn/start"
      ? { turn: { id: "t1", status: "inProgress" } }
      : p.method === "thread/read"
        ? history
        : { data: [] },
  );
  await a.send();
  const live = confirmedHistory();
  live.thread.status.type = "active";
  live.thread.turns[0].status = "inProgress";
  const wrongFolder = confirmedHistory();
  wrongFolder.thread.cwd = "D:/new";
  const conflict = confirmedHistory();
  conflict.thread.turns[0].items.unshift({
    type: "userMessage",
    content: [{ type: "text", text: "unrelated" }],
  });
  for (history of [
    live,
    confirmedHistory("other"),
    confirmedHistory("thread", "stale"),
    wrongFolder,
    conflict,
    { ...confirmedHistory(), turnsBackwardsCursor: "more" },
  ]) {
    await a.verifyRunning();
    assert.equal(a.busy, true);
    assert.equal(a.turn, "t1");
    assert.equal(a.chat.messages.length, 1);
  }
  assert.ok(a.turnNotice);
  assert.equal(calls.filter((p) => p.method === "turn/interrupt").length, 0);
  history = confirmedHistory();
  await a.verifyRunning();
  assert.equal(a.busy, false);
  assert.equal(a.turnNotice, "");
});
test("a read finishing after a live completion cannot overwrite a newer task or draft", async () => {
  const a = account();
  prepare(a);
  let request;
  let next = 0;
  replyOn(a, (p) => {
    if (p.method === "thread/read") {
      request = p;
      return;
    }
    return p.method === "turn/start"
      ? { turn: { id: "t" + ++next, status: "inProgress" } }
      : { data: [] };
  });
  await a.send();
  const check = a.verifyRunning();
  await a.verifyRunning();
  notify(a, "turn/completed", { turn: { id: "t1", status: "completed" } });
  a.chat.draft = "new";
  await a.send();
  a.receive({ id: request.id, result: confirmedHistory() });
  await check;
  assert.ok(a.busy);
  assert.equal(a.turn, "t2");
  assert.equal(a.chat.messages.at(-1).text, "new");
  notify(a, "turn/completed", { turn: { id: "t2", status: "completed" } });
});
test("completion during an uncertain submission read queues a second read without replay", async () => {
  const a = account();
  prepare(a, "once");
  let req;
  const calls = replyOn(a, (p) => {
    if (p.method === "thread/read") req = p;
  });
  const orig = window.setTimeout;
  let expire;
  window.setTimeout = (fn) => {
    expire = fn;
    return 0;
  };
  let work;
  try {
    work = a.send();
  } finally {
    window.setTimeout = orig;
  }
  expire();
  await work;
  await tick();
  assert.ok(req && a.chat.pendingCheck.checking);
  const first = req.id;
  notify(a, "turn/completed", {
    turnId: "t",
    turn: { id: "t", status: "completed" },
  });
  const history = setupThread("thread");
  history.thread.status.type = "active";
  history.thread.turns = [{ id: "t", status: "inProgress", items: [] }];
  a.receive({ id: first, result: history });
  await tick();
  assert.notEqual(req.id, first);
  a.receive({ id: req.id, result: confirmedHistory("thread", "t") });
  await tick();
  assert.equal(a.chat.pendingCheck.idle, true);
  assert.equal(calls.filter((p) => p.method === "turn/start").length, 1);
  assert.equal(calls.filter((p) => p.method === "thread/read").length, 2);
});
test("terminal-only replies render and final snapshots replace partial text without duplicating items", async () => {
  for (const stream of [false, true]) {
    const a = account();
    prepare(a, "once");
    replyOn(a, (p) =>
      p.method === "turn/start"
        ? { turn: { id: "t1", status: "inProgress" } }
        : { data: [] },
    );
    await a.send();
    if (stream)
      notify(a, "item/agentMessage/delta", {
        turnId: "t1",
        itemId: "item1",
        delta: "rec",
      });
    notify(a, "turn/completed", {
      turnId: "t1",
      turn: confirmedHistory().thread.turns[0],
    });
    assert.equal(a.chat.task.outcome, "completed");
    assert.deepEqual(
      a.chat.messages.filter((m) => m.role === "assistant").map((m) => m.text),
      ["recovered"],
    );
  }
});
test("stop releases only the finished partner while the other side waits for a confirmed outcome", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1800000000000 });
  const { run, lead, peer, calls, complete } = await collaboration(
    "read",
    (p, a) => {
      if (p.method !== "thread/read") return;
      const h = confirmedHistory("team-B", "B1");
      h.thread.turns[0].status = "interrupted";
      h.thread.turns[0].items = [];
      a.receive({ id: p.id, result: h });
      return true;
    },
  );
  const done = run.start();
  await tick();
  complete(lead);
  await tick();
  notify(peer, "thread/closed", { threadId: peer.chat.id });
  run.stop();
  await tick();
  assert.ok(!lead.occupied && peer.occupied);
  assert.equal(peer.turn, "B1");
  lead.fresh("D:/new");
  lead.chat.draft = "keep me";
  t.mock.timers.tick(1600);
  await tick();
  await done;
  assert.equal(run.phase, "已停止");
  assert.ok(!lead.occupied && !peer.occupied);
  assert.equal(lead.chat.draft, "keep me");
  assert.equal(calls.filter((p) => p.method === "turn/start").length, 2);
  assert.equal(calls.filter((p) => p.method === "turn/interrupt").length, 1);
});
test("unconfirmed history releases the finished peer without interrupting the live task", async () => {
  const { run, lead, peer, calls, complete } = await collaboration(
    "read",
    (p, a) => {
      if (p.method !== "thread/read") return;
      a.receive({ id: p.id, result: confirmedHistory("team-B", "wrong") });
      return true;
    },
  );
  const done = run.start();
  await tick();
  complete(lead);
  await tick();
  await peer.verifyRunning();
  await peer.verifyRunning();
  assert.equal(lead.occupied, false);
  assert.equal(peer.turn, "B1");
  complete(peer);
  await done;
  assert.equal(run.phase, "未汇总");
  assert.equal(calls.filter((p) => p.method === "turn/interrupt").length, 0);
});
test("only the exact idle owner releases a CLI writer, retaining the original ID and draft", async () => {
  const { ownerHash } = await import("../src/profiles.ts");
  const { threadKey } = await import("../src/threadLock.ts");
  const a = account("a");
  const events = mockLive(a);
  a.profile.ownerHash = await ownerHash(a.profile, a.email);
  await a.send();
  await tick();
  a.chat.draft = "next";
  const ticket = threadKey(a.profile.ownerHash, "thread");
  assert.equal(await a.releaseIdleWriter(threadKey("wrong", "thread")), false);
  assert.equal(
    await a.releaseIdleWriter(threadKey(a.profile.ownerHash, "other")),
    false,
  );
  assert.equal(await a.releaseIdleWriter(), false);
  a.busy = true;
  assert.equal(await a.releaseIdleWriter(ticket), false);
  a.busy = false;
  a.chat.pendingCheck = {};
  assert.equal(await a.releaseIdleWriter(ticket), false);
  a.chat.pendingCheck = undefined;
  assert.equal(await a.releaseIdleWriter(ticket), true);
  assert.equal(a.chat.draft, "next");
  assert.equal(a.chat.id, "thread");
  assert.equal(a.chat.attached, false);
  assert.equal(a.chat.needsHistorySync, true);
  assert.equal(events.filter(([m]) => m === "disconnect").length, 1);
  assert.equal(events.filter(([m]) => m === "turn/start").length, 1);
});
test("a late team receipt updates its own row without triggering a new summary", async () => {
  let lost;
  const { run, lead, peer, complete, calls } = await collaboration(
    "read",
    (p, a) => {
      if (p.method !== "turn/start" || a.key !== "B") return;
      lost = p.id;
      return true;
    },
  );
  const old = window.setTimeout,
    clear = window.clearTimeout;
  const handlers = new Map();
  window.setTimeout = (fn, ms) => {
    const k = {};
    handlers.set(k, fn);
    return k;
  };
  window.clearTimeout = (k) => handlers.delete(k);
  try {
    const pending = run.start();
    await tick();
    complete(lead);
    await tick();
    assert.ok(lost);
    for (const fn of [...handlers.values()]) fn();
    await tick();
    await pending;
    const lookup = calls.find(
      (p) => p.method === "thread/read" && p.key === "B",
    );
    if (lookup)
      peer.receive({
        id: lookup.id,
        result: {
          thread: {
            id: peer.chat.id,
            cwd: peer.chat.dir,
            turns: [],
            status: { type: "idle" },
          },
        },
      });
    peer.receive({
      id: lost,
      result: { turn: { id: "B1", status: "inProgress" } },
    });
    await tick();
    assert.equal(run.parts[1].status, "执行中");
    assert.equal(peer.team, undefined);
    complete(peer);
    await tick();
    assert.equal(run.parts[1].status, "已完成");
    assert.equal(run.parts[1].answer, "result-B");
    assert.equal(run.phase, "未汇总");
    assert.equal(calls.filter((p) => p.method === "turn/start").length, 2);
  } finally {
    window.setTimeout = old;
    window.clearTimeout = clear;
  }
});

test("a waiting approval survives a long silent interval and only its own final receipt settles it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1800000000000 });
  const a = account();
  prepare(a);
  const active = confirmedHistory();
  active.thread.status.type = "active";
  active.thread.turns[0].status = "inProgress";
  const calls = replyOn(
    a,
    (p) =>
      ({
        "turn/start": { turn: { id: "t1", status: "inProgress" } },
        "thread/read": active,
        "thread/list": { data: [] },
      })[p.method],
  );
  await a.send();
  a.receive({
    method: "item/commandExecution/requestApproval",
    id: 77,
    params: { threadId: "thread", turnId: "t1", command: "echo ok" },
  });
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(60000);
    await tick();
  }
  assert.equal(a.approval.length, 1);
  assert.equal(a.turn, "t1");
  assert.equal(
    calls.filter((p) => p.method === "turn/interrupt" || p.id === 77).length,
    0,
  );
  assert.equal(calls.filter((p) => p.method === "turn/start").length, 1);
  notify(a, "turn/completed", { turn: { id: "t1", status: "interrupted" } });
  assert.ok(!a.busy && !a.approval.length);
});
test("a background writer rotates only after the idle grace period, never during a draft check", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
  const { ownerHash } = await import("../src/profiles.ts");
  const a = account("a"),
    events = mockLive(a);
  a.profile.ownerHash = await ownerHash(a.profile, a.email);
  await a.send();
  await tick();
  t.mock.timers.tick(119999);
  assert.equal(await a.releaseIdleWriter(), false);
  a.chat.pendingCheck = {};
  t.mock.timers.tick(5);
  assert.equal(await a.releaseIdleWriter(), false);
  a.chat.pendingCheck = undefined;
  assert.equal(await a.releaseIdleWriter(), true);
  assert.equal(await a.releaseIdleWriter(), false);
  assert.equal(events.filter(([m]) => m === "disconnect").length, 1);
});
