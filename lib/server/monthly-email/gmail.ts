import { randomUUID } from "node:crypto";
import { z } from "zod";

export type GmailMonthlyEmailMessage = {
  to: string;
  subject: string;
  text: string;
  html: string;
  attachments: { filename: string; content: string }[];
};

export type GmailMonthlyEmailErrorCode =
  | "MAIL_ENVIRONMENT_BLOCKED" | "MAIL_CONFIGURATION_INVALID" | "MAIL_MESSAGE_INVALID" | "MAIL_MESSAGE_TOO_LARGE"
  | "MAIL_AUTHENTICATION_FAILED" | "MAIL_AUTHENTICATION_UNAVAILABLE" | "MAIL_SEND_REJECTED" | "MAIL_SEND_UNKNOWN";

/** Only safe, fixed diagnostics cross the transport boundary; provider errors/bodies never do. */
export class GmailMonthlyEmailError extends Error {
  constructor(
    public readonly code: GmailMonthlyEmailErrorCode,
    public readonly outcome: "not_sent" | "unknown",
    public readonly retryable: boolean,
  ) {
    super(outcome === "unknown" ? "メールの送信結果を確認できません。" : "メールを送信できませんでした。");
    this.name = "GmailMonthlyEmailError";
  }
}

type Environment = Readonly<Record<string, string | undefined>>;
type Options = { environment?: Environment; fetch?: typeof fetch; timeoutMs?: number };
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const sendEndpoint = "https://gmail.googleapis.com/gmail/v1/users/";
const maxMimeBytes = 25 * 1024 * 1024;
const maxResponseBytes = 32 * 1024;
const noHeaderControls = /^[^\u0000-\u001f\u007f]+$/;
const mailboxSchema = z.email().max(254);
const messageSchema = z.object({
  to: mailboxSchema,
  subject: z.string().min(1).max(1000).regex(noHeaderControls),
  text: z.string(),
  html: z.string(),
  attachments: z.array(z.object({
    filename: z.string().min(1).regex(noHeaderControls)
      .refine(value => value.isWellFormed() && Buffer.byteLength(value, "utf8") <= 180),
    content: z.string(),
  }).strict()),
}).strict();

function encodedHeader(value: string): string {
  // RFC 2047 encoded words must be <=75 ASCII characters and must not split a UTF-8 code point.
  const words: string[] = [];
  let part = "";
  for (const character of value) {
    if (Buffer.byteLength(part + character, "utf8") > 45) {
      words.push(`=?UTF-8?B?${Buffer.from(part).toString("base64")}?=`);
      part = "";
    }
    part += character;
  }
  if (part) words.push(`=?UTF-8?B?${Buffer.from(part).toString("base64")}?=`);
  return words.join("\r\n ");
}

function base64Lines(value: string): string {
  return Buffer.from(value, "utf8").toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "";
}

function mimeMessage(message: GmailMonthlyEmailMessage, sender: string): string {
  const contentBytes = [message.text, message.html, ...message.attachments.map(item => item.content)]
    .reduce((total, value) => total + Buffer.byteLength(value, "utf8"), 0);
  if (contentBytes > maxMimeBytes) throw new GmailMonthlyEmailError("MAIL_MESSAGE_TOO_LARGE", "not_sent", false);
  const mixed = `cake-mixed-${randomUUID()}`;
  const alternative = `cake-alternative-${randomUUID()}`;
  const lines = [
    `From: ${encodedHeader("Cake 月次レポート")} <${sender}>`,
    `To: <${message.to}>`,
    `Subject: ${encodedHeader(message.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomUUID()}@${sender.split("@")[1]}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    "",
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${alternative}"`,
    "",
  ];
  for (const [type, body] of [["plain", message.text], ["html", message.html]]) {
    lines.push(`--${alternative}`, `Content-Type: text/${type}; charset=UTF-8`, "Content-Transfer-Encoding: base64", "", base64Lines(body));
  }
  lines.push(`--${alternative}--`);
  for (const attachment of message.attachments) {
    const filename = encodeURIComponent(attachment.filename).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    lines.push(
      `--${mixed}`, "Content-Type: text/csv; charset=UTF-8", "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="transactions.csv"; filename*=UTF-8''${filename}`,
      "", base64Lines(attachment.content),
    );
  }
  lines.push(`--${mixed}--`, "");
  const mime = lines.join("\r\n");
  if (Buffer.byteLength(mime, "utf8") > maxMimeBytes) throw new GmailMonthlyEmailError("MAIL_MESSAGE_TOO_LARGE", "not_sent", false);
  return Buffer.from(mime, "utf8").toString("base64url");
}

