import assert from "node:assert/strict";
import test from "node:test";
import { createMonthlyEmailService, monthlyEmailDue, previousReportMonth, type MonthlyEmailStore } from "../../lib/server/services/monthly-email";
import { GmailMonthlyEmailError } from "../../lib/server/monthly-email/gmail";
import { monthlyEmailHandlers } from "../../lib/server/handlers/monthly-email-handlers";
import { retryMonthlyEmail } from "../../scripts/mail/retry-monthly-email";

const now = new Date("2027-01-01T10:00:00+09:00");
function fixture() {
  const calls: string[] = [];
  const store: MonthlyEmailStore = {
    async recoverStale() { calls.push("recover"); },
    async candidates(month, id) { calls.push(`candidates:${month}:${id ?? ""}`); return [{ userId: "a" }, { userId: "b" }]; },
    async claim() { calls.push("claim"); return true; },
    async report() { calls.push("report"); return { to: "a@example.com", report: { month: "2026-12", generatedAt: now.toISOString(), workspaces: [] } }; },
    async beginDispatch() { calls.push("dispatch"); return true; },
    async finish(_claim, status, _now, details) { calls.push(`finish:${status}:${details?.retryable ?? false}`); },
  };
  const dependencies = {
    appUrl: () => "https://cake.example.com",
    async send() { calls.push("send"); return { messageId: "gmail123" }; },
  };
  return { calls, store, dependencies, service: createMonthlyEmailService(store, dependencies) };
}

test("月初の日本時間10時以降だけ予定実行し、年越しの前月を返す", async () => {
  for (const date of ["2026-12-31T23:59:59+09:00", "2027-01-01T09:59:59+09:00", "2027-01-02T10:00:00+09:00"]) {
    const f = fixture();
    assert.equal(monthlyEmailDue(new Date(date)), false);
    assert.deepEqual(await f.service.run({ now: new Date(date) }), { sent: 0, failed: 0, unknown: 0, skipped: 0 });
    assert.deepEqual(f.calls, []);
  }
  assert.equal(monthlyEmailDue(now), true);
  assert.equal(previousReportMonth("2027-01"), "2026-12");
  assert.equal(previousReportMonth("2024-03"), "2024-02");
});

test("各利用者を独立して処理し、成功後のCron再実行はclaimで送信を抑止する", async () => {
  const f = fixture();
  const sent = new Set<string>();
  f.store.claim = async claim => { if (sent.has(claim.userId)) return false; sent.add(claim.userId); return true; };
  assert.deepEqual(await f.service.run({ now }), { sent: 2, failed: 0, unknown: 0, skipped: 0 });
  assert.deepEqual(await f.service.run({ now }), { sent: 0, failed: 0, unknown: 0, skipped: 2 });
  assert.equal(f.calls.filter(call => call === "send").length, 2);
});

test("途中の受信OFF・所属喪失を検出したら送信前にskipする", async () => {
  const f = fixture();
  f.store.beginDispatch = async () => false;
  assert.deepEqual(await f.service.run({ now }), { sent: 0, failed: 0, unknown: 0, skipped: 2 });
  assert.ok(!f.calls.includes("send"));
  assert.equal(f.calls.filter(call => call.startsWith("finish:SKIPPED")).length, 2);
  f.store.report = async () => null;
  await f.service.run({ now });
  assert.ok(!f.calls.includes("send"));
});

test("明確な未送信と結果不明を区別し、一人の失敗後も他の利用者を処理する", async () => {
  for (const outcome of ["not_sent", "unknown"] as const) {
    const f = fixture();
    let calls = 0;
    f.dependencies.send = async () => {
      if (calls++ === 0) throw new GmailMonthlyEmailError(outcome === "unknown" ? "MAIL_SEND_UNKNOWN" : "MAIL_AUTHENTICATION_FAILED", outcome, outcome === "not_sent");
      return { messageId: "second" };
    };
    const result = await f.service.run({ now });
    assert.equal(result.sent, 1);
    assert.equal(outcome === "unknown" ? result.unknown : result.failed, 1);
    assert.ok(f.calls.includes(outcome === "unknown" ? "finish:UNKNOWN:false" : "finish:FAILED:true"));
  }
});

