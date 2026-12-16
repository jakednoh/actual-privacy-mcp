import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  computeCategoryTrends,
  computeSpendingSummary,
  detectAnomalies,
  detectRecurring,
} from '../analytics/engine.js';
import { resolveEntityByName } from '../actual/types.js';
import {
  currentMonthString,
  defaultDateRangeDays,
  isValidIsoMonth,
  monthBounds,
  shiftMonth,
} from '../utils/dates.js';
import {
  errorToolResult,
  jsonToolResult,
  loadMetadata,
  type ServerDeps,
} from './context.js';

export function registerAnalyticsTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    'analytics_spending_summary',
    {
      title: 'Privacy-Safe Spending Summary',
      description:
        'Locally computes income, expenses, net cashflow, savings rate, category breakdowns with month-over-month deltas, and top scrubbed merchants for a given month.',
      inputSchema: {
        month: z
          .string()
          .optional()
          .describe('Target month in YYYY-MM format (defaults to current month).'),
        comparePreviousMonth: z
          .boolean()
          .optional()
          .describe('Compare against previous month for MoM deltas (default true).'),
        topMerchants: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .describe('Number of top scrubbed merchants to return (default 10).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ month, comparePreviousMonth = true, topMerchants = 10 }) => {
      try {
        const targetMonth = month ?? currentMonthString();
        if (!isValidIsoMonth(targetMonth)) {
          throw new Error(`Invalid month "${targetMonth}". Expected YYYY-MM.`);
        }

        const currentBounds = monthBounds(targetMonth);
        const prevMonth = shiftMonth(targetMonth, -1);
        const prevBounds = monthBounds(prevMonth);

        const [{ categoryGroups, ctx }, currentTxns, prevTxns] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getAllTransactions(currentBounds.startDate, currentBounds.endDate, false),
          comparePreviousMonth
            ? deps.client.getAllTransactions(prevBounds.startDate, prevBounds.endDate, false)
            : Promise.resolve(undefined),
        ]);

        const summary = computeSpendingSummary({
          transactions: currentTxns,
          previousTransactions: prevTxns,
          categoryGroups,
          ctx,
          shield: deps.shield,
          period: currentBounds,
          comparisonPeriod: comparePreviousMonth ? prevBounds : undefined,
          topMerchantLimit: topMerchants,
        });

        return jsonToolResult({
          privacyMode: deps.config.privacyMode,
          month: targetMonth,
          ...(comparePreviousMonth ? { comparedToMonth: prevMonth } : {}),
          ...summary,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'analytics_category_trends',
    {
      title: 'Multi-Month Category Spending Trends',
      description:
        'Locally computes multi-month spending series, averages, and trend directions per category (or for a single specified category) without exposing raw transaction rows.',
      inputSchema: {
        endMonth: z
          .string()
          .optional()
          .describe('Final month in YYYY-MM format (defaults to current month).'),
        months: z
          .number()
          .int()
          .min(2)
          .max(24)
          .optional()
          .describe('Number of trailing months to include (default 6).'),
        category: z
          .string()
          .optional()
          .describe('Optional category name or ID to focus on.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ endMonth, months = 6, category }) => {
      try {
        const targetEnd = endMonth ?? currentMonthString();
        if (!isValidIsoMonth(targetEnd)) {
          throw new Error(`Invalid endMonth "${targetEnd}". Expected YYYY-MM.`);
        }

        const startMonth = shiftMonth(targetEnd, -(months - 1));
        const startBounds = monthBounds(startMonth);
        const endBounds = monthBounds(targetEnd);

        const [{ categories, categoryGroups, ctx }, txns] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getAllTransactions(startBounds.startDate, endBounds.endDate, false),
        ]);

        let categoryFilterId: string | undefined;
        if (category) {
          const matched = resolveEntityByName(categories, category, 'Category');
          if (deps.shield.isExcludedCategory(matched)) {
            throw new Error(`Category "${category}" is excluded by sensitive category policy.`);
          }
          categoryFilterId = matched.id;
        }

        const trends = computeCategoryTrends({
          transactions: txns,
          categoryGroups,
          ctx,
          shield: deps.shield,
          endMonth: targetEnd,
          monthCount: months,
          categoryFilterId,
        });

        return jsonToolResult({
          privacyMode: deps.config.privacyMode,
          ...trends,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'analytics_anomalies',
    {
      title: 'Detect Spending Anomalies',
      description:
        'Locally runs robust MAD/modified Z-score outlier detection across categories and scrubbed merchants to flag unusual monthly spikes or unusually large outflows without leaking raw notes or PII.',
      inputSchema: {
        month: z
          .string()
          .optional()
          .describe('Target month to inspect in YYYY-MM format (defaults to current month).'),
        lookbackMonths: z
          .number()
          .int()
          .min(4)
          .max(24)
          .optional()
          .describe('Total months including baseline + target month (default 7).'),
        sensitivity: z
          .enum(['low', 'medium', 'high'])
          .optional()
          .describe('Outlier sensitivity: low (z>=3.5), medium (z>=2.5, default), high (z>=2.0).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ month, lookbackMonths = 7, sensitivity = 'medium' }) => {
      try {
        const targetMonth = month ?? currentMonthString();
        if (!isValidIsoMonth(targetMonth)) {
          throw new Error(`Invalid month "${targetMonth}". Expected YYYY-MM.`);
        }

        const startMonth = shiftMonth(targetMonth, -(lookbackMonths - 1));
        const startBounds = monthBounds(startMonth);
        const endBounds = monthBounds(targetMonth);

        const zThreshold = sensitivity === 'high' ? 2.0 : sensitivity === 'low' ? 3.5 : 2.5;

        const [{ ctx }, txns] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getAllTransactions(startBounds.startDate, endBounds.endDate, false),
        ]);

        const alerts = detectAnomalies({
          transactions: txns,
          ctx,
          shield: deps.shield,
          targetMonth,
          lookbackMonths,
          zThreshold,
        });

        return jsonToolResult({
          privacyMode: deps.config.privacyMode,
          targetMonth,
          lookbackMonths,
          sensitivity,
          anomalyCount: alerts.length,
          anomalies: alerts,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'analytics_recurring',
    {
      title: 'Detect Recurring Bills & Subscriptions',
      description:
        'Locally clusters scrubbed merchants by billing cadence (weekly, biweekly, monthly, quarterly, annual) and amount stability, estimating monthly subscription burn and flagging recent price increases.',
      inputSchema: {
        lookbackMonths: z
          .number()
          .int()
          .min(3)
          .max(24)
          .optional()
          .describe('Months of history to analyze (default 12).'),
        minOccurrences: z
          .number()
          .int()
          .min(2)
          .max(12)
          .optional()
          .describe('Minimum occurrences to classify as recurring (default 2).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ lookbackMonths = 12, minOccurrences = 2 }) => {
      try {
        const range = defaultDateRangeDays(lookbackMonths * 31);
        const [{ ctx }, txns] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getAllTransactions(range.startDate, range.endDate, false),
        ]);

        const result = detectRecurring({
          transactions: txns,
          ctx,
          shield: deps.shield,
          lookbackMonths,
          minOccurrences,
        });

        return jsonToolResult({
          privacyMode: deps.config.privacyMode,
          ...result,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );
}
