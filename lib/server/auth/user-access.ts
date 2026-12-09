import { randomUUID } from "node:crypto";
import { z } from "zod";
import { db } from "../database/db";
import { isTestAuthEnabled } from "./auth-mode";
import { QA_TEST_USERS } from "../../shared/test-users";
import { activeTestUsers, canUseAdministratorRole, isKnownTestIdentity } from "./test-fixture-context";
import { profileNameSchema, updateMonthlyEmailSettingsInputSchema } from "../../shared/schemas/user-profile";
import type { AppUser, RegisteredUser } from "../../shared/types";
import { UserAccessError } from "../errors";
export { UserAccessError } from "../errors";

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return z.email().safeParse(email).success ? email : null;
}

export const isTestIdentity = isKnownTestIdentity;

function registeredUser(row: Record<string, unknown>): RegisteredUser {
  return {
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    imageUrl: row.image_url == null ? null : String(row.image_url),
    isAdmin: row.is_admin === true,
    isEnabled: row.is_enabled === true,
  };
}

export async function findRegisteredUser(email: unknown): Promise<RegisteredUser | null> {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  const rows = await db()`SELECT * FROM app_users WHERE email = ${normalized} LIMIT 1`;
  return rows[0] ? registeredUser(rows[0]) : null;
}

export async function findSessionUser(id: string, email: string): Promise<RegisteredUser | null> {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  const rows = await db()`
    SELECT * FROM app_users
    WHERE id = ${id} AND email = ${normalized} AND is_enabled = true
    LIMIT 1
  `;
  return rows[0] ? {
    ...registeredUser(rows[0]), monthlyEmailEnabled: rows[0].monthly_email_enabled === true,
  } : null;
}

export async function updateRegisteredProfile(user: AppUser): Promise<boolean> {
  const email = normalizeEmail(user.email);
  if (!email) return false;
  const rows = await db()`
    UPDATE app_users SET image_url = ${user.imageUrl}, updated_at = now()
    WHERE id = ${user.id} AND email = ${email} AND is_enabled = true
    RETURNING id
  `;
  return rows.length === 1;
}

export async function updateDisplayName(user: AppUser, name: string): Promise<AppUser> {
  const nextName = profileNameSchema.parse(name);
  const email = normalizeEmail(user.email);
  if (!email) throw new UserAccessError("ユーザー情報を確認できません。", 401);
  const rows = await db()`
    UPDATE app_users SET name = ${nextName}, updated_at = now()
    WHERE id = ${user.id} AND email = ${email} AND is_enabled = true
    RETURNING *
  `;
  if (!rows[0]) throw new UserAccessError("ユーザー情報を確認できません。", 401);
  const saved = registeredUser(rows[0]);
  return {
    id: saved.id, email: saved.email, name: saved.name, imageUrl: saved.imageUrl,
    isAdmin: canUseAdministratorRole(saved), monthlyEmailEnabled: rows[0].monthly_email_enabled === true,
  };
}

export async function updateMonthlyEmailSettings(user: AppUser, enabled: boolean): Promise<AppUser> {
  updateMonthlyEmailSettingsInputSchema.parse({ action: "updateMonthlyEmailSettings", enabled });
  const email = normalizeEmail(user.email);
  if (!email) throw new UserAccessError("ユーザー情報を確認できません。", 401);
  const rows = await db()`
    UPDATE app_users SET
      monthly_email_start_month = CASE
        WHEN NOT ${enabled}::boolean THEN NULL
        WHEN monthly_email_enabled THEN monthly_email_start_month
        ELSE (date_trunc('month', now() AT TIME ZONE 'Asia/Tokyo') + INTERVAL '1 month')::date
      END,
      monthly_email_enabled = ${enabled}, updated_at = now()
    WHERE id = ${user.id} AND email = ${email} AND is_enabled = true
    RETURNING *
  `;
  if (!rows[0]) throw new UserAccessError("ユーザー情報を確認できません。", 401);
  const saved = registeredUser(rows[0]);
  return {
    id: saved.id, email: saved.email, name: saved.name, imageUrl: saved.imageUrl,
    isAdmin: canUseAdministratorRole(saved), monthlyEmailEnabled: rows[0].monthly_email_enabled === true,
  };
}

