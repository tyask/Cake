import assert from "node:assert/strict";
import test from "node:test";
import { GmailMonthlyEmailError, sendGmailMonthlyEmail, type GmailMonthlyEmailMessage } from "../../lib/server/monthly-email/gmail";

const environment = {
  VERCEL_ENV: "production", AUTH_MODE: "google", NODE_ENV: "production",
  MAIL_GMAIL_CLIENT_ID: "sender-client", MAIL_GMAIL_CLIENT_SECRET: "secret-client",
  MAIL_GMAIL_REFRESH_TOKEN: "secret-refresh", MAIL_GMAIL_SENDER: "sender@gmail.com",
};
const message: GmailMonthlyEmailMessage = {
  to: "recipient@example.com", subject: "【Cake】2026年11月の明細と現在の未精算",
  text: "前月の支出: 12,345円\n現在の未精算: Aさん → Bさん 500円",
  html: "<p>前月の支出: 12,345円</p><p>Aさん → Bさん 500円</p>",
  attachments: [{ filename: "2026年11月の明細.csv", content: "\ufeff日付,店舗,金額\r\n2026-11-30,お店,12345\r\n" }],
};

async function expectFailure(
  action: () => Promise<unknown>, code: string, outcome: "not_sent" | "unknown", retryable: boolean,
) {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof GmailMonthlyEmailError);
    assert.equal(error.code, code);
    assert.equal(error.outcome, outcome);
    assert.equal(error.retryable, retryable);
    assert.doesNotMatch(`${error.message} ${error.stack} ${JSON.stringify(error)}`, /secret-|provider-detail|12,345|recipient@example/);
    assert.equal(error.cause, undefined);
    return true;
  });
}

test("Gmail送信は送信者専用grantを更新し、UTF-8の本文とCSVを単一宛先のMIMEで1回送る", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const result = await sendGmailMonthlyEmail(message, {
    environment,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return Response.json(calls.length === 1 ? { access_token: "secret-access" } : { id: "18ccde90", threadId: "18ccde90" });
    },
  });
  assert.deepEqual(result, { messageId: "18ccde90" });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://oauth2.googleapis.com/token");
  assert.deepEqual(Object.fromEntries(calls[0].init.body as URLSearchParams), {
    client_id: "sender-client", client_secret: "secret-client", refresh_token: "secret-refresh", grant_type: "refresh_token",
  });
  assert.equal(calls[1].url, "https://gmail.googleapis.com/gmail/v1/users/sender%40gmail.com/messages/send");
  assert.equal((calls[1].init.headers as Record<string, string>).Authorization, "Bearer secret-access");
  for (const call of calls) {
    assert.equal(call.init.redirect, "error");
    assert.equal(call.init.method, "POST");
    assert.ok(call.init.signal instanceof AbortSignal);
  }
  const body = JSON.parse(calls[1].init.body as string);
  assert.deepEqual(Object.keys(body), ["raw"]);
  assert.match(body.raw, /^[a-zA-Z0-9_-]+$/);
  const mime = Buffer.from(body.raw, "base64url").toString("utf8");
  assert.match(mime, /^[\u0000-\u007f]*$/);
  assert.doesNotMatch(mime.replaceAll("\r\n", ""), /[\r\n]/);
  const headers = mime.split("\r\n\r\n")[0].replaceAll("\r\n ", " ");
  assert.match(headers, /To: <recipient@example\.com>/);
  assert.doesNotMatch(headers, /(?:^|\r\n)(?:Cc|Bcc):/i);
  const decodeWords = (header: string) => [...header.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
    .map(item => Buffer.from(item[1], "base64").toString("utf8")).join("");
  assert.equal(decodeWords(headers.match(/Subject: (.*)/)![1]), message.subject);
  assert.equal(decodeWords(headers.match(/From: (.*)/)![1]), "Cake 月次レポート");
  assert.match(headers, /From: .* <sender@gmail\.com>/);
  const encodedParts = [...mime.matchAll(/Content-Transfer-Encoding: base64\r\n(?:Content-Disposition: [^\r]+\r\n)?\r\n([a-zA-Z0-9+/=\r\n]*?)\r\n--/g)]
    .map(part => Buffer.from(part[1].replaceAll("\r\n", ""), "base64").toString("utf8"));
  assert.deepEqual(encodedParts, [message.text, message.html, message.attachments[0].content]);
  assert.match(mime, /filename\*=UTF-8''2026%E5%B9%B411%E6%9C%88%E3%81%AE%E6%98%8E%E7%B4%B0\.csv/);
  assert.ok(mime.split("\r\n").every(line => line.length < 998));
});

