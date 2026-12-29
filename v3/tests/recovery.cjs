// Run through desktop.cjs with the same isolated app-server and virtual homes.
const assert = require("node:assert/strict");

async function openThread(page, older = true) {
  const rows = page.locator(".thread");
  await (older ? rows.last() : rows.first()).click();
  await page.waitForSelector(".thread.active");
}
async function send(page, text) {
  await page.fill("textarea", text);
  await page.locator("textarea").press("Enter");
}
const sent = (page) =>
  page.evaluate(() =>
    window.calls
      .filter((c) => c.method === "turn/start")
      .map((c) => c.params.threadId),
  );
async function complete(page, n, threadId = "older") {
  await page.evaluate(
    ({ n, threadId }) =>
      window.notify("a", "turn/completed", {
        threadId,
        turnId: "t" + n,
        turn: { id: "t" + n, status: "completed" },
      }),
    { n, threadId },
  );
  await page.waitForSelector('button[title="发送"]');
}
async function holdStart(page) {
  await page.evaluate(() => {
    window.hold = true;
    const timer = window.setTimeout;
    window.setTimeout = (fn, t, ...args) =>
      timer(fn, t === 60000 ? 250 : t, ...args);
  });
}
async function review(page) {
  page.once("dialog", (d) => d.accept());
  await page.getByText("查看历史并解除暂停").click();
  await page.waitForFunction(
    () => !document.querySelector("textarea").readOnly,
  );
}