export async function ensureTestUser(user: AppUser): Promise<boolean> {
  if (!isTestAuthEnabled()) return false;
  let users;
  try { users = activeTestUsers(); } catch { return false; }
  const email = normalizeEmail(user.email);
  const expected = users.find((fixture) => fixture.id === user.id && fixture.email === email);
  if (!expected) return false;
  if (users === QA_TEST_USERS) {
    // QA users are seeded once. Login must never repair permissions or re-enable them.
    const rows = await db()`
      SELECT id FROM app_users
      WHERE id = ${expected.id} AND email = ${expected.email}
        AND is_enabled = true AND is_admin = ${"isAdmin" in expected && expected.isAdmin}
      LIMIT 1
    `;
    return rows.length === 1;
  }
  const rows = await db()`
    INSERT INTO app_users (id, email, name, image_url, is_admin, is_enabled)
    VALUES (${user.id}, ${user.email}, ${user.name}, NULL, false, true)
    ON CONFLICT (id) DO UPDATE SET
      is_admin = false, is_enabled = true, updated_at = now()
    WHERE app_users.email = EXCLUDED.email
    RETURNING id
  `;
  return rows.length === 1;
}

// Read the role again for management requests; a session never grants administrator privileges.
export async function requireAdministrator(user: AppUser): Promise<RegisteredUser> {
  const current = await findSessionUser(user.id, user.email);
  if (!current || !canUseAdministratorRole(current)) {
    throw new UserAccessError("利用者を管理する権限がありません。", 403);
  }
  return current;
}

export async function listRegisteredUsers(actor: AppUser): Promise<RegisteredUser[]> {
  const current = await requireAdministrator(actor);
  const includeQaFixtures = isTestIdentity(current);
  const rows = await db()`
    SELECT * FROM app_users
    WHERE EXISTS (
      SELECT 1 FROM app_users administrator
      WHERE administrator.id = ${actor.id} AND administrator.email = ${actor.email}
        AND administrator.is_admin = true AND administrator.is_enabled = true
    ) AND (${includeQaFixtures} OR NOT ((id = 'test-user-a' AND email = 'test-a@cake.local')
      OR (id = 'test-user-b' AND email = 'test-b@cake.local')))
    ORDER BY is_admin DESC, is_enabled DESC, created_at ASC
  `;
  return rows.map(registeredUser);
}

export async function registerUser(actor: AppUser, email: string, name?: string): Promise<void> {
  await requireAdministrator(actor);
  const sql = db();
  const rows = await sql`
    INSERT INTO app_users (id, email, name, is_admin, is_enabled)
    SELECT ${randomUUID()}, ${email}, ${name || email}, false, true
    FROM app_users administrator
    WHERE administrator.id = ${actor.id} AND administrator.email = ${actor.email}
      AND administrator.is_admin = true AND administrator.is_enabled = true
    ON CONFLICT (email) DO UPDATE SET
      is_enabled = true, name = COALESCE(${name ?? null}, app_users.name), updated_at = now()
    WHERE app_users.is_admin = false AND app_users.is_enabled = false
    RETURNING id
  `;
  if (!rows[0]) throw new UserAccessError("すでに登録されているか、登録する権限がありません。", 409);
}

export async function disableUser(actor: AppUser, userId: string): Promise<void> {
  await requireAdministrator(actor);
  const rows = await db()`
    UPDATE app_users target SET is_enabled = false, updated_at = now()
    WHERE target.id = ${userId} AND target.is_admin = false AND target.is_enabled = true
      AND EXISTS (
        SELECT 1 FROM app_users administrator
        WHERE administrator.id = ${actor.id} AND administrator.email = ${actor.email}
          AND administrator.is_admin = true AND administrator.is_enabled = true
      )
    RETURNING target.id
  `;
  if (!rows[0]) throw new UserAccessError("この利用者を無効にすることはできません。", 409);
}
