import type {
  ActualCategoryGroup,
  ActualTransaction,
} from '../actual/types.js';
import { bucketAmount, formatCurrency } from '../privacy/scrubber.js';
import type { LookupContext, PrivacyShield } from '../privacy/shield.js';
import { daysBetween, listMonthsEndingAt } from '../utils/dates.js';

export interface SpendingSummaryCategory {
  category: string;
  group: string;
  spent: string;
  spentCents: number;
  previousSpent?: string;
  previousSpentCents?: number;
  deltaPercent?: number | null;
  transactionCount: number;
}

export interface SpendingSummaryMerchant {
  merchant: string;
  totalSpent: string;
  totalSpentCents: number;
  transactionCount: number;
}

export interface SpendingSummaryResult {
  period: { startDate: string; endDate: string };
  comparisonPeriod?: { startDate: string; endDate: string };
  totals: {
    income: string;
    incomeCents: number;
    expenses: string;
    expensesCents: number;
    netCashflow: string;
    netCashflowCents: number;
    savingsRatePercent: number | null;
  };
  categories: SpendingSummaryCategory[];
  topMerchants: SpendingSummaryMerchant[];
  excludedTransactionCount: number;
}

export interface CategoryTrendSeries {
  category: string;
  group: string;
  monthly: Array<{
    month: string;
    spent: string;
    spentCents: number;
  }>;
  averageSpent: string;
  averageSpentCents: number;
  minSpentCents: number;
  maxSpentCents: number;
  trendDirection: 'increasing' | 'decreasing' | 'stable';
  changePercentFirstToLast: number | null;
}

export interface AnomalyAlert {
  type: 'category_month_spike' | 'transaction_outlier';
  category: string;
  period: string; // YYYY-MM in strict mode, YYYY-MM-DD for transaction in balanced/full
  merchant?: string;
  observed: string;
  baselineMedian: string;
  deviationMultiple: number;
  modifiedZScore: number;
  note: string;
}

export type RecurringCadence = 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'annual';

export interface RecurringMerchant {
  merchant: string;
  category: string | null;
  cadence: RecurringCadence;
  averageIntervalDays: number;
  occurrenceCount: number;
  latestAmount: string;
  latestAmountCents: number;
  medianAmount: string;
  medianAmountCents: number;
  estimatedMonthlyCents: number;
  estimatedMonthly: string;
  lastSeenMonth: string;
  priceIncrease?: {
    previousMedian: string;
    latest: string;
    increasePercent: number;
  };
}

export interface RecurringSummaryResult {
  lookbackMonths: number;
  detectedCount: number;
  estimatedTotalMonthly: string;
  estimatedTotalMonthlyCents: number;
  priceIncreasesDetected: number;
  recurring: RecurringMerchant[];
}

