import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { neon, neonConfig } from "@neondatabase/serverless";
import { createMonthlyEmailStore } from "../../lib/server/stores/monthly-email-store";
import type { MonthlyEmailClaim, MonthlyEmailOutcome } from "../../lib/server/services/monthly-email";

test("月次メールstoreの実SQLは最新の配信権限・対象範囲・重複防止・復旧を保証する", async t => {
  const memory = new PGlite({ extensions: { pgcrypto } });
  t.after(() => memory.close());
  const directory = new URL("../../db/migrations/", import.meta.url);
  for (const name of (await readdir(directory)).filter(name => name.endsWith(".sql")).sort()) {
    await memory.exec(await readFile(new URL(name, directory), "utf8"));
  }
  await memory.exec("UPDATE app_users SET is_enabled=false");
  await memory.exec(`INSERT INTO app_users(id,email,name,is_enabled,monthly_email_enabled,monthly_email_start_month) VALUES
    ('a','a@example.test','葵',true,true,'2027-01-01'),
    ('b','b@example.test','楓',false,false,NULL),
    ('other','other@example.test','別家計',true,true,'2027-01-01'),
    ('disabled','disabled@example.test','利用停止',false,true,'2027-01-01'),
    ('off','off@example.test','配信OFF',false,false,'2027-01-01'),
    ('future','future@example.test','翌月から',false,true,'2027-02-01'),
    ('unset','unset@example.test','開始月なし',false,true,NULL)`);
  const sharedId = randomUUID(), personalId = randomUUID(), outsideId = randomUUID();
  await memory.query(`INSERT INTO workspaces(id,name,type,owner_user_id) VALUES
    ($1,'共有家計','SHARED','a'),($2,'個人家計','PERSONAL','a'),($3,'非所属家計','PERSONAL','other')`,
  [sharedId, personalId, outsideId]);
  await memory.query(`INSERT INTO workspace_members(workspace_id,user_id,role) VALUES
    ($1,'a','OWNER'),($1,'b','MEMBER'),($2,'a','OWNER'),($3,'other','OWNER')`,
  [sharedId, personalId, outsideId]);
  const categoryRootId = randomUUID(), categoryLeafId = randomUUID();
  await memory.query(`INSERT INTO categories(id,workspace_id,parent_id,name,color_hex,sort_order,created_by,updated_by)
    VALUES ($1,$3,NULL,'生活費','#000000',1,'a','a'),($2,$3,$1,'食費','#000000',1,'a','a')`,
  [categoryRootId, categoryLeafId, sharedId]);
  const insert = async (options: { occurredAt?: string; actor?: string; workspace?: string;
    expenseClass?: string; settled?: boolean; type?: string } = {}) => {
    const id = randomUUID(), actor = options.actor ?? "a", workspace = options.workspace ?? sharedId;
    const expenseClass = options.expenseClass ?? "SHARED";
    const weights = workspace === sharedId
      ? expenseClass === "PERSONAL" ? { a: actor === "a" ? 1 : 0, b: actor === "b" ? 1 : 0 } : { a: 1, b: 2 }
      : { [actor]: 1 };
    await memory.query(`INSERT INTO transactions(id,workspace_id,occurred_at,merchant,method,type,amount_yen,
      actor_user_id,expense_class,split_weights,external_id,source,created_by,updated_by,memo,settled_at,category_id)
      VALUES ($1::uuid,$2,$3,'対象取引先','現金',$4,1200,$5,$6,$7::jsonb,$1::text,'MANUAL',$5,$5,'明細メモ',$8,$9)`,
    [id, workspace, options.occurredAt ?? "2026-12-12T00:00:00.123Z", options.type ?? "PAYMENT", actor,
      expenseClass, JSON.stringify(weights), options.settled ? "2026-12-15T00:00:00.123Z" : null,
      workspace === sharedId ? categoryLeafId : null]);
    return id;
  };
  const first = await insert({ occurredAt: "2026-11-30T15:00:00Z" });
  const last = await insert({ occurredAt: "2026-12-31T14:59:59.999999Z" });
  const receipt = await insert({ type: "RECEIPT", actor: "b" });
  const settled = await insert({ settled: true });
  const ownPersonal = await insert({ expenseClass: "PERSONAL" });
  const partnerPersonal = await insert({ expenseClass: "PERSONAL", actor: "b" });
  const justBefore = await insert({ occurredAt: "2026-11-30T14:59:59.999999Z" });
  const justAfter = await insert({ occurredAt: "2026-12-31T15:00:00Z" });
  const historic = await insert({ occurredAt: "2020-01-01T00:00:00Z" });
  const future = await insert({ occurredAt: "2099-01-01T00:00:00Z" });
  const personalTransaction = await insert({ workspace: personalId, expenseClass: "PERSONAL" });
  const privateOutside = await insert({ workspace: outsideId, expenseClass: "PERSONAL", actor: "other" });

  const previousFetch = neonConfig.fetchFunction;
  t.after(() => { neonConfig.fetchFunction = previousFetch; });
  const queries: { query: string; params: string[] }[] = [];
  neonConfig.fetchFunction = async (_url: RequestInfo | URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { query: string; params: string[] };
    queries.push(body);
    const result = await memory.query<Record<string, unknown>>(body.query, body.params);
    return Response.json({ fields: result.fields, rows: result.rows.map(row => result.fields.map(field => {
      const value = row[field.name];
      return value == null ? null : typeof value === "object" ? JSON.stringify(value) : String(value);
    })) });
  };
  const sql = neon("postgresql://fixture:fixture@mock.neon.tech/monthly_email");
  const store = createMonthlyEmailStore(() => sql);
  const now = new Date("2027-01-01T01:00:00.000Z");
  const claim = (deliveryMonth = "2027-01", userId = "a"): MonthlyEmailClaim => ({ userId, deliveryMonth, claimId: randomUUID() });
  const clear = () => memory.exec("DELETE FROM monthly_email_deliveries");
  const delivery = async (deliveryMonth = "2027-01", userId = "a") => {
    const result = await memory.query<Record<string, unknown>>(`SELECT status,claim_id,attempts,retryable,error_code,
      provider_message_id,claimed_at,updated_at FROM monthly_email_deliveries WHERE user_id=$1 AND delivery_month=$2::date`,
    [userId, `${deliveryMonth}-01`]);
    return result.rows[0];
  };

  await t.test("候補は利用中・ON・開始月到達に限定し、指定利用者の再実行でも条件を維持する", async () => {
    assert.deepEqual(await store.candidates("2027-01"), [{ userId: "a" }, { userId: "other" }]);
    assert.deepEqual(await store.candidates("2027-01", "a"), [{ userId: "a" }]);
    for (const userId of ["disabled", "missing"]) {
      assert.deepEqual(await store.candidates("2027-01", userId), []);
      assert.equal(await store.claim(claim("2027-01", userId), now, false), false);
    }
    // Cake permits two enabled accounts; exercise each preference with the second slot.
    await memory.exec("UPDATE app_users SET is_enabled=false WHERE id='other'");
    for (const userId of ["off", "future", "unset"]) {
      await memory.query("UPDATE app_users SET is_enabled=true WHERE id=$1", [userId]);
      try {
        assert.deepEqual(await store.candidates("2027-01", userId), []);
        assert.equal(await store.claim(claim("2027-01", userId), now, false), false);
        if (userId === "future") assert.deepEqual(await store.candidates("2027-02", userId), [{ userId }]);
      } finally { await memory.query("UPDATE app_users SET is_enabled=false WHERE id=$1", [userId]); }
    }
    await memory.exec("UPDATE app_users SET is_enabled=true WHERE id='other'");
    assert.deepEqual(await store.candidates("2026-12"), []);
    assert.deepEqual(await store.candidates("2027-02"), [{ userId: "a" }, { userId: "other" }]);
    await memory.exec("INSERT INTO app_users(id,email,name) VALUES ('default-off','default-off@example.test','初期OFF')");
    assert.equal((await memory.query<{ enabled: boolean }>("SELECT monthly_email_enabled AS enabled FROM app_users WHERE id='default-off'")).rows[0].enabled, false);
  });

  await t.test("同月同一利用者の同時claimは1件だけ成功し、別月・別利用者は独立する", async () => {
    await clear();
    const firstClaim = claim(), secondClaim = claim();
    const claimed = await Promise.all([store.claim(firstClaim, now, false), store.claim(secondClaim, now, false)]);
    assert.equal(claimed.filter(Boolean).length, 1);
    const saved = await delivery();
    assert.equal(saved.claim_id, claimed[0] ? firstClaim.claimId : secondClaim.claimId);
    assert.equal(saved.status, "PREPARING");
    assert.equal(saved.attempts, 1);
    assert.equal(await store.claim(claim(), now, false), false);
    assert.equal(await store.claim(claim("2027-02"), now, false), true);
    assert.equal(await store.claim(claim("2027-01", "other"), now, false), true);
  });

  await t.test("前月JST境界・共有相手の個人明細・全期間未精算を現在所属する家計だけから1snapshotで取得する", async () => {
    await clear();
    const active = claim();
    assert.equal(await store.claim(active, now, false), true);
    const queryCount = queries.length;
    const result = await store.report(active, now);
    assert.equal(queries.length - queryCount, 1);
    assert.ok(result);
    assert.equal(result.to, "a@example.test");
    assert.equal(result.report.month, "2026-12");
    assert.equal(result.report.generatedAt, now.toISOString());
    assert.deepEqual(new Set(result.report.workspaces.map(workspace => workspace.id)), new Set([sharedId, personalId]));
    const shared = result.report.workspaces.find(workspace => workspace.id === sharedId)!;
    assert.deepEqual(new Set(shared.previousTransactions.map(item => item.id)), new Set([first, last, receipt, settled, ownPersonal, partnerPersonal]));
    assert.deepEqual(new Set(shared.unsettledTransactions.map(item => item.id)), new Set([first, last, receipt, justBefore, justAfter, historic, future]));
    assert.ok(shared.unsettledTransactions.every(item => item.expenseClass === "SHARED" && item.settledAt === null));
    assert.equal(shared.previousTransactions.find(item => item.id === partnerPersonal)!.actorName, "楓");
    assert.equal(shared.previousTransactions.find(item => item.id === partnerPersonal)!.memo, "明細メモ");
    assert.deepEqual(shared.previousTransactions.find(item => item.id === partnerPersonal)!.splitWeights, { a: 0, b: 1 });
    assert.equal(shared.categoryLabels?.[categoryLeafId], "生活費 › 食費");
    assert.deepEqual(new Set(shared.members.map(member => member.id)), new Set(["a", "b"]));
    const personal = result.report.workspaces.find(workspace => workspace.id === personalId)!;
    assert.deepEqual(personal.previousTransactions.map(item => item.id), [personalTransaction]);
    assert.deepEqual(personal.unsettledTransactions, []);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(privateOutside));
    assert.doesNotMatch(JSON.stringify(result), /other@example.test/);
    assert.equal(await store.report({ ...active, claimId: randomUUID() }, now), null);
    await memory.exec("BEGIN READ ONLY");
    try { assert.deepEqual(await store.report(active, now), result); } finally { await memory.exec("ROLLBACK"); }
  });

  await t.test("旧形式の使用停止カテゴリも画面と同じパス名でメールへ渡す", async () => {
    await clear();
    const active = claim();
    assert.equal(await store.claim(active, now, false), true);
    await memory.query("UPDATE categories SET archived_at=now() WHERE workspace_id=$1", [sharedId]);
    try {
      const data = await store.report(active, now);
      const shared = data?.report.workspaces.find(workspace => workspace.id === sharedId);
      assert.equal(shared?.categoryLabels?.[categoryLeafId], "生活費 › 食費");
      assert.ok(shared?.previousTransactions.some(item => item.categoryId === categoryLeafId));
    } finally {
      await memory.query("UPDATE categories SET archived_at=NULL WHERE workspace_id=$1", [sharedId]);
    }
  });

  await t.test("送信直前に脱退した家計を含むレポートはdispatchできず、再取得時には非所属家計を除く", async () => {
    await clear();
    const active = claim();
    assert.equal(await store.claim(active, now, false), true);
    const before = await store.report(active, now);
    assert.ok(before);
    await memory.query("DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id='a'", [sharedId]);
    try {
      assert.equal(await store.beginDispatch(active, before.report.workspaces.map(workspace => workspace.id), now), false);
      assert.equal((await delivery()).status, "PREPARING");
      const after = await store.report(active, now);
      assert.deepEqual(after?.report.workspaces.map(workspace => workspace.id), [personalId]);
      assert.equal(await store.beginDispatch(active, [personalId], now), true);
      assert.equal((await delivery()).status, "DISPATCHING");
      assert.equal(await store.report(active, now), null);
    } finally {
      await memory.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES ($1,'a','OWNER')", [sharedId]);
    }
  });

  await t.test("claim後のOFF・利用停止・開始月変更はレポートとdispatchの双方で除外する", async () => {
    for (const change of ["monthly_email_enabled=false", "is_enabled=false", "monthly_email_start_month='2027-02-01'"]) {
      await clear();
      const active = claim();
      assert.equal(await store.claim(active, now, false), true);
      await memory.exec(`UPDATE app_users SET ${change} WHERE id='a'`);
      try {
        assert.equal(await store.report(active, now), null);
        assert.equal(await store.beginDispatch(active, [sharedId, personalId], now), false);
        await store.finish(active, "SKIPPED", now);
        assert.equal((await delivery()).status, "SKIPPED");
      } finally {
        await memory.exec("UPDATE app_users SET monthly_email_enabled=true,is_enabled=true,monthly_email_start_month='2027-01-01' WHERE id='a'");
      }
    }
  });

  await t.test("成功・不明・skip・再試行不可失敗を再送せず、再試行可能な失敗だけを新claimで明示再実行する", async () => {
    for (const outcome of ["SENT", "UNKNOWN", "SKIPPED", "FAILED"] as MonthlyEmailOutcome[]) {
      await clear();
      const active = claim();
      assert.equal(await store.claim(active, now, false), true);
      if (outcome === "SENT" || outcome === "UNKNOWN") assert.equal(await store.beginDispatch(active, [sharedId, personalId], now), true);
      await store.finish(active, outcome, now, { retryable: false, messageId: outcome === "SENT" ? "provider-id" : undefined });
      assert.equal((await delivery()).status, outcome);
      assert.equal(await store.claim(claim(), now, false), false);
      assert.equal(await store.claim(claim(), now, true), false);
      await assert.rejects(store.finish(active, "FAILED", now), /処理状態が変わりました/);
    }
    await clear();
    assert.equal(await store.claim(claim(), now, true), false, "未配信行の手動再試行では新規配信しない");
    const original = claim();
    assert.equal(await store.claim(original, now, false), true);
    await store.finish(original, "FAILED", now, { retryable: true, errorCode: "MAIL_CONFIGURATION_INVALID" });
    assert.equal(await store.claim(claim(), now, false), false, "日次Cronでは失敗済みを自動再送しない");
    const retry = claim();
    assert.equal(await store.claim(retry, now, true), true);
    const saved = await delivery();
    assert.equal(saved.status, "PREPARING");
    assert.equal(saved.claim_id, retry.claimId);
    assert.equal(saved.attempts, 2);
    assert.equal(saved.retryable, false);
    assert.equal(saved.error_code, null);
    assert.equal(saved.provider_message_id, null);
    assert.equal(await store.report(original, now), null);
    assert.equal(await store.beginDispatch(original, [sharedId], now), false);
    await assert.rejects(store.finish(original, "SENT", now), /処理状態が変わりました/);
    assert.equal(await store.beginDispatch(retry, [sharedId, personalId], now), true);
    await store.finish(retry, "SENT", now, { messageId: "new-provider-id" });
    assert.equal((await delivery()).provider_message_id, "new-provider-id");
  });

  await t.test("15分を超えたPREPARINGは再試行可能FAILED、DISPATCHINGは再送しないUNKNOWNへ復旧する", async () => {
    await clear();
    const old = new Date(now.getTime() - 15 * 60_000 - 1).toISOString();
    const boundary = new Date(now.getTime() - 15 * 60_000).toISOString();
    for (const [month, status, claimedAt] of [
      ["2026-01", "PREPARING", old], ["2026-02", "DISPATCHING", old],
      ["2026-03", "PREPARING", boundary], ["2026-04", "DISPATCHING", now.toISOString()],
      ["2026-05", "SENT", old], ["2026-06", "FAILED", old],
    ]) {
      await memory.query(`INSERT INTO monthly_email_deliveries(user_id,delivery_month,claim_id,status,claimed_at,updated_at)
        VALUES ('a',$1::date,$2::uuid,$3,$4::timestamptz,$4::timestamptz)`, [`${month}-01`, randomUUID(), status, claimedAt]);
    }
    await store.recoverStale(now);
    const preparing = await delivery("2026-01");
    assert.equal(preparing.status, "FAILED");
    assert.equal(preparing.retryable, true);
    assert.equal(preparing.error_code, "PREPARATION_INTERRUPTED");
    const dispatching = await delivery("2026-02");
    assert.equal(dispatching.status, "UNKNOWN");
    assert.equal(dispatching.retryable, false);
    assert.equal(dispatching.error_code, "SEND_RESULT_UNKNOWN");
    assert.equal((await delivery("2026-03")).status, "PREPARING");
    assert.equal((await delivery("2026-04")).status, "DISPATCHING");
    assert.equal((await delivery("2026-05")).status, "SENT");
    assert.equal((await delivery("2026-06")).status, "FAILED");
    assert.equal(await store.claim(claim("2026-02"), now, true), false);
    assert.equal(await store.claim(claim("2026-01"), now, true), false, "開始月以前の失敗は再試行しない");
    await store.recoverStale(new Date(now.getTime() + 1));
    assert.equal((await delivery("2026-03")).status, "FAILED");
  });
});
