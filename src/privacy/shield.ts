import type {
  ActualAccount,
  ActualCategory,
  ActualPayee,
  ActualSchedule,
  ActualTransaction,
} from '../actual/types.js';
import type { AppConfig, PrivacyMode } from '../config.js';
import {
  bucketAmount,
  formatCurrency,
  isIncomeKeywordText,
  MASKED_INCOME_LABEL,
  scrubMerchantText,
  type ScrubResult,
} from './scrubber.js';

export interface LookupContext {
  accountsById: Map<string, ActualAccount>;
  categoriesById: Map<string, ActualCategory>;
  payeesById: Map<string, ActualPayee>;
  accountAliasById: Map<string, string>;
}

export interface SanitizedAccount {
  id: string;
  name: string;
  type: string;
  offbudget: boolean;
  closed: boolean;
  balance?: string;
  balanceCents?: number;
}

export interface SanitizedTransaction {
  id?: string;
  date: string; // YYYY-MM in strict mode, YYYY-MM-DD in balanced/full
  account: string;
  merchant: string;
  category: string | null;
  direction: 'inflow' | 'outflow';
  amount?: string;
  amountCents?: number;
  amountBucket?: string;
  notes?: string | null;
  cleared?: boolean;
  redactedFields: string[];
}

export interface MerchantStub {
  stubId: string; // Opaque ID like M-001
  merchant: string; // Scrubbed merchant label (or "Income" when income-masked)
  direction: 'inflow' | 'outflow' | 'mixed';
  amountBucket: string;
  transactionCount: number;
  incomeMasked?: boolean;
}

export interface MerchantStubGroup {
  stub: MerchantStub;
  merchantKey: string;
  sampleRawPattern: string;
  isIncomeMasked: boolean;
  transactions: ActualTransaction[];
}

export function buildLookupContext(
  accounts: ActualAccount[],
  categories: ActualCategory[],
  payees: ActualPayee[],
): LookupContext {
  const accountsById = new Map(accounts.map((a) => [a.id, a]));
  const categoriesById = new Map(categories.map((c) => [c.id, c]));
  const payeesById = new Map(payees.map((p) => [p.id, p]));

  const accountAliasById = new Map<string, string>();
  const typeCounters = new Map<string, number>();

  for (const acct of accounts) {
    const label = acct.offbudget ? 'OffBudget' : (acct.type ?? 'Account');
    const cleanLabel = label.replace(/[^a-zA-Z0-9]/g, '') || 'Account';
    const nextNum = (typeCounters.get(cleanLabel) ?? 0) + 1;
    typeCounters.set(cleanLabel, nextNum);
    accountAliasById.set(acct.id, `${cleanLabel}-${nextNum}`);
  }

  return { accountsById, categoriesById, payeesById, accountAliasById };
}

export class PrivacyShield {
  private readonly config: AppConfig;
  private readonly sensitiveCategorySet: Set<string>;
  private readonly sensitiveAccountSet: Set<string>;

  constructor(config: AppConfig) {
    this.config = config;
    this.sensitiveCategorySet = new Set(
      config.sensitiveCategories.map((c) => c.trim().toLowerCase()),
    );
    this.sensitiveAccountSet = new Set(
      config.sensitiveAccounts.map((a) => a.trim().toLowerCase()),
    );
  }

  get mode(): PrivacyMode {
    return this.config.privacyMode;
  }

  get currencySymbol(): string {
    return this.config.currencySymbol;
  }

  /** Resolves raw merchant label from payee table, payee_name, or imported_payee. */
  getRawMerchantText(txn: ActualTransaction, ctx: LookupContext): string {
    const payeeName = txn.payee ? ctx.payeesById.get(txn.payee)?.name : undefined;
    return (txn.imported_payee || payeeName || txn.payee_name || '').trim();
  }

  /** Scrubs merchant text according to active privacy mode. */
  scrubMerchant(raw: string | null | undefined): ScrubResult {
    if (this.config.privacyMode === 'full') {
      const text = (raw ?? '').trim() || 'UNKNOWN_MERCHANT';
      const base = scrubMerchantText(text, [], []);
      return {
        scrubbed: text,
        merchantKey: base.merchantKey,
        isP2P: base.isP2P,
        isAccountOnly: base.isAccountOnly,
        redactedCategories: [],
      };
    }
    return scrubMerchantText(raw, this.config.sensitivePatterns, this.config.redactedLocations);
  }

