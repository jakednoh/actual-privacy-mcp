import { describe, expect, it } from 'vitest';
import type { ActualTransaction } from '../../src/actual/types.js';
import { buildLookupContext, PrivacyShield } from '../../src/privacy/shield.js';
import {
  findTransactionHandles,
  TransactionSessionStore,
} from '../../src/transactions/session-store.js';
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
const balancedShield = new PrivacyShield(makeTestConfig({ privacyMode: 'balanced', redactNotes: true }));
const fullShield = new PrivacyShield(makeTestConfig({ privacyMode: 'full', redactNotes: false }));

describe('findTransactionHandles & TransactionSessionStore', () => {
  const sampleTxns: ActualTransaction[] = [
    {
      id: 'txn-club-1',
      account: 'acct-credit',
      date: '2026-12-18',
      amount: -41220,
      imported_payee: 'IPY*METROCLUB Sydney CARD 9988',
      category: 'cat-dining',
      notes: 'top secret existing note',
      cleared: true,
    },
    {
      id: 'txn-cafe-1',
      account: 'acct-checking',
      date: '2026-12-19',
      amount: -750,
      imported_payee: 'CORNER CAFE',
      cleared: false,
    },
    {
      id: 'txn-private-1',
      account: 'acct-private',
      date: '2026-12-20',
      amount: -90000,
      imported_payee: 'IPY*METROCLUB VIP',
      cleared: true,
    },
  ];

  it('finds transactions by merchant query and amount range while maintaining strict privacy', () => {
    const res = findTransactionHandles(sampleTxns, ctx, strictShield, {
      query: 'METROCLUB',
      minAmountCents: 41000,
      maxAmountCents: 41500,
      direction: 'outflow',
    });

    expect(res.excludedCount).toBe(1); // acct-private excluded
    expect(res.totalMatched).toBe(1);
    expect(res.records).toHaveLength(1);

    const rec = res.records[0]!;
    expect(rec.handle).toBe('TX-001');
    expect(rec.transactionId).toBe('txn-club-1');
    expect(rec.view.date).toBe('2026-12');
    expect(rec.view.amount).toBeUndefined();
    expect(rec.view.amountBucket).toBe('$200-$1,000');
    expect(rec.view.hasNotes).toBe(true);
    expect(rec.view.notes).toBeUndefined();

    const serialized = JSON.stringify(rec.view);
    expect(serialized).not.toContain('txn-club-1');
    expect(serialized).not.toContain('9988');
    expect(serialized).not.toContain('top secret existing note');
    expect(serialized).not.toContain('Visa Platinum');
    expect(serialized).not.toContain('412.20');
  });

  it('prevents note oracle probing in strict/redacted modes while allowing note search in full mode', () => {
    const strictProbe = findTransactionHandles(sampleTxns, ctx, strictShield, {
      query: 'top secret',
      redactNotes: true,
    });
    expect(strictProbe.records).toHaveLength(0);

    const balancedRedactedProbe = findTransactionHandles(sampleTxns, ctx, balancedShield, {
      query: 'top secret',
      redactNotes: true,
    });
    expect(balancedRedactedProbe.records).toHaveLength(0);

    const fullSearch = findTransactionHandles(sampleTxns, ctx, fullShield, {
      query: 'top secret',
      redactNotes: false,
    });
    expect(fullSearch.records).toHaveLength(1);
    expect(fullSearch.records[0]?.view.notes).toBe('top secret existing note');
    expect(fullSearch.records[0]?.view.amount).toBe('-$412.20');
  });

  it('expires ephemeral sessions past TTL', () => {
    let now = 1_000_000;
    const store = new TransactionSessionStore(5_000, () => now);
    const { records } = findTransactionHandles(sampleTxns, ctx, strictShield, {
      query: 'METROCLUB',
    });

    const session = store.create(records);
    expect(session.sessionId).toMatch(/^txn_/);
    expect(store.get(session.sessionId).handlesById.get('TX-001')?.transactionId).toBe('txn-club-1');

    now += 6_000;
    expect(() => store.get(session.sessionId)).toThrow(/expired/i);
  });
});
