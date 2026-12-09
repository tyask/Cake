import { db } from "../database/db";
import { flattenCategories } from "../../shared/categories";
import { transactionRecord } from "../../shared/transaction-record";
import { previousReportMonth } from "../services/monthly-email";
import type { MonthlyEmailClaim, MonthlyEmailStore } from "../services/monthly-email";
import type { MonthlyEmailWorkspace } from "../monthly-email/types";
import type { Category } from "../../shared/types";

type Row = Record<string, unknown>;

export function createMonthlyEmailStore(connect: typeof db = db): MonthlyEmailStore {
  return {
    async recoverStale(now) {
      await connect()`UPDATE monthly_email_deliveries SET
        status = CASE WHEN status = 'PREPARING' THEN 'FAILED' ELSE 'UNKNOWN' END,
        error_code = CASE WHEN status = 'PREPARING' THEN 'PREPARATION_INTERRUPTED' ELSE 'SEND_RESULT_UNKNOWN' END,
        retryable = (status = 'PREPARING'), updated_at = ${now.toISOString()}::timestamptz
        WHERE status IN ('PREPARING', 'DISPATCHING')
          AND claimed_at < ${now.toISOString()}::timestamptz - interval '15 minutes'`;
    },
    async candidates(month, retryUserId) {
      const rows = await connect()`SELECT u.id FROM app_users u
        WHERE u.is_enabled AND u.monthly_email_enabled
          AND u.monthly_email_start_month <= ${`${month}-01`}::date
          AND (${retryUserId ?? null}::text IS NULL OR u.id = ${retryUserId ?? null})
        ORDER BY u.id`;
      return rows.map(row => ({ userId: String(row.id) }));
    },
    async claim(claim, now, retry) {
      const rows = await connect()`INSERT INTO monthly_email_deliveries
        (user_id, delivery_month, claim_id, status, claimed_at, updated_at)
        SELECT u.id, ${`${claim.deliveryMonth}-01`}::date, ${claim.claimId}::uuid, 'PREPARING',
          ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz
        FROM app_users u WHERE u.id = ${claim.userId} AND u.is_enabled AND u.monthly_email_enabled
          AND u.monthly_email_start_month <= ${`${claim.deliveryMonth}-01`}::date
          AND (NOT ${retry} OR EXISTS (SELECT 1 FROM monthly_email_deliveries d
            WHERE d.user_id = u.id AND d.delivery_month = ${`${claim.deliveryMonth}-01`}::date
              AND d.status = 'FAILED' AND d.retryable))
        ON CONFLICT (user_id, delivery_month) DO UPDATE SET
          claim_id = EXCLUDED.claim_id, status = 'PREPARING', attempts = monthly_email_deliveries.attempts + 1,
          retryable = false, error_code = NULL, provider_message_id = NULL,
          claimed_at = EXCLUDED.claimed_at, updated_at = EXCLUDED.updated_at
        WHERE ${retry} AND monthly_email_deliveries.status = 'FAILED' AND monthly_email_deliveries.retryable
        RETURNING claim_id`;
      return rows.length === 1;
    },
    async report(claim, now) {
      const month = previousReportMonth(claim.deliveryMonth);
      // Eligibility, all current memberships, and both datasets share one snapshot.
      const [row] = await connect()`WITH eligible AS MATERIALIZED (
        SELECT u.id, u.email FROM app_users u
        JOIN monthly_email_deliveries d ON d.user_id = u.id
        WHERE u.id = ${claim.userId} AND u.is_enabled AND u.monthly_email_enabled
          AND u.monthly_email_start_month <= ${`${claim.deliveryMonth}-01`}::date
          AND d.delivery_month = ${`${claim.deliveryMonth}-01`}::date
          AND d.claim_id = ${claim.claimId}::uuid AND d.status = 'PREPARING'
      ), authorized AS MATERIALIZED (
        SELECT w.id, w.name, w.type FROM workspaces w
        JOIN workspace_members mine ON mine.workspace_id = w.id
        JOIN eligible e ON e.id = mine.user_id
      ), bounds AS (
        SELECT ${`${month}-01`}::date::timestamp AT TIME ZONE INTERVAL '+09:00' AS start_at,
          (${`${month}-01`}::date + interval '1 month') AT TIME ZONE INTERVAL '+09:00' AS end_at
      )
      SELECT (SELECT email FROM eligible) AS email,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id', w.id, 'name', w.name, 'type', w.type,
          'members', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', m.user_id,
            'name', u.name, 'weight', m.weight) ORDER BY m.joined_at, m.user_id), '[]'::jsonb)
            FROM workspace_members m JOIN app_users u ON u.id = m.user_id WHERE m.workspace_id = w.id),
          'categories', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name,
            'parentId', c.parent_id, 'sortOrder', c.sort_order)), '[]'::jsonb)
            FROM categories c WHERE c.workspace_id = w.id AND c.archived_at IS NULL),
          'transactions', (SELECT COALESCE(jsonb_agg(to_jsonb(t) || jsonb_build_object('actor_name', u.name)
            ORDER BY t.occurred_at, t.created_at, t.id), '[]'::jsonb)
            FROM transactions t JOIN app_users u ON u.id = t.actor_user_id WHERE t.workspace_id = w.id
              AND ((t.occurred_at >= (SELECT start_at FROM bounds) AND t.occurred_at < (SELECT end_at FROM bounds))
                OR (t.expense_class = 'SHARED' AND t.settled_at IS NULL)))
        ) ORDER BY w.name, w.id) FROM authorized w), '[]'::jsonb) AS workspaces`;
      if (!row?.email) return null;
      const start = new Date(`${month}-01T00:00:00+09:00`).getTime();
      const end = new Date(`${claim.deliveryMonth}-01T00:00:00+09:00`).getTime();
      const workspaces: MonthlyEmailWorkspace[] = (row.workspaces as Row[]).map(raw => {
        const entries = (raw.transactions as Row[]).map(entry => transactionRecord(entry));
        return {
          id: String(raw.id), name: String(raw.name), type: raw.type as MonthlyEmailWorkspace["type"],
          members: raw.members as MonthlyEmailWorkspace["members"],
          categoryLabels: Object.fromEntries(flattenCategories(raw.categories as Category[]).map(item => [item.category.id, item.path])),
          previousTransactions: entries.filter(entry => {
            const instant = new Date(entry.occurredAt).getTime(); return instant >= start && instant < end;
          }),
          unsettledTransactions: entries.filter(entry => entry.expenseClass === "SHARED" && !entry.settledAt),
        };
      });
      return { to: String(row.email), report: { month, generatedAt: now.toISOString(), workspaces } };
    },
    async beginDispatch(claim, workspaceIds, now) {
      const rows = await connect()`UPDATE monthly_email_deliveries d SET status = 'DISPATCHING',
        updated_at = ${now.toISOString()}::timestamptz
        FROM app_users u WHERE d.user_id = ${claim.userId} AND u.id = d.user_id
          AND u.is_enabled AND u.monthly_email_enabled
          AND u.monthly_email_start_month <= ${`${claim.deliveryMonth}-01`}::date
          AND d.delivery_month = ${`${claim.deliveryMonth}-01`}::date
          AND d.claim_id = ${claim.claimId}::uuid AND d.status = 'PREPARING'
          AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${JSON.stringify(workspaceIds)}::jsonb) expected(id)
            WHERE NOT EXISTS (SELECT 1 FROM workspace_members m
              WHERE m.workspace_id = expected.id::uuid AND m.user_id = u.id))
        RETURNING d.claim_id`;
      return rows.length === 1;
    },
    async finish(claim: MonthlyEmailClaim, outcome, now, details = {}) {
      const rows = await connect()`UPDATE monthly_email_deliveries SET
        status = ${outcome}, retryable = ${details.retryable ?? false}, error_code = ${details.errorCode ?? null},
        provider_message_id = ${details.messageId ?? null}, updated_at = ${now.toISOString()}::timestamptz
        WHERE user_id = ${claim.userId} AND delivery_month = ${`${claim.deliveryMonth}-01`}::date
          AND claim_id = ${claim.claimId}::uuid AND status IN ('PREPARING', 'DISPATCHING')
        RETURNING claim_id`;
      if (rows.length !== 1) throw new Error("配信の処理状態が変わりました。");
    },
  };
}
