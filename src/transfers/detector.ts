import type { ActualAccount, ActualTransaction } from '../actual/types.js';
import type { LookupContext, PrivacyShield } from '../privacy/shield.js';
import { daysBetween } from '../utils/dates.js';

export type TransferBudgetImpact =
  | 'on_budget_to_on_budget'
  | 'on_budget_to_off_budget'
  | 'off_budget_to_off_budget';

export type TransferConfidence = 'high' | 'medium' | 'low';

export interface TransferDetectionOptions {
  maxDayGap?: number;
  accountId?: string;
  fromAccountId?: string;
  toAccountId?: string;
  onlyUncategorized?: boolean;
  excludeTransactionIds?: ReadonlySet<string>;
  maxResults?: number;
}

export interface RawUnlinkedTransferCandidate {
  sortScore: number;
  confidence: TransferConfidence;
  dayGap: number;
  amountCents: number;
  budgetImpact: TransferBudgetImpact;
  hasTransferSignal: boolean;
  ambiguousMatch: boolean;
  bothSidesCategorized: boolean;
  reason: string;
  outflow: ActualTransaction;
  inflow: ActualTransaction;
}

const TRANSFER_KEYWORD_RE =
  /\b(transfer|xfer|tfr|trf|epay|autopay|auto[\s-]?pay|card\s+pay(?:ment)?|credit\s+card|payment\s+(?:received|thank\s+you)|thank\s+you|bpay|osko|payid|ach|internal|direct\s+debit|online\s+banking|internet\s+banking|bill\s+pay|cc\s+pay(?:ment)?|savings?|checking|cheque|funds\s+transfer|acct\s+transfer|bank\s+transfer)\b/i;

const GENERIC_ACCOUNT_TOKENS = new Set([
  'account',
  'acct',
  'bank',
  'card',
  'main',
  'personal',
  'joint',
  'everyday',
  'daily',
  'primary',
  'cash',
]);

function extractAccountTokens(account: ActualAccount | undefined): string[] {
  if (!account?.name) return [];
  return account.name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 4 && !/^\d+$/.test(token) && !GENERIC_ACCOUNT_TOKENS.has(token));
}

function getLocalSignalText(txn: ActualTransaction, ctx: LookupContext, shield: PrivacyShield): string {
  const merchant = shield.getRawMerchantText(txn, ctx);
  const notes = txn.notes ?? '';
  return `${merchant} ${notes}`.trim().toLowerCase();
}

function hasLocalTransferSignal(
  outTxn: ActualTransaction,
  inTxn: ActualTransaction,
  ctx: LookupContext,
  shield: PrivacyShield,
): boolean {
  const outText = getLocalSignalText(outTxn, ctx, shield);
  const inText = getLocalSignalText(inTxn, ctx, shield);

  if (TRANSFER_KEYWORD_RE.test(outText) || TRANSFER_KEYWORD_RE.test(inText)) {
    return true;
  }

  const outAcctTokens = extractAccountTokens(ctx.accountsById.get(outTxn.account));
  const inAcctTokens = extractAccountTokens(ctx.accountsById.get(inTxn.account));

  if (inAcctTokens.some((tok) => outText.includes(tok))) {
    return true;
  }
  if (outAcctTokens.some((tok) => inText.includes(tok))) {
    return true;
  }

  return false;
}

function classifyBudgetImpact(
  fromAccount: ActualAccount | undefined,
  toAccount: ActualAccount | undefined,
): TransferBudgetImpact {
  const fromOff = Boolean(fromAccount?.offbudget);
  const toOff = Boolean(toAccount?.offbudget);
  if (!fromOff && !toOff) return 'on_budget_to_on_budget';
  if (fromOff && toOff) return 'off_budget_to_off_budget';
  return 'on_budget_to_off_budget';
}

/**
 * Locally matches opposite-signed, equal-magnitude transactions across different
 * accounts that do not yet have a native Actual Budget `transfer_id` link.
 *
 * Uses global score-ordered 1-to-1 greedy matching so closer / higher-signal pairs
 * are never stolen by weaker matches, and computes all keyword/account heuristics
 * strictly locally without exposing raw payee or note text.
 */
