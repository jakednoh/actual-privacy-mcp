import { mkdir } from 'node:fs/promises';
import * as api from '@actual-app/api';
import type { AppConfig } from '../config.js';
import { logStderr } from '../utils/stdout-guard.js';
import type {
  ActualAccount,
  ActualBankSyncResult,
  ActualBudgetMonth,
  ActualBudgetMonthCategory,
  ActualBudgetMonthGroup,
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
} from './types.js';

/**
 * Serialized adapter around @actual-app/api.
 * Ensures lazy initialization, single-flight access to the local SQLite budget cache,
 * and graceful shutdown.
 */
export class ActualApiClient implements IActualClient {
  private readonly config: AppConfig;
  private connected = false;
  private initPromise: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(config: AppConfig) {
    this.config = config;
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureConnected(): Promise<void> {
    if (this.connected) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      await mkdir(this.config.dataDir, { recursive: true });
      logStderr('info', `Initializing Actual Budget API in ${this.config.dataDir}`);
      await api.init({
        dataDir: this.config.dataDir,
        serverURL: this.config.serverUrl,
        password: this.config.password,
      });

      const downloadOpts = this.config.encryptionPassword
        ? { password: this.config.encryptionPassword }
        : undefined;

      await api.downloadBudget(this.config.syncId, downloadOpts);
      this.connected = true;
      logStderr('info', 'Actual Budget downloaded and ready.');
    })();

