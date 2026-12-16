import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpServer } from '../src/server.js';
import {
  installStdoutGuard,
  restoreStdoutGuard,
} from '../src/utils/stdout-guard.js';
import { makeTestConfig, MockActualClient } from './helpers/mock-actual-client.js';

function parseToolJson<T = Record<string, unknown>>(result: unknown): T {
  const res = result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  const text = res.content[0]?.text ?? '{}';
  return JSON.parse(text) as T;
}

describe('MCP Server end-to-end integration', () => {
  afterEach(() => {
    restoreStdoutGuard();
  });

  async function setupPair(overrides: Parameters<typeof makeTestConfig>[0] = {}) {
    const mockClient = new MockActualClient({
      transactions: [
        // Historical unanimous Woolworths (3 txns) -> Tier 0 local match
        { id: 'h1', account: 'acct-checking', date: '2026-09-05', amount: -8200, imported_payee: 'EFTPOS WOOLWORTHS #101', category: 'cat-groceries' },
        { id: 'h2', account: 'acct-checking', date: '2026-10-05', amount: -7600, imported_payee: 'EFTPOS WOOLWORTHS #102', category: 'cat-groceries' },
        { id: 'h3', account: 'acct-checking', date: '2026-11-05', amount: -9100, imported_payee: 'EFTPOS WOOLWORTHS #103', category: 'cat-groceries' },
        // Uncategorized: Woolworths (resolved locally without AI)
        { id: 'u-local', account: 'acct-checking', date: '2026-12-10', amount: -8850, imported_payee: 'VISA PURCHASE WOOLWORTHS #104 CARD 4444', notes: 'Secret Woolies note' },
        // Uncategorized: 2 transactions at same unknown cafe -> 1 deduplicated opaque stub
        { id: 'u-cafe-1', account: 'acct-credit', date: '2026-12-11', amount: -650, imported_payee: 'SQ *BLUE BOTTLE COFFEE REF:112233', notes: 'Met Sarah about job offer' },
        { id: 'u-cafe-2', account: 'acct-credit', date: '2026-12-12', amount: -720, imported_payee: 'SQ *BLUE BOTTLE COFFEE REF:445566', notes: 'Confidential note' },
        // Uncategorized P2P transfer -> excluded for privacy
        { id: 'u-p2p', account: 'acct-checking', date: '2026-12-12', amount: -25000, imported_payee: 'OSKO PAYMENT TO ALICE PERSONAL' },
      ],
    });

    const config = makeTestConfig(overrides);
    const { server } = createMcpServer({ client: mockClient, config });
    const mcpClient = new Client({ name: 'test-client', version: '1.0.0' });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    return { mockClient, mcpClient, server };
  }

  it('registers all 21 tools with accurate safety annotations and 2 built-in prompts', async () => {
    const { mcpClient, server } = await setupPair();

    const { tools } = await mcpClient.listTools();
    expect(tools).toHaveLength(21);

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get('categorize_prepare')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('categorize_apply')?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get('rule_delete')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('duplicates_find')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('duplicates_merge')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('list_schedules')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('analytics_cashflow_forecast')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('bank_sync_safe')?.annotations?.readOnlyHint).toBe(false);

    const { prompts } = await mcpClient.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual([
      'monthly-budget-review',
      'privacy-categorize',
    ]);

    await mcpClient.close();
    await server.close();
  });

  it('runs privacy-first categorization prepare -> preview -> apply, blocking writes in read-only mode', async () => {
    // 1. Read-only mode blocks apply
    const ro = await setupPair({ readOnly: true, privacyMode: 'strict' });
    const prepRaw = await ro.mcpClient.callTool({
      name: 'categorize_prepare',
      arguments: { startDate: '2026-12-01', endDate: '2026-12-31' },
    });
    const prepText = (prepRaw.content as Array<{ text: string }>)[0]?.text ?? '';

    // Zero leakage assertions
    expect(prepText).not.toContain('u-cafe-1');
    expect(prepText).not.toContain('u-local');
    expect(prepText).not.toContain('Met Sarah');
    expect(prepText).not.toContain('Confidential note');
    expect(prepText).not.toContain('112233');
    expect(prepText).not.toContain('ALICE PERSONAL');
    expect(prepText).not.toContain('Main Checking');

    const prep = parseToolJson<{
      sessionId: string;
      summary: {
        resolvedLocallyWithoutAI: number;
        uniqueMerchantStubsReturned: number;
        excludedForPrivacy: Record<string, number>;
      };
      merchantStubs: Array<{ stubId: string; merchant: string; transactionCount: number }>;
    }>(prepRaw);

    expect(prep.summary.resolvedLocallyWithoutAI).toBe(1);
    expect(prep.summary.uniqueMerchantStubsReturned).toBe(1);
    expect(prep.summary.excludedForPrivacy.p2p_transfer).toBe(1);
    expect(prep.merchantStubs[0]).toMatchObject({
      stubId: 'M-001',
      merchant: 'BLUE BOTTLE COFFEE',
      transactionCount: 2,
    });

    const prevRes = parseToolJson<{ confirmToken: string; summary: { totalTransactionsToUpdate: number } }>(
      await ro.mcpClient.callTool({
        name: 'categorize_preview',
        arguments: {
          sessionId: prep.sessionId,
          includeLocalMatches: true,
          assignments: [
            {
              stubId: 'M-001',
              category: 'Coffee',
              cleanPayeeName: 'Blue Bottle Coffee',
              createRule: true,
            },
          ],
        },
      }),
    );
    expect(prevRes.summary.totalTransactionsToUpdate).toBe(3);

    const blockedApply = await ro.mcpClient.callTool({
      name: 'categorize_apply',
      arguments: { confirmToken: prevRes.confirmToken },
    });
    expect(blockedApply.isError).toBe(true);
    expect(parseToolJson<{ error: string }>(blockedApply).error).toMatch(/read-only/i);

    await ro.mcpClient.close();
    await ro.server.close();

    // 2. Write-enabled mode applies transactions + synthesizes native rule + syncs
    const rw = await setupPair({ readOnly: false, privacyMode: 'strict' });
    const rwPrep = parseToolJson<{ sessionId: string }>(
      await rw.mcpClient.callTool({
        name: 'categorize_prepare',
        arguments: { startDate: '2026-12-01', endDate: '2026-12-31' },
      }),
    );
    const rwPrev = parseToolJson<{ confirmToken: string }>(
      await rw.mcpClient.callTool({
        name: 'categorize_preview',
        arguments: {
          sessionId: rwPrep.sessionId,
          includeLocalMatches: true,
          assignments: [
            {
              stubId: 'M-001',
              category: 'Coffee',
              cleanPayeeName: 'Blue Bottle Coffee',
              createRule: true,
            },
          ],
        },
      }),
    );
    const rwApplied = parseToolJson<{
      status: string;
      transactionsUpdated: number;
      rulesCreated: number;
    }>(
      await rw.mcpClient.callTool({
        name: 'categorize_apply',
        arguments: { confirmToken: rwPrev.confirmToken },
      }),
    );

    expect(rwApplied.status).toBe('applied');
    expect(rwApplied.transactionsUpdated).toBe(3);
    expect(rwApplied.rulesCreated).toBe(1);
    expect(rw.mockClient.syncCount).toBe(1);
    expect(rw.mockClient.createdRules[0]?.stage).toBe('pre');
    expect(rw.mockClient.createdRules[0]?.conditions[0]).toEqual({
      field: 'imported_payee',
      op: 'contains',
      value: 'BLUE BOTTLE COFFEE',
    });

    await rw.mcpClient.close();
    await rw.server.close();
  });

  it('enforces two-step confirmation for rule_create, rule_delete, and budget_set_amount', async () => {
    const { mcpClient, mockClient, server } = await setupPair({ readOnly: false });

    // Create rule via preview -> confirmToken
    const rulePreview = parseToolJson<{ status: string; confirmToken: string }>(
      await mcpClient.callTool({
        name: 'rule_create',
        arguments: { matchValue: 'SPOTIFY', category: 'Subscriptions' },
      }),
    );
    expect(rulePreview.status).toBe('preview');

    const ruleCreated = parseToolJson<{ status: string; ruleId: string }>(
      await mcpClient.callTool({
        name: 'rule_create',
        arguments: {
          matchValue: 'SPOTIFY',
          category: 'Subscriptions',
          confirmToken: rulePreview.confirmToken,
        },
      }),
    );
    expect(ruleCreated.status).toBe('created');
    expect(mockClient.createdRules).toHaveLength(1);

    // Delete rule via preview -> confirmToken
    const delPreview = parseToolJson<{ status: string; confirmToken: string }>(
      await mcpClient.callTool({
        name: 'rule_delete',
        arguments: { ruleId: ruleCreated.ruleId },
      }),
    );
    expect(delPreview.status).toBe('preview');

    const delDone = parseToolJson<{ status: string }>(
      await mcpClient.callTool({
        name: 'rule_delete',
        arguments: { ruleId: ruleCreated.ruleId, confirmToken: delPreview.confirmToken },
      }),
    );
    expect(delDone.status).toBe('deleted');
    expect(mockClient.deletedRuleIds).toEqual([ruleCreated.ruleId]);

    // Budget set amount via preview -> confirmToken
    const budgetPreview = parseToolJson<{ status: string; confirmToken: string }>(
      await mcpClient.callTool({
        name: 'budget_set_amount',
        arguments: { month: '2026-12', category: 'Groceries', amount: 650.25 },
      }),
    );
    expect(budgetPreview.status).toBe('preview');

    const budgetApplied = parseToolJson<{ status: string; budgeted: string }>(
      await mcpClient.callTool({
        name: 'budget_set_amount',
        arguments: {
          month: '2026-12',
          category: 'Groceries',
          amount: 650.25,
          confirmToken: budgetPreview.confirmToken,
        },
      }),
    );
    expect(budgetApplied.status).toBe('applied');
    expect(mockClient.budgetUpdates[0]?.amountCents).toBe(65025);

    await mcpClient.close();
    await server.close();
  });

  it('finds duplicate pairs and enforces two-step confirmation for duplicates_merge', async () => {
    const mockClient = new MockActualClient({
      transactions: [
        {
          id: 'dup-1',
          account: 'acct-checking',
          date: '2026-12-05',
          amount: -4500,
          imported_payee: 'SUPERMART',
          category: 'cat-groceries',
        },
        {
          id: 'dup-2',
          account: 'acct-checking',
          date: '2026-12-05',
          amount: -4500,
          imported_payee: 'VISA PURCHASE SUPERMART CARD 1234',
          imported_id: 'bank-999',
        },
      ],
    });
    const config = makeTestConfig({ readOnly: false, privacyMode: 'strict' });
    const { server } = createMcpServer({ client: mockClient, config });
    const mcpClient = new Client({ name: 'dup-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);

    const found = parseToolJson<{
      sessionId: string;
      summary: { mergeableSameAccountDuplicates: number };
      candidates: Array<{ pairId: string }>;
    }>(
      await mcpClient.callTool({
        name: 'duplicates_find',
        arguments: { startDate: '2026-12-01', endDate: '2026-12-31' },
      }),
    );

    expect(found.summary.mergeableSameAccountDuplicates).toBe(1);
    const pairId = found.candidates[0]!.pairId;

    const preview = parseToolJson<{ status: string; confirmToken: string }>(
      await mcpClient.callTool({
        name: 'duplicates_merge',
        arguments: { sessionId: found.sessionId, pairIds: [pairId] },
      }),
    );
    expect(preview.status).toBe('preview');

    const merged = parseToolJson<{ status: string; pairsMerged: number }>(
      await mcpClient.callTool({
        name: 'duplicates_merge',
        arguments: {
          sessionId: found.sessionId,
          pairIds: [pairId],
          confirmToken: preview.confirmToken,
        },
      }),
    );
    expect(merged.status).toBe('merged');
    expect(merged.pairsMerged).toBe(1);
    expect(mockClient.mergedTransactionPairs).toEqual([['dup-1', 'dup-2']]);
    expect(mockClient.syncCount).toBe(1);

    await mcpClient.close();
    await server.close();
  });

  it('runs bank_sync_safe with mutex lock, pre/post sync, cooldown, and post-sync duplicate check', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'actual-privacy-mcp-sync-int-'));
    try {
      // Blocked in read-only mode
      const ro = await setupPair({ readOnly: true, dataDir: tempDir });
      const blocked = await ro.mcpClient.callTool({ name: 'bank_sync_safe', arguments: {} });
      expect(blocked.isError).toBe(true);
      await ro.mcpClient.close();
      await ro.server.close();

      // Write-enabled mode runs pre-sync, runBankSync, post-sync, and detects post-sync duplicates
      const mockClient = new MockActualClient({
        transactions: [
          {
            id: 'post-1',
            account: 'acct-checking',
            date: new Date().toISOString().slice(0, 10),
            amount: -3200,
            imported_payee: 'SUPERMART',
            imported_id: 'bank-sync-1',
          },
          {
            id: 'post-2',
            account: 'acct-checking',
            date: new Date().toISOString().slice(0, 10),
            amount: -3200,
            imported_payee: 'SUPERMART',
            imported_id: 'bank-sync-1',
          },
        ],
      });
      mockClient.onBankSync = () => ({
        newTransactionsCount: 2,
        matchedTransactionsCount: 0,
        updatedAccountIds: ['acct-checking'],
      });

      const config = makeTestConfig({ readOnly: false, privacyMode: 'strict', dataDir: tempDir });
      const { server } = createMcpServer({ client: mockClient, config });
      const mcpClient = new Client({ name: 'sync-client', version: '1.0.0' });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), mcpClient.connect(ct)]);

      const first = parseToolJson<{
        status: string;
        bankSync: { newTransactionsCount: number; updatedAccounts: string[] };
        postSyncDuplicates: { mergeableDuplicatesFound: number; duplicateSessionId?: string };
      }>(await mcpClient.callTool({ name: 'bank_sync_safe', arguments: {} }));

      expect(first.status).toBe('synced');
      expect(mockClient.syncCount).toBe(2); // pre-sync + post-sync
      expect(first.bankSync.newTransactionsCount).toBe(2);
      expect(first.bankSync.updatedAccounts).toEqual(['checking-1']); // masked in strict mode
      expect(first.postSyncDuplicates.mergeableDuplicatesFound).toBe(1);
      expect(first.postSyncDuplicates.duplicateSessionId).toMatch(/^dup_/);

      // Immediate second call triggers cooldown guard
      const second = parseToolJson<{ status: string }>(
        await mcpClient.callTool({ name: 'bank_sync_safe', arguments: { minIntervalSeconds: 60 } }),
      );
      expect(second.status).toBe('cooldown_skipped');

      await mcpClient.close();
      await server.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('redirects console.log to stderr when stdout guard is installed', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    installStdoutGuard();
    console.log('diagnostic log from @actual-app/api');

    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('diagnostic log from @actual-app/api'),
    );

    stderrSpy.mockRestore();
    stdoutSpy.mockRestore();
  });
});
