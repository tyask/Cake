import { timingSafeEqual } from "node:crypto";
import { monthlyEmailRetrySchema } from "../services/monthly-email";
import type { createMonthlyEmailService } from "../services/monthly-email";

type Dependencies = {
  run: ReturnType<typeof createMonthlyEmailService>["run"];
  environment: () => Readonly<Record<string, string | undefined>>;
};
const headers = { "Cache-Control": "no-store" };
const response = (body: unknown, status = 200) => Response.json(body, { status, headers });

export function monthlyEmailHandlers({ run, environment }: Dependencies) {
  async function execute(request: Request, manual: boolean) {
    const env = environment();
    if (env.VERCEL_ENV !== "production" || env.AUTH_MODE === "test") return response({ error: "ページが見つかりません。" }, 404);
    const secret = env.CRON_SECRET?.trim();
    const expected = Buffer.from(`Bearer ${secret}`);
    const received = Buffer.from(request.headers.get("authorization") ?? "");
    if (!secret || expected.length !== received.length || !timingSafeEqual(expected, received)) {
      return response({ error: "認証に失敗しました。" }, 401);
    }
    if (new URL(request.url).searchParams.size) return response({ error: "入力内容を確認してください。" }, 400);
    let retry;
    if (manual) {
      if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        return response({ error: "JSON形式で指定してください。" }, 415);
      }
      try { retry = monthlyEmailRetrySchema.parse(await request.json()); }
      catch { return response({ error: "配信月と利用者を確認してください。" }, 400); }
    }
    try {
      const result = await run(retry ? { retry } : {});
      return response(result, result.failed || result.unknown ? 503 : 200);
    } catch {
      console.error(JSON.stringify({ event: "monthly_email.request_failed", errorCode: "RUN_UNAVAILABLE" }));
      return response({ error: "月次メールを処理できませんでした。" }, 503);
    }
  }
  return { GET: (request: Request) => execute(request, false), POST: (request: Request) => execute(request, true) };
}