module.exports = async function recoveryChecks(check) {
  await check(
    "confirmed history releases a stalled writer without repeating its turn",
    async ({ page, enterPage, another }) => {
      await enterPage(page);
      const other = await another();
      await openThread(page);
      await openThread(other);
      await send(page, "no terminal");
      await page.waitForSelector('button[title="停止"]:enabled');
      await other.getByText(/另一窗口正在处理此会话/).waitFor();
      await page.fill("textarea", "next draft");
      await page.evaluate(() => {
        window.readTail = {
          id: "t1",
          status: "completed",
          items: [
            {
              type: "userMessage",
              content: [{ type: "text", text: "no terminal" }],
            },
            {
              type: "agentMessage",
              id: "answer",
              text: "recovered from exact history",
            },
          ],
        };
        window.notify("a", "thread/status/changed", {
          threadId: "older",
          status: { type: "idle" },
        });
      });
      await page
        .locator(".log")
        .getByText("recovered from exact history")
        .waitFor();
      await other.waitForFunction(
        () => !document.querySelector(".targetWarning"),
      );
      assert.equal(await page.inputValue("textarea"), "next draft");
      assert.deepEqual(await sent(page), ["older"]);
      assert.deepEqual(await sent(other), []);
      await other.close();
    },
  );
  await check(
    "writer conflict signals only the idle owner and never resends automatically",
    async ({ page, enterPage, another }) => {
      await enterPage(page);
      const other = await another();
      await openThread(page);
      await openThread(other);
      await send(page, "previous");
      await page.waitForSelector('button[title="停止"]:enabled');
      await complete(page, 1);
      await other.waitForFunction(
        () => !document.querySelector(".targetWarning"),
      );
      await page.fill("textarea", "owner draft");
      await other.evaluate(() => {
        const orig = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
          if (cmd === "packet" && args.data.method === "thread/resume") {
            window.dispatch(args.key, {
              id: args.data.id,
              error: {
                code: -32600,
                message: "thread older already has an active writer",
              },
            });
            return;
          }
          return orig(cmd, args);
        };
      });
      await send(other, "second window");
      await other.getByText(/另一个窗口正在使用此会话/).waitFor();
      await page.waitForFunction(
        () =>
          window.calls.filter((p) => p.method === "initialize").length === 2,
      );
      assert.equal(await page.inputValue("textarea"), "owner draft");
      assert.equal(await other.inputValue("textarea"), "second window");
      assert.deepEqual(await sent(other), []);
      assert.deepEqual(await sent(page), ["older"]);
      await other.close();
    },
  );
  await check(
    "Skydive routing, user cancellation, failure and isolated desktop fallback",
    async ({ page, click, enterPage }) => {
      await enterPage(page);
      await openThread(page);
      await page.fill("textarea", "private draft");
      const sky = page.getByRole("button", { name: "Skydive", exact: true });
      page.once("dialog", (d) => d.dismiss());
      await sky.click();
      assert.ok(!(await page.evaluate(() => window.skyRequest)));
      page.once("dialog", (d) => d.accept());
      await sky.click();
      await page
        .locator(".notice")
        .getByText(/Windows 已接受 Skydive/)
        .waitFor();
      assert.deepEqual(
        await page.evaluate(() => Object.keys(window.skyRequest).sort()),
        ["epoch", "key"],
      );
      assert.ok(!(await page.evaluate(() => window.native)));
      assert.equal(await page.inputValue("textarea"), "private draft");
      await page.evaluate(() => (window.skyError = true));
      page.once("dialog", (d) => d.accept());
      await sky.click();
      await page
        .getByText(/Skydive 启动超时/)
        .first()
        .waitFor();
      await page.getByRole("button", { name: "从官方窗口进入" }).click();
      await page
        .locator(".notice")
        .getByText(/请在左下角选择 Skydive/)
        .waitFor();
      assert.equal(await page.locator(".error").count(), 0);
      assert.deepEqual(
        await page.evaluate(() => [window.native.key, window.native.threadId]),
        ["a", null],
      );
      await page.evaluate(() => (window.skyError = false));
      await page.locator(".profile").nth(1).click();
      await page.waitForSelector(".quotaNotice.warning");
      page.once("dialog", (d) => d.accept());
      await sky.click();
      await page
        .locator(".notice")
        .getByText(/独立窗口/)
        .waitFor();
      assert.deepEqual(
        await page.evaluate(() => [
          window.skyRequest.key,
          window.native.key,
          window.native.threadId,
        ]),
        ["b", "b", null],
      );
      assert.deepEqual(await sent(page), []);
      await click(".profile");
      assert.equal(await page.inputValue("textarea"), "private draft");
    },
  );
  await check(
    "native launch from the account center forces a history read",
    async ({ page, click, enterPage }) => {
      await enterPage(page);
      await openThread(page);
      await send(page, "first");
      await page.waitForSelector('button[title="停止"]:enabled');
      await complete(page, 1);
      await click(".overviewButton");
      await page.locator(".accountBlock .nativeRow button").first().click();
      await page.waitForFunction(() => !!window.native);
      assert.equal(await page.evaluate(() => window.native.threadId), null);
      await page.keyboard.press("Escape");
      await page.evaluate(() => {
        window.readTail = { id: "external", status: "inProgress", items: [] };
        window.calls = [];
      });
      await send(page, "wait");
      await page
        .getByText(/原会话仍有任务进行中/)
        .first()
        .waitFor();
      assert.deepEqual(await sent(page), []);
      assert.ok(
        await page.evaluate(() =>
          window.calls.some((p) => p.method === "thread/read"),
        ),
      );
      assert.equal(await page.inputValue("textarea"), "wait");
    },
  );
  await check(
    "project writes across windows require consent and release on completion",
    async ({ page, another, enterPage }) => {
      await enterPage(page);
      await openThread(page);
      const b = await another();
      await b.locator(".profile").nth(1).click();
      await b.waitForSelector(".quotaNotice.warning");
      await openThread(b, false);
      for (const pg of [page, b])
        await pg.locator("[aria-label=项目权限]").selectOption("write");
      await send(page, "project A");
      await page.waitForSelector('button[title="停止"]:enabled');
      let question = "";
      b.once("dialog", async (d) => {
        question = d.message();
        await d.dismiss();
      });
      await send(b, "project B");
      await b
        .getByText(/已取消并行写入/)
        .first()
        .waitFor();
      assert.match(question, /另一窗口/);
      assert.deepEqual(await sent(b), []);
      assert.equal(await b.inputValue("textarea"), "project B");
      await complete(page, 1);
      await b.waitForFunction(
        async () =>
          !(await navigator.locks.query()).held.some((l) =>
            l.name.startsWith("hubWrite23:"),
          ),
      );
      await b.locator("textarea").press("Enter");
      await b.waitForSelector('button[title="停止"]:enabled');
      assert.deepEqual(await sent(b), ["same"]);
      const held = await b.evaluate(async () =>
        (await navigator.locks.query()).held
          .filter((l) => l.name.startsWith("hubWrite23:"))
          .map((l) => l.name),
      );
      assert.equal(held.length, 1);
      assert.doesNotMatch(held[0], /personal|project B/i);
      await b.close();
      await page.waitForFunction(
        async () =>
          !(await navigator.locks.query()).held.some((l) =>
            l.name.startsWith("hubWrite23:"),
          ),
      );
    },
  );
  await check(
    "approval target changes during held mouse, touch and Space actions",
    async ({ page, enterPage, click, ctx }) => {
      await enterPage(page);
      await click(".chooseDir");
      await send(page, "local");
      await page.waitForSelector('button[title="停止"]:enabled');
      const session = await ctx.newCDPSession(page);
      for (const input of ["mouse", "space", "touch"]) {
        for (const kind of ["rotate", "patch", "decline", "control"]) {
          await page.evaluate((kind) => {
            window.decisions = [];
            const request = (id, params) =>
              window.notify("a", "item/fileChange/requestApproval", params, id);
            if (kind === "patch") {
              window.notify("a", "item/fileChange/patchUpdated", {
                itemId: "patch",
                changes: [{ kind: { type: "update" }, path: "D:/FIRST" }],
              });
              request(503, { itemId: "patch" });
            } else if (kind === "control")
              request(505, { itemId: "unchanged", grantRoot: "D:/NORMAL" });
            else {
              request(501, { itemId: "first", grantRoot: "D:/FIRST" });
              request(502, { itemId: "other", grantRoot: "D:/OTHER" });
            }
          }, kind);
          const button = page.locator(
            kind === "decline"
              ? ".approval button:not(.primary)"
              : ".approval .primary",
          );
          await button.waitFor();
          const b = await button.boundingBox(),
            x = b.x + b.width / 2,
            y = b.y + b.height / 2;
          if (input === "mouse") {
            await page.mouse.move(x, y);
            await page.mouse.down();
          }
          if (input === "space") {
            await button.focus();
            await page.keyboard.down("Space");
          }
          if (input === "touch")
            await session.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x, y }],
            });
          await page.evaluate((kind) => {
            if (kind === "rotate" || kind === "decline")
              window.notify("a", "serverRequest/resolved", { requestId: 501 });
            if (kind === "patch")
              window.notify("a", "item/fileChange/patchUpdated", {
                itemId: "patch",
                changes: [{ kind: { type: "update" }, path: "D:/OTHER" }],
              });
          }, kind);
          if (kind !== "control")
            await page
              .locator(".approval pre")
              .filter({ hasText: "OTHER" })
              .waitFor();
          if (input === "mouse") await page.mouse.up();
          if (input === "space") await page.keyboard.up("Space");
          if (input === "touch")
            await session.send("Input.dispatchTouchEvent", {
              type: "touchEnd",
              touchPoints: [],
            });
          if (kind === "control")
            await page.waitForFunction(() => window.decisions.length > 0);
          await page.evaluate(
            () =>
              new Promise((r) =>
                requestAnimationFrame(() => requestAnimationFrame(() => r())),
              ),
          );
          const decisions = await page.evaluate(() =>
            window.decisions.map((m) => [m.id, m.result?.decision]),
          );
          assert.deepEqual(
            decisions,
            kind === "control" ? [[505, "accept"]] : [],
            input + " " + kind,
          );
          await page.evaluate(() => {
            for (const id of [501, 502, 503, 505])
              window.notify("a", "serverRequest/resolved", { requestId: id });
          });
          await page.waitForFunction(
            () => !document.querySelector(".approval"),
          );
        }
      }
      await session.detach();
    },
    { hasTouch: true },
  );

  await check(
    "conflicting receipt pauses controls until the original turn is corroborated",
    async ({ page, enterPage }) => {
      await enterPage(page);
      await openThread(page);
      await holdStart(page);
      await page.evaluate(() => {
        window.readTail = {
          id: "second-window",
          status: "inProgress",
          items: [
            { type: "userMessage", content: [{ type: "text", text: "继续" }] },
          ],
        };
      });
      await send(page, "继续");
      await page.getByText(/尚未确认任务归属/).waitFor();
      assert.equal(
        await page.locator('button[title="停止"]:enabled').count(),
        0,
      );
      await page.evaluate(() => {
        const req = window.calls.find((c) => c.method === "turn/start");
        const approve = (id, turnId, command) =>
          window.notify(
            "a",
            "item/commandExecution/requestApproval",
            {
              turnId,
              threadId: "older",
              kind: "command",
              itemId: "mock" + id,
              command,
              cwd: "D:/personal",
            },
            id,
          );
        approve(901, "second-window", "other request");
        window.dispatch("a", {
          id: req.id,
          result: {
            turn: { id: "actual-ack", status: "inProgress", items: [] },
          },
        });
        approve(902, "actual-ack", "my request");
      });
      await page.getByText(/任务回执冲突/).waitFor();
      await page.waitForFunction(
        () =>
          window.decision?.id === 901 && window.decision.error?.code === -32601,
      );
      assert.equal(await page.locator(".approval").count(), 0);
      assert.equal(
        await page.locator('button[title="停止"]:enabled').count(),
        0,
      );
      await page.evaluate(() => {
        window.readTail.id = "actual-ack";
      });
      await page.getByText("核对状态", { exact: true }).click();
      await page
        .locator(".approval pre")
        .filter({ hasText: "my request" })
        .waitFor();
      await page.getByText("允许本次", { exact: true }).click();
      await page.locator('button[title="停止"]').first().click();
      const result = await page.evaluate(() => ({
        approved: window.decisions
          .filter((m) => m.result?.decision === "accept")
          .map((m) => m.id),
        interrupted: window.calls
          .filter((c) => c.method === "turn/interrupt")
          .map((c) => c.params.turnId),
      }));
      assert.deepEqual(result, {
        approved: [902],
        interrupted: ["actual-ack"],
      });
      assert.deepEqual(await sent(page), ["older"]);
    },
  );
  await check(
    "success after manual review protects the next draft",
    async ({ page, enterPage }) => {
      await enterPage(page);
      await openThread(page);
      await holdStart(page);
      await send(page, "original");
      await review(page);
      assert.equal(await page.inputValue("textarea"), "original");
      await page.fill("textarea", "edited");
      await page.evaluate(() => {
        const call = window.calls.find((c) => c.method === "turn/start");
        window.dispatch("a", {
          id: call.id,
          result: { turn: { id: "t1", status: "inProgress" } },
        });
        window.notify("a", "turn/started", {
          threadId: "older",
          turnId: "t1",
          turn: { id: "t1", status: "inProgress" },
        });
      });
      await page.getByText(/迟到回执/).waitFor();
      await page.waitForFunction(() =>
        Object.keys(localStorage).some((k) => k.startsWith("hubThread22:")),
      );
      await page.locator("textarea").press("Enter");
      assert.equal(await page.inputValue("textarea"), "edited");
      assert.equal(
        await page.locator('button[title="发送"]:enabled').count(),
        0,
      );
      assert.deepEqual(await sent(page), ["older"]);
    },
  );
  await check(
    "dismissing native notice and revising the last reply keep the unsent prompt",
    async ({ page, enterPage }) => {
      await enterPage(page);
      await openThread(page);
      await page.locator(".nativeButton").first().click();
      await page.getByLabel("关闭原生窗口提示").click();
      await page.evaluate(() => {
        window.readTail = {
          id: "native",
          status: "completed",
          items: [{ type: "agentMessage", text: "native answer" }],
        };
      });
      await send(page, "first");
      await page.locator(".log").getByText("native answer").waitFor();
      assert.equal(await page.inputValue("textarea"), "first");
      await page.evaluate(() => {
        window.resumeTail = {
          ...window.readTail,
          items: [{ type: "agentMessage", text: "latest reply" }],
        };
      });
      await send(page, "second");
      await page.locator(".log").getByText("latest reply").waitFor();
      assert.equal(await page.inputValue("textarea"), "second");
      assert.deepEqual(await sent(page), []);
      await page.locator("textarea").press("Enter");
      await page.waitForSelector('button[title="停止"]:enabled');
      assert.deepEqual(await sent(page), ["older"]);
    },
  );

  await check(
    "same-thread contention, task indicator, release and separate conversations",
    async ({ page, another, enterPage, click }) => {
      await enterPage(page);
      await click(".overviewButton");
      page.once("dialog", (d) => d.accept());
      await page
        .locator(".accountBlock .localDraftOption input")
        .first()
        .check();
      await page.waitForFunction(
        () => JSON.parse(localStorage.hubProfiles)[0].saveDrafts,
      );
      await page.keyboard.press("Escape");
      const p2 = await another();
      await openThread(page);
      await openThread(p2);
      await send(page, "warm one");
      await page.waitForSelector('button[title="停止"]:enabled');
      await complete(page, 1);
      await p2.evaluate(() => (window.round.a = 1));
      await send(p2, "warm two");
      await p2.waitForSelector('button[title="停止"]:enabled');
      await complete(p2, 2);
      await page.evaluate(() => {
        window.round.a = 2;
        window.readTail = {
          id: "t2",
          status: "completed",
          items: [{ type: "agentMessage", text: "second reply" }],
        };
      });
      await send(page, "first sender");
      await page.locator(".log").getByText("second reply").waitFor();
      await page.locator("textarea").press("Enter");
      await page.waitForSelector('button[title="停止"]:enabled');
      await p2.getByText(/另一窗口正在处理此会话/).waitFor();
      assert.ok(await p2.locator(".nativeButton").isDisabled());
      assert.match(
        await p2.locator(".nativeButton").getAttribute("title"),
        /另一窗口/,
      );
      await send(p2, "other draft");
      assert.deepEqual(await sent(p2), ["older"]);
      assert.equal(await p2.inputValue("textarea"), "other draft");
      await p2.locator(".taskButton").click();
      await p2
        .locator('.taskLine[data-kind="remote"]')
        .getByText("其他窗口处理中")
        .waitFor();
      assert.equal(
        await p2.locator('.taskLine[data-kind="remote"] .rowStop').count(),
        0,
      );
      await p2.keyboard.press("Escape");
      await complete(page, 3);
      await p2.waitForFunction(() => !document.querySelector(".targetWarning"));
      assert.ok(await p2.locator(".nativeButton").isEnabled());
      await p2.evaluate(() => {
        window.readTail = {
          id: "t3",
          status: "completed",
          items: [{ type: "agentMessage", text: "third reply" }],
        };
        window.round.a = 3;
      });
      await p2.locator("textarea").press("Enter");
      await p2.locator(".log").getByText("third reply").waitFor();
      assert.equal(await p2.inputValue("textarea"), "other draft");
      assert.deepEqual(await sent(p2), ["older"]);
      await p2.locator("textarea").press("Enter");
      await p2.waitForSelector('button[title="停止"]:enabled');
      await openThread(page, false);
      await send(page, "separate");
      await page.waitForSelector('button[title="停止"]:enabled');
      assert.deepEqual(await sent(page), ["older", "older", "same"]);
      assert.deepEqual(await sent(p2), ["older", "older"]);
      await p2.close();
    },
  );
  await check(
    "simultaneous sends without draft saving and a closed owner",
    async ({ page, another, enterPage }) => {
      await enterPage(page);
      const other = await another();
      await Promise.all([openThread(page), openThread(other)]);
      await Promise.all([send(page, "A"), send(other, "B")]);
      const owner = await Promise.race(
        [page, other].map(async (p) => {
          await p.waitForSelector('button[title="停止"]:enabled');
          return p;
        }),
      );
      const waiting = owner === page ? other : page;
      await waiting.getByText(/另一窗口正在处理此会话/).waitFor();
      assert.deepEqual(await sent(owner), ["older"]);
      assert.deepEqual(await sent(waiting), []);
      await owner.close();
      await waiting.waitForFunction(
        () => !document.querySelector(".targetWarning"),
      );
      await waiting.evaluate(
        () =>
          (window.readTail = { id: "other", status: "inProgress", items: [] }),
      );
      await waiting.locator("textarea").press("Enter");
      await waiting.getByText(/上个窗口的任务状态尚未确认/).waitFor();
      assert.deepEqual(await sent(waiting), []);
      await waiting.evaluate(() => {
        window.readTail = {
          id: "other",
          status: "completed",
          items: [{ type: "agentMessage", text: "recovered" }],
        };
      });
      await waiting.locator("textarea").press("Enter");
      await waiting.locator(".log").getByText("recovered").waitFor();
      assert.deepEqual(await sent(waiting), []);
      assert.equal(
        await waiting.inputValue("textarea"),
        waiting === page ? "A" : "B",
      );
      await waiting.locator("textarea").press("Enter");
      await waiting.waitForSelector('button[title="停止"]:enabled');
      assert.deepEqual(await sent(waiting), ["older"]);
    },
  );

  await check(
    "quota denial recovered after reconnect blocks a retained draft",
    async ({ page, enterPage, click }) => {
      await enterPage(page);
      await click(".overviewButton");
      page.once("dialog", (d) => d.accept());
      await page
        .locator(".accountBlock .localDraftOption input")
        .first()
        .check();
      await page.waitForFunction(
        () => JSON.parse(localStorage.hubProfiles)[0].saveDrafts,
      );
      await page.keyboard.press("Escape");
      await click(".chooseDir");
      await send(page, "first");
      await page.waitForSelector('button[title="停止"]:enabled');
      await page.fill("textarea", "next");
      await page.evaluate(() =>
        window.notify("a", "hub/disconnected", { reason: "mock" }),
      );
      await page.waitForFunction(() => !document.querySelector("textarea"));
      await page.reload();
      await enterPage(page);
      await page.evaluate(
        () =>
          (window.readTail = {
            id: "t1",
            status: "failed",
            error: { codexErrorInfo: "usageLimitExceeded" },
            items: [
              {
                type: "userMessage",
                content: [{ type: "text", text: "first" }],
              },
            ],
          }),
      );
      await openThread(page, false);
      await page.getByText("核对状态", { exact: true }).click();
      await review(page);
      await page
        .locator(".log")
        .getByText(/额度已用完/)
        .waitFor();
      assert.equal(await page.inputValue("textarea"), "next");
      assert.equal(
        await page.evaluate(
          () =>
            Object.keys(localStorage).filter((k) =>
              k.startsWith("hubThread22:"),
            ).length,
        ),
        0,
      );
      assert.equal(
        await page.locator('button[title="发送"]:enabled').count(),
        0,
      );
      assert.equal(
        await page.evaluate(
          () =>
            window.calls.filter((c) => c.method === "account/rateLimits/read")
              .length,
        ),
        2,
      );
      await page.locator("textarea").press("Enter");
      assert.deepEqual(await sent(page), []);
    },
  );
  await check(
    "account removal preserves drafts on storage failures and resumes database cleanup",
    async ({ page, enterPage, click }) => {
      await enterPage(page);
      await page.locator(".profile").nth(1).click();
      await page.waitForSelector(".quotaNotice.warning");
      await click(".overviewButton");
      page.once("dialog", (d) => d.accept());
      await page
        .locator(".accountBlock .localDraftOption input")
        .nth(1)
        .check();
      await page.waitForFunction(
        () => JSON.parse(localStorage.hubProfiles)[1].saveDrafts,
      );
      await page.keyboard.press("Escape");
      await page.fill("textarea", "DRAFT-FOR-B-MOCK");
      await page.waitForFunction(
        () =>
          Object.keys(localStorage).filter((k) => k.startsWith("hubDraft18:"))
            .length === 2,
      );
      const stored = () =>
        page.evaluate(() =>
          Object.entries(localStorage)
            .filter(
              ([k]) =>
                k.startsWith("hubDraft18:") || k.startsWith("hubProfiles"),
            )
            .sort(),
        );
      const before = await stored();
      await click(".overviewButton");
      await page.locator('.accountBlock button[title="编辑"]').nth(1).click();
      await page.evaluate(() => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (k, v) {
          if (k === window.failureKey)
            throw new DOMException("Full", "QuotaExceededError");
          return set.call(this, k, v);
        };
      });
      const remove = async () => {
        page.once("dialog", (d) => d.accept());
        await page.getByRole("button", { name: "移除", exact: true }).click();
      };
      for (const key of [
        "hubProfilesPending",
        "hubProfilesBackup",
        "hubProfiles",
      ]) {
        await page.evaluate((k) => (window.failureKey = k), key);
        await remove();
        await page
          .locator(".modal")
          .getByText(/账号配置保存失败/)
          .waitFor();
        assert.deepEqual(await stored(), before);
        assert.equal(await page.locator(".profile").count(), 2);
      }
      await page.evaluate(() => {
        window.failureKey = null;
        for (const profile of JSON.parse(localStorage.hubProfiles))
          localStorage.setItem(
            "hubThread22:" + profile.ownerHash + ":old",
            profile.key,
          );
        const del = IDBObjectStore.prototype.delete;
        IDBObjectStore.prototype.delete = function (k) {
          if (this.name === "tasks") throw Error("database busy");
          return del.call(this, k);
        };
      });
      await remove();
      await page.getByText("重试清理", { exact: true }).waitFor();
      assert.equal(await page.locator(".profile").count(), 1);
      assert.ok(
        await page.evaluate(() => localStorage.getItem("hubRemoved22:b")),
      );
      await page.reload();
      await page.waitForSelector(".profile");
      await page.waitForFunction(() => !localStorage.getItem("hubRemoved22:b"));
      assert.deepEqual(
        await page.evaluate(() =>
          Object.entries(localStorage)
            .filter(([k]) => k.startsWith("hubThread22:"))
            .map(([, v]) => v),
        ),
        ["a"],
      );
      assert.equal(await page.locator(".profile").count(), 1);
      assert.equal(
        await page.evaluate(
          () =>
            Object.keys(localStorage).filter((k) => k.startsWith("hubDraft18:"))
              .length,
        ),
        0,
      );
    },
  );
};
