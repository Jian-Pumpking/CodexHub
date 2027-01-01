import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mockIPC } from "@tauri-apps/api/mocks";
globalThis.window = globalThis;
let calls, intercept, data, sealed, saveFails, q, a, b, index;
mockIPC(
  (cmd, args) => {
    if (cmd === "protect_relay") {
      if (saveFails) throw Error("disk full");
      const token = "hub26." + crypto.randomUUID();
      sealed.set(args.owner + token, args.data);
      return token;
    }
    if (cmd === "restore_relay") return sealed.get(args.owner + args.sealed);
    if (cmd === "disconnect") return;
    assert.equal(cmd, "packet");
    const {
      key,
      data: { id, method, params: p },
    } = args;
    const v = accounts.get(key);
    const call = { key, method, p, id };
    calls.push(call);
    if (intercept?.(call, v)) return;
    const threadId = p.threadId ?? "fresh-" + ++index;
    const reply = {
      "thread/start": {
        thread: {
          id: threadId,
          cwd: p.cwd,
          turns: [],
          ephemeral: !!p.ephemeral,
        },
        cwd: p.cwd,
        sandbox: {
          type: p.sandbox === "workspace-write" ? "workspaceWrite" : "readOnly",
        },
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
      },
      "thread/resume": {
        thread: history(threadId),
        cwd: p.cwd,
        sandbox: { type: "readOnly" },
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
      },
      "thread/read": { thread: history(threadId) },
      "thread/list": { data: [] },
      "windowsSandbox/readiness": { status: "ready" },
      "turn/start": { turn: { id: "round-" + ++index, status: "inProgress" } },
      "thread/unsubscribe": { status: "unsubscribed" },
      "turn/interrupt": {},
    }[method];
    assert.ok(reply, method);
    v.receive({ id, result: reply });
  },
  { shouldMockEvents: true },
);
const { Account, accounts, listening, changed } =
  await import("../src/client.ts");
const { DispatchQueue, canLink, restorePair, blank, dispatchModels } =
  await import("../src/dispatch.ts");
