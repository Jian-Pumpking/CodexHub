import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";

globalThis.window = globalThis;
let write;
mockIPC(
  (cmd, args) => {
    if (cmd === "packet") return write(args.data, args.key);
    assert.ok(["connect", "disconnect"].includes(cmd), cmd);
  },
  { shouldMockEvents: true },
);
const { Account, accounts, listening } = await import("../src/client.ts");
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
