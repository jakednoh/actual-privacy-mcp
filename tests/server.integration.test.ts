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

  it('registers all 25 tools with accurate safety annotations and 2 built-in prompts', async () => {
    const { mcpClient, server } = await setupPair();

    const { tools } = await mcpClient.listTools();
    expect(tools).toHaveLength(25);

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get('categorize_prepare')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('categorize_apply')?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get('rule_delete')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('duplicates_find')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('duplicates_merge')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('transfers_find')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('transfers_link')?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get('transfers_link')?.annotations?.destructiveHint).toBe(false);
    expect(byName.get('transactions_find')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('transactions_update')?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get('transactions_update')?.annotations?.destructiveHint).toBe(false);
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

  it('finds unlinked transfers, enforces two-step confirmation for transfers_link, and shares sessions with duplicates_find', async () => {
    const makeTxns = () => [
      // Same-account duplicate
      {
        id: 'dup-a',
        account: 'acct-checking',
        date: '2026-12-05',
        amount: -4500,
        imported_payee: 'SUPERMART',
      },
      {
        id: 'dup-b',
        account: 'acct-checking',
        date: '2026-12-05',
        amount: -4500,
        imported_payee: 'SUPERMART',
        imported_id: 'bank-dup-b',
      },
      // Unlinked cross-account transfer (both bank-imported, one categorized)
      {
        id: 'xfer-out-1',
        account: 'acct-checking',
        date: '2026-12-10',
        amount: -50000,
        imported_payee: 'VISA PLATINUM EPAY CARD 7788',
        imported_id: 'bank-out-1',
        category: 'cat-bills',
        notes: 'private credit payment note',
      },
      {
        id: 'xfer-in-1',
        account: 'acct-credit',
        date: '2026-12-12',
        amount: 50000,
        imported_payee: 'PAYMENT RECEIVED THANK YOU',
        imported_id: 'bank-in-1',
      },
    ];

    // 1. Read-only mode allows transfers_find + preview, blocks execute, and keeps strict privacy
    const roMock = new MockActualClient({ transactions: makeTxns() });
    const roServerPair = createMcpServer({
      client: roMock,
      config: makeTestConfig({ readOnly: true, privacyMode: 'strict' }),
    });
    const roClient = new Client({ name: 'xfer-ro-client', version: '1.0.0' });
    const [roCt, roSt] = InMemoryTransport.createLinkedPair();
    await Promise.all([roServerPair.server.connect(roSt), roClient.connect(roCt)]);

    const foundRaw = await roClient.callTool({
      name: 'transfers_find',
      arguments: { startDate: '2026-12-01', endDate: '2026-12-31' },
    });
    const foundText = (foundRaw.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(foundText).not.toContain('xfer-out-1');
    expect(foundText).not.toContain('bank-out-1');
    expect(foundText).not.toContain('7788');
    expect(foundText).not.toContain('private credit payment note');
    expect(foundText).not.toContain('Main Checking');

    const found = parseToolJson<{
      sessionId: string;
      summary: { unlinkedTransfersFound: number; highConfidenceCount: number };
      candidates: Array<{ pairId: string; budgetImpact: string; dayGap: number }>;
    }>(foundRaw);
    expect(found.sessionId).toMatch(/^xfer_/);
    expect(found.summary.unlinkedTransfersFound).toBe(1);
    expect(found.summary.highConfidenceCount).toBe(1);
    expect(found.candidates[0]?.budgetImpact).toBe('on_budget_to_on_budget');

    const roPreview = parseToolJson<{
      status: string;
      readOnlyWarning?: string;
      confirmToken: string;
    }>(
      await roClient.callTool({
        name: 'transfers_link',
        arguments: { sessionId: found.sessionId, pairIds: [found.candidates[0]!.pairId] },
      }),
    );
    expect(roPreview.status).toBe('preview');
    expect(roPreview.readOnlyWarning).toMatch(/read-only/i);

    const roBlocked = await roClient.callTool({
      name: 'transfers_link',
      arguments: {
        sessionId: found.sessionId,
        pairIds: [found.candidates[0]!.pairId],
        confirmToken: roPreview.confirmToken,
      },
    });
    expect(roBlocked.isError).toBe(true);
    expect(parseToolJson<{ error: string }>(roBlocked).error).toMatch(/read-only/i);

    await roClient.close();
    await roServerPair.server.close();

    // 2. Write-enabled mode: duplicates_find detects BOTH a duplicate and an unlinked transfer;
    //    merging the duplicate preserves the session so transfers_link can link the transfer right after!
    const rwMock = new MockActualClient({ transactions: makeTxns() });
    const rwServerPair = createMcpServer({
      client: rwMock,
      config: makeTestConfig({ readOnly: false, privacyMode: 'strict' }),
    });
    const rwClient = new Client({ name: 'xfer-rw-client', version: '1.0.0' });
    const [rwCt, rwSt] = InMemoryTransport.createLinkedPair();
    await Promise.all([rwServerPair.server.connect(rwSt), rwClient.connect(rwCt)]);

    const dupScan = parseToolJson<{
      sessionId: string;
      summary: {
        mergeableSameAccountDuplicates: number;
        unlinkedCrossAccountTransfers: number;
      };
      candidates: Array<{ pairId: string; kind: string; mergeable: boolean; linkable: boolean }>;
    }>(
      await rwClient.callTool({
        name: 'duplicates_find',
        arguments: { startDate: '2026-12-01', endDate: '2026-12-31' },
      }),
    );

    expect(dupScan.summary.mergeableSameAccountDuplicates).toBe(1);
    expect(dupScan.summary.unlinkedCrossAccountTransfers).toBe(1);

    const dupPair = dupScan.candidates.find((c) => c.mergeable)!;
    const xferPair = dupScan.candidates.find((c) => c.linkable)!;

    // Wrong-tool guard: transfers_link rejects same-account duplicates
    const wrongTool = await rwClient.callTool({
      name: 'transfers_link',
      arguments: { sessionId: dupScan.sessionId, pairIds: [dupPair.pairId] },
    });
    expect(wrongTool.isError).toBe(true);
    expect(parseToolJson<{ error: string }>(wrongTool).error).toMatch(/duplicates_merge/i);

    // Merge the same-account duplicate first
    const mergePrev = parseToolJson<{ confirmToken: string }>(
      await rwClient.callTool({
        name: 'duplicates_merge',
        arguments: { sessionId: dupScan.sessionId, pairIds: [dupPair.pairId] },
      }),
    );
    const mergeDone = parseToolJson<{ status: string }>(
      await rwClient.callTool({
        name: 'duplicates_merge',
        arguments: {
          sessionId: dupScan.sessionId,
          pairIds: [dupPair.pairId],
          confirmToken: mergePrev.confirmToken,
        },
      }),
    );
    expect(mergeDone.status).toBe('merged');

    // Now link the unlinked transfer using the SAME sessionId!
    const linkPrev = parseToolJson<{ status: string; confirmToken: string }>(
      await rwClient.callTool({
        name: 'transfers_link',
        arguments: { sessionId: dupScan.sessionId, pairIds: [xferPair.pairId] },
      }),
    );
    expect(linkPrev.status).toBe('preview');

    const linkDone = parseToolJson<{
      status: string;
      pairsLinked: number;
      linkedPairs: Array<{ pairId: string; categoryCleared: boolean }>;
    }>(
      await rwClient.callTool({
        name: 'transfers_link',
        arguments: {
          sessionId: dupScan.sessionId,
          pairIds: [xferPair.pairId],
          confirmToken: linkPrev.confirmToken,
        },
      }),
    );

    expect(linkDone.status).toBe('linked');
    expect(linkDone.pairsLinked).toBe(1);
    expect(linkDone.linkedPairs[0]?.categoryCleared).toBe(true);
    expect(rwMock.linkedTransferPairs).toEqual([['xfer-out-1', 'xfer-in-1']]);
    expect(rwMock.syncCount).toBe(2); // 1 after merge + 1 after link

    // Both transactions preserved with their original imported_ids and mutually linked transfer_id
    const outAfter = rwMock.state.transactions.find((t) => t.id === 'xfer-out-1');
    const inAfter = rwMock.state.transactions.find((t) => t.id === 'xfer-in-1');
    expect(outAfter?.transfer_id).toBe('xfer-in-1');
    expect(inAfter?.transfer_id).toBe('xfer-out-1');
    expect(outAfter?.imported_id).toBe('bank-out-1');
    expect(inAfter?.imported_id).toBe('bank-in-1');
    expect(outAfter?.category).toBeNull();
    expect(inAfter?.category).toBeNull();

    await rwClient.close();
    await rwServerPair.server.close();
  });

  it('finds transactions with opaque handles and enforces two-step preview/confirm for transactions_update (category + notes)', async () => {
    const makeTxns = () => [
      {
        id: 'txn-club-real-id',
        account: 'acct-credit',
        date: '2026-12-18',
        amount: -41220,
        imported_payee: 'IPY*METROCLUB Sydney CARD 5511',
        category: 'cat-dining',
        notes: 'Existing private note',
        cleared: true,
      },
      {
        id: 'txn-other',
        account: 'acct-checking',
        date: '2026-12-19',
        amount: -1200,
        imported_payee: 'CORNER CAFE',
        cleared: true,
      },
    ];

    // 1. Read-only mode allows lookup + preview, blocks apply, and hides raw IDs/notes in strict mode
    const roMock = new MockActualClient({ transactions: makeTxns() });
    const roPair = createMcpServer({
      client: roMock,
      config: makeTestConfig({ readOnly: true, privacyMode: 'strict' }),
    });
    const roClient = new Client({ name: 'txn-ro-client', version: '1.0.0' });
    const [roCt, roSt] = InMemoryTransport.createLinkedPair();
    await Promise.all([roPair.server.connect(roSt), roClient.connect(roCt)]);

    const findRaw = await roClient.callTool({
      name: 'transactions_find',
      arguments: {
        query: 'METROCLUB',
        minAmount: 410,
        maxAmount: 415,
        startDate: '2026-12-01',
        endDate: '2026-12-31',
      },
    });
    const findText = (findRaw.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(findText).not.toContain('txn-club-real-id');
    expect(findText).not.toContain('5511');
    expect(findText).not.toContain('Existing private note');
    expect(findText).not.toContain('Visa Platinum');
    expect(findText).not.toContain('412.20');

    const found = parseToolJson<{
      sessionId: string;
      availableCategories: string[];
      transactions: Array<{ handle: string; hasNotes: boolean; category: string | null }>;
    }>(findRaw);
    expect(found.sessionId).toMatch(/^txn_/);
    expect(found.transactions).toHaveLength(1);
    expect(found.transactions[0]).toMatchObject({
      handle: 'TX-001',
      hasNotes: true,
      category: 'Dining Out',
    });
    // Sensitive category ("Medical") must not appear in availableCategories
    expect(found.availableCategories).not.toContain('Medical');

    const roPrev = parseToolJson<{
      status: string;
      readOnlyWarning?: string;
      warnings?: string[];
      confirmToken: string;
    }>(
      await roClient.callTool({
        name: 'transactions_update',
        arguments: {
          sessionId: found.sessionId,
          updates: [
            {
              handle: 'TX-001',
              category: 'Subscriptions',
              notes: 'Annual club membership',
            },
          ],
        },
      }),
    );
    expect(roPrev.status).toBe('preview');
    expect(roPrev.readOnlyWarning).toMatch(/read-only/i);
    // Warns about overwriting existing notes without leaking them
    expect(roPrev.warnings?.[0]).toMatch(/overwritten/i);
    expect(JSON.stringify(roPrev)).not.toContain('Existing private note');

    const roBlocked = await roClient.callTool({
      name: 'transactions_update',
      arguments: {
        sessionId: found.sessionId,
        updates: [
          {
            handle: 'TX-001',
            category: 'Subscriptions',
            notes: 'Annual club membership',
          },
        ],
        confirmToken: roPrev.confirmToken,
      },
    });
    expect(roBlocked.isError).toBe(true);
    expect(parseToolJson<{ error: string }>(roBlocked).error).toMatch(/read-only/i);

    await roClient.close();
    await roPair.server.close();

    // 2. Write-enabled mode: update category + append note locally without exposing existing note
    const rwMock = new MockActualClient({ transactions: makeTxns() });
    const rwPair = createMcpServer({
      client: rwMock,
      config: makeTestConfig({ readOnly: false, privacyMode: 'strict' }),
    });
    const rwClient = new Client({ name: 'txn-rw-client', version: '1.0.0' });
    const [rwCt, rwSt] = InMemoryTransport.createLinkedPair();
    await Promise.all([rwPair.server.connect(rwSt), rwClient.connect(rwCt)]);

    const rwFound = parseToolJson<{ sessionId: string }>(
      await rwClient.callTool({
        name: 'transactions_find',
        arguments: {
          query: 'METROCLUB',
          startDate: '2026-12-01',
          endDate: '2026-12-31',
        },
      }),
    );

    const updateArgs = [
      {
        handle: 'TX-001',
        category: 'Subscriptions',
        notes: 'Annual club membership',
        notesMode: 'append' as const,
      },
    ];

    const preview = parseToolJson<{ status: string; confirmToken: string }>(
      await rwClient.callTool({
        name: 'transactions_update',
        arguments: { sessionId: rwFound.sessionId, updates: updateArgs },
      }),
    );
    expect(preview.status).toBe('preview');

    // Tampered payload rejected by confirmStore
    const tampered = await rwClient.callTool({
      name: 'transactions_update',
      arguments: {
        sessionId: rwFound.sessionId,
        updates: [{ handle: 'TX-001', category: 'Coffee' }],
        confirmToken: preview.confirmToken,
      },
    });
    expect(tampered.isError).toBe(true);

    // Re-preview and execute cleanly
    const preview2 = parseToolJson<{ confirmToken: string }>(
      await rwClient.callTool({
        name: 'transactions_update',
        arguments: { sessionId: rwFound.sessionId, updates: updateArgs },
      }),
    );
    const appliedRaw = await rwClient.callTool({
      name: 'transactions_update',
      arguments: {
        sessionId: rwFound.sessionId,
        updates: updateArgs,
        confirmToken: preview2.confirmToken,
      },
    });
    const appliedText = (appliedRaw.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(appliedText).not.toContain('txn-club-real-id');
    expect(appliedText).not.toContain('Existing private note');

    const applied = parseToolJson<{
      status: string;
      transactionsUpdated: number;
      updated: Array<{ handle: string; category: string; notesAction: string }>;
    }>(appliedRaw);
    expect(applied.status).toBe('updated');
    expect(applied.transactionsUpdated).toBe(1);
    expect(applied.updated[0]).toMatchObject({
      handle: 'TX-001',
      category: 'Subscriptions',
      notesAction: 'append',
    });

    // Locally in Actual, both category and appended notes were written accurately and synced
    const txnAfter = rwMock.state.transactions.find((t) => t.id === 'txn-club-real-id');
    expect(txnAfter?.category).toBe('cat-subs');
    expect(txnAfter?.notes).toBe('Existing private note | Annual club membership');
    expect(rwMock.syncCount).toBe(1);

    // Sensitive category assignment is rejected
    const sensitiveAttempt = await rwClient.callTool({
      name: 'transactions_update',
      arguments: {
        sessionId: rwFound.sessionId,
        updates: [{ handle: 'TX-001', category: 'Medical' }],
      },
    });
    expect(sensitiveAttempt.isError).toBe(true);
    expect(parseToolJson<{ error: string }>(sensitiveAttempt).error).toMatch(/sensitive category/i);

    await rwClient.close();
    await rwPair.server.close();
  });

  it('strips cities/postcodes (keeping countries) and masks Layer 1 + Layer 2A income sources across tools', async () => {
    const mockClient = new MockActualClient({
      transactions: [
        // Historical Amazon outflow -> makes subsequent Amazon inflow a recognized retail refund
        {
          id: 'h-amz',
          account: 'acct-credit',
          date: '2026-11-10',
          amount: -9500,
          imported_payee: 'AMAZON MARKETPLACE US',
          category: 'cat-groceries',
        },
        // Historical recurring salary (3 txns) -> must NOT leak in rules_propose_from_history or list_transactions
        {
          id: 'h-sal-1',
          account: 'acct-checking',
          date: '2026-09-25',
          amount: 450000,
          imported_payee: 'ACME CORP PAYROLL',
          category: 'cat-salary',
        },
        {
          id: 'h-sal-2',
          account: 'acct-checking',
          date: '2026-10-25',
          amount: 450000,
          imported_payee: 'ACME CORP PAYROLL',
          category: 'cat-salary',
        },
        {
          id: 'h-sal-3',
          account: 'acct-checking',
          date: '2026-11-25',
          amount: 450000,
          imported_payee: 'ACME CORP PAYROLL',
          category: 'cat-salary',
        },
        // Uncategorized hotel with city + postcode + country -> city & postcode stripped, NZ kept
        {
          id: 'u-hotel',
          account: 'acct-credit',
          date: '2026-12-15',
          amount: -45000,
          imported_payee: 'GRAND HARBOUR HOTEL AUCKLAND 1010 NZ',
        },
        // Uncategorized unknown inflow -> masked as "Income" (Layer 2A)
        {
          id: 'u-northstar',
          account: 'acct-checking',
          date: '2026-12-16',
          amount: 12000,
          imported_payee: 'NORTHSTAR PAYOUTS LIMITED',
        },
        // Uncategorized retail refund (matches historical Amazon outflow) -> preserved
        {
          id: 'u-amz-refund',
          account: 'acct-credit',
          date: '2026-12-17',
          amount: 9500,
          imported_payee: 'AMAZON MARKETPLACE US',
        },
      ],
      rules: [
        {
          id: 'rule-salary',
          stage: 'default',
          conditionsOp: 'and',
          conditions: [{ field: 'imported_payee', op: 'contains', value: 'ACME CORP PAYROLL' }],
          actions: [{ op: 'set', field: 'category', value: 'cat-salary' }],
        },
        {
          id: 'rule-woolies',
          stage: 'default',
          conditionsOp: 'and',
          conditions: [{ field: 'imported_payee', op: 'contains', value: 'WOOLWORTHS' }],
          actions: [{ op: 'set', field: 'category', value: 'cat-groceries' }],
        },
      ],
      schedules: [
        {
          id: 'sched-income',
          name: 'ACME CORP SALARY',
          next_date: '2026-12-28',
          completed: false,
          posts_transaction: true,
          payee: null,
          account: 'acct-checking',
          amountCents: 450000,
          amountOp: 'is',
          rawDate: '2026-12-28',
        },
      ],
    });

    const { server } = createMcpServer({
      client: mockClient,
      config: makeTestConfig({ readOnly: false, privacyMode: 'strict' }),
    });
    const mcpClient = new Client({ name: 'privacy-hardening-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);

    // 1. categorize_prepare: strips AUCKLAND + 1010 (keeps NZ), masks NORTHSTAR as "Income", keeps Amazon refund
    const prepRaw = await mcpClient.callTool({
      name: 'categorize_prepare',
      arguments: { startDate: '2026-12-01', endDate: '2026-12-31' },
    });
    const prepText = (prepRaw.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(prepText).not.toContain('AUCKLAND');
    expect(prepText).not.toContain('1010');
    expect(prepText).not.toContain('NORTHSTAR');
    expect(prepText).not.toContain('ACME CORP');

    const prep = parseToolJson<{
      sessionId: string;
      merchantStubs: Array<{
        stubId: string;
        merchant: string;
        direction: string;
        incomeMasked?: boolean;
      }>;
    }>(prepRaw);

    const hotelStub = prep.merchantStubs.find((s) => s.merchant.includes('GRAND HARBOUR'));
    expect(hotelStub?.merchant).toBe('GRAND HARBOUR HOTEL NZ');

    const incomeStub = prep.merchantStubs.find((s) => s.incomeMasked);
    expect(incomeStub).toMatchObject({
      merchant: 'Income',
      direction: 'inflow',
      incomeMasked: true,
    });

    const refundStub = prep.merchantStubs.find((s) => s.merchant.includes('AMAZON'));
    expect(refundStub?.direction).toBe('inflow');
    expect(refundStub?.incomeMasked).toBeUndefined();

    // 2. categorize_preview: blocks createRule on masked Income stub (never leaks or creates generic rule)
    const prev = parseToolJson<{
      status: string;
      proposedRules: unknown[];
      skippedRules: Array<{ stubId: string; reason: string }>;
      stubAssignments: Array<{ stubId: string; ruleStatus: string }>;
    }>(
      await mcpClient.callTool({
        name: 'categorize_preview',
        arguments: {
          sessionId: prep.sessionId,
          includeLocalMatches: false,
          assignments: [
            {
              stubId: incomeStub!.stubId,
              category: 'Salary',
              createRule: true,
            },
          ],
        },
      }),
    );
    expect(prev.proposedRules).toHaveLength(0);
    expect(prev.stubAssignments[0]?.ruleStatus).toBe('skipped_income_source_privacy');
    expect(JSON.stringify(prev)).not.toContain('NORTHSTAR');

    // 3. list_rules: masks income rule condition to "Income", preserves non-income rule
    const rulesRaw = await mcpClient.callTool({ name: 'list_rules', arguments: {} });
    const rulesText = (rulesRaw.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(rulesText).not.toContain('ACME CORP');
    expect(rulesText).toContain('WOOLWORTHS');
    const rulesParsed = parseToolJson<{
      rules: Array<{ id: string; conditions: Array<{ value: string }> }>;
    }>(rulesRaw);
    expect(rulesParsed.rules.find((r) => r.id === 'rule-salary')?.conditions[0]?.value).toBe(
      'Income',
    );

    // 4. list_schedules: masks positive-amount schedule label to "Income"
    const schedRaw = await mcpClient.callTool({ name: 'list_schedules', arguments: {} });
    const schedText = (schedRaw.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(schedText).not.toContain('ACME CORP');
    const schedParsed = parseToolJson<{ schedules: Array<{ label: string }> }>(schedRaw);
    expect(schedParsed.schedules[0]?.label).toBe('Income');

    // 5. rules_propose_from_history: never proposes rules leaking income sources
    const propRaw = await mcpClient.callTool({
      name: 'rules_propose_from_history',
      arguments: { lookbackDays: 365 },
    });
    expect((propRaw.content as Array<{ text: string }>)[0]?.text ?? '').not.toContain('ACME CORP');

    // 6. transactions_find: prevents oracle probing of masked income payer name, allows searching "Income"
    const probeRes = parseToolJson<{ transactions: unknown[] }>(
      await mcpClient.callTool({
        name: 'transactions_find',
        arguments: { query: 'NORTHSTAR', startDate: '2026-12-01', endDate: '2026-12-31' },
      }),
    );
    expect(probeRes.transactions).toHaveLength(0);

    const incomeFindRaw = await mcpClient.callTool({
      name: 'transactions_find',
      arguments: { query: 'Income', startDate: '2026-12-01', endDate: '2026-12-31' },
    });
    expect((incomeFindRaw.content as Array<{ text: string }>)[0]?.text ?? '').not.toContain(
      'NORTHSTAR',
    );
    const incomeFind = parseToolJson<{ transactions: Array<{ merchant: string }> }>(incomeFindRaw);
    expect(incomeFind.transactions.length).toBeGreaterThanOrEqual(1);
    expect(incomeFind.transactions.every((t) => t.merchant === 'Income')).toBe(true);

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
