import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
import { chromium, type Page, type Route } from "playwright";
import type { BootstrapData, BootstrapMetadata, TransactionRecord } from "../../lib/shared/types";
import type { DashboardTab } from "../../lib/shared/types";
import { isWorkspaceData } from "../../lib/shared/types";
import { transactionMatchesView } from "../../lib/shared/transaction-view";

function data(id = "a", merchant = "initial"): BootstrapData {
  const user = { id: "user", name: "A", email: "a@example.test", imageUrl: null };
  const workspaces = ["a", "b", "c"].map(id => ({ id, name: id, type: "PERSONAL" as const, ownerUserId: user.id, memberCount: 1 }));
  return { user, workspaces, pendingInvitations: [], selected: {
    workspace: workspaces.find(w => w.id === id)!, members: [{ ...user, weight: 1, role: "OWNER" }], categories: [], rules: [],
    transactions: [{ id: "transaction-" + id, occurredAt: "2026-10-18T00:00:42.123Z", merchant, method: "現金", type: "PAYMENT",
      amountYen: 100, actorUserId: user.id, actorName: user.name, expenseClass: "PERSONAL", splitWeights: { user: 1 }, settledAt: null,
      memo: "original", externalId: "manual-" + id, source: "MANUAL", categoryId: null, categoryConfirmed: false, categoryRevision: 0 }], settlement: null, settlementHistory: [],
  } };
}
function metadata(id = "a", name = "metadata"): BootstrapMetadata {
  const full = data(id), { workspace, members, rules, categories } = full.selected!;
  return { ...full, selected: { workspace: { ...workspace, name }, members, rules, categories } };
}
async function expectState(page: Page, expected: Record<string, unknown>) {
  await page.waitForFunction(expected => Object.entries(expected).every(([path, wanted]) => {
    let actual: unknown = window.controller;
    for (const key of path.split(".")) actual = (actual as Record<string, unknown> | undefined)?.[key];
    return JSON.stringify(actual) === JSON.stringify(wanted);
  }), expected);
}

