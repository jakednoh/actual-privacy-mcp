import type {
  ActualAccount,
  ActualBankSyncResult,
  ActualBudgetMonth,
  ActualCategory,
  ActualCategoryGroup,
  ActualNewRule,
  ActualPayee,
  ActualRule,
  ActualSchedule,
  ActualTransaction,
  IActualClient,
  LinkTransferResult,
  TransactionUpdateFields,
} from '../../src/actual/types.js';
import type { AppConfig } from '../../src/config.js';

export function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    serverUrl: 'http://localhost:5006',
    password: 'test-password',
    syncId: 'test-sync-id',
    dataDir: '/tmp/actual-privacy-mcp-test',
    privacyMode: 'strict',
    readOnly: true,
    redactNotes: true,
    currencySymbol: '$',
    sensitiveCategories: ['Medical'],
    sensitiveAccounts: ['Private Vault'],
    sensitivePatterns: [/PRIVATE_CLINIC/i],
    redactedLocations: [],
    incomePatterns: [],
    confirmTokenTtlMs: 10 * 60 * 1000,
    categorizeSessionTtlMs: 15 * 60 * 1000,
    ...overrides,
  };
}

export interface MockLedgerState {
  accounts: ActualAccount[];
  categoryGroups: ActualCategoryGroup[];
  payees: ActualPayee[];
  transactions: ActualTransaction[];
  rules: ActualRule[];
  schedules: ActualSchedule[];
  scheduleDatesById: Map<string, string[]>;
  budgetMonths: Map<string, ActualBudgetMonth>;
}

export class MockActualClient implements IActualClient {
  readonly state: MockLedgerState;
  syncCount = 0;
  bankSyncCalls: Array<{ accountId?: string }> = [];
  onBankSync?: (accountId?: string) => Promise<ActualBankSyncResult> | ActualBankSyncResult;
  updatedTransactions: Array<{ id: string; fields: TransactionUpdateFields }> = [];
  mergedTransactionPairs: Array<[string, string]> = [];
  linkedTransferPairs: Array<[string, string]> = [];
  createdRules: ActualRule[] = [];
  deletedRuleIds: string[] = [];
  budgetUpdates: Array<{ month: string; categoryId: string; amountCents: number }> = [];

  private nextId = 1;

  constructor(state: Partial<MockLedgerState> = {}) {
    this.state = {
      accounts: state.accounts ? [...state.accounts] : defaultAccounts(),
      categoryGroups: state.categoryGroups ? [...state.categoryGroups] : defaultCategoryGroups(),
      payees: state.payees ? [...state.payees] : defaultPayees(),
      transactions: state.transactions ? [...state.transactions] : [],
      rules: state.rules ? [...state.rules] : [],
      schedules: state.schedules ? [...state.schedules] : [],
      scheduleDatesById: state.scheduleDatesById ? new Map(state.scheduleDatesById) : new Map(),
      budgetMonths: state.budgetMonths ? new Map(state.budgetMonths) : new Map(),
    };
  }

  async sync(): Promise<void> {
    this.syncCount += 1;
  }

  async getAccounts(): Promise<ActualAccount[]> {
    return this.state.accounts.map((a) => ({ ...a }));
  }

  async getAccountBalance(accountId: string): Promise<number> {
    return this.state.accounts.find((a) => a.id === accountId)?.balance ?? 0;
  }

  async getCategories(): Promise<ActualCategory[]> {
    return this.state.categoryGroups.flatMap((g) => g.categories.map((c) => ({ ...c })));
  }

  async getCategoryGroups(): Promise<ActualCategoryGroup[]> {
    return this.state.categoryGroups.map((g) => ({
      ...g,
      categories: g.categories.map((c) => ({ ...c })),
    }));
  }

  async getPayees(): Promise<ActualPayee[]> {
    return this.state.payees.map((p) => ({ ...p }));
  }

  async createPayee(name: string): Promise<string> {
    const id = `payee-new-${this.nextId++}`;
    this.state.payees.push({ id, name, transfer_acct: null });
    return id;
  }

  async getTransactions(
    accountId: string,
    startDate: string,
    endDate: string,
  ): Promise<ActualTransaction[]> {
    return this.state.transactions
      .filter((t) => t.account === accountId && t.date >= startDate && t.date <= endDate)
      .map((t) => ({ ...t }));
  }

  async getAllTransactions(
    startDate: string,
    endDate: string,
    includeClosed = false,
  ): Promise<ActualTransaction[]> {
    const allowedAccounts = new Set(
      this.state.accounts
        .filter((a) => includeClosed || !a.closed)
        .map((a) => a.id),
    );
    return this.state.transactions
      .filter((t) => allowedAccounts.has(t.account) && t.date >= startDate && t.date <= endDate)
      .map((t) => ({ ...t }));
  }

