import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolveEntityByName } from '../actual/types.js';
import { findDuplicateCandidates } from '../duplicates/detector.js';
import { assertWriteAllowed } from '../safety/confirm-store.js';
import { defaultDateRangeDays, isValidIsoDate } from '../utils/dates.js';
import {
  errorToolResult,
  jsonToolResult,
  loadMetadata,
  type ServerDeps,
} from './context.js';

interface DuplicateMergePayload {
  sessionId: string;
  pairs: Array<{
    pairId: string;
    transactionIds: [string, string];
    merchant: string;
    account: string;
  }>;
}

export function registerDuplicateTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    'duplicates_find',
    {
      title: 'Find Duplicate Transactions & Unlinked Transfers',
      description:
        'Locally scans accounts for exact/near duplicate transactions and cross-account unlinked transfers without exposing raw transaction IDs, bank import IDs, notes, or PII. Returns opaque pair IDs (D-001...) and a sessionId for safe merging.',
      inputSchema: {
        startDate: z
          .string()
          .optional()
          .describe('Scan start date YYYY-MM-DD (defaults to 90 days ago).'),
        endDate: z
          .string()
          .optional()
          .describe('Scan end date YYYY-MM-DD (defaults to today).'),
        account: z
          .string()
          .optional()
          .describe('Optional account name or ID to scope the scan.'),
        maxDayGap: z
          .number()
          .int()
          .min(0)
          .max(14)
          .optional()
          .describe('Maximum day difference between duplicate pairs (default 3).'),
        includeUnlinkedTransfers: z
          .boolean()
          .optional()
          .describe('Also detect unlinked opposite-signed transfers across accounts (default true).'),
        maxResults: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Maximum candidate pairs to return (default 50).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({
      startDate,
      endDate,
      account,
      maxDayGap = 3,
      includeUnlinkedTransfers = true,
      maxResults = 50,
    }) => {
      try {
        const defaults = defaultDateRangeDays(90);
        const start = startDate ?? defaults.startDate;
        const end = endDate ?? defaults.endDate;
        if (!isValidIsoDate(start) || !isValidIsoDate(end)) {
          throw new Error('Dates must use YYYY-MM-DD format.');
        }

        const { accounts, ctx } = await loadMetadata(deps.client);

        let accountId: string | undefined;
        if (account) {
          const matchedAcct = resolveEntityByName(accounts, account, 'Account');
          if (deps.shield.isExcludedAccount(matchedAcct)) {
            throw new Error(`Account "${account}" is excluded by sensitive account policy.`);
          }
          accountId = matchedAcct.id;
        }

        const txns = accountId
          ? await deps.client.getTransactions(accountId, start, end)
          : await deps.client.getAllTransactions(start, end, false);

        const { candidates, excludedCount } = findDuplicateCandidates(txns, ctx, deps.shield, {
          maxDayGap,
          includeUnlinkedTransfers: accountId ? false : includeUnlinkedTransfers,
          maxResults,
        });

        const session = deps.duplicateStore.create(candidates);

        const sameAccountCount = candidates.filter((c) => c.mergeable).length;
        const unlinkedTransferCount = candidates.filter((c) => c.linkable).length;

        const nextStepParts: string[] = [];
        if (sameAccountCount > 0) {
          nextStepParts.push(
            'Review mergeable candidates (especially those with bothHaveDistinctBankIds=true) and call duplicates_merge with sessionId and chosen pairIds to preview and obtain a confirmToken.',
          );
        }
        if (unlinkedTransferCount > 0) {
          nextStepParts.push(
            'Review unlinked_transfer candidates and call transfers_link with the same sessionId and chosen pairIds to link them as native Actual Budget transfers.',
          );
        }

        return jsonToolResult({
          sessionId: session.sessionId,
          expiresAt: new Date(session.expiresAt).toISOString(),
          privacyMode: deps.config.privacyMode,
          dateRange: { startDate: start, endDate: end },
          summary: {
            transactionsScanned: txns.length,
            excludedByPrivacyPolicy: excludedCount,
            totalCandidatesFound: candidates.length,
            mergeableSameAccountDuplicates: sameAccountCount,
            unlinkedCrossAccountTransfers: unlinkedTransferCount,
          },
          candidates: candidates.map((c) => c.view),
          nextStep:
            nextStepParts.length > 0
              ? nextStepParts.join(' ')
              : 'No same-account mergeable duplicates or unlinked transfers found in this date range.',
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'duplicates_merge',
    {
      title: 'Merge Approved Duplicate Transactions',
      description:
        'Merges approved same-account duplicate pairs (D-001...) using Actual Budget native mergeTransactions (preserving bank imported_id so bank sync will not re-import). Omit confirmToken to preview; pass confirmToken to execute.',
      inputSchema: {
        sessionId: z.string().min(1).describe('Session ID returned by duplicates_find.'),
        pairIds: z
          .array(z.string().min(1))
          .min(1)
          .describe('Opaque pair IDs (e.g., ["D-001", "D-002"]) approved for merging.'),
        confirmToken: z
          .string()
          .optional()
          .describe('One-time confirmation token returned by the preview step.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ sessionId, pairIds, confirmToken }) => {
      try {
        const session = deps.duplicateStore.get(sessionId);
        const uniquePairIds = [...new Set(pairIds)];

        const resolvedPairs: DuplicateMergePayload['pairs'] = [];
        const warnings: string[] = [];

        for (const pairId of uniquePairIds) {
          const record = session.pairsById.get(pairId);
          if (!record) {
            throw new Error(`Unknown pairId "${pairId}" in duplicate session "${sessionId}".`);
          }
          if (!record.mergeable) {
            throw new Error(
              `Pair "${pairId}" (${record.view.kind}) spans two accounts and cannot be merged with mergeTransactions. Call transfers_link with the same sessionId and pairId to link it as a native Actual Budget transfer instead.`,
            );
          }
          if (record.view.bothHaveDistinctBankIds) {
            warnings.push(
              `${pairId} (${record.view.transactions[0].merchant}): both rows have distinct bank import IDs — verify these are true duplicates rather than two separate purchases.`,
            );
          }
          resolvedPairs.push({
            pairId,
            transactionIds: record.transactionIds,
            merchant: record.view.transactions[0].merchant,
            account: record.view.transactions[0].account,
          });
        }

        const payload: DuplicateMergePayload = {
          sessionId,
          pairs: resolvedPairs,
        };

        if (!confirmToken) {
          const issued = deps.confirmStore.create('duplicates_merge', payload);
          return jsonToolResult({
            status: 'preview',
            destructive: true,
            readOnlyWarning: deps.config.readOnly
              ? 'Server is in read-only mode (ACTUAL_READ_ONLY=true); merge will be blocked until writes are enabled.'
              : undefined,
            pairsToMerge: resolvedPairs.map((p) => ({
              pairId: p.pairId,
              account: p.account,
              merchant: p.merchant,
            })),
            ...(warnings.length > 0 ? { warnings } : {}),
            confirmToken: issued.token,
            expiresAt: issued.expiresAt,
            nextStep:
              'Ask the user for explicit approval, then call duplicates_merge with the same sessionId, pairIds, and confirmToken.',
          });
        }

        assertWriteAllowed(deps.config, 'duplicates_merge');
        const verified = deps.confirmStore.consume<DuplicateMergePayload>(
          confirmToken,
          'duplicates_merge',
          payload,
        );

        let mergedCount = 0;
        const succeededPairIds: string[] = [];
        const succeededTxnIds: string[] = [];
        const errors: string[] = [];

        for (const pair of verified.pairs) {
          try {
            await deps.client.mergeTransactions(pair.transactionIds);
            mergedCount += 1;
            succeededPairIds.push(pair.pairId);
            succeededTxnIds.push(pair.transactionIds[0], pair.transactionIds[1]);
          } catch (err) {
            errors.push(
              `Failed to merge ${pair.pairId} (${pair.merchant}): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }

        if (mergedCount > 0) {
          await deps.client.sync();
          deps.duplicateStore.removePairs(
            verified.sessionId,
            succeededPairIds,
            succeededTxnIds,
          );
        }

        return jsonToolResult({
          status: errors.length === 0 ? 'merged' : 'merged_with_errors',
          pairsMerged: mergedCount,
          ...(errors.length > 0 ? { errors } : {}),
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );
}
