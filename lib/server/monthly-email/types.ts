import type { SettlementMember } from "../../shared/settlement";
import type { TransactionRecord, WorkspaceType } from "../../shared/types";

/** The store supplies only workspaces and transactions visible to the recipient. */
export interface MonthlyEmailWorkspace {
  id: string;
  name: string;
  type: WorkspaceType;
  members: SettlementMember[];
  previousTransactions: TransactionRecord[];
  unsettledTransactions: TransactionRecord[];
  categoryLabels?: Record<string, string>;
}

export interface MonthlyEmailReport {
  /** Previous calendar month in Japan, YYYY-MM. */
  month: string;
  generatedAt: string;
  workspaces: MonthlyEmailWorkspace[];
}

export interface MonthlyReportEmail {
  subject: string;
  text: string;
  html: string;
  attachments: { filename: string; content: string }[];
}