    try {
      await this.initPromise;
    } catch (error) {
      this.initPromise = null;
      throw error;
    }
  }

  async sync(): Promise<void> {
    return this.withLock(async () => {
      await this.ensureConnected();
      await api.sync();
    });
  }

  async getAccounts(): Promise<ActualAccount[]> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const raw = await api.getAccounts();
      const accounts: ActualAccount[] = [];
      for (const acct of raw) {
        const balance = await api.getAccountBalance(acct.id);
        accounts.push({
          id: acct.id,
          name: acct.name,
          type: (acct as { type?: string }).type,
          offbudget: Boolean(acct.offbudget),
          closed: Boolean(acct.closed),
          balance,
        });
      }
      return accounts;
    });
  }

  async getAccountBalance(accountId: string): Promise<number> {
    return this.withLock(async () => {
      await this.ensureConnected();
      return api.getAccountBalance(accountId);
    });
  }

  async getCategories(): Promise<ActualCategory[]> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const raw = await api.getCategories();
      return raw.map((c) => ({
        id: c.id,
        name: c.name,
        group_id: c.group_id,
        is_income: Boolean(c.is_income),
        hidden: Boolean((c as { hidden?: boolean }).hidden),
      }));
    });
  }

  async getCategoryGroups(): Promise<ActualCategoryGroup[]> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const raw = await api.getCategoryGroups();
      return raw.map((g) => ({
        id: g.id,
        name: g.name,
        is_income: Boolean(g.is_income),
        hidden: Boolean((g as { hidden?: boolean }).hidden),
        categories: (g.categories ?? []).map((c) => ({
          id: c.id,
          name: c.name,
          group_id: c.group_id,
          is_income: Boolean(c.is_income),
          hidden: Boolean((c as { hidden?: boolean }).hidden),
        })),
      }));
    });
  }

  async getPayees(): Promise<ActualPayee[]> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const raw = await api.getPayees();
      return raw.map((p) => ({
        id: p.id,
        name: p.name,
        transfer_acct: p.transfer_acct ?? null,
      }));
    });
  }

  async createPayee(name: string): Promise<string> {
    return this.withLock(async () => {
      await this.ensureConnected();
      return api.createPayee({ name });
    });
  }

  async getTransactions(
    accountId: string,
    startDate: string,
    endDate: string,
  ): Promise<ActualTransaction[]> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const raw = await api.getTransactions(accountId, startDate, endDate);
      return raw.map((t) => this.normalizeTransaction(t));
    });
  }

  async getAllTransactions(
    startDate: string,
    endDate: string,
    includeClosed = false,
  ): Promise<ActualTransaction[]> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const accounts = await api.getAccounts();
      const targetAccounts = includeClosed ? accounts : accounts.filter((a) => !a.closed);

      const all: ActualTransaction[] = [];
      for (const acct of targetAccounts) {
        const txns = await api.getTransactions(acct.id, startDate, endDate);
        for (const t of txns) {
          all.push(this.normalizeTransaction(t));
        }
      }
      return all;
    });
  }

  async updateTransaction(id: string, fields: TransactionUpdateFields): Promise<void> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const payload: Record<string, unknown> = {};
      if (fields.category !== undefined) payload.category = fields.category;
      if (fields.payee !== undefined) payload.payee = fields.payee;
      if (fields.payee_name !== undefined) payload.payee_name = fields.payee_name;
      if (fields.notes !== undefined) payload.notes = fields.notes;
      if (fields.cleared !== undefined) payload.cleared = fields.cleared;

      await api.updateTransaction(id, payload);
    });
  }

  async mergeTransactions(ids: [string, string]): Promise<string> {
    return this.withLock(async () => {
      await this.ensureConnected();
      return api.mergeTransactions(ids);
    });
  }

  async linkTransfer(
    fromTransactionId: string,
    toTransactionId: string,
  ): Promise<LinkTransferResult> {
    return this.withLock(async () => {
      await this.ensureConnected();
      return linkTransferWithApi(fromTransactionId, toTransactionId);
    });
  }

  async getRules(): Promise<ActualRule[]> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const raw = await api.getRules();
      return raw.map((r) => ({
        id: r.id,
        stage: (r.stage ?? 'default') as ActualRule['stage'],
        conditionsOp: (r.conditionsOp ?? 'and') as ActualRule['conditionsOp'],
        conditions: (r.conditions ?? []).map((c) => ({
          field: String(c.field),
          op: String(c.op),
          value: c.value,
          type: 'type' in c && c.type ? String(c.type) : undefined,
        })),
        actions: (r.actions ?? []).map((a) => ({
          op: String(a.op),
          field: 'field' in a && a.field ? String(a.field) : undefined,
          value: a.value,
          type: 'type' in a && a.type ? String(a.type) : undefined,
        })),
      }));
    });
  }

  async createRule(rule: ActualNewRule): Promise<ActualRule> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const created = await api.createRule(rule as Parameters<typeof api.createRule>[0]);
      return {
        id: created.id,
        stage: (created.stage ?? rule.stage) as ActualRule['stage'],
        conditionsOp: (created.conditionsOp ?? rule.conditionsOp) as ActualRule['conditionsOp'],
        conditions: rule.conditions,
        actions: rule.actions,
      };
    });
  }

  async deleteRule(id: string): Promise<boolean> {
    return this.withLock(async () => {
      await this.ensureConnected();
      return api.deleteRule(id);
    });
  }

  async getBudgetMonth(month: string): Promise<ActualBudgetMonth> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const raw = await api.getBudgetMonth(month);
      const groups: ActualBudgetMonthGroup[] = (raw.categoryGroups ?? []).map((g) => {
        const categories: ActualBudgetMonthCategory[] = (g.categories ?? []).map((c) => ({
          id: String(c.id ?? ''),
          name: String(c.name ?? ''),
          budgeted: Number(c.budgeted ?? 0),
          spent: Number(c.spent ?? 0),
          balance: Number(c.balance ?? 0),
          carryover: Boolean(c.carryover),
          hidden: Boolean(c.hidden),
        }));
        return {
          id: String(g.id ?? ''),
          name: String(g.name ?? ''),
          is_income: Boolean(g.is_income),
          hidden: Boolean(g.hidden),
          budgeted: Number(g.budgeted ?? 0),
          spent: Number(g.spent ?? 0),
          balance: Number(g.balance ?? 0),
          categories,
        };
      });

      return {
        month: raw.month,
        incomeAvailable: raw.incomeAvailable,
        lastMonthOverspent: raw.lastMonthOverspent,
        forNextMonth: raw.forNextMonth,
        totalBudgeted: raw.totalBudgeted,
        toBudget: raw.toBudget,
        fromLastMonth: raw.fromLastMonth,
        totalIncome: raw.totalIncome,
        totalSpent: raw.totalSpent,
        totalBalance: raw.totalBalance,
        categoryGroups: groups,
      };
    });
  }

  async setBudgetAmount(month: string, categoryId: string, amountCents: number): Promise<void> {
    return this.withLock(async () => {
      await this.ensureConnected();
      await api.setBudgetAmount(month, categoryId, amountCents);
    });
  }

  async getSchedules(): Promise<ActualSchedule[]> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const raw = await api.getSchedules();
      return raw.map((s) => {
        let amountCents = 0;
        if (typeof s.amount === 'number') {
          amountCents = s.amount;
        } else if (
          s.amount &&
          typeof s.amount === 'object' &&
          'num1' in s.amount &&
          'num2' in s.amount
        ) {
          const range = s.amount as { num1: number; num2: number };
          amountCents = Math.round((Number(range.num1) + Number(range.num2)) / 2);
        }

        return {
          id: s.id,
          name: s.name ?? '',
          next_date: s.next_date ?? null,
          completed: Boolean(s.completed),
          posts_transaction: Boolean(s.posts_transaction),
          payee: s.payee ?? null,
          account: s.account ?? null,
          amountCents,
          amountOp: s.amountOp ?? 'is',
          rawDate: s.date,
        };
      });
    });
  }

  async getScheduleDates(
    rawDate: unknown,
    options?: { start?: string; end?: string; count?: number },
  ): Promise<string[]> {
    return this.withLock(async () => {
      await this.ensureConnected();
      if (!rawDate) return [];
      const dates = await api.getScheduleDates(
        rawDate as Parameters<typeof api.getScheduleDates>[0],
        options,
      );
      return Array.isArray(dates) ? dates.map(String) : [];
    });
  }

  async runBankSync(accountId?: string): Promise<ActualBankSyncResult> {
    return this.withLock(async () => {
      await this.ensureConnected();
      const res = await api.runBankSync(accountId ? { accountId } : undefined);
      return {
        newTransactionsCount: res?.newTransactions?.length ?? 0,
        matchedTransactionsCount: res?.matchedTransactions?.length ?? 0,
        updatedAccountIds: Array.isArray(res?.updatedAccounts) ? [...res.updatedAccounts] : [],
      };
    });
  }

  async shutdown(): Promise<void> {
    return this.withLock(async () => {
      if (!this.connected) {
        return;
      }
      logStderr('info', 'Shutting down Actual Budget API...');
      await api.shutdown();
      this.connected = false;
      this.initPromise = null;
    });
  }

  private normalizeTransaction(raw: Record<string, unknown>): ActualTransaction {
    return normalizeRawTransaction(raw);
  }
}

