import { randomBytes } from 'node:crypto';
import type { ActualTransaction } from '../actual/types.js';
import {
  bucketAmount,
  formatCurrency,
  MASKED_INCOME_LABEL,
} from '../privacy/scrubber.js';
import type { LookupContext, PrivacyShield } from '../privacy/shield.js';
import {
  detectRawUnlinkedTransfers,
  type TransferBudgetImpact,
  type TransferDetectionOptions,
} from '../transfers/detector.js';
import { daysBetween } from '../utils/dates.js';

export type DuplicateKind =
  | 'exact_duplicate'
  | 'near_duplicate'
  | 'possible_duplicate'
  | 'unlinked_transfer';

export type DuplicateConfidence = 'high' | 'medium' | 'low';

export interface DuplicateSideSummary {
  account: string;
  date: string; // YYYY-MM in strict mode, YYYY-MM-DD in balanced/full
  merchant: string;
  category: string | null;
  cleared: boolean;
  hasImportedId: boolean;
}

export interface DuplicateCandidateView {
  pairId: string; // Opaque ID like D-001 or T-001
  kind: DuplicateKind;
  confidence: DuplicateConfidence;
  mergeable: boolean;
  linkable: boolean;
  dayGap: number;
  direction: 'inflow' | 'outflow' | 'transfer';
  amount?: string;
  amountBucket: string;
  bothHaveDistinctBankIds?: boolean;
  budgetImpact?: TransferBudgetImpact;
  ambiguousMatch?: boolean;
  bothSidesCategorized?: boolean;
  reason: string;
  transactions: [DuplicateSideSummary, DuplicateSideSummary];
}

export interface DuplicateCandidateRecord {
  view: DuplicateCandidateView;
  transactionIds: [string, string];
  mergeable: boolean;
  linkable: boolean;
  budgetImpact?: TransferBudgetImpact;
}

export interface DuplicateDetectionOptions {
  maxDayGap?: number;
  includeUnlinkedTransfers?: boolean;
  maxResults?: number;
}