async function boundedJson(response: Response): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (!response.body || (length !== null && (!/^\d+$/.test(length) || Number(length) > maxResponseBytes))) throw new Error("invalid_response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxResponseBytes) { await reader.cancel(); throw new Error("invalid_response"); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Refresh the server sender's grant, then dispatch exactly one Gmail API request. No automatic retries. */
export async function sendGmailMonthlyEmail(message: GmailMonthlyEmailMessage, options: Options = {}): Promise<{ messageId: string }> {
  const environment = options.environment ?? process.env;
  // Inspect the mode before touching sender credentials or preparing financial content.
  if (environment.VERCEL_ENV !== "production" || environment.AUTH_MODE === "test"
    || environment.NODE_ENV === "test" || environment.NODE_ENV === "development") {
    throw new GmailMonthlyEmailError("MAIL_ENVIRONMENT_BLOCKED", "not_sent", false);
  }
  const clientId = environment.MAIL_GMAIL_CLIENT_ID?.trim();
  const clientSecret = environment.MAIL_GMAIL_CLIENT_SECRET?.trim();
  const refreshToken = environment.MAIL_GMAIL_REFRESH_TOKEN?.trim();
  const sender = environment.MAIL_GMAIL_SENDER?.trim();
  if (!clientId || !clientSecret || !refreshToken || !sender || !mailboxSchema.safeParse(sender).success) {
    throw new GmailMonthlyEmailError("MAIL_CONFIGURATION_INVALID", "not_sent", true);
  }
  const parsed = messageSchema.safeParse(message);
  if (!parsed.success) throw new GmailMonthlyEmailError("MAIL_MESSAGE_INVALID", "not_sent", false);
  const raw = mimeMessage(parsed.data, sender);
  const request = options.fetch ?? fetch;
  let accessToken: string;
  try {
    const response = await request(tokenEndpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }),
    });
    if (!response.ok) {
      const unavailable = response.status === 429 || response.status >= 500;
      throw new GmailMonthlyEmailError(unavailable ? "MAIL_AUTHENTICATION_UNAVAILABLE" : "MAIL_AUTHENTICATION_FAILED", "not_sent", true);
    }
    const token = z.object({ access_token: z.string().min(1).max(8192).regex(/^[a-zA-Z0-9\-._~+/]+=*$/) }).parse(await boundedJson(response));
    accessToken = token.access_token;
  } catch (error) {
    if (error instanceof GmailMonthlyEmailError) throw error;
    throw new GmailMonthlyEmailError("MAIL_AUTHENTICATION_UNAVAILABLE", "not_sent", true);
  }
  try {
    // Address the configured mailbox so Gmail checks the grant belongs to that sender.
    const response = await request(`${sendEndpoint}${encodeURIComponent(sender)}/messages/send`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ raw }),
    });
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500) {
        throw new GmailMonthlyEmailError("MAIL_SEND_REJECTED", "not_sent", true);
      }
      throw new GmailMonthlyEmailError("MAIL_SEND_UNKNOWN", "unknown", false);
    }
    const sent = z.object({ id: z.string().min(1).max(256).regex(/^[a-zA-Z0-9_-]+$/) }).parse(await boundedJson(response));
    return { messageId: sent.id };
  } catch (error) {
    if (error instanceof GmailMonthlyEmailError) throw error;
    // Once dispatch starts, a missing/invalid response cannot prove the message wasn't sent.
    throw new GmailMonthlyEmailError("MAIL_SEND_UNKNOWN", "unknown", false);
  }
}
