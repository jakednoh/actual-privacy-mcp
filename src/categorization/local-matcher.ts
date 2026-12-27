import type { ActualRule, ActualTransaction } from '../actual/types.js';
import { MASKED_INCOME_LABEL } from '../privacy/scrubber.js';
import type { LookupContext, PrivacyShield } from '../privacy/shield.js';

export interface LocalMatchOptions {
  minOccurrences?: number;
  minAgreement?: number;
}

export interface LocalCategoryMatch {
  transaction: ActualTransaction;
  merchantKey: string;
  scrubbedMerchant: string;
  categoryId: string;
  categoryName: string;
  source: 'existing_rule' | 'historical_consensus';
  confidence: number;
  supportingCount: number;
}

export interface LocalMatchResult {
  matched: LocalCategoryMatch[];
  unmatched: ActualTransaction[];
}

function ruleMatchesTransaction(
  rule: ActualRule,
  txn: ActualTransaction,
  rawMerchant: string,
): string | null {
  const setCategoryAction = rule.actions.find(
    (a) => a.op === 'set' && a.field === 'category' && typeof a.value === 'string',
  );
  if (!setCategoryAction || typeof setCategoryAction.value !== 'string') {
    return null;
  }

  if (rule.conditions.length === 0) {
    return null;
  }

  const normalizedRaw = rawMerchant.toLowerCase();
  const evaluateCondition = (cond: ActualRule['conditions'][number]): boolean => {
    if (cond.field === 'imported_payee' || cond.field === 'payee_name') {
      const target = String(cond.value ?? '').toLowerCase();
      if (!target) return false;
      if (cond.op === 'is') return normalizedRaw === target;
      if (cond.op === 'contains') return normalizedRaw.includes(target);
      if (cond.op === 'doesNotContain') return !normalizedRaw.includes(target);
      return false;
    }
    if (cond.field === 'payee' && typeof cond.value === 'string') {
      if (cond.op === 'is') return txn.payee === cond.value;
      if (cond.op === 'isNot') return txn.payee !== cond.value;
      return false;
    }
    return false;
  };

  const results = rule.conditions.map(evaluateCondition);
  const matched =
    rule.conditionsOp === 'or' ? results.some(Boolean) : results.every(Boolean);

  return matched ? setCategoryAction.value : null;
}

/**
 * Tier 0 Local Matcher: resolves uncategorized transactions 100% locally
 * using existing Actual rules and historical payee->category consensus
 * before anything is ever prepared for an LLM.
 */
export function matchTransactionsLocally(
  uncategorized: ActualTransaction[],
  historicalCategorized: ActualTransaction[],
  rules: ActualRule[],
  ctx: LookupContext,
  shield: PrivacyShield,
  options: LocalMatchOptions = {},
): LocalMatchResult {
  const minOccurrences = options.minOccurrences ?? 3;
  const minAgreement = options.minAgreement ?? 0.9;

  // Build merchantKey -> category histogram from historical categorized transactions
  const histogram = new Map<string, Map<string, number>>();

  for (const txn of historicalCategorized) {
    if (!txn.category || txn.transfer_id || txn.is_parent || txn.is_child) {
      continue;
    }
    if (!ctx.categoriesById.has(txn.category)) {
      continue;
    }
    const raw = shield.getRawMerchantText(txn, ctx);
    const { merchantKey, isP2P } = shield.scrubMerchant(raw);
    if (!merchantKey || merchantKey === 'unknown' || isP2P) {
      continue;
    }

    let counts = histogram.get(merchantKey);
    if (!counts) {
      counts = new Map();
      histogram.set(merchantKey, counts);
    }
    counts.set(txn.category, (counts.get(txn.category) ?? 0) + 1);
  }

  // Compute unanimous / high-consensus merchant -> category lookup
  const consensusByMerchant = new Map<
    string,
    { categoryId: string; ratio: number; count: number }
  >();

  for (const [merchantKey, counts] of histogram) {
    let total = 0;
    let topCategoryId = '';
    let topCount = 0;
    for (const [catId, count] of counts) {
      total += count;
      if (count > topCount) {
        topCount = count;
        topCategoryId = catId;
      }
    }
    if (total >= minOccurrences && topCategoryId) {
      const ratio = topCount / total;
      if (ratio >= minAgreement) {
        consensusByMerchant.set(merchantKey, {
          categoryId: topCategoryId,
          ratio,
          count: total,
        });
      }
    }
  }

  const matched: LocalCategoryMatch[] = [];
  const unmatched: ActualTransaction[] = [];

  for (const txn of uncategorized) {
    const raw = shield.getRawMerchantText(txn, ctx);
    const scrub = shield.scrubMerchant(raw);

    // 1. Check existing Actual Budget rules first
    let matchedCategoryId: string | null = null;
    for (const rule of rules) {
      const catId = ruleMatchesTransaction(rule, txn, raw);
      if (catId && ctx.categoriesById.has(catId)) {
        matchedCategoryId = catId;
        break;
      }
    }

    if (matchedCategoryId) {
      const cat = ctx.categoriesById.get(matchedCategoryId);
      if (cat) {
        const displayMerchant =
          shield.mode !== 'full' && cat.is_income ? MASKED_INCOME_LABEL : scrub.scrubbed;
        matched.push({
          transaction: txn,
          merchantKey: scrub.merchantKey,
          scrubbedMerchant: displayMerchant,
          categoryId: cat.id,
          categoryName: cat.name,
          source: 'existing_rule',
          confidence: 1,
          supportingCount: 1,
        });
        continue;
      }
    }

    // 2. Check historical payee/merchant consensus
    const consensus = consensusByMerchant.get(scrub.merchantKey);
    if (consensus) {
      const cat = ctx.categoriesById.get(consensus.categoryId);
      if (cat) {
        const displayMerchant =
          shield.mode !== 'full' && cat.is_income ? MASKED_INCOME_LABEL : scrub.scrubbed;
        matched.push({
          transaction: txn,
          merchantKey: scrub.merchantKey,
          scrubbedMerchant: displayMerchant,
          categoryId: cat.id,
          categoryName: cat.name,
          source: 'historical_consensus',
          confidence: Number(consensus.ratio.toFixed(3)),
          supportingCount: consensus.count,
        });
        continue;
      }
    }

    unmatched.push(txn);
  }

  return { matched, unmatched };
}
