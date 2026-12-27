import { randomBytes } from 'node:crypto';
import type { ActualTransaction } from '../actual/types.js';
import {
  bucketAmount,
  formatCurrency,
  MASKED_INCOME_LABEL,
} from '../privacy/scrubber.js';
import type { LookupContext, PrivacyShield } from '../privacy/shield.js';

export interface TransactionLookupView {
  handle: string; // Opaque handle like TX-001
  date: string; // YYYY-MM in strict mode, YYYY-MM-DD in balanced/full
  account: string; // Masked alias in strict mode, real name in balanced/full
  merchant: string; // Scrubbed in strict/balanced, raw in full
  category: string | null;
  direction: 'inflow' | 'outflow';
  amount?: string; // Omitted in strict mode
  amountBucket: string;
  notes?: string | null; // Omitted in strict mode; [REDACTED] when redactNotes=true in balanced
  hasNotes: boolean;
  cleared: boolean;
  isTransfer: boolean;
}

export interface TransactionHandleRecord {
  handle: string;
  transactionId: string;
  accountId: string;
  isOffBudget: boolean;
  isTransfer: boolean;
  currentCategoryId: string | null;
  currentCategoryName: string | null;
  currentPayeeName: string | null;
  hasExistingNotes: boolean;
  existingNotes: string | null;
  view: TransactionLookupView;
}

export interface TransactionSearchOptions {
  query?: string;
  accountId?: string;
  categoryId?: string;
  uncategorizedOnly?: boolean;
  direction?: 'inflow' | 'outflow';
  minAmountCents?: number;
  maxAmountCents?: number;
  limit?: number;
  redactNotes?: boolean;
}

export interface TransactionSearchResult {
  records: TransactionHandleRecord[];
  totalMatched: number;
  excludedCount: number;
}

/**
 * Locally searches and filters transactions, returning privacy-sanitized views
 * bound to ephemeral opaque handles (TX-001...) without exposing raw transaction IDs.
 */
