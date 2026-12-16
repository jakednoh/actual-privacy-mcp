import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { computeCashflowForecast } from '../analytics/forecast.js';
import { dollarsToCents, formatCurrency } from '../privacy/scrubber.js';
import { addDays, defaultDateRangeDays, formatIsoDate, isValidIsoDate } from '../utils/dates.js';
import {
  errorToolResult,
  jsonToolResult,
  loadMetadata,
  type ServerDeps,
} from './context.js';

export function registerForecastTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    'list_schedules',
    {
      title: 'List Actual Budget Scheduled Transactions',
      description:
        'Lists Actual Budget native scheduled transactions (upcoming bills, recurring income) with payees scrubbed and account names masked per active privacy mode.',
      inputSchema: {
        includeCompleted: z
          .boolean()
          .optional()
          .describe('Include completed schedules (default false).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ includeCompleted = false }) => {
      try {
        const [{ ctx }, schedules] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getSchedules(),
        ]);

        const isStrict = deps.shield.mode === 'strict';
        const currency = deps.shield.currencySymbol;

        const visible = schedules
          .filter((s) => includeCompleted || !s.completed)
          .filter((s) => {
            if (!s.account) return true;
            const acct = ctx.accountsById.get(s.account);
            return !acct || !deps.shield.isExcludedAccount(acct);
          })
          .map((s) => {
            const rawPayee = s.payee ? ctx.payeesById.get(s.payee)?.name : undefined;
            const label = deps.shield.scrubMerchant(rawPayee || s.name || 'Scheduled').scrubbed;
            const accountLabel = s.account
              ? isStrict
                ? (ctx.accountAliasById.get(s.account) ?? 'Account')
                : (ctx.accountsById.get(s.account)?.name ?? s.account)
              : null;

            return {
              id: isStrict ? undefined : s.id,
              label,
              account: accountLabel,
              nextDate: s.next_date
                ? isStrict
                  ? s.next_date.slice(0, 7)
                  : s.next_date
                : null,
              direction: s.amountCents >= 0 ? 'inflow' : 'outflow',
              amount: formatCurrency(Math.abs(s.amountCents), currency),
              amountOp: s.amountOp,
              postsTransaction: s.posts_transaction,
              completed: s.completed,
            };
          });

        return jsonToolResult({
          privacyMode: deps.config.privacyMode,
          totalSchedules: visible.length,
          schedules: visible,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'analytics_cashflow_forecast',
    {
      title: 'Cashflow & Runway Forecast',
      description:
        'Locally projects cashflow for the next 30/90 days (configurable 7-180 days) by combining Actual Budget scheduled transactions and locally detected recurring bills, plus calculates cash runway from trailing spending.',
      inputSchema: {
        horizonDays: z
          .number()
          .int()
          .min(7)
          .max(180)
          .optional()
          .describe('Forecast horizon in days (default 30; commonly 30 or 90).'),
        startDate: z
          .string()
          .optional()
          .describe('Optional forecast start date YYYY-MM-DD (defaults to today).'),
        includeDetectedRecurring: z
          .boolean()
          .optional()
          .describe(
            'Include locally detected recurring bills not already covered by an Actual schedule (default true).',
          ),
        lowBalanceBuffer: z
          .number()
          .min(0)
          .optional()
          .describe('Trigger lowBalanceWarning if projected balance dips below this amount (default 0).'),
        runwayLookbackMonths: z
          .number()
          .int()
          .min(2)
          .max(12)
          .optional()
          .describe('Trailing months to average for runway calculation (default 6).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({
      horizonDays = 30,
      startDate,
      includeDetectedRecurring = true,
      lowBalanceBuffer = 0,
      runwayLookbackMonths = 6,
    }) => {
      try {
        const start = startDate ?? formatIsoDate(new Date());
        if (!isValidIsoDate(start)) {
          throw new Error(`Invalid startDate "${start}". Expected YYYY-MM-DD.`);
        }
        const end = addDays(start, horizonDays);

        const historyRange = defaultDateRangeDays(365, new Date(`${start}T00:00:00Z`));

        const [{ accounts, ctx }, schedules, historicalTransactions] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getSchedules(),
          deps.client.getAllTransactions(historyRange.startDate, start, false),
        ]);

        // Resolve exact upcoming occurrence dates for each active schedule within [start, end]
        const scheduleOccurrences = new Map<string, string[]>();
        for (const sched of schedules) {
          if (sched.completed) continue;
          const dates = await deps.client.getScheduleDates(sched.rawDate, {
            start,
            end,
            count: 60,
          });
          if (dates.length > 0) {
            scheduleOccurrences.set(sched.id, dates);
          } else if (sched.next_date && sched.next_date >= start && sched.next_date <= end) {
            scheduleOccurrences.set(sched.id, [sched.next_date]);
          }
        }

        const forecast = computeCashflowForecast({
          accounts,
          schedules,
          scheduleOccurrences,
          historicalTransactions,
          ctx,
          shield: deps.shield,
          startDate: start,
          horizonDays,
          lowBalanceBufferCents: dollarsToCents(lowBalanceBuffer),
          includeDetectedRecurring,
          runwayLookbackMonths,
        });

        return jsonToolResult({
          privacyMode: deps.config.privacyMode,
          ...forecast,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );
}
