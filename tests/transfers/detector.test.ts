import { describe, expect, it } from 'vitest';
import type { ActualAccount, ActualTransaction } from '../../src/actual/types.js';
import { findUnlinkedTransferCandidates } from '../../src/duplicates/detector.js';
import { buildLookupContext, PrivacyShield } from '../../src/privacy/shield.js';
import {
  defaultAccounts,
  defaultCategoryGroups,
  defaultPayees,
  makeTestConfig,
} from '../helpers/mock-actual-client.js';

const baseAccounts: ActualAccount[] = [
  ...defaultAccounts(),
  {
    id: 'acct-invest',
    name: 'Brokerage Investments',
    type: 'investment',
    offbudget: true,
    closed: false,
    balance: 2500000,
  },
];
const categories = defaultCategoryGroups().flatMap((g) => g.categories);
const payees = defaultPayees();
const ctx = buildLookupContext(baseAccounts, categories, payees);
const strictShield = new PrivacyShield(makeTestConfig({ privacyMode: 'strict' }));
const balancedShield = new PrivacyShield(makeTestConfig({ privacyMode: 'balanced' }));

describe('findUnlinkedTransferCandidates', () => {
  it('detects unlinked transfers with local signal scoring, budget impact, and strict privacy', () => {
    const txns: ActualTransaction[] = [
      // On-budget -> on-budget credit card payment (2 days apart, strong local signal)
      {
        id: 'tx-cc-out',
        account: 'acct-checking',
        date: '2026-12-10',
        amount: -50000,
        imported_payee: 'VISA PLATINUM AUTOPAY CARD 4444',
        imported_id: 'bank-chk-1',
        notes: 'secret transfer note',
        cleared: true,
      },
      {
        id: 'tx-cc-in',
        account: 'acct-credit',
        date: '2026-12-12',
        amount: 50000,
        imported_payee: 'PAYMENT RECEIVED THANK YOU',
        imported_id: 'bank-cc-1',
        cleared: true,
      },
      // On-budget -> off-budget transfer (same day, categorized on-budget side)
      {
        id: 'tx-inv-out',
        account: 'acct-checking',
        date: '2026-12-15',
        amount: -100000,
        imported_payee: 'ONLINE BANKING TRANSFER TO BROKERAGE',
        category: 'cat-subs',
        cleared: true,
      },
      {
        id: 'tx-inv-in',
        account: 'acct-invest',
        date: '2026-12-15',
        amount: 100000,
        imported_payee: 'ACH DEPOSIT',
        cleared: true,
      },
      // Already linked transfer -> must be ignored
      {
        id: 'tx-already-out',
        account: 'acct-checking',
        date: '2026-12-01',
        amount: -25000,
        transfer_id: 'tx-already-in',
      },
      {
        id: 'tx-already-in',
        account: 'acct-credit',
        date: '2026-12-01',
        amount: 25000,
        transfer_id: 'tx-already-out',
      },
      // Sensitive account transfer -> must be excluded by privacy policy
      {
        id: 'tx-priv-out',
        account: 'acct-checking',
        date: '2026-12-02',
        amount: -75000,
        imported_payee: 'TRANSFER OUT',
      },
      {
        id: 'tx-priv-in',
        account: 'acct-private',
        date: '2026-12-02',
        amount: 75000,
        imported_payee: 'TRANSFER IN',
      },
    ];

    const { candidates, excludedCount } = findUnlinkedTransferCandidates(txns, ctx, strictShield, {
      maxDayGap: 5,
    });

    expect(excludedCount).toBe(1); // acct-private leg excluded
    expect(candidates).toHaveLength(2);

    const inv = candidates.find((c) => c.transactionIds[0] === 'tx-inv-out');
    expect(inv?.view.budgetImpact).toBe('on_budget_to_off_budget');
    expect(inv?.view.confidence).toBe('high');
    expect(inv?.view.dayGap).toBe(0);
    expect(inv?.linkable).toBe(true);
    expect(inv?.mergeable).toBe(false);

    const cc = candidates.find((c) => c.transactionIds[0] === 'tx-cc-out');
    expect(cc?.view.budgetImpact).toBe('on_budget_to_on_budget');
    expect(cc?.view.confidence).toBe('high'); // boosted by local signal despite 2-day gap
    expect(cc?.view.dayGap).toBe(2);
    expect(cc?.view.pairId).toMatch(/^T-\d{3}$/);

    // Strict privacy check: zero raw IDs, bank import IDs, card numbers, notes, exact amounts, or real account names
    const serialized = JSON.stringify(candidates.map((c) => c.view));
    expect(serialized).not.toContain('tx-cc-out');
    expect(serialized).not.toContain('bank-chk-1');
    expect(serialized).not.toContain('4444');
    expect(serialized).not.toContain('secret transfer note');
    expect(serialized).not.toContain('Main Checking');
    expect(serialized).not.toContain('Visa Platinum');
    expect(serialized).not.toContain('Brokerage Investments');
    expect(serialized).not.toContain('500.00');
  });

  it('prefers global best 1-to-1 pairings and flags ambiguous same-amount matches', () => {
    const txns: ActualTransaction[] = [
      // Outflow on Dec 01 (3 days before inflow on Dec 04)
      {
        id: 'out-1',
        account: 'acct-checking',
        date: '2026-12-01',
        amount: -10000,
        imported_payee: 'TRANSFER',
      },
      // Outflow on Dec 04 (0 days from inflow on Dec 04!)
      {
        id: 'out-2',
        account: 'acct-checking',
        date: '2026-12-04',
        amount: -10000,
        imported_payee: 'TRANSFER',
      },
      // Inflow on Dec 04 -> should match out-2 (gap 0), NOT get stolen by out-1 (gap 3)
      {
        id: 'in-2',
        account: 'acct-credit',
        date: '2026-12-04',
        amount: 10000,
        imported_payee: 'TRANSFER',
      },
    ];

    const { candidates } = findUnlinkedTransferCandidates(txns, ctx, balancedShield, {
      maxDayGap: 5,
    });

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.transactionIds).toEqual(['out-2', 'in-2']);
    expect(candidates[0]?.view.dayGap).toBe(0);
    expect(candidates[0]?.view.ambiguousMatch).toBe(true);
    expect(candidates[0]?.view.amount).toBe('$100.00');
  });

  it('supports account, direction, and onlyUncategorized filters', () => {
    const txns: ActualTransaction[] = [
      {
        id: 'o1',
        account: 'acct-checking',
        date: '2026-12-10',
        amount: -20000,
        category: 'cat-groceries',
        imported_payee: 'TRANSFER',
      },
      {
        id: 'i1',
        account: 'acct-credit',
        date: '2026-12-10',
        amount: 20000,
        category: 'cat-dining',
        imported_payee: 'TRANSFER',
      },
      {
        id: 'o2',
        account: 'acct-credit',
        date: '2026-12-12',
        amount: -30000,
        imported_payee: 'REFUND TRANSFER',
      },
      {
        id: 'i2',
        account: 'acct-checking',
        date: '2026-12-12',
        amount: 30000,
        imported_payee: 'TRANSFER IN',
      },
    ];

    const uncatOnly = findUnlinkedTransferCandidates(txns, ctx, balancedShield, {
      onlyUncategorized: true,
    });
    expect(uncatOnly.candidates).toHaveLength(1);
    expect(uncatOnly.candidates[0]?.transactionIds).toEqual(['o2', 'i2']);

    const fromCredit = findUnlinkedTransferCandidates(txns, ctx, balancedShield, {
      fromAccountId: 'acct-credit',
    });
    expect(fromCredit.candidates).toHaveLength(1);
    expect(fromCredit.candidates[0]?.transactionIds).toEqual(['o2', 'i2']);

    const toCredit = findUnlinkedTransferCandidates(txns, ctx, balancedShield, {
      toAccountId: 'acct-credit',
    });
    expect(toCredit.candidates).toHaveLength(1);
    expect(toCredit.candidates[0]?.transactionIds).toEqual(['o1', 'i1']);
    expect(toCredit.candidates[0]?.view.bothSidesCategorized).toBe(true);
  });
});