const {
  relay,
  relayChoice,
  relayBook,
  relayBlock,
  timeline,
  anchoredRows,
  recentContext,
  clearRelayData,
} = await import("../src/relay.ts");
await listening;
const dir = "D:/work";
test("model choice is checked against worker capability and never changes either original editor", async () => {
  const { c, book, choice } = await prepareRelay();
  b.models = [{ id: "worker", efforts: ["high"] }];
  choice.settings = { model: "worker", effort: "max" };
  await relay(a, choice, book);
  assert.equal(events("turn/start").length, 0);
  choice.settings.effort = "high";
  const work = relay(a, choice, book);
  await tick();
  const send = events("turn/start")[0];
  assert.equal(send.p.model, "worker");
  assert.equal(send.p.effort, "high");
  finish(b);
  await work;
  assert.equal(c.model, "");
  assert.equal(c.effort, "");
  assert.equal(b.chat.model, "");
  assert.equal(b.chat.effort, "");
});
test("an unconfirmed temporary receipt keeps both seats locked and never falls back to persistent history", async () => {
  const { c, book, choice } = await prepareRelay();
  intercept = ({ method, id }, v) => {
    if (method !== "turn/start") return;
    v.receive({ id, result: { turn: {} } });
    return true;
  };
  const work = relay(a, choice, book);
  await tick();
  assert.ok(a.occupied && b.occupied && b.chat.pendingCheck);
  await a.send();
  await b.checkSubmission();
  await relay(a, choice, book);
  assert.equal(events("turn/start").length, 1);
  assert.equal(events("thread/read").filter((e) => e.key === "b").length, 0);
  await b.close("stop");
  await work;
  assert.equal(c.id, "same");
  assert.equal(c.draft, "follow up");
  assert.equal(book.rows.length, 0);
});
const request = (text = "new task", extra = {}) => ({
  ...blank(dir),
  text,
  ...extra,
});
function create(key) {
  const v = new Account({
    key,
    name: key.toUpperCase(),
    home: "D:/home/" + key,
    ownerHash: key.repeat(64),
  });
  accounts.set(key, v);
  v.ready = true;
  v.email = key + "@example.test";
  v.epoch = crypto.randomUUID();
  v.usage.update({ primary: { usedPercent: 35 } }, true, true);
  return v;
}
function history(id = "same") {
  return {
    id,
    cwd: dir,
    status: { type: "idle" },
    turns: [
      {
        id: "prior",
        status: "completed",
        items: [
          {
            type: "userMessage",
            content: [{ type: "text", text: "context for " + id }],
          },
          { type: "agentMessage", text: "answer for " + id },
        ],
      },
    ],
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const events = (m) => calls.filter((c) => c.method === m);
function finish(v, status = "completed", text = "ok") {
  assert.ok(
    v.turn,
    "expected a confirmed turn on " + v.key + " " + v.chat.sendError,
  );
  v.receive({
    method: "turn/completed",
    params: {
      threadId: v.chat.id,
      turn: { id: v.turn, status, items: [{ type: "agentMessage", text }] },
    },
  });
}
async function open(v = a, id = "same") {
  await v.open({ id, cwd: dir, name: "同名", updatedAt: 0 });
  assert.equal(v.chat.id, id);
  return v.chat;
}
async function prepareRelay() {
  const c = await open();
  c.draft = "follow up";
  const book = relayBook(a, c);
  await book.read();
  return { c, book, choice: relayChoice(a, b, q) };
}
beforeEach(() => {
  data = new Map();
  sealed = new Map();
  calls = [];
  index = 0;
  intercept = undefined;
  saveFails = false;
  globalThis.localStorage = {
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i],
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, v),
    removeItem: (k) => data.delete(k),
  };
  a = create("a");
  b = create("b");
  q = new DispatchQueue([a, b], () => undefined);
});
test("queued tasks never displace the next follow-up being typed", async () => {
  q.submit(request("current"));
  q.submit(request("busy"));
  await tick();
  assert.ok(q.submit(request("wait")).queue);
  const c = a.chat;
  c.draft = "follow up on current";
  finish(a);
  q.drain();
  assert.equal(a.chat, c);
  assert.equal(events("turn/start").length, 2);
  finish(b);
  q.drain();
  await tick();
  assert.equal(events("turn/start").at(-1).key, b.key);
  assert.equal(a.chat, c);
  assert.equal(c.draft, "follow up on current");
});
test("credential change during preflight cancels the route and never leaks the question", async () => {
  const c = a.chat;
  intercept = ({ method }) => {
    if (method === "windowsSandbox/readiness") b.bindingConflict = true;
  };
  q.submit(request("no leak", { writable: true }));
  await tick();
  assert.equal(a.chat, c);
  assert.ok(q.waiting[0].paused);
  assert.equal(events("thread/start").length, 0);
  assert.equal(events("turn/start").length, 0);
});
test("no task is sent when the target changes identity during temporary allocation", async () => {
  const { c, book, choice } = await prepareRelay();
  intercept = ({ method }) => {
    if (method === "thread/start") b.bindingConflict = true;
  };
  await relay(a, choice, book);
  assert.equal(c.id, "same");
  assert.equal(c.draft, "follow up");
  assert.equal(events("turn/start").length, 0);
  assert.equal(events("thread/fork").length, 0);
  assert.ok(!a.occupied && !b.occupied);
});
test("multiple relays include the previous answer and original reply continues on the sole stored ID", async () => {
  const { c, book, choice } = await prepareRelay();
  const first = relay(a, choice, book);
  await tick();
  finish(b, "completed", "first relay");
  await first;
  c.draft = "second follow up";
  const second = relay(a, choice, book);
  await tick();
  assert.match(events("turn/start").at(-1).p.input[0].text, /first relay/);
  finish(b, "completed", "second relay");
  await second;
  c.draft = "back to A";
  await a.send();
  finish(a);
  assert.deepEqual(
    events("thread/start").map((e) => e.p.ephemeral),
    [true, true],
  );
  assert.equal(events("thread/fork").length, 0);
  assert.equal(events("turn/start").at(-1).p.threadId, "same");
  assert.equal(events("turn/start").at(-1).key, "a");
  assert.equal(book.rows.length, 2);
  assert.equal(timeline(c, book).at(-3).text, "second relay");
  assert.equal(c.messages.length, 4);
  assert.equal(b.unread, false);
});
test("rejects swapped local relay data across threads or projects and never auto-shares it", async () => {
  const { c, book, choice } = await prepareRelay();
  const work = relay(a, choice, book);
  await tick();
  finish(b);
  await work;
  const other = await open(a, "other");
  const otherBook = relayBook(a, other);
  data.set(otherBook.key, data.get(book.key));
  assert.equal(await otherBook.read(), false);
  assert.deepEqual(otherBook.rows, []);
  assert.equal(otherBook.warning.length > 0, true);
  other.draft = "other question";
  await relay(a, relayChoice(a, b, q), otherBook);
  assert.equal(events("turn/start").length, 1);
  assert.equal(c.id, "same");
});
test("a failed temporary turn preserves the actual question and no transient prompt is stored", async () => {
  const { c, book, choice } = await prepareRelay();
  b.profile.saveDrafts = true;
  const work = relay(a, choice, book);
  await tick();
  finish(b, "failed", "error");
  await work;
  assert.equal(c.draft, "follow up");
  assert.equal(book.rows.length, 0);
  assert.equal(events("turn/start").length, 1);
  assert.doesNotMatch(JSON.stringify([...data]), /context for same|follow up/);
});
afterEach(async () => {
  q.stop();
  for (const v of accounts.values()) await v.close();
  accounts.clear();
  delete globalThis.localStorage;
});
test("link binds two exact verified owners and refuses duplicate identities, homes and replacement objects", () => {
  assert.equal(canLink(a, b), true);
  assert.deepEqual(restorePair(JSON.stringify(q.owners)), [a, b]);
  for (const value of [
    "[]",
    "broken",
    JSON.stringify(["a", "b"]),
    JSON.stringify([q.owners[0], q.owners[0]]),
  ])
    assert.equal(restorePair(value), undefined);
  const home = b.profile.home;
  b.profile.home = "d:\\HOME\\a\\";
  assert.ok(!q.ready);
  b.profile.home = home;
  b.email = a.email.toUpperCase();
  assert.ok(!q.ready);
  b.email = "b@example.test";
  assert.ok(q.ready);
  create("a");
  assert.ok(!q.ready);
});
test("fresh tasks go to idle peers, preserve both existing drafts and never start a third copy", async () => {
  for (const v of [a, b]) {
    v.fresh(dir);
    v.chat.draft = "draft-" + v.key;
  }
  const prev = [a.chat, b.chat];
  assert.equal(q.submit(request("first")).account, a);
  assert.equal(q.submit(request("second")).account, b);
  await tick();
  assert.deepEqual(
    events("turn/start").map((c) => [c.key, c.p.input[0].text]),
    [
      ["a", "first"],
      ["b", "second"],
    ],
  );
  assert.equal(events("thread/start").length, 2);
  assert.equal(events("thread/fork").length, 0);
  finish(a);
  finish(b);
  await tick();
  for (const [i, v] of [a, b].entries()) {
    v.fresh(dir);
    assert.equal(v.chat, prev[i]);
    assert.equal(v.chat.draft, "draft-" + v.key);
  }
});
test("automatic selection honors project preference, explicit target, supported effort and quota", () => {
  const other = new DispatchQueue([a, b], () => b.profile.ownerHash);
  assert.equal(other.decide(request()).account, b);
  assert.equal(other.decide(request("pin", { target: "a" })).account, a);
  b.busy = true;
  assert.equal(other.decide(request()).account, a);
  assert.ok(other.decide(request("pin", { target: "b" })).queue);
  b.busy = false;
  b.models = [{ id: "x", efforts: ["high"] }];
  assert.equal(
    q.decide(request("x", { model: "x", effort: "high" })).account,
    b,
  );
  assert.equal(
    q.decide(request("x", { model: "x", effort: "low" })).account,
    undefined,
  );
  b.usage.exhaust();
  assert.equal(other.decide(request()).account, a);
  assert.equal(q.decide(request("x", { target: "b" })).account, undefined);
  a.quotaError = "unknown";
  assert.equal(q.decide(request()).account, undefined);
  a.quotaError = "";
  a.chat.pendingCheck = {};
  assert.equal(q.decide(request()).account, undefined);
  assert.equal(
    new DispatchQueue([a, b], () => "outside").decide(request()).account,
    undefined,
  );
});
test("queue uses the captured question once, advances on completion and supports withdrawal", async () => {
  const unwatch = q.watch();
  q.submit(request("1"));
  q.submit(request("2"));
  await tick();
  q.draft = request("3");
  const queued = q.draft;
  assert.ok(q.submit(queued).queue);
  queued.text = "edited elsewhere";
  q.submit(request("cancel"));
  q.submit(request("withdraw"));
  assert.ok(q.take(q.waiting[1].id, false));
  assert.ok(q.take(q.waiting[1].id, true));
  assert.equal(q.draft.text, "withdraw");
  finish(b);
  changed();
  changed();
  await tick();
  await tick();
  assert.deepEqual(
    events("turn/start").map((c) => [c.key, c.p.input[0].text]),
    [
      ["a", "1"],
      ["b", "2"],
      ["b", "3"],
    ],
  );
  assert.equal(q.waiting.length, 0);
  unwatch();
});
test("queued entries pause on changed connections or binding, never silently reroute", async () => {
  a.busy = b.busy = true;
  assert.ok(q.submit(request()).queue);
  a.epoch = "new";
  a.busy = b.busy = false;
  q.drain();
  q.drain();
  assert.match(q.waiting[0].paused, /变化/);
  assert.equal(calls.length, 0);
  const pref = { id: a.profile.ownerHash };
  const next = new DispatchQueue([a, b], () => pref.id);
  a.busy = b.busy = true;
  next.submit(request());
  a.busy = b.busy = false;
  pref.id = b.profile.ownerHash;
  next.drain();
  assert.match(next.waiting[0].paused, /变化/);
  assert.equal(calls.length, 0);
});
test("concurrent writable tasks in nested directories queue while independent work proceeds", async () => {
  q.submit(request("write", { writable: true }));
  await tick();
  assert.ok(
    q.submit(request("nested", { writable: true, dir: dir + "/sub" })).queue,
  );
  assert.equal(
    q.decide(request("elsewhere", { writable: true, dir: "D:/unrelated" }))
      .account,
    b,
  );
  finish(a);
  q.drain();
  await tick();
  assert.equal(events("turn/start").length, 2);
  assert.equal(events("thread/start")[1].p.sandbox, "workspace-write");
});
test("connection or quota changes before first turn keep the allocated ID without any fallback", async () => {
  intercept = ({ method }) => {
    if (method === "thread/start") a.usage.exhaust();
  };
  q.submit(request());
  await tick();
  q.drain();
  assert.ok(a.chat.id);
  assert.equal(a.chat.draft, "new task");
  assert.equal(events("turn/start").length, 0);
  assert.equal(q.waiting.length, 0);
  assert.equal(events("thread/start").length, 1);
  assert.equal(events("thread/fork").length, 0);
});
test("new task setup failure or conflicting thread ID leaves the previous draft and pauses", async () => {
  const c = await open();
  c.draft = "previous";
  intercept = ({ id, method }, v) => {
    if (method !== "thread/start") return;
    v.receive({ id, result: { thread: { id: c.id } } });
    return true;
  };
  q.submit(request());
  await tick();
  q.drain();
  assert.equal(a.chat, c);
  assert.equal(c.draft, "previous");
  assert.ok(q.waiting[0].paused);
  assert.equal(events("thread/start").length, 1);
  assert.equal(events("turn/start").length, 0);
});
test("original chat uses only its owner even with equal titles, matching IDs and another preferred account", async () => {
  await open(b);
  const c = await open(a);
  const other = new DispatchQueue([a, b], () => b.profile.ownerHash);
  assert.equal(other.decide(request()).account, b);
  c.draft = "follow-up";
  await a.send();
  finish(a);
  c.draft = "again";
  await a.send();
  assert.equal(events("thread/resume").length, 1);
  assert.equal(events("thread/start").length + events("thread/fork").length, 0);
  assert.deepEqual(
    events("turn/start").map((c) => [c.key, c.p.threadId]),
    [
      ["a", "same"],
      ["a", "same"],
    ],
  );
});
test("relay uses one verified ephemeral worker, keeps original ID, peer draft and owner-only encrypted transcript", async () => {
  const { c, book, choice } = await prepareRelay();
  a.usage.exhaust();
  const previous = b.chat;
  previous.draft = "peer secret";
  const work = relay(a, choice, book);
  await tick();
  assert.ok(a.occupied && b.occupied);
  await a.send();
  await b.send();
  assert.equal(events("turn/start").length, 1);
  const request = events("turn/start")[0];
  assert.equal(request.key, "b");
  assert.notEqual(request.p.threadId, "same");
  assert.match(request.p.input[0].text, /context for same/);
  assert.doesNotMatch(request.p.input[0].text, /peer secret/);
  assert.equal(events("thread/start")[0].p.ephemeral, true);
  assert.equal(events("thread/fork").length, 0);
  finish(b, "completed", "relay result");
  await work;
  assert.equal(c.id, "same");
  assert.equal(a.chat, c);
  assert.equal(c.draft, "");
  assert.equal(previous, b.chat);
  assert.equal(previous.draft, "peer secret");
  assert.equal(events("thread/unsubscribe").length, 1);
  assert.ok(!b.cache.has(request.p.threadId));
  assert.equal(c.messages.length, 2);
  assert.deepEqual(
    timeline(c, book).map((m) => m.text),
    ["context for same", "answer for same", "follow up", "relay result"],
  );
  assert.doesNotMatch(
    JSON.stringify([...data]),
    /follow up|relay result|peer secret/,
  );
  assert.doesNotMatch(
    a.trace.export() + b.trace.export(),
    /follow up|relay result/,
  );
  a.cache.delete(c.id);
  const restored = await open();
  const disk = relayBook(a, restored);
  assert.ok(await disk.read());
  assert.equal(timeline(restored, disk).at(-1).text, "relay result");
  const foreign = relayBook(b, await open(b));
  assert.ok(await foreign.read());
  assert.equal(foreign.rows.length, 0);
  clearRelayData(a.profile.ownerHash, localStorage);
  assert.ok(!localStorage.getItem(book.key));
});
test("relay requires a confirmed unchanged original and aborts before exposing any prompt", async () => {
  const { c, book, choice } = await prepareRelay();
  intercept = ({ method, id }, v) => {
    if (method !== "thread/read") return;
    const t = history();
    t.turns[0].items[1].text = "changed";
    v.receive({ id, result: { thread: t } });
    return true;
  };
  await relay(a, choice, book);
  assert.equal(c.draft, "follow up");
  assert.equal(c.id, "same");
  assert.ok(c.needsHistorySync);
  assert.equal(events("thread/start").length, 0);
  assert.ok(!a.occupied && !b.occupied);
});
test("rejected ephemeral flag never sends the original question or retries on the other account", async () => {
  const { c, book, choice } = await prepareRelay();
  intercept = ({ method, id }, v) => {
    if (method !== "thread/start") return;
    v.receive({ id, result: { thread: { id: "invalid", ephemeral: false } } });
    return true;
  };
  await relay(a, choice, book);
  assert.equal(events("turn/start").length, 0);
  assert.equal(c.draft, "follow up");
  assert.equal(c.id, "same");
  assert.equal(book.rows.length, 0);
  assert.match(c.sendError, /临时会话/);
});
test("relay consent expires on epoch changes and never follows another thread", async () => {
  const { c, book, choice } = await prepareRelay();
  b.epoch = crypto.randomUUID();
  await relay(a, choice, book);
  assert.ok(!choice.valid());
  assert.equal(events("thread/start").length, 0);
  const second = relayChoice(a, b, q);
  await open(a, "different");
  assert.ok(!second.valid());
  assert.equal(c.draft, "follow up");
});
test("relay releases both sides on disconnect, preserves draft and does not resend", async () => {
  const { c, book, choice } = await prepareRelay();
  const work = relay(a, choice, book);
  await tick();
  assert.ok(b.turn);
  await b.close("offline");
  await work;
  assert.ok(!a.occupied && !b.occupied);
  assert.equal(c.draft, "follow up");
  assert.equal(book.rows.length, 0);
  assert.equal(events("turn/start").length, 1);
});
test("relay stop requires an actual terminal event and never commits a cancelled answer", async () => {
  const { c, book, choice } = await prepareRelay();
  const work = relay(a, choice, book);
  await tick();
  await b.stop();
  assert.ok(a.occupied && b.occupied);
  finish(b, "interrupted");
  await work;
  assert.equal(c.draft, "follow up");
  assert.equal(book.rows.length, 0);
  assert.equal(
    events("turn/interrupt")[0].p.threadId,
    events("turn/start")[0].p.threadId,
  );
});
test("relay storage failure leaves the reply available to copy and blocks automatic replacement", async () => {
  const { c, book, choice } = await prepareRelay();
  saveFails = true;
  const work = relay(a, choice, book);
  await tick();
  finish(b);
  await work;
  assert.ok(book.unsaved && book.warning);
  assert.equal(book.rows.at(-1).answer, "ok");
  assert.equal(c.draft, "");
  assert.ok(a.dirty);
  saveFails = false;
  await book.save(() => true);
  assert.equal(book.warning, "");
});
test("handoff shares only bounded conversation text and no unrelated drafts, failures or commentary", async () => {
  const { c } = await prepareRelay();
  const rows = Array.from({ length: 20 }, (_, i) => ({
    role: "assistant",
    text: String(i),
  }));
  assert.equal(recentContext(rows).length, 12);
  assert.equal(
    recentContext([{ role: "user", text: "中".repeat(15000) }])[0].text.length,
    12000,
  );
  assert.deepEqual(
    recentContext([
      { role: "user", text: "x", failure: "err" },
      { role: "assistant", text: "y", commentary: true },
    ]),
    [],
  );
  b.busy = true;
  assert.ok(relayBlock(a, b, q));
  b.busy = false;
  c.pendingCheck = {};
  assert.ok(relayBlock(a, b, q));
});

