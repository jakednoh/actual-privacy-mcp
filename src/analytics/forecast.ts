import type {
  ActualAccount,
  ActualSchedule,
  ActualTransaction,
} from '../actual/types.js';
import { formatCurrency } from '../privacy/scrubber.js';
import type { LookupContext, PrivacyShield } from '../privacy/shield.js';
import { addDays, daysBetween, formatIsoDate } from '../utils/dates.js';
import { detectRecurring, type RecurringCadence } from './engine.js';

export interface ProjectedCashflowEvent {
  source: 'actual_schedule' | 'detected_recurring';
  label: string;
  category: string | null;
  account?: string;
  dueInDays: number;
  dueDate?: string; // balanced / full modes only
  dueMonth: string; // YYYY-MM
  direction: 'inflow' | 'outflow';
  amount: string;
  amountCents: number;
  projectedBalanceAfter: string;
  cadence?: RecurringCadence | 'scheduled';
}

export interface WeeklyCashflowBucket {
  weekNumber: number;
  dayRange: string;
  inflows: string;
  inflowsCents: number;
  outflows: string;
  outflowsCents: number;
  netChange: string;
  netChangeCents: number;
  endingBalance: string;
  endingBalanceCents: number;
}

export interface CashflowForecastResult {
  horizonDays: number;
  startMonth: string;
  startingPosition: {
    onBudgetNetBalance: string;
    onBudgetNetBalanceCents: number;
    positiveLiquidCash: string;
    positiveLiquidCashCents: number;
    creditAndLiabilities: string;
    creditAndLiabilitiesCents: number;
    includedAccountCount: number;
  };
  projectedHorizon: {
    totalInflows: string;
    totalInflowsCents: number;
    totalOutflows: string;
    totalOutflowsCents: number;
    netChange: string;
    netChangeCents: number;
    endingBalance: string;
    endingBalanceCents: number;
    lowestBalance: string;
    lowestBalanceCents: number;
    lowestBalanceInDays: number;
    lowBalanceWarning: boolean;
  };
  runway: {
    trailingMonthsAnalyzed: number;
    averageMonthlyIncome: string;
    averageMonthlyIncomeCents: number;
    averageMonthlyExpenses: string;
    averageMonthlyExpensesCents: number;
    averageMonthlyNetCashflow: string;
    averageMonthlyNetCashflowCents: number;
    cashflowStatus: 'positive' | 'burning' | 'break_even';
    expenseRunwayMonths: number | null;
    netBurnRunwayMonths: number | null;
  };
  sources: {
    actualScheduleEvents: number;
    detectedRecurringEvents: number;
    deduplicatedRecurringMerchants: number;
  };
  weeklyBuckets: WeeklyCashflowBucket[];
  upcomingEvents: ProjectedCashflowEvent[];
}

function stepCadenceDate(isoDate: string, cadence: RecurringCadence, avgDays: number): string {
  if (cadence === 'monthly') {
    const [yStr, mStr, dStr] = isoDate.split('-');
    const year = Number(yStr);
    const month = Number(mStr); // 1-based, adding 1 month => 0-based index = month
    const day = Number(dStr);
    const lastDayOfNextMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const clampedDay = Math.min(day, lastDayOfNextMonth);
    return formatIsoDate(new Date(Date.UTC(year, month, clampedDay)));
  }
  if (cadence === 'quarterly') {
    const [yStr, mStr, dStr] = isoDate.split('-');
    const year = Number(yStr);
    const monthIdx = Number(mStr) - 1 + 3;
    const day = Number(dStr);
    const lastDay = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
    return formatIsoDate(new Date(Date.UTC(year, monthIdx, Math.min(day, lastDay))));
  }
  if (cadence === 'annual') {
    const [yStr, mStr, dStr] = isoDate.split('-');
    const year = Number(yStr) + 1;
    const monthIdx = Number(mStr) - 1;
    const day = Number(dStr);
    const lastDay = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
    return formatIsoDate(new Date(Date.UTC(year, monthIdx, Math.min(day, lastDay))));
  }
  const step = Math.max(1, Math.round(avgDays));
  return addDays(isoDate, step);
}

/**
 * Locally projects future cashflow and cash runway by combining:
 * 1. Actual Budget's native scheduled transactions
 * 2. Locally detected recurring bills/subscriptions (deduplicated against schedules)
 * 3. Trailing historical monthly income/expense averages for runway math
 */