function normalizeRawTransaction(raw: Record<string, unknown>): ActualTransaction {
  const subs = Array.isArray(raw.subtransactions)
    ? raw.subtransactions.map((s) => normalizeRawTransaction(s as Record<string, unknown>))
    : undefined;

  return {
    id: String(raw.id),
    account: String(raw.account),
    date: String(raw.date),
    amount: Number(raw.amount ?? 0),
    payee: raw.payee ? String(raw.payee) : null,
    payee_name: raw.payee_name ? String(raw.payee_name) : null,
    imported_payee: raw.imported_payee ? String(raw.imported_payee) : null,
    category: raw.category ? String(raw.category) : null,
    notes: raw.notes ? String(raw.notes) : null,
    cleared: raw.cleared !== undefined ? Boolean(raw.cleared) : undefined,
    imported_id: raw.imported_id ? String(raw.imported_id) : null,
    is_parent: raw.is_parent !== undefined ? Boolean(raw.is_parent) : undefined,
    is_child: raw.is_child !== undefined ? Boolean(raw.is_child) : undefined,
    transfer_id: raw.transfer_id ? String(raw.transfer_id) : null,
    subtransactions: subs,
  };
}

/**
 * Links two unlinked opposite-signed transactions across different accounts into a
 * native Actual Budget transfer while preserving `imported_id` on both legs.
 * Caller must ensure `@actual-app/api` is initialized with an open budget.
 */
