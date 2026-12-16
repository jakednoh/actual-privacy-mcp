import { describe, expect, it } from 'vitest';
import type { ActualSchedule, ActualTransaction } from '../../src/actual/types.js';
import { computeCashflowForecast } from '../../src/analytics/forecast.js';
import { buildLookupContext, PrivacyShield } from '../../src/privacy/shield.js';
import {
  defaultAccounts,
  defaultCategoryGroups,
  defaultPayees,
  makeTestConfig,
} from '../helpers/mock-actual-client.js';

const accounts = defaultAccounts(); // acct-checking +$4250, acct-credit -$850 -> net on-budget $3400
const categories = defaultCategoryGroups().flatMap((g) => g.categories);
const payees = defaultPayees();
const ctx = buildLookupContext(accounts, categories, payees);
const strictShield = new PrivacyShield(makeTestConfig({ privacyMode: 'strict' }));

describe('computeCashflowForecast', () => {
  it('combines Actual schedules with deduplicated detected recurring bills and calculates runway', () => {
    const schedules: ActualSchedule[] = [
      {
        id: 'sched-rent',
        name: 'Monthly Rent',
        next_date: '2026-12-25',
        completed: false,
        posts_transaction: true,
        payee: null,
        account: 'acct-checking',
        amountCents: -220000, // -$2,200
        amountOp: 'is',
        rawDate: '2026-12-25',
      },
      {
        id: 'sched-netflix',
        name: 'Netflix',
        next_date: '2027-01-01',
        completed: false,
        posts_transaction: true,
        payee: 'payee-netflix',
        account: 'acct-credit',
        amountCents: -1999,
        amountOp: 'is',
        rawDate: '2027-01-01',
      },
      {
        id: 'sched-salary',
        name: 'Salary',
        next_date: '2026-12-30',
        completed: false,
        posts_transaction: true,
        payee: null,
        account: 'acct-checking',
        amountCents: 350000, // +$3,500
        amountOp: 'is',
        rawDate: '2026-12-30',
      },
    ];

    const scheduleOccurrences = new Map<string, string[]>([
      ['sched-rent', ['2026-12-25']],
      ['sched-netflix', ['2027-01-01']],
      ['sched-salary', ['2026-12-30']],
    ]);

    // Historical transactions: Netflix (already scheduled -> must be deduplicated!) + Spotify (not scheduled -> must be projected!)
    const historicalTransactions: ActualTransaction[] = [
      // Netflix monthly on 1st
      { id: 'n1', account: 'acct-credit', date: '2026-10-01', amount: -1999, imported_payee: 'NETFLIX', category: 'cat-subs' },
      { id: 'n2', account: 'acct-credit', date: '2026-11-01', amount: -1999, imported_payee: 'NETFLIX', category: 'cat-subs' },
      { id: 'n3', account: 'acct-credit', date: '2026-12-01', amount: -1999, imported_payee: 'NETFLIX', category: 'cat-subs' },
      // Spotify monthly on 20th (not in Actual schedules)
      { id: 's1', account: 'acct-credit', date: '2026-10-20', amount: -1499, imported_payee: 'SPOTIFY', category: 'cat-subs' },
      { id: 's2', account: 'acct-credit', date: '2026-11-20', amount: -1499, imported_payee: 'SPOTIFY', category: 'cat-subs' },
      // Rent & salary history for runway math
      { id: 'r1', account: 'acct-checking', date: '2026-10-25', amount: -220000, imported_payee: 'LANDLORD', category: 'cat-utilities' },
      { id: 'r2', account: 'acct-checking', date: '2026-11-25', amount: -220000, imported_payee: 'LANDLORD', category: 'cat-utilities' },
      { id: 'i1', account: 'acct-checking', date: '2026-10-30', amount: 350000, imported_payee: 'EMPLOYER', category: 'cat-salary' },
      { id: 'i2', account: 'acct-checking', date: '2026-11-30', amount: 350000, imported_payee: 'EMPLOYER', category: 'cat-salary' },
    ];

    const res = computeCashflowForecast({
      accounts,
      schedules,
      scheduleOccurrences,
      historicalTransactions,
      ctx,
      shield: strictShield,
      startDate: '2026-12-16',
      horizonDays: 30,
      lowBalanceBufferCents: 150000, // $1,500 buffer -> should trigger warning after rent drops balance to $1,179.01!
    });

    // Starting balance: $4,250 - $850 = $3,400 (off-budget Private Vault excluded)
    expect(res.startingPosition.onBudgetNetBalanceCents).toBe(340000);
    expect(res.sources.actualScheduleEvents).toBe(3);
    expect(res.sources.deduplicatedRecurringMerchants).toBe(2); // Netflix (by name) + Landlord/Rent (by date+amount)
    expect(res.sources.detectedRecurringEvents).toBe(1); // Spotify projected for 2026-12-20

    // Projected totals: +$3,500 inflow; -$14.99 Spotify -$2,200 Rent -$19.99 Netflix = -$2,234.98 outflow
    expect(res.projectedHorizon.totalInflowsCents).toBe(350000);
    expect(res.projectedHorizon.totalOutflowsCents).toBe(223498);
    expect(res.projectedHorizon.endingBalanceCents).toBe(340000 + 350000 - 223498);

    // Lowest point occurs after Spotify (-1499) & Rent (-220000) before Salary (+350000)
    expect(res.projectedHorizon.lowestBalanceCents).toBe(340000 - 1499 - 220000);
    expect(res.projectedHorizon.lowBalanceWarning).toBe(true);

    // Runway math
    expect(res.runway.cashflowStatus).toBe('positive');
    expect(res.runway.expenseRunwayMonths).toBeGreaterThan(0);
    expect(res.runway.netBurnRunwayMonths).toBeNull();

    // Strict mode privacy check: no raw account names or exact dueDates in events
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('Main Checking');
    expect(serialized).not.toContain('Private Vault');
    expect(res.upcomingEvents.every((e) => e.dueDate === undefined)).toBe(true);
  });
});
