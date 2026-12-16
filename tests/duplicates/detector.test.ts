import { describe, expect, it } from 'vitest';
import type { ActualTransaction } from '../../src/actual/types.js';
import { findDuplicateCandidates } from '../../src/duplicates/detector.js';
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
const strictShield = new PrivacyShield(makeTestConfig({ privacyMode: 'strict' }));

describe('findDuplicateCandidates', () => {
  it('detects exact & near duplicates, flags distinct bank IDs, and keeps strict privacy', () => {
    const txns: ActualTransaction[] = [
      // Classic CSV + bank sync duplicate (1 day apart, one has imported_id)
      {
        id: 'dup-manual',
        account: 'acct-checking',
        date: '2026-12-05',
        amount: -8450,
        imported_payee: 'WOOLWORTHS #101',
        category: 'cat-groceries',
        cleared: false,
        notes: 'secret manual note',
      },
      {
        id: 'dup-bank',
        account: 'acct-checking',
        date: '2026-12-06',
        amount: -8450,
        imported_payee: 'VISA PURCHASE WOOLWORTHS #101 CARD 9988',
        category: 'cat-groceries',
        cleared: true,
        imported_id: 'bank-sync-123',
      },
      // Two same-day coffees with two DISTINCT bank IDs (flagged carefully)
      {
        id: 'coffee-1',
        account: 'acct-credit',
        date: '2026-12-08',
        amount: -650,
        imported_payee: 'CORNER CAFE',
        imported_id: 'bank-c-1',
      },
      {
        id: 'coffee-2',
        account: 'acct-credit',
        date: '2026-12-08',
        amount: -650,
        imported_payee: 'CORNER CAFE',
        imported_id: 'bank-c-2',
      },
      // Unlinked cross-account transfer (opposite signs, 1 day apart)
      {
        id: 'xfer-out',
        account: 'acct-checking',
        date: '2026-12-10',
        amount: -50000,
        imported_payee: 'CARD PAYMENT',
      },
      {
        id: 'xfer-in',
        account: 'acct-credit',
        date: '2026-12-11',
        amount: 50000,
        imported_payee: 'PAYMENT RECEIVED THANK YOU',
      },
    ];

    const { candidates } = findDuplicateCandidates(txns, ctx, strictShield, {
      maxDayGap: 3,
      includeUnlinkedTransfers: true,
    });

    expect(candidates).toHaveLength(3);

    const woolworths = candidates.find((c) => c.view.kind === 'near_duplicate');
    expect(woolworths).toBeDefined();
    expect(woolworths?.view.confidence).toBe('high');
    expect(woolworths?.mergeable).toBe(true);
    expect(woolworths?.view.dayGap).toBe(1);
    expect(woolworths?.view.amount).toBeUndefined(); // strict mode
    expect(woolworths?.view.amountBucket).toBe('$50-$200');
    expect(woolworths?.view.transactions[0].hasImportedId).toBe(false);
    expect(woolworths?.view.transactions[1].hasImportedId).toBe(true);

    const coffee = candidates.find((c) => c.view.kind === 'exact_duplicate');
    expect(coffee?.view.bothHaveDistinctBankIds).toBe(true);
    expect(coffee?.view.confidence).toBe('medium');

    const xfer = candidates.find((c) => c.view.kind === 'unlinked_transfer');
    expect(xfer).toBeDefined();
    expect(xfer?.mergeable).toBe(false);
    expect(xfer?.view.direction).toBe('transfer');

    // Zero raw IDs, bank import IDs, card numbers, notes, or real account names leaked
    const serialized = JSON.stringify(candidates.map((c) => c.view));
    expect(serialized).not.toContain('dup-manual');
    expect(serialized).not.toContain('bank-sync-123');
    expect(serialized).not.toContain('9988');
    expect(serialized).not.toContain('secret manual note');
    expect(serialized).not.toContain('Main Checking');
  });
});
