import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolveEntityByName } from '../actual/types.js';
import {
  dollarsToCents,
  formatCurrency,
  MASKED_INCOME_LABEL,
} from '../privacy/scrubber.js';
import { assertWriteAllowed } from '../safety/confirm-store.js';
import {
  currentMonthString,
  defaultDateRangeDays,
  isValidIsoDate,
  isValidIsoMonth,
} from '../utils/dates.js';
import {
  errorToolResult,
  jsonToolResult,
  loadMetadata,
  type ServerDeps,
} from './context.js';

interface BudgetSetPayload {
  month: string;
  categoryId: string;
  categoryName: string;
  amountCents: number;
}

export function registerBudgetTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    'get_budget_overview',
    {
      title: 'Get Budget Overview',
      description:
        'Returns active privacy mode, read-only status, accounts (sanitized per privacy mode), category groups & categories, and current month summary in a single discovery call.',
      inputSchema: {
        includeClosedAccounts: z
          .boolean()
          .optional()
          .describe('Include closed accounts (default false).'),
        includeHiddenCategories: z
          .boolean()
          .optional()
          .describe('Include hidden categories (default false).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ includeClosedAccounts = false, includeHiddenCategories = false }) => {
      try {
        const { accounts, categoryGroups, ctx } = await loadMetadata(deps.client);
        const month = currentMonthString();
        const budgetMonth = await deps.client.getBudgetMonth(month);
        const currency = deps.shield.currencySymbol;

        const visibleAccounts = accounts
          .filter((a) => (includeClosedAccounts || !a.closed) && !deps.shield.isExcludedAccount(a))
          .map((a) => deps.shield.sanitizeAccount(a, ctx));

        const visibleGroups = categoryGroups
          .filter((g) => includeHiddenCategories || !g.hidden)
          .map((g) => ({
            id: g.id,
            name: g.name,
            isIncome: g.is_income,
            categories: g.categories
              .filter(
                (c) =>
                  (includeHiddenCategories || !c.hidden) && !deps.shield.isExcludedCategory(c),
              )
              .map((c) => ({
                id: c.id,
                name: c.name,
                isIncome: c.is_income,
              })),
          }));

        return jsonToolResult({
          serverPolicy: {
            privacyMode: deps.config.privacyMode,
            readOnly: deps.config.readOnly,
            currencySymbol: currency,
          },
          currentMonth: {
            month: budgetMonth.month,
            totalIncome: formatCurrency(budgetMonth.totalIncome, currency),
            totalBudgeted: formatCurrency(budgetMonth.totalBudgeted, currency),
            totalSpent: formatCurrency(budgetMonth.totalSpent, currency),
            toBudget: formatCurrency(budgetMonth.toBudget, currency),
            totalBalance: formatCurrency(budgetMonth.totalBalance, currency),
          },
          accounts: visibleAccounts,
          categoryGroups: visibleGroups,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'get_budget_month',
    {
      title: 'Get Monthly Budget',
      description:
        'Returns budgeted, spent, and remaining balances per category group and category for a specific month (YYYY-MM).',
      inputSchema: {
        month: z
          .string()
          .optional()
          .describe('Target month in YYYY-MM format (defaults to current month).'),
        includeHidden: z.boolean().optional().describe('Include hidden categories (default false).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ month, includeHidden = false }) => {
      try {
        const targetMonth = month ?? currentMonthString();
        if (!isValidIsoMonth(targetMonth)) {
          throw new Error(`Invalid month "${targetMonth}". Expected YYYY-MM.`);
        }
        const budget = await deps.client.getBudgetMonth(targetMonth);
        const currency = deps.shield.currencySymbol;
        const sensitiveCats = new Set(
          deps.config.sensitiveCategories.map((c) => c.trim().toLowerCase()),
        );

        const groups = budget.categoryGroups
          .filter((g) => includeHidden || !g.hidden)
          .map((g) => ({
            name: g.name,
            isIncome: Boolean(g.is_income),
            budgeted: formatCurrency(g.budgeted, currency),
            spent: formatCurrency(g.spent, currency),
            balance: formatCurrency(g.balance, currency),
            categories: g.categories
              .filter(
                (c) =>
                  (includeHidden || !c.hidden) &&
                  !sensitiveCats.has(c.name.trim().toLowerCase()),
              )
              .map((c) => ({
                id: c.id,
                name: c.name,
                budgeted: formatCurrency(c.budgeted, currency),
                spent: formatCurrency(c.spent, currency),
                balance: formatCurrency(c.balance, currency),
                overspent: c.balance < 0,
              })),
          }));

        return jsonToolResult({
          month: budget.month,
          privacyMode: deps.config.privacyMode,
          summary: {
            incomeAvailable: formatCurrency(budget.incomeAvailable, currency),
            totalIncome: formatCurrency(budget.totalIncome, currency),
            totalBudgeted: formatCurrency(budget.totalBudgeted, currency),
            totalSpent: formatCurrency(budget.totalSpent, currency),
            toBudget: formatCurrency(budget.toBudget, currency),
            totalBalance: formatCurrency(budget.totalBalance, currency),
          },
          categoryGroups: groups,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'list_transactions',
    {
      title: 'List Transactions (Privacy-Aware)',
      description:
        'Lists transactions with privacy protections enforced per ACTUAL_PRIVACY_MODE. Supports human-readable account/category names, date range, and uncategorized-only filtering.',
      inputSchema: {
        startDate: z
          .string()
          .optional()
          .describe('Start date YYYY-MM-DD (defaults to 30 days ago).'),
        endDate: z.string().optional().describe('End date YYYY-MM-DD (defaults to today).'),
        account: z.string().optional().describe('Optional account name or ID filter.'),
        category: z.string().optional().describe('Optional category name or ID filter.'),
        uncategorizedOnly: z
          .boolean()
          .optional()
          .describe('Return only uncategorized non-transfer transactions (default false).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Maximum transactions to return (default 50, max 200).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({
      startDate,
      endDate,
      account,
      category,
      uncategorizedOnly = false,
      limit = 50,
    }) => {
      try {
        const defaults = defaultDateRangeDays(30);
        const start = startDate ?? defaults.startDate;
        const end = endDate ?? defaults.endDate;
        if (!isValidIsoDate(start) || !isValidIsoDate(end)) {
          throw new Error('Dates must use YYYY-MM-DD format.');
        }

        const { accounts, categories, ctx } = await loadMetadata(deps.client);

        let accountId: string | undefined;
        if (account) {
          const matchedAccount = resolveEntityByName(accounts, account, 'Account');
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

        let excludedCount = 0;
        const filtered = rawTxns.filter((txn) => {
          if (txn.is_parent) return false;
          const excl = deps.shield.isExcludedTransaction(txn, ctx);
          if (excl.excluded) {
            excludedCount += 1;
            return false;
          }
          if (uncategorizedOnly && (txn.category || txn.transfer_id)) {
            return false;
          }
          if (categoryId && txn.category !== categoryId) {
            return false;
          }
          return true;
        });

        filtered.sort((a, b) => b.date.localeCompare(a.date));
        const knownOutflowMerchantKeys = deps.shield.buildOutflowMerchantKeys(rawTxns, ctx);
        const sliced = filtered
          .slice(0, limit)
          .map((txn) => deps.shield.sanitizeTransaction(txn, ctx, knownOutflowMerchantKeys));

        return jsonToolResult({
          privacyMode: deps.config.privacyMode,
          dateRange: { startDate: start, endDate: end },
          totalMatched: filtered.length,
          returned: sliced.length,
          excludedByPrivacyPolicy: excludedCount,
          transactions: sliced,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'list_rules',
    {
      title: 'List Actual Budget Rules',
      description:
        'Lists existing Actual Budget automation rules with category and payee IDs resolved to human-readable names.',
      inputSchema: {
        limit: z.number().int().min(1).max(200).optional().describe('Max rules to return (default 100).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit = 100 }) => {
      try {
        const [{ ctx }, rules] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getRules(),
        ]);

        const maskIncomeRules = deps.shield.mode !== 'full';

        const formatted = rules.slice(0, limit).map((rule) => {
          const targetsIncomeCategory =
            maskIncomeRules &&
            rule.actions.some(
              (a) =>
                a.op === 'set' &&
                a.field === 'category' &&
                typeof a.value === 'string' &&
                Boolean(ctx.categoriesById.get(a.value)?.is_income),
            );

          return {
            id: rule.id,
            stage: rule.stage ?? 'default',
            conditionsOp: rule.conditionsOp,
            conditions: rule.conditions.map((c) => {
              if (
                targetsIncomeCategory &&
                (c.field === 'payee' || c.field === 'imported_payee' || c.field === 'payee_name')
              ) {
                return { field: c.field, op: c.op, value: MASKED_INCOME_LABEL };
              }
              let resolvedValue = c.value;
              if (c.field === 'payee' && typeof c.value === 'string') {
                resolvedValue = ctx.payeesById.get(c.value)?.name ?? c.value;
              } else if (c.field === 'category' && typeof c.value === 'string') {
                resolvedValue = ctx.categoriesById.get(c.value)?.name ?? c.value;
              }
              return { field: c.field, op: c.op, value: resolvedValue };
            }),
            actions: rule.actions.map((a) => {
              if (targetsIncomeCategory && a.field === 'payee') {
                return { op: a.op, field: a.field, value: MASKED_INCOME_LABEL };
              }
              let resolvedValue = a.value;
              if (a.field === 'payee' && typeof a.value === 'string') {
                resolvedValue = ctx.payeesById.get(a.value)?.name ?? a.value;
              } else if (a.field === 'category' && typeof a.value === 'string') {
                resolvedValue = ctx.categoriesById.get(a.value)?.name ?? a.value;
              }
              return { op: a.op, field: a.field, value: resolvedValue };
            }),
          };
        });

        return jsonToolResult({
          totalRules: rules.length,
          returned: formatted.length,
          rules: formatted,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'budget_set_amount',
    {
      title: 'Set Category Budget Amount',
      description:
        'Sets the budgeted amount for a category in a specific month (YYYY-MM). Omit confirmToken to preview the change and receive a confirmation token; pass confirmToken to apply.',
      inputSchema: {
        month: z.string().describe('Target month in YYYY-MM format.'),
        category: z.string().describe('Category name or ID.'),
        amount: z
          .number()
          .min(0)
          .describe('Budgeted amount in major currency units (e.g., 450.50 for $450.50).'),
        confirmToken: z
          .string()
          .optional()
          .describe('One-time confirmation token returned by the preview step.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ month, category, amount, confirmToken }) => {
      try {
        if (!isValidIsoMonth(month)) {
          throw new Error(`Invalid month "${month}". Expected YYYY-MM.`);
        }
        const { categories } = await loadMetadata(deps.client);
        const matchedCat = resolveEntityByName(categories, category, 'Category');
        const amountCents = dollarsToCents(amount);
        const currency = deps.shield.currencySymbol;

        const payload: BudgetSetPayload = {
          month,
          categoryId: matchedCat.id,
          categoryName: matchedCat.name,
          amountCents,
        };

        if (!confirmToken) {
          const budgetMonth = await deps.client.getBudgetMonth(month);
          const existingCat = budgetMonth.categoryGroups
            .flatMap((g) => g.categories)
            .find((c) => c.id === matchedCat.id);
          const currentBudgeted = existingCat?.budgeted ?? 0;

          const issued = deps.confirmStore.create('budget_set_amount', payload);
          return jsonToolResult({
            status: 'preview',
            readOnlyWarning: deps.config.readOnly
              ? 'Server is currently in read-only mode; apply will be blocked until writes are enabled.'
              : undefined,
            change: {
              month,
              category: matchedCat.name,
              currentBudgeted: formatCurrency(currentBudgeted, currency),
              newBudgeted: formatCurrency(amountCents, currency),
              delta: formatCurrency(amountCents - currentBudgeted, currency),
            },
            confirmToken: issued.token,
            expiresAt: issued.expiresAt,
            nextStep: 'Ask the user to confirm, then call budget_set_amount with confirmToken.',
          });
        }

        assertWriteAllowed(deps.config, 'budget_set_amount');
        const verified = deps.confirmStore.consume<BudgetSetPayload>(
          confirmToken,
          'budget_set_amount',
          payload,
        );
        await deps.client.setBudgetAmount(verified.month, verified.categoryId, verified.amountCents);
        await deps.client.sync();

        return jsonToolResult({
          status: 'applied',
          month: verified.month,
          category: verified.categoryName,
          budgeted: formatCurrency(verified.amountCents, currency),
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'sync_budget',
    {
      title: 'Sync Budget With Server',
      description: 'Pulls the latest synced changes from the Actual Budget server into the local cache.',
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        await deps.client.sync();
        return jsonToolResult({
          status: 'synced',
          syncedAt: new Date().toISOString(),
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );
}