test("Dashboard hookの取得・保存・切替・通知を実React/Chromiumで回帰検証する", async t => {
  const bundle = await build({ entryPoints: ["tests/client/fixtures/dashboard-controller.tsx"], bundle: true, write: false,
    platform: "browser", format: "iife", define: { "process.env.NODE_ENV": '"production"' } });
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", req.url === "/bundle.js" ? "application/javascript" : "text/html");
    res.end(req.url === "/bundle.js" ? bundle.outputFiles[0].text : '<html><body><div id="root"></div><script src="/bundle.js"></script></body></html>');
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browser = await chromium.launch({ headless: true, ...(process.env.CAKE_BROWSER_EXECUTABLE ? { executablePath: process.env.CAKE_BROWSER_EXECUTABLE } : {}) })
    .catch(async error => { await new Promise<void>(done => server.close(() => done())); throw error; });
  async function scenario(name: string, run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, initialTab: DashboardTab = "transactions", initial: BootstrapMetadata = data()) {
    await t.test(name, async () => {
      const f = await fixture(initialTab, initial);
      try { await run(f); assert.deepEqual(f.errors, []); }
      finally { await f.context.close(); }
    });
  }
  async function fixture(initialTab: DashboardTab, initial: BootstrapMetadata) {
    const context = await browser.newContext({ serviceWorkers: "block" });
    const startup = { domContentLoaded: false, load: false };
    const failedResources: { path: string; kind: string; error: string }[] = [];
    const errors: string[] = [];
    try {
      const page = await context.newPage();
      await page.clock.setFixedTime(new Date("2026-10-28T03:00:00Z"));
      const requests: Route[] = [], transactionRequests: Route[] = [];
      const transactionData = new Map<string, TransactionRecord[]>();
      if (isWorkspaceData(initial.selected)) transactionData.set(initial.selected.workspace.id, initial.selected.transactions);
      let manualTransactions = false;
      page.setDefaultTimeout(5000);
      page.on("pageerror", error => errors.push(error.message));
      page.on("domcontentloaded", () => { startup.domContentLoaded = true; });
      page.on("load", () => { startup.load = true; });
      page.on("requestfailed", request => {
        if (failedResources.length < 3) failedResources.push({ path: new URL(request.url()).pathname,
          kind: request.resourceType(), error: request.failure()?.errorText ?? "unknown" });
      });
      await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) { errors.push("unexpected origin"); await route.abort(); return; }
        if (url.pathname === "/api/app") requests.push(route);
        else if (url.pathname === "/api/transactions") {
          if (manualTransactions) { transactionRequests.push(route); return; }
          const workspaceId = url.searchParams.get("workspaceId")!;
          const mode = url.searchParams.get("mode") === "unsettled" ? "unsettled" : "month";
          const month = url.searchParams.get("month") ?? "2026-10";
          const source = transactionData.get(workspaceId) ?? data(workspaceId).selected!.transactions;
          await route.fulfill({ json: { workspaceId, mode, month: mode === "month" ? month : null,
            transactions: source.filter(item => transactionMatchesView(item, { mode, month })) } });
        } else await route.continue();
      });
      await page.addInitScript(({ initial, initialTab }) => { window.initialData = initial; window.initialTab = initialTab; }, { initial, initialTab });
      await page.goto(origin, { waitUntil: "commit" });
      await page.waitForFunction(() => !!window.controller, undefined, { polling: 100 });
      async function take(method = "GET") {
        for (let i = 0; !requests.some(r => r.request().method() === method) && i < 200; i++) await new Promise(done => setTimeout(done, 5));
        const index = requests.findIndex(r => r.request().method() === method);
        assert.notEqual(index, -1, `missing ${method} request`);
        return requests.splice(index, 1)[0];
      }
      const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json });
      async function takeTransactions() {
        for (let i = 0; transactionRequests.length === 0 && i < 200; i++) await new Promise(done => setTimeout(done, 5));
        assert.ok(transactionRequests.length > 0, "missing scoped transaction request");
        return transactionRequests.shift()!;
      }
      async function replyTransactions(route: Route, transactions: TransactionRecord[]) {
        const query = new URL(route.request().url()).searchParams;
        const mode = query.get("mode")!;
        await route.fulfill({ json: { workspaceId: query.get("workspaceId"), mode, month: mode === "month" ? query.get("month") : null, transactions } });
      }
      const holdTransactions = () => { manualTransactions = true; };
      const setTransactions = (workspaceId: string, transactions: TransactionRecord[]) => { transactionData.set(workspaceId, transactions); };
      return { context, page, requests, transactionRequests, errors, take, reply, takeTransactions, replyTransactions, holdTransactions, setTransactions };
    } catch (error) {
      const diagnostics = JSON.stringify({ startup, pageErrors: errors.slice(0, 3).map(message => message.slice(0, 200)), failedResources });
      await context.close();
      if (error instanceof Error) error.message += `\nFixture startup: ${diagnostics}`;
      throw error;
    }
  }
  try {
    for (const action of ["updateMonthlyEmailSettings", "updateProfile"] as const) {
      for (const first of ["account", "workspace"] as const) {
        await scenario(`${action}中のworkspace切替は${first}応答が先でも確定した本人情報を保って完了する`, async f => {
          const payload = action === "updateMonthlyEmailSettings"
            ? { action, enabled: true } : { action, name: "変更後の名前" };
          await f.page.evaluate(payload => {
            window.operation = window.controller.run(payload, "保存しました。");
          }, payload);
          const post = await f.take("POST");
          await f.page.evaluate(() => {
            window.operation = Promise.all([window.operation, window.controller.switchWorkspace("b")]);
          });
          const get = await f.take();
          assert.equal(new URL(get.request().url()).searchParams.get("workspaceId"), "b");
          const response = { ok: true, user: { ...data().user,
            ...(action === "updateMonthlyEmailSettings" ? { monthlyEmailEnabled: true } : { name: "変更後の名前" }),
          } };
          const current = action === "updateMonthlyEmailSettings"
            ? { "data.user.monthlyEmailEnabled": true } : { "data.user.name": "変更後の名前" };
          if (first === "account") {
            await f.reply(post, response);
            await expectState(f.page, { ...current, workspaceSwitching: true, loading: true });
            await f.reply(get, metadata("b"));
          } else {
            await f.reply(get, metadata("b"));
            await expectState(f.page, { "selected.workspace.id": "b", workspaceSwitching: false, loading: true });
            await f.reply(post, response);
          }
          await f.page.evaluate(() => window.operation);
          await expectState(f.page, { ...current, "selected.workspace.id": "b", workspaceSwitching: false, loading: false });
          if (action === "updateProfile") await expectState(f.page, { "selected.members.0.name": "変更後の名前" });
          assert.equal(f.requests.length, 0, "workspace切替と本人保存は追加の再取得を待たず完了する");
        }, "home", metadata());
      }
    }
    await scenario("通知確定後にworkspace切替GETが失敗しても本人設定を保ち切替中を解除する", async f => {
      await f.page.evaluate(() => {
        window.operation = window.controller.run({ action: "updateMonthlyEmailSettings", enabled: true }, "保存しました。");
      });
      const post = await f.take("POST");
      await f.page.evaluate(() => {
        window.operation = Promise.all([window.operation, window.controller.switchWorkspace("b")]);
      });
      const get = await f.take();
      await f.reply(post, { ok: true, user: { ...data().user, monthlyEmailEnabled: true } });
      await expectState(f.page, { "data.user.monthlyEmailEnabled": true });
      await f.reply(get, { error: "切替先を取得できません" }, 503);
      await f.page.evaluate(() => window.operation);
      await expectState(f.page, { "selected.workspace.id": "a", "data.user.monthlyEmailEnabled": true,
        workspaceSwitching: false, loading: false, notice: "切替先を取得できません" });
    }, "home", metadata());
    await scenario("通知保存前に開始した同一workspaceのタブGETは確定通知設定を巻き戻さない", async f => {
      await f.page.evaluate(() => window.controller.openTab("analytics"));
      const get = await f.take();
      await f.page.evaluate(() => {
        window.operation = window.controller.run({ action: "updateMonthlyEmailSettings", enabled: true }, "保存しました。");
      });
      await f.reply(await f.take("POST"), { ok: true, user: { ...data().user, monthlyEmailEnabled: true } });
      await f.page.evaluate(() => window.operation);
      await expectState(f.page, { "data.user.monthlyEmailEnabled": true });
      await f.reply(get, metadata("a", "切替後の家計"));
      await expectState(f.page, { "selected.workspace.name": "切替後の家計", "data.user.monthlyEmailEnabled": true,
        workspaceSwitching: false, loading: false, tab: "analytics" });
      // A later GET started after confirmation may adopt a subsequent change
      // from another device; confirmed values are not a permanent local override.
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      await f.reply(await f.take(), { ...metadata(), user: { ...data().user, monthlyEmailEnabled: false } });
      await f.page.evaluate(() => window.operation);
      await expectState(f.page, { "data.user.monthlyEmailEnabled": false });
    }, "home", metadata());
    await scenario("ホームの未取得明細を0件と偽装せず、明細保存後もサマリーの世代だけを更新する", async f => {
      await expectState(f.page, { tab: "home", selectedTransactions: null, "selected.transactions": undefined, analyticsRevision: 0 });
      assert.equal(f.requests.length, 0);
      await f.page.evaluate(() => {
        window.operation = window.controller.run({ action: "saveTransaction", workspaceId: "a", occurredAt: "2026-10-18T00:00:42.123Z",
          merchant: "ホームで追加", method: "現金", type: "PAYMENT", amountYen: 200, actorUserId: "user" }, "明細を保存しました。");
      });
      await f.reply(await f.take("POST"), { ok: true, transaction: { ...data().selected!.transactions[0], id: "new", amountYen: 200 } });
      await f.page.evaluate(() => window.operation);
      await expectState(f.page, { selectedTransactions: null, "selected.transactions": undefined, analyticsRevision: 1,
        notice: "明細を保存しました。", loading: false });
      assert.equal(f.requests.length, 0, "保存成功後もホームから全件取得しない");
    }, "home", metadata());
    await scenario("ホームでの手動更新は共通情報とサマリーの取得完了を待って成功を通知する", async f => {
      await f.page.evaluate(() => {
        window.homeRefreshCount = 0;
        window.controller.registerHomeRefresh(() => { window.homeRefreshCount++; return new Promise<void>(resolve => { window.releasePrepare = resolve; }); });
        window.operation = window.controller.refreshCurrentView();
      });
      const get = await f.take();
      assert.equal(new URL(get.request().url()).searchParams.get("scope"), "metadata");
      await f.page.waitForFunction(() => window.homeRefreshCount === 1);
      await expectState(f.page, { refreshing: true, notice: null });
      await f.reply(get, metadata());
      await expectState(f.page, { refreshing: true, notice: null, "selected.transactions": undefined });
      await f.page.evaluate(() => window.releasePrepare());
      await f.page.evaluate(() => window.operation);
      await expectState(f.page, { refreshing: false, loading: false, notice: "最新状態に更新しました。" });
      assert.equal(f.requests.length, 0);
      await f.page.evaluate(() => {
        window.controller.registerHomeRefresh(async () => { throw new Error("収支を取得できませんでした。"); });
        window.operation = window.controller.refreshCurrentView();
      });
      await expectState(f.page, { refreshing: true, notice: null });
      await f.reply(await f.take(), metadata());
      await f.page.evaluate(() => window.operation);
      await expectState(f.page, { refreshing: false, loading: false, notice: "収支を取得できませんでした。", "selected.transactions": undefined });
      assert.equal(f.requests.length, 0);
      await f.page.evaluate(() => {
        window.controller.registerHomeRefresh(() => { window.homeRefreshCount++; return new Promise<void>(resolve => { window.releasePrepare = resolve; }); });
        window.operation = window.controller.refreshCurrentView();
      });
      await f.reply(await f.take(), metadata());
      await f.page.waitForFunction(() => window.homeRefreshCount === 2);
      await f.page.evaluate(() => {
        window.controller.registerHomeRefresh(async () => {});
        window.releasePrepare();
      });
      await f.page.evaluate(() => window.operation);
      await expectState(f.page, { refreshing: false, loading: false, notice: null });
      assert.equal(f.requests.length, 0, "更新対象が入れ替わった後に古いサマリーの成功を通知しない");
    }, "home", metadata());
    for (const status of [503, 403]) await scenario(`ホームの手動更新は共通情報が${status}でもサマリー更新を開始し、両方の終了を待って失敗を通知する`, async f => {
      await f.page.evaluate(() => {
        window.homeRefreshCount = 0;
        window.controller.registerHomeRefresh(() => { window.homeRefreshCount++; return new Promise<void>(resolve => { window.releasePrepare = resolve; }); });
        window.operation = window.controller.refreshCurrentView();
      });
      const get = await f.take();
      assert.equal(new URL(get.request().url()).searchParams.get("scope"), "metadata");
      await f.page.waitForFunction(() => window.homeRefreshCount === 1);
      await expectState(f.page, { refreshing: true, loading: true, notice: null });
      const delivered = f.page.waitForResponse(response => response.url() === get.request().url() && response.status() === status);
      const error = `共通情報を取得できませんでした（${status}）。`;
      await f.reply(get, { error }, status);
      await (await delivered).finished();
      await f.page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expectState(f.page, { refreshing: true, loading: true, notice: null, "selected.transactions": undefined });
      assert.equal(await f.page.evaluate(() => window.homeRefreshCount), 1, "共通情報の失敗がサマリーの強制更新を妨げない");
      await f.page.evaluate(() => window.releasePrepare());
      await f.page.evaluate(() => window.operation);
      await expectState(f.page, { refreshing: false, loading: false, notice: error, "selected.transactions": undefined });
      assert.equal(f.requests.length, 0);
    }, "home", metadata());
    await scenario("ホームから一覧を初めて開くと共通情報と対象月を取得し、読込失敗を空の一覧として扱わない", async f => {
      f.holdTransactions();
      await f.page.evaluate(() => window.controller.openTab("transactions"));
      const first = await f.take();
      assert.equal(new URL(first.request().url()).searchParams.get("scope"), "metadata");
      const scoped = await f.takeTransactions();
      assert.equal(new URL(scoped.request().url()).searchParams.get("month"), "2026-10");
      await expectState(f.page, { tab: "transactions", "selectedTransactions.transactions": [], "transactionView.loading": true, "selected.transactions": undefined, loading: true });
      await f.reply(first, metadata());
      await f.reply(scoped, { error: "明細を取得できませんでした。" }, 503);
      await expectState(f.page, { "selectedTransactions.transactions": [], "transactionView.error": "明細を取得できませんでした。", "transactionView.loading": false, "selected.transactions": undefined, loading: false });
      await f.page.evaluate(() => { window.operation = window.controller.refreshCurrentView(); });
      await f.reply(await f.take(), metadata());
      await f.replyTransactions(await f.takeTransactions(), data().selected!.transactions);
      await expectState(f.page, { "selectedTransactions.transactions.0.id": "transaction-a", loading: false, notice: "最新状態に更新しました。" });
    }, "home", metadata());
    await scenario("設定の保存が一覧初回の共通情報GETを追い越しても、確定カテゴリと独立した対象月を表示する", async f => {
      f.holdTransactions();
      await expectState(f.page, { tab: "settings", selectedTransactions: null, "data.selected.transactions": undefined });
      await f.page.evaluate(() => {
        window.operation = window.controller.run({ action: "createCategory", workspaceId: "a", parentId: null, name: "食費", colorHex: "#f97316" }, "追加しました。");
      });
      const post = await f.take("POST");
      await f.page.evaluate(() => window.controller.openTab("transactions"));
      const older = await f.take();
      assert.equal(new URL(older.request().url()).searchParams.get("workspaceId"), "a");
      assert.equal(new URL(older.request().url()).searchParams.get("scope"), "metadata");
      const scoped = await f.takeTransactions();
      const category = { id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null };
      await f.reply(post, { ok: true, category });
      await f.page.evaluate(() => window.operation);
      await expectState(f.page, { "selected.categories": [category], "selectedTransactions.transactions": [], "transactionView.loading": true, loading: true });
      await f.reply(older, metadata());
      await f.replyTransactions(scoped, data("a", "最新の一覧").selected!.transactions);
      await expectState(f.page, { "selectedTransactions.transactions.0.merchant": "最新の一覧", "data.selected.transactions": undefined,
        "selected.categories": [category], loading: false });
      assert.equal(f.requests.length, 0, "確定した共通情報を旧GETで戻さず、明細を全件再取得しない");
    }, "settings", metadata());
    await scenario("ホームのworkspace切替は共通情報だけを取得し、遅い別workspaceの応答を捨てる", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); });
      const older = await f.take();
      assert.equal(new URL(older.request().url()).searchParams.get("scope"), "metadata");
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("a"); });
      const latest = await f.take();
      assert.equal(new URL(latest.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(latest, metadata("a", "現在の家計"));
      await expectState(f.page, { "selected.workspace.id": "a", "selected.workspace.name": "現在の家計", "selected.transactions": undefined });
      await f.reply(older, metadata("b"));
      await expectState(f.page, { "selected.workspace.id": "a", "selected.workspace.name": "現在の家計", "selected.transactions": undefined, loading: false });
      assert.equal(f.requests.length, 0);
    }, "home", metadata());
    await scenario("ホームで外部カテゴリ削除を検知したら全件を取り直さず、保持していた明細を無効にする", async f => {
      await f.page.evaluate(() => {
        window.operation = window.controller.run({ action: "saveTransactionCategory", workspaceId: "a", transactionId: "transaction-a", categoryId: "food" }, "");
      });
      const assignment = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      const lightweight = await f.take();
      assert.equal(new URL(lightweight.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(lightweight, metadata());
      await expectState(f.page, { "selected.categories": [], "selected.transactions": undefined, selectedTransactions: null });
      await f.reply(assignment, { ok: true, transactionId: "transaction-a", categoryId: "food", categoryConfirmed: true, categoryRevision: 2 });
      await expectState(f.page, { "selected.categories": [], "selected.transactions": undefined, selectedTransactions: null, loading: false });
      assert.equal(f.requests.length, 0, "カテゴリの実revisionは一覧を次に開くまで取得しない");
      f.holdTransactions();
      await f.page.evaluate(() => window.controller.openTab("transactions"));
      const common = await f.take();
      assert.equal(new URL(common.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(common, metadata());
      const detached = data(); detached.selected!.transactions[0].categoryRevision = 3;
      await f.replyTransactions(await f.takeTransactions(), detached.selected!.transactions);
      await expectState(f.page, { "selectedTransactions.transactions.0.categoryId": null, "selectedTransactions.transactions.0.categoryRevision": 3, "selected.transactions": undefined, loading: false });
    }, "home", (() => {
      const initial = data();
      initial.selected!.categories = [{ id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null }];
      initial.selected!.transactions[0] = { ...initial.selected!.transactions[0], categoryId: "food", categoryConfirmed: true, categoryRevision: 1 };
      return initial;
    })());
    await scenario("集計はmetadataを取得し、保存成功の世代とworkspace切替中を公開する", async f => {
      await expectState(f.page, { analyticsRevision: 0, workspaceSwitching: false });
      await f.page.evaluate(() => window.controller.openTab("analytics"));
      const request = await f.take();
      assert.equal(new URL(request.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(request, metadata());
      await expectState(f.page, { tab: "analytics", loading: false, "selected.transactions.0.merchant": "initial" });
      await f.page.evaluate(() => {
        window.operation = window.controller.run({ action: "saveTransactionCategory", workspaceId: "a", transactionId: "transaction-a", categoryId: null }, "");
      });
      const save = await f.take("POST");
      await expectState(f.page, { analyticsRevision: 0 });
      await f.reply(save, { ok: true, transactionId: "transaction-a", categoryId: null, categoryConfirmed: false, categoryRevision: 1 });
      await expectState(f.page, { analyticsRevision: 1, loading: false });
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); });
      const change = await f.take();
      await expectState(f.page, { workspaceSwitching: true, "selected.workspace.id": "a" });
      await f.reply(change, data("b"));
      await expectState(f.page, { workspaceSwitching: false, "selected.workspace.id": "b", loading: false });
    });
    await scenario("workspace切替に失敗したら切替中を解除し、元の家計を再表示できる", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); });
      await expectState(f.page, { workspaceSwitching: true });
      await f.reply(await f.take(), { error: "切替に失敗しました。" }, 500);
      await expectState(f.page, { workspaceSwitching: false, "selected.workspace.id": "a", loading: false });
    });
    for (const olderFails of [false, true]) await scenario(`workspace切替の元要求が${olderFails ? "失敗" : "成功"}しても、後発の集計タブ取得が採用されるまで旧家計を隠す`, async f => {
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); });
      const older = await f.take();
      await f.page.evaluate(() => window.controller.openTab("analytics"));
      const lightweight = await f.take();
      await f.reply(older, olderFails ? { error: "古い要求の失敗" } : data("b"), olderFails ? 500 : 200);
      await expectState(f.page, { tab: "analytics", workspaceSwitching: true, "selected.workspace.id": "a", notice: null });
      await f.reply(lightweight, metadata("b"));
      await expectState(f.page, { workspaceSwitching: false, "selected.workspace.id": "b", loading: false, notice: null });
      assert.equal(f.requests.length, 0, "集計への切替は共通情報だけで完了する");
    });
    await scenario("切替中の集計タブ取得が失敗したら元の家計へ戻り、遅い切替応答も破棄する", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); });
      const older = await f.take();
      await f.page.evaluate(() => window.controller.openTab("analytics"));
      await f.reply(await f.take(), { error: "切替先を取得できませんでした。" }, 500);
      await expectState(f.page, { workspaceSwitching: false, "selected.workspace.id": "a", notice: "切替先を取得できませんでした。" });
      await f.reply(older, data("b"));
      await expectState(f.page, { workspaceSwitching: false, "selected.workspace.id": "a", loading: false });
    });
    await scenario("取込から開始すると初回描画からimportを選び、更新もhomeへの移動もmetadataを要求する", async f => {
      await expectState(f.page, { tab: "import", loading: false }); assert.equal(f.requests.length, 0);
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      let request = await f.take(); assert.equal(new URL(request.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(request, metadata()); await expectState(f.page, { tab: "import", "selected.workspace.name": "metadata", "selected.transactions": undefined });
      await f.page.evaluate(() => window.controller.openTab("home"));
      request = await f.take(); assert.equal(new URL(request.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(request, metadata()); await expectState(f.page, { tab: "home", "selected.transactions": undefined, loading: false });
      assert.equal(f.requests.length, 0);
    }, "import", metadata());
    await scenario("metadataは同一家計の取得済み明細を保持し、homeとworkspace切替で追加の全件取得をしない", async f => {
      await expectState(f.page, { tab: "home" });
      await f.page.evaluate(() => window.controller.openTab("settings"));
      let request = await f.take(); assert.equal(new URL(request.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(request, metadata()); await expectState(f.page, { "selected.workspace.name": "metadata", "selected.transactions.0.merchant": "initial", loading: false });
      await f.page.evaluate(() => window.controller.openTab("home"));
      request = await f.take(); assert.equal(new URL(request.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(request, metadata()); await expectState(f.page, { "selected.transactions.0.merchant": "initial" });
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); });
      request = await f.take(); assert.equal(new URL(request.request().url()).searchParams.get("workspaceId"), "b"); assert.equal(new URL(request.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(request, metadata("b")); await expectState(f.page, { "selected.workspace.id": "b", "selected.transactions": undefined, loading: false });
      assert.equal(f.requests.length, 0);
    }, "home");
    await scenario("GETが逆順に完了しても後から要求したタブのデータを保持する", async f => {
      await f.page.evaluate(() => window.controller.openTab("settings")); const older = await f.take();
      await f.page.evaluate(() => window.controller.openTab("transactions")); const newer = await f.take();
      await f.reply(newer, data("a", "newest")); await expectState(f.page, { "selected.transactions.0.merchant": "newest", loading: true });
      await f.reply(older, metadata()); await expectState(f.page, { "selected.transactions.0.merchant": "newest", "selected.workspace.name": "a", loading: false });
    });
    await scenario("同じworkspaceへ戻っても前の世代の応答を採用しない", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); }); const oldB = await f.take();
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("a"); }); const currentA = await f.take();
      await f.reply(currentA, data("a", "returned")); await expectState(f.page, { "selected.transactions.0.merchant": "returned" });
      await f.reply(oldB, data("b", "stale")); await expectState(f.page, { "selected.workspace.id": "a", "selected.transactions.0.merchant": "returned", loading: false });
    });
    await scenario("カテゴリ追加は明細保存と重なっても確定値を直接反映し、追加GETに依存しない", async f => {
      const category = { id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null };
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "createCategory", workspaceId: "a", parentId: null, name: "食費", colorHex: "#f97316" }, "category"); });
      const categoryPost = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransactionCategory", workspaceId: "a", transactionId: "transaction-a", categoryId: null }, ""); });
      const transactionPost = await f.take("POST");
      await f.reply(categoryPost, { ok: true, category });
      await f.reply(transactionPost, { ok: true, transactionId: "transaction-a", categoryId: null, categoryConfirmed: false, categoryRevision: 1 });
      await expectState(f.page, { "selected.categories.0.id": "food", "selected.transactions.0.categoryId": null, loading: false });
      assert.equal(f.requests.length, 0);
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "archiveCategory", workspaceId: "a", categoryId: "food" }, "archive"); });
      await f.reply(await f.take("POST"), { ok: true, archivedCategoryIds: ["food"], archivedCategories: [{ ...category, revision: 2, archivedAt: "2026-10-20T00:00:00.123Z" }] });
      await expectState(f.page, { "selected.categories.0.archivedAt": "2026-10-20T00:00:00.123Z", loading: false });
      assert.equal(f.requests.length, 0);
    });
    for (const scope of ["full", "metadata"] as const) {
      for (const retainOther of [false, true]) {
        await scenario(`${scope}の${retainOther ? "既知カテゴリを残す" : "空の"}後発一覧にない新規IDを遅いCREATE応答で復活させない`, async f => {
          const other = { id: "other", revision: 1, parentId: null, name: "保持するカテゴリ", colorHex: "#2563eb", sortOrder: 0, archivedAt: null };
          const expected = retainOther ? [other] : [];
          const initial = data(); initial.selected!.categories = expected;
          await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
          await f.reply(await f.take(), initial);
          await f.page.evaluate(() => window.operation);
          await f.page.evaluate(() => { window.operation = window.controller.run({ action: "createCategory", workspaceId: "a", parentId: null, name: "削除された新規カテゴリ", colorHex: "#f97316" }, "追加しました。"); });
          const create = await f.take("POST");
          await f.page.evaluate(scope => { window.operation = window.controller.refresh(undefined, undefined, scope); }, scope);
          const later = scope === "full" ? initial : metadata();
          later.selected!.categories = expected;
          await f.reply(await f.take(), later);
          await f.page.evaluate(() => window.operation);
          await f.reply(create, { ok: true, category: { ...other, id: "deleted-new-category", name: "削除された新規カテゴリ" } });
          const reconciliation = await f.take();
          assert.equal(new URL(reconciliation.request().url()).searchParams.get("scope"), "metadata");
          await expectState(f.page, { "selected.categories": expected });
          await f.reply(reconciliation, initial);
          await expectState(f.page, { "selected.categories": expected, loading: false });
          assert.equal(f.requests.length, 0);
        });
      }
      await scenario(`${scope}取得後に開始した通常CREATEは追加GETを要求しない`, async f => {
        await f.page.evaluate(scope => { window.operation = window.controller.refresh(undefined, undefined, scope); }, scope);
        await f.reply(await f.take(), scope === "full" ? data() : metadata());
        await f.page.evaluate(() => window.operation);
        await f.page.evaluate(() => { window.operation = window.controller.run({ action: "createCategory", workspaceId: "a", parentId: null, name: "新しいカテゴリ", colorHex: "#f97316" }, "追加しました。"); });
        const category = { id: "new-category", revision: 1, parentId: null, name: "新しいカテゴリ", colorHex: "#f97316", sortOrder: 0, archivedAt: null };
        await f.reply(await f.take("POST"), { ok: true, category });
        await expectState(f.page, { "selected.categories": [category], notice: "追加しました。", loading: false });
        assert.equal(f.requests.length, 0);
      });
    }
    await scenario("カテゴリ更新と使用停止の応答が逆順でもDBの新しいrevisionを保持する", async f => {
      const category = { id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null };
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "createCategory", workspaceId: "a", parentId: null, name: "食費", colorHex: "#f97316" }, ""); });
      await f.reply(await f.take("POST"), { ok: true, category });
      const update = () => f.page.evaluate(() => { window.operation = window.controller.run({ action: "updateCategory", workspaceId: "a", categoryId: "food", name: "編集", colorHex: "#f97316" }, ""); });
      await update(); const older = await f.take("POST");
      await update(); const newer = await f.take("POST");
      await f.reply(newer, { ok: true, category: { ...category, name: "新しい名前", revision: 3 } });
      await f.reply(older, { ok: true, category: { ...category, name: "古い名前", revision: 2 } });
      await expectState(f.page, { "selected.categories.0.name": "新しい名前", "selected.categories.0.revision": 3, loading: false });
      await update(); const beforeArchive = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "archiveCategory", workspaceId: "a", categoryId: "food" }, ""); });
      await f.reply(await f.take("POST"), { ok: true, archivedCategoryIds: ["food"], archivedCategories: [{ ...category, name: "確定した名前", colorHex: "#2563eb", revision: 5, archivedAt: "2026-10-20T00:00:00Z" }] });
      await f.reply(beforeArchive, { ok: true, category: { ...category, revision: 4 } });
      await expectState(f.page, { "selected.categories.0.archivedAt": "2026-10-20T00:00:00Z", "selected.categories.0.revision": 5,
        "selected.categories.0.name": "確定した名前", "selected.categories.0.colorHex": "#2563eb", loading: false });
      assert.equal(f.requests.length, 0);
    });
    await scenario("明細画面を開き直した後のカテゴリ保存は遅い旧応答で戻らない", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransactionCategory", workspaceId: "a", transactionId: "transaction-a", categoryId: "c1" }, ""); });
      const older = await f.take("POST");
      await f.page.evaluate(() => window.controller.openTab("settings")); await f.reply(await f.take(), metadata());
      await f.page.evaluate(() => window.controller.openTab("transactions"));
      await f.reply(await f.take(), metadata());
      const committed = data();
      committed.selected!.transactions[0] = { ...committed.selected!.transactions[0], categoryId: "c1", categoryConfirmed: true, categoryRevision: 1 };
      f.holdTransactions();
      await f.page.evaluate(() => { window.operation = window.controller.refreshCurrentView(); });
      await f.reply(await f.take(), metadata());
      await f.replyTransactions(await f.takeTransactions(), committed.selected!.transactions);
      await expectState(f.page, { "selectedTransactions.transactions.0.categoryId": "c1", "selectedTransactions.transactions.0.categoryRevision": 1 });
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransactionCategory", workspaceId: "a", transactionId: "transaction-a", categoryId: "c2" }, ""); });
      await f.reply(await f.take("POST"), { ok: true, transactionId: "transaction-a", categoryId: "c2", categoryConfirmed: true, categoryRevision: 2 });
      await f.reply(older, { ok: true, transactionId: "transaction-a", categoryId: "c1", categoryConfirmed: true, categoryRevision: 1 });
      await expectState(f.page, { "selectedTransactions.transactions.0.categoryId": "c2", "selectedTransactions.transactions.0.categoryRevision": 2, loading: false });
    });
    await scenario("移動応答の順序が逆転しても親と全兄弟順を保持し、保存開始前のGETで戻さない", async f => {
      const food = { id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null };
      const daily = { ...food, id: "daily", name: "日用品", sortOrder: 1 };
      const child = { ...food, id: "child", parentId: "food", name: "食品" };
      const initial = data(); initial.selected!.categories = [food, daily, child];
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      await f.reply(await f.take(), initial);
      await expectState(f.page, { "selected.categories.2.parentId": "food" });
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); }); const staleGet = await f.take();
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "moveCategory", workspaceId: "a", categoryId: "child", parentId: null, beforeCategoryId: "food" }, ""); });
      const older = await f.take("POST");
      assert.deepEqual(older.request().postDataJSON(), { action: "moveCategory", workspaceId: "a", categoryId: "child", parentId: null, beforeCategoryId: "food" });
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "moveCategory", workspaceId: "a", categoryId: "child", parentId: "daily", beforeCategoryId: null }, ""); });
      await f.reply(await f.take("POST"), { ok: true, movedCategories: [food, daily, { ...child, parentId: "daily", revision: 3 }].map(category => ({ ...category, revision: 3 })) });
      await f.reply(older, { ok: true, movedCategories: [{ ...food, sortOrder: 1, revision: 2 }, { ...daily, sortOrder: 2, revision: 2 }, { ...child, parentId: null, revision: 2 }] });
      await f.reply(staleGet, initial);
      await expectState(f.page, { "selected.categories.0.sortOrder": 0, "selected.categories.1.sortOrder": 1,
        "selected.categories.2.parentId": "daily", "selected.categories.2.revision": 3, loading: false });
      await expectState(f.page, { "selected.categories.0.sortOrder": 0, "selected.categories.1.sortOrder": 1,
        "selected.categories.2.parentId": "daily", "selected.categories.2.revision": 3, loading: false });
      assert.equal(f.requests.length, 0, "保存の確定値があるため、競合した共通情報GETを再取得しない");
    });
    await scenario("カテゴリ編集・停止も確定祖先を直接反映し、他ブラウザの親子移動と古い親を混ぜない", async f => {
      const z = { id: "z", revision: 1, parentId: null, name: "Z", colorHex: "#f97316", sortOrder: 0, archivedAt: null };
      const y = { ...z, id: "y", parentId: "z", name: "Y" };
      const initial = data(); initial.selected!.categories = [z, y];
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      await f.reply(await f.take(), initial);
      await expectState(f.page, { "selected.categories.1.parentId": "z" });
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "updateCategory", workspaceId: "a", categoryId: "z", name: "改名Z", colorHex: "#f97316" }, ""); });
      await f.reply(await f.take("POST"), { ok: true, category: { ...z, parentId: "y", name: "改名Z", revision: 3 },
        ancestorCategories: [{ ...y, parentId: null, revision: 3 }] });
      await expectState(f.page, { "selected.categories.0.parentId": "y", "selected.categories.1.parentId": null, loading: false });
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "archiveCategory", workspaceId: "a", categoryId: "z" }, ""); });
      await f.reply(await f.take("POST"), { ok: true, archivedCategoryIds: ["z"],
        archivedCategories: [{ ...z, parentId: "y", name: "改名Z", revision: 4, archivedAt: "2026-10-20T00:00:00Z" }],
        ancestorCategories: [{ ...y, parentId: null, name: "最新Y", revision: 4 }] });
      await expectState(f.page, { "selected.categories.0.archivedAt": "2026-10-20T00:00:00Z", "selected.categories.1.name": "最新Y", loading: false });
      assert.equal(f.requests.length, 0);
    });
    await scenario("workspace切替後のカテゴリ移動応答を破棄し、現在の家計へ兄弟を混ぜない", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "moveCategory", workspaceId: "a", categoryId: "food", parentId: null, beforeCategoryId: null }, "古い移動通知"); });
      const post = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); });
      await f.reply(await f.take(), data("b"));
      await f.reply(post, { ok: true, movedCategories: [{ id: "food", revision: 2, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 1, archivedAt: null }] });
      await expectState(f.page, { "selected.workspace.id": "b", "selected.categories": [], notice: null, loading: false });
      assert.equal(f.requests.length, 0);
    });
    await scenario("カテゴリ削除は未取得の子と新規明細も記憶し、遅い追加・編集・移動・割当・GETで復活させない", async f => {
      const food = { id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null };
      const child = { ...food, id: "child", parentId: "food", name: "子" };
      const other = { ...food, id: "other", name: "保持するカテゴリ", sortOrder: 1 };
      const initial = data(); initial.selected!.categories = [food, other];
      initial.selected!.transactions[0] = { ...initial.selected!.transactions[0], categoryId: food.id, categoryConfirmed: true, categoryRevision: 1 };
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      await f.reply(await f.take(), initial);
      await expectState(f.page, { "selected.transactions.0.categoryId": "food" });
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "createCategory", workspaceId: "a", parentId: "food", name: "子", colorHex: "#f97316" }, ""); });
      const create = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "updateCategory", workspaceId: "a", categoryId: "food", name: "改名", colorHex: "#f97316" }, ""); });
      const update = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "moveCategory", workspaceId: "a", categoryId: "food", parentId: null, beforeCategoryId: null }, ""); });
      const move = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransaction", workspaceId: "a", occurredAt: "2026-10-19T00:00:00Z", merchant: "新規", method: "現金", type: "PAYMENT", amountYen: 200, actorUserId: "user", categoryId: "food" }, ""); });
      const insert = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransactionCategory", workspaceId: "a", transactionId: "transaction-a", categoryId: "food" }, ""); });
      const assignment = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      const get = await f.take();
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "deleteCategory", workspaceId: "a", categoryId: "food" }, "削除しました。"); });
      const deletion = await f.take("POST");
      assert.deepEqual(deletion.request().postDataJSON(), { action: "deleteCategory", workspaceId: "a", categoryId: "food" });
      await f.reply(deletion, { ok: true, deletedCategoryIds: ["food", "child"], detachedTransactions: [
        { transactionId: "transaction-a", categoryId: null, categoryConfirmed: false, categoryRevision: 3 },
        { transactionId: "new-transaction", categoryId: null, categoryConfirmed: false, categoryRevision: 2 },
      ] });
      await expectState(f.page, { "selected.categories": [other], "selected.transactions.0.categoryId": null, "selected.transactions.0.categoryRevision": 3 });
      await f.reply(create, { ok: true, category: child, ancestorCategories: [food] });
      await f.reply(update, { ok: true, category: { ...food, revision: 2 }, ancestorCategories: [] });
      await f.reply(move, { ok: true, movedCategories: [{ ...food, revision: 3 }, child, other] });
      await f.reply(assignment, { ok: true, transactionId: "transaction-a", categoryId: "food", categoryConfirmed: true, categoryRevision: 2 });
      const transaction = { ...initial.selected!.transactions[0], id: "new-transaction", occurredAt: "2026-10-19T00:00:00Z" };
      await f.reply(insert, { ok: true, transaction });
      await expectState(f.page, { "selected.transactions.0.id": "new-transaction", "selected.transactions.0.categoryRevision": 2,
        "selected.transactions.1.categoryRevision": 3, loading: false });
      await f.reply(get, initial);
      await expectState(f.page, { "selected.categories": [other], "selected.transactions.0.id": "new-transaction", "selected.transactions.0.categoryId": null,
        "selected.transactions.0.categoryRevision": 2, "selected.transactions.1.categoryId": null, "selected.transactions.1.categoryRevision": 3, loading: false });
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransactionCategory", workspaceId: "a", transactionId: "transaction-a", categoryId: "other" }, ""); });
      await f.reply(await f.take("POST"), { ok: true, transactionId: "transaction-a", categoryId: "other", categoryConfirmed: true, categoryRevision: 4 });
      await expectState(f.page, { "selected.transactions.1.categoryId": "other", "selected.transactions.1.categoryRevision": 4, loading: false });
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); });
      await f.reply(await f.take(), data("b"));
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("a"); });
      await f.reply(await f.take(), initial);
      await expectState(f.page, { "selected.categories": [other], "selected.transactions.0.categoryId": null, "selected.transactions.0.categoryRevision": 3, loading: false });
      assert.equal(f.requests.length, 0);
    });
    await scenario("別workspaceへ切り替えた後のカテゴリ削除応答は現在の家計を変えず、戻った後のGETにも削除を保持する", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "deleteCategory", workspaceId: "a", categoryId: "food" }, "古い削除通知"); });
      const deletion = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); });
      await f.reply(await f.take(), data("b"));
      await f.reply(deletion, { ok: true, deletedCategoryIds: ["food"], detachedTransactions: [
        { transactionId: "transaction-a", categoryId: null, categoryConfirmed: false, categoryRevision: 2 },
      ] });
      await expectState(f.page, { "selected.workspace.id": "b", "selected.categories": [], "selected.transactions.0.categoryRevision": 0, notice: null, loading: false });
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("a"); });
      const old = data(); old.selected!.categories = [{ id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null }];
      old.selected!.transactions[0] = { ...old.selected!.transactions[0], categoryId: "food", categoryConfirmed: true, categoryRevision: 1 };
      await f.reply(await f.take(), old);
      await expectState(f.page, { "selected.workspace.id": "a", "selected.categories": [], "selected.transactions.0.categoryId": null, "selected.transactions.0.categoryRevision": 2, notice: null, loading: false });
    });
    await scenario("明細画面の共通情報で外部カテゴリ削除を検知したら対象月の実revisionを取得する", async f => {
      const initial = data(); initial.selected!.categories = [{ id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null }];
      initial.selected!.transactions[0] = { ...initial.selected!.transactions[0], categoryId: "food", categoryConfirmed: true, categoryRevision: 1 };
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      await f.reply(await f.take(), initial);
      await expectState(f.page, { "selected.transactions.0.categoryId": "food" });
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "updateCategory", workspaceId: "a", categoryId: "food", name: "遅い編集", colorHex: "#f97316" }, ""); });
      const update = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransactionCategory", workspaceId: "a", transactionId: "transaction-a", categoryId: "food" }, ""); });
      const assignment = await f.take("POST");
      f.holdTransactions();
      await f.page.evaluate(() => { window.operation = window.controller.refresh(undefined, undefined, "metadata"); });
      const metadataRequest = await f.take();
      assert.equal(new URL(metadataRequest.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(metadataRequest, metadata());
      const scoped = await f.takeTransactions();
      assert.equal(new URL(scoped.request().url()).searchParams.get("month"), "2026-10");
      const detached = data(); detached.selected!.transactions[0].categoryRevision = 3;
      await f.replyTransactions(scoped, detached.selected!.transactions);
      await expectState(f.page, { "selected.categories": [], "selectedTransactions.transactions.0.categoryId": null, "selectedTransactions.transactions.0.categoryRevision": 3 });
      await f.reply(update, { ok: true, category: { ...initial.selected!.categories[0], name: "遅い編集", revision: 2 } });
      await f.reply(assignment, { ok: true, transactionId: "transaction-a", categoryId: "food", categoryConfirmed: true, categoryRevision: 2 });
      await expectState(f.page, { "selected.categories": [], "selectedTransactions.transactions.0.categoryId": null, "selectedTransactions.transactions.0.categoryRevision": 3, loading: false });
      assert.equal(f.requests.length, 0);
    });
    await scenario("外部カテゴリ削除後の対象月取得に失敗したら、入力に使う明細を保持して取得エラーを表示する", async f => {
      const initial = data(); initial.selected!.categories = [{ id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null }];
      initial.selected!.transactions[0] = { ...initial.selected!.transactions[0], categoryId: "food", categoryConfirmed: true, categoryRevision: 1 };
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      await f.reply(await f.take(), initial);
      await expectState(f.page, { "selected.transactions.0.categoryId": "food" });
      f.setTransactions("a", initial.selected!.transactions);
      await f.page.evaluate(() => { window.operation = window.controller.refreshCurrentView(); });
      await f.reply(await f.take(), initial);
      await expectState(f.page, { "selectedTransactions.transactions.0.categoryId": "food", refreshing: false });
      f.holdTransactions();
      await f.page.evaluate(() => { window.operation = window.controller.refresh(undefined, undefined, "metadata").catch(error => window.controller.setNotice(error.message)); });
      await f.reply(await f.take(), metadata());
      await f.reply(await f.takeTransactions(), { error: "最新の明細を取得できませんでした。" }, 400);
      await expectState(f.page, { "selected.categories": [], "selectedTransactions.transactions.0.id": "transaction-a",
        "selectedTransactions.transactions.0.categoryRevision": 1, "transactionView.error": "最新の明細を取得できませんでした。", "transactionView.loading": false, loading: false });
      assert.equal(f.requests.length, 0);
    });
    await scenario("既知明細に参照がなくてもカテゴリ消失を照合し、未取得の子・孫と新規明細の旧応答を除外する", async f => {
      const food = { id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null };
      const survivor = { ...food, id: "survivor", parentId: "food", name: "削除前に別階層へ移動した子" };
      const initial = data(); initial.selected!.categories = [food, survivor];
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      await f.reply(await f.take(), initial);
      await expectState(f.page, { "selected.categories.0.id": "food" });
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "createCategory", workspaceId: "a", parentId: "food", name: "未取得の子", colorHex: "#f97316" }, ""); });
      const create = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "moveCategory", workspaceId: "a", categoryId: "food", parentId: null, beforeCategoryId: null }, ""); });
      const move = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransaction", workspaceId: "a", occurredAt: "2026-10-19T00:00:00Z", merchant: "新規", method: "現金", type: "PAYMENT", amountYen: 200, actorUserId: "user", categoryId: "food" }, ""); });
      const insert = await f.take("POST");
      f.holdTransactions();
      await f.page.evaluate(() => { window.operation = window.controller.refresh(undefined, undefined, "metadata"); });
      const nextMetadata = metadata(); nextMetadata.selected!.categories = [{ ...survivor, parentId: null, revision: 2 }];
      await f.reply(await f.take(), nextMetadata);
      const scoped = await f.takeTransactions();
      assert.equal(new URL(scoped.request().url()).searchParams.get("month"), "2026-10");
      const detached = data(); detached.selected!.categories = nextMetadata.selected!.categories;
      detached.selected!.transactions.unshift({ ...detached.selected!.transactions[0], id: "new-transaction", occurredAt: "2026-10-19T00:00:00Z", categoryRevision: 2 });
      await f.replyTransactions(scoped, detached.selected!.transactions);
      await expectState(f.page, { "selected.categories": detached.selected!.categories, "selectedTransactions.transactions.0.id": "new-transaction" });
      const child = { ...food, id: "unseen-child", parentId: "food", name: "未取得の子" };
      const grandchild = { ...child, id: "unseen-grandchild", parentId: child.id };
      // The root MOVE response arrives before CREATE reveals the deleted parent.
      await f.reply(move, { ok: true, movedCategories: [{ ...child, parentId: null }, { ...grandchild, parentId: null }] });
      const reconciliation = await f.take();
      assert.equal(new URL(reconciliation.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(reconciliation, nextMetadata);
      await expectState(f.page, { "selected.categories": detached.selected!.categories });
      await f.reply(create, { ok: true, category: grandchild, ancestorCategories: [survivor, child, food] });
      await f.reply(insert, { ok: true, transaction: { ...detached.selected!.transactions[0], categoryId: "food", categoryConfirmed: true, categoryRevision: 1 } });
      await expectState(f.page, { "selected.categories": detached.selected!.categories, "selectedTransactions.transactions.0.categoryId": null, "selectedTransactions.transactions.0.categoryRevision": 2, loading: false });
      assert.equal(f.requests.length, 0);
    });
    await scenario("削除前に別階層へ移った未取得の子は、遅い作成応答を共通情報GETで照合して最新の親を保持する", async f => {
      const food = { id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null };
      const child = { ...food, id: "child", parentId: "food", name: "生存する子" };
      const initial = data(); initial.selected!.categories = [food];
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      await f.reply(await f.take(), initial);
      await expectState(f.page, { "selected.categories.0.id": "food" });
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "createCategory", workspaceId: "a", parentId: "food", name: "生存する子", colorHex: "#f97316" }, "追加しました。"); });
      const create = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "deleteCategory", workspaceId: "a", categoryId: "food" }, ""); });
      await f.reply(await f.take("POST"), { ok: true, deletedCategoryIds: ["food"], detachedTransactions: [] });
      await expectState(f.page, { "selected.categories": [] });
      await f.reply(create, { ok: true, category: child, ancestorCategories: [food] });
      const latest = data(); latest.selected!.categories = [{ ...child, parentId: null, revision: 2 }];
      await f.reply(await f.take(), latest);
      await expectState(f.page, { "selected.categories": latest.selected!.categories, notice: "追加しました。", loading: false });
      assert.equal(f.requests.length, 0);
    });
    await scenario("成功済みカテゴリ追加の照合GETが失敗しても再送を促さず、保存済みと未同期を通知する", async f => {
      const food = { id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null };
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "deleteCategory", workspaceId: "a", categoryId: "food" }, ""); });
      await f.reply(await f.take("POST"), { ok: true, deletedCategoryIds: ["food"], detachedTransactions: [] });
      await expectState(f.page, { loading: false });
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      await f.reply(await f.take(), data());
      await f.page.evaluate(() => window.operation);
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "createCategory", workspaceId: "a", parentId: null, name: "新しいカテゴリ", colorHex: "#f97316" }, "追加しました。"); });
      await f.reply(await f.take("POST"), { ok: true, category: { ...food, id: "new-category", name: "新しいカテゴリ" } });
      await f.reply(await f.take(), { error: "取得失敗" }, 400);
      await f.page.evaluate(() => window.operation);
      await expectState(f.page, { "selected.categories": [], notice: "変更は保存されました。最新の状態を取得できないため、画面を更新してください。", loading: false });
      assert.equal(f.requests.length, 0);
    });
    await scenario("カテゴリ照合GETが別保存で無効になったら旧カテゴリを採用せず、最新snapshotを再取得する", async f => {
      const food = { id: "food", revision: 1, parentId: null, name: "食費", colorHex: "#f97316", sortOrder: 0, archivedAt: null };
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "deleteCategory", workspaceId: "a", categoryId: "food" }, ""); });
      await f.reply(await f.take("POST"), { ok: true, deletedCategoryIds: ["food"], detachedTransactions: [] });
      await expectState(f.page, { loading: false });
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); });
      const snapshot = data(); snapshot.selected!.categories = [{ ...food, id: "another-category" }];
      await f.reply(await f.take(), snapshot);
      await f.page.evaluate(() => window.operation);
      // A subsequent local deletion must retain the prior complete snapshot.
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "deleteCategory", workspaceId: "a", categoryId: "another-category" }, ""); });
      await f.reply(await f.take("POST"), { ok: true, deletedCategoryIds: ["another-category"], detachedTransactions: [] });
      await expectState(f.page, { "selected.categories": [], loading: false });
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "moveCategory", workspaceId: "a", categoryId: "other", parentId: null, beforeCategoryId: null }, "移動しました。"); });
      await f.reply(await f.take("POST"), { ok: true, movedCategories: [{ ...food, id: "unknown-category" }] });
      const reconciliation = await f.take();
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransactionMemo", workspaceId: "a", transactionId: "transaction-a", memo: "確定メモ" }, ""); });
      await f.reply(await f.take("POST"), { ok: true, transactionId: "transaction-a", memo: "確定メモ" });
      // Fulfill only sends the response; wait for the save to commit before releasing the stale GET.
      await f.page.evaluate(() => window.operation);
      const old = data(); old.selected!.categories = [{ ...food, id: "unknown-category" }];
      await f.reply(reconciliation, old);
      await expectState(f.page, { "selected.categories": [], "selected.transactions.0.memo": "確定メモ" });
      const latest = data(); latest.selected!.transactions[0].memo = "確定メモ";
      await f.reply(await f.take(), latest);
      await expectState(f.page, { "selected.categories": [], "selected.transactions.0.memo": "確定メモ",
        notice: "移動しました。", loading: false });
      assert.equal(f.requests.length, 0);
    });
    await scenario("保存開始前のGETは保存確定後の明細を上書きしない", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.refresh(); }); const older = await f.take();
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransaction", workspaceId: "a", occurredAt: "2026-10-18T00:00:42.123Z", merchant: "saved", method: "現金", type: "PAYMENT", amountYen: 200, actorUserId: "user" }, "saved"); });
      const post = await f.take("POST"), transaction: TransactionRecord = { ...data().selected!.transactions[0], merchant: "saved", amountYen: 200 };
      await f.reply(post, { ok: true, transaction }); await expectState(f.page, { "selected.transactions.0.amountYen": 200, notice: "saved" });
      await f.reply(older, data("a", "old")); await expectState(f.page, { "selected.transactions.0.merchant": "saved", loading: false });
      await expectState(f.page, { "selectedTransactions.transactions.0.merchant": "saved", "selected.transactions.0.amountYen": 200, loading: false });
      assert.equal(f.requests.length, 0);
    });
    await scenario("別workspaceへ移動した後の保存応答は現在の家計と通知へ反映しない", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransactionMemo", workspaceId: "a", transactionId: "transaction-a", memo: "old save" }, "stale notice"); }); const post = await f.take("POST");
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); }); const get = await f.take();
      await f.reply(get, data("b")); await expectState(f.page, { "selected.workspace.id": "b" });
      await f.reply(post, { ok: true, transactionId: "transaction-a", memo: "old save" }); await expectState(f.page, { "selected.workspace.id": "b", "selected.transactions.0.memo": "original", notice: null, loading: false });
    });
    await scenario("タブ往復後の同一家計の保存は確定値だけを反映し、古い通知を出さない", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransactionMemo", workspaceId: "a", transactionId: "transaction-a", memo: "saved" }, "old notice"); }); const post = await f.take("POST");
      await f.page.evaluate(() => window.controller.openTab("settings")); const settings = await f.take();
      await f.page.evaluate(() => window.controller.openTab("home")); const home = await f.take();
      await f.reply(settings, metadata()); await f.reply(home, metadata()); await expectState(f.page, { tab: "home" });
      await f.reply(post, { ok: true, transactionId: "transaction-a", memo: "saved" }); await expectState(f.page, { "selected.transactions.0.memo": "saved", notice: null, loading: false });
    });
    await scenario("手動更新はprepare完了までGETせず、二重実行を抑える", async f => {
      await f.page.evaluate(() => {
        window.prepareCount = 0;
        window.operation = window.controller.refreshCurrentView(() => { window.prepareCount++; return new Promise<void>(resolve => { window.releasePrepare = resolve; }); });
        void window.controller.refreshCurrentView(async () => { window.prepareCount++; });
      });
      await expectState(f.page, { refreshing: true, loading: true }); assert.equal(await f.page.evaluate(() => window.prepareCount), 1); assert.equal(f.requests.length, 0);
      await f.page.evaluate(() => window.releasePrepare()); const get = await f.take(); assert.equal(new URL(get.request().url()).searchParams.get("scope"), "metadata");
      f.setTransactions("a", data("a", "refreshed").selected!.transactions);
      await f.reply(get, metadata()); await expectState(f.page, { refreshing: false, loading: false, notice: "最新状態に更新しました。", "selectedTransactions.transactions.0.merchant": "refreshed" });
    });
    await scenario("prepareの保存失敗ではGETせず、既存データとエラーを保持する", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.refreshCurrentView(async () => { throw new Error("メモを保存できませんでした。"); }); });
      await expectState(f.page, { notice: "メモを保存できませんでした。", refreshing: false, loading: false, "selected.transactions.0.memo": "original" }); assert.equal(f.requests.length, 0);
    });
    await scenario("手動更新の保存待ちにタブを往復したら古い更新と通知を中止する", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.refreshCurrentView(() => new Promise<void>(resolve => { window.releasePrepare = resolve; })); });
      await f.page.evaluate(() => window.controller.openTab("settings")); const settings = await f.take();
      await f.page.evaluate(() => window.controller.openTab("transactions")); const home = await f.take();
      await f.reply(settings, metadata()); await f.reply(home, data("a", "current"));
      await f.page.evaluate(() => window.releasePrepare()); await expectState(f.page, { refreshing: false, loading: false, notice: null, "selected.transactions.0.merchant": "current" }); assert.equal(f.requests.length, 0);
    });
    await scenario("手動更新のGET中にworkspaceを切り替えると古い取得結果と通知を破棄する", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.refreshCurrentView(); }); const oldRefresh = await f.take();
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); }); const current = await f.take();
      await f.reply(current, data("b", "current")); await expectState(f.page, { "selected.workspace.id": "b" });
      await f.reply(oldRefresh, data("a", "old refresh")); await expectState(f.page, { "selected.workspace.id": "b", notice: null, refreshing: false, loading: false });
    });
    await scenario("metadataの選択先が変わってもfullを追加取得せず、一覧に入ると新しい家計の明細を取得する", async f => {
      await f.page.evaluate(() => window.controller.openTab("settings"));
      const lightweight = await f.take();
      assert.equal(new URL(lightweight.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(lightweight, metadata("b"));
      await expectState(f.page, { "selected.workspace.id": "b", "selected.transactions": undefined, selectedTransactions: null, loading: false });
      assert.equal(f.requests.length, 0);
      await f.page.evaluate(() => window.controller.openTab("transactions"));
      const common = await f.take();
      assert.equal(new URL(common.request().url()).searchParams.get("workspaceId"), "b");
      assert.equal(new URL(common.request().url()).searchParams.get("scope"), "metadata");
      await f.reply(common, metadata("b"));
      await expectState(f.page, { "selectedTransactions.workspace.id": "b", "selectedTransactions.transactions.0.id": "transaction-b", "selected.transactions": undefined, loading: false });
    });
    await scenario("workspace読込失敗は元の家計へ戻り、保存失敗は呼出し元にも伝える", async f => {
      await f.page.evaluate(() => { window.operation = window.controller.switchWorkspace("b"); }); await f.reply(await f.take(), { error: "読込失敗" }, 503);
      await expectState(f.page, { notice: "読込失敗", "selected.workspace.id": "a", loading: false });
      await f.page.evaluate(() => { window.operation = window.controller.run({ action: "saveTransactionMemo", workspaceId: "a", transactionId: "transaction-a", memo: "failed" }, "saved").catch(error => { window.operationError = error.message; }); });
      await f.reply(await f.take("POST"), { error: "保存失敗" }, 400); await expectState(f.page, { notice: "保存失敗", "selected.transactions.0.memo": "original", loading: false }); assert.equal(await f.page.evaluate(() => window.operationError), "保存失敗");
    });
    await scenario("同じ通知でも表示時間をリセットし、古いタイマーと手動閉じを区別する", async f => {
      await f.page.clock.install();
      await f.page.evaluate(() => window.controller.setNotice("saved")); await expectState(f.page, { notice: "saved" });
      await f.page.clock.runFor(1800); await f.page.evaluate(() => window.controller.setNotice("saved")); await expectState(f.page, { notice: "saved" });
      await f.page.clock.runFor(300); await expectState(f.page, { notice: "saved" });
      await f.page.clock.runFor(1800); await expectState(f.page, { notice: null });
      await f.page.evaluate(() => window.controller.setNotice("closed")); await expectState(f.page, { notice: "closed" });
      await f.page.evaluate(() => window.controller.setNotice(null)); await expectState(f.page, { notice: null });
    });
  } finally {
    try { await browser.close(); } finally { await new Promise<void>(done => server.close(() => done())); }
  }
});