export async function linkTransferWithApi(
  fromTransactionId: string,
  toTransactionId: string,
): Promise<LinkTransferResult> {
  if (!fromTransactionId || !toTransactionId || fromTransactionId === toTransactionId) {
    throw new Error('Cannot link transfer: two distinct transaction IDs are required.');
  }

  const queryRes = (await api.aqlQuery(
    api
      .q('transactions')
      .filter({ id: { $oneof: [fromTransactionId, toTransactionId] } })
      .select('*')
      .options({ splits: 'all' }),
  )) as { data?: Array<Record<string, unknown>> };

  const rows = (queryRes?.data ?? []).map((r) => normalizeRawTransaction(r));
  const fromTxn = rows.find((t) => t.id === fromTransactionId);
  const toTxn = rows.find((t) => t.id === toTransactionId);

  if (!fromTxn || !toTxn) {
    throw new Error(
      'Cannot link transfer: one or both transactions no longer exist in Actual Budget.',
    );
  }
  if (fromTxn.account === toTxn.account) {
    throw new Error(
      'Cannot link transfer: both transactions belong to the same account (use duplicates_merge instead).',
    );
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
  if (fromTxn.is_parent || fromTxn.is_child || toTxn.is_parent || toTxn.is_child) {
    throw new Error(
      'Cannot link transfer: split parent/child transactions cannot be directly linked.',
    );
  }

  const [payees, accounts] = await Promise.all([api.getPayees(), api.getAccounts()]);
  const toTransferPayee = payees.find((p) => p.transfer_acct === toTxn.account);
  const fromTransferPayee = payees.find((p) => p.transfer_acct === fromTxn.account);
  if (!toTransferPayee || !fromTransferPayee) {
    throw new Error(
      'Cannot link transfer: missing Actual Budget system transfer payee for one of the accounts.',
    );
  }

  const fromAccount = accounts.find((a) => a.id === fromTxn.account);
  const toAccount = accounts.find((a) => a.id === toTxn.account);
  const categoryCleared = Boolean(fromAccount?.offbudget) === Boolean(toAccount?.offbudget);

  const originalPayee = fromTxn.payee ?? null;
  const originalCategory = fromTxn.category ?? null;

  // Step 1: Set transfer payee on the source transaction. Actual's transfer engine
  // automatically inserts a synthetic counterpart in `toTxn.account` with `transfer_id = fromTxn.id`.
  const updateResult = await api.updateTransaction(fromTxn.id, {
    payee: toTransferPayee.id,
  });

  let syntheticId: string | null = null;
  if (Array.isArray(updateResult)) {
    for (const entry of updateResult) {
      if (
        entry &&
        typeof entry === 'object' &&
        'id' in entry &&
        entry.id === fromTxn.id &&
        'transfer_id' in entry &&
        typeof entry.transfer_id === 'string' &&
        entry.transfer_id
      ) {
        syntheticId = entry.transfer_id;
        break;
      }
    }
  }

  if (!syntheticId) {
    const refreshed = (await api.aqlQuery(
      api
        .q('transactions')
        .filter({ id: fromTxn.id })
        .select(['id', 'transfer_id'])
        .options({ splits: 'all' }),
    )) as { data?: Array<{ id?: string; transfer_id?: string | null }> };
    syntheticId = refreshed?.data?.[0]?.transfer_id ?? null;
  }

  if (!syntheticId) {
    await api.updateTransaction(fromTxn.id, {
      payee: originalPayee,
      category: originalCategory,
    } as Parameters<typeof api.updateTransaction>[1]);
    throw new Error(
      'Actual Budget did not create a linked transfer counterpart transaction.',
    );
  }

  // Step 2: Merge the existing destination transaction with the newly created synthetic counterpart.
  // Actual's native mergeTransactions preserves `toTxn`'s imported_id, date, cleared status, and notes,
  // deletes the synthetic row, and wires `transfer_id` bidirectionally between `fromTxn` and `toTxn`.
  try {
    const keptToId = await api.mergeTransactions([toTxn.id, syntheticId]);
    return {
      fromTransactionId: fromTxn.id,
      toTransactionId: keptToId,
      syntheticTransactionId: syntheticId,
      categoryCleared,
    };
  } catch (mergeError) {
    // Roll back Step 1 so Actual's removeTransfer deletes the synthetic row cleanly.
    try {
      await api.updateTransaction(fromTxn.id, {
        payee: originalPayee,
        category: originalCategory,
      } as Parameters<typeof api.updateTransaction>[1]);
    } catch {
      // Best-effort rollback; rethrow original merge error.
    }
    throw mergeError;
  }
}
