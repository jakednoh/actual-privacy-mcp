import { describe, expect, it } from 'vitest';
import { assertWriteAllowed, ConfirmationStore } from '../../src/safety/confirm-store.js';
import { makeTestConfig } from '../helpers/mock-actual-client.js';

describe('ConfirmationStore & write safety', () => {
  it('blocks writes when readOnly is true and allows when false', () => {
    expect(() => assertWriteAllowed(makeTestConfig({ readOnly: true }), 'rule_create')).toThrow(
      /read-only mode/i,
    );
    expect(() =>
      assertWriteAllowed(makeTestConfig({ readOnly: false }), 'rule_create'),
    ).not.toThrow();
  });

  it('enforces single-use, action-scoped, payload-bound tokens', () => {
    let now = 1_000_000;
    const store = new ConfirmationStore(60_000, () => now);
    const payload = { month: '2026-12', categoryId: 'cat-groceries', amountCents: 50000 };

    const { token } = store.create('budget_set_amount', payload);

    // Wrong action fails without burning valid action check? Wait: verify error thrown
    expect(() => store.consume(token, 'rule_delete')).toThrow(/scoped to action/i);

    // Tampered payload fails
    expect(() =>
      store.consume(token, 'budget_set_amount', { ...payload, amountCents: 99999 }),
    ).toThrow(/does not match/i);

    // Exact match succeeds
    const consumed = store.consume<typeof payload>(token, 'budget_set_amount', payload);
    expect(consumed).toEqual(payload);

    // Replay is rejected
    expect(() => store.consume(token, 'budget_set_amount', payload)).toThrow(/Invalid or expired/i);
  });

  it('rejects expired tokens', () => {
    let now = 1_000_000;
    const store = new ConfirmationStore(5_000, () => now);
    const { token } = store.create('rule_delete', { ruleId: 'r1' });

    now += 6_000;
    expect(() => store.consume(token, 'rule_delete')).toThrow(/expired/i);
  });
});