function tokenJaccard(a: string, b: string): number {
  const tokensA = new Set(a.split(/\s+/).filter((t) => t.length >= 2));
  const tokensB = new Set(b.split(/\s+/).filter((t) => t.length >= 2));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection += 1;
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function summarizeSide(
  txn: ActualTransaction,
  ctx: LookupContext,
  shield: PrivacyShield,
  options: { maskIncome?: boolean; knownOutflowMerchantKeys?: ReadonlySet<string> } = {},
): DuplicateSideSummary {
  const isStrict = shield.mode === 'strict';
  const accountLabel = isStrict
    ? (ctx.accountAliasById.get(txn.account) ?? 'Account')
    : (ctx.accountsById.get(txn.account)?.name ?? txn.account);

  const isIncome =
    options.maskIncome &&
    shield.isIncomeSourceTransaction(txn, ctx, options.knownOutflowMerchantKeys);
  const raw = shield.getRawMerchantText(txn, ctx);
  const merchant = isIncome ? MASKED_INCOME_LABEL : shield.scrubMerchant(raw).scrubbed;
  const category = txn.category ? (ctx.categoriesById.get(txn.category)?.name ?? null) : null;

  return {
    account: accountLabel,
    date: isStrict ? txn.date.slice(0, 7) : txn.date,
    merchant,
    category,
    cleared: Boolean(txn.cleared),
    hasImportedId: Boolean(txn.imported_id),
  };
}

/**
 * Locally scans transactions for:
 * 1. Same-account exact/near/possible duplicates (mergeable via Actual's native mergeTransactions)
 * 2. Cross-account unlinked internal transfers (flagged for UI linking, not same-account mergeable)
 */
export function findDuplicateCandidates(
  transactions: ActualTransaction[],
  ctx: LookupContext,
  shield: PrivacyShield,
  options: DuplicateDetectionOptions = {},
): { candidates: DuplicateCandidateRecord[]; excludedCount: number } {
  const maxDayGap = options.maxDayGap ?? 3;
  const includeUnlinkedTransfers = options.includeUnlinkedTransfers ?? true;
  const maxResults = options.maxResults ?? 50;

  const isStrict = shield.mode === 'strict';
  const currency = shield.currencySymbol;

  let excludedCount = 0;
  const eligible: ActualTransaction[] = [];

  for (const txn of transactions) {
    if (txn.is_parent || txn.is_child || txn.amount === 0) {
      continue;
    }
    const excl = shield.isExcludedTransaction(txn, ctx, { excludeP2P: false });
    if (excl.excluded) {
      excludedCount += 1;
      continue;
    }
    eligible.push(txn);
  }

  const rawRecords: Array<{
    sortScore: number;
    kind: DuplicateKind;
    confidence: DuplicateConfidence;
    mergeable: boolean;
    linkable: boolean;
    dayGap: number;
    direction: DuplicateCandidateView['direction'];
    amountCents: number;
    bothHaveDistinctBankIds?: boolean;
    budgetImpact?: TransferBudgetImpact;
    ambiguousMatch?: boolean;
    bothSidesCategorized?: boolean;
    reason: string;
    a: ActualTransaction;
    b: ActualTransaction;
  }> = [];

  // 1. Same-account duplicate detection grouped by (account, amount)
  const byAccountAmount = new Map<string, ActualTransaction[]>();
  for (const txn of eligible) {
    if (txn.transfer_id) continue;
    const key = `${txn.account}::${txn.amount}`;
    const bucket = byAccountAmount.get(key) ?? [];
    bucket.push(txn);
    byAccountAmount.set(key, bucket);
  }

  const usedInSameAccountPair = new Set<string>();

  for (const bucket of byAccountAmount.values()) {
    if (bucket.length < 2) continue;
    bucket.sort((x, y) => x.date.localeCompare(y.date) || x.id.localeCompare(y.id));

    for (let i = 0; i < bucket.length; i += 1) {
      const a = bucket[i];
      if (!a || usedInSameAccountPair.has(a.id)) continue;

      const scrubA = shield.scrubMerchant(shield.getRawMerchantText(a, ctx));

      for (let j = i + 1; j < bucket.length; j += 1) {
        const b = bucket[j];
        if (!b || usedInSameAccountPair.has(b.id)) continue;

        const gap = Math.abs(daysBetween(a.date, b.date));
        if (gap > maxDayGap) break; // sorted by date, so no further j can match

        const scrubB = shield.scrubMerchant(shield.getRawMerchantText(b, ctx));
        const samePayeeId = Boolean(a.payee && b.payee && a.payee === b.payee);
        const sameKey =
          scrubA.merchantKey === scrubB.merchantKey && scrubA.merchantKey !== 'unknown';
        const keyContains =
          scrubA.merchantKey !== 'unknown' &&
          scrubB.merchantKey !== 'unknown' &&
          (scrubA.merchantKey.includes(scrubB.merchantKey) ||
            scrubB.merchantKey.includes(scrubA.merchantKey));
        const jaccard = tokenJaccard(scrubA.merchantKey, scrubB.merchantKey);
        const oneUnknown = scrubA.merchantKey === 'unknown' || scrubB.merchantKey === 'unknown';
        const merchantSimilar = samePayeeId || sameKey || keyContains || jaccard >= 0.5;

        const bothImported = Boolean(a.imported_id && b.imported_id);
        const bothHaveDistinctBankIds = bothImported && a.imported_id !== b.imported_id;
        const oneManualOneImported = Boolean(a.imported_id) !== Boolean(b.imported_id);

        let kind: DuplicateKind | null = null;
        let confidence: DuplicateConfidence = 'low';
        let reason = '';

        if (gap === 0 && merchantSimilar) {
          kind = 'exact_duplicate';
          confidence = bothHaveDistinctBankIds ? 'medium' : 'high';
          reason = bothHaveDistinctBankIds
            ? 'Same account, date, amount, and merchant — note both have distinct bank import IDs (verify not two separate purchases).'
            : oneManualOneImported
              ? 'Same account, date, amount, and merchant with one bank-imported and one manual/CSV copy — strong merge candidate.'
              : 'Same account, date, amount, and merchant.';
        } else if (gap > 0 && merchantSimilar) {
          kind = 'near_duplicate';
          confidence = oneManualOneImported ? 'high' : bothHaveDistinctBankIds ? 'low' : 'medium';
          reason = `Same account, amount, and merchant ${gap} day(s) apart${
            oneManualOneImported ? ' (one bank-imported, one unlinked)' : ''
          }.`;
        } else if (gap === 0 || (oneUnknown && gap <= maxDayGap)) {
          kind = 'possible_duplicate';
          confidence = oneManualOneImported && gap === 0 ? 'medium' : 'low';
          reason = `Same account and exact amount ${
            gap === 0 ? 'on the same day' : `${gap} day(s) apart`
          } with different merchant text.`;
        }

        if (!kind) continue;

        usedInSameAccountPair.add(a.id);
        usedInSameAccountPair.add(b.id);

        const confRank = confidence === 'high' ? 3 : confidence === 'medium' ? 2 : 1;
        rawRecords.push({
          sortScore: confRank * 100 - gap,
          kind,
          confidence,
          mergeable: true,
          linkable: false,
          dayGap: gap,
          direction: a.amount >= 0 ? 'inflow' : 'outflow',
          amountCents: a.amount,
          ...(bothHaveDistinctBankIds ? { bothHaveDistinctBankIds: true } : {}),
          reason,
          a,
          b,
        });
        break;
      }
    }
  }

  // 2. Cross-account unlinked internal transfer detection (delegated to shared transfer engine)
  if (includeUnlinkedTransfers) {
    const { candidates: rawTransfers } = detectRawUnlinkedTransfers(eligible, ctx, shield, {
      maxDayGap,
      excludeTransactionIds: usedInSameAccountPair,
    });

    for (const xfer of rawTransfers) {
      rawRecords.push({
        sortScore: Math.min(150, xfer.sortScore),
        kind: 'unlinked_transfer',
        confidence: xfer.confidence,
        mergeable: false,
        linkable: true,
        dayGap: xfer.dayGap,
        direction: 'transfer',
        amountCents: xfer.amountCents,
        budgetImpact: xfer.budgetImpact,
        ...(xfer.ambiguousMatch ? { ambiguousMatch: true } : {}),
        ...(xfer.bothSidesCategorized ? { bothSidesCategorized: true } : {}),
        reason: xfer.reason,
        a: xfer.outflow,
        b: xfer.inflow,
      });
    }
  }

  rawRecords.sort((x, y) => y.sortScore - x.sortScore);
  const knownOutflowMerchantKeys = shield.buildOutflowMerchantKeys(eligible, ctx);

  const candidates: DuplicateCandidateRecord[] = rawRecords.slice(0, maxResults).map((rec, idx) => {
    const pairId = `D-${String(idx + 1).padStart(3, '0')}`;
    const { bucket } = bucketAmount(rec.amountCents, currency);
    const sideOpts = {
      maskIncome: rec.kind !== 'unlinked_transfer',
      knownOutflowMerchantKeys,
    };

    const view: DuplicateCandidateView = {
      pairId,
      kind: rec.kind,
      confidence: rec.confidence,
      mergeable: rec.mergeable,
      linkable: rec.linkable,
      dayGap: rec.dayGap,
      direction: rec.direction,
      ...(!isStrict ? { amount: formatCurrency(Math.abs(rec.amountCents), currency) } : {}),
      amountBucket: bucket,
      ...(rec.bothHaveDistinctBankIds ? { bothHaveDistinctBankIds: true } : {}),
      ...(rec.budgetImpact ? { budgetImpact: rec.budgetImpact } : {}),
      ...(rec.ambiguousMatch ? { ambiguousMatch: true } : {}),
      ...(rec.bothSidesCategorized ? { bothSidesCategorized: true } : {}),
      reason: rec.reason,
      transactions: [
        summarizeSide(rec.a, ctx, shield, sideOpts),
        summarizeSide(rec.b, ctx, shield, sideOpts),
      ],
    };

    return {
      view,
      transactionIds: [rec.a.id, rec.b.id],
      mergeable: rec.mergeable,
      linkable: rec.linkable,
      ...(rec.budgetImpact ? { budgetImpact: rec.budgetImpact } : {}),
    };
  });

  return { candidates, excludedCount };
}

/**
 * Locally scans transactions specifically for unlinked cross-account transfers,
 * returning opaque pair records (T-001...) compatible with DuplicateSessionStore and transfers_link.
 */
export function findUnlinkedTransferCandidates(
  transactions: ActualTransaction[],
  ctx: LookupContext,
  shield: PrivacyShield,
  options: TransferDetectionOptions = {},
): { candidates: DuplicateCandidateRecord[]; excludedCount: number } {
  const isStrict = shield.mode === 'strict';
  const currency = shield.currencySymbol;

  const { candidates: rawTransfers, excludedCount } = detectRawUnlinkedTransfers(
    transactions,
    ctx,
    shield,
    options,
  );

  const candidates: DuplicateCandidateRecord[] = rawTransfers.map((xfer, idx) => {
    const pairId = `T-${String(idx + 1).padStart(3, '0')}`;
    const { bucket } = bucketAmount(xfer.amountCents, currency);

    const view: DuplicateCandidateView = {
      pairId,
      kind: 'unlinked_transfer',
      confidence: xfer.confidence,
      mergeable: false,
      linkable: true,
      dayGap: xfer.dayGap,
      direction: 'transfer',
      ...(!isStrict ? { amount: formatCurrency(Math.abs(xfer.amountCents), currency) } : {}),
      amountBucket: bucket,
      budgetImpact: xfer.budgetImpact,
      ...(xfer.ambiguousMatch ? { ambiguousMatch: true } : {}),
      ...(xfer.bothSidesCategorized ? { bothSidesCategorized: true } : {}),
      reason: xfer.reason,
      transactions: [
        summarizeSide(xfer.outflow, ctx, shield),
        summarizeSide(xfer.inflow, ctx, shield),
      ],
    };

    return {
      view,
      transactionIds: [xfer.outflow.id, xfer.inflow.id],
      mergeable: false,
      linkable: true,
      budgetImpact: xfer.budgetImpact,
    };
  });

  return { candidates, excludedCount };
}

export interface DuplicateSession {
  sessionId: string;
  createdAt: number;
  expiresAt: number;
  pairsById: Map<string, DuplicateCandidateRecord>;
}

/**
 * Ephemeral in-memory session store linking opaque duplicate pair IDs (D-001...)
 * back to real Actual Budget transaction ID pairs without exposing raw IDs to the LLM.
 */
export class DuplicateSessionStore {
  private readonly sessions = new Map<string, DuplicateSession>();
  private readonly defaultTtlMs: number;
  private readonly nowFn: () => number;

  constructor(defaultTtlMs = 15 * 60 * 1000, nowFn: () => number = () => Date.now()) {
    this.defaultTtlMs = defaultTtlMs;
    this.nowFn = nowFn;
  }

  create(records: DuplicateCandidateRecord[], prefix: 'dup' | 'xfer' = 'dup'): DuplicateSession {
    this.pruneExpired();

    const sessionId = `${prefix}_${randomBytes(12).toString('base64url')}`;
    const now = this.nowFn();
    const session: DuplicateSession = {
      sessionId,
      createdAt: now,
      expiresAt: now + this.defaultTtlMs,
      pairsById: new Map(records.map((r) => [r.view.pairId, r])),
    };

    this.sessions.set(sessionId, session);
    return session;
  }

  get(sessionId: string): DuplicateSession {
    this.pruneExpired();

    const session = this.sessions.get(sessionId);
    if (!session || this.nowFn() > session.expiresAt) {
      this.sessions.delete(sessionId);
      throw new Error(
        `Scan session "${sessionId}" not found or expired. Run duplicates_find or transfers_find again.`,
      );
    }
    return session;
  }

  /**
   * Removes processed pairs (and any other pairs sharing a mutated transaction ID)
   * without discarding unrelated remaining pairs in the same session.
   */
  removePairs(
    sessionId: string,
    pairIds: Iterable<string>,
    touchedTransactionIds: Iterable<string> = [],
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    for (const pairId of pairIds) {
      session.pairsById.delete(pairId);
    }

    const touchedSet = new Set(touchedTransactionIds);
    if (touchedSet.size > 0) {
      for (const [pairId, record] of session.pairsById) {
        if (
          touchedSet.has(record.transactionIds[0]) ||
          touchedSet.has(record.transactionIds[1])
        ) {
          session.pairsById.delete(pairId);
        }
      }
    }

    if (session.pairsById.size === 0) {
      this.sessions.delete(sessionId);
    }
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