function flattenEffectiveTransactions(transactions: ActualTransaction[]): ActualTransaction[] {
  const result: ActualTransaction[] = [];
  for (const txn of transactions) {
    if (txn.transfer_id) {
      continue;
    }
    if (txn.is_parent && txn.subtransactions && txn.subtransactions.length > 0) {
      for (const sub of txn.subtransactions) {
        if (!sub.transfer_id) {
          result.push({
            ...sub,
            date: sub.date || txn.date,
            account: sub.account || txn.account,
            payee: sub.payee ?? txn.payee,
            imported_payee: sub.imported_payee ?? txn.imported_payee,
          });
        }
      }
      continue;
    }
    if (!txn.is_parent) {
      result.push(txn);
    }
  }
  return result;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function groupNameByCategoryId(groups: ActualCategoryGroup[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const group of groups) {
    for (const cat of group.categories) {
      map.set(cat.id, group.name);
    }
  }
  return map;
}

export function computeSpendingSummary(params: {
  transactions: ActualTransaction[];
  previousTransactions?: ActualTransaction[];
  categoryGroups: ActualCategoryGroup[];
  ctx: LookupContext;
  shield: PrivacyShield;
  period: { startDate: string; endDate: string };
  comparisonPeriod?: { startDate: string; endDate: string };
  topMerchantLimit?: number;
}): SpendingSummaryResult {
  const {
    transactions,
    previousTransactions,
    categoryGroups,
    ctx,
    shield,
    period,
    comparisonPeriod,
    topMerchantLimit = 10,
  } = params;

  const groupMap = groupNameByCategoryId(categoryGroups);
  const currency = shield.currencySymbol;

  let incomeCents = 0;
  let expensesCents = 0;
  let excludedCount = 0;

  const catTotals = new Map<string, { name: string; group: string; spent: number; count: number }>();
  const merchantTotals = new Map<string, { label: string; spent: number; count: number }>();

  for (const txn of flattenEffectiveTransactions(transactions)) {
    const excl = shield.isExcludedTransaction(txn, ctx);
    if (excl.excluded) {
      excludedCount += 1;
      continue;
    }

    const cat = txn.category ? ctx.categoriesById.get(txn.category) : undefined;
    if (txn.amount > 0 && (!cat || cat.is_income)) {
      incomeCents += txn.amount;
      continue;
    }

    // Net outflow in cents (positive value means money spent)
    const spentDelta = -txn.amount;
    expensesCents += spentDelta;

    const catKey = cat ? cat.id : '__uncategorized__';
    const catName = cat ? cat.name : 'Uncategorized';
    const groupName = cat ? (groupMap.get(cat.id) ?? 'Other') : 'Uncategorized';

    const existingCat = catTotals.get(catKey) ?? {
      name: catName,
      group: groupName,
      spent: 0,
      count: 0,
    };
    existingCat.spent += spentDelta;
    existingCat.count += 1;
    catTotals.set(catKey, existingCat);

    if (spentDelta > 0) {
      const raw = shield.getRawMerchantText(txn, ctx);
      const scrub = shield.scrubMerchant(raw);
      const existingMerchant = merchantTotals.get(scrub.merchantKey) ?? {
        label: scrub.scrubbed,
        spent: 0,
        count: 0,
      };
      existingMerchant.spent += spentDelta;
      existingMerchant.count += 1;
      merchantTotals.set(scrub.merchantKey, existingMerchant);
    }
  }

  // Previous period category totals for MoM comparison
  const prevCatTotals = new Map<string, number>();
  if (previousTransactions) {
    for (const txn of flattenEffectiveTransactions(previousTransactions)) {
      if (shield.isExcludedTransaction(txn, ctx).excluded) continue;
      const cat = txn.category ? ctx.categoriesById.get(txn.category) : undefined;
      if (txn.amount > 0 && (!cat || cat.is_income)) continue;
      const catKey = cat ? cat.id : '__uncategorized__';
      prevCatTotals.set(catKey, (prevCatTotals.get(catKey) ?? 0) + -txn.amount);
    }
  }

  const categories: SpendingSummaryCategory[] = [...catTotals.entries()]
    .map(([key, info]) => {
      const prev = previousTransactions ? (prevCatTotals.get(key) ?? 0) : undefined;
      const deltaPercent =
        prev !== undefined
          ? prev === 0
            ? info.spent === 0
              ? 0
              : null
            : Number((((info.spent - prev) / Math.abs(prev)) * 100).toFixed(1))
          : undefined;

      return {
        category: info.name,
        group: info.group,
        spent: formatCurrency(info.spent, currency),
        spentCents: info.spent,
        ...(prev !== undefined
          ? {
              previousSpent: formatCurrency(prev, currency),
              previousSpentCents: prev,
              deltaPercent,
            }
          : {}),
        transactionCount: info.count,
      };
    })
    .sort((a, b) => b.spentCents - a.spentCents);

  const topMerchants: SpendingSummaryMerchant[] = [...merchantTotals.values()]
    .sort((a, b) => b.spent - a.spent)
    .slice(0, topMerchantLimit)
    .map((m) => ({
      merchant: m.label,
      totalSpent: formatCurrency(m.spent, currency),
      totalSpentCents: m.spent,
      transactionCount: m.count,
    }));

  const netCashflowCents = incomeCents - expensesCents;
  const savingsRatePercent =
    incomeCents > 0 ? Number(((netCashflowCents / incomeCents) * 100).toFixed(1)) : null;

  return {
    period,
    ...(comparisonPeriod ? { comparisonPeriod } : {}),
    totals: {
      income: formatCurrency(incomeCents, currency),
      incomeCents,
      expenses: formatCurrency(expensesCents, currency),
      expensesCents,
      netCashflow: formatCurrency(netCashflowCents, currency),
      netCashflowCents,
      savingsRatePercent,
    },
    categories,
    topMerchants,
    excludedTransactionCount: excludedCount,
  };
}

export function computeCategoryTrends(params: {
  transactions: ActualTransaction[];
  categoryGroups: ActualCategoryGroup[];
  ctx: LookupContext;
  shield: PrivacyShield;
  endMonth: string;
  monthCount: number;
  categoryFilterId?: string;
}): { months: string[]; series: CategoryTrendSeries[] } {
  const { transactions, categoryGroups, ctx, shield, endMonth, monthCount, categoryFilterId } =
    params;

  const months = listMonthsEndingAt(endMonth, monthCount);
  const monthSet = new Set(months);
  const groupMap = groupNameByCategoryId(categoryGroups);
  const currency = shield.currencySymbol;

  const byCategory = new Map<string, Map<string, number>>();

  for (const txn of flattenEffectiveTransactions(transactions)) {
    const month = txn.date.slice(0, 7);
    if (!monthSet.has(month)) continue;
    if (shield.isExcludedTransaction(txn, ctx).excluded) continue;

    const cat = txn.category ? ctx.categoriesById.get(txn.category) : undefined;
    if (!cat || cat.is_income) continue;
    if (categoryFilterId && cat.id !== categoryFilterId) continue;

    let monthMap = byCategory.get(cat.id);
    if (!monthMap) {
      monthMap = new Map();
      byCategory.set(cat.id, monthMap);
    }
    monthMap.set(month, (monthMap.get(month) ?? 0) + -txn.amount);
  }

  const series: CategoryTrendSeries[] = [];

  for (const [catId, monthMap] of byCategory) {
    const cat = ctx.categoriesById.get(catId);
    if (!cat) continue;

    const values = months.map((m) => monthMap.get(m) ?? 0);
    const sum = values.reduce((acc, v) => acc + v, 0);
    const avg = Math.round(sum / months.length);
    const minVal = Math.min(...values);
    const maxVal = Math.max(...values);

    // Compare first half mean vs second half mean to classify direction robustly
    const split = Math.max(1, Math.floor(values.length / 2));
    const firstHalf = values.slice(0, split);
    const secondHalf = values.slice(split);
    const firstMean = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length;
    const secondMean =
      secondHalf.length > 0 ? secondHalf.reduce((a, b) => a + b, 0) / secondHalf.length : firstMean;

    let trendDirection: CategoryTrendSeries['trendDirection'] = 'stable';
    const base = Math.max(Math.abs(firstMean), 100); // avoid noise on $0-$1 categories
    const relChange = (secondMean - firstMean) / base;
    if (relChange > 0.12) trendDirection = 'increasing';
    else if (relChange < -0.12) trendDirection = 'decreasing';

    const firstVal = values[0] ?? 0;
    const lastVal = values[values.length - 1] ?? 0;
    const changePercentFirstToLast =
      firstVal > 0 ? Number((((lastVal - firstVal) / firstVal) * 100).toFixed(1)) : null;

    series.push({
      category: cat.name,
      group: groupMap.get(cat.id) ?? 'Other',
      monthly: months.map((m, idx) => {
        const spentCents = values[idx] ?? 0;
        return {
          month: m,
          spent: formatCurrency(spentCents, currency),
          spentCents,
        };
      }),
      averageSpent: formatCurrency(avg, currency),
      averageSpentCents: avg,
      minSpentCents: minVal,
      maxSpentCents: maxVal,
      trendDirection,
      changePercentFirstToLast,
    });
  }

  series.sort((a, b) => b.averageSpentCents - a.averageSpentCents);
  return { months, series };
}

export function detectAnomalies(params: {
  transactions: ActualTransaction[];
  ctx: LookupContext;
  shield: PrivacyShield;
  targetMonth: string;
  lookbackMonths: number;
  zThreshold?: number;
}): AnomalyAlert[] {
  const { transactions, ctx, shield, targetMonth, lookbackMonths, zThreshold = 2.5 } = params;
  const currency = shield.currencySymbol;
  const isStrict = shield.mode === 'strict';

  const months = listMonthsEndingAt(targetMonth, lookbackMonths);
  const monthSet = new Set(months);
  const baselineMonths = months.slice(0, -1);

  const effective = flattenEffectiveTransactions(transactions).filter(
    (t) => monthSet.has(t.date.slice(0, 7)) && !shield.isExcludedTransaction(t, ctx).excluded,
  );

  // 1. Category monthly spend spikes
  const catMonthTotals = new Map<string, Map<string, number>>();
  const catBaselineTxns = new Map<string, number[]>();
  const targetTxns: ActualTransaction[] = [];

  for (const txn of effective) {
    const cat = txn.category ? ctx.categoriesById.get(txn.category) : undefined;
    if (!cat || cat.is_income || txn.amount >= 0) continue;

    const spent = -txn.amount;
    const month = txn.date.slice(0, 7);

    let mMap = catMonthTotals.get(cat.id);
    if (!mMap) {
      mMap = new Map();
      catMonthTotals.set(cat.id, mMap);
    }
    mMap.set(month, (mMap.get(month) ?? 0) + spent);

    if (month === targetMonth) {
      targetTxns.push(txn);
    } else {
      const list = catBaselineTxns.get(cat.id) ?? [];
      list.push(spent);
      catBaselineTxns.set(cat.id, list);
    }
  }

  const alerts: AnomalyAlert[] = [];

  for (const [catId, mMap] of catMonthTotals) {
    const cat = ctx.categoriesById.get(catId);
    if (!cat) continue;

    const currentSpend = mMap.get(targetMonth) ?? 0;
    if (currentSpend <= 0) continue;

    const baselineValues = baselineMonths.map((m) => mMap.get(m) ?? 0).filter((v) => v > 0);
    if (baselineValues.length < 3) continue;

    const med = median(baselineValues);
    if (med <= 0) continue;

    const absDevs = baselineValues.map((v) => Math.abs(v - med));
    const mad = median(absDevs);
    const modZ =
      mad > 0
        ? (0.6745 * (currentSpend - med)) / mad
        : currentSpend > med * 1.8
          ? (currentSpend - med) / Math.max(med * 0.2, 100)
          : 0;

    if (modZ >= zThreshold && currentSpend >= med * 1.5 && currentSpend - med >= 2500) {
      alerts.push({
        type: 'category_month_spike',
        category: cat.name,
        period: targetMonth,
        observed: formatCurrency(currentSpend, currency),
        baselineMedian: formatCurrency(Math.round(med), currency),
        deviationMultiple: Number((currentSpend / med).toFixed(2)),
        modifiedZScore: Number(modZ.toFixed(2)),
        note: `${cat.name} spend in ${targetMonth} was ${(currentSpend / med).toFixed(1)}x the trailing median.`,
      });
    }
  }

  // 2. Single-transaction outliers within the target month
  for (const txn of targetTxns) {
    if (!txn.category) continue;
    const cat = ctx.categoriesById.get(txn.category);
    if (!cat) continue;

    const history = catBaselineTxns.get(cat.id);
    if (!history || history.length < 5) continue;

    const spent = -txn.amount;
    const med = median(history);
    if (med <= 0) continue;

    const mad = median(history.map((v) => Math.abs(v - med)));
    const modZ =
      mad > 0
        ? (0.6745 * (spent - med)) / mad
        : spent > med * 2.5
          ? (spent - med) / Math.max(med * 0.25, 100)
          : 0;

    if (modZ >= Math.max(zThreshold, 3.5) && spent >= med * 2.5 && spent - med >= 5000) {
      const scrub = shield.scrubMerchant(shield.getRawMerchantText(txn, ctx));
      alerts.push({
        type: 'transaction_outlier',
        category: cat.name,
        period: isStrict ? targetMonth : txn.date,
        merchant: scrub.scrubbed,
        observed: isStrict
          ? bucketAmount(txn.amount, currency).bucket
          : formatCurrency(spent, currency),
        baselineMedian: formatCurrency(Math.round(med), currency),
        deviationMultiple: Number((spent / med).toFixed(2)),
        modifiedZScore: Number(modZ.toFixed(2)),
        note: `Unusually large outflow at "${scrub.scrubbed}" in ${cat.name} (${(spent / med).toFixed(1)}x typical transaction).`,
      });
    }
  }

  return alerts.sort((a, b) => b.modifiedZScore - a.modifiedZScore);
}

function classifyCadence(medianDays: number): { cadence: RecurringCadence; monthlyFactor: number } | null {
  if (medianDays >= 5 && medianDays <= 9) {
    return { cadence: 'weekly', monthlyFactor: 52 / 12 };
  }
  if (medianDays >= 12 && medianDays <= 16) {
    return { cadence: 'biweekly', monthlyFactor: 26 / 12 };
  }
  if (medianDays >= 26 && medianDays <= 35) {
    return { cadence: 'monthly', monthlyFactor: 1 };
  }
  if (medianDays >= 85 && medianDays <= 98) {
    return { cadence: 'quarterly', monthlyFactor: 1 / 3 };
  }
  if (medianDays >= 350 && medianDays <= 380) {
    return { cadence: 'annual', monthlyFactor: 1 / 12 };
  }
  return null;
}

export function detectRecurring(params: {
  transactions: ActualTransaction[];
  ctx: LookupContext;
  shield: PrivacyShield;
  lookbackMonths: number;
  minOccurrences?: number;
}): RecurringSummaryResult {
  const { transactions, ctx, shield, lookbackMonths, minOccurrences = 2 } = params;
  const currency = shield.currencySymbol;

  const groups = new Map<
    string,
    {
      label: string;
      entries: Array<{ date: string; amountCents: number; categoryName: string | null }>;
    }
  >();

  for (const txn of flattenEffectiveTransactions(transactions)) {
    if (txn.amount >= 0) continue; // outflows only
    if (shield.isExcludedTransaction(txn, ctx, { excludeP2P: true }).excluded) continue;

    const scrub = shield.scrubMerchant(shield.getRawMerchantText(txn, ctx));
    if (!scrub.merchantKey || scrub.merchantKey === 'unknown' || scrub.isP2P) continue;

    const catName = txn.category ? (ctx.categoriesById.get(txn.category)?.name ?? null) : null;
    let group = groups.get(scrub.merchantKey);
    if (!group) {
      group = { label: scrub.scrubbed, entries: [] };
      groups.set(scrub.merchantKey, group);
    }
    group.entries.push({
      date: txn.date,
      amountCents: Math.abs(txn.amount),
      categoryName: catName,
    });
  }

  const recurring: RecurringMerchant[] = [];

  for (const [, group] of groups) {
    if (group.entries.length < minOccurrences) continue;

    // Sort chronologically and collapse same-day duplicate charges
    const sorted = [...group.entries].sort((a, b) => a.date.localeCompare(b.date));
    const intervals: number[] = [];
    for (let i = 1; i < sorted.length; i += 1) {
      const prev = sorted[i - 1];
      const curr = sorted[i];
      if (!prev || !curr) continue;
      const gap = daysBetween(prev.date, curr.date);
      if (gap > 0) intervals.push(gap);
    }
    if (intervals.length === 0) continue;

    const medGap = median(intervals);
    const cadenceInfo = classifyCadence(medGap);
    if (!cadenceInfo) continue;

    // Verify cadence regularity (most intervals within tolerance of median gap)
    const tolerance = Math.max(4, medGap * 0.25);
    const regularCount = intervals.filter((g) => Math.abs(g - medGap) <= tolerance).length;
    if (regularCount / intervals.length < 0.65) continue;

    // Require amount consistency (excludes random grocery trips that happen weekly)
    const amounts = sorted.map((e) => e.amountCents);
    const medAmount = median(amounts);
    if (medAmount <= 0) continue;

    const madAmount = median(amounts.map((a) => Math.abs(a - medAmount)));
    const relativeSpread = madAmount / medAmount;
    if (relativeSpread > 0.2) continue;

    const latest = sorted[sorted.length - 1];
    if (!latest) continue;

    // Detect recent price increase (latest vs median of prior charges)
    let priceIncrease: RecurringMerchant['priceIncrease'];
    if (sorted.length >= 3) {
      const priorAmounts = sorted.slice(0, -1).map((e) => e.amountCents);
      const priorMed = median(priorAmounts);
      if (priorMed > 0 && latest.amountCents - priorMed >= 100) {
        const pct = ((latest.amountCents - priorMed) / priorMed) * 100;
        if (pct >= 3) {
          priceIncrease = {
            previousMedian: formatCurrency(Math.round(priorMed), currency),
            latest: formatCurrency(latest.amountCents, currency),
            increasePercent: Number(pct.toFixed(1)),
          };
        }
      }
    }

    const estimatedMonthlyCents = Math.round(latest.amountCents * cadenceInfo.monthlyFactor);

    // Pick most common non-null category
    const catCounts = new Map<string, number>();
    for (const e of sorted) {
      if (e.categoryName) {
        catCounts.set(e.categoryName, (catCounts.get(e.categoryName) ?? 0) + 1);
      }
    }
    const topCategory = [...catCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

    recurring.push({
      merchant: group.label,
      category: topCategory,
      cadence: cadenceInfo.cadence,
      averageIntervalDays: Number(
        (intervals.reduce((a, b) => a + b, 0) / intervals.length).toFixed(1),
      ),
      occurrenceCount: sorted.length,
      latestAmount: formatCurrency(latest.amountCents, currency),
      latestAmountCents: latest.amountCents,
      medianAmount: formatCurrency(Math.round(medAmount), currency),
      medianAmountCents: Math.round(medAmount),
      estimatedMonthlyCents,
      estimatedMonthly: formatCurrency(estimatedMonthlyCents, currency),
      lastSeenMonth: latest.date.slice(0, 7),
      ...(priceIncrease ? { priceIncrease } : {}),
    });
  }

  recurring.sort((a, b) => b.estimatedMonthlyCents - a.estimatedMonthlyCents);
  const totalMonthly = recurring.reduce((sum, r) => sum + r.estimatedMonthlyCents, 0);

  return {
    lookbackMonths,
    detectedCount: recurring.length,
    estimatedTotalMonthly: formatCurrency(totalMonthly, currency),
    estimatedTotalMonthlyCents: totalMonthly,
    priceIncreasesDetected: recurring.filter((r) => Boolean(r.priceIncrease)).length,
    recurring,
  };
}
