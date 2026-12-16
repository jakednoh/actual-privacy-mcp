import { describe, expect, it } from 'vitest';
import type { ActualRule, ActualTransaction } from '../../src/actual/types.js';
import { matchTransactionsLocally } from '../../src/categorization/local-matcher.js';
import {
  detectRuleConflict,
  extractRuleMatchPattern,
  proposeRulesFromHistory,
} from '../../src/categorization/rule-synthesizer.js';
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
const shield = new PrivacyShield(makeTestConfig({ privacyMode: 'strict' }));

describe('Tier 0 local matcher & rule synthesis', () => {
  const existingRules: ActualRule[] = [
    {
      id: 'rule-netflix',
      stage: 'default',
      conditionsOp: 'and',
      conditions: [{ field: 'imported_payee', op: 'contains', value: 'NETFLIX' }],
      actions: [{ op: 'set', field: 'category', value: 'cat-subs' }],
    },
  ];

  const historicalCategorized: ActualTransaction[] = [
    {
      id: 'h1',
      account: 'acct-checking',
      date: '2026-09-02',
      amount: -8400,
      imported_payee: 'EFTPOS WOOLWORTHS #101',
      category: 'cat-groceries',
    },
    {
      id: 'h2',
      account: 'acct-checking',
      date: '2026-10-04',
      amount: -9200,
      imported_payee: 'EFTPOS WOOLWORTHS #202',
      category: 'cat-groceries',
    },
    {
      id: 'h3',
      account: 'acct-checking',
      date: '2026-11-05',
      amount: -7700,
      imported_payee: 'VISA PURCHASE WOOLWORTHS #303 CARD 4321',
      category: 'cat-groceries',
    },
    // Mixed merchant (only 50% agreement) -> should NOT auto-match locally
    {
      id: 'h4',
      account: 'acct-credit',
      date: '2026-09-10',
      amount: -4500,
      imported_payee: 'AMAZON MARKETPLACE',
      category: 'cat-groceries',
    },
    {
      id: 'h5',
      account: 'acct-credit',
      date: '2026-10-10',
      amount: -4500,
      imported_payee: 'AMAZON MARKETPLACE',
      category: 'cat-dining',
    },
    {
      id: 'h6',
      account: 'acct-credit',
      date: '2026-11-10',
      amount: -4500,
      imported_payee: 'AMAZON MARKETPLACE',
      category: 'cat-subs',
    },
  ];

  it('resolves existing rule matches and unanimous historical merchants locally without AI', () => {
    const uncategorized: ActualTransaction[] = [
      {
        id: 'u1',
        account: 'acct-credit',
        date: '2026-12-01',
        amount: -2299,
        imported_payee: 'NETFLIX.COM REF:123456',
      },
      {
        id: 'u2',
        account: 'acct-checking',
        date: '2026-12-03',
        amount: -8910,
        imported_payee: 'EFTPOS WOOLWORTHS #404',
      },
      {
        id: 'u3',
        account: 'acct-credit',
        date: '2026-12-05',
        amount: -4500,
        imported_payee: 'AMAZON MARKETPLACE',
      },
      {
        id: 'u4',
        account: 'acct-credit',
        date: '2026-12-06',
        amount: -650,
        imported_payee: 'SQ *BRAND NEW CAFE',
      },
    ];

    const res = matchTransactionsLocally(
      uncategorized,
      historicalCategorized,
      existingRules,
      ctx,
      shield,
    );

    expect(res.matched).toHaveLength(2);
    expect(res.matched.find((m) => m.transaction.id === 'u1')?.source).toBe('existing_rule');
    expect(res.matched.find((m) => m.transaction.id === 'u1')?.categoryName).toBe('Subscriptions');
    expect(res.matched.find((m) => m.transaction.id === 'u2')?.source).toBe('historical_consensus');
    expect(res.matched.find((m) => m.transaction.id === 'u2')?.categoryName).toBe('Groceries');

    expect(res.unmatched.map((t) => t.id)).toEqual(['u3', 'u4']);
  });

  it('proposes native rules from history only for uncovered, consistent merchants', () => {
    const proposals = proposeRulesFromHistory(
      [
        ...historicalCategorized,
        {
          id: 'h7',
          account: 'acct-credit',
          date: '2026-09-01',
          amount: -2299,
          imported_payee: 'NETFLIX.COM',
          category: 'cat-subs',
        },
        {
          id: 'h8',
          account: 'acct-credit',
          date: '2026-10-01',
          amount: -2299,
          imported_payee: 'NETFLIX.COM',
          category: 'cat-subs',
        },
        {
          id: 'h9',
          account: 'acct-credit',
          date: '2026-11-01',
          amount: -2299,
          imported_payee: 'NETFLIX.COM',
          category: 'cat-subs',
        },
      ],
      existingRules,
      ctx,
      shield,
    );

    // Woolworths should be proposed; Netflix already has a rule; Amazon has low agreement
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.matchValue).toBe('WOOLWORTHS');
    expect(proposals[0]?.categoryName).toBe('Groceries');
  });

  it('rejects unsafe/generic rule patterns and detects rule conflicts', () => {
    expect(extractRuleMatchPattern('[P2P_TRANSFER]')).toBeNull();
    expect(extractRuleMatchPattern('AB')).toBeNull();
    expect(extractRuleMatchPattern('WOOLWORTHS #402 [CARD]')).toBe('WOOLWORTHS');

    const conflict = detectRuleConflict(
      existingRules,
      'imported_payee',
      'NETFLIX.COM',
      'cat-subs',
      ctx,
    );
    expect(conflict).toBeDefined();
    expect(conflict?.existingRuleId).toBe('rule-netflix');
  });
});
