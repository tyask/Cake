import { monthlyEmailHandlers } from "@/lib/server/handlers/monthly-email-handlers";
import { sendGmailMonthlyEmail } from "@/lib/server/monthly-email/gmail";
import { createMonthlyEmailService } from "@/lib/server/services/monthly-email";
import { createMonthlyEmailStore } from "@/lib/server/stores/monthly-email-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const service = createMonthlyEmailService(createMonthlyEmailStore(), {
  send: message => sendGmailMonthlyEmail(message),
  appUrl: () => process.env.MAIL_APP_URL ?? "",
});
export const { GET, POST } = monthlyEmailHandlers({ run: service.run, environment: () => process.env });