  /**
   * Builds a local lookup set of merchant keys that have appeared as outflows in
   * transaction history, used by Layer 2A to distinguish retail refunds from
   * sensitive income sources.
   */
  buildOutflowMerchantKeys(
    transactions: ActualTransaction[],
    ctx: LookupContext,
  ): Set<string> {
    const keys = new Set<string>();
    for (const txn of transactions) {
      if (txn.amount >= 0 || txn.transfer_id || txn.is_parent) continue;
      const raw = this.getRawMerchantText(txn, ctx);
      const scrub = this.scrubMerchant(raw);
      if (
        scrub.merchantKey &&
        scrub.merchantKey !== 'unknown' &&
        !scrub.isP2P &&
        !scrub.isAccountOnly
      ) {
        keys.add(scrub.merchantKey);
      }
    }
    return keys;
  }

  /**
   * Determines whether a transaction's payer/merchant should be masked as "Income"
   * under Layer 1 (already-categorized income) or Layer 2A (smart refund vs. income
   * split for uncategorized inflows + payroll/income keywords + ACTUAL_INCOME_PATTERNS).
   * Active in both `strict` and `balanced` modes; disabled in `full` mode.
   */
  isIncomeSourceTransaction(
    txn: ActualTransaction,
    ctx: LookupContext,
    knownOutflowMerchantKeys?: ReadonlySet<string>,
  ): boolean {
    if (this.config.privacyMode === 'full') return false;
    if (txn.transfer_id) return false;

    const category = txn.category ? ctx.categoriesById.get(txn.category) : undefined;
    // Layer 1: Any transaction categorized under an Actual `is_income` category
    if (category?.is_income) {
      return true;
    }

    if (txn.amount <= 0) {
      return false;
    }

    const raw = this.getRawMerchantText(txn, ctx);
    const notes = txn.notes ?? '';

    // Explicit user-configured income patterns
    for (const pattern of this.config.incomePatterns) {
      if (pattern.test(raw) || (notes && pattern.test(notes))) {
        return true;
      }
    }

    // Payroll / salary / dividend / tax / benefit keywords always indicate income
    if (isIncomeKeywordText(raw)) {
      return true;
    }

    // Already categorized into an expense category (e.g., refund under Groceries/Shopping)
    if (category && !category.is_income) {
      return false;
    }

    // Layer 2A: Uncategorized inflow — allow through only if it matches a known retail outflow merchant (refund)
    if (knownOutflowMerchantKeys) {
      const scrub = this.scrubMerchant(raw);
      if (
        scrub.merchantKey &&
        scrub.merchantKey !== 'unknown' &&
        !scrub.isP2P &&
        !scrub.isAccountOnly &&
        knownOutflowMerchantKeys.has(scrub.merchantKey)
      ) {
        return false;
      }
    }

    return true;
  }

  /**
   * Returns a privacy-safe label for an Actual Budget schedule (Layer 1: masks
   * positive-amount/inflow schedules as "Income" in strict & balanced modes).
   */
  scrubScheduleLabel(schedule: ActualSchedule, ctx: LookupContext): string {
    const rawPayee = schedule.payee ? ctx.payeesById.get(schedule.payee)?.name : undefined;
    const rawLabel = (rawPayee || schedule.name || 'Scheduled Transaction').trim();
    if (this.config.privacyMode !== 'full' && schedule.amountCents > 0) {
      return MASKED_INCOME_LABEL;
    }
    return this.scrubMerchant(rawLabel).scrubbed;
  }

  /** Checks whether a transaction should be withheld from LLM context due to exclusions. */
  isExcludedTransaction(
    txn: ActualTransaction,
    ctx: LookupContext,
    options: { excludeP2P?: boolean } = {},
  ): { excluded: boolean; reason?: string } {
    const account = ctx.accountsById.get(txn.account);
    if (account && this.sensitiveAccountSet.has(account.name.trim().toLowerCase())) {
      return { excluded: true, reason: 'sensitive_account' };
    }

    if (txn.category) {
      const category = ctx.categoriesById.get(txn.category);
      if (category && this.sensitiveCategorySet.has(category.name.trim().toLowerCase())) {
        return { excluded: true, reason: 'sensitive_category' };
      }
    }

    const rawMerchant = this.getRawMerchantText(txn, ctx);
    const notes = txn.notes ?? '';

    for (const pattern of this.config.sensitivePatterns) {
      if (pattern.test(rawMerchant) || (notes && pattern.test(notes))) {
        return { excluded: true, reason: 'sensitive_pattern' };
      }
    }

    if (options.excludeP2P && this.config.privacyMode !== 'full') {
      const scrubbed = scrubMerchantText(rawMerchant, this.config.sensitivePatterns);
      if (scrubbed.isP2P) {
        return { excluded: true, reason: 'p2p_transfer' };
      }
      if (scrubbed.isAccountOnly) {
        return { excluded: true, reason: 'account_transfer' };
      }
    }

    return { excluded: false };
  }

