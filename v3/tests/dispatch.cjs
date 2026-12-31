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
