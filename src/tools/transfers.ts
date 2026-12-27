import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolveEntityByName } from '../actual/types.js';
import { findUnlinkedTransferCandidates } from '../duplicates/detector.js';
import { assertWriteAllowed } from '../safety/confirm-store.js';
import type { TransferBudgetImpact } from '../transfers/detector.js';
import { defaultDateRangeDays, isValidIsoDate } from '../utils/dates.js';
import {
  errorToolResult,
  jsonToolResult,
  loadMetadata,
  type ServerDeps,
} from './context.js';

interface TransferLinkPayload {
  sessionId: string;
  pairs: Array<{
    pairId: string;
    fromTransactionId: string;
    toTransactionId: string;
    fromAccount: string;
    toAccount: string;
    fromDate: string;
    toDate: string;
    dayGap: number;
    amount?: string;
    amountBucket: string;
    fromMerchant: string;
    toMerchant: string;
    budgetImpact: TransferBudgetImpact;
    categoriesCleared: string[];
  }>;
}

export function registerTransferTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    'transfers_find',
    {
      title: 'Find Unlinked Cross-Account Transfers',
      description:
        'Locally scans open accounts for unlinked opposite-signed transactions across two accounts (e.g. bank-synced credit card payments or savings transfers) without exposing raw transaction IDs, bank import IDs, notes, or PII. Returns opaque pair IDs (T-001...) and a sessionId for safe two-step linking via transfers_link.',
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
          .describe(
            'Optional account name or ID to filter transfers involving this account on either side.',
          ),
        fromAccount: z
          .string()
          .optional()
          .describe('Optional source (outflow) account name or ID.'),
        toAccount: z
          .string()
          .optional()
          .describe('Optional destination (inflow) account name or ID.'),
        maxDayGap: z
          .number()
          .int()
          .min(0)
          .max(30)
          .optional()
          .describe('Maximum day difference between outflow and inflow legs (default 5).'),
        onlyUncategorized: z
          .boolean()
          .optional()
          .describe(
            'Only return pairs where at least one side has no category assigned (default false).',
          ),
        maxResults: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Maximum candidate transfer pairs to return (default 50).'),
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
      fromAccount,
      toAccount,
      maxDayGap = 5,
      onlyUncategorized = false,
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

        const resolveAllowedAccount = (query: string | undefined): string | undefined => {
          if (!query) return undefined;
          const matched = resolveEntityByName(accounts, query, 'Account');
          if (deps.shield.isExcludedAccount(matched)) {
            throw new Error(`Account "${query}" is excluded by sensitive account policy.`);
          }
          return matched.id;
        };

        const accountId = resolveAllowedAccount(account);
        const fromAccountId = resolveAllowedAccount(fromAccount);
        const toAccountId = resolveAllowedAccount(toAccount);

        if (fromAccountId && toAccountId && fromAccountId === toAccountId) {
          throw new Error('fromAccount and toAccount must be different accounts.');
        }

        const txns = await deps.client.getAllTransactions(start, end, false);
        const { candidates, excludedCount } = findUnlinkedTransferCandidates(
          txns,
          ctx,
          deps.shield,
          {
            maxDayGap,
            accountId,
            fromAccountId,
            toAccountId,
            onlyUncategorized,
            maxResults,
          },
        );

        const session = deps.duplicateStore.create(candidates, 'xfer');

        const highConfidenceCount = candidates.filter((c) => c.view.confidence === 'high').length;
        const mediumConfidenceCount = candidates.filter(
          (c) => c.view.confidence === 'medium',
        ).length;
        const lowConfidenceCount = candidates.filter((c) => c.view.confidence === 'low').length;

        return jsonToolResult({
          sessionId: session.sessionId,
          expiresAt: new Date(session.expiresAt).toISOString(),
          privacyMode: deps.config.privacyMode,
          dateRange: { startDate: start, endDate: end },
          summary: {
            transactionsScanned: txns.length,
            excludedByPrivacyPolicy: excludedCount,
            unlinkedTransfersFound: candidates.length,
            highConfidenceCount,
            mediumConfidenceCount,
            lowConfidenceCount,
          },
          candidates: candidates.map((c) => ({
            pairId: c.view.pairId,
            confidence: c.view.confidence,
            dayGap: c.view.dayGap,
            ...(c.view.amount ? { amount: c.view.amount } : {}),
            amountBucket: c.view.amountBucket,
            budgetImpact: c.view.budgetImpact,
            ...(c.view.ambiguousMatch ? { ambiguousMatch: true } : {}),
            ...(c.view.bothSidesCategorized ? { bothSidesCategorized: true } : {}),
            reason: c.view.reason,
            from: c.view.transactions[0],
            to: c.view.transactions[1],
          })),
          nextStep:
            candidates.length > 0
              ? 'Review candidate transfer pairs (especially any flagged ambiguousMatch or bothSidesCategorized). Call transfers_link with sessionId and chosen pairIds to preview and obtain a confirmToken.'
              : 'No unlinked cross-account transfers found in this date range.',
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'transfers_link',
    {
      title: 'Link Unlinked Transfer Pairs',
      description:
        'Links approved unlinked cross-account transfer pairs (T-001... from transfers_find, or D-001... from duplicates_find / bank_sync_safe) into native Actual Budget transfers while preserving bank imported_ids on both sides so bank sync will not re-import them. Omit confirmToken to preview; pass confirmToken to execute.',
      inputSchema: {
        sessionId: z
          .string()
          .min(1)
          .describe(
            'Session ID returned by transfers_find, duplicates_find, or bank_sync_safe (postSyncDuplicates.duplicateSessionId).',
          ),
        pairIds: z
          .array(z.string().min(1))
          .min(1)
          .describe(
            'Opaque pair IDs (e.g., ["T-001", "T-002"] or ["D-003"]) approved for transfer linking.',
          ),
        confirmToken: z
          .string()
          .optional()
          .describe('One-time confirmation token returned by the preview step.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ sessionId, pairIds, confirmToken }) => {
      try {
        const session = deps.duplicateStore.get(sessionId);
        const uniquePairIds = [...new Set(pairIds)];

        const resolvedPairs: TransferLinkPayload['pairs'] = [];
        const warnings: string[] = [];
        const seenTxnIds = new Set<string>();

        for (const pairId of uniquePairIds) {
          const record = session.pairsById.get(pairId);
          if (!record) {
            throw new Error(`Unknown pairId "${pairId}" in scan session "${sessionId}".`);
          }
          if (!record.linkable) {
            throw new Error(
              `Pair "${pairId}" (${record.view.kind}) is a same-account duplicate, not a cross-account transfer. Call duplicates_merge instead.`,
            );
          }

          const [fromTxnId, toTxnId] = record.transactionIds;
          if (seenTxnIds.has(fromTxnId) || seenTxnIds.has(toTxnId)) {
            throw new Error(
              `Pair "${pairId}" overlaps with another selected pair referencing the same transaction.`,
            );
          }
          seenTxnIds.add(fromTxnId);
          seenTxnIds.add(toTxnId);

          const [fromSide, toSide] = record.view.transactions;
          const budgetImpact: TransferBudgetImpact =
            record.budgetImpact ?? record.view.budgetImpact ?? 'on_budget_to_on_budget';

          const categoriesCleared: string[] = [];
          if (budgetImpact === 'on_budget_to_on_budget') {
            if (fromSide.category) categoriesCleared.push(fromSide.category);
            if (toSide.category) categoriesCleared.push(toSide.category);
          }

          if (record.view.ambiguousMatch) {
            warnings.push(
              `${pairId} (${fromSide.account} -> ${toSide.account}): multiple same-amount transfer candidates existed in the date window — verify this is the right pair.`,
            );
          }
          if (categoriesCleared.length > 0) {
            warnings.push(
              `${pairId} (${fromSide.account} -> ${toSide.account}): linking an on-budget internal transfer will clear existing categor${
                categoriesCleared.length > 1 ? 'ies' : 'y'
              } (${categoriesCleared.join(', ')}).`,
            );
          }
          if (record.view.confidence === 'low') {
            warnings.push(
              `${pairId} (${fromSide.account} -> ${toSide.account}): low-confidence match (${record.view.dayGap} day gap) — double-check before confirming.`,
            );
          }

          resolvedPairs.push({
            pairId,
            fromTransactionId: fromTxnId,
            toTransactionId: toTxnId,
            fromAccount: fromSide.account,
            toAccount: toSide.account,
            fromDate: fromSide.date,
            toDate: toSide.date,
            dayGap: record.view.dayGap,
            ...(record.view.amount ? { amount: record.view.amount } : {}),
            amountBucket: record.view.amountBucket,
            fromMerchant: fromSide.merchant,
            toMerchant: toSide.merchant,
            budgetImpact,
            categoriesCleared,
          });
        }

        const payload: TransferLinkPayload = {
          sessionId,
          pairs: resolvedPairs,
        };

        if (!confirmToken) {
          const issued = deps.confirmStore.create('transfers_link', payload);
          return jsonToolResult({
            status: 'preview',
            readOnlyWarning: deps.config.readOnly
              ? 'Server is in read-only mode (ACTUAL_READ_ONLY=true); linking will be blocked until writes are enabled.'
              : undefined,
            transfersToLink: resolvedPairs.map((p) => ({
              pairId: p.pairId,
              fromAccount: p.fromAccount,
              toAccount: p.toAccount,
              fromDate: p.fromDate,
              toDate: p.toDate,
              dayGap: p.dayGap,
              ...(p.amount ? { amount: p.amount } : {}),
              amountBucket: p.amountBucket,
              fromMerchant: p.fromMerchant,
              toMerchant: p.toMerchant,
              budgetImpact: p.budgetImpact,
              ...(p.categoriesCleared.length > 0
                ? { categoriesCleared: p.categoriesCleared }
                : {}),
            })),
            ...(warnings.length > 0 ? { warnings } : {}),
            confirmToken: issued.token,
            expiresAt: issued.expiresAt,
            nextStep:
              'Ask the user for explicit approval, then call transfers_link with the same sessionId, pairIds, and confirmToken.',
          });
        }

        assertWriteAllowed(deps.config, 'transfers_link');
        const verified = deps.confirmStore.consume<TransferLinkPayload>(
          confirmToken,
          'transfers_link',
          payload,
        );

        let linkedCount = 0;
        const linkedPairs: Array<{
          pairId: string;
          fromAccount: string;
          toAccount: string;
          categoryCleared: boolean;
        }> = [];
        const succeededPairIds: string[] = [];
        const succeededTxnIds: string[] = [];
        const errors: string[] = [];

        for (const pair of verified.pairs) {
          try {
            const res = await deps.client.linkTransfer(
              pair.fromTransactionId,
              pair.toTransactionId,
            );
            linkedCount += 1;
            succeededPairIds.push(pair.pairId);
            succeededTxnIds.push(pair.fromTransactionId, pair.toTransactionId);
            linkedPairs.push({
              pairId: pair.pairId,
              fromAccount: pair.fromAccount,
              toAccount: pair.toAccount,
              categoryCleared: res.categoryCleared,
            });
          } catch (err) {
            errors.push(
              `Failed to link ${pair.pairId} (${pair.fromAccount} -> ${pair.toAccount}): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }

        if (linkedCount > 0) {
          await deps.client.sync();
          deps.duplicateStore.removePairs(
            verified.sessionId,
            succeededPairIds,
            succeededTxnIds,
          );
        }

        return jsonToolResult({
          status:
            errors.length === 0
              ? 'linked'
              : linkedCount > 0
                ? 'linked_with_errors'
                : 'failed',
          pairsLinked: linkedCount,
          linkedPairs,
          ...(errors.length > 0 ? { errors } : {}),
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );
}
