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
async function setup(browser, errors, options = {}) {
  const ctx = await browser.newContext({
    viewport: { width: 1350, height: 880 },
    ...options,
  });
  const page = await ctx.newPage();
  const vault = new Map();
  await ctx.exposeFunction("mockProtection", (cmd, p) => {
    if (cmd === "protect_draft" || cmd === "protect_relay") {
      const sealed =
        (cmd === "protect_relay" ? "hub26." : "hub20.") + crypto.randomUUID();
      vault.set(p.owner + sealed, p.data);
      return sealed;
    }
    return vault.get(p.owner + p.sealed);
  });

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
    window.round = { a: 0, b: 0, c: 0 };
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
        if (
          [
            "protect_draft",
            "restore_draft",
            "protect_relay",
            "restore_relay",
          ].includes(cmd)
        )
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
        if (cmd === "open_skydive") {
          window.skyRequest = args;
          if (window.skyError)
            throw Error("Skydive 启动超时，请先查看任务栏。");
          return key === "a" ? "activated" : "isolated";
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
            (window.decisions ??= []).push(window.decision);
            return;
          }
          if (method === "initialized") return;
          if (method === "account/usage/read" && key === "b") {
            window.dispatch(key, {
              id,
              error: { code: -32601, message: "not available" },
            });
            return;
          }
          const result = {
            initialize: {},
            "account/read": {
              account: {
                type: "chatgpt",
                email:
                  (window.sameEmail ? "a" : window.alternate ? "alt" : key) +
                  "@example.test",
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
            "account/usage/read": {
              summary: {
                lifetimeTokens: 70123,
                peakDailyTokens: 0,
                currentStreakDays: null,
                longestRunningTurnSec: 1234,
              },
              dailyUsageBuckets: [{ startDate: "2026-12-12", tokens: 222 }],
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
                cwd: window.responseChanged ? "D:/different" : "D:/personal",
                turns: window.originalEnded
                  ? [{ id: "t1", status: "failed", items: [] }]
                  : [
                      {
                        id: "prev",
                        status: "completed",
                        items: [
                          { type: "agentMessage", text: params?.threadId },
                        ],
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
              thread: {
                id: window.dispatchTest
                  ? (params.ephemeral ? "temp" : "new") + "-" + key + "-" + id
                  : window.teamTest
                    ? "team-" + key
                    : "same",
                ephemeral: params.ephemeral === true,
                cwd: params?.cwd,
              },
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
            "thread/unsubscribe": { status: "unsubscribed" },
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
          if (method === "thread/read" && window.readTail) {
            result.thread.turns.push(window.readTail);
            if (window.readTail.status === "inProgress")
              result.thread.status.type = "active";
          }
          if (method === "thread/resume" && window.resumeTail)
            result.thread.turns = [
              {
                id: "prev",
                status: "completed",
                items: [{ type: "agentMessage", text: params.threadId }],
              },
              window.resumeTail,
            ];
          if (!result) throw Error("unexpected: " + cmd + method);
          window.dispatch(key, { id, result });
        }
      },
    };
  });
  await page.goto("https://test.invalid/");
  const click = (s) => page.locator(s).first().click();
  const enterPage = async (pg) => {
    await pg.locator(".profile").first().click();
    await pg.waitForSelector(".thread");
    await pg.waitForSelector("textarea");
  };
  const another = async () => {
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(12000);
    pg.on("pageerror", (err) => errors.push(String(err)));
    await pg.goto("https://test.invalid/");
    await enterPage(pg);
    return pg;
  };
  return { ctx, page, click, enterPage, another };
}

async function run() {
  const browser = await chromium.launch({
    executablePath:
      process.env.EDGE_PATH ||
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    headless: true,
  });
  try {
    const errors = [];
    const { ctx, page, click } = await setup(browser, errors);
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
    await shot("alpha23-approvals");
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
    await shot("alpha23-tasks-dark");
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
    await shot("alpha23-usage-small");
    await page.locator('[aria-label="统计账号"]').selectOption("a");
    assert.equal(await today.textContent(), "1,400");
    await page.locator('[aria-label="统计账号"]').selectOption("b");
    assert.equal(await today.textContent(), "400");
    await page.keyboard.press("Escape");
    await page.getByTitle("切换到浅色").click();
    await page.setViewportSize({ width: 1350, height: 880 });
    await click(".usageButton");
    await page.waitForSelector(".timeCard");
    await shot("alpha23-usage");
    assert.equal(
      await page.evaluate(
        () =>
          window.calls.filter((c) => c.method === "account/usage/read").length,
      ),
      0,
    );
    await page.getByRole("button", { name: "读取主账号的账号用量" }).click();
    await page.waitForSelector(".remoteStats");
    assert.deepEqual(await page.locator(".remoteStats b").allTextContents(), [
      "70,123",
      "0",
      "—",
      "1,234 秒",
      "222 Token",
    ]);
    assert.equal(await today.textContent(), "1,800");
    await page.getByRole("button", { name: "读取副账号的账号用量" }).click();
    await page.getByText(/不支持账号用量/).waitFor();
    assert.deepEqual(
      await page.evaluate(() =>
        window.calls
          .filter((c) => c.method === "account/usage/read")
          .map((c) => [c.key, c.params]),
      ),
      [
        ["a", {}],
        ["b", {}],
      ],
    );
    await page.setViewportSize({ width: 900, height: 640 });
    await page.locator(".remoteUsage").scrollIntoViewIfNeeded();
    await shot("alpha23-remote");
    await page.setViewportSize({ width: 1350, height: 880 });
    await page
      .locator(".filterTabs button")
      .filter({ hasText: "近 30 天" })
      .click();
    assert.equal(await page.locator(".barDate").count(), 30);
    await page.locator(".heatGrid button").last().focus();
    assert.match(await page.locator(".heatFoot").innerText(), /1,800/);
    await page.locator(".methodNote summary").click();
    await shot("alpha23-stats-detail");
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

    await ctx.close();
    async function check(name, runCase, options) {
      const state = await setup(browser, errors, options);
      try {
        await runCase(state);
        assert.deepEqual(errors, []);
        console.log("Checked", name);
      } finally {
        await state.ctx.close();
      }
    }
    await check(
      "early approval and task search",
      async ({ page, click, enterPage }) => {
        await enterPage(page);
        await click(".chooseDir");
        await page.locator("[aria-label=选择模型]").selectOption("test");
        await page.evaluate(() => (window.hold = true));
        await page.fill("textarea", "pure-mock");
        await page.locator("textarea").press("Enter");
        await page.waitForFunction(() => window.round.a === 1);
        await page.evaluate(() => {
          const first = window.calls.find((c) => c.method === "turn/start");
          window.notify(
            "a",
            "item/commandExecution/requestApproval",
            { turnId: "prior", command: "echo MOCK_ONLY" },
            310,
          );
          window.notify(
            "a",
            "item/commandExecution/requestApproval",
            {
              turnId: "t1",
              networkApprovalContext: {
                host: "demo.invalid",
                protocol: "https",
              },
            },
            311,
          );
          window.dispatch("a", {
            id: first.id,
            result: { turn: { id: "t1", status: "inProgress" } },
          });
        });
        await page.waitForSelector(".approval");
        await page.waitForSelector('button[title="停止"]:enabled');
        const labels = await page.locator(".approval").innerText();
        assert.doesNotMatch(labels, /MOCK_ONLY/);
        assert.match(labels, /https.*demo\.invalid/);
        assert.equal(await page.evaluate(() => window.decision?.id), 310);
        assert.equal(
          await page.evaluate(() => window.decision?.error?.code),
          -32601,
        );
        await page.getByText("允许本次", { exact: true }).click();
        await page.waitForFunction(() => window.decision?.id === 311);
        assert.equal(
          await page.evaluate(() => window.decision.result.decision),
          "accept",
        );
        await page.evaluate(() =>
          window.notify(
            "a",
            "item/fileChange/requestApproval",
            { itemId: "files", reason: "requested extra access" },
            312,
          ),
        );
        await page.getByText(/缺少可核对/).waitFor();
        assert.equal(
          await page.locator(".approval .primary").isDisabled(),
          true,
        );
        await page.evaluate(() =>
          window.notify("a", "item/fileChange/patchUpdated", {
            itemId: "files",
            changes: [
              {
                kind: { type: "delete" },
                path: "D:/personal/mock.txt",
                diff: "not-displayed",
              },
            ],
          }),
        );
        await page.getByText(/删除 · D:\/personal\/mock.txt/).waitFor();
        assert.equal(
          await page.locator(".approval .primary").isEnabled(),
          true,
        );
        await page.getByText("拒绝", { exact: true }).click();
        await page.waitForFunction(
          () =>
            window.decision?.id === 312 &&
            window.decision.result?.decision === "decline",
        );
        await click(".taskButton");
        await page.waitForSelector(".taskLine.running");
        const row = await page.locator(".taskLine.running").innerText();
        await page.getByLabel("搜索任务").fill("test");
        const matches = await page.locator(".taskLine.running").count();
        assert.match(row, /test/i);
        assert.equal(matches, 1);
        await page.keyboard.press("Escape");
        await page.evaluate(() =>
          window.notify("a", "turn/completed", {
            turn: { id: "t1", status: "completed", durationMs: 1300 },
          }),
        );
        await page.waitForSelector('button[title="发送"]');
        await page.fill("textarea", "retry");
        await page.locator("textarea").press("Enter");
        await page.waitForFunction(() => window.round.a === 2);
        await page.evaluate(() => {
          const second = window.calls
            .filter((c) => c.method === "turn/start")
            .at(-1);
          window.dispatch("a", {
            id: second.id,
            error: { message: "network" },
          });
        });
        await page.waitForSelector(".workspace .error");
        await click(".taskButton");
        await page.waitForSelector(".taskLine.unsent");
        const firstCount = await page.locator(".taskLine.unsent").count();
        await page.keyboard.press("Escape");
        await page.locator(".thread").last().click();
        await page.waitForSelector(".thread.active");
        await click(".taskButton");
        await page.waitForSelector(".taskLine.completed");
        assert.equal(firstCount, 1);
        await page.locator(".taskLine.unsent button").first().click();
        await page.waitForFunction(
          () => document.querySelector("textarea")?.value === "retry",
        );
        await page.waitForSelector(".workspace .error");
        assert.equal(await page.evaluate(() => window.round.a), 2);
      },
    );
    await check(
      "restored project check",
      async ({ page, click, enterPage }) => {
        await enterPage(page);
        await click(".overviewButton");
        page.once("dialog", (d) => d.accept());
        await page
          .locator(".accountBlock .localDraftOption input")
          .first()
          .check();
        await page.keyboard.press("Escape");
        await click(".chooseDir");
        await page.fill("textarea", "held-prompt");
        await page.locator("textarea").press("Enter");
        await page.waitForSelector('button[title="停止"]:enabled');
        await page.evaluate(() =>
          window.notify("a", "hub/disconnected", { reason: "test" }),
        );
        await page.waitForFunction(() => !document.querySelector("textarea"));
        const pending = await page.evaluate(() =>
          Object.entries(localStorage)
            .filter(([k]) => k.startsWith("hubDraft18:"))
            .map(([, v]) => {
              const d = JSON.parse(v).row;
              return [d.dir, d.turnId, !!d.draft];
            }),
        );
        await page.reload();
        await enterPage(page);
        await page.evaluate(() => (window.responseChanged = true));
        await click(".thread");
        await page.getByText("重新打开", { exact: true }).waitFor();
        assert.match(await page.locator(".targetWarning").innerText(), /目录/);
        assert.equal(
          await page.locator("textarea").evaluate((e) => e.readOnly),
          true,
        );
        assert.equal(pending.length, 2);
        const readSaved = () =>
          page.evaluate(() =>
            Object.entries(localStorage)
              .filter(([k]) => k.startsWith("hubDraft18:"))
              .map(([, v]) => JSON.parse(v).row),
          );
        assert.ok(
          (await readSaved()).every(
            (row) => row.dir === "D:/personal" && row.turnId === "t1",
          ),
        );
        await click(".taskButton");
        await page.locator(".taskLine.pending button").first().click();
        await page.getByText("重新打开", { exact: true }).waitFor();
        assert.equal((await readSaved()).length, 2);
        await page.evaluate(() => {
          window.responseChanged = false;
          window.originalEnded = true;
        });
        await page.getByText("重新打开", { exact: true }).click();
        await page.getByText("核对状态", { exact: true }).click();
        page.once("dialog", (d) => d.accept());
        await page.getByText("查看历史并解除暂停").click();
        await page.waitForFunction(
          () => !document.querySelector("textarea").readOnly,
        );
        assert.equal(await page.inputValue("textarea"), "held-prompt");
        assert.equal(await page.evaluate(() => window.round.a), 0);
      },
    );
    await check(
      "pair and approval space",
      async ({ page, click, enterPage }) => {
        await page.evaluate(() =>
          localStorage.setItem(
            "hubProfiles",
            JSON.stringify([
              { key: "a", name: "主账号", home: "~/.codex" },
              { key: "b", name: "副账号", home: "~/.codex-second" },
              { key: "c", name: "工作账号", home: "D:/only-mock" },
            ]),
          ),
        );
        await page.reload();
        await enterPage(page);
        await page.locator(".profile").nth(1).click();
        await page.waitForSelector(".quotaNotice.warning");
        await click(".profile");
        await click(".splitSwitch");
        const keys = () =>
          page
            .locator('select[aria-label="此栏账号"]')
            .evaluateAll((elements) => elements.map((e) => e.value));
        await page.locator('select[aria-label="此栏账号"]').nth(1).focus();
        await page
          .locator('select[aria-label="此栏账号"]')
          .nth(1)
          .selectOption("c");
        await page.getByLabel("工作账号提问").fill("C isolated");
        await page.getByLabel("主账号提问").click();
        const pair1 = await keys();
        await click(".splitSwitch");
        const single = await page
          .locator("textarea")
          .first()
          .getAttribute("aria-label");
        await click(".splitSwitch");
        const pair2 = await keys();
        assert.deepEqual(pair1, ["a", "c"]);
        assert.equal(single, "主账号提问");
        assert.deepEqual(pair1, pair2);
        await page.setViewportSize({ width: 900, height: 640 });
        const target = page.getByRole("region", { name: "工作账号工作区" });
        await page.evaluate(() => {
          window.round.c = 0;
          window.notify("c", "account/rateLimits/updated", {
            rateLimits: {
              primary: { usedPercent: 95, windowDurationMins: 300 },
            },
          });
        });
        await target.locator(".chooseDir").click();
        await target.locator("textarea").fill("mock");
        await target.locator("textarea").press("Enter");
        await target.locator(".taskSummary").waitFor();
        await target.locator("textarea").fill("draft\n".repeat(30));
        await page.evaluate(() => {
          window.notify("c", "turn/plan/updated", {
            plan: [{ status: "inProgress", step: "step".repeat(90) }],
          });
          window.notify(
            "c",
            "item/commandExecution/requestApproval",
            {
              command: "echo MOCK ".repeat(40),
              cwd: "D:/personal",
              reason: "reason".repeat(20),
            },
            54,
          );
        });
        await target.locator(".approval").waitFor();

        await target.locator(".taskSummary").click();
        await target.locator(".taskDetails").waitFor();
        for (const selector of [
          ".paneStop",
          ".approval button",
          ".composerTools button[title=停止]",
        ]) {
          const rect = await target.locator(selector).first().boundingBox();
          assert.ok(
            rect && rect.y > 0 && rect.y + rect.height <= 640,
            selector,
          );
        }
        await page.screenshot({
          path: path.join("src-tauri", "target", "alpha23-small-stress.png"),
        });
        await target.locator(".paneStop").click();
        assert.deepEqual(
          await page.evaluate(() =>
            window.calls
              .filter((c) => c.method === "turn/interrupt")
              .map((c) => [c.key, c.params.threadId, c.params.turnId]),
          ),
          [["c", "same", "t1"]],
        );
      },
    );
    await check(
      "cross-window settings",
      async ({ page, click, enterPage, another }) => {
        await enterPage(page);
        const settings = async (pg) =>
          await pg.evaluate(() =>
            JSON.parse(localStorage.getItem("hubProfiles")).map(
              ({ key, name, ownerHash, saveDrafts, encryptDrafts }) => [
                key,
                name,
                !!ownerHash,
                !!saveDrafts,
                !!encryptDrafts,
              ],
            ),
          );
        const edit = async (pg, n, name) => {
          await pg.locator(".overviewButton").click();
          await pg.locator('.accountBlock button[title="编辑"]').nth(n).click();
          await pg.locator("#profileName").fill(name);
          await pg.getByRole("button", { name: "保存", exact: true }).click();
          await pg.waitForFunction(
            ({ n, name }) =>
              JSON.parse(localStorage.hubProfiles)[n]?.name === name,
            { n, name },
          );
        };
        const pg2 = await another();
        await click(".overviewButton");
        await page
          .locator('[aria-label="主账号草稿保存方式"]')
          .selectOption("windows");
        page.once("dialog", (d) => d.accept());
        await page
          .locator(".accountBlock .localDraftOption input")
          .first()
          .check();
        await page.keyboard.press("Escape");
        await page.fill("textarea", "only-for-mock");
        await page.waitForFunction(() =>
          Object.keys(localStorage).some((k) => k.startsWith("hubDraft18:")),
        );

        await edit(pg2, 1, "New B");
        const s2 = await settings(page);
        await page.reload();
        await enterPage(page);
        const restored = await page.inputValue("textarea");
        const storedCount = await page.evaluate(
          () =>
            Object.keys(localStorage).filter((k) => k.startsWith("hubDraft18:"))
              .length,
        );
        assert.equal(storedCount, 2);
        assert.equal(restored, "only-for-mock");
        assert.equal(s2[0][4], true);
        assert.equal(s2[1][1], "New B");

        await click(".overviewButton");
        await page.locator('.accountBlock button[title="编辑"]').nth(1).click();
        page.once("dialog", (d) => d.accept());
        await page.getByRole("button", { name: "移除", exact: true }).click();
        await page.waitForFunction(
          () => JSON.parse(localStorage.hubProfiles).length === 1,
        );

        await edit(pg2, 0, "A change");
        const s3 = await settings(page);
        assert.equal(s3.length, 1);
        assert.equal(s3[0][1], "A change");

        await pg2.close();
      },
    );
    await check(
      "cross-window statistics",
      async ({ page, click, enterPage, another }) => {
        await enterPage(page);
        const pg2 = await another();
        await click(".chooseDir");
        await page.fill("textarea", "journal test");
        await page.locator("textarea").press("Enter");
        await page.waitForSelector('button[title="停止"]:enabled');
        await page.evaluate(() =>
          window.notify("a", "turn/completed", {
            turn: { id: "t1", status: "completed", durationMs: 2000 },
          }),
        );
        await page.waitForSelector('button[title="发送"]');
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
        const before = (await readRows()).length;
        await pg2.locator(".taskButton").click();
        await pg2.waitForSelector(".taskLine.completed");
        pg2.once("dialog", (d) => d.accept());
        await pg2.locator(".centerNav > button").click();
        await pg2.waitForSelector(".noRows");
        const after = (await readRows()).length;
        await page.evaluate(() => {
          const total = {
            inputTokens: 600,
            cachedInputTokens: 90,
            outputTokens: 400,
            totalTokens: 1000,
          };
          window.notify("a", "thread/tokenUsage/updated", {
            tokenUsage: { total, last: total },
          });
        });
        await page.waitForTimeout(350);
        const late = await readRows();
        assert.equal(before, 1);
        assert.equal(after, 0);
        assert.equal(late.length, 0);

        await pg2.keyboard.press("Escape");
        await page.locator(".profile").nth(1).click();
        await page.waitForSelector(".quotaNotice.warning");
        const hashBound = await page.evaluate(
          () =>
            !!JSON.parse(localStorage.hubProfiles).find((p) => p.key === "b")
              ?.ownerHash,
        );
        await pg2.locator(".overviewButton").click();
        await pg2.locator('.accountBlock button[title="编辑"]').first().click();
        await pg2.locator("#profileName").fill("Main");
        await pg2.getByRole("button", { name: "保存", exact: true }).click();
        await pg2.waitForFunction(
          () => JSON.parse(localStorage.hubProfiles)[0].name === "Main",
        );
        const hashStillBound = await page.evaluate(
          () =>
            !!JSON.parse(localStorage.hubProfiles).find((p) => p.key === "b")
              ?.ownerHash,
        );
        assert.ok(hashBound && hashStillBound);

        await pg2.close();
      },
    );
    await check("identity reservation", async ({ page, click, enterPage }) => {
      await enterPage(page);
      await click(".overviewButton");
      await page
        .locator('[aria-label="主账号草稿保存方式"]')
        .selectOption("windows");
      page.once("dialog", (d) => d.accept());
      await page
        .locator(".accountBlock .localDraftOption input")
        .first()
        .check();
      await page.keyboard.press("Escape");
      await page.fill("textarea", "OnlyMock");
      await page.waitForFunction(() =>
        Object.keys(localStorage).some((k) => k.startsWith("hubDraft18:")),
      );
      await page.reload();
      await page.waitForSelector(".profile");
      await page.evaluate(() => {
        window.sameEmail = true;
        const ipc = window.__TAURI_INTERNALS__;
        const base = ipc.invoke.bind(ipc);
        ipc.invoke = async (cmd, args) => {
          if (cmd === "restore_draft")
            await new Promise((ok) => (window.unlockNow = ok));
          return base(cmd, args);
        };
      });
      await click(".profile");
      await page.waitForFunction(() => typeof window.unlockNow === "function");
      await page.locator(".profile").nth(1).click();

      await page.waitForSelector(".loginForm");
      await page.evaluate(() => window.unlockNow());
      await page.waitForFunction(() =>
        document
          .querySelector(".overviewButton span")
          ?.textContent?.includes("1"),
      );
      await page.keyboard.press("Escape");
      await click(".overviewButton");
      const checked = await page.locator('button[title="断开"]').count();
      assert.equal(checked, 1);
    });

    await check(
      "same account edits and binding changes",
      async ({ page, enterPage, another }) => {
        await enterPage(page);
        const p2 = await another();
        const edit = async (pg) => {
          await pg.locator(".overviewButton").click();
          await pg
            .locator('.accountBlock button[title="编辑"]')
            .first()
            .click();
        };
        const save = async (pg) =>
          pg.getByRole("button", { name: "保存", exact: true }).click();
        const observe = async (pg, name) =>
          pg.waitForFunction(
            (name) =>
              document.querySelector(".profileName strong")?.textContent ===
              name,
            name,
          );
        await edit(p2);
        await p2.locator("#note").fill("windows");
        await edit(page);
        await page.fill("#profileName", "First");
        await save(page);
        await observe(p2, "First");
        await save(p2);
        await page.waitForFunction(
          () => JSON.parse(localStorage.hubProfiles)[0].note === "windows",
        );
        assert.equal(
          await page.evaluate(
            () => JSON.parse(localStorage.hubProfiles)[0].name,
          ),
          "First",
        );
        await edit(p2);
        await p2.fill("#profileName", "Stale");
        await edit(page);
        await page.fill("#profileName", "Second");
        await save(page);
        await observe(p2, "Second");
        await save(p2);
        await p2.getByText(/另一窗口也编辑了此项/).waitFor();
        assert.equal(
          await page.evaluate(
            () => JSON.parse(localStorage.hubProfiles)[0].name,
          ),
          "Second",
        );
        await p2.evaluate(() => {
          const rows = JSON.parse(localStorage.hubProfiles);
          rows[0].ownerHash = "f".repeat(64);
          localStorage.hubProfiles = JSON.stringify(rows);
        });
        await page.waitForSelector(".identityGuard");
        assert.equal(await page.locator(".identityGuard .primary").count(), 0);
        await page.locator(".profile").first().click();
        assert.equal(
          await page.evaluate(
            () =>
              window.calls.filter((c) => c.method === "account/read").length,
          ),
          1,
        );
        assert.equal(await page.locator("textarea,.thread").count(), 0);
        await p2.close();
      },
    );

    await check(
      "recover encrypted copies when an old setting is off",
      async ({ page, click, enterPage }) => {
        await enterPage(page);
        await click(".overviewButton");
        await page
          .locator('[aria-label="主账号草稿保存方式"]')
          .selectOption("windows");
        page.once("dialog", (d) => d.accept());
        await page
          .locator(".accountBlock .localDraftOption input")
          .first()
          .check();
        await page.keyboard.press("Escape");
        await page.fill("textarea", "old-encrypted-draft");
        await page.waitForFunction(
          () =>
            Object.keys(localStorage).filter((k) => k.startsWith("hubDraft18:"))
              .length === 2,
        );
        await page.evaluate(() => {
          const rows = JSON.parse(localStorage.hubProfiles);
          rows[0].saveDrafts = false;
          rows[0].encryptDrafts = false;
          localStorage.hubProfiles = JSON.stringify(rows);
        });
        await page.reload();
        await enterPage(page);
        assert.equal(await page.inputValue("textarea"), "");
        await click(".overviewButton");
        await page.getByText("恢复加密草稿", { exact: true }).click();
        await page.waitForFunction(
          () => JSON.parse(localStorage.hubProfiles)[0].saveDrafts === true,
        );
        await page.keyboard.press("Escape");
        assert.equal(await page.inputValue("textarea"), "old-encrypted-draft");
        assert.equal(
          await page.evaluate(() =>
            Object.values(localStorage).some((v) =>
              v.includes("old-encrypted-draft"),
            ),
          ),
          false,
        );
      },
    );
    await check("identity guard", async ({ page, click, enterPage }) => {
      await enterPage(page);
      await page.locator(".thread").last().click();
      await page.waitForSelector(".thread.active");
      await page.locator("textarea").fill("local-only prompt");
      await page.evaluate(() =>
        window.notify("a", "hub/disconnected", {
          reason: "登录状态已变化，请重连以确认身份",
        }),
      );
      await page.waitForSelector(".identityGuard");
      await page.evaluate(() => (window.alternate = true));
      await click(".profile");
      await page.waitForSelector("#boundEmail");
      await page.keyboard.press("Escape");
      assert.equal(
        await page.locator(".thread,article section,textarea").count(),
        0,
      );
      await page.evaluate(() => (window.alternate = false));
      await page.locator(".identityGuard .primary").click();
      await page.waitForSelector("textarea");
      assert.equal(await page.inputValue("textarea"), "local-only prompt");
    });
    assert.deepEqual(errors, []);
    await check(
      "team parallel dispatch and primary summary",
      async ({ page, click, enterPage }) => {
        await page.setViewportSize({ width: 960, height: 680 });
        await enterPage(page);
        await page.locator(".profile").nth(1).click();
        await page.waitForSelector(".quotaNotice.warning");
        await click(".profile");
        await page.evaluate(() => {
          window.teamTest = true;
        });
        await click(".teamButton");
        await page
          .getByLabel("共同任务")
          .fill("排查导出失败的原因，提出修复方案和回归用例");
        await click(".teamFolder");
        await page.screenshot({
          path: path.join("src-tauri", "target", "alpha24-team.png"),
        });
        assert.equal(
          await page
            .locator(".teamDialog")
            .evaluate((el) => el.scrollWidth <= el.clientWidth),
          true,
        );
        await click(".teamActions .primary");
        await page.waitForFunction(
          () => window.round.a === 1 && window.round.b === 1,
        );
        assert.equal(await page.locator(".teamBanner").count(), 2);
        assert.equal(
          await page.locator(".workspace textarea[readonly]").count(),
          2,
        );
        const finish = async (key, id, text) =>
          page.evaluate(
            ({ key, id, text }) => {
              const tag = { threadId: "team-" + key, turnId: id },
                item = { type: "agentMessage", id: "reply-" + id, text };
              window.notify(key, "item/completed", { ...tag, item });
              window.notify(key, "turn/completed", {
                ...tag,
                turn: { id, status: "completed", items: [item] },
              });
            },
            { key, id, text },
          );
        await finish("b", "t1", "独立验收结果");
        assert.equal(await page.evaluate(() => window.round.a), 1);
        await finish("a", "t1", "主账号排查结果");
        await page.waitForFunction(() => window.round.a === 2);
        await finish("a", "t2", "汇总的最终结论");
        await click(".teamButton");
        await page.getByText("已汇总", { exact: true }).waitFor();
        assert.equal(
          await page.locator(".teamResult pre").first().innerText(),
          "汇总的最终结论",
        );
        assert.equal(
          await page.evaluate(
            () =>
              window.calls.filter((p) => p.method === "thread/start").length,
          ),
          2,
        );
        assert.equal(
          await page.evaluate(
            () =>
              window.calls.some((p) => p.method === "thread/fork") ||
              !!window.native,
          ),
          false,
        );
        await page.screenshot({
          path: path.join("src-tauri", "target", "alpha24-results.png"),
        });
      },
    );
    await require("./recovery.cjs")(check);
    await require("./dispatch.cjs")(check);
    console.log("Desktop smoke passed");
  } finally {
    await browser.close();
  }
}
module.exports = { setup };
if (require.main === module)
  run().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