test("Preview・開発・test認証は秘密値にも触れず外部通信を拒否する", async () => {
  for (const mode of [
    { VERCEL_ENV: "preview", AUTH_MODE: "google" },
    { VERCEL_ENV: "development", AUTH_MODE: "google" },
    { AUTH_MODE: "google" },
    { VERCEL_ENV: "production", AUTH_MODE: "test" },
    { VERCEL_ENV: "production", AUTH_MODE: "google", NODE_ENV: "test" },
    { VERCEL_ENV: "production", AUTH_MODE: "google", NODE_ENV: "development" },
  ]) {
    const safeEnvironment = new Proxy(mode, { get(target, key) {
      assert.doesNotMatch(String(key), /^MAIL_/);
      return Reflect.get(target, key);
    } });
    await expectFailure(() => sendGmailMonthlyEmail(message, {
      environment: safeEnvironment, fetch: async () => { throw new Error("external_request_forbidden"); },
    }), "MAIL_ENVIRONMENT_BLOCKED", "not_sent", false);
  }
});

test("送信元設定不足・不正と宛先/件名/添付名のheader injectionは外部通信前に拒否する", async () => {
  let calls = 0;
  const forbiddenFetch: typeof fetch = async () => { calls++; return Response.json({}); };
  for (const changed of [
    { MAIL_GMAIL_CLIENT_ID: "" }, { MAIL_GMAIL_CLIENT_SECRET: undefined }, { MAIL_GMAIL_REFRESH_TOKEN: " " },
    { MAIL_GMAIL_SENDER: "sender@gmail.com\r\nBcc: victim@example.com" },
    { MAIL_GMAIL_SENDER: "Cake <sender@gmail.com>" },
  ]) {
    await expectFailure(() => sendGmailMonthlyEmail(message, { environment: { ...environment, ...changed }, fetch: forbiddenFetch }),
      "MAIL_CONFIGURATION_INVALID", "not_sent", true);
  }
  for (const changed of [
    { to: "a@example.com,b@example.com" }, { to: "a@example.com\r\nBcc: victim@example.com" },
    { subject: "月次\r\nBcc: victim@example.com" },
    { attachments: [{ filename: "details.csv\r\nBcc: victim@example.com", content: "CSV" }] },
    { attachments: [{ filename: "details\ud800.csv", content: "CSV" }] },
  ]) {
    await expectFailure(() => sendGmailMonthlyEmail({ ...message, ...changed }, { environment, fetch: forbiddenFetch }),
      "MAIL_MESSAGE_INVALID", "not_sent", false);
  }
  assert.equal(calls, 0);
});

test("長い日本語件名・引用符付き添付名・MIME境界風の本文をheaderとして解釈させない", async () => {
  const dangerousContent = "\r\n--cake-mixed-boundary\r\nBcc: victim@example.com\r\nこんにちは";
  let mime = "";
  await sendGmailMonthlyEmail({
    ...message, subject: "日本語の長い件名".repeat(40), text: dangerousContent,
    attachments: [{ filename: "明細\";x='?.csv", content: dangerousContent }],
  }, { environment, fetch: async (url, init) => {
    if (String(url).includes("oauth2")) return Response.json({ access_token: "token" });
    mime = Buffer.from(JSON.parse(init!.body as string).raw, "base64url").toString("utf8");
    return Response.json({ id: "123abc" });
  } });
  assert.doesNotMatch(mime, /Bcc: victim|--cake-mixed-boundary/);
  assert.match(mime, /%22%3Bx%3D%27%3F\.csv/);
  for (const word of mime.match(/=\?UTF-8\?B\?[^?]+\?=/g) ?? []) assert.ok(word.length <= 75);
  assert.ok(mime.split("\r\n").every(line => line.length < 998));
});

