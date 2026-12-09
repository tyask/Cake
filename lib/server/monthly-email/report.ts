import { formatCashflow, formatJstDateTime, formatYen } from "../../shared/display-formatters";
import { transactionTypeLabels, workspaceTypeLabels } from "../../shared/domain-values";
import { calculateSettlement } from "../../shared/settlement";
import type { TransactionRecord } from "../../shared/types";
import type { MonthlyEmailReport, MonthlyEmailWorkspace, MonthlyReportEmail } from "./types";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]!);
}

/** Quoting preserves CSV structure; the apostrophe also prevents spreadsheet formulas. */
function csvCell(value: string): string {
  const safeValue = /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/u.test(value) ? `'${value}` : value;
  return `"${safeValue.replace(/"/g, '""')}"`;
}

function transactionCsv(report: MonthlyEmailReport, current: boolean): string {
  const rows = [["家計", "取引日時（日本時間）", "取引先", "方法", "種別", "金額（円）", "担当者", "カテゴリ", "区分（PERSONAL/SHARED）", "負担割合", "精算状態"]];
  for (const workspace of report.workspaces) {
    const names = new Map(workspace.members.map((member) => [member.id, member.name]));
    const transactions = current ? unsettledTransactions(workspace) : workspace.previousTransactions;
    for (const item of transactions) {
      const split = Object.entries(item.splitWeights)
        .map(([id, weight]) => `${names.get(id) ?? id}: ${weight}`).join(" / ");
      const status = workspace.type === "PERSONAL" || item.expenseClass === "PERSONAL"
        ? "対象外" : item.settledAt ? `精算済み（${formatJstDateTime(item.settledAt)}）` : "未精算";
      rows.push([
        workspace.name, formatJstDateTime(item.occurredAt), item.merchant, item.method,
        transactionTypeLabels[item.type], String(item.amountYen), item.actorName,
        item.categoryId === null ? "未分類" : workspace.categoryLabels?.[item.categoryId] ?? item.categoryId,
        item.expenseClass, split, status,
      ]);
    }
  }
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

function unsettledTransactions(workspace: MonthlyEmailWorkspace): TransactionRecord[] {
  return workspace.unsettledTransactions.filter((item) => item.expenseClass === "SHARED" && !item.settledAt);
}

function workspaceLines(workspace: MonthlyEmailWorkspace, month: string): string[] {
  let payments = BigInt(0);
  let receipts = BigInt(0);
  for (const item of workspace.previousTransactions) {
    if (item.type === "PAYMENT") payments += BigInt(item.amountYen);
    else receipts += BigInt(item.amountYen);
  }
  const unsettled = unsettledTransactions(workspace);
  const lines = [
    `${workspace.name}（${workspaceTypeLabels[workspace.type]}）`,
    `${month}の明細：${workspace.previousTransactions.length}件`,
    `収入：${formatYen(receipts)} / 支払い：${formatYen(payments)} / 収支（収入 − 支払い）：${formatCashflow(receipts - payments)}`,
    `現在の未精算共有明細：${unsettled.length}件`,
  ];
  if (workspace.previousTransactions.length === 0) lines.push("対象月の明細はありません。");
  if (workspace.type === "PERSONAL") {
    lines.push("個人用の家計のため、精算の対象外です。");
  } else if (workspace.members.length !== 2) {
    lines.push("精算額の計算には参加者が2人必要です。");
  } else if (unsettled.length === 0) {
    lines.push("未精算の共有明細はありません。");
  } else {
    const settlement = calculateSettlement(workspace.members, unsettled)!;
    lines.push(settlement.amountYen === 0
      ? "精算額は0円です。未精算の共有明細は残っています。"
      : `${settlement.payerName} → ${settlement.payeeName}：${formatYen(settlement.amountYen)}`);
  }
  return lines;
}

/** Render one recipient's already-authorized snapshot, without fetching or changing data. */
export function buildMonthlyReportEmail(report: MonthlyEmailReport, options: { appUrl: string }): MonthlyReportEmail {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(report.month)) throw new Error("月次メールの対象月が不正です。");
  const url = new URL(options.appUrl);
  if (!["https:", "http:"].includes(url.protocol)) throw new Error("CakeのURLが不正です。");
  const appUrl = `${url.origin}/`;
  const title = `Cake ${report.month} 月次レポート`;
  const introduction = [
    `対象月：${report.month}（日本時間）`,
    `生成日時：${formatJstDateTime(report.generatedAt)}（日本時間）`,
    "月次収支は対象月の全明細、精算状況は生成時点の全期間の未精算共有明細が対象です。",
  ];
  const sections = report.workspaces.map((workspace) => workspaceLines(workspace, report.month));
  if (sections.length === 0) sections.push(["現在参照できる家計はありません。"]);
  const footer = [
    "添付CSV：対象月の全明細と、生成時点の全未精算共有明細をそれぞれ収録しています。",
    "配信停止はCakeの設定で「月次メール」を無効にしてください。",
  ];
  const text = [title, introduction.join("\n"), ...sections.map((lines) => lines.join("\n")), `Cakeを開く：${appUrl}`, footer.join("\n")].join("\n\n");
  const paragraphs = (lines: string[]) => lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("\n");
  const html = `<!doctype html>\n<html lang="ja"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body>\n<h1>${escapeHtml(title)}</h1>\n${paragraphs(introduction)}\n${sections.map(([heading, ...lines]) => `<section><h2>${escapeHtml(heading)}</h2>\n${paragraphs(lines)}</section>`).join("\n")}\n<p><a href="${escapeHtml(appUrl)}">Cakeを開く</a></p>\n${paragraphs(footer)}\n</body></html>`;
  return {
    subject: `【Cake】${report.month}の月次レポート・現在の精算状況`,
    text, html,
    attachments: [
      { filename: `cake-${report.month}-transactions.csv`, content: transactionCsv(report, false) },
      { filename: `cake-${report.month}-current-unsettled.csv`, content: transactionCsv(report, true) },
    ],
  };
}
