import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { neonConfig } from "@neondatabase/serverless";
import { findRegisteredUser, findSessionUser, updateDisplayName, updateMonthlyEmailSettings, UserAccessError } from "../../lib/server/auth/user-access";
import { appHandlers } from "../../lib/server/handlers/app-handlers";
import { createAppService } from "../../lib/server/services/app-service";
import { createAppStore } from "../../lib/server/stores/app-store";
import { updateMonthlyEmailSettingsInputSchema } from "../../lib/shared/schemas/user-profile";
import type { AppUser } from "../../lib/shared/types";

const user: AppUser = { id: "a", email: "a@example.test", name: "A", imageUrl: null };

test("月次メールの入力は真偽値だけを受け付け、他人・送信先・開始月は指定できない", () => {
  const input = { action: "updateMonthlyEmailSettings", enabled: true };
  assert.deepEqual(updateMonthlyEmailSettingsInputSchema.parse(input), input);
  assert.equal(updateMonthlyEmailSettingsInputSchema.safeParse({ ...input, enabled: false }).success, true);
  for (const enabled of ["true", 1, null, undefined]) {
    assert.equal(updateMonthlyEmailSettingsInputSchema.safeParse({ ...input, enabled }).success, false);
  }
  for (const field of ["userId", "email", "workspaceId", "monthlyEmailStartMonth", "isEnabled", "isAdmin"]) {
    assert.equal(updateMonthlyEmailSettingsInputSchema.safeParse({ ...input, [field]: "b" }).success, false, field);
  }
});

test("実SQLは本人だけの通知設定を保存し、JST翌月開始・同じONの維持・停止を保証する", async t => {
  const memory = new PGlite();
  t.after(() => memory.close());
  // Exercise the actual additive migration against the account columns used by
  // authentication. Existing and newly inserted accounts must start opted out.
  await memory.exec(`CREATE TABLE app_users (
    id text PRIMARY KEY, email text UNIQUE NOT NULL, name text NOT NULL,
    image_url text, is_admin boolean NOT NULL DEFAULT false,
    is_enabled boolean NOT NULL DEFAULT true, updated_at timestamptz NOT NULL DEFAULT now()
  ); INSERT INTO app_users(id,email,name) VALUES ('a','a@example.test','A');`);
  await memory.exec(await readFile(new URL("../../db/migrations/028_monthly_email.sql", import.meta.url), "utf8"));
  await memory.exec("INSERT INTO app_users(id,email,name) VALUES ('b','b@example.test','B');");

  const previous = { url: process.env.DATABASE_URL, logging: process.env.DB_QUERY_LOG, fetch: neonConfig.fetchFunction };
  process.env.DATABASE_URL = "postgresql://fixture:fixture@mock.neon.tech/monthly_settings";
  process.env.DB_QUERY_LOG = "off";
  t.after(() => {
    neonConfig.fetchFunction = previous.fetch;
    if (previous.url === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous.url;
    if (previous.logging === undefined) delete process.env.DB_QUERY_LOG; else process.env.DB_QUERY_LOG = previous.logging;
  });
  let at = "2026-12-31T14:59:59.999Z";
  neonConfig.fetchFunction = async (_url: RequestInfo | URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { query: string; params: string[] };
    // Control only the database clock; execute the production UPDATE unchanged.
    const query = body.query.replace(/\bnow\(\)/g, `TIMESTAMPTZ '${at}'`);
    const result = await memory.query<Record<string, unknown>>(query, body.params);
    return Response.json({ fields: result.fields, rows: result.rows.map(row => result.fields.map(field => {
      const value = row[field.name];
      return value == null ? null : typeof value === "boolean" ? value ? "t" : "f" : String(value);
    })) });
  };
  const read = async (id = "a") => (await memory.query<{ enabled: boolean; start: string | null }>(
    "SELECT monthly_email_enabled AS enabled, monthly_email_start_month::text AS start FROM app_users WHERE id=$1", [id],
  )).rows[0];

  assert.deepEqual(await read(), { enabled: false, start: null });
  assert.deepEqual(await read("b"), { enabled: false, start: null });
  assert.equal((await findSessionUser(user.id, user.email))?.monthlyEmailEnabled, false);
  assert.equal("monthlyEmailEnabled" in (await findRegisteredUser(user.email))!, false,
    "管理・他人の情報に使う共通ユーザーDTOには通知設定を含めない");

  const handlers = appHandlers({ currentUser: async () => user, ...createAppService(createAppStore()) });
  const post = (body: unknown) => handlers.POST(new Request("https://cake.example/api/app", { method: "POST", body: JSON.stringify(body) }));
  const enabled = await post({ action: "updateMonthlyEmailSettings", enabled: true });
  assert.equal(enabled.status, 200);
  assert.deepEqual(await enabled.json(), { ok: true, user: { ...user, isAdmin: false, monthlyEmailEnabled: true } });
  assert.deepEqual(await read(), { enabled: true, start: "2027-01-01" });
  assert.deepEqual(await read("b"), { enabled: false, start: null });

  at = "2027-01-31T15:00:00.000Z";
  await updateMonthlyEmailSettings(user, true);
  assert.deepEqual(await read(), { enabled: true, start: "2027-01-01" }, "同じONの再送で開始月を先送りしない");
  assert.equal((await findSessionUser(user.id, user.email))?.monthlyEmailEnabled, true);
  assert.equal((await updateDisplayName(user, "新しい名前")).monthlyEmailEnabled, true);
  assert.deepEqual(await read(), { enabled: true, start: "2027-01-01" }, "プロフィール保存で通知設定を変更しない");

  await updateMonthlyEmailSettings(user, false);
  assert.deepEqual(await read(), { enabled: false, start: null });
  // At UTC Jan 31 15:00 it is already February 1 in Japan: resume in March.
  await updateMonthlyEmailSettings(user, true);
  assert.deepEqual(await read(), { enabled: true, start: "2027-03-01" });

  for (const field of ["userId", "email", "monthlyEmailStartMonth"]) {
    const denied = await post({ action: "updateMonthlyEmailSettings", enabled: false, [field]: "b" });
    assert.equal(denied.status, 400);
    assert.deepEqual(await read(), { enabled: true, start: "2027-03-01" });
  }
  await assert.rejects(updateMonthlyEmailSettings({ ...user, email: "b@example.test" }, false),
    error => error instanceof UserAccessError && error.status === 401);
  await memory.exec("UPDATE app_users SET is_enabled=false WHERE id='a'");
  const stopped = await post({ action: "updateMonthlyEmailSettings", enabled: false });
  assert.equal(stopped.status, 401);
  assert.deepEqual(await read(), { enabled: true, start: "2027-03-01" });
  assert.equal(await findSessionUser(user.id, user.email), null);
});