  async updateTransaction(id: string, fields: TransactionUpdateFields): Promise<void> {
    const txn = this.state.transactions.find((t) => t.id === id);
    if (!txn) {
      throw new Error(`Transaction "${id}" not found.`);
    }
    if (fields.category !== undefined) txn.category = fields.category;
    if (fields.payee !== undefined) txn.payee = fields.payee;
    if (fields.payee_name !== undefined) txn.payee_name = fields.payee_name;
    if (fields.notes !== undefined) txn.notes = fields.notes;
    if (fields.cleared !== undefined) txn.cleared = fields.cleared;
    this.updatedTransactions.push({ id, fields });
  }

  async mergeTransactions(ids: [string, string]): Promise<string> {
    const [id1, id2] = ids;
    const t1 = this.state.transactions.find((t) => t.id === id1);
    const t2 = this.state.transactions.find((t) => t.id === id2);
    if (!t1 || !t2) {
      throw new Error(`Cannot merge missing transactions: ${id1}, ${id2}`);
    }
    if (t1.account !== t2.account) {
      throw new Error('Cannot merge transactions from different accounts.');
    }
    // Keep t1 (merging imported_id / category if missing) and remove t2
    if (!t1.imported_id && t2.imported_id) t1.imported_id = t2.imported_id;
    if (!t1.category && t2.category) t1.category = t2.category;
    this.state.transactions = this.state.transactions.filter((t) => t.id !== id2);
    this.mergedTransactionPairs.push([id1, id2]);
    return id1;
  }

  async linkTransfer(
    fromTransactionId: string,
    toTransactionId: string,
  ): Promise<LinkTransferResult> {
    const fromTxn = this.state.transactions.find((t) => t.id === fromTransactionId);
    const toTxn = this.state.transactions.find((t) => t.id === toTransactionId);
    if (!fromTxn || !toTxn) {
      throw new Error(
        'Cannot link transfer: one or both transactions no longer exist in Actual Budget.',
      );
    }
    if (fromTxn.account === toTxn.account) {
      throw new Error('Cannot link transfer: both transactions belong to the same account.');
    }
    if (fromTxn.amount === 0 || toTxn.amount === 0 || fromTxn.amount !== -toTxn.amount) {
      throw new Error(
        'Cannot link transfer: transactions must have exact opposite non-zero amounts.',
      );
    }
    if (fromTxn.transfer_id || toTxn.transfer_id) {
      throw new Error(
        'Cannot link transfer: one or both transactions are already linked as a transfer.',
      );
    }

    const toTransferPayee = this.state.payees.find((p) => p.transfer_acct === toTxn.account);
    const fromTransferPayee = this.state.payees.find((p) => p.transfer_acct === fromTxn.account);
    if (!toTransferPayee || !fromTransferPayee) {
      throw new Error(
        'Cannot link transfer: missing Actual Budget system transfer payee for one of the accounts.',
      );
    }

    const fromAcct = this.state.accounts.find((a) => a.id === fromTxn.account);
    const toAcct = this.state.accounts.find((a) => a.id === toTxn.account);
    const categoryCleared = Boolean(fromAcct?.offbudget) === Boolean(toAcct?.offbudget);

    fromTxn.payee = toTransferPayee.id;
    fromTxn.transfer_id = toTxn.id;
    toTxn.payee = fromTransferPayee.id;
    toTxn.transfer_id = fromTxn.id;
    if (categoryCleared) {
      fromTxn.category = null;
      toTxn.category = null;
    }

    this.linkedTransferPairs.push([fromTransactionId, toTransactionId]);
    return {
      fromTransactionId: fromTxn.id,
      toTransactionId: toTxn.id,
      syntheticTransactionId: `synth-${this.nextId++}`,
      categoryCleared,
    };
  }

  async getRules(): Promise<ActualRule[]> {
    return this.state.rules.map((r) => ({
      ...r,
      conditions: [...r.conditions],
      actions: [...r.actions],
    }));
  }

  async createRule(rule: ActualNewRule): Promise<ActualRule> {
    const created: ActualRule = {
      id: `rule-new-${this.nextId++}`,
      ...rule,
    };
    this.state.rules.push(created);
    this.createdRules.push(created);
    return created;
  }

  async deleteRule(id: string): Promise<boolean> {
    const idx = this.state.rules.findIndex((r) => r.id === id);
    if (idx === -1) return false;
    this.state.rules.splice(idx, 1);
    this.deletedRuleIds.push(id);
    return true;
  }