test("owner disconnect holds its lease until the confirmed peer result is saved", async () => {
  const { c, book, choice } = await prepareRelay();
  c.writable = true;
  const run = relay(a, choice, book);
  await tick();
  let released = 0;
  c.lease = {
    release() {
      released++;
    },
  };
  a.receive({ method: "hub/disconnected", params: { reason: "offline" } });
  await tick();
  assert.equal(released, 0);
  assert.equal(await a.connect(), false);
  assert.equal(events("thread/start")[0].p.sandbox, "workspace-write");
  assert.ok(b.turn && b.chat.ephemeral);
  finish(b, "completed", "completed offline");
  await run;
  assert.equal(released, 1);
  assert.equal(c.draft, "");
  assert.equal(events("turn/start").length, 1);
  assert.ok(!a.occupied && !b.occupied);
  assert.equal(book.rows[0].answer, "completed offline");
  assert.ok(data.has(book.key));
  assert.ok(c.needsHistorySync);
});

test("no original content leaves while a pairing is revoked during allocation", async () => {
  let stored = JSON.stringify(q.owners);
  q = new DispatchQueue(
    [a, b],
    () => undefined,
    () => stored,
  );
  intercept = ({ method }) => {
    if (method === "thread/start") stored = "[]";
  };
  q.submit(request());
  await tick();
  assert.equal(events("thread/start").length, 1);
  assert.equal(events("turn/start").length, 0);
  assert.equal(a.chat.draft, "new task");
  assert.equal(q.ready, false);
});

