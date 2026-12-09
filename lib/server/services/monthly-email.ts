import { randomUUID } from "node:crypto";
import { z } from "zod";
import { addMonths, jstToday } from "../../shared/recurring-payment-calendar";
import { buildMonthlyReportEmail } from "../monthly-email/report";
import { GmailMonthlyEmailError } from "../monthly-email/gmail";
import type { MonthlyEmailReport } from "../monthly-email/types";

export const deliveryMonthSchema = z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/);
export const monthlyEmailRetrySchema = z.strictObject({
  deliveryMonth: deliveryMonthSchema,
  userId: z.string().min(1).max(300),
});
export type MonthlyEmailRetry = z.infer<typeof monthlyEmailRetrySchema>;
export type MonthlyEmailCandidate = { userId: string };
export type MonthlyEmailClaim = { userId: string; deliveryMonth: string; claimId: string };
export type MonthlyEmailOutcome = "SENT" | "FAILED" | "UNKNOWN" | "SKIPPED";
export interface MonthlyEmailStore {
  recoverStale(now: Date): Promise<void>;
  candidates(deliveryMonth: string, retryUserId?: string): Promise<MonthlyEmailCandidate[]>;
  claim(claim: MonthlyEmailClaim, now: Date, retry: boolean): Promise<boolean>;
  report(claim: MonthlyEmailClaim, now: Date): Promise<{ to: string; report: MonthlyEmailReport } | null>;
  beginDispatch(claim: MonthlyEmailClaim, workspaceIds: string[], now: Date): Promise<boolean>;
  finish(claim: MonthlyEmailClaim, outcome: MonthlyEmailOutcome, now: Date,
    details?: { errorCode?: string; retryable?: boolean; messageId?: string }): Promise<void>;
}
type Message = ReturnType<typeof buildMonthlyReportEmail> & { to: string };
type Dependencies = {
  send: (message: Message) => Promise<{ messageId: string }>;
  appUrl: () => string;
};

/** The first Japanese calendar day at/after 10:00; the host timezone is irrelevant. */
export function monthlyEmailDue(now: Date): boolean {
  const today = jstToday(now);
  return today.endsWith("-01") && now >= new Date(`${today}T10:00:00+09:00`);
}

export function createMonthlyEmailService(store: MonthlyEmailStore, dependencies: Dependencies) {
  return {
    async run({ now = new Date(), retry }: { now?: Date; retry?: MonthlyEmailRetry } = {}) {
      const result = { sent: 0, failed: 0, unknown: 0, skipped: 0 };
      if (!retry && !monthlyEmailDue(now)) return result;
      if (retry) monthlyEmailRetrySchema.parse(retry);
      const deliveryMonth = retry?.deliveryMonth ?? jstToday(now).slice(0, 7);
      if (deliveryMonth > jstToday(now).slice(0, 7)) throw new Error("将来の配信月は再実行できません。");
      await store.recoverStale(now);
      const candidates = await store.candidates(deliveryMonth, retry?.userId);
      for (const candidate of candidates) {
        const claim = { userId: candidate.userId, deliveryMonth, claimId: randomUUID() };
        let claimed = false;
        let dispatching = false;
        let stage: "database" | "report" | "send" = "database";
        try {
          claimed = await store.claim(claim, now, Boolean(retry));
          if (!claimed) { result.skipped++; continue; }
          const data = await store.report(claim, now);
          if (!data) {
            await store.finish(claim, "SKIPPED", now);
            result.skipped++;
            continue;
          }
          stage = "report";
          const message = { ...buildMonthlyReportEmail(data.report, { appUrl: dependencies.appUrl() }), to: data.to };
          stage = "database";
          if (!await store.beginDispatch(claim, data.report.workspaces.map(workspace => workspace.id), now)) {
            await store.finish(claim, "SKIPPED", now);
            result.skipped++;
            continue;
          }
          dispatching = true;
          stage = "send";
          const { messageId } = await dependencies.send(message);
          // If this commit fails, DISPATCHING remains and stale recovery marks UNKNOWN.
          await store.finish(claim, "SENT", new Date(Math.max(now.getTime(), Date.now())), { messageId });
          result.sent++;
        } catch (error) {
          const transportError = error instanceof GmailMonthlyEmailError ? error : null;
          const unknown = transportError ? transportError.outcome === "unknown" : dispatching;
          const errorCode = transportError?.code ?? (unknown ? "SEND_RESULT_UNKNOWN" : stage === "report" ? "REPORT_INVALID" : "DATABASE_UNAVAILABLE");
          if (unknown) result.unknown++; else result.failed++;
          if (claimed) {
            try {
              await store.finish(claim, unknown ? "UNKNOWN" : "FAILED", now, {
                errorCode, retryable: !unknown && (transportError?.retryable ?? true),
              });
            } catch { /* An active claim is conservatively recovered by the next run. */ }
          }
          // Never print error.message, recipient addresses, report contents, or credentials.
          console.error(JSON.stringify({ event: "monthly_email.failed", outcome: unknown ? "UNKNOWN" : "FAILED", errorCode }));
        }
      }
      return result;
    },
  };
}

export function previousReportMonth(deliveryMonth: string): string {
  deliveryMonthSchema.parse(deliveryMonth);
  return addMonths(`${deliveryMonth}-01`, -1).slice(0, 7);
}
