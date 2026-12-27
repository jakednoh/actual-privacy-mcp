export interface ActualAccount {
  id: string;
  name: string;
  type?: string;
  offbudget: boolean;
  closed: boolean;
  balance?: number;
}

export interface ActualCategory {
  id: string;
  name: string;
  group_id: string;
  is_income: boolean;
  hidden: boolean;
}

export interface ActualCategoryGroup {
  id: string;
  name: string;
  is_income: boolean;
  hidden: boolean;
  categories: ActualCategory[];
}

export interface ActualPayee {
  id: string;
  name: string;
  transfer_acct?: string | null;
}

export interface ActualTransaction {
  id: string;
  account: string;
  date: string; // YYYY-MM-DD
  amount: number; // integer cents
  payee?: string | null;
  payee_name?: string | null;
  imported_payee?: string | null;
  category?: string | null;
  notes?: string | null;
  cleared?: boolean;
  imported_id?: string | null;
  is_parent?: boolean;
  is_child?: boolean;
  transfer_id?: string | null;
  subtransactions?: ActualTransaction[];
}

export type RuleStage = 'pre' | 'default' | 'post' | null;
export type RuleConditionsOp = 'and' | 'or';

export interface ActualRuleCondition {
  field: string;
  op: string;
  value: unknown;
  type?: string;
}

export interface ActualRuleAction {
  op: string;
  field?: string;
  value: unknown;
  type?: string;
}

export interface ActualRule {
  id: string;
  stage: RuleStage;
  conditionsOp: RuleConditionsOp;
  conditions: ActualRuleCondition[];
  actions: ActualRuleAction[];
}

export interface ActualNewRule {
  stage: RuleStage;
  conditionsOp: RuleConditionsOp;
  conditions: ActualRuleCondition[];
  actions: ActualRuleAction[];
}

export interface ActualBudgetMonthCategory {
  id: string;
  name: string;
  budgeted: number;
  spent: number;
  balance: number;
  carryover?: boolean;
  hidden?: boolean;
}

export interface ActualBudgetMonthGroup {
  id: string;
  name: string;
  is_income?: boolean;
  hidden?: boolean;
  budgeted: number;
  spent: number;
  balance: number;
  categories: ActualBudgetMonthCategory[];
}

export interface ActualBudgetMonth {
  month: string;
  incomeAvailable: number;
  lastMonthOverspent: number;
  forNextMonth: number;
  totalBudgeted: number;
  toBudget: number;
  fromLastMonth: number;
  totalIncome: number;
  totalSpent: number;
  totalBalance: number;
  categoryGroups: ActualBudgetMonthGroup[];
}

export interface ActualSchedule {
  id: string;
  name: string;
  next_date?: string | null;
  completed: boolean;
  posts_transaction: boolean;
  payee?: string | null;
  account?: string | null;
  amountCents: number;
  amountOp: 'is' | 'isapprox' | 'isbetween';
  rawDate: unknown;
}

export interface ActualBankSyncResult {
  newTransactionsCount: number;
  matchedTransactionsCount: number;
  updatedAccountIds: string[];
}

export interface LinkTransferResult {
  fromTransactionId: string;
  toTransactionId: string;
  syntheticTransactionId: string;
  categoryCleared: boolean;
}

export interface TransactionUpdateFields {
  category?: string | null;
  payee?: string | null;
  payee_name?: string;
  notes?: string | null;
  cleared?: boolean;
}

export interface IActualClient {
  sync(): Promise<void>;
  getAccounts(): Promise<ActualAccount[]>;
  getAccountBalance(accountId: string): Promise<number>;
  getCategories(): Promise<ActualCategory[]>;
  getCategoryGroups(): Promise<ActualCategoryGroup[]>;
  getPayees(): Promise<ActualPayee[]>;
  createPayee(name: string): Promise<string>;
  getTransactions(accountId: string, startDate: string, endDate: string): Promise<ActualTransaction[]>;
  getAllTransactions(startDate: string, endDate: string, includeClosed?: boolean): Promise<ActualTransaction[]>;
  updateTransaction(id: string, fields: TransactionUpdateFields): Promise<void>;
  mergeTransactions(ids: [string, string]): Promise<string>;
  linkTransfer(
    fromTransactionId: string,
    toTransactionId: string,
  ): Promise<LinkTransferResult>;
  getRules(): Promise<ActualRule[]>;
  createRule(rule: ActualNewRule): Promise<ActualRule>;
  deleteRule(id: string): Promise<boolean>;
  getBudgetMonth(month: string): Promise<ActualBudgetMonth>;
  setBudgetAmount(month: string, categoryId: string, amountCents: number): Promise<void>;
  getSchedules(): Promise<ActualSchedule[]>;
  getScheduleDates(
    rawDate: unknown,
    options?: { start?: string; end?: string; count?: number },
  ): Promise<string[]>;
  runBankSync(accountId?: string): Promise<ActualBankSyncResult>;
  shutdown(): Promise<void>;
}

export interface NamedEntity {
  id: string;
  name: string;
}

/**
 * Resolves a user-provided ID or human-readable name against a list of entities.
 * Supports exact ID match, exact case-insensitive name match, and unique substring match.
 */
export function resolveEntityByName<T extends NamedEntity>(
  entities: T[],
  query: string,
  entityLabel: string,
): T {
  const trimmed = query.trim();
  if (!trimmed) {
    throw new Error(`${entityLabel} name or ID cannot be empty.`);
  }

  const byId = entities.find((item) => item.id === trimmed);
  if (byId) {
    return byId;
  }

  const lower = trimmed.toLowerCase();
  const exactMatches = entities.filter((item) => item.name.trim().toLowerCase() === lower);
  if (exactMatches.length === 1 && exactMatches[0]) {
    return exactMatches[0];
  }
  if (exactMatches.length > 1) {
    const options = exactMatches.map((m) => `"${m.name}" (${m.id})`).join(', ');
    throw new Error(`Ambiguous ${entityLabel} "${query}". Exact matches: ${options}`);
  }

  const partialMatches = entities.filter((item) => item.name.toLowerCase().includes(lower));
  if (partialMatches.length === 1 && partialMatches[0]) {
    return partialMatches[0];
  }
  if (partialMatches.length > 1) {
    const options = partialMatches
      .slice(0, 6)
      .map((m) => `"${m.name}"`)
      .join(', ');
    throw new Error(`Ambiguous ${entityLabel} "${query}". Did you mean one of: ${options}?`);
  }

  const sample = entities
    .slice(0, 8)
    .map((m) => `"${m.name}"`)
    .join(', ');
  throw new Error(
    `${entityLabel} "${query}" not found. Available examples: ${sample || '(none)'}`,
  );
}