test("a revoked window cannot resume its old queue even after a matching re-link", async () => {
  a.busy = b.busy = true;
  q.submit(request("old"));
  q.draft.text = "unsent";
  q.revoke();
  a.busy = b.busy = false;
  q.drain();
  assert.equal(q.intact, false);
  assert.equal(q.draft.text, "unsent");
  assert.equal(q.waiting[0].request.text, "old");
  assert.equal(events("thread/start").length, 0);
});

test("loading history does not strand a pinned writer or let idle cleanup rotate its connection", async () => {
  q.watch();
  q.submit(request("first", { target: b.key, writable: true }));
  await tick();
  assert.ok(
    q.submit(request("second", { target: a.key, writable: true })).queue,
  );
  assert.ok(q.holdsConnection(a) && q.holdsConnection(b));
  await open(a);
  await tick();
  assert.equal(q.waiting[0].paused, "");
  finish(b);
  await tick();
  assert.equal(q.waiting.length, 0);
  assert.ok(!q.holdsConnection(a));
  assert.deepEqual(
    events("turn/start").map((v) => v.key),
    ["b", "a"],
  );
});

test("an idle peer may accept queued work only after a successful quota refresh", async () => {
  q.watch();
  q.submit(request("hold", { target: a.key }));
  await tick();
  b.quotaChecking = true;
  assert.ok(q.submit(request("waiting")).queue);
  await tick();
  assert.equal(events("turn/start").length, 1);
  b.quotaChecking = false;
  b.usage.update({ primary: { usedPercent: 15 } }, true, true);
  changed();
  await tick();
  assert.deepEqual(
    events("turn/start").map((v) => v.key),
    ["a", "b"],
  );
  assert.equal(q.waiting.length, 0);
});

