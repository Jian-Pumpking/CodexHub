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
    const ctx = await browser.newContext({
      viewport: { width: 1350, height: 880 },
    });
    const page = await ctx.newPage();
    const vault = new Map();
    await ctx.exposeFunction("mockProtection", (cmd, p) => {
      if (cmd === "protect_draft") {
        const sealed = "hub20." + crypto.randomUUID();
        vault.set(p.owner + sealed, p.data);
        return sealed;
      }
      return vault.get(p.owner + p.sealed);
    });
    const errors = [];
    page.on("pageerror", (err) => {
      errors.push(String(err));
      console.log(err);
    });
    page.setDefaultTimeout(12000);
    await ctx.route("**/*", (r) => {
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
    await ctx.addInitScript(() => {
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
          if (cmd === "protect_draft" || cmd === "restore_draft")
            return window.mockProtection(cmd, args);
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
                rateLimits: {
                  primary: {
                    usedPercent: key === "a" ? 32 : 76,
                    windowDurationMins: 300,
                    resetsAt: Math.floor(Date.now() / 1000) + 4600,
                  },
                  secondary: {
                    usedPercent: key === "a" ? 25 : 55,
                    windowDurationMins: 10080,
                    resetsAt: Math.floor(Date.now() / 1000) + 320000,
                  },
                },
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
            ".brandBar",
            ".activityCenter",
            ".taskTable",
            ".usageCenter",
            ".barChart",
            ".heatGrid",
          ].map((s) => [s, rect(s)]),
        );
      });
      console.log("Checked", tag);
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
    await click(".taskButton");
    await page.waitForSelector(".taskLine[data-kind=approval]");
    assert.equal(
      await page.locator(".taskLine[data-kind=approval]").count(),
      2,
    );
    await shot("alpha20-approvals");
    await page
      .locator(".taskLine[data-kind=approval]")
      .filter({ hasText: "主账号" })
      .getByText("处理审批")
      .click();
    assert.ok(await A.evaluate((e) => e.classList.contains("focused")));
    await A.getByText("允许本次", { exact: true }).click();
    assert.equal((await page.evaluate(() => window.decision)).key, "a");
    assert.equal(await B.locator(".approval").count(), 1);
    await B.locator(".approval button").first().click();
    assert.equal((await page.evaluate(() => window.decision)).key, "b");
    await prompt(A).fill("next-A");
    await prompt(B).fill("next-B");
    await page.getByTitle("切换到深色").click();
    await shot("split-dark");
    await page.getByRole("button", { name: "单栏", exact: true }).click();
    assert.equal(await page.locator(".workspace").count(), 1);
    assert.equal(await prompt(B).inputValue(), "next-B");
    // The hidden account still receives its stream, even with identical item
    // and turn IDs on both sides. Switching views must not issue another turn.
    await event("a", "item/agentMessage/delta", {
      itemId: "message",
      delta: "-hidden",
    });
    assert.equal(
      await B.locator("article.assistant section").innerText(),
      "Reply-b",
    );
    await page.getByRole("button", { name: "双栏", exact: true }).click();
    await A.getByText("Reply-a-hidden", { exact: true }).waitFor();
    assert.equal(await prompt(A).inputValue(), "next-A");
    assert.equal(await prompt(B).inputValue(), "next-B");
    assert.equal((await sent()).length, 2);
    assert.equal(
      await page.evaluate(() =>
        window.calls.some((c) => c.method === "turn/interrupt"),
      ),
      false,
    );
    await A.locator(".paneHistory").click();
    await page
      .locator("aside .profile[aria-pressed=true]")
      .filter({ hasText: "主账号" })
      .waitFor();
    await page.locator(".drawerCover").click();
    await click(".taskButton");
    await page.waitForSelector(".taskLine.running");
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "停止副账号任务" }).click();
    await page.keyboard.press("Escape");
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

    const usage = async (key, id, totalTokens, outputTokens) => {
      const total = {
        totalTokens,
        inputTokens: totalTokens - outputTokens,
        cachedInputTokens: Math.floor((totalTokens - outputTokens) * 0.5),
        outputTokens,
      };
      await event(key, "thread/tokenUsage/updated", {
        turnId: id,
        tokenUsage: { total, last: total, modelContextWindow: 10000 },
      });
    };
    await usage("b", "t1", 400, 100);
    await usage("a", "t1", 1200, 200);
    await prompt(A).press("Enter");
    await page.waitForFunction(() => window.round.a === 2);
    await usage("a", "t2", 1400, 240);
    await event("a", "turn/completed", {
      turnId: "t2",
      turn: {
        id: "t2",
        status: "failed",
        durationMs: 2000,
        error: { message: "network timeout private-test-error" },
      },
    });
    await click(".taskButton");
    await page.waitForSelector(".taskLine.failed");
    assert.equal(await page.locator(".taskLine[data-kind]").count(), 3);
    await shot("alpha20-tasks-dark");
    await page
      .locator(".filterTabs button")
      .filter({ hasText: "异常" })
      .click();
    assert.equal(await page.locator(".taskLine[data-kind]").count(), 1);
    assert.match(
      await page.locator(".taskLine.failed").innerText(),
      /网络或超时/,
    );
    await page.locator(".viewTabs button").last().click();
    await page.waitForSelector(".timeCard");
    const today = page.locator('[data-period="today"] b');
    assert.equal(await today.textContent(), "1,800");
    assert.match(await page.locator(".statMetrics").innerText(), /50%/);
    await shot("alpha20-usage-small");
    await page.locator('[aria-label="统计账号"]').selectOption("a");
    assert.equal(await today.textContent(), "1,400");
    await page.locator('[aria-label="统计账号"]').selectOption("b");
    assert.equal(await today.textContent(), "400");
    await page.keyboard.press("Escape");
    await page.getByTitle("切换到浅色").click();
    await page.setViewportSize({ width: 1350, height: 880 });
    await click(".usageButton");
    await page.waitForSelector(".timeCard");
    await shot("alpha20-usage");
    await page
      .locator(".filterTabs button")
      .filter({ hasText: "近 30 天" })
      .click();
    assert.equal(await page.locator(".barDate").count(), 30);
    await page.locator(".heatGrid button").last().focus();
    assert.match(await page.locator(".heatFoot").innerText(), /1,800/);
    await page.locator(".methodNote summary").click();
    await shot("alpha20-stats-detail");
    const readRows = () =>
      page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const req = indexedDB.open("codex-hub-usage");
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
              const r = req.result
                .transaction("tasks")
                .objectStore("tasks")
                .getAll();
              r.onerror = () => reject(r.error);
              r.onsuccess = () => {
                req.result.close();
                resolve(r.result);
              };
            };
          }),
      );
    const records = await readRows();
    assert.equal(records.length, 3);
    assert.doesNotMatch(
      JSON.stringify(records),
      /next-A|Reply-a|A-only|personal|test-a|example.test|private-test-error|推荐轻量/,
    );
    await page.reload();
    await click(".profile");
    await page.waitForSelector("textarea");
    await click(".taskButton");
    await page.waitForSelector(".taskLine.failed");
    assert.equal(await page.locator(".taskLine[data-kind]").count(), 2);
    await page.locator(".taskLine.completed .rowActions button").click();
    await page.waitForSelector(".thread.active");
    assert.equal(
      await page.evaluate(
        () =>
          window.calls.find(
            (c) => c.method === "thread/read" && c.params.includeTurns,
          )?.params.threadId,
      ),
      "same",
    );
    assert.equal((await sent()).length, 0);
    await click(".taskButton");
    page.once("dialog", (d) => d.accept());
    await page.locator(".centerNav > button").click();
    await page.waitForSelector(".noRows");
    const after = await readRows();
    assert.equal(after.length, 1);
    assert.equal(after[0].outcome, "interrupted");

    await page.keyboard.press("Escape");
    // Use an in-memory test double for the IPC boundary. Native DPAPI
    // round trips and owner mismatch rejection are tested by cargo test.
    await click(".overviewButton");
    await page
      .locator('[aria-label="主账号草稿保存方式"]')
      .selectOption("windows");
    page.once("dialog", (d) => d.accept());
    await page.locator(".accountBlock .localDraftOption input").first().check();
    await page.keyboard.press("Escape");
    await page.fill("textarea", "protected-test-question");
    const countStored = async (p, n) =>
      p.waitForFunction(
        (n) =>
          Object.keys(localStorage).filter(
            (k) => k.startsWith("hubDraft18:") && !k.endsWith(":copy"),
          ).length === n,
        n,
      );
    await countStored(page, 1);
    const protectedRows = await page.evaluate(() =>
      Object.entries(localStorage).filter(([k]) => k.startsWith("hubDraft18:")),
    );
    assert.equal(protectedRows.length, 2);
    assert.doesNotMatch(
      JSON.stringify(protectedRows),
      /protected-test-question|personal|same/,
    );
    await page.reload();
    await click(".profile");
    await page.waitForSelector(".thread");
    await click(".thread");
    await page.waitForFunction(
      () =>
        document.querySelector("textarea")?.value === "protected-test-question",
    );
    await page.evaluate(() => {
      window.hold = true;
      const real = window.setTimeout;
      window.setTimeout = (fn, ms, ...args) =>
        real(fn, ms === 60000 ? 180 : ms, ...args);
    });
    await page.locator("textarea").press("Enter");
    await page.getByText("查看历史并解除暂停").waitFor();
    await click(".taskButton");
    await page.locator('[data-kind="pending"]').getByText("去核对").click();
    page.once("dialog", (d) => d.accept());
    await page.getByText("查看历史并解除暂停").click();
    await page.waitForFunction(
      () =>
        document.querySelector("textarea")?.value === "protected-test-question",
    );
    assert.equal((await sent()).length, 1);
    const second = await ctx.newPage();
    second.setDefaultTimeout(12000);
    second.on("pageerror", (e) => errors.push(String(e)));
    await second.goto("https://test.invalid/");
    await second.locator(".profile").first().click();
    await second.waitForSelector(".thread");
    await second.locator(".thread").last().click();
    await second.waitForSelector(".thread.active");
    await second.fill("textarea", "separate-draft");
    await countStored(page, 2);
    await page.fill("textarea", "");
    await countStored(page, 1);
    assert.equal(await second.inputValue("textarea"), "separate-draft");
    await page.locator(".thread").last().click();
    await page.waitForSelector(".thread.active");
    await page.fill("textarea", "other-version");
    await countStored(second, 2);
    await page.reload();
    await click(".profile");
    await page.waitForSelector("textarea");
    await click(".overviewButton");
    await page.locator(".draftStatus summary").first().click();
    assert.equal(
      await page.locator(".draftStatus pre").first().innerText(),
      "separate-draft",
    );
    page.once("dialog", (d) => d.accept());
    await page
      .locator(".accountBlock .localDraftOption input")
      .first()
      .uncheck();
    await countStored(second, 0);
    await second.fill("textarea", "not-saved");
    await second.waitForTimeout(600);
    await countStored(page, 0);
    await second.close();
    await page.keyboard.press("Escape");
    assert.equal(
      await page.evaluate(() =>
        Object.values(localStorage).some(
          (v) =>
            v.includes("not-saved") ||
            v.includes("separate-draft") ||
            v.includes("protected-test-question"),
        ),
      ),
      false,
    );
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
