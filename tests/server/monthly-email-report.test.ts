import assert from "node:assert/strict";
import test from "node:test";
import Papa from "papaparse";
import { buildMonthlyReportEmail } from "../../lib/server/monthly-email/report";
import type { MonthlyEmailReport, MonthlyEmailWorkspace } from "../../lib/server/monthly-email/types";
import type { TransactionRecord } from "../../lib/shared/types";

function transaction(overrides: Partial<TransactionRecord> = {}): TransactionRecord {
  return {
    id: "tx", occurredAt: "2026-12-31T14:59:59.123Z", merchant: "スーパー", method: "現金", memo: "",
    type: "PAYMENT", amountYen: 1_000, actorUserId: "a", actorName: "葵", expenseClass: "SHARED",
    splitWeights: { a: 1, b: 1 }, settledAt: null, externalId: "external", source: "MANUAL",
    categoryId: "food", categoryConfirmed: true, categoryRevision: 0, ...overrides,
  };
}

function workspace(overrides: Partial<MonthlyEmailWorkspace> = {}): MonthlyEmailWorkspace {
  return {
    id: "household", name: "ふたりの家計", type: "SHARED",
    members: [{ id: "a", name: "葵", weight: 1 }, { id: "b", name: "楓", weight: 1 }],
    previousTransactions: [], unsettledTransactions: [], categoryLabels: { food: "生活費 / 食費" },
    ...overrides,
  };
}

function report(workspaces: MonthlyEmailWorkspace[]): MonthlyEmailReport {
  return { month: "2026-12", generatedAt: "2026-12-31T15:00:00.000Z", workspaces };
}

function build(data: MonthlyEmailReport) {
  return buildMonthlyReportEmail(data, { appUrl: "https://cake.example/path?discard=true" });
}

function csvRows(content: string): string[][] {
  assert.equal(content.charCodeAt(0), 0xFEFF);
  const parsed = Papa.parse<string[]>(content.slice(1), { skipEmptyLines: true });
  assert.deepEqual(parsed.errors, []);
  return parsed.data;
}