  /** Checks if an account itself is excluded from LLM exposure. */
  isExcludedAccount(account: ActualAccount): boolean {
    return this.sensitiveAccountSet.has(account.name.trim().toLowerCase());
  }

  /** Checks if a category is marked sensitive. */
  isExcludedCategory(category: ActualCategory): boolean {
    return this.sensitiveCategorySet.has(category.name.trim().toLowerCase());
  }

  sanitizeAccount(account: ActualAccount, ctx: LookupContext): SanitizedAccount {
    const isStrict = this.config.privacyMode === 'strict';
    const alias = ctx.accountAliasById.get(account.id) ?? 'Account';

    return {
      id: isStrict ? alias : account.id,
      name: isStrict ? alias : account.name,
      type: account.type ?? (account.offbudget ? 'offbudget' : 'onbudget'),
      offbudget: account.offbudget,
      closed: account.closed,
      ...(account.balance !== undefined
        ? {
            balance: formatCurrency(account.balance, this.config.currencySymbol),
            balanceCents: account.balance,
          }
        : {}),
    };
  }

  sanitizeTransaction(
    txn: ActualTransaction,
    ctx: LookupContext,
    knownOutflowMerchantKeys?: ReadonlySet<string>,
  ): SanitizedTransaction {
    const rawMerchant = this.getRawMerchantText(txn, ctx);
    const categoryName = txn.category ? (ctx.categoriesById.get(txn.category)?.name ?? null) : null;
    const redactedFields: string[] = [];

    if (this.config.privacyMode === 'full') {
      const accountName = ctx.accountsById.get(txn.account)?.name ?? txn.account;
      return {
        id: txn.id,
        date: txn.date,
        account: accountName,
        merchant: rawMerchant || 'UNKNOWN_MERCHANT',
        category: categoryName,
        direction: txn.amount >= 0 ? 'inflow' : 'outflow',
        amount: formatCurrency(txn.amount, this.config.currencySymbol),
        amountCents: txn.amount,
        notes: txn.notes ?? null,
        cleared: txn.cleared,
        redactedFields: [],
      };
    }

    const isIncome = this.isIncomeSourceTransaction(txn, ctx, knownOutflowMerchantKeys);
    const scrub = isIncome ? null : this.scrubMerchant(rawMerchant);
    const displayMerchant = isIncome ? MASKED_INCOME_LABEL : (scrub?.scrubbed ?? 'UNKNOWN_MERCHANT');

    if (isIncome) {
      redactedFields.push('income_source');
    } else if (scrub && scrub.redactedCategories.length > 0) {
      redactedFields.push(...scrub.redactedCategories.map((c) => `merchant:${c}`));
    }

    if (this.config.privacyMode === 'balanced') {
      const accountName = ctx.accountsById.get(txn.account)?.name ?? txn.account;
      if (this.config.redactNotes && txn.notes) {
        redactedFields.push('notes');
      }
      return {
        id: txn.id,
        date: txn.date,
        account: accountName,
        merchant: displayMerchant,
        category: categoryName,
        direction: txn.amount >= 0 ? 'inflow' : 'outflow',
        amount: formatCurrency(txn.amount, this.config.currencySymbol),
        amountCents: txn.amount,
        notes: this.config.redactNotes ? (txn.notes ? '[REDACTED]' : null) : (txn.notes ?? null),
        cleared: txn.cleared,
        redactedFields,
      };
    }

    // strict mode: no raw transaction ID, no exact date (YYYY-MM only), no exact amount,
    // no raw account name, and notes always stripped.
    const accountAlias = ctx.accountAliasById.get(txn.account) ?? 'Account';
    const { direction, bucket } = bucketAmount(txn.amount, this.config.currencySymbol);
    redactedFields.push('id', 'exact_date', 'exact_amount', 'account_name');
    if (txn.notes) {
      redactedFields.push('notes');
    }

    return {
      date: txn.date.slice(0, 7),
      account: accountAlias,
      merchant: displayMerchant,
      category: categoryName,
      direction,
      amountBucket: bucket,
      notes: null,
      redactedFields,
    };
  }

