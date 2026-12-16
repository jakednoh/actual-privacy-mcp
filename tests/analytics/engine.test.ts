import { describe, expect, it } from 'vitest';
import type { ActualTransaction } from '../../src/actual/types.js';
import {
  computeCategoryTrends,
  computeSpendingSummary,
  detectAnomalies,
  detectRecurring,
} from '../../src/analytics/engine.js';
import { buildLookupContext, PrivacyShield } from '../../src/privacy/shield.js';
import {
  defaultAccounts,
  defaultCategoryGroups,
  defaultPayees,
  makeTestConfig,
} from '../helpers/mock-actual-client.js';

const accounts = defaultAccounts();
const categoryGroups = defaultCategoryGroups();
const categories = categoryGroups.flatMap((g) => g.categories);
const payees = defaultPayees();
const ctx = buildLookupContext(accounts, categories, payees);
const shield = new PrivacyShield(makeTestConfig({ privacyMode: 'strict' }));

describe('Local privacy-safe analytics engine', () => {
  it('computes spending summary with MoM deltas, savings rate, and excludes sensitive categories/transfers', () => {
    const prevTxns: ActualTransaction[] = [
      { id: 'p1', account: 'acct-checking', date: '2026-11-05', amount: -40000, imported_payee: 'WOOLWORTHS', category: 'cat-groceries' },
    ];
    const currTxns: ActualTransaction[] = [
      { id: 'c1', account: 'acct-checking', date: '2026-12-01', amount: 500000, imported_payee: 'ACME PAYROLL', category: 'cat-salary' },
      { id: 'c2', account: 'acct-checking', date: '2026-12-05', amount: -50000, imported_payee: 'VISA PURCHASE WOOLWORTHS CARD 1234', category: 'cat-groceries' },
      { id: 'c3', account: 'acct-credit', date: '2026-12-06', amount: -10000, imported_payee: 'BISTRO', category: 'cat-dining' },
      // Transfer -> must be ignored
      { id: 'c4', account: 'acct-checking', date: '2026-12-07', amount: -100000, transfer_id: 'c4-pair' },
      // Sensitive Medical category -> must be excluded
      { id: 'c5', account: 'acct-checking', date: '2026-12-08', amount: -20000, imported_payee: 'CITY DOCTOR', category: 'cat-medical' },
    ];

    const summary = computeSpendingSummary({
      transactions: currTxns,
      previousTransactions: prevTxns,
      categoryGroups,
      ctx,
      shield,
      period: { startDate: '2026-12-01', endDate: '2026-12-31' },
      comparisonPeriod: { startDate: '2026-11-01', endDate: '2026-11-30' },
    });

    expect(summary.totals.incomeCents).toBe(500000);
    expect(summary.totals.expensesCents).toBe(60000);
    expect(summary.totals.netCashflowCents).toBe(440000);
    expect(summary.totals.savingsRatePercent).toBe(88);
    expect(summary.excludedTransactionCount).toBe(1);

    const groceries = summary.categories.find((c) => c.category === 'Groceries');
    expect(groceries?.spentCents).toBe(50000);
    expect(groceries?.deltaPercent).toBe(25);
    expect(summary.topMerchants[0]?.merchant).not.toContain('1234');
  });

  it('tracks multi-month category trends and identifies increasing direction', () => {
    const txns: ActualTransaction[] = [
      { id: 't1', account: 'acct-checking', date: '2026-07-10', amount: -10000, category: 'cat-dining' },
      { id: 't2', account: 'acct-checking', date: '2026-08-10', amount: -12000, category: 'cat-dining' },
      { id: 't3', account: 'acct-checking', date: '2026-09-10', amount: -15000, category: 'cat-dining' },
      { id: 't4', account: 'acct-checking', date: '2026-10-10', amount: -20000, category: 'cat-dining' },
    ];

    const result = computeCategoryTrends({
      transactions: txns,
      categoryGroups,
      ctx,
      shield,
      endMonth: '2026-10',
      monthCount: 4,
    });

    expect(result.months).toEqual(['2026-07', '2026-08', '2026-09', '2026-10']);
    expect(result.series[0]?.trendDirection).toBe('increasing');
    expect(result.series[0]?.changePercentFirstToLast).toBe(100);
  });

  it('detects monthly category spikes and outlier transactions without leaking exact amounts in strict mode', () => {
    const txns: ActualTransaction[] = [
      { id: 'a1', account: 'acct-credit', date: '2026-06-10', amount: -4000, imported_payee: 'CAFE', category: 'cat-dining' },
      { id: 'a2', account: 'acct-credit', date: '2026-07-10', amount: -4200, imported_payee: 'CAFE', category: 'cat-dining' },
      { id: 'a3', account: 'acct-credit', date: '2026-08-10', amount: -3900, imported_payee: 'CAFE', category: 'cat-dining' },
      { id: 'a4', account: 'acct-credit', date: '2026-09-10', amount: -4100, imported_payee: 'CAFE', category: 'cat-dining' },
      { id: 'a5', account: 'acct-credit', date: '2026-10-10', amount: -4050, imported_payee: 'CAFE', category: 'cat-dining' },
      { id: 'a6', account: 'acct-credit', date: '2026-11-10', amount: -4150, imported_payee: 'CAFE', category: 'cat-dining' },
      // Target month spike!
      {
        id: 'a7',
        account: 'acct-credit',
        date: '2026-12-14',
        amount: -32000,
        imported_payee: 'LUXURY STEAKHOUSE CARD 9999',
        category: 'cat-dining',
        notes: 'private dinner note',
      },
    ];

    const alerts = detectAnomalies({
      transactions: txns,
      ctx,
      shield,
      targetMonth: '2026-12',
      lookbackMonths: 7,
    });

    const catSpike = alerts.find((a) => a.type === 'category_month_spike');
    const txnOutlier = alerts.find((a) => a.type === 'transaction_outlier');

    expect(catSpike).toBeDefined();
    expect(catSpike?.category).toBe('Dining Out');

    expect(txnOutlier).toBeDefined();
    expect(txnOutlier?.period).toBe('2026-12'); // coarse month in strict mode
    expect(txnOutlier?.observed).toBe('$200-$1,000'); // bucketed in strict mode
    expect(txnOutlier?.merchant).not.toContain('9999');
    expect(JSON.stringify(alerts)).not.toContain('private dinner note');
  });

  it('detects monthly subscriptions and flags recent price increases', () => {
    const txns: ActualTransaction[] = [
      { id: 's1', account: 'acct-credit', date: '2026-08-01', amount: -1699, imported_payee: 'NETFLIX.COM REF:111111', category: 'cat-subs' },
      { id: 's2', account: 'acct-credit', date: '2026-09-01', amount: -1699, imported_payee: 'NETFLIX.COM REF:222222', category: 'cat-subs' },
      { id: 's3', account: 'acct-credit', date: '2026-10-01', amount: -1699, imported_payee: 'NETFLIX.COM REF:333333', category: 'cat-subs' },
      { id: 's4', account: 'acct-credit', date: '2026-11-01', amount: -1699, imported_payee: 'NETFLIX.COM REF:444444', category: 'cat-subs' },
      // Price hike to $19.99
      { id: 's5', account: 'acct-credit', date: '2026-12-01', amount: -1999, imported_payee: 'NETFLIX.COM REF:555555', category: 'cat-subs' },
    ];

    const res = detectRecurring({
      transactions: txns,
      ctx,
      shield,
      lookbackMonths: 6,
    });

    expect(res.detectedCount).toBe(1);
    expect(res.priceIncreasesDetected).toBe(1);
    expect(res.recurring[0]?.cadence).toBe('monthly');
    expect(res.recurring[0]?.priceIncrease?.latest).toBe('$19.99');
    expect(res.recurring[0]?.priceIncrease?.previousMedian).toBe('$16.99');
  });
});