export function findTransactionHandles(
  transactions: ActualTransaction[],
  ctx: LookupContext,
  shield: PrivacyShield,
  options: TransactionSearchOptions = {},
): TransactionSearchResult {
  const {
    query,
    accountId,
    categoryId,
    uncategorizedOnly = false,
    direction,
    minAmountCents,
    maxAmountCents,
    limit = 50,
    redactNotes = true,
  } = options;

  const isStrict = shield.mode === 'strict';
  const isFull = shield.mode === 'full';
  const notesVisible = isFull || (shield.mode === 'balanced' && !redactNotes);
  const queryLower = query?.trim().toLowerCase() ?? '';
  const currency = shield.currencySymbol;
  const knownOutflowMerchantKeys = shield.buildOutflowMerchantKeys(transactions, ctx);

  let excludedCount = 0;
  const matched: ActualTransaction[] = [];

  for (const txn of transactions) {
    if (txn.is_parent) continue;

    const excl = shield.isExcludedTransaction(txn, ctx, { excludeP2P: false });
    if (excl.excluded) {
      excludedCount += 1;
      continue;
    }

    if (accountId && txn.account !== accountId) continue;
    if (uncategorizedOnly && (txn.category || txn.transfer_id)) continue;
    if (categoryId && txn.category !== categoryId) continue;

    if (direction === 'inflow' && txn.amount < 0) continue;
    if (direction === 'outflow' && txn.amount >= 0) continue;

    const absAmount = Math.abs(txn.amount);
    if (minAmountCents !== undefined && absAmount < minAmountCents) continue;
    if (maxAmountCents !== undefined && absAmount > maxAmountCents) continue;

    const isIncome = shield.isIncomeSourceTransaction(txn, ctx, knownOutflowMerchantKeys);

    if (queryLower) {
      const haystackParts: string[] = [];
      if (isIncome) {
        // Prevent oracle probing of masked employer/income-source names in strict/balanced modes
        haystackParts.push(MASKED_INCOME_LABEL);
      } else {
        const rawMerchant = shield.getRawMerchantText(txn, ctx);
        const scrubbedMerchant = shield.scrubMerchant(rawMerchant).scrubbed;
        const payeeName = txn.payee ? (ctx.payeesById.get(txn.payee)?.name ?? '') : '';
        haystackParts.push(rawMerchant, scrubbedMerchant, payeeName);
      }
      // Only search notes when notes are visible in the active privacy mode,
      // preventing oracle probing of redacted note text.
      if (notesVisible && txn.notes) {
        haystackParts.push(txn.notes);
      }
      const haystack = haystackParts.join(' ').toLowerCase();
      if (!haystack.includes(queryLower)) continue;
    }

    matched.push(txn);
  }

  matched.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));

  const sliced = matched.slice(0, limit);
  const records: TransactionHandleRecord[] = sliced.map((txn, idx) => {
    const handle = `TX-${String(idx + 1).padStart(3, '0')}`;
    const accountObj = ctx.accountsById.get(txn.account);
    const accountLabel = isStrict
      ? (ctx.accountAliasById.get(txn.account) ?? 'Account')
      : (accountObj?.name ?? txn.account);

    const isIncome = shield.isIncomeSourceTransaction(txn, ctx, knownOutflowMerchantKeys);
    const rawMerchant = shield.getRawMerchantText(txn, ctx);
    const merchant = isIncome
      ? MASKED_INCOME_LABEL
      : isFull
        ? rawMerchant || 'UNKNOWN_MERCHANT'
        : shield.scrubMerchant(rawMerchant).scrubbed;

    const categoryName = txn.category ? (ctx.categoriesById.get(txn.category)?.name ?? null) : null;
    const payeeName = isIncome
      ? MASKED_INCOME_LABEL
      : txn.payee
        ? (ctx.payeesById.get(txn.payee)?.name ?? null)
        : (txn.payee_name ?? null);
    const { direction: txnDirection, bucket } = bucketAmount(txn.amount, currency);
    const existingNotes = txn.notes?.trim() ? txn.notes : null;
    const hasNotes = Boolean(existingNotes);

    const view: TransactionLookupView = {
      handle,
      date: isStrict ? txn.date.slice(0, 7) : txn.date,
      account: accountLabel,
      merchant,
      category: categoryName,
      direction: txnDirection,
      ...(!isStrict ? { amount: formatCurrency(txn.amount, currency) } : {}),
      amountBucket: bucket,
      ...(!isStrict
        ? { notes: notesVisible ? existingNotes : hasNotes ? '[REDACTED]' : null }
        : {}),
      hasNotes,
      cleared: Boolean(txn.cleared),
      isTransfer: Boolean(txn.transfer_id),
    };

    return {
      handle,
      transactionId: txn.id,
      accountId: txn.account,
      isOffBudget: Boolean(accountObj?.offbudget),
      isTransfer: Boolean(txn.transfer_id),
      currentCategoryId: txn.category ?? null,
      currentCategoryName: categoryName,
      currentPayeeName: payeeName,
      hasExistingNotes: hasNotes,
      existingNotes,
      view,
    };
  });

  return {
    records,
    totalMatched: matched.length,
    excludedCount,
  };
}

export interface TransactionSession {
  sessionId: string;
  createdAt: number;
  expiresAt: number;
  handlesById: Map<string, TransactionHandleRecord>;
}

/**
 * Ephemeral in-memory session store mapping opaque transaction handles (TX-001...)
 * back to real Actual Budget transaction IDs without exposing raw IDs to the LLM.
 */
export class TransactionSessionStore {
  private readonly sessions = new Map<string, TransactionSession>();
  private readonly defaultTtlMs: number;
  private readonly nowFn: () => number;

  constructor(defaultTtlMs = 15 * 60 * 1000, nowFn: () => number = () => Date.now()) {
    this.defaultTtlMs = defaultTtlMs;
    this.nowFn = nowFn;
  }

  create(records: TransactionHandleRecord[]): TransactionSession {
    this.pruneExpired();

    const sessionId = `txn_${randomBytes(12).toString('base64url')}`;
    const now = this.nowFn();
    const session: TransactionSession = {
      sessionId,
      createdAt: now,
      expiresAt: now + this.defaultTtlMs,
      handlesById: new Map(records.map((r) => [r.handle, r])),
    };

    this.sessions.set(sessionId, session);
    return session;
  }

  get(sessionId: string): TransactionSession {
    this.pruneExpired();

    const session = this.sessions.get(sessionId);
    if (!session || this.nowFn() > session.expiresAt) {
      this.sessions.delete(sessionId);
      throw new Error(
        `Transaction lookup session "${sessionId}" not found or expired. Run transactions_find again.`,
      );
    }
    return session;
  }

  delete(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private pruneExpired(): void {
    const now = this.nowFn();
    for (const [id, session] of this.sessions) {
      if (now > session.expiresAt) {
        this.sessions.delete(id);
      }
    }
  }
}
