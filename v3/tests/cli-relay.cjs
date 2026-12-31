// Optional Windows integration probe. Only the installed CLI is used, with
// empty temporary homes and a loopback provider, never the user's login.
const { spawn } = require("node:child_process");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const http = require("node:http"),
  rl = require("node:readline"),
  assert = require("node:assert/strict");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub26-probe-"));
const cwd = path.join(root, "workspace");
fs.mkdirSync(cwd);
const processes = new Map(),
  events = [],
  disk = new Map(),
  vault = new Map();
let round = 0;
const api = http.createServer((req, res) => {
  req.resume();
  assert.equal(req.url, "/v1/responses");
  round++;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const data of [
    { type: "response.created", response: { id: "resp" + round } },
    {
      type: "response.output_item.done",
      item: {
        id: "msg" + round,
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "ok-" + round }],
      },
    },
    {
      type: "response.completed",
      response: { id: "resp" + round, status: "completed", output: [] },
    },
  ])
    res.write("data: " + JSON.stringify(data) + "\n\n");
  res.end();
});
const pause = () => new Promise((ok) => setTimeout(ok, 50));
async function waitIdle(a) {
  while (a.busy || a.loading) await pause();
  if (a.chat.sendError) throw Error(a.chat.sendError);
}
async function quit(key) {
  const proc = processes.get(key);
  if (!proc || proc.exitCode !== null) return;
  await new Promise((ok) => {
    proc.once("exit", ok);
    proc.stdin.end();
  });
  processes.delete(key);
}
async function run() {
  await new Promise((ok) => api.listen(0, "127.0.0.1", ok));
  global.window = global;
  global.localStorage = {
    getItem: (k) => disk.get(k) ?? null,
    setItem: (k, v) => disk.set(k, v),
    removeItem: (k) => disk.delete(k),
  };
  const { mockIPC } = await import("@tauri-apps/api/mocks");
  mockIPC(
    (cmd, args) => {
      if (cmd === "protect_relay") {
        const sealed = "hub26." + crypto.randomUUID();
        vault.set(args.owner + sealed, args.data);
        return sealed;
      }
      if (cmd === "restore_relay") return vault.get(args.owner + args.sealed);
      const { key, data } = args;
      assert.equal(cmd, "packet");
      events.push({
        key,
        method: data.method,
        thread: data.params?.threadId,
        temp: !!data.params?.ephemeral,
      });
      processes.get(key).stdin.write(JSON.stringify(data) + "\n");
    },
    { shouldMockEvents: true },
  );
  const { Account, accounts } = await import("../src/client.ts");
  const { DispatchQueue, blank } = await import("../src/dispatch.ts");
  const { relay, relayBook, relayChoice, timeline } =
    await import("../src/relay.ts");
  async function spawnAccount(key) {
    const home = path.join(root, key);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, "config.toml"),
      'model="gpt-5"\nmodel_provider="loopback"\n[model_providers.loopback]\nname="loopback"\nbase_url="http://127.0.0.1:' +
        api.address().port +
        '/v1"\nwire_api="responses"\n[analytics]\nenabled=false\n',
    );
    const env = { CODEX_HOME: home };
    for (const k of [
      "Path",
      "SystemRoot",
      "TEMP",
      "TMP",
      "PATHEXT",
      "COMSPEC",
      "USERPROFILE",
      "LOCALAPPDATA",
      "APPDATA",
      "ProgramFiles",
      "ProgramFiles(x86)",
      "WINDIR",
    ])
      if (process.env[k]) env[k] = process.env[k];
    const proc = spawn("codex.exe", ["app-server", "--listen", "stdio://"], {
      env,
      cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    processes.set(key, proc);
    const a = new Account({ key, name: key, home, ownerHash: key.repeat(64) });
    accounts.set(key, a);
    a.epoch = crypto.randomUUID();
    rl.createInterface({ input: proc.stdout }).on("line", (line) =>
      a.receive(JSON.parse(line)),
    );
    const hello = await a.rpc("initialize", {
      clientInfo: {
        name: "codex_hub",
        version: "3.0.0-alpha.26",
        title: "Codex Hub",
      },
    });
    assert.ok(hello.codexHome.endsWith(home));
    await a.write({ method: "initialized", params: {} });
    a.email = key + "@example.test";
    a.ready = true;
    a.usage.update({ primary: { usedPercent: 5 } }, true, true);
    return a;
  }
  const a = await spawnAccount("a"),
    b = await spawnAccount("b");
  const queue = new DispatchQueue([a, b], () => undefined);
  const original = { ...blank(cwd), text: "probe one" };
  if (process.argv.includes("--dispatch")) {
    const stop = queue.watch();
    assert.equal(queue.submit(original).account, a);
    assert.equal(queue.submit({ ...original, text: "probe two" }).account, b);
    assert.ok(a.busy && b.busy);
    assert.ok(queue.submit({ ...original, text: "probe three" }).queue);
    while (a.busy || b.busy || a.loading || b.loading) await pause();
    stop();
    assert.equal(queue.waiting.length, 0);
    assert.equal(round, 3);
    const ids = events
      .filter((e) => e.method === "turn/start")
      .map((e) => e.thread);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 3);
    assert.ok(a.list.length && b.list.length);
    assert.deepEqual(
      new Set([...a.list, ...b.list].map((e) => e.id)),
      new Set(ids),
    );
    assert.ok(!events.some((e) => e.method === "thread/fork"));
    await quit("a");
    await quit("b");
    console.log(
      "CLI verified: 2 simultaneous workers + 1 queued task. 3 turns, 3 unique task threads, no resubmission.",
    );
    return;
  }
  assert.equal(queue.submit(original).account, a);
  await waitIdle(a);
  assert.equal(a.list.length, 1);
  const id = a.chat.id;
  assert.equal(a.chat.task.outcome, "completed");
  await a.open(a.list[0]);
  assert.equal(a.chat.id, id);
  b.chat.draft = "kept on B";
  a.chat.draft = "relay probe";
  const book = relayBook(a, a.chat);
  await book.read();
  await relay(a, relayChoice(a, b, queue), book);
  assert.equal(a.chat.sendError, "");
  assert.equal(b.chat.draft, "kept on B");
  assert.equal(timeline(a.chat, book).at(-1).text, "ok-2");
  await b.refresh();
  await waitIdle(b);
  assert.equal(b.list.length, 0);
  assert.equal(a.chat.id, id);
  a.chat.draft = "ordinary follow up";
  await a.send();
  await waitIdle(a);
  assert.equal(a.chat.task.outcome, "completed");
  assert.equal(a.chat.id, id);
  assert.equal(a.list.length, 1);
  await quit("a");
  await quit("b");
  const reopened = await spawnAccount("a");
  await reopened.refresh();
  assert.deepEqual(
    reopened.list.map((v) => v.id),
    [id],
  );
  await reopened.open(reopened.list[0]);
  const restored = relayBook(reopened, reopened.chat);
  assert.ok(await restored.read());
  assert.deepEqual(
    timeline(reopened.chat, restored).map((m) => m.text),
    ["probe one", "ok-1", "relay probe", "ok-2", "ordinary follow up", "ok-3"],
  );
  await quit("a");
  assert.equal(round, 3);
  const files = fs
    .readdirSync(root, { recursive: true })
    .filter((f) => /^rollout-.*\.jsonl$/.test(path.basename(f)));
  assert.equal(files.length, 1);
  assert.ok(files[0].startsWith("a" + path.sep));
  assert.deepEqual(
    events
      .filter((e) => e.method === "thread/start")
      .map((e) => [e.key, e.temp]),
    [
      ["a", false],
      ["b", true],
    ],
  );
  assert.ok(!events.some((e) => e.method === "thread/fork"));
  assert.deepEqual(
    events
      .filter((e) => e.key === "a" && e.method === "turn/start")
      .map((e) => e.thread),
    [id, id],
  );
  console.log(
    "CLI verified: 3 loopback turns, 1 original ID, A=1 stored, B=0 stored, 0 forks, 1 rollout file, 6 messages after restart.",
  );
}
const timer = setTimeout(() => {
  for (const proc of processes.values()) proc.kill();
  process.exit(2);
}, 90000);
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    clearTimeout(timer);
    for (const proc of processes.values()) proc.kill();
    api.close();
  });