test("添付込みMIMEの上限を超える場合は認証APIの前に送信を止める", async () => {
  let calls = 0;
  await expectFailure(() => sendGmailMonthlyEmail({ ...message,
    attachments: [{ filename: "all.csv", content: "x".repeat(20 * 1024 * 1024) }],
  }, { environment, fetch: async () => { calls++; return Response.json({}); } }), "MAIL_MESSAGE_TOO_LARGE", "not_sent", false);
  assert.equal(calls, 0);
});

test("OAuth失敗は未送信として分類し、設定修正後の手動再試行を許可する", async () => {
  for (const status of [400, 401, 403, 429, 500, 503]) {
    let calls = 0;
    const unavailable = status === 429 || status >= 500;
    await expectFailure(() => sendGmailMonthlyEmail(message, { environment, fetch: async () => {
      calls++; return Response.json({ error: "provider-detail secret-refresh" }, { status });
    } }), unavailable ? "MAIL_AUTHENTICATION_UNAVAILABLE" : "MAIL_AUTHENTICATION_FAILED", "not_sent", true);
    assert.equal(calls, 1);
  }
  for (const fakeFetch of [
    async () => { throw new Error("provider-detail secret-refresh"); },
    async () => new Response("secret-refresh invalid JSON"),
    async () => Response.json({ access_token: "x\r\nsecret-access" }),
    async () => Response.json({ access_token: "secret access" }),
    async () => Response.json({ no_token: "secret-refresh" }),
    async () => new Response("x".repeat(32 * 1024 + 1)),
  ] as typeof fetch[]) {
    await expectFailure(() => sendGmailMonthlyEmail(message, { environment, fetch: fakeFetch }),
      "MAIL_AUTHENTICATION_UNAVAILABLE", "not_sent", true);
  }
});

test("Gmail明示拒否は未送信、dispatch後の通信/5xx/不正応答は結果不明で再送を止める", async () => {
  for (const status of [400, 401, 403, 404, 413, 429, 500, 502, 503]) {
    let calls = 0;
    await expectFailure(() => sendGmailMonthlyEmail(message, { environment, fetch: async () => {
      calls++;
      return calls === 1 ? Response.json({ access_token: "secret-access" })
        : Response.json({ error: "provider-detail secret-access" }, { status });
    } }), status < 500 ? "MAIL_SEND_REJECTED" : "MAIL_SEND_UNKNOWN", status < 500 ? "not_sent" : "unknown", status < 500);
    assert.equal(calls, 2);
  }
  for (const failedSend of [
    async () => { throw new Error("provider-detail secret-access"); },
    async () => new Response("secret-access invalid JSON"),
    async () => Response.json({ id: "provider-detail secret-access" }),
    async () => Response.json({}),
    async () => new Response(null),
    async () => new Response("x".repeat(32 * 1024 + 1)),
    async () => new Response("{}", { headers: { "Content-Length": String(32 * 1024 + 1) } }),
  ] as typeof fetch[]) {
    let calls = 0;
    await expectFailure(() => sendGmailMonthlyEmail(message, { environment, fetch: async (url, init) => {
      calls++;
      return calls === 1 ? Response.json({ access_token: "secret-access" }) : failedSend(url, init);
    } }), "MAIL_SEND_UNKNOWN", "unknown", false);
    assert.equal(calls, 2);
  }
});

test("OAuthのtimeoutは未送信、Gmail dispatchのtimeoutは結果不明になり自動再試行しない", async () => {
  for (const afterAuthentication of [false, true]) {
    let calls = 0;
    const keeper = setTimeout(() => {}, 200);
    try {
      await expectFailure(() => sendGmailMonthlyEmail(message, { environment, timeoutMs: 5, fetch: async (_url, init) => {
        calls++;
        if (afterAuthentication && calls === 1) return Response.json({ access_token: "secret-access" });
        return new Promise((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new Error("provider-detail secret-access")), { once: true });
        });
      } }), afterAuthentication ? "MAIL_SEND_UNKNOWN" : "MAIL_AUTHENTICATION_UNAVAILABLE", afterAuthentication ? "unknown" : "not_sent", !afterAuthentication);
      assert.equal(calls, afterAuthentication ? 2 : 1);
    } finally { clearTimeout(keeper); }
  }
});
