import { randomBytes } from 'node:crypto';
import type { ActualTransaction } from '../actual/types.js';
import { bucketAmount, formatCurrency } from '../privacy/scrubber.js';
import type { LookupContext, PrivacyShield } from '../privacy/shield.js';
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
  pairId: string; // Opaque ID like D-001
  kind: DuplicateKind;
  confidence: DuplicateConfidence;
  mergeable: boolean;
  dayGap: number;
  direction: 'inflow' | 'outflow' | 'transfer';
  amount?: string;
  amountBucket: string;
  bothHaveDistinctBankIds?: boolean;
  reason: string;
  transactions: [DuplicateSideSummary, DuplicateSideSummary];
}

export interface DuplicateCandidateRecord {
  view: DuplicateCandidateView;
  transactionIds: [string, string];
  mergeable: boolean;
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
): DuplicateSideSummary {
  const isStrict = shield.mode === 'strict';
  const accountLabel = isStrict
    ? (ctx.accountAliasById.get(txn.account) ?? 'Account')
    : (ctx.accountsById.get(txn.account)?.name ?? txn.account);

  const raw = shield.getRawMerchantText(txn, ctx);
  const merchant = shield.scrubMerchant(raw).scrubbed;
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
    dayGap: number;
    direction: DuplicateCandidateView['direction'];
    amountCents: number;
    bothHaveDistinctBankIds?: boolean;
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

  // 2. Cross-account unlinked internal transfer detection
  if (includeUnlinkedTransfers) {
    const outflowsByAbs = new Map<number, ActualTransaction[]>();
    const inflowsByAbs = new Map<number, ActualTransaction[]>();

    for (const txn of eligible) {
      if (txn.transfer_id || usedInSameAccountPair.has(txn.id)) continue;
      const abs = Math.abs(txn.amount);
      if (txn.amount < 0) {
        const list = outflowsByAbs.get(abs) ?? [];
        list.push(txn);
        outflowsByAbs.set(abs, list);
      } else {
        const list = inflowsByAbs.get(abs) ?? [];
        list.push(txn);
        inflowsByAbs.set(abs, list);
      }
    }

    const usedInflowIds = new Set<string>();

    for (const [absAmount, outflows] of outflowsByAbs) {
      const inflows = inflowsByAbs.get(absAmount);
      if (!inflows || inflows.length === 0) continue;

      outflows.sort((x, y) => x.date.localeCompare(y.date));

      for (const outTxn of outflows) {
        let bestInflow: ActualTransaction | null = null;
        let bestGap = Number.POSITIVE_INFINITY;

        for (const inTxn of inflows) {
          if (usedInflowIds.has(inTxn.id)) continue;
          if (inTxn.account === outTxn.account) continue;
          const gap = Math.abs(daysBetween(outTxn.date, inTxn.date));
          if (gap <= maxDayGap && gap < bestGap) {
            bestGap = gap;
            bestInflow = inTxn;
          }
        }

        if (bestInflow) {
          usedInflowIds.add(bestInflow.id);
          rawRecords.push({
            sortScore: 150 - bestGap,
            kind: 'unlinked_transfer',
            confidence: bestGap <= 1 ? 'high' : 'medium',
            mergeable: false,
            dayGap: bestGap,
            direction: 'transfer',
            amountCents: absAmount,
            reason: `Opposite-signed equal amounts across two accounts ${
              bestGap === 0 ? 'on the same day' : `${bestGap} day(s) apart`
            } with no transfer link. Link as a Transfer in Actual Budget UI rather than merging.`,
            a: outTxn,
            b: bestInflow,
          });
        }
      }
    }
  }

  rawRecords.sort((x, y) => y.sortScore - x.sortScore);

  const candidates: DuplicateCandidateRecord[] = rawRecords.slice(0, maxResults).map((rec, idx) => {
    const pairId = `D-${String(idx + 1).padStart(3, '0')}`;
    const { bucket } = bucketAmount(rec.amountCents, currency);

    const view: DuplicateCandidateView = {
      pairId,
      kind: rec.kind,
      confidence: rec.confidence,
      mergeable: rec.mergeable,
      dayGap: rec.dayGap,
      direction: rec.direction,
      ...(!isStrict ? { amount: formatCurrency(Math.abs(rec.amountCents), currency) } : {}),
      amountBucket: bucket,
      ...(rec.bothHaveDistinctBankIds ? { bothHaveDistinctBankIds: true } : {}),
      reason: rec.reason,
      transactions: [
        summarizeSide(rec.a, ctx, shield),
        summarizeSide(rec.b, ctx, shield),
      ],
    };

    return {
      view,
      transactionIds: [rec.a.id, rec.b.id],
      mergeable: rec.mergeable,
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

  create(records: DuplicateCandidateRecord[]): DuplicateSession {
    this.pruneExpired();

    const sessionId = `dup_${randomBytes(12).toString('base64url')}`;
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
        `Duplicate scan session "${sessionId}" not found or expired. Run duplicates_find again.`,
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