  /**
   * Deduplicates uncategorized transactions into opaque, PII-scrubbed merchant stubs
   * for minimal-disclosure LLM classification.
   * Masked income inflows are kept as separate per-payer stubs labeled "Income".
   */
  buildMerchantStubs(
    transactions: ActualTransaction[],
    ctx: LookupContext,
    knownOutflowMerchantKeys?: ReadonlySet<string>,
  ): MerchantStubGroup[] {
    const groups = new Map<
      string,
      {
        scrubbedLabels: Map<string, number>;
        rawPatterns: Map<string, number>;
        isIncomeMasked: boolean;
        transactions: ActualTransaction[];
      }
    >();

    for (const txn of transactions) {
      const rawMerchant = this.getRawMerchantText(txn, ctx);
      const scrub = this.scrubMerchant(rawMerchant);
      const isIncome = this.isIncomeSourceTransaction(txn, ctx, knownOutflowMerchantKeys);
      const key = isIncome ? `income::${scrub.merchantKey}` : scrub.merchantKey;

      let entry = groups.get(key);
      if (!entry) {
        entry = {
          scrubbedLabels: new Map(),
          rawPatterns: new Map(),
          isIncomeMasked: isIncome,
          transactions: [],
        };
        groups.set(key, entry);
      }

      if (isIncome) {
        entry.isIncomeMasked = true;
        entry.scrubbedLabels.set(
          MASKED_INCOME_LABEL,
          (entry.scrubbedLabels.get(MASKED_INCOME_LABEL) ?? 0) + 1,
        );
      } else {
        entry.scrubbedLabels.set(
          scrub.scrubbed,
          (entry.scrubbedLabels.get(scrub.scrubbed) ?? 0) + 1,
        );
        const rawKey = (txn.imported_payee || rawMerchant).trim();
        if (rawKey) {
          entry.rawPatterns.set(rawKey, (entry.rawPatterns.get(rawKey) ?? 0) + 1);
        }
      }
      entry.transactions.push(txn);
    }

    // Sort groups by transaction count descending, then alphabetically for determinism
    const sortedEntries = [...groups.entries()].sort((a, b) => {
      const countDiff = b[1].transactions.length - a[1].transactions.length;
      if (countDiff !== 0) return countDiff;
      return a[0].localeCompare(b[0]);
    });

    const results: MerchantStubGroup[] = [];
    let idx = 1;

    for (const [merchantKey, entry] of sortedEntries) {
      const stubId = `M-${String(idx).padStart(3, '0')}`;
      idx += 1;

      const topLabel = entry.isIncomeMasked
        ? MASKED_INCOME_LABEL
        : ([...entry.scrubbedLabels.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ??
          'UNKNOWN_MERCHANT');
      const topRaw = entry.isIncomeMasked
        ? MASKED_INCOME_LABEL
        : ([...entry.rawPatterns.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? topLabel);

      const hasInflow = entry.transactions.some((t) => t.amount >= 0);
      const hasOutflow = entry.transactions.some((t) => t.amount < 0);
      const direction: MerchantStub['direction'] =
        hasInflow && hasOutflow ? 'mixed' : hasInflow ? 'inflow' : 'outflow';

      // Use median absolute amount to determine the coarse magnitude bucket
      const sortedAbs = entry.transactions
        .map((t) => Math.abs(t.amount))
        .sort((a, b) => a - b);
      const medianAbs = sortedAbs[Math.floor(sortedAbs.length / 2)] ?? 0;
      const signedMedian = direction === 'inflow' ? medianAbs : -medianAbs;
      const { bucket } = bucketAmount(signedMedian, this.config.currencySymbol);

      results.push({
        stub: {
          stubId,
          merchant: topLabel,
          direction,
          amountBucket: bucket,
          transactionCount: entry.transactions.length,
          ...(entry.isIncomeMasked ? { incomeMasked: true } : {}),
        },
        merchantKey,
        sampleRawPattern: topRaw,
        isIncomeMasked: entry.isIncomeMasked,
        transactions: entry.transactions,
      });
    }

    return results;
  }
}