  async getBudgetMonth(month: string): Promise<ActualBudgetMonth> {
    const existing = this.state.budgetMonths.get(month);
    if (existing) {
      return existing;
    }
    return {
      month,
      incomeAvailable: 500000,
      lastMonthOverspent: 0,
      forNextMonth: 0,
      totalBudgeted: 320000,
      toBudget: 180000,
      fromLastMonth: 0,
      totalIncome: 500000,
      totalSpent: -240000,
      totalBalance: 80000,
      categoryGroups: this.state.categoryGroups.map((g) => ({
        id: g.id,
        name: g.name,
        is_income: g.is_income,
        hidden: g.hidden,
        budgeted: g.is_income ? 0 : 100000,
        spent: g.is_income ? 500000 : -60000,
        balance: g.is_income ? 0 : 40000,
        categories: g.categories.map((c) => ({
          id: c.id,
          name: c.name,
          budgeted: c.is_income ? 0 : 50000,
          spent: c.is_income ? 500000 : -30000,
          balance: c.is_income ? 0 : 20000,
          hidden: c.hidden,
        })),
      })),
    };
  }

  async setBudgetAmount(month: string, categoryId: string, amountCents: number): Promise<void> {
    this.budgetUpdates.push({ month, categoryId, amountCents });
  }

  async getSchedules(): Promise<ActualSchedule[]> {
    return this.state.schedules.map((s) => ({ ...s }));
  }

  async getScheduleDates(
    rawDate: unknown,
    options?: { start?: string; end?: string; count?: number },
  ): Promise<string[]> {
    const start = options?.start ?? '0000-01-01';
    const end = options?.end ?? '9999-12-31';
    if (typeof rawDate === 'string') {
      const configured = this.state.scheduleDatesById.get(rawDate);
      const list = configured ?? [rawDate];
      return list.filter((d) => d >= start && d <= end);
    }
    if (rawDate && typeof rawDate === 'object' && 'id' in rawDate) {
      const list = this.state.scheduleDatesById.get(String((rawDate as { id: string }).id)) ?? [];
      return list.filter((d) => d >= start && d <= end);
    }
    return [];
  }

  async runBankSync(accountId?: string): Promise<ActualBankSyncResult> {
    this.bankSyncCalls.push({ accountId });
    if (this.onBankSync) {
      return this.onBankSync(accountId);
    }
    return {
      newTransactionsCount: 0,
      matchedTransactionsCount: 0,
      updatedAccountIds: accountId ? [accountId] : [],
    };
  }

  async shutdown(): Promise<void> {
    // no-op
  }
}

export function defaultAccounts(): ActualAccount[] {
  return [
    {
      id: 'acct-checking',
      name: 'Main Checking 12-3456',
      type: 'checking',
      offbudget: false,
      closed: false,
      balance: 425000,
    },
    {
      id: 'acct-credit',
      name: 'Visa Platinum',
      type: 'credit',
      offbudget: false,
      closed: false,
      balance: -85000,
    },
    {
      id: 'acct-private',
      name: 'Private Vault',
      type: 'savings',
      offbudget: true,
      closed: false,
      balance: 1500000,
    },
  ];
}

export function defaultCategoryGroups(): ActualCategoryGroup[] {
  return [
    {
      id: 'grp-income',
      name: 'Income',
      is_income: true,
      hidden: false,
      categories: [
        { id: 'cat-salary', name: 'Salary', group_id: 'grp-income', is_income: true, hidden: false },
      ],
    },
    {
      id: 'grp-living',
      name: 'Everyday Living',
      is_income: false,
      hidden: false,
      categories: [
        { id: 'cat-groceries', name: 'Groceries', group_id: 'grp-living', is_income: false, hidden: false },
        { id: 'cat-dining', name: 'Dining Out', group_id: 'grp-living', is_income: false, hidden: false },
        { id: 'cat-coffee', name: 'Coffee', group_id: 'grp-living', is_income: false, hidden: false },
        { id: 'cat-transport', name: 'Transport', group_id: 'grp-living', is_income: false, hidden: false },
      ],
    },
    {
      id: 'grp-bills',
      name: 'Bills & Subscriptions',
      is_income: false,
      hidden: false,
      categories: [
        { id: 'cat-subs', name: 'Subscriptions', group_id: 'grp-bills', is_income: false, hidden: false },
        { id: 'cat-utilities', name: 'Utilities', group_id: 'grp-bills', is_income: false, hidden: false },
        { id: 'cat-medical', name: 'Medical', group_id: 'grp-bills', is_income: false, hidden: false },
      ],
    },
  ];
}

export function defaultPayees(): ActualPayee[] {
  return [
    { id: 'payee-woolworths', name: 'Woolworths', transfer_acct: null },
    { id: 'payee-netflix', name: 'Netflix', transfer_acct: null },
    { id: 'payee-xfer-checking', name: '', transfer_acct: 'acct-checking' },
    { id: 'payee-xfer-credit', name: '', transfer_acct: 'acct-credit' },
    { id: 'payee-xfer-private', name: '', transfer_acct: 'acct-private' },
  ];
}
