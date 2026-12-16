import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolveEntityByName } from '../actual/types.js';
import {
  buildActualRulePayload,
  detectRuleConflict,
  extractRuleMatchPattern,
  type ProposedRule,
} from '../categorization/rule-synthesizer.js';
import { assertWriteAllowed } from '../safety/confirm-store.js';
import { defaultDateRangeDays } from '../utils/dates.js';
import {
  errorToolResult,
  jsonToolResult,
  loadMetadata,
  type ServerDeps,
} from './context.js';

interface RuleCreatePayload {
  proposal: ProposedRule;
}

interface RuleDeletePayload {
  ruleId: string;
}

export function registerRuleTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    'rule_create',
    {
      title: 'Create Native Actual Budget Rule',
      description:
        'Creates a native Actual Budget rule matching imported_payee or payee to assign a category (and optional clean payee). Omit confirmToken to preview conflicts and historical match count; pass confirmToken to create.',
      inputSchema: {
        matchValue: z
          .string()
          .min(3)
          .describe('Substring or exact merchant string to match (e.g., "WOOLWORTHS").'),
        matchField: z
          .enum(['imported_payee', 'payee'])
          .optional()
          .describe('Field to match against (default "imported_payee").'),
        matchOp: z
          .enum(['contains', 'is'])
          .optional()
          .describe('Comparison operator (default "contains").'),
        category: z.string().describe('Target category name or ID.'),
        cleanPayeeName: z
          .string()
          .optional()
          .describe('Optional clean payee name to assign when the rule matches.'),
        stage: z
          .enum(['pre', 'default'])
          .optional()
          .describe('Rule execution stage (default "pre" when cleanPayeeName is set, otherwise "default").'),
        confirmToken: z
          .string()
          .optional()
          .describe('One-time confirmation token returned by preview.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({
      matchValue,
      matchField = 'imported_payee',
      matchOp = 'contains',
      category,
      cleanPayeeName,
      stage,
      confirmToken,
    }) => {
      try {
        const cleanedPattern = extractRuleMatchPattern(matchValue);
        if (!cleanedPattern) {
          throw new Error(
            `Unsafe or overly generic matchValue "${matchValue}". Provide a specific merchant token of at least 3 characters.`,
          );
        }

        const [{ categories, ctx }, existingRules] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getRules(),
        ]);

        const targetCat = resolveEntityByName(categories, category, 'Category');
        const resolvedStage: 'pre' | 'default' = stage ?? (cleanPayeeName ? 'pre' : 'default');

        const proposal: ProposedRule = {
          matchField,
          matchOp,
          matchValue: cleanedPattern,
          categoryId: targetCat.id,
          categoryName: targetCat.name,
          cleanPayeeName: cleanPayeeName?.trim() || undefined,
          stage: resolvedStage,
        };

        const payload: RuleCreatePayload = { proposal };

        if (!confirmToken) {
          const conflict = detectRuleConflict(
            existingRules,
            matchField,
            cleanedPattern,
            targetCat.id,
            ctx,
          );

          // Estimate how many recent transactions would have matched locally
          const range = defaultDateRangeDays(180);
          const recentTxns = await deps.client.getAllTransactions(
            range.startDate,
            range.endDate,
            false,
          );
          const lower = cleanedPattern.toLowerCase();
          const matchingRecentCount = recentTxns.filter((t) => {
            if (t.is_parent || t.transfer_id) return false;
            const raw = deps.shield.getRawMerchantText(t, ctx).toLowerCase();
            return matchOp === 'is' ? raw === lower : raw.includes(lower);
          }).length;

          const issued = deps.confirmStore.create('rule_create', payload);
          return jsonToolResult({
            status: 'preview',
            readOnlyWarning: deps.config.readOnly
              ? 'Server is in read-only mode; apply will be blocked until writes are enabled.'
              : undefined,
            rule: {
              stage: proposal.stage,
              condition: `${proposal.matchField} ${proposal.matchOp} "${proposal.matchValue}"`,
              setCategory: proposal.categoryName,
              ...(proposal.cleanPayeeName ? { setPayee: proposal.cleanPayeeName } : {}),
            },
            matchingTransactionsLast180Days: matchingRecentCount,
            ...(conflict ? { conflictWarning: conflict } : {}),
            confirmToken: issued.token,
            expiresAt: issued.expiresAt,
            nextStep: 'Confirm with the user, then call rule_create with confirmToken.',
          });
        }

        assertWriteAllowed(deps.config, 'rule_create');
        const verified = deps.confirmStore.consume<RuleCreatePayload>(
          confirmToken,
          'rule_create',
          payload,
        );

        let payeeId: string | undefined;
        if (verified.proposal.cleanPayeeName) {
          const payees = await deps.client.getPayees();
          const existingPayee = payees.find(
            (p) =>
              p.name.trim().toLowerCase() ===
              verified.proposal.cleanPayeeName!.trim().toLowerCase(),
          );
          payeeId = existingPayee
            ? existingPayee.id
            : await deps.client.createPayee(verified.proposal.cleanPayeeName);
        }

        const rulePayload = buildActualRulePayload(verified.proposal, payeeId);
        const created = await deps.client.createRule(rulePayload);
        await deps.client.sync();

        return jsonToolResult({
          status: 'created',
          ruleId: created.id,
          stage: created.stage,
          condition: `${verified.proposal.matchField} ${verified.proposal.matchOp} "${verified.proposal.matchValue}"`,
          setCategory: verified.proposal.categoryName,
          ...(verified.proposal.cleanPayeeName
            ? { setPayee: verified.proposal.cleanPayeeName }
            : {}),
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'rule_delete',
    {
      title: 'Delete Actual Budget Rule',
      description:
        'Deletes an Actual Budget rule by ID. Always requires a two-step preview -> confirmToken flow to prevent accidental deletion.',
      inputSchema: {
        ruleId: z.string().min(1).describe('ID of the rule to delete (from list_rules).'),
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
    async ({ ruleId, confirmToken }) => {
      try {
        const [{ ctx }, rules] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getRules(),
        ]);

        const target = rules.find((r) => r.id === ruleId);
        if (!target) {
          throw new Error(`Rule "${ruleId}" not found.`);
        }

        const payload: RuleDeletePayload = { ruleId };

        if (!confirmToken) {
          const issued = deps.confirmStore.create('rule_delete', payload);
          return jsonToolResult({
            status: 'preview',
            destructive: true,
            readOnlyWarning: deps.config.readOnly
              ? 'Server is in read-only mode; deletion will be blocked until writes are enabled.'
              : undefined,
            ruleToDelete: {
              id: target.id,
              stage: target.stage ?? 'default',
              conditions: target.conditions,
              actions: target.actions.map((a) => ({
                op: a.op,
                field: a.field,
                value:
                  a.field === 'category' && typeof a.value === 'string'
                    ? (ctx.categoriesById.get(a.value)?.name ?? a.value)
                    : a.field === 'payee' && typeof a.value === 'string'
                      ? (ctx.payeesById.get(a.value)?.name ?? a.value)
                      : a.value,
              })),
            },
            confirmToken: issued.token,
            expiresAt: issued.expiresAt,
            nextStep: 'Ask the user to explicitly confirm deletion, then call rule_delete with confirmToken.',
          });
        }

        assertWriteAllowed(deps.config, 'rule_delete');
        const verified = deps.confirmStore.consume<RuleDeletePayload>(
          confirmToken,
          'rule_delete',
          payload,
        );

        const deleted = await deps.client.deleteRule(verified.ruleId);
        await deps.client.sync();

        return jsonToolResult({
          status: deleted ? 'deleted' : 'not_deleted',
          ruleId: verified.ruleId,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );
}
