import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolveEntityByName, type TransactionUpdateFields } from '../actual/types.js';
import { assertWriteAllowed } from '../safety/confirm-store.js';
import { findTransactionHandles } from '../transactions/session-store.js';
import { defaultDateRangeDays, isValidIsoDate } from '../utils/dates.js';
import {
  errorToolResult,
  jsonToolResult,
  loadMetadata,
  type ServerDeps,
} from './context.js';

type NotesAction = 'none' | 'replace' | 'append' | 'clear';

interface ResolvedTransactionUpdate {
  handle: string;
  transactionId: string;
  date: string;
  account: string;
  merchant: string;
  amount?: string;
  amountBucket: string;
  categoryChanged: boolean;
  previousCategoryName: string | null;
  categoryId: string | null;
  categoryName: string | null;
  notesAction: NotesAction;
  notesText: string | null;
  hadExistingNotes: boolean;
  payeeChanged: boolean;
  previousPayeeName: string | null;
  payeeName: string | null;
  clearedChanged: boolean;
  previousCleared: boolean;
  cleared: boolean | null;
}

interface TransactionUpdatePayload {
  sessionId: string;
  updates: ResolvedTransactionUpdate[];
}

export function registerTransactionTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    'transactions_find',
    {
      title: 'Find Transactions (Opaque Handles for Safe Updates)',
      description:
        'Locally searches transactions by merchant/payee query, date range, account, category, direction, or amount range without exposing raw transaction IDs or redacted notes. Returns ephemeral opaque handles (TX-001...) and a sessionId for safe two-step updates via transactions_update.',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            'Optional case-insensitive substring filter matched locally against merchant / payee / imported payee (e.g. "WOOLWORTHS").',
          ),
        startDate: z
          .string()
          .optional()
          .describe('Start date YYYY-MM-DD (defaults to 90 days ago).'),
        endDate: z
          .string()
          .optional()
          .describe('End date YYYY-MM-DD (defaults to today).'),
        account: z
          .string()
          .optional()
          .describe('Optional account name, ID, or strict alias (e.g. "Checking-1") to filter by.'),
        category: z
          .string()
          .optional()
          .describe('Optional category name or ID filter.'),
        uncategorizedOnly: z
          .boolean()
          .optional()
          .describe('Return only uncategorized non-transfer transactions (default false).'),
        direction: z
          .enum(['inflow', 'outflow'])
          .optional()
          .describe('Optional direction filter ("inflow" or "outflow").'),
        minAmount: z
          .number()
          .nonnegative()
          .optional()
          .describe('Optional minimum absolute amount in major currency units (e.g. 400).'),
        maxAmount: z
          .number()
          .nonnegative()
          .optional()
          .describe('Optional maximum absolute amount in major currency units (e.g. 420).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Maximum transactions to return (default 50, max 100).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({
      query,
      startDate,
      endDate,
      account,
      category,
      uncategorizedOnly = false,
      direction,
      minAmount,
      maxAmount,
      limit = 50,
    }) => {
      try {
        const defaults = defaultDateRangeDays(90);
        const start = startDate ?? defaults.startDate;
        const end = endDate ?? defaults.endDate;
        if (!isValidIsoDate(start) || !isValidIsoDate(end)) {
          throw new Error('Dates must use YYYY-MM-DD format.');
        }
        if (minAmount !== undefined && maxAmount !== undefined && minAmount > maxAmount) {
          throw new Error('minAmount cannot be greater than maxAmount.');
        }

        const { accounts, categories, ctx } = await loadMetadata(deps.client);

        let accountId: string | undefined;
        if (account) {
          // Support strict mode alias (e.g. "Checking-1") as well as real account name/ID
          const aliasMatch = [...ctx.accountAliasById.entries()].find(
            ([, alias]) => alias.toLowerCase() === account.trim().toLowerCase(),
          );
          const matchedAccount = aliasMatch
            ? ctx.accountsById.get(aliasMatch[0])
            : resolveEntityByName(accounts, account, 'Account');
          if (!matchedAccount) {
            throw new Error(`Account "${account}" not found.`);
          }
          if (deps.shield.isExcludedAccount(matchedAccount)) {
            throw new Error(`Account "${account}" is excluded by sensitive account policy.`);
          }
          accountId = matchedAccount.id;
        }

        let categoryId: string | undefined;
        if (category) {
          const matchedCategory = resolveEntityByName(categories, category, 'Category');
          if (deps.shield.isExcludedCategory(matchedCategory)) {
            throw new Error(`Category "${category}" is excluded by sensitive category policy.`);
          }
          categoryId = matchedCategory.id;
        }

        const rawTxns = accountId
          ? await deps.client.getTransactions(accountId, start, end)
          : await deps.client.getAllTransactions(start, end, false);

        const minAmountCents =
          minAmount !== undefined ? Math.round(minAmount * 100) : undefined;
        const maxAmountCents =
          maxAmount !== undefined ? Math.round(maxAmount * 100) : undefined;

        const { records, totalMatched, excludedCount } = findTransactionHandles(
          rawTxns,
          ctx,
          deps.shield,
          {
            query,
            accountId,
            categoryId,
            uncategorizedOnly,
            direction,
            minAmountCents,
            maxAmountCents,
            limit,
            redactNotes: deps.config.redactNotes,
          },
        );

        const session = deps.transactionStore.create(records);

        const availableCategories = categories
          .filter((c) => !c.hidden && !deps.shield.isExcludedCategory(c))
          .map((c) => c.name);

        return jsonToolResult({
          sessionId: session.sessionId,
          expiresAt: new Date(session.expiresAt).toISOString(),
          privacyMode: deps.config.privacyMode,
          dateRange: { startDate: start, endDate: end },
          summary: {
            transactionsScanned: rawTxns.length,
            totalMatched,
            returned: records.length,
            excludedByPrivacyPolicy: excludedCount,
          },
          availableCategories,
          transactions: records.map((r) => r.view),
          nextStep:
            records.length > 0
              ? 'Call transactions_update with sessionId and updates referencing opaque handle(s) (TX-001...) to preview changes and obtain a confirmToken.'
              : 'No matching transactions found in this date range. Try widening startDate/endDate or relaxing filters.',
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'transactions_update',
    {
      title: 'Update Transactions by Opaque Handle',
      description:
        'Safely updates category, notes (replace, append, or clear), payeeName, and/or cleared status for transactions referenced by opaque handles (TX-001...) from transactions_find — without exposing raw transaction IDs or existing redacted notes. Omit confirmToken to preview; pass confirmToken to execute.',
      inputSchema: {
        sessionId: z
          .string()
          .min(1)
          .describe('Session ID returned by transactions_find (txn_...).'),
        updates: z
          .array(
            z.object({
              handle: z
                .string()
                .min(1)
                .describe('Opaque transaction handle (e.g. "TX-001") from transactions_find.'),
              category: z
                .string()
                .nullable()
                .optional()
                .describe(
                  'Category name or ID to assign, or null to clear the category. Omit to leave unchanged.',
                ),
              notes: z
                .string()
                .nullable()
                .optional()
                .describe(
                  'Note text to set or append, or null / empty string to clear notes. Omit to leave unchanged.',
                ),
              notesMode: z
                .enum(['replace', 'append'])
                .optional()
                .describe(
                  'When notes is non-empty: "replace" overwrites existing notes (default); "append" appends locally with " | " without exposing existing private notes.',
                ),
              payeeName: z
                .string()
                .min(1)
                .optional()
                .describe('Optional clean payee name to assign (resolves existing payee or creates one).'),
              cleared: z
                .boolean()
                .optional()
                .describe('Optional cleared status to set.'),
            }),
          )
          .min(1)
          .max(100)
          .describe('List of per-handle transaction updates to preview or apply.'),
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
    async ({ sessionId, updates, confirmToken }) => {
      try {
        const session = deps.transactionStore.get(sessionId);
        const { categories } = await loadMetadata(deps.client);

        const seenHandles = new Set<string>();
        const resolvedUpdates: ResolvedTransactionUpdate[] = [];
        const warnings: string[] = [];

        for (const item of updates) {
          if (seenHandles.has(item.handle)) {
            throw new Error(`Duplicate handle "${item.handle}" in updates array.`);
          }
          seenHandles.add(item.handle);

          const record = session.handlesById.get(item.handle);
          if (!record) {
            throw new Error(
              `Unknown handle "${item.handle}" in transaction session "${sessionId}".`,
            );
          }

          if (
            item.category === undefined &&
            item.notes === undefined &&
            item.payeeName === undefined &&
            item.cleared === undefined
          ) {
            throw new Error(
              `Update for "${item.handle}" must specify at least one of: category, notes, payeeName, or cleared.`,
            );
          }

          if (item.notesMode !== undefined && item.notes === undefined) {
            throw new Error(
              `Update for "${item.handle}" specified notesMode without providing notes.`,
            );
          }

          // Resolve category
          let categoryChanged = false;
          let categoryId: string | null = record.currentCategoryId;
          let categoryName: string | null = record.currentCategoryName;

          if (item.category !== undefined) {
            categoryChanged = true;
            if (item.category === null) {
              categoryId = null;
              categoryName = null;
            } else {
              if (record.isOffBudget) {
                throw new Error(
                  `Handle "${item.handle}" belongs to an off-budget account and cannot be assigned a category.`,
                );
              }
              const matchedCategory = resolveEntityByName(categories, item.category, 'Category');
              if (deps.shield.isExcludedCategory(matchedCategory)) {
                throw new Error(
                  `Category "${item.category}" is excluded by sensitive category policy.`,
                );
              }
              categoryId = matchedCategory.id;
              categoryName = matchedCategory.name;

              if (record.isTransfer) {
                warnings.push(
                  `${item.handle} (${record.view.merchant}): transaction is a linked transfer — categories only apply to on-budget ↔ off-budget transfers; Actual Budget ignores categories on internal on-budget transfers.`,
                );
              }
            }
          }

          // Resolve notes action
          let notesAction: NotesAction = 'none';
          let notesText: string | null = null;
          if (item.notes !== undefined) {
            if (item.notes === null || item.notes.trim() === '') {
              notesAction = 'clear';
              notesText = null;
              if (record.hasExistingNotes) {
                warnings.push(
                  `${item.handle} (${record.view.merchant}): existing notes will be cleared.`,
                );
              }
            } else {
              const mode = item.notesMode ?? 'replace';
              notesAction = mode;
              notesText = item.notes.trim();
              if (record.hasExistingNotes && mode === 'replace') {
                warnings.push(
                  `${item.handle} (${record.view.merchant}): already has existing notes which will be overwritten; use notesMode="append" to preserve them.`,
                );
              }
            }
          }

          // Resolve payeeName
          let payeeChanged = false;
          let payeeName: string | null = null;
          if (item.payeeName !== undefined) {
            if (record.isTransfer) {
              throw new Error(
                `Handle "${item.handle}" is a linked transfer; changing its payee would break the transfer link.`,
              );
            }
            const trimmed = item.payeeName.trim();
            if (!trimmed) {
              throw new Error(`payeeName for "${item.handle}" cannot be empty.`);
            }
            payeeChanged = true;
            payeeName = trimmed;
          }

          // Resolve cleared
          const clearedChanged = item.cleared !== undefined;
          const cleared = item.cleared ?? null;

          resolvedUpdates.push({
            handle: item.handle,
            transactionId: record.transactionId,
            date: record.view.date,
            account: record.view.account,
            merchant: record.view.merchant,
            ...(record.view.amount ? { amount: record.view.amount } : {}),
            amountBucket: record.view.amountBucket,
            categoryChanged,
            previousCategoryName: record.currentCategoryName,
            categoryId,
            categoryName,
            notesAction,
            notesText,
            hadExistingNotes: record.hasExistingNotes,
            payeeChanged,
            previousPayeeName: record.currentPayeeName,
            payeeName,
            clearedChanged,
            previousCleared: record.view.cleared,
            cleared,
          });
        }

        const payload: TransactionUpdatePayload = {
          sessionId,
          updates: resolvedUpdates,
        };

        if (!confirmToken) {
          const issued = deps.confirmStore.create('transactions_update', payload);
          return jsonToolResult({
            status: 'preview',
            readOnlyWarning: deps.config.readOnly
              ? 'Server is in read-only mode (ACTUAL_READ_ONLY=true); updates will be blocked until writes are enabled.'
              : undefined,
            updates: resolvedUpdates.map((u) => {
              const changes: Record<string, unknown> = {};
              if (u.categoryChanged) {
                changes.category = {
                  from: u.previousCategoryName,
                  to: u.categoryName,
                };
              }
              if (u.notesAction !== 'none') {
                changes.notes = {
                  action: u.notesAction,
                  ...(u.notesText !== null ? { newText: u.notesText } : {}),
                  ...(u.notesAction === 'append'
                    ? { appendsToExistingNote: u.hadExistingNotes }
                    : {}),
                };
              }
              if (u.payeeChanged) {
                changes.payeeName = {
                  from: u.previousPayeeName,
                  to: u.payeeName,
                };
              }
              if (u.clearedChanged) {
                changes.cleared = {
                  from: u.previousCleared,
                  to: u.cleared,
                };
              }

              return {
                handle: u.handle,
                date: u.date,
                account: u.account,
                merchant: u.merchant,
                ...(u.amount ? { amount: u.amount } : {}),
                amountBucket: u.amountBucket,
                changes,
              };
            }),
            ...(warnings.length > 0 ? { warnings } : {}),
            confirmToken: issued.token,
            expiresAt: issued.expiresAt,
            nextStep:
              'Ask the user for explicit approval, then call transactions_update with the same sessionId, updates, and confirmToken.',
          });
        }

        assertWriteAllowed(deps.config, 'transactions_update');
        const verified = deps.confirmStore.consume<TransactionUpdatePayload>(
          confirmToken,
          'transactions_update',
          payload,
        );

        // Lazily resolve/create non-transfer payees only if needed
        let payeeByLowerName: Map<string, string> | null = null;
        const ensurePayeeId = async (name: string): Promise<string> => {
          if (!payeeByLowerName) {
            const payees = await deps.client.getPayees();
            payeeByLowerName = new Map(
              payees
                .filter((p) => !p.transfer_acct && p.name.trim())
                .map((p) => [p.name.trim().toLowerCase(), p.id]),
            );
          }
          const key = name.trim().toLowerCase();
          const existing = payeeByLowerName.get(key);
          if (existing) return existing;
          const createdId = await deps.client.createPayee(name.trim());
          payeeByLowerName.set(key, createdId);
          return createdId;
        };

        let updatedCount = 0;
        const applied: Array<{
          handle: string;
          merchant: string;
          updatedFields: string[];
          category?: string | null;
          notesAction?: NotesAction;
          payeeName?: string;
          cleared?: boolean;
        }> = [];
        const errors: string[] = [];

        for (const u of verified.updates) {
          try {
            const record = session.handlesById.get(u.handle);
            const fields: TransactionUpdateFields = {};
            const updatedFields: string[] = [];

            if (u.categoryChanged) {
              fields.category = u.categoryId;
              updatedFields.push('category');
            }

            let nextNotesValue: string | null | undefined;
            if (u.notesAction === 'clear') {
              fields.notes = null;
              nextNotesValue = null;
              updatedFields.push('notes');
            } else if (u.notesAction === 'replace') {
              fields.notes = u.notesText;
              nextNotesValue = u.notesText;
              updatedFields.push('notes');
            } else if (u.notesAction === 'append' && u.notesText !== null) {
              const existing = record?.existingNotes?.trim() ?? '';
              const combined = existing ? `${existing} | ${u.notesText}` : u.notesText;
              fields.notes = combined;
              nextNotesValue = combined;
              updatedFields.push('notes');
            }

            if (u.payeeChanged && u.payeeName) {
              fields.payee = await ensurePayeeId(u.payeeName);
              updatedFields.push('payee');
            }

            if (u.clearedChanged && u.cleared !== null) {
              fields.cleared = u.cleared;
              updatedFields.push('cleared');
            }

            await deps.client.updateTransaction(u.transactionId, fields);
            updatedCount += 1;

            // Keep in-memory session record fresh for any follow-up updates in this session
            if (record) {
              if (u.categoryChanged) {
                record.currentCategoryId = u.categoryId;
                record.currentCategoryName = u.categoryName;
                record.view.category = u.categoryName;
              }
              if (nextNotesValue !== undefined) {
                record.existingNotes = nextNotesValue;
                record.hasExistingNotes = Boolean(nextNotesValue);
                record.view.hasNotes = Boolean(nextNotesValue);
                if (deps.config.privacyMode === 'full' || (deps.config.privacyMode === 'balanced' && !deps.config.redactNotes)) {
                  record.view.notes = nextNotesValue;
                } else if (deps.config.privacyMode === 'balanced') {
                  record.view.notes = nextNotesValue ? '[REDACTED]' : null;
                }
              }
              if (u.payeeChanged && u.payeeName) {
                record.currentPayeeName = u.payeeName;
              }
              if (u.clearedChanged && u.cleared !== null) {
                record.view.cleared = u.cleared;
              }
            }

            applied.push({
              handle: u.handle,
              merchant: u.merchant,
              updatedFields,
              ...(u.categoryChanged ? { category: u.categoryName } : {}),
              ...(u.notesAction !== 'none' ? { notesAction: u.notesAction } : {}),
              ...(u.payeeChanged && u.payeeName ? { payeeName: u.payeeName } : {}),
              ...(u.clearedChanged && u.cleared !== null ? { cleared: u.cleared } : {}),
            });
          } catch (err) {
            errors.push(
              `Failed to update ${u.handle} (${u.merchant}): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }

        if (updatedCount > 0) {
          await deps.client.sync();
        }

        return jsonToolResult({
          status:
            errors.length === 0
              ? 'updated'
              : updatedCount > 0
                ? 'updated_with_errors'
                : 'failed',
          transactionsUpdated: updatedCount,
          updated: applied,
          ...(errors.length > 0 ? { errors } : {}),
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );
}
