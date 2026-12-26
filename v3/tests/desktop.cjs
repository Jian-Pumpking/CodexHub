// Run after npm run build. Requires Edge and playwright-core (or PLAYWRIGHT_CORE_PATH).
// No real service or account is used. Abort all requests outside the local build.
const { chromium } = require(
  process.env.PLAYWRIGHT_CORE_PATH || "playwright-core",
);
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const dist = path.resolve("dist");
fs.mkdirSync(path.resolve("src-tauri", "target"), { recursive: true });
async function run() {
  const browser = await chromium.launch({
    executablePath:
      process.env.EDGE_PATH ||
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    headless: true,
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1350, height: 880 },
    });
    const errors = [];
    page.on("pageerror", (err) => {
      errors.push(String(err));
      console.log(err);
    });
    page.setDefaultTimeout(12000);
    await page.route("**/*", (r) => {
      const u = new URL(r.request().url());
      const file = path.resolve(
        dist,
        "." + (u.pathname === "/" ? "/index.html" : u.pathname),
      );
      if (
        !file.startsWith(dist + path.sep) ||
        u.origin !== "https://test.invalid" ||
        !fs.existsSync(file)
      )
        return r.abort();
      return r.fulfill({ path: file });
    });
    await page.addInitScript(() => {
      const sessions = {},
        callbacks = {},
        listeners = {};
      let seq = 0;
      window.calls = [];
      window.round = { a: 0, b: 0 };
      window.dispatch = (key, msg) =>
        callbacks[listeners.codex]({
          event: "codex",
          payload: { key, epoch: sessions[key], msg },
        });
      window.notify = (key, method, data, id) =>
        window.dispatch(key, {
          method,
          id,
          params: { turnId: "t1", threadId: "same", ...data },
        });
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
      window.__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: "main" },
          currentWebview: { label: "main" },
        },
        transformCallback(cb) {
          callbacks[++seq] = cb;
          return seq;
        },
        async invoke(cmd, args) {
          if (cmd === "plugin:event|listen") {
            listeners[args.event] = args.handler;
            return args.handler;
          }
          if (cmd === "folder") return window.folder || "D:/personal";
          const { key, epoch, data } = args;
          if (cmd === "connect") {
            sessions[key] = epoch;
            window.owner = key;
            return true;
          }
          if (cmd === "native_status") return window.ids || [];
          if (cmd === "control_native") {
            if (args.close) window.ids = [];
            return;
          }
          if (cmd === "open_native") {
            window.ids = [key];
            window.native = args;
            return;
          }
          if (cmd === "packet") {
            const { id, method, params } = data;
            window.calls.push({ key, id, method, params });
            if (
              window.ops &&
              [
                "thread/resume",
                "thread/fork",
                "thread/start",
                "turn/start",
              ].includes(method)
            )
              window.ops.push(method);
            if (
              window.rejectHistory &&
              method === "thread/read" &&
              params.includeTurns
            ) {
              window.dispatch(key, { id, error: { message: "network" } });
              return;
            }
            if (!method) {
              window.decision = { key, ...data };
              return;
            }
            if (method === "initialized") return;
            const result = {
              initialize: {},
              "account/read": {
                account: {
                  type: "chatgpt",
                  email: key + "@example.test",
                  planType: "Plus",
                },
              },
              "model/list": {
                data: [
                  {
                    model: "test",
                    displayName: "Test Model",
                    isDefault: true,
                    defaultReasoningEffort: "high",
                    supportedReasoningEfforts: [
                      { reasoningEffort: "low" },
                      { reasoningEffort: "high" },
                    ],
                  },
                ],
              },
              "account/rateLimits/read": {
                rateLimits: { primary: { usedPercent: key === "a" ? 32 : 76 } },
              },
              "thread/list": {
                data: ["same", "older"].map((id, i) => ({
                  id,
                  name: "推荐轻量虚拟机方案",
                  cwd: "D:/personal",
                  updatedAt: 1797590000 - i * 86400,
                })),
              },
              "thread/read": {
                thread: {
                  status: { type: "idle" },
                  id: params?.threadId,
                  cwd: "D:/personal",
                  turns: [
                    {
                      id: "prev",
                      status: "completed",
                      items: [{ type: "agentMessage", text: params?.threadId }],
                    },
                  ],
                },
              },
              "thread/resume": {
                thread: { id: params?.threadId, cwd: "D:/personal" },
                cwd: "D:/personal",
                sandbox: {
                  type:
                    params?.sandbox === "workspace-write"
                      ? "workspaceWrite"
                      : "readOnly",
                },
                approvalPolicy: "on-request",
                approvalsReviewer: "user",
              },
              "thread/start": {
                thread: { id: "same", cwd: params?.cwd },
                cwd: params?.cwd,
                model: "test",
                sandbox: {
                  type:
                    params?.sandbox === "workspace-write"
                      ? "workspaceWrite"
                      : "readOnly",
                },
                approvalPolicy: "on-request",
                approvalsReviewer: "user",
              },
              "windowsSandbox/readiness": { status: "ready" },
              "turn/interrupt": {},
              "turn/start": {
                turn: {
                  id: "t" + (window.round[key] + 1),
                  status: "inProgress",
                },
              },
            }[method];
            if (method === "turn/start") {
              window.round[key]++;
              window.actual = params.threadId;
              if (window.hold) return;
            }
            if (!result) throw Error("unexpected: " + cmd + method);
            window.dispatch(key, { id, result });
          }
        },
      };
    });
    await page.goto("https://test.invalid/");
    const click = (s) => page.locator(s).first().click();
    const shot = async (tag) => {
      await page.waitForTimeout(180);
      await page.screenshot({
        path: path.join("src-tauri", "target", tag + ".png"),
      });
      const dims = await page.evaluate(() => {
        const rect = (s) => {
          const el = document.querySelector(s);
          return el
            ? [el.clientWidth, el.clientHeight, el.scrollWidth, el.scrollHeight]
            : [];
        };
        return Object.fromEntries(
          [
            "main",
            "aside",
            ".profiles",
            ".log",
            "footer",
            ".composerTools",
            ".metrics",
            ".taskSummary",
            ".taskDetails",
            ".modal",
          ].map((s) => [s, rect(s)]),
        );
      });
      console.log(tag, JSON.stringify(dims));
      for (const [s, d] of Object.entries(dims))
        if (d.length) assert.ok(d[2] <= d[0] + 1, "overflow: " + s);
    };

    await click(".profile");
    await page.waitForSelector("textarea");
    await page.locator(".profile").nth(1).click();
    await page.waitForSelector(".quotaNotice.warning");
    await click(".profile");
    await click(".splitSwitch");
    const A = page.getByRole("region", { name: "主账号工作区" });
    const B = page.getByRole("region", { name: "副账号工作区" });
    const prompt = (v) => v.locator("textarea");
    const sent = () =>
      page.evaluate(() =>
        window.calls.filter((c) => c.method === "turn/start"),
      );
    const event = (key, method, data, id) =>
      page.evaluate((args) => window.notify(...args), [key, method, data, id]);
    await B.locator("textarea").waitFor();
    await shot("split-desktop");
    await A.locator(".chooseDir").click();
    await A.getByRole("button", { name: "项目账号" }).click();
    await page.getByRole("button", { name: "保存设置" }).click();
    await prompt(B).fill("B-only");
    await B.locator(".chooseDir").click();
    await page.getByRole("button", { name: "使用主账号打开" }).click();
    assert.equal(await prompt(A).inputValue(), "");
    assert.equal(await prompt(B).inputValue(), "B-only");
    await B.locator(".chooseDir").click();
    await page.getByRole("button", { name: "仍用副账号" }).click();
    for (const v of [A, B]) {
      await v.locator("[aria-label=项目权限]").selectOption("write");
      await v.locator("[aria-label=选择模型]").selectOption("test");
    }
    await A.locator("[aria-label=推理强度]").selectOption("low");
    await prompt(A).fill("A-only");
    await prompt(A).press("Enter");
    await A.locator(".taskSummary").waitFor();
    await B.locator(".writeWarning").waitFor();
    page.once("dialog", (d) => d.dismiss());
    await prompt(B).press("Enter");
    assert.equal((await sent()).length, 1);
    assert.equal(await prompt(B).inputValue(), "B-only");
    await page.setViewportSize({ width: 900, height: 640 });
    await shot("split-small");
    await B.getByText("改为只读", { exact: true }).click();
    await prompt(B).press("Enter");
    await B.locator(".taskSummary").waitFor();
    assert.deepEqual(
      (await sent()).map((x) => [
        x.key,
        x.params.input[0].text,
        x.params.effort,
      ]),
      [
        ["a", "A-only", "low"],
        ["b", "B-only", "high"],
      ],
    );
    for (const key of ["a", "b"]) {
      await event(key, "item/agentMessage/delta", {
        itemId: "message",
        delta: "Reply-" + key,
      });
      await event(
        key,
        "item/commandExecution/requestApproval",
        { command: "test-" + key },
        51,
      );
    }
    assert.equal(
      await A.locator("article.assistant section").innerText(),
      "Reply-a",
    );
    assert.equal(
      await B.locator("article.assistant section").innerText(),
      "Reply-b",
    );
    await A.getByText("允许本次", { exact: true }).waitFor();
    await shot("split-approval");
    await A.getByText("允许本次", { exact: true }).click();
    assert.equal((await page.evaluate(() => window.decision)).key, "a");
    assert.equal(await B.locator(".approval").count(), 1);
    await B.locator(".approval button").first().click();
    assert.equal((await page.evaluate(() => window.decision)).key, "b");
    await prompt(A).fill("next-A");
    await prompt(B).fill("next-B");
    await page.getByTitle("切换到深色").click();
    await shot("split-dark");
    await click(".splitSwitch");
    assert.equal(await page.locator(".workspace").count(), 1);
    assert.equal(await prompt(B).inputValue(), "next-B");
    await click(".splitSwitch");
    assert.equal(await prompt(A).inputValue(), "next-A");
    await A.locator(".paneHistory").click();
    await page
      .locator("aside .profile[aria-pressed=true]")
      .filter({ hasText: "主账号" })
      .waitFor();
    await page.locator(".drawerCover").click();
    await B.locator('button[title="停止"]').click();
    await page.waitForFunction(() =>
      window.calls.some((c) => c.method === "turn/interrupt"),
    );
    assert.deepEqual(
      await page.evaluate(() =>
        window.calls
          .filter((c) => c.method === "turn/interrupt")
          .map((c) => c.key),
      ),
      ["b"],
    );
    await event("b", "turn/completed", {
      turn: { id: "t1", status: "interrupted", durationMs: 3100 },
    });
    assert.ok(await A.locator('button[title="停止"]').isEnabled());
    await event("a", "turn/completed", {
      turn: { id: "t1", status: "completed", durationMs: 3100 },
    });
    assert.equal((await sent()).length, 2);
    assert.deepEqual(errors, []);
    console.log("Desktop smoke passed");
  } finally {
    await browser.close();
  }
}
run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
