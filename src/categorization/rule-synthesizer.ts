import type { ActualNewRule, ActualRule, ActualTransaction } from '../actual/types.js';
import type { LookupContext, PrivacyShield } from '../privacy/shield.js';

export interface ProposedRule {
  matchField: 'imported_payee' | 'payee';
  matchOp: 'contains' | 'is';
  matchValue: string;
  categoryId: string;
  categoryName: string;
  cleanPayeeName?: string;
  stage: 'pre' | 'default';
  conflict?: {
    existingRuleId: string;
    existingCategoryId?: string;
    existingCategoryName?: string;
    reason: string;
  };
  supportingTransactionCount?: number;
}

const DISALLOWED_PATTERNS = new Set([
  'unknown',
  'unknown_merchant',
  'income',
  '[p2p_transfer]',
  '[redacted]',
  '[card]',
  '[account]',
  '[email]',
  '[phone]',
  '[iban]',
  '[url]',
]);

/**
 * Extracts a safe, reusable merchant substring from a scrubbed merchant label
 * suitable for an Actual Budget `imported_payee contains` rule.
 */
export function extractRuleMatchPattern(scrubbedMerchant: string): string | null {
  const cleaned = scrubbedMerchant
    .replace(/\[[A-Z0-9_]+\]/g, ' ')
    .replace(/(?:\b(?:store|branch|shop|unit|no\.?)|#)\s*\d{1,6}\b/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/\s+\d{3,5}$/g, '')
    .trim();

  if (cleaned.length < 3) {
    return null;
  }
  if (DISALLOWED_PATTERNS.has(cleaned.toLowerCase())) {
    return null;
  }
  return cleaned;
}

/**
 * Checks whether an existing Actual Budget rule already matches the same
 * imported_payee / payee pattern to prevent duplicate or conflicting rules.
 */
export function detectRuleConflict(
  existingRules: ActualRule[],
  matchField: 'imported_payee' | 'payee',
  matchValue: string,
  targetCategoryId: string,
  ctx: LookupContext,
): ProposedRule['conflict'] | undefined {
  const lowerTarget = matchValue.trim().toLowerCase();

  for (const rule of existingRules) {
    const matchingCond = rule.conditions.find(
      (c) =>
        (c.field === matchField || c.field === 'imported_payee') &&
        (c.op === 'contains' || c.op === 'is') &&
        typeof c.value === 'string' &&
        (c.value.trim().toLowerCase() === lowerTarget ||
          lowerTarget.includes(c.value.trim().toLowerCase()) ||
          c.value.trim().toLowerCase().includes(lowerTarget)),
    );

    if (!matchingCond) continue;

    const catAction = rule.actions.find(
      (a) => a.op === 'set' && a.field === 'category' && typeof a.value === 'string',
    );
    const existingCatId = typeof catAction?.value === 'string' ? catAction.value : undefined;
    const existingCatName = existingCatId
      ? ctx.categoriesById.get(existingCatId)?.name
      : undefined;

    if (existingCatId === targetCategoryId) {
      return {
        existingRuleId: rule.id,
        existingCategoryId: existingCatId,
        existingCategoryName: existingCatName,
        reason: `An existing rule already maps "${String(matchingCond.value)}" to "${existingCatName ?? existingCatId}".`,
      };
    }

    return {
      existingRuleId: rule.id,
      existingCategoryId: existingCatId,
      existingCategoryName: existingCatName,
      reason: `Overlapping rule already matches "${String(matchingCond.value)}"${
        existingCatName ? ` -> "${existingCatName}"` : ''
      }.`,
    };
  }

  return undefined;
}

/**
 * Builds an Actual Budget API rule payload from a validated proposed rule.
 */
export function buildActualRulePayload(
  proposal: ProposedRule,
  resolvedPayeeId?: string,
): ActualNewRule {
  const actions: ActualNewRule['actions'] = [];

  if (resolvedPayeeId) {
    actions.push({
      op: 'set',
      field: 'payee',
      value: resolvedPayeeId,
    });
  }

  actions.push({
    op: 'set',
    field: 'category',
    value: proposal.categoryId,
  });

  return {
    stage: proposal.stage,
    conditionsOp: 'and',
    conditions: [
      {
        field: proposal.matchField,
        op: proposal.matchOp,
        value: proposal.matchValue,
      },
    ],
    actions,
  };
}

/**
 * Mines historical categorized transactions locally to propose native Actual Budget rules
 * for recurring merchants that don't yet have a matching rule.
 */
export function proposeRulesFromHistory(
  historicalTransactions: ActualTransaction[],
  existingRules: ActualRule[],
  ctx: LookupContext,
  shield: PrivacyShield,
  options: { minOccurrences?: number; minAgreement?: number; maxProposals?: number } = {},
): ProposedRule[] {
  const minOccurrences = options.minOccurrences ?? 3;
  const minAgreement = options.minAgreement ?? 0.9;
  const maxProposals = options.maxProposals ?? 25;

  const merchantStats = new Map<
    string,
    {
      labels: Map<string, number>;
      categories: Map<string, number>;
      total: number;
    }
  >();

  for (const txn of historicalTransactions) {
    if (!txn.category || txn.transfer_id || txn.is_parent || txn.is_child) {
      continue;
    }
    const category = ctx.categoriesById.get(txn.category);
    if (!category) {
      continue;
    }
    // Layer 1: Never expose income sources as proposed rule match patterns in strict/balanced modes
    if (shield.mode !== 'full' && category.is_income) {
      continue;
    }
    const exclusion = shield.isExcludedTransaction(txn, ctx, { excludeP2P: true });
    if (exclusion.excluded) {
      continue;
    }

    const raw = shield.getRawMerchantText(txn, ctx);
    const scrub = shield.scrubMerchant(raw);
    if (!scrub.merchantKey || scrub.merchantKey === 'unknown' || scrub.isP2P) {
      continue;
    }

    let stats = merchantStats.get(scrub.merchantKey);
    if (!stats) {
      stats = { labels: new Map(), categories: new Map(), total: 0 };
      merchantStats.set(scrub.merchantKey, stats);
    }
    stats.total += 1;
    stats.labels.set(scrub.scrubbed, (stats.labels.get(scrub.scrubbed) ?? 0) + 1);
    stats.categories.set(txn.category, (stats.categories.get(txn.category) ?? 0) + 1);
  }

  const proposals: ProposedRule[] = [];

  for (const [, stats] of merchantStats) {
    if (stats.total < minOccurrences) continue;

    const topCat = [...stats.categories.entries()].sort((a, b) => b[1] - a[1])[0];
    if (!topCat) continue;
    const [categoryId, topCount] = topCat;
    if (topCount / stats.total < minAgreement) continue;

    const category = ctx.categoriesById.get(categoryId);
    if (!category) continue;

    const topLabel = [...stats.labels.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!topLabel) continue;

    const matchValue = extractRuleMatchPattern(topLabel);
    if (!matchValue) continue;

    const conflict = detectRuleConflict(
      existingRules,
      'imported_payee',
      matchValue,
      categoryId,
      ctx,
    );
    // Only propose net-new rules without existing coverage
    if (conflict) continue;

    proposals.push({
      matchField: 'imported_payee',
      matchOp: 'contains',
      matchValue,
      categoryId,
      categoryName: category.name,
      stage: 'default',
      supportingTransactionCount: stats.total,
    });
  }

  return proposals
    .sort((a, b) => (b.supportingTransactionCount ?? 0) - (a.supportingTransactionCount ?? 0))
    .slice(0, maxProposals);
}
