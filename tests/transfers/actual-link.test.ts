import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as api from '@actual-app/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { linkTransferWithApi } from '../../src/actual/client.js';

describe('linkTransferWithApi (real @actual-app/api SQLite engine)', () => {
  let tempDir: string;
  let checkingId: string;
  let creditId: string;
  let offBudgetId: string;
  let categoryId: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'actual-privacy-mcp-xfer-'));
    await api.init({ dataDir: tempDir });
    await api.runImport('TransferLinkTestBudget', async () => {
      const groupId = await api.createCategoryGroup({ name: 'Living' });
      categoryId = await api.createCategory({ name: 'Savings Allocation', group_id: groupId });

      checkingId = await api.createAccount({ name: 'Checking', offbudget: false });
      creditId = await api.createAccount({ name: 'Visa Card', offbudget: false });
      offBudgetId = await api.createAccount({ name: 'Brokerage', offbudget: true });
    });

    const budgets = await api.getBudgets();
    const created = budgets.find((b) => b.name === 'TransferLinkTestBudget');
    if (!created?.id) {
      throw new Error('Failed to create local Actual Budget for transfer link test.');
    }
    await api.loadBudget(created.id);
  });

  afterAll(async () => {
    try {
      await api.shutdown();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('links two bank-imported on-budget transactions while preserving both imported_ids, dates, and clearing categories', async () => {
    await api.addTransactions(checkingId, [
      {
        date: '2026-12-10',
        amount: -50000,
        payee_name: 'VISA CARD EPAY',
        imported_payee: 'VISA CARD EPAY',
        imported_id: 'chk-imp-001',
        category: categoryId,
        cleared: true,
        notes: 'Checking note',
      },
    ]);
    await api.addTransactions(creditId, [
      {
        date: '2026-12-12',
        amount: 50000,
        payee_name: 'PAYMENT THANK YOU',
        imported_payee: 'PAYMENT THANK YOU',
        imported_id: 'cc-imp-002',
        category: categoryId,
        cleared: true,
        notes: 'Card note',
      },
    ]);

    const chkBefore = await api.getTransactions(checkingId, '2026-12-01', '2026-12-31');
    const ccBefore = await api.getTransactions(creditId, '2026-12-01', '2026-12-31');
    expect(chkBefore).toHaveLength(1);
    expect(ccBefore).toHaveLength(1);

    const result = await linkTransferWithApi(chkBefore[0]!.id, ccBefore[0]!.id);
    expect(result.categoryCleared).toBe(true);
    expect(result.fromTransactionId).toBe(chkBefore[0]!.id);
    expect(result.toTransactionId).toBe(ccBefore[0]!.id);

    const chkAfter = await api.getTransactions(checkingId, '2026-12-01', '2026-12-31');
    const ccAfter = await api.getTransactions(creditId, '2026-12-01', '2026-12-31');
    // Zero stray synthetic transactions left behind
    expect(chkAfter).toHaveLength(1);
    expect(ccAfter).toHaveLength(1);

    const payees = await api.getPayees();
    const checkingTransferPayee = payees.find((p) => p.transfer_acct === checkingId);
    const creditTransferPayee = payees.find((p) => p.transfer_acct === creditId);

    // Bidirectional native transfer link
    expect(chkAfter[0]!.transfer_id).toBe(ccAfter[0]!.id);
    expect(ccAfter[0]!.transfer_id).toBe(chkAfter[0]!.id);
    expect(chkAfter[0]!.payee).toBe(creditTransferPayee?.id);
    expect(ccAfter[0]!.payee).toBe(checkingTransferPayee?.id);

    // Both bank imported_ids, dates, and cleared flags preserved
    expect(chkAfter[0]!.imported_id).toBe('chk-imp-001');
    expect(ccAfter[0]!.imported_id).toBe('cc-imp-002');
    expect(chkAfter[0]!.date).toBe('2026-12-10');
    expect(ccAfter[0]!.date).toBe('2026-12-12');
    expect(chkAfter[0]!.cleared).toBe(true);
    expect(ccAfter[0]!.cleared).toBe(true);

    // Both categories cleared for internal on-budget transfer
    expect(chkAfter[0]!.category).toBeNull();
    expect(ccAfter[0]!.category).toBeNull();

    // Rejects re-linking an already linked pair
    await expect(
      linkTransferWithApi(chkAfter[0]!.id, ccAfter[0]!.id),
    ).rejects.toThrow(/already linked/i);
  });

  it('links an on-budget to off-budget transfer while preserving the on-budget category and both imported_ids', async () => {
    await api.addTransactions(checkingId, [
      {
        date: '2026-12-15',
        amount: -100000,
        payee_name: 'BROKERAGE TRANSFER',
        imported_payee: 'BROKERAGE TRANSFER',
        imported_id: 'chk-imp-inv-1',
        category: categoryId,
        cleared: true,
      },
    ]);
    await api.addTransactions(offBudgetId, [
      {
        date: '2026-12-16',
        amount: 100000,
        payee_name: 'ACH DEPOSIT',
        imported_payee: 'ACH DEPOSIT',
        imported_id: 'inv-imp-1',
        cleared: true,
      },
    ]);

    const chkTxns = await api.getTransactions(checkingId, '2026-12-15', '2026-12-15');
    const invTxns = await api.getTransactions(offBudgetId, '2026-12-16', '2026-12-16');
    expect(chkTxns).toHaveLength(1);
    expect(invTxns).toHaveLength(1);

    const result = await linkTransferWithApi(chkTxns[0]!.id, invTxns[0]!.id);
    expect(result.categoryCleared).toBe(false);

    const chkAfter = await api.getTransactions(checkingId, '2026-12-15', '2026-12-15');
    const invAfter = await api.getTransactions(offBudgetId, '2026-12-15', '2026-12-16');
    expect(chkAfter).toHaveLength(1);
    expect(invAfter).toHaveLength(1);

    expect(chkAfter[0]!.transfer_id).toBe(invAfter[0]!.id);
    expect(invAfter[0]!.transfer_id).toBe(chkAfter[0]!.id);
    expect(chkAfter[0]!.imported_id).toBe('chk-imp-inv-1');
    expect(invAfter[0]!.imported_id).toBe('inv-imp-1');
    // On-budget leg preserves category; off-budget leg has no category
    expect(chkAfter[0]!.category).toBe(categoryId);
    expect(invAfter[0]!.category).toBeNull();
  });
});