export function detectRawUnlinkedTransfers(
  transactions: ActualTransaction[],
  ctx: LookupContext,
  shield: PrivacyShield,
  options: TransferDetectionOptions = {},
): { candidates: RawUnlinkedTransferCandidate[]; excludedCount: number } {
  const maxDayGap = options.maxDayGap ?? 5;
  const { accountId, fromAccountId, toAccountId, onlyUncategorized = false, excludeTransactionIds } =
    options;

  let excludedCount = 0;
  const outflowsByAbs = new Map<number, ActualTransaction[]>();
  const inflowsByAbs = new Map<number, ActualTransaction[]>();

  for (const txn of transactions) {
    if (txn.is_parent || txn.is_child || txn.amount === 0 || txn.transfer_id) {
      continue;
    }
    if (excludeTransactionIds?.has(txn.id)) {
      continue;
    }
    const excl = shield.isExcludedTransaction(txn, ctx, { excludeP2P: false });
    if (excl.excluded) {
      excludedCount += 1;
      continue;
    }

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

  const allCandidates: RawUnlinkedTransferCandidate[] = [];

  for (const [absAmount, outflows] of outflowsByAbs) {
    const inflows = inflowsByAbs.get(absAmount);
    if (!inflows || inflows.length === 0) continue;

    interface ScoredEdge {
      outTxn: ActualTransaction;
      inTxn: ActualTransaction;
      dayGap: number;
      confidence: TransferConfidence;
      confRank: number;
      hasTransferSignal: boolean;
      bothSidesCategorized: boolean;
      budgetImpact: TransferBudgetImpact;
    }

    const edges: ScoredEdge[] = [];
    const outflowDegree = new Map<string, number>();
    const inflowDegree = new Map<string, number>();

    for (const outTxn of outflows) {
      if (fromAccountId && outTxn.account !== fromAccountId) continue;

      for (const inTxn of inflows) {
        if (inTxn.account === outTxn.account) continue;
        if (toAccountId && inTxn.account !== toAccountId) continue;
        if (accountId && outTxn.account !== accountId && inTxn.account !== accountId) continue;
        if (onlyUncategorized && outTxn.category && inTxn.category) continue;

        const dayGap = Math.abs(daysBetween(outTxn.date, inTxn.date));
        if (dayGap > maxDayGap) continue;

        const hasTransferSignal = hasLocalTransferSignal(outTxn, inTxn, ctx, shield);
        const bothSidesCategorized = Boolean(outTxn.category && inTxn.category);
        const budgetImpact = classifyBudgetImpact(
          ctx.accountsById.get(outTxn.account),
          ctx.accountsById.get(inTxn.account),
        );

        let confidence: TransferConfidence;
        if (
          (dayGap <= 1 && !bothSidesCategorized) ||
          (dayGap <= 3 && hasTransferSignal && !bothSidesCategorized)
        ) {
          confidence = 'high';
        } else if (
          (dayGap <= 3 && !bothSidesCategorized) ||
          (dayGap <= 5 && hasTransferSignal) ||
          (dayGap <= 1 && bothSidesCategorized)
        ) {
          confidence = 'medium';
        } else {
          confidence = 'low';
        }

        const confRank = confidence === 'high' ? 3 : confidence === 'medium' ? 2 : 1;

        edges.push({
          outTxn,
          inTxn,
          dayGap,
          confidence,
          confRank,
          hasTransferSignal,
          bothSidesCategorized,
          budgetImpact,
        });

        outflowDegree.set(outTxn.id, (outflowDegree.get(outTxn.id) ?? 0) + 1);
        inflowDegree.set(inTxn.id, (inflowDegree.get(inTxn.id) ?? 0) + 1);
      }
    }

    // Prefer higher confidence, smaller date gap, transfer keyword/account match, then newest date
    edges.sort(
      (a, b) =>
        b.confRank - a.confRank ||
        a.dayGap - b.dayGap ||
        Number(b.hasTransferSignal) - Number(a.hasTransferSignal) ||
        Number(a.bothSidesCategorized) - Number(b.bothSidesCategorized) ||
        b.outTxn.date.localeCompare(a.outTxn.date) ||
        a.outTxn.id.localeCompare(b.outTxn.id) ||
        a.inTxn.id.localeCompare(b.inTxn.id),
    );

    const usedOut = new Set<string>();
    const usedIn = new Set<string>();

    for (const edge of edges) {
      if (usedOut.has(edge.outTxn.id) || usedIn.has(edge.inTxn.id)) continue;
      usedOut.add(edge.outTxn.id);
      usedIn.add(edge.inTxn.id);

      const ambiguousMatch =
        (outflowDegree.get(edge.outTxn.id) ?? 0) > 1 ||
        (inflowDegree.get(edge.inTxn.id) ?? 0) > 1;

      const reasonParts = [
        `Opposite-signed equal amounts across two accounts ${
          edge.dayGap === 0 ? 'on the same day' : `${edge.dayGap} day(s) apart`
        } with no transfer link`,
      ];
      if (edge.hasTransferSignal) {
        reasonParts.push('matching local transfer/account signal');
      }
      if (ambiguousMatch) {
        reasonParts.push('multiple same-amount candidates exist in window — verify pairing');
      }
      if (edge.bothSidesCategorized) {
        reasonParts.push('both sides currently have categories assigned');
      }
      const reason = `${reasonParts.join('; ')}. Link as a native Transfer with transfers_link rather than merging.`;

      allCandidates.push({
        sortScore: edge.confRank * 100 - edge.dayGap * 5 + (edge.hasTransferSignal ? 10 : 0),
        confidence: edge.confidence,
        dayGap: edge.dayGap,
        amountCents: absAmount,
        budgetImpact: edge.budgetImpact,
        hasTransferSignal: edge.hasTransferSignal,
        ambiguousMatch,
        bothSidesCategorized: edge.bothSidesCategorized,
        reason,
        outflow: edge.outTxn,
        inflow: edge.inTxn,
      });
    }
  }

  allCandidates.sort(
    (a, b) =>
      b.sortScore - a.sortScore ||
      b.outflow.date.localeCompare(a.outflow.date) ||
      a.outflow.id.localeCompare(b.outflow.id),
  );

  const limited =
    options.maxResults !== undefined ? allCandidates.slice(0, options.maxResults) : allCandidates;

  return { candidates: limited, excludedCount };
}
