import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { monthlyEmailRetrySchema } from "../../lib/server/services/monthly-email";

/** Trigger only the protected server's safe, previously-unsent retry path. */
export async function retryMonthlyEmail(args: string[], environment: Readonly<Record<string, string | undefined>> = process.env,
  request: typeof fetch = fetch) {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index], value = args[index + 1];
    if (!["--month", "--user-id"].includes(key) || options.has(key) || !value || value.startsWith("--")) {
      throw new Error("--month YYYY-MM --user-id <利用者ID> を指定してください。");
    }
    options.set(key, value);
  }
  const parsed = monthlyEmailRetrySchema.safeParse({ deliveryMonth: options.get("--month"), userId: options.get("--user-id") });
  if (!parsed.success) throw new Error("配信月と利用者IDを確認してください。");
  const secret = environment.CRON_SECRET?.trim();
  let url: URL;
  try { url = new URL(environment.MAIL_APP_URL ?? ""); } catch { throw new Error("MAIL_APP_URLの本番URLを設定してください。"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" || !secret) {
    throw new Error("MAIL_APP_URLの本番URLとCRON_SECRETを設定してください。");
  }
  const response = await request(new URL("/api/cron/monthly-email", url), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(300_000),
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify(parsed.data),
  });
  if (!response.ok) throw new Error(`再実行を完了できませんでした（HTTP ${response.status}）。送信履歴を確認してください。`);
  const body = await response.json() as Record<string, unknown>;
  const counts = Object.fromEntries(["sent", "failed", "unknown", "skipped"].map(key => [key, body[key]]));
  if (Object.values(counts).some(value => !Number.isSafeInteger(value) || Number(value) < 0)) throw new Error("再実行結果を確認できませんでした。");
  return counts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  retryMonthlyEmail(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(() => {
    console.error("月次メールの再実行に失敗しました。引数・本番設定・送信履歴を確認してください。");
    process.exitCode = 1;
  });
}