test("日本時間の前年12月レポートに月次収支と全期間の現在の精算額を載せる", () => {
  const data = report([workspace({
    previousTransactions: [transaction(), transaction({ id: "income", type: "RECEIPT", amountYen: 200 })],
    unsettledTransactions: [transaction({ id: "old", occurredAt: "2025-01-01T00:00:00Z", amountYen: 1_600 })],
  })]);
  const email = build(data);
  assert.match(email.subject, /2026-12/);
  assert.match(email.text, /生成日時：2027\/01\/01 00:00:00（日本時間）/);
  assert.match(email.text, /2026-12の明細：2件/);
  assert.match(email.text, /収入：￥200 \/ 支払い：￥1,000 \/ 収支（収入 − 支払い）：−￥800/);
  assert.match(email.text, /現在の未精算共有明細：1件/);
  assert.match(email.text, /楓 → 葵：￥800/);
  assert.match(email.text, /全期間/);
  assert.match(email.text, /Cakeを開く：https:\/\/cake.example\//);
  assert.match(email.text, /設定で「月次メール」を無効/);
  assert.match(email.html, /href="https:\/\/cake.example\/"/);
  assert.deepEqual(email.attachments.map((attachment) => attachment.filename), [
    "cake-2026-12-transactions.csv", "cake-2026-12-current-unsettled.csv",
  ]);
  const previous = csvRows(email.attachments[0].content);
  assert.equal(previous[1][1], "2026/12/31 23:59:59");
  assert.equal(previous[1][7], "生活費 / 食費");
  assert.equal(previous[2][4], "収入");
  assert.equal(csvRows(email.attachments[1].content)[1][1], "2025/01/01 09:00:00");
});

test("明細なし・個人用・参加者不足・精算額0円を区別する", () => {
  const empty = build(report([workspace()]));
  assert.match(empty.text, /対象月の明細はありません/);
  assert.match(empty.text, /未精算の共有明細はありません/);
  assert.equal(csvRows(empty.attachments[0].content).length, 1);
  assert.equal(csvRows(empty.attachments[1].content).length, 1);
  const personal = build(report([workspace({ type: "PERSONAL", members: [{ id: "a", name: "葵", weight: 1 }] })]));
  assert.match(personal.text, /個人用の家計のため、精算の対象外/);
  assert.doesNotMatch(personal.text, /参加者が2人必要/);
  const single = build(report([workspace({ members: [{ id: "a", name: "葵", weight: 1 }] })]));
  assert.match(single.text, /参加者が2人必要/);
  const even = build(report([workspace({ unsettledTransactions: [
    transaction(), transaction({ id: "b-payment", actorUserId: "b", actorName: "楓" }),
  ] })]));
  assert.match(even.text, /現在の未精算共有明細：2件/);
  assert.match(even.text, /精算額は0円です。未精算の共有明細は残っています/);
  assert.doesNotMatch(even.text, /null|→/);
  const noWorkspace = build(report([]));
  assert.match(noWorkspace.text, /現在参照できる家計はありません/);
  assert.equal(csvRows(noWorkspace.attachments[0].content).length, 1);
});

test("月次合計がsafe integerを超えても支払い・収入・差引を丸めない", () => {
  const amountYen = Number.MAX_SAFE_INTEGER;
  const data = report([workspace({ type: "PERSONAL", previousTransactions: [
    transaction({ id: "1", amountYen }), transaction({ id: "2", amountYen }), transaction({ id: "3", amountYen }),
    transaction({ id: "4", type: "RECEIPT", amountYen: 1 }),
  ] })]);
  const email = build(data);
  assert.match(email.text, /支払い：￥27,021,597,764,222,973/);
  assert.match(email.text, /収支（収入 − 支払い）：−￥27,021,597,764,222,972/);
});

test("明細の保存済み割合を使い、共有で未精算の明細だけを現在の精算とCSVに含める", () => {
  const email = build(report([workspace({
    members: [{ id: "a", name: "葵", weight: 9 }, { id: "b", name: "楓", weight: 1 }],
    unsettledTransactions: [
      transaction({ splitWeights: { a: 1, b: 3 }, amountYen: 100 }),
      transaction({ id: "private", expenseClass: "PERSONAL", merchant: "個人の除外明細" }),
      transaction({ id: "settled", settledAt: "2026-12-01T00:00:00Z", merchant: "精算済みの除外明細" }),
    ],
  })]));
  assert.match(email.text, /現在の未精算共有明細：1件/);
  assert.match(email.text, /楓 → 葵：￥75/);
  const rows = csvRows(email.attachments[1].content);
  assert.equal(rows.length, 2);
  assert.equal(rows[1][9], "葵: 1 / 楓: 3");
  assert.doesNotMatch(email.attachments[1].content, /除外明細/);
});

test("渡された参照可能な全家計・全明細を省略せずCSVに出力し、元データを変更しない", () => {
  const entries = Array.from({ length: 5_001 }, (_, index) => transaction({
    id: `tx-${index}`, merchant: `明細${index}`, expenseClass: "PERSONAL", splitWeights: { a: 1, b: 0 },
  }));
  const data = report([
    workspace({ name: "参照可能な共有家計", previousTransactions: entries }),
    workspace({ id: "personal", name: "参照可能な個人家計", type: "PERSONAL", previousTransactions: [transaction()] }),
  ]);
  const before = structuredClone(data);
  const email = build(data);
  const rows = csvRows(email.attachments[0].content);
  assert.equal(rows.length, 5_003);
  assert.equal(rows[5_001][2], "明細5000");
  assert.equal(rows[5_002][0], "参照可能な個人家計");
  assert.match(email.text, /2026-12の明細：5001件/);
  assert.deepEqual(data, before);
});

test("CSVは日本語・引用符・改行を保持し、数式とHTMLの埋め込みを無害化する", () => {
  const name = ' \t=HYPERLINK("https://example.test")<img src=x onerror=alert(1)>';
  const merchant = '=HYPERLINK("https://example.test","式")\n,次の行';
  const data = report([workspace({
    name,
    members: [{ id: "a", name: "-葵<script>alert(1)</script>", weight: 1 }, { id: "b", name: "楓 & 花", weight: 1 }],
    categoryLabels: { food: "+SUM(1,2)" },
    previousTransactions: [transaction({ merchant, method: "\r=1+1", actorName: "@担当者", settledAt: "2026-12-31T00:00:00Z" })],
    unsettledTransactions: [transaction()],
  })]);
  const email = build(data);
  assert.doesNotMatch(email.html, /<img|<script>|onerror="/);
  assert.match(email.html, /&lt;img/);
  assert.match(email.html, /&lt;script&gt;/);
  assert.match(email.html, /楓 &amp; 花/);
  const rows = csvRows(email.attachments[0].content);
  assert.equal(rows[1][0], `'${name}`);
  assert.equal(rows[1][2], `'${merchant}`);
  assert.equal(rows[1][3], "'\r=1+1");
  assert.equal(rows[1][6], "'@担当者");
  assert.equal(rows[1][7], "'+SUM(1,2)");
  assert.equal(rows[1][8], "SHARED");
  assert.match(rows[1][9], /^'-葵<script>/);
  assert.match(rows[1][10], /^精算済み/);
  assert.equal(Buffer.from(email.attachments[0].content, "utf8").subarray(0, 3).toString("hex"), "efbbbf");
});

test("未分類・カテゴリ名なし・個人明細の対象外状態をCSVで識別できる", () => {
  const email = build(report([workspace({ previousTransactions: [
    transaction({ expenseClass: "PERSONAL", categoryId: null }),
    transaction({ id: "missing-label", categoryId: "missing" }),
  ] })]));
  const rows = csvRows(email.attachments[0].content);
  assert.equal(rows[1][7], "未分類");
  assert.equal(rows[1][8], "PERSONAL");
  assert.equal(rows[1][10], "対象外");
  assert.equal(rows[2][7], "missing");
});

test("件名に入る対象月とHTMLリンクのprotocolを検証する", () => {
  assert.throws(() => build({ ...report([]), month: "2026-12\r\nBcc: attacker@example.test" }), /対象月/);
  assert.throws(() => build({ ...report([]), month: "2026-13" }), /対象月/);
  assert.throws(() => buildMonthlyReportEmail(report([]), { appUrl: "javascript:alert(1)" }), /URL/);
});
