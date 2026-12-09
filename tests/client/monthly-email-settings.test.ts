import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
import { chromium } from "playwright";

test("通知の保存・失敗・再試行はプロフィール下書きと独立し、PC・スマホで操作できる", async t => {
  const bundle = await build({ entryPoints: ["tests/client/fixtures/monthly-email-settings.tsx"], bundle: true, write: false,
    outfile: "bundle.js", platform: "browser", format: "iife", define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" } });
  const server = createServer((req, res) => {
    const path = req.url === "/bundle.css" ? "/bundle.css" : "/bundle.js";
    const asset = bundle.outputFiles.find(file => file.path.endsWith(path));
    res.setHeader("Content-Type", req.url === "/bundle.js" ? "application/javascript" : req.url === "/bundle.css" ? "text/css" : "text/html");
    res.end(req.url?.startsWith("/bundle.") ? asset!.text : '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/bundle.css"></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, ...(process.env.CAKE_BROWSER_EXECUTABLE ? { executablePath: process.env.CAKE_BROWSER_EXECUTABLE } : {}) })
    .catch(async error => { await new Promise<void>(resolve => server.close(() => resolve())); throw error; });
  try {
    for (const width of [1440, 390, 320]) await t.test(`${width}px`, async () => {
      const context = await browser.newContext({ viewport: { width, height: 1000 } });
      const page = await context.newPage();
      const writes: Record<string, unknown>[] = [], errors: string[] = [];
      let reads = 0, fail = false;
      let saved = { id: "a", name: "A", email: "long-monthly-notification-recipient@example.test", imageUrl: null, monthlyEmailEnabled: false };
      page.on("pageerror", error => errors.push(error.message));
      page.setDefaultTimeout(6000);
      try {
        await page.route("**/api/app**", async route => {
          if (route.request().method() === "GET") {
            reads++;
            const workspace = { id: "workspace", name: "家計", type: "PERSONAL", ownerUserId: "a", memberCount: 1 };
            await route.fulfill({ json: { user: saved, workspaces: [workspace], pendingInvitations: [], selected: {
              workspace, members: [{ id: saved.id, name: saved.name, email: saved.email, imageUrl: null, weight: 1, role: "OWNER" }], categories: [], rules: [],
            } } });
            return;
          }
          const input = route.request().postDataJSON() as Record<string, unknown>;
          writes.push(input);
          if (fail) { await route.fulfill({ status: 503, json: { error: "通知設定の保存に失敗しました" } }); return; }
          saved = { ...saved, ...(input.action === "updateProfile" ? { name: String(input.name) } : { monthlyEmailEnabled: input.enabled === true }) };
          // Profile responses may contain an old value for a different field.
          // Adopting only the written field must retain confirmed notification data.
          const user = input.action === "updateProfile" ? { ...saved, monthlyEmailEnabled: false } : saved;
          await route.fulfill({ json: { ok: true, user } });
        });
        await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        const toggle = page.locator("summary").filter({ hasText: "月次メール" });
        const checkbox = page.getByRole("checkbox", { name: "月次メールを受け取る", exact: true });
        const save = page.getByRole("button", { name: "通知設定を保存", exact: true });
        const output = page.getByRole("status", { name: "保存済み通知設定" });
        assert.equal(await checkbox.isVisible(), false);
        await toggle.click();
        assert.equal(await checkbox.isChecked(), false);
        assert.equal(await save.isDisabled(), true);
        await page.locator("summary").filter({ hasText: "基本情報" }).click();
        const profile = page.getByRole("textbox", { name: "ユーザー名", exact: true });
        await profile.fill("保存前の名前");
        await checkbox.check();
        assert.deepEqual(writes, [], "切替だけでは保存しない");
        await save.click();
        await output.filter({ hasText: "ON" }).waitFor();
        assert.equal(await profile.inputValue(), "保存前の名前", "通知保存で名前の下書きを失わない");
        assert.equal(await checkbox.isChecked(), true);
        assert.equal(await save.isDisabled(), true);
        assert.equal(reads, 0, "保存済み設定は追加GETの成功に依存せず確定応答から反映する");
        await toggle.click(); await toggle.click();
        assert.equal(await checkbox.isChecked(), true);

        await checkbox.uncheck();
        await page.getByRole("button", { name: "変更を保存", exact: true }).click();
        await page.waitForFunction(() => document.querySelector<HTMLInputElement>("#profile-name")?.disabled === false);
        assert.equal(await profile.inputValue(), "保存前の名前");
        assert.equal(await checkbox.isChecked(), false, "名前保存で通知の下書きを失わない");
        assert.equal(await output.textContent(), "ON", "プロフィールの応答で通知確定値を巻き戻さない");
        assert.equal(reads, 1, "プロフィール保存は従来のワークスペース情報の再取得を維持する");
        assert.equal(await page.getByRole("status", { name: "参加者名", exact: true }).textContent(), "保存前の名前");
        assert.equal(await save.isDisabled(), false);

        fail = true;
        await save.click();
        await page.getByRole("alert").waitFor();
        assert.equal(await checkbox.isChecked(), false);
        assert.equal(await output.textContent(), "ON");
        await toggle.click(); await toggle.click();
        assert.equal(await page.getByRole("alert").textContent(), "通知設定の保存に失敗しました");
        assert.equal(await save.isDisabled(), false);
        fail = false;
        await save.click();
        await output.filter({ hasText: "OFF" }).waitFor();
        assert.equal(await checkbox.isChecked(), false);
        assert.equal(await save.isDisabled(), true);
        assert.equal(await page.getByRole("alert").count(), 0);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        assert.deepEqual(writes, [
          { action: "updateMonthlyEmailSettings", enabled: true },
          { action: "updateProfile", name: "保存前の名前" },
          { action: "updateMonthlyEmailSettings", enabled: false },
          { action: "updateMonthlyEmailSettings", enabled: false },
        ]);
        assert.deepEqual(errors, []);
      } finally { await context.close(); }
    });
  } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
