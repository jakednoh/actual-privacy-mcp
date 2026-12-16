import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'privacy-categorize',
    {
      title: 'Privacy-First Transaction Categorization',
      description:
        'Guides the assistant through minimal-disclosure categorization using opaque merchant stubs, dry-run preview, user approval, and native Actual Budget rule synthesis.',
      argsSchema: {
        daysBack: z
          .string()
          .optional()
          .describe('Optional lookback window in days (default 60).'),
        account: z.string().optional().describe('Optional account name to focus on.'),
      },
    },
    ({ daysBack, account }) => {
      const scopeHint = [
        daysBack ? `look back ${daysBack} days` : 'use the default 60-day window',
        account ? `filtered to account "${account}"` : 'across all open accounts',
      ].join(', ');

      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Help me categorize my uncategorized Actual Budget transactions (${scopeHint}) using the privacy-first workflow:`,
                '',
                '1. Call `categorize_prepare` first. Do NOT call `list_transactions` to dump raw transaction rows.',
                '2. Review the locally resolved count and inspect ONLY the anonymized `merchantStubs` (`M-001`, `M-002`, ...) alongside `availableCategories`.',
                '3. For each stub you can confidently classify, pick the best category from `availableCategories`, optionally suggest a `cleanPayeeName`, and set `createRule: true` for clearly recurring/chain merchants so future imports stay 100% local in Actual Budget. Skip or flag ambiguous stubs for me to clarify.',
                '4. Call `categorize_preview` with your `assignments` and `includeLocalMatches: true` to obtain a dry-run diff and `confirmToken`.',
                '5. Present a clear summary table of proposed categorizations, proposed native rules, any skipped/ambiguous merchants, and WAIT for my explicit approval before calling `categorize_apply`.',
              ].join('\n'),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    'monthly-budget-review',
    {
      title: 'Privacy-Safe Monthly Budget Review',
      description:
        'Runs a comprehensive monthly review using local aggregated analytics without exposing raw transaction details.',
      argsSchema: {
        month: z
          .string()
          .optional()
          .describe('Month in YYYY-MM format (defaults to current month).'),
      },
    },
    ({ month }) => {
      const monthLabel = month || 'the current month';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Give me a concise, actionable budget review for ${monthLabel} using only privacy-safe aggregated tools:`,
                '',
                `1. Call \`get_budget_month\`${month ? ` with month="${month}"` : ''} to inspect budget vs. actuals and any overspent categories.`,
                `2. Call \`analytics_spending_summary\`${month ? ` with month="${month}"` : ''} to check income, expenses, savings rate, and month-over-month category changes.`,
                `3. Call \`analytics_anomalies\`${month ? ` with month="${month}"` : ''} to highlight unusual spikes or outlier outflows.`,
                '4. Call `analytics_recurring` to summarize monthly subscription burn and flag any recent price increases.',
                '5. Synthesize key takeaways, top 3 areas to watch, and concrete budget adjustment suggestions (do NOT modify any budget amounts unless I explicitly ask).',
              ].join('\n'),
            },
          },
        ],
      };
    },
  );
}