test("an earlier native edit with an unchanged final turn stops relay before allocation", async () => {
  const h = history();
  h.turns.push({ ...structuredClone(h.turns[0]), id: "unchanged" });
  intercept = ({ method, id }, v) => {
    if (method !== "thread/read") return;
    v.receive({ id, result: { thread: structuredClone(h) } });
    return true;
  };
  const { c, choice, book } = await prepareRelay();
  h.turns[0].items[1].text = "revised earlier message";
  await relay(a, choice, book);
  assert.ok(c.needsHistorySync);
  assert.equal(events("thread/start").length, 0);
  assert.equal(c.draft, "follow up");
});

test("history reload does not share commentary, failed replies, or interrupted prompts", async () => {
  const h = history();
  h.turns[0].items.unshift({
    type: "agentMessage",
    phase: "commentary",
    text: "private progress",
  });
  for (const status of ["failed", "interrupted"])
    h.turns.push({
      id: status,
      status,
      items: [
        {
          type: "userMessage",
          content: [{ type: "text", text: "partial prompt" }],
        },
        { type: "agentMessage", text: "partial answer" },
      ],
    });
  intercept = ({ method, id }, v) => {
    if (method !== "thread/read") return;
    v.receive({ id, result: { thread: structuredClone(h) } });
    return true;
  };
  const { choice, book } = await prepareRelay();
  const work = relay(a, choice, book);
  await tick();
  const prompt = events("turn/start")[0].p.input[0].text;
  assert.match(prompt, /answer for same/);
  assert.doesNotMatch(prompt, /progress|partial/);
  finish(b);
  await work;
});

