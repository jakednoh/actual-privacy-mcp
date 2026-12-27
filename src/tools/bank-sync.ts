import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolveEntityByName } from '../actual/types.js';
import { findDuplicateCandidates } from '../duplicates/detector.js';
import { assertWriteAllowed } from '../safety/confirm-store.js';
import { SyncCooldownError, SyncLockBusyError } from '../safety/sync-lock.js';
import { defaultDateRangeDays } from '../utils/dates.js';
import {
  errorToolResult,
  jsonToolResult,
  loadMetadata,
  type ServerDeps,
} from './context.js';

export function registerBankSyncTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    'bank_sync_safe',
    {
      title: 'Safe Bank Sync (Mutex-Locked + Duplicate Check)',
      description:
        'Triggers Actual Budget bank sync (Akahu/SimpleFIN/GoCardless/Enable Banking) inside an exclusive cross-process mutex lock with pre/post CRDT sync and cooldown guard to prevent concurrent double-imports, followed by an automatic duplicate scan.',
      inputSchema: {
        account: z
          .string()
          .optional()
          .describe('Optional linked account name or ID to sync (omit to sync all linked accounts).'),
        checkDuplicatesAfterSync: z
          .boolean()
          .optional()
          .describe('Automatically scan recent transactions for duplicates after syncing (default true).'),
        duplicateCheckDays: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .describe('Lookback window in days for the post-sync duplicate check (default 7).'),
        minIntervalSeconds: z
          .number()
          .int()
          .min(0)
          .max(3600)
          .optional()
          .describe('Minimum cooldown seconds since the previous bank sync (default 30).'),
        force: z
          .boolean()
          .optional()
          .describe('Bypass cooldown guard (still enforces exclusive mutex lock; default false).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      account,
      checkDuplicatesAfterSync = true,
      duplicateCheckDays = 7,
      minIntervalSeconds = 30,
      force = false,
    }) => {
      try {
        assertWriteAllowed(deps.config, 'bank_sync_safe');

        const { accounts, ctx } = await loadMetadata(deps.client);

        let accountId: string | undefined;
        let accountDisplay = 'all_linked_accounts';
        if (account) {
          const matched = resolveEntityByName(accounts, account, 'Account');
          if (deps.shield.isExcludedAccount(matched)) {
            throw new Error(`Account "${account}" is excluded by sensitive account policy.`);
          }
          accountId = matched.id;
          accountDisplay =
            deps.shield.mode === 'strict'
              ? (ctx.accountAliasById.get(matched.id) ?? 'Account')
              : matched.name;
        }

        const startedAt = new Date().toISOString();

        const syncOutcome = await deps.bankSyncLock.runExclusive(
          async () => {
            // 1. Pull latest CRDT state first so local SQLite has all existing imported_ids
            await deps.client.sync();

            // 2. Run bank sync inside the exclusive lock
            const bankRes = await deps.client.runBankSync(accountId);

            // 3. Push newly imported transactions immediately so other clients see them
            await deps.client.sync();

            return bankRes;
          },
          { minIntervalSeconds, force },
        );

        const isStrict = deps.shield.mode === 'strict';
        const updatedAccounts = syncOutcome.updatedAccountIds.map((id) =>
          isStrict
            ? (ctx.accountAliasById.get(id) ?? 'Account')
            : (ctx.accountsById.get(id)?.name ?? id),
        );

        let postSyncDuplicates:
          | {
              checkedDays: number;
              mergeableDuplicatesFound: number;
              unlinkedTransfersFound: number;
              duplicateSessionId?: string;
              candidates: ReturnType<typeof findDuplicateCandidates>['candidates'][number]['view'][];
            }
          | undefined;

        if (checkDuplicatesAfterSync) {
          const range = defaultDateRangeDays(duplicateCheckDays);
          const recentTxns = accountId
            ? await deps.client.getTransactions(accountId, range.startDate, range.endDate)
            : await deps.client.getAllTransactions(range.startDate, range.endDate, false);

          const { candidates } = findDuplicateCandidates(recentTxns, ctx, deps.shield, {
            maxDayGap: 3,
            includeUnlinkedTransfers: !accountId,
            maxResults: 25,
          });

          const mergeableCount = candidates.filter((c) => c.mergeable).length;
          const unlinkedCount = candidates.filter((c) => c.linkable).length;
          const dupSession = candidates.length > 0 ? deps.duplicateStore.create(candidates) : null;

          postSyncDuplicates = {
            checkedDays: duplicateCheckDays,
            mergeableDuplicatesFound: mergeableCount,
            unlinkedTransfersFound: unlinkedCount,
            ...(dupSession ? { duplicateSessionId: dupSession.sessionId } : {}),
            candidates: candidates.map((c) => c.view),
          };
        }

        const nextStepParts: string[] = [];
        if (postSyncDuplicates && postSyncDuplicates.mergeableDuplicatesFound > 0) {
          nextStepParts.push(
            'Potential duplicates detected after bank sync! Review postSyncDuplicates.candidates and call duplicates_merge with duplicateSessionId if confirmed.',
          );
        }
        if (postSyncDuplicates && postSyncDuplicates.unlinkedTransfersFound > 0) {
          nextStepParts.push(
            'Unlinked cross-account transfers detected after bank sync! Review postSyncDuplicates.candidates and call transfers_link with duplicateSessionId to link them as native transfers.',
          );
        }

        return jsonToolResult({
          status: 'synced',
          privacyMode: deps.config.privacyMode,
          scope: accountDisplay,
          startedAt,
          completedAt: new Date().toISOString(),
          bankSync: {
            newTransactionsCount: syncOutcome.newTransactionsCount,
            matchedTransactionsCount: syncOutcome.matchedTransactionsCount,
            updatedAccounts,
          },
          ...(postSyncDuplicates ? { postSyncDuplicates } : {}),
          ...(nextStepParts.length > 0 ? { nextStep: nextStepParts.join(' ') } : {}),
        });
      } catch (error) {
        if (error instanceof SyncLockBusyError || error instanceof SyncCooldownError) {
          return jsonToolResult({
            status: error instanceof SyncLockBusyError ? 'locked_busy' : 'cooldown_skipped',
            message: error.message,
            ...(error instanceof SyncCooldownError
              ? { retryAfterSeconds: error.retryAfterSeconds }
              : {}),
          });
        }
        return errorToolResult(error);
      }
    },
  );
}
