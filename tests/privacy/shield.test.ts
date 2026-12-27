import { describe, expect, it } from 'vitest';
import type { ActualTransaction } from '../../src/actual/types.js';
import { buildLookupContext, PrivacyShield } from '../../src/privacy/shield.js';
import {
  defaultAccounts,
  defaultCategoryGroups,
  defaultPayees,
  makeTestConfig,
} from '../helpers/mock-actual-client.js';

const accounts = defaultAccounts();
const categories = defaultCategoryGroups().flatMap((g) => g.categories);
const payees = defaultPayees();
const ctx = buildLookupContext(accounts, categories, payees);

const sampleTxn: ActualTransaction = {
  id: 'txn-secret-uuid-999',
  account: 'acct-checking',
  date: '2026-12-09',
  amount: -8423,
  imported_payee: 'VISA PURCHASE WOOLWORTHS 4012 CARD 9876 REF:55667788',
  category: 'cat-groceries',
  notes: 'Bought birthday gift for Alice at 42 Oak St',
  cleared: true,
};

describe('PrivacyShield global modes', () => {
  it('enforces strict mode: zero raw IDs, exact dates, exact amounts, notes, or real account names', () => {
    const shield = new PrivacyShield(makeTestConfig({ privacyMode: 'strict' }));
    const sanitized = shield.sanitizeTransaction(sampleTxn, ctx);

    expect(sanitized.id).toBeUndefined();
    expect(sanitized.date).toBe('2026-12');
    expect(sanitized.amount).toBeUndefined();
    expect(sanitized.amountCents).toBeUndefined();
    expect(sanitized.amountBucket).toBe('$50-$200');
    expect(sanitized.notes).toBeNull();
    expect(sanitized.account).toBe('checking-1');
    expect(sanitized.account).not.toContain('Main Checking');
    expect(sanitized.merchant).not.toContain('9876');
    expect(sanitized.merchant).not.toContain('55667788');
    expect(JSON.stringify(sanitized)).not.toContain('Alice');
    expect(JSON.stringify(sanitized)).not.toContain('txn-secret-uuid-999');
  });

  it('enforces balanced mode: keeps exact date/amount/account while scrubbing PII & redacting notes', () => {
    const shield = new PrivacyShield(makeTestConfig({ privacyMode: 'balanced', redactNotes: true }));
    const sanitized = shield.sanitizeTransaction(sampleTxn, ctx);

    expect(sanitized.id).toBe('txn-secret-uuid-999');
    expect(sanitized.date).toBe('2026-12-09');
    expect(sanitized.amount).toBe('-$84.23');
    expect(sanitized.account).toBe('Main Checking 12-3456');
    expect(sanitized.notes).toBe('[REDACTED]');
    expect(sanitized.merchant).not.toContain('9876');
  });

  it('allows full unredacted access only in full mode', () => {
    const shield = new PrivacyShield(makeTestConfig({ privacyMode: 'full', redactNotes: false }));
    const sanitized = shield.sanitizeTransaction(sampleTxn, ctx);

    expect(sanitized.notes).toBe('Bought birthday gift for Alice at 42 Oak St');
    expect(sanitized.merchant).toContain('CARD 9876');
    expect(sanitized.amount).toBe('-$84.23');
  });

  it('excludes sensitive accounts, categories, patterns, and P2P transfers', () => {
    const shield = new PrivacyShield(makeTestConfig({ privacyMode: 'strict' }));

    expect(
      shield.isExcludedTransaction(
        { ...sampleTxn, account: 'acct-private' },
        ctx,
      ),
    ).toEqual({ excluded: true, reason: 'sensitive_account' });

    expect(
      shield.isExcludedTransaction(
        { ...sampleTxn, category: 'cat-medical' },
        ctx,
      ),
    ).toEqual({ excluded: true, reason: 'sensitive_category' });

    expect(
      shield.isExcludedTransaction(
        { ...sampleTxn, imported_payee: 'DOWNTOWN PRIVATE_CLINIC' },
        ctx,
      ),
    ).toEqual({ excluded: true, reason: 'sensitive_pattern' });

    expect(
      shield.isExcludedTransaction(
        { ...sampleTxn, category: null, imported_payee: 'OSKO TO BOB JONES' },
        ctx,
        { excludeP2P: true },
      ),
    ).toEqual({ excluded: true, reason: 'p2p_transfer' });

    expect(
      shield.isExcludedTransaction(
        { ...sampleTxn, category: null, imported_payee: '12-3456-0123456-00' },
        ctx,
        { excludeP2P: true },
      ),
    ).toEqual({ excluded: true, reason: 'account_transfer' });
  });

  it('deduplicates merchant stubs with opaque IDs and zero raw transaction metadata', () => {
    const shield = new PrivacyShield(makeTestConfig({ privacyMode: 'strict' }));
    const txns: ActualTransaction[] = [
      {
        id: 't1',
        account: 'acct-checking',
        date: '2026-12-01',
        amount: -6500,
        imported_payee: 'EFTPOS FRESH MARKET #101 CARD 1111',
        notes: 'secret note 1',
      },
      {
        id: 't2',
        account: 'acct-credit',
        date: '2026-12-08',
        amount: -9200,
        imported_payee: 'VISA PURCHASE FRESH MARKET #205 CARD 2222',
        notes: 'secret note 2',
      },
      {
        id: 't3',
        account: 'acct-credit',
        date: '2026-12-09',
        amount: -580,
        imported_payee: 'SQ *BLUE BOTTLE COFFEE REF:992233',
      },
    ];

    const groups = shield.buildMerchantStubs(txns, ctx);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.stub).toEqual({
      stubId: 'M-001',
      merchant: 'FRESH MARKET #101',
      direction: 'outflow',
      amountBucket: '$50-$200',
      transactionCount: 2,
    });

    const serializedStubs = JSON.stringify(groups.map((g) => g.stub));
    expect(serializedStubs).not.toContain('t1');
    expect(serializedStubs).not.toContain('2026-12-01');
    expect(serializedStubs).not.toContain('secret note');
    expect(serializedStubs).not.toContain('1111');
    expect(serializedStubs).not.toContain('992233');
  });

  it('masks Layer 1 income and Layer 2A unknown inflows as "Income" in strict and balanced modes while allowing retail refunds', () => {
    const historyOutflows: ActualTransaction[] = [
      {
        id: 'hist-amazon',
        account: 'acct-credit',
        date: '2026-11-15',
        amount: -8900,
        imported_payee: 'AMAZON MARKETPLACE US',
        category: 'cat-groceries',
      },
    ];

    const incomeTxn: ActualTransaction = {
      id: 'inc-salary',
      account: 'acct-checking',
      date: '2026-12-01',
      amount: 450000,
      imported_payee: 'SECRET EMPLOYER CORP',
      category: 'cat-salary',
    };
    const unknownInflow: ActualTransaction = {
      id: 'inc-northstar',
      account: 'acct-checking',
      date: '2026-12-10',
      amount: 12500,
      imported_payee: 'NORTHSTAR PAYOUTS LIMITED',
    };
    const secondUnknownInflow: ActualTransaction = {
      id: 'inc-client',
      account: 'acct-checking',
      date: '2026-12-11',
      amount: 250000,
      imported_payee: 'FREELANCE CLIENT PTY',
    };
    const retailRefund: ActualTransaction = {
      id: 'ref-amazon',
      account: 'acct-credit',
      date: '2026-12-12',
      amount: 8900,
      imported_payee: 'AMAZON MARKETPLACE US',
    };

    for (const mode of ['strict', 'balanced'] as const) {
      const shield = new PrivacyShield(makeTestConfig({ privacyMode: mode }));
      const outflowKeys = shield.buildOutflowMerchantKeys(historyOutflows, ctx);

      // Layer 1: is_income categorized transaction -> "Income"
      const sanitizedSalary = shield.sanitizeTransaction(incomeTxn, ctx, outflowKeys);
      expect(sanitizedSalary.merchant).toBe('Income');
      expect(sanitizedSalary.redactedFields).toContain('income_source');

      // Layer 2A: uncategorized inflow with no prior outflows -> "Income"
      const sanitizedUnknown = shield.sanitizeTransaction(unknownInflow, ctx, outflowKeys);
      expect(sanitizedUnknown.merchant).toBe('Income');
      expect(sanitizedUnknown.redactedFields).toContain('income_source');

      // Layer 2A: uncategorized inflow WITH prior outflow to same merchant -> retail refund, not masked
      const sanitizedRefund = shield.sanitizeTransaction(retailRefund, ctx, outflowKeys);
      expect(sanitizedRefund.merchant).toBe('AMAZON MARKETPLACE US');

      // buildMerchantStubs keeps distinct unknown payers as separate "Income" stubs
      const stubs = shield.buildMerchantStubs(
        [unknownInflow, secondUnknownInflow, retailRefund],
        ctx,
        outflowKeys,
      );
      expect(stubs).toHaveLength(3);
      const incomeStubs = stubs.filter((s) => s.isIncomeMasked);
      expect(incomeStubs).toHaveLength(2);
      expect(incomeStubs.every((s) => s.stub.merchant === 'Income')).toBe(true);
      expect(incomeStubs.every((s) => s.stub.incomeMasked === true)).toBe(true);
      const serialized = JSON.stringify(stubs.map((s) => s.stub));
      expect(serialized).not.toContain('NORTHSTAR');
      expect(serialized).not.toContain('FREELANCE CLIENT');
      expect(serialized).toContain('AMAZON MARKETPLACE US');
    }

    // Full mode remains unredacted
    const fullShield = new PrivacyShield(makeTestConfig({ privacyMode: 'full', redactNotes: false }));
    const fullKeys = fullShield.buildOutflowMerchantKeys(historyOutflows, ctx);
    expect(fullShield.sanitizeTransaction(incomeTxn, ctx, fullKeys).merchant).toBe(
      'SECRET EMPLOYER CORP',
    );
    expect(fullShield.sanitizeTransaction(unknownInflow, ctx, fullKeys).merchant).toBe(
      'NORTHSTAR PAYOUTS LIMITED',
    );
  });
});