export function computeCashflowForecast(params: {
  accounts: ActualAccount[];
  schedules: ActualSchedule[];
  scheduleOccurrences: Map<string, string[]>;
  historicalTransactions: ActualTransaction[];
  ctx: LookupContext;
  shield: PrivacyShield;
  startDate: string;
  horizonDays: number;
  lowBalanceBufferCents?: number;
  includeDetectedRecurring?: boolean;
  runwayLookbackMonths?: number;
}): CashflowForecastResult {
  const {
    accounts,
    schedules,
    scheduleOccurrences,
    historicalTransactions,
    ctx,
    shield,
    startDate,
    horizonDays,
    lowBalanceBufferCents = 0,
    includeDetectedRecurring = true,
    runwayLookbackMonths = 6,
  } = params;

  const currency = shield.currencySymbol;
  const isStrict = shield.mode === 'strict';
  const endDate = addDays(startDate, horizonDays);

  // 1. Starting on-budget cash position
  const activeOnBudget = accounts.filter(
    (a) => !a.closed && !a.offbudget && !shield.isExcludedAccount(a),
  );
  let onBudgetNetBalanceCents = 0;
  let positiveLiquidCashCents = 0;
  let creditAndLiabilitiesCents = 0;

  for (const acct of activeOnBudget) {
    const bal = acct.balance ?? 0;
    onBudgetNetBalanceCents += bal;
    if (bal >= 0) positiveLiquidCashCents += bal;
    else creditAndLiabilitiesCents += bal;
  }

  interface RawEvent {
    source: 'actual_schedule' | 'detected_recurring';
    label: string;
    category: string | null;
    account?: string;
    date: string;
    amountCents: number;
    cadence?: RecurringCadence | 'scheduled';
  }

  const rawEvents: RawEvent[] = [];
  const scheduledMerchantKeys = new Set<string>();

  // 2. Native Actual Budget scheduled transactions
  let actualScheduleEvents = 0;
  for (const sched of schedules) {
    if (sched.completed) continue;
    if (sched.account) {
      const acct = ctx.accountsById.get(sched.account);
      if (acct && (acct.closed || acct.offbudget || shield.isExcludedAccount(acct))) {
        continue;
      }
    }

    const rawPayeeName = sched.payee ? ctx.payeesById.get(sched.payee)?.name : undefined;
    const rawLabel = (rawPayeeName || sched.name || 'Scheduled Transaction').trim();
    const scrub = shield.scrubMerchant(rawLabel);
    if (scrub.merchantKey && scrub.merchantKey !== 'unknown') {
      scheduledMerchantKeys.add(scrub.merchantKey);
    }
    const displayLabel = shield.scrubScheduleLabel(sched, ctx);

    const acctLabel = sched.account
      ? isStrict
        ? (ctx.accountAliasById.get(sched.account) ?? 'Account')
        : (ctx.accountsById.get(sched.account)?.name ?? sched.account)
      : undefined;

    const dates = scheduleOccurrences.get(sched.id) ?? [];
    for (const d of dates) {
      if (d < startDate || d > endDate) continue;
      actualScheduleEvents += 1;
      rawEvents.push({
        source: 'actual_schedule',
        label: displayLabel,
        category: null,
        account: acctLabel,
        date: d,
        amountCents: sched.amountCents,
        cadence: 'scheduled',
      });
    }
  }

  // 3. Locally detected recurring bills (deduplicated against Actual schedules)
  let detectedRecurringEvents = 0;
  let deduplicatedRecurringMerchants = 0;

  if (includeDetectedRecurring) {
    // Track latest exact transaction date per normalized merchantKey for accurate projection
    const latestDateByKey = new Map<string, string>();
    for (const txn of historicalTransactions) {
      if (txn.amount >= 0 || txn.transfer_id || txn.is_parent) continue;
      const scrub = shield.scrubMerchant(shield.getRawMerchantText(txn, ctx));
      if (!scrub.merchantKey || scrub.merchantKey === 'unknown') continue;
      const prev = latestDateByKey.get(scrub.merchantKey);
      if (!prev || txn.date > prev) {
        latestDateByKey.set(scrub.merchantKey, txn.date);
      }
    }

    const recurring = detectRecurring({
      transactions: historicalTransactions,
      ctx,
      shield,
      lookbackMonths: 12,
      minOccurrences: 2,
    });

    for (const item of recurring.recurring) {
      const scrub = shield.scrubMerchant(item.merchant);
      if (scheduledMerchantKeys.has(scrub.merchantKey)) {
        deduplicatedRecurringMerchants += 1;
        continue;
      }

      const lastDate = latestDateByKey.get(scrub.merchantKey);
      if (!lastDate) continue;

      // Ignore stale recurring items whose last charge is older than ~2.5 intervals
      const maxStaleDays = Math.max(75, Math.round(item.averageIntervalDays * 2.5));
      if (daysBetween(lastDate, startDate) > maxStaleDays) {
        continue;
      }

      // Step forward from lastDate until we enter [startDate, endDate]
      let nextDate = stepCadenceDate(lastDate, item.cadence, item.averageIntervalDays);
      let guard = 0;
      while (nextDate < startDate && guard < 120) {
        nextDate = stepCadenceDate(nextDate, item.cadence, item.averageIntervalDays);
        guard += 1;
      }

      let matchedBySchedule = false;
      while (nextDate <= endDate && guard < 240) {
        const expectedAmount = -item.latestAmountCents;
        const alreadyCoveredBySchedule = rawEvents.some(
          (ev) =>
            ev.source === 'actual_schedule' &&
            Math.abs(daysBetween(ev.date, nextDate)) <= 3 &&
            Math.abs(ev.amountCents - expectedAmount) <= Math.max(100, Math.abs(expectedAmount) * 0.05),
        );
        if (alreadyCoveredBySchedule) {
          matchedBySchedule = true;
        } else {
          detectedRecurringEvents += 1;
          rawEvents.push({
            source: 'detected_recurring',
            label: item.merchant,
            category: item.category,
            date: nextDate,
            amountCents: expectedAmount,
            cadence: item.cadence,
          });
        }
        nextDate = stepCadenceDate(nextDate, item.cadence, item.averageIntervalDays);
        guard += 1;
      }
      if (matchedBySchedule) {
        deduplicatedRecurringMerchants += 1;
      }
    }
  }

  // 4. Chronological running balance simulation
  rawEvents.sort((a, b) => a.date.localeCompare(b.date) || a.amountCents - b.amountCents);

  let runningBalance = onBudgetNetBalanceCents;
  let totalInflowsCents = 0;
  let totalOutflowsCents = 0;
  let lowestBalanceCents = onBudgetNetBalanceCents;
  let lowestBalanceInDays = 0;

  const upcomingEvents: ProjectedCashflowEvent[] = [];

  for (const ev of rawEvents) {
    runningBalance += ev.amountCents;
    if (ev.amountCents >= 0) {
      totalInflowsCents += ev.amountCents;
    } else {
      totalOutflowsCents += Math.abs(ev.amountCents);
    }

    const dueInDays = Math.max(0, daysBetween(startDate, ev.date));
    if (runningBalance < lowestBalanceCents) {
      lowestBalanceCents = runningBalance;
      lowestBalanceInDays = dueInDays;
    }

    upcomingEvents.push({
      source: ev.source,
      label: ev.label,
      category: ev.category,
      ...(ev.account ? { account: ev.account } : {}),
      dueInDays,
      ...(!isStrict ? { dueDate: ev.date } : {}),
      dueMonth: ev.date.slice(0, 7),
      direction: ev.amountCents >= 0 ? 'inflow' : 'outflow',
      amount: formatCurrency(Math.abs(ev.amountCents), currency),
      amountCents: ev.amountCents,
      projectedBalanceAfter: formatCurrency(runningBalance, currency),
      cadence: ev.cadence,
    });
  }

  // 5. Weekly buckets
  const weekCount = Math.ceil(horizonDays / 7);
  const weeklyBuckets: WeeklyCashflowBucket[] = [];
  let bucketBalance = onBudgetNetBalanceCents;

  for (let w = 0; w < weekCount; w += 1) {
    const dayStart = w * 7;
    const dayEnd = Math.min(horizonDays, (w + 1) * 7 - 1);
    let inflows = 0;
    let outflows = 0;

    for (const ev of upcomingEvents) {
      if (ev.dueInDays >= dayStart && ev.dueInDays <= dayEnd) {
        if (ev.amountCents >= 0) inflows += ev.amountCents;
        else outflows += Math.abs(ev.amountCents);
      }
    }

    const net = inflows - outflows;
    bucketBalance += net;

    weeklyBuckets.push({
      weekNumber: w + 1,
      dayRange: `Days ${dayStart}-${dayEnd}`,
      inflows: formatCurrency(inflows, currency),
      inflowsCents: inflows,
      outflows: formatCurrency(outflows, currency),
      outflowsCents: outflows,
      netChange: formatCurrency(net, currency),
      netChangeCents: net,
      endingBalance: formatCurrency(bucketBalance, currency),
      endingBalanceCents: bucketBalance,
    });
  }

  // 6. Cash runway calculation from trailing historical months
  const runwayStartDate = addDays(startDate, -(runwayLookbackMonths * 30));
  const monthIncome = new Map<string, number>();
  const monthExpenses = new Map<string, number>();

  for (const txn of historicalTransactions) {
    if (txn.date < runwayStartDate || txn.date > startDate) continue;
    if (txn.transfer_id || txn.is_parent) continue;
    if (shield.isExcludedTransaction(txn, ctx).excluded) continue;

    const month = txn.date.slice(0, 7);
    const cat = txn.category ? ctx.categoriesById.get(txn.category) : undefined;

    if (txn.amount > 0 && (!cat || cat.is_income)) {
      monthIncome.set(month, (monthIncome.get(month) ?? 0) + txn.amount);
    } else if (txn.amount < 0) {
      monthExpenses.set(month, (monthExpenses.get(month) ?? 0) + Math.abs(txn.amount));
    }
  }

  const activeMonths = new Set([...monthIncome.keys(), ...monthExpenses.keys()]);
  const monthDivisor = Math.max(1, activeMonths.size);
  const sumIncome = [...monthIncome.values()].reduce((a, b) => a + b, 0);
  const sumExpenses = [...monthExpenses.values()].reduce((a, b) => a + b, 0);

  const avgMonthlyIncomeCents = Math.round(sumIncome / monthDivisor);
  const avgMonthlyExpensesCents = Math.round(sumExpenses / monthDivisor);
  const avgMonthlyNetCents = avgMonthlyIncomeCents - avgMonthlyExpensesCents;

  const cashflowStatus: 'positive' | 'burning' | 'break_even' =
    avgMonthlyNetCents > 100 ? 'positive' : avgMonthlyNetCents < -100 ? 'burning' : 'break_even';

  const expenseRunwayMonths =
    onBudgetNetBalanceCents > 0 && avgMonthlyExpensesCents > 0
      ? Number((onBudgetNetBalanceCents / avgMonthlyExpensesCents).toFixed(1))
      : null;

  const netBurnRunwayMonths =
    onBudgetNetBalanceCents > 0 && avgMonthlyNetCents < 0
      ? Number((onBudgetNetBalanceCents / Math.abs(avgMonthlyNetCents)).toFixed(1))
      : null;

  return {
    horizonDays,
    startMonth: startDate.slice(0, 7),
    startingPosition: {
      onBudgetNetBalance: formatCurrency(onBudgetNetBalanceCents, currency),
      onBudgetNetBalanceCents,
      positiveLiquidCash: formatCurrency(positiveLiquidCashCents, currency),
      positiveLiquidCashCents,
      creditAndLiabilities: formatCurrency(creditAndLiabilitiesCents, currency),
      creditAndLiabilitiesCents,
      includedAccountCount: activeOnBudget.length,
    },
    projectedHorizon: {
      totalInflows: formatCurrency(totalInflowsCents, currency),
      totalInflowsCents,
      totalOutflows: formatCurrency(totalOutflowsCents, currency),
      totalOutflowsCents,
      netChange: formatCurrency(totalInflowsCents - totalOutflowsCents, currency),
      netChangeCents: totalInflowsCents - totalOutflowsCents,
      endingBalance: formatCurrency(runningBalance, currency),
      endingBalanceCents: runningBalance,
      lowestBalance: formatCurrency(lowestBalanceCents, currency),
      lowestBalanceCents,
      lowestBalanceInDays,
      lowBalanceWarning: lowestBalanceCents < lowBalanceBufferCents,
    },
    runway: {
      trailingMonthsAnalyzed: activeMonths.size,
      averageMonthlyIncome: formatCurrency(avgMonthlyIncomeCents, currency),
      averageMonthlyIncomeCents: avgMonthlyIncomeCents,
      averageMonthlyExpenses: formatCurrency(avgMonthlyExpensesCents, currency),
      averageMonthlyExpensesCents: avgMonthlyExpensesCents,
      averageMonthlyNetCashflow: formatCurrency(avgMonthlyNetCents, currency),
      averageMonthlyNetCashflowCents: avgMonthlyNetCents,
      cashflowStatus,
      expenseRunwayMonths,
      netBurnRunwayMonths,
    },
    sources: {
      actualScheduleEvents,
      detectedRecurringEvents,
      deduplicatedRecurringMerchants,
    },
    weeklyBuckets,
    upcomingEvents,
  };
}