test("送信成功後にDB確定できない場合は再送可能な失敗にしない", async () => {
  const f = fixture();
  f.store.finish = async (_claim, status, _date, details) => {
    if (status === "SENT") throw new Error("database secret must not escape");
    assert.equal(status, "UNKNOWN"); assert.equal(details?.retryable, false);
  };
  assert.deepEqual(await f.service.run({ now }), { sent: 0, failed: 0, unknown: 2, skipped: 0 });
});

test("本文の準備失敗は未送信として記録し、設定やデータを修復した後の手動再実行を許可する", async () => {
  const f = fixture();
  f.dependencies.appUrl = () => "";
  assert.deepEqual(await f.service.run({ now }), { sent: 0, failed: 2, unknown: 0, skipped: 0 });
  assert.equal(f.calls.filter(call => call === "finish:FAILED:true").length, 2);
  assert.ok(!f.calls.includes("send"));
});

test("手動再実行は月初以外も指定利用者・指定配信月で既存履歴の照合へ渡す", async () => {
  const f = fixture();
  f.store.candidates = async (month, id) => { assert.equal(month, "2026-12"); assert.equal(id, "a"); return [{ userId: "a" }]; };
  f.store.claim = async (_claim, _date, retry) => { assert.equal(retry, true); return false; };
  assert.deepEqual(await f.service.run({ now: new Date("2027-01-15T00:00:00Z"), retry: { deliveryMonth: "2026-12", userId: "a" } }),
    { sent: 0, failed: 0, unknown: 0, skipped: 1 });
  await assert.rejects(f.service.run({ now, retry: { deliveryMonth: "2028-01", userId: "a" } }));
});

test("Cronと再実行は本番・Bearer認証・入力条件を満たすまで業務処理へ進まない", async () => {
  let called = 0;
  const env: Record<string, string> = { VERCEL_ENV: "production", CRON_SECRET: "test-secret" };
  const handler = monthlyEmailHandlers({ environment: () => env, run: async input => {
    called++; if (input?.retry) assert.deepEqual(input.retry, { deliveryMonth: "2027-01", userId: "a" });
    return { sent: 1, failed: 0, unknown: 0, skipped: 0 };
  } });
  const request = (path = "", init: RequestInit = {}) => new Request(`https://cake.example.com/api/cron/monthly-email${path}`, init);
  assert.equal((await handler.GET(request())).status, 401);
  assert.equal((await handler.GET(request("?now=2027-01-01", { headers: { authorization: "Bearer test-secret" } }))).status, 400);
  env.VERCEL_ENV = "preview";
  assert.equal((await handler.GET(request("", { headers: { authorization: "Bearer test-secret" } }))).status, 404);
  env.VERCEL_ENV = "production"; env.AUTH_MODE = "test";
  assert.equal((await handler.GET(request())).status, 404); delete env.AUTH_MODE;
  assert.equal(called, 0);
  const result = await handler.GET(request("", { headers: { authorization: "Bearer test-secret" } }));
  assert.equal(result.status, 200); assert.equal(result.headers.get("cache-control"), "no-store");
  const post = (body: object) => request("", { method: "POST", headers: { authorization: "Bearer test-secret", "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await handler.POST(post({ deliveryMonth: "2027-01", userId: "a", now: "forged" }))).status, 400);
  assert.equal((await handler.POST(post({ deliveryMonth: "2027-01", userId: "a" }))).status, 200);
  assert.equal(called, 2);
});

test("再実行CLIは環境の本番originだけへ認証し、固定の集計結果だけを返す", async () => {
  let requests = 0;
  const mock = (async (input, init) => {
    requests++; assert.equal(String(input), "https://cake.example.com/api/cron/monthly-email");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer private");
    assert.deepEqual(JSON.parse(String(init?.body)), { deliveryMonth: "2027-01", userId: "a" });
    return Response.json({ sent: 1, failed: 0, unknown: 0, skipped: 0, dangerous: "omit" });
  }) as typeof fetch;
  const args = ["--month", "2027-01", "--user-id", "a"];
  assert.deepEqual(await retryMonthlyEmail(args, { MAIL_APP_URL: "https://cake.example.com", CRON_SECRET: "private" }, mock),
    { sent: 1, failed: 0, unknown: 0, skipped: 0 });
  for (const url of ["http://cake.example.com", "https://user:pass@cake.example.com", "https://cake.example.com/?token=x"]) {
    await assert.rejects(retryMonthlyEmail(args, { MAIL_APP_URL: url, CRON_SECRET: "private" }, mock));
  }
  assert.equal(requests, 1);
});