test("unsaved relay answers survive a fork attempt and a directory change", async () => {
  const { c, choice, book } = await prepareRelay();
  saveFails = true;
  const work = relay(a, choice, book);
  await tick();
  finish(b, "completed", "preserved");
  await work;
  c.draft = "copy";
  await a.sendCopy(c.id);
  assert.equal(events("thread/fork").length, 0);
  assert.throws(
    () =>
      a.applyHistory({ id: c.id }, { ...history(), cwd: "D:/different" }, true),
    /接力答复/,
  );
  assert.equal(relayBook(a, c), book);
  assert.equal(book.rows[0].answer, "preserved");
  assert.ok(book.unsaved && c.relayUnsaved);
});

test("unanchored relay messages cannot supply the quote button", async () => {
  const { c, choice, book } = await prepareRelay();
  const work = relay(a, choice, book);
  await tick();
  finish(b);
  await work;
  assert.equal(anchoredRows(c, book).length, 1);
  c.messageEnds.clear();
  assert.equal(anchoredRows(c, book).length, 0);
  assert.equal(timeline(c, book).length, c.messages.length);
});

test("dispatch combines model efforts and preserves per-account capabilities", () => {
  a.models = [{ id: "test", efforts: ["high", "low"], recommended: "high" }];
  b.models = [{ id: "test", efforts: ["low"], recommended: "low" }];
  const choices = dispatchModels(q.pair, "");
  assert.deepEqual(choices[0].efforts, ["high", "low"]);
  assert.equal(choices[0].recommended, "");
  assert.deepEqual(dispatchModels(q.pair, b.key)[0].efforts, ["low"]);
});
