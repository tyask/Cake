import type { ExpenseClass, TransactionSource, TransactionType, WorkspaceRole, WorkspaceType } from "./domain-values";
export type DashboardTab = "home" | "transactions" | "import" | "analytics" | "settings";
export type { BootstrapScope, ExpenseClass, TransactionSource, TransactionType, WorkspaceRole, WorkspaceType } from "./domain-values";
export type SplitWeights = Record<string, number>;

export interface AppUser {
  id: string;
  email: string;
  name: string;
  imageUrl: string | null;
  isAdmin?: boolean;
  /** Available only on the current user's account, never on workspace members. */
  monthlyEmailEnabled?: boolean;
}

export interface RegisteredUser extends AppUser {
  isAdmin: boolean;
  isEnabled: boolean;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  type: WorkspaceType;
  ownerUserId: string;
  memberCount: number;
}

export interface WorkspaceMember extends AppUser {
  weight: number;
  role: WorkspaceRole;
}

export interface TransactionRecord {
  id: string;
  occurredAt: string;
  merchant: string;
  method: string;
  memo: string;
  type: TransactionType;
  amountYen: number;
  actorUserId: string;
  actorName: string;
  expenseClass: ExpenseClass;
  splitWeights: SplitWeights;
  settledAt: string | null;
  externalId: string;
  source: TransactionSource;
  categoryId: string | null;
  categoryConfirmed: boolean;
  categoryRevision: number;
}

export interface Category {
  id: string;
  revision: number;
  parentId: string | null;
  name: string;
  colorHex: string;
  sortOrder: number;
  archivedAt: string | null;
}

export interface DefaultRule {
  id: string;
  merchantContains: string;
  expenseClass: ExpenseClass;
  sortOrder: number;
  splitWeights: SplitWeights | null;
  enabled: boolean;
}

export interface SettlementPerson {
  userId: string;
  name: string;
  weight: number;
  payments: number;
  receipts: number;
  actual: number;
  target: number;
  balance: number;
}

export interface SettlementResult {
  transactionIds: string[];
  paymentTotal: number;
  receiptTotal: number;
  netTotal: number;
  people: SettlementPerson[];
  payerUserId: string | null;
  payerName: string | null;
  payeeUserId: string | null;
  payeeName: string | null;
  amountYen: number;
}

export interface SettlementHistory {
  id: string;
  payerName: string | null;
  payeeName: string | null;
  amountYen: number;
  completedAt: string;
}

export interface PendingInvitation {
  id: string;
  workspaceName: string;
  inviterName: string;
  expiresAt: string;
}

export interface WorkspaceMetadata {
  workspace: WorkspaceSummary;
  members: WorkspaceMember[];
  rules: DefaultRule[];
  categories: Category[];
}

export interface WorkspaceData extends WorkspaceMetadata {
  transactions: TransactionRecord[];
  settlement: SettlementResult | null;
  settlementHistory: SettlementHistory[];
}

/** Metadata responses genuinely omit the transaction dataset until the list is loaded. */
export function isWorkspaceData(selected: WorkspaceMetadata | null): selected is WorkspaceData {
  return selected !== null && "transactions" in selected;
}

export interface BootstrapMetadata {
  user: AppUser;
  workspaces: WorkspaceSummary[];
  selected: WorkspaceMetadata | null;
  pendingInvitations: PendingInvitation[];
}

export interface BootstrapData extends BootstrapMetadata {
  selected: WorkspaceData | null;
}
