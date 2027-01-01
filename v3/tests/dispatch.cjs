const assert = require("node:assert/strict");
const path = require("node:path");

async function setupPair(page) {
  await page.evaluate(() => {
    window.dispatchTest = true;
  });
  await page.locator(".dispatchSwitch").click();
  await page.getByRole("button", { name: "连接所选账号" }).click();
  await page.getByRole("button", { name: "关联并开启分发" }).click();
  await page.locator(".dispatchDesk").waitFor();
  await page.waitForFunction(
    () => document.querySelectorAll(".threadOwner").length === 4,
  );
}
async function write(page, text) {
  await page.fill("textarea", text);
  await page.locator("textarea").press("Enter");
}
const calls = (page, method = "turn/start") =>
  page.evaluate((m) => window.calls.filter((v) => v.method === m), method);
async function complete(page, key, answer) {
  await page.evaluate(
    ({ key, answer }) => {
      const last = window.calls
        .filter((p) => p.key === key && p.method === "turn/start")
        .at(-1);
      const turnId = "t" + window.round[key];
      window.notify(key, "turn/completed", {
        threadId: last.params.threadId,
        turnId,
        turn: {
          id: turnId,
          status: "completed",
          items: [{ type: "agentMessage", text: answer }],
        },
      });
    },
    { key, answer },
  );
}
async function shot(page, tag) {
  const overflow = await page.evaluate(() =>
    [
      ".brandBar",
      "main",
      "aside",
      ".workspace",
      ".dispatchPair",
      ".dispatchTools",
      ".dispatchActions",
      ".relayBar",
      ".composerTools",
    ].filter((s) =>
      [...document.querySelectorAll(s)].some(
        (el) => el.scrollWidth > el.clientWidth + 1,
      ),
    ),
  );
  assert.deepEqual(overflow, []);
  await page.screenshot({
    path: path.join("src-tauri", "target", "alpha26-" + tag + ".png"),
  });
}
module.exports = async (check) => {
  await check(
    "background cleanup does not rotate an idle account needed for a waiting writer",
    async ({ page }) => {
      await page.clock.install();
      await page.reload();
      await setupPair(page);

      await page.getByLabel("选择任务项目").click();
      await write(page, "first");
      await page.waitForFunction(() => window.round.a === 1);
      await complete(page, "a", "done");
      await page.getByText("done", { exact: true }).waitFor();
      await page.keyboard.press("Control+n");
      await page.getByLabel("分发方式").selectOption("b");
      await page.getByLabel("任务权限").selectOption("write");
      await write(page, "hold writer");
      await page.waitForFunction(() => window.round.b === 1);
      await page.keyboard.press("Control+n");
      await page.getByLabel("分发方式").selectOption("a");
      await page.getByLabel("任务权限").selectOption("write");
      await write(page, "waiting writer");
      await page.locator(".dispatchWaiting").waitFor();
      await page.evaluate(() =>
        Object.defineProperty(document, "hasFocus", { value: () => false }),
      );
      await page.clock.fastForward(135000);
      await complete(page, "b", "ready");
      await page.waitForFunction(() => window.round.a === 2);
      assert.deepEqual(
        (await calls(page)).map((v) => v.key),
        ["a", "b", "a"],
      );
      assert.equal((await calls(page, "initialize")).length, 2);
    },
  );
  const startRelay = async (page) => {
    await page.locator(".thread").filter({ hasText: "A" }).last().click();
    await page.locator(".thread.active").waitFor();
    page.once("dialog", (d) => d.accept());
    await page.locator(".relaySwitch").click();
  };
  await check(
    "owner disconnection protects the original until the relay answer is committed",
    async ({ page, another }) => {
      await setupPair(page);
      const other = await another();
      await other.locator(".thread").last().click();
      await other.locator(".thread.active").waitFor();
      await other.fill("textarea", "keep this question");
      await startRelay(page);
      await write(page, "relay while owner offline");
      await page.waitForFunction(() => window.round.b === 1);
      const lock = other.getByText(/另一窗口正在处理此会话/);
      await lock.waitFor();
      await page.evaluate(() =>
        window.notify("a", "hub/disconnected", { reason: "offline" }),
      );
      await page.getByText("查看执行账号").waitFor();
      await other.locator("textarea").press("Enter");
      await other.locator("textarea").press("Enter");
      assert.ok(await lock.isVisible());
      assert.equal((await calls(other)).length, 0);
      await complete(page, "b", "worker answer");
      await lock.waitFor({ state: "hidden" });
      await other.getByText("worker answer", { exact: true }).waitFor();
      assert.equal(await other.inputValue("textarea"), "keep this question");
      assert.equal((await calls(page)).length, 1);
      await page
        .getByRole("button", { name: "重新连接", exact: true })
        .first()
        .click();
      await page.getByText("worker answer", { exact: true }).waitFor();
      assert.equal(await page.inputValue("textarea"), "");
    },
  );

  await check(
    "revoking in the other window freezes the queue and preserves both prompts",
    async ({ page, another }) => {
      await setupPair(page);
      await page.getByLabel("选择任务项目").click();
      for (const k of ["a", "b"]) {
        await write(page, "busy " + k);
        await page.waitForFunction((key) => window.round[key] === 1, k);
        await page.keyboard.press("Control+n");
      }
      await write(page, "pending");
      await page.locator(".dispatchWaiting").waitFor();
      await page.fill("textarea", "unfinished");
      const other = await another();
      await other.locator(".dispatchSwitch").click();
      await other.getByText("取消关联", { exact: true }).click();
      await page.waitForFunction(() => localStorage.hubDispatch26 === "[]");
      await page.locator('.dispatchSwitch[aria-pressed="false"]').waitFor();
      await complete(page, "b", "B done");
      await page.locator(".dispatchSwitch").click();
      const recovery = page.locator(".dispatchForm textarea");
      await recovery.last().waitFor();
      assert.deepEqual(
        await recovery.evaluateAll((rows) => rows.map((r) => r.value)),
        ["unfinished", "pending"],
      );
      assert.equal((await calls(page)).length, 2);
    },
  );

  await check(
    "removing an idle partner cannot strand an unrelated pinned task",
    async ({ page, another }) => {
      await setupPair(page);
      await page.getByLabel("选择任务项目").click();
      await write(page, "hold A");
      await page.waitForFunction(() => window.round.a === 1);
      await page.keyboard.press("Control+n");
      await page.getByLabel("分发方式").selectOption("a");
      await write(page, "pinned A");
      await page.locator(".dispatchWaiting").waitFor();
      await page.fill("textarea", "unfinished");
      async function removeB(pg) {
        await pg.locator(".overviewButton").click();
        await pg.locator('.accountBlock button[title="编辑"]').nth(1).click();
        await pg.getByRole("button", { name: "移除", exact: true }).click();
      }
      await removeB(page);
      await page.getByText(/关联组合还有未发任务/).waitFor();
      await page.keyboard.press("Escape");
      const other = await another();
      other.once("dialog", (d) => d.accept());
      await removeB(other);
      await page.waitForFunction(
        () => JSON.parse(localStorage.hubProfiles).length === 1,
      );
      await page.locator('.dispatchSwitch[aria-pressed="false"]').waitFor();
      await page.locator(".dispatchSwitch").click();
      await page.locator(".dispatchForm textarea").last().waitFor();
      assert.deepEqual(
        await page
          .locator(".dispatchForm textarea")
          .evaluateAll((rows) => rows.map((r) => r.value)),
        ["unfinished", "pinned A"],
      );
    },
  );

  await check(
    "opening the current directory by button or Ctrl+O only resumes the original",
    async ({ page }) => {
      await setupPair(page);
      await page.locator(".thread").filter({ hasText: "A" }).first().click();
      await page.locator(".thread.active").waitFor();
      await page.keyboard.press("Control+o");
      await page
        .locator("aside button")
        .filter({ hasText: "打开项目" })
        .click();
      await write(page, "resume");
      await page.waitForFunction(() => window.round.a === 1);
      assert.equal((await calls(page, "thread/start")).length, 0);
      assert.equal((await calls(page, "thread/fork")).length, 0);
      assert.equal(
        (await calls(page, "thread/resume"))[0].params.threadId,
        "same",
      );
      assert.equal((await calls(page))[0].params.threadId, "same");
      await page.evaluate(() => (window.folder = "D:/elsewhere"));
      page.once("dialog", (d) => d.accept());
      await page.keyboard.press("Control+o");
      await page.locator(".dispatchDesk").waitFor();
      await write(page, "second project");
      await page.waitForFunction(() => window.round.b === 1);
      assert.equal(
        (await calls(page, "thread/start"))[0].params.cwd,
        "D:/elsewhere",
      );
    },
  );

  await check(
    "changing workers clears an incompatible reasoning effort",
    async ({ page }) => {
      await page.evaluate(() => {
        const dispatch = window.dispatch;
        window.dispatch = (key, msg) => {
          if (key === "a" && msg.result?.data?.[0]?.model === "test")
            msg.result.data[0].supportedReasoningEfforts = [];
          return dispatch(key, msg);
        };
      });
      await setupPair(page);
      await page.getByLabel("选择任务项目").click();
      await page.getByLabel("任务模型").selectOption("test");
      await page.getByLabel("任务推理强度").selectOption("high");
      await page.getByLabel("分发方式").selectOption("a");
      await write(page, "use current model");
      await page.waitForFunction(() => window.round.a === 1);
      assert.equal((await calls(page))[0].params.effort, undefined);
      assert.equal((await calls(page))[0].params.model, "test");
    },
  );

  await check(
    "31 relay turns expand back to the native message, with usage and diff from the worker",
    async ({ page }) => {
      await setupPair(page);
      await startRelay(page);
      for (let i = 1; i <= 31; i++) {
        await write(page, "q " + i);
        await page.waitForFunction((n) => window.round.b === n, i);
        if (i === 1) {
          await page.evaluate(() => {
            const threadId = window.actual,
              turnId = "t1",
              total = {
                inputTokens: 1100,
                cachedInputTokens: 400,
                outputTokens: 300,
                totalTokens: 1400,
              };
            window.notify("b", "thread/tokenUsage/updated", {
              threadId,
              turnId,
              tokenUsage: { total, last: total, modelContextWindow: 10000 },
            });
            window.notify("b", "turn/diff/updated", {
              threadId,
              turnId,
              diff: "worker diff",
            });
          });
          await page.locator(".diffButton").click();
          await page.getByText("worker diff", { exact: true }).waitFor();
          await page.keyboard.press("Escape");
          await page.locator(".metrics").click();
          assert.match(await page.locator(".usageDetails").innerText(), /14%/);
          await page.keyboard.press("Escape");
        }
        await complete(page, "b", "ans " + i);
        await page.getByText("ans " + i, { exact: true }).waitFor();
        await page.waitForFunction(() => {
          const t = document.querySelector("textarea");
          return t && !t.readOnly && !t.value;
        });
      }
      await page.locator(".earlier").click();
      await page
        .locator(".messages")
        .getByText("older", { exact: true })
        .waitFor();
      assert.equal(await page.locator(".earlier").count(), 0);
      assert.equal(
        (await calls(page, "thread/start")).filter(
          (req) => req.params.ephemeral,
        ).length,
        31,
      );
    },
  );
  await check(
    "another window cannot send to the original while a peer is relaying",
    async ({ page, another }) => {
      await setupPair(page);
      const other = await another();
      await other.locator(".thread").last().click();
      await other.locator(".thread.active").waitFor();
      await other.fill("textarea", "other unsent draft");
      await page.locator(".thread").filter({ hasText: "A" }).last().click();
      page.once("dialog", (d) => d.accept());
      await page.locator(".relaySwitch").click();
      await write(page, "relay in progress");
      await page.waitForFunction(() => window.round.b === 1);
      await other.getByText(/另一窗口正在处理此会话/).waitFor();
      await other.locator("textarea").press("Enter");
      assert.equal((await calls(other)).length, 0);
      await complete(page, "b", "relay delivered");
      await other.getByText("relay delivered", { exact: true }).waitFor();
      await other
        .getByText(/另一窗口正在处理此会话/)
        .waitFor({ state: "hidden" });
      assert.equal(
        await other.locator("textarea").inputValue(),
        "other unsent draft",
      );
      assert.equal((await calls(other)).length, 0);
      await other.locator("textarea").press("Enter");
      await other.waitForFunction(() => window.round.a === 1);
      assert.equal((await calls(other))[0].params.threadId, "older");
      assert.equal((await calls(other, "thread/start")).length, 0);
      assert.equal((await calls(other, "thread/fork")).length, 0);
    },
  );
  await check(
    "unified collaboration starts only after review, remains single pane and summarizes once",
    async ({ page }) => {
      await setupPair(page);
      await page.getByLabel("选择任务项目").click();
      await page.fill("textarea", "分别排查前后端的错误并给出建议");
      await page
        .locator(".dispatchActions button")
        .filter({ hasText: "协作" })
        .click();
      assert.equal((await calls(page)).length, 0);
      await page.getByRole("button", { name: "开始协作" }).click();
      await page.waitForFunction(
        () => window.round.a === 1 && window.round.b === 1,
      );
      assert.equal(await page.locator(".workspace").count(), 1);
      await complete(page, "b", "peer review");
      await complete(page, "a", "primary result");
      await page.waitForFunction(() => window.round.a === 2);
      assert.match(
        (await calls(page)).at(-1).params.input[0].text,
        /peer review/,
      );
      await complete(page, "a", "combined result");
      await page.getByText("combined result", { exact: true }).waitFor();
      assert.equal((await calls(page)).length, 3);
      assert.equal((await calls(page, "thread/start")).length, 2);
      assert.equal((await calls(page, "thread/fork")).length, 0);
      await page.locator(".new").click();
      assert.equal(await page.getByLabel("新任务内容").inputValue(), "");
    },
  );
  await check(
    "link from cold start, route by capacity, queue once, and recover exact owner across matching IDs",
    async ({ page }) => {
      await setupPair(page);
      await page.getByLabel("选择任务项目").click();
      await page.getByLabel("任务模型").selectOption("test");
      await page.getByLabel("任务推理强度").selectOption("low");
      await page.fill("textarea", "检查项目中的异常处理与边界条件");
      await shot(page, "desk");
      await page.locator('button[aria-label="发送任务"]').click();
      await page.waitForFunction(() => window.round.a === 1);
      assert.equal((await calls(page))[0].params.effort, "low");
      await page.locator(".new").click();
      await write(page, "生成验收用例");
      await page.waitForFunction(() => window.round.b === 1);
      await page.keyboard.press("Control+n");
      await write(page, "等待空闲后再分析");
      await page.locator(".dispatchWaiting").waitFor();
      assert.equal((await calls(page)).length, 2);
      await page.setViewportSize({ width: 900, height: 640 });
      await shot(page, "queue");
      await complete(page, "b", "second");
      await page.waitForFunction(() => window.round.b === 2);
      const logs = await calls(page);
      assert.deepEqual(
        logs.map((c) => c.key),
        ["a", "b", "b"],
      );
      assert.equal(logs[2].params.input[0].text, "等待空闲后再分析");
      await complete(page, "a", "first");
      await complete(page, "b", "third");
      await page.locator(".thread").filter({ hasText: "B" }).last().click();
      await page.locator(".thread.active").waitFor();
      await write(page, "继续原会话");
      await page.waitForFunction(() => window.round.b === 3);
      assert.equal((await calls(page)).at(-1).params.threadId, "older");
      assert.equal((await calls(page, "thread/start")).length, 3);
      assert.equal((await calls(page, "thread/fork")).length, 0);
      assert.equal((await calls(page, "thread/resume")).at(-1).key, "b");
      await complete(page, "b", "done");
    },
  );
  await check(
    "handoff explicitly confirms sharing, never creates a second stored row, keeps a local answer across restart",
    async ({ page }) => {
      await setupPair(page);
      const row = page.locator(".thread").filter({ hasText: "A" }).last();
      await row.click();
      await page.locator(".thread.active").waitFor();
      await page.evaluate(() =>
        window.notify("a", "account/rateLimits/updated", {
          rateLimits: {
            primary: { usedPercent: 100, windowDurationMins: 300 },
          },
        }),
      );
      await page.locator(".quotaNotice.empty").waitFor();
      await page.fill("textarea", "继续这次分析");
      page.once("dialog", (d) => d.dismiss());
      await page.locator(".relaySwitch").click();
      await page.locator("textarea").press("Enter");
      assert.equal((await calls(page)).length, 0);
      page.once("dialog", (d) => d.accept());
      await page.locator(".relaySwitch").click();
      await page.getByLabel("选择模型").selectOption("test");
      await page.getByLabel("推理强度").selectOption("low");
      await page.locator("textarea").press("Enter");
      await page.waitForFunction(() => window.round.b === 1);
      const send = (await calls(page))[0];
      assert.equal(send.params.model, "test");
      assert.equal(send.params.effort, "low");
      assert.equal(send.key, "b");
      assert.match(send.params.input[0].text, /older/);
      assert.equal(
        (await calls(page, "thread/start"))[0].params.ephemeral,
        true,
      );
      await page.evaluate((id) => {
        window.notify(
          "b",
          "item/commandExecution/requestApproval",
          { threadId: id, turnId: "t1", command: "whoami", cwd: "D:/personal" },
          "relay-approval",
        );
      }, send.params.threadId);
      await page.locator(".approval").getByText("拒绝").click();
      await page.waitForFunction(() => window.decision?.key === "b");
      await complete(page, "b", "本机接力结果");
      await page.getByText("本机接力结果", { exact: true }).waitFor();
      await page.getByText("切回原账号").click();
      assert.equal(await page.getByLabel("选择模型").inputValue(), "");
      assert.equal(await page.locator("textarea").inputValue(), "");
      assert.equal((await calls(page, "thread/fork")).length, 0);
      assert.equal(await page.locator(".threadOwner").count(), 4);
      await page.setViewportSize({ width: 900, height: 640 });
      await shot(page, "relay");
      assert.equal(
        await page.evaluate(() =>
          Object.values(localStorage).some((v) => v.includes("本机接力结果")),
        ),
        false,
      );
      await page.reload();
      await page.locator(".dispatchSwitch").click();
      await page.getByRole("button", { name: "连接所选账号" }).click();
      await page.getByRole("button", { name: "进入工作台" }).click();
      await row.click();
      await page.getByText("本机接力结果", { exact: true }).waitFor();
      await page.getByText("引用接力").click();
      assert.match(await page.locator("textarea").inputValue(), /本机接力结果/);
      await page.locator("textarea").press("Enter");
      await page.waitForFunction(() => window.round.a === 1);
      assert.equal((await calls(page, "thread/start")).length, 0);
      assert.equal((await calls(page)).at(-1).params.threadId, "older");
    },
  );
  await check(
    "automatic new work skips exhausted account; manual pin and queued withdrawal remain available",
    async ({ page }) => {
      await setupPair(page);
      await page.getByLabel("选择任务项目").click();
      await page.evaluate(() =>
        window.notify("a", "account/rateLimits/updated", {
          rateLimits: {
            primary: { usedPercent: 100, windowDurationMins: 300 },
          },
        }),
      );
      await page.getByLabel("分发方式").selectOption("a");
      await write(page, "不应发送");
      assert.equal((await calls(page)).length, 0);
      await page.getByLabel("分发方式").selectOption("");
      await write(page, "自动切换");
      await page.waitForFunction(() => window.round.b === 1);
      await page.locator(".new").click();
      await write(page, "暂时排队");
      await page.getByText("取回", { exact: true }).click();
      await complete(page, "b", "done");
      assert.equal(await page.locator("textarea").inputValue(), "暂时排队");
      assert.equal((await calls(page)).length, 1);
      await page
        .locator(".dispatchActions button")
        .filter({ hasText: "协作" })
        .click();
      await page.getByRole("dialog", { name: "双账号协作" }).waitFor();
      assert.equal(
        await page.locator(".teamForm textarea").inputValue(),
        "暂时排队",
      );
      assert.equal((await calls(page)).length, 1);
    },
  );
};
