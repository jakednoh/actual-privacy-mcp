import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolveEntityByName } from '../actual/types.js';
import { matchTransactionsLocally } from '../categorization/local-matcher.js';
import {
  buildActualRulePayload,
  detectRuleConflict,
  extractRuleMatchPattern,
  proposeRulesFromHistory,
  type ProposedRule,
} from '../categorization/rule-synthesizer.js';
import { assertWriteAllowed } from '../safety/confirm-store.js';
import { defaultDateRangeDays, isValidIsoDate } from '../utils/dates.js';
import {
  errorToolResult,
  jsonToolResult,
  loadMetadata,
  type ServerDeps,
} from './context.js';

interface PlannedTransactionUpdate {
  transactionId: string;
  categoryId: string;
  categoryName: string;
  cleanPayeeName?: string;
  source: 'existing_rule' | 'historical_consensus' | 'llm_stub';
  scrubbedMerchant: string;
}

interface CategorizeApplyPayload {
  sessionId?: string;
  updates: PlannedTransactionUpdate[];
  rulesToCreate: ProposedRule[];
}

export function registerCategorizeTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    'categorize_prepare',
    {
      title: 'Prepare Privacy-First Categorization Batch',
      description:
        'Step 1 of privacy-first categorization. Resolves known merchants locally via rules & historical consensus (zero AI exposure), then deduplicates remaining uncategorized transactions into opaque PII-scrubbed merchant stubs (M-001...) with no notes, dates, account names, or raw transaction IDs.',
      inputSchema: {
        startDate: z
          .string()
          .optional()
          .describe('Uncategorized window start YYYY-MM-DD (defaults to 60 days ago).'),
        endDate: z.string().optional().describe('Uncategorized window end YYYY-MM-DD (defaults to today).'),
        account: z.string().optional().describe('Optional account name or ID to scope categorization.'),
        historyLookbackDays: z
          .number()
          .int()
          .min(30)
          .max(730)
          .optional()
          .describe('Days of history to scan for Tier 0 local payee consensus (default 365).'),
        minHistoryOccurrences: z
          .number()
          .int()
          .min(2)
          .max(20)
          .optional()
          .describe('Minimum historical transactions required for Tier 0 local auto-match (default 3).'),
        maxStubs: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Maximum anonymized merchant stubs to return per batch (default 40).'),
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
      historyLookbackDays = 365,
      minHistoryOccurrences = 3,
      maxStubs = 40,
    }) => {
      try {
        const defaults = defaultDateRangeDays(60);
        const start = startDate ?? defaults.startDate;
        const end = endDate ?? defaults.endDate;
        if (!isValidIsoDate(start) || !isValidIsoDate(end)) {
          throw new Error('Dates must use YYYY-MM-DD format.');
        }

        const [{ accounts, categoryGroups, ctx }, rules] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getRules(),
        ]);

        let accountId: string | undefined;
        if (account) {
          const matchedAcct = resolveEntityByName(accounts, account, 'Account');
          if (deps.shield.isExcludedAccount(matchedAcct)) {
            throw new Error(`Account "${account}" is excluded by sensitive account policy.`);
          }
          accountId = matchedAcct.id;
        }

        const historyRange = defaultDateRangeDays(historyLookbackDays);
        const [windowTxns, historyTxns] = await Promise.all([
          accountId
            ? deps.client.getTransactions(accountId, start, end)
            : deps.client.getAllTransactions(start, end, false),
          deps.client.getAllTransactions(historyRange.startDate, end, false),
        ]);

        // Filter to uncategorized, non-transfer, non-parent transactions while honoring exclusions
        const excludedCounts: Record<string, number> = {};
        const candidates = windowTxns.filter((txn) => {
          if (txn.category || txn.transfer_id || txn.is_parent) {
            return false;
          }
          const excl = deps.shield.isExcludedTransaction(txn, ctx, { excludeP2P: true });
          if (excl.excluded) {
            const key = excl.reason ?? 'excluded';
            excludedCounts[key] = (excludedCounts[key] ?? 0) + 1;
            return false;
          }
          return true;
        });

        const historicalCategorized = historyTxns.filter(
          (txn) => Boolean(txn.category) && !txn.transfer_id && !txn.is_parent,
        );

        // Tier 0: Local-first matching (zero LLM exposure)
        const { matched: localMatches, unmatched } = matchTransactionsLocally(
          candidates,
          historicalCategorized,
          rules,
          ctx,
          deps.shield,
          { minOccurrences: minHistoryOccurrences, minAgreement: 0.9 },
        );

        // Tier 1: Deduplicate remaining transactions into opaque PII-scrubbed merchant stubs
        // Layer 2A: Build local outflow merchant history to distinguish retail refunds from income sources
        const knownOutflowMerchantKeys = deps.shield.buildOutflowMerchantKeys(
          [...historyTxns, ...windowTxns],
          ctx,
        );
        const allStubGroups = deps.shield.buildMerchantStubs(
          unmatched,
          ctx,
          knownOutflowMerchantKeys,
        );
        const stubGroups = allStubGroups.slice(0, maxStubs);

        const session = deps.sessionStore.create({
          localMatches,
          stubGroups,
          excludedCounts,
        });

        // Summarize Tier 0 local matches by category without leaking raw details
        const localByCategory = new Map<string, number>();
        for (const m of localMatches) {
          localByCategory.set(m.categoryName, (localByCategory.get(m.categoryName) ?? 0) + 1);
        }

        const availableCategories = categoryGroups
          .filter((g) => !g.hidden)
          .map((g) => ({
            group: g.name,
            isIncome: g.is_income,
            categories: g.categories
              .filter((c) => !c.hidden && !deps.shield.isExcludedCategory(c))
              .map((c) => c.name),
          }))
          .filter((g) => g.categories.length > 0);

        return jsonToolResult({
          sessionId: session.sessionId,
          expiresAt: new Date(session.expiresAt).toISOString(),
          privacyGuarantees: {
            mode: deps.config.privacyMode,
            withheldFields: [
              'transactionIds',
              'exactDates',
              'exactAmounts',
              'notes',
              'accountNames',
              ...(deps.config.privacyMode !== 'full'
                ? ['citiesAndPostcodes', 'incomeSources']
                : []),
            ],
            piiScrubbed: deps.config.privacyMode !== 'full',
          },
          summary: {
            totalUncategorizedScanned: candidates.length,
            resolvedLocallyWithoutAI: localMatches.length,
            remainingTransactionsForAI: unmatched.length,
            uniqueMerchantStubsReturned: stubGroups.length,
            truncatedStubCount: Math.max(0, allStubGroups.length - stubGroups.length),
            excludedForPrivacy: excludedCounts,
          },
          localResolutionBreakdown: [...localByCategory.entries()].map(([category, count]) => ({
            category,
            transactionCount: count,
          })),
          availableCategories,
          merchantStubs: stubGroups.map((g) => g.stub),
          nextStep:
            'Classify each stubId in merchantStubs using availableCategories, then call categorize_preview with your assignments.',
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'categorize_preview',
    {
      title: 'Preview Categorization & Rule Synthesis',
      description:
        'Step 2 of privacy-first categorization. Validates stub assignments, expands them locally to affected transactions, checks for conflicting Actual Budget rules, and returns a dry-run summary plus a one-time confirmToken.',
      inputSchema: {
        sessionId: z.string().describe('Session ID returned by categorize_prepare.'),
        includeLocalMatches: z
          .boolean()
          .optional()
          .describe('Include Tier 0 locally resolved matches in this batch (default true).'),
        assignments: z
          .array(
            z.object({
              stubId: z.string().describe('Opaque stub ID (e.g., M-001).'),
              category: z.string().describe('Target category name or ID.'),
              cleanPayeeName: z
                .string()
                .optional()
                .describe('Optional cleaned payee display name (e.g., "Woolworths").'),
              createRule: z
                .boolean()
                .optional()
                .describe('Create a native Actual Budget rule for this merchant (default false).'),
              rulePattern: z
                .string()
                .optional()
                .describe('Optional explicit substring for imported_payee contains rule.'),
            }),
          )
          .describe('LLM classifications for merchantStubs from categorize_prepare.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ sessionId, includeLocalMatches = true, assignments }) => {
      try {
        const session = deps.sessionStore.get(sessionId);
        const [{ categories, ctx }, existingRules] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getRules(),
        ]);

        const updates: PlannedTransactionUpdate[] = [];
        const rulesToCreate: ProposedRule[] = [];
        const skippedRules: Array<{ stubId: string; merchant: string; reason: string }> = [];
        const seenTxnIds = new Set<string>();

        if (includeLocalMatches) {
          for (const m of session.localMatches) {
            if (seenTxnIds.has(m.transaction.id)) continue;
            seenTxnIds.add(m.transaction.id);
            updates.push({
              transactionId: m.transaction.id,
              categoryId: m.categoryId,
              categoryName: m.categoryName,
              source: m.source,
              scrubbedMerchant: m.scrubbedMerchant,
            });
          }
        }

        const stubPreview: Array<{
          stubId: string;
          merchant: string;
          targetCategory: string;
          cleanPayeeName?: string;
          affectedTransactionCount: number;
          ruleStatus: string;
        }> = [];

        for (const assignment of assignments) {
          const group = session.stubGroupsById.get(assignment.stubId);
          if (!group) {
            throw new Error(
              `Unknown stubId "${assignment.stubId}" for session "${sessionId}".`,
            );
          }

          const targetCat = resolveEntityByName(categories, assignment.category, 'Category');

          let affected = 0;
          for (const txn of group.transactions) {
            if (seenTxnIds.has(txn.id)) continue;
            seenTxnIds.add(txn.id);
            affected += 1;
            updates.push({
              transactionId: txn.id,
              categoryId: targetCat.id,
              categoryName: targetCat.name,
              cleanPayeeName: assignment.cleanPayeeName?.trim() || undefined,
              source: 'llm_stub',
              scrubbedMerchant: group.stub.merchant,
            });
          }

          let ruleStatus = 'not_requested';
          if (assignment.createRule) {
            if (group.isIncomeMasked) {
              ruleStatus = 'skipped_income_source_privacy';
              skippedRules.push({
                stubId: assignment.stubId,
                merchant: group.stub.merchant,
                reason:
                  'Income source names are masked as "Income" for privacy; create income rules directly in Actual Budget.',
              });
            } else {
              const matchValue = assignment.rulePattern?.trim()
                ? extractRuleMatchPattern(assignment.rulePattern)
                : extractRuleMatchPattern(group.stub.merchant);

              if (!matchValue) {
                ruleStatus = 'skipped_unsafe_pattern';
                skippedRules.push({
                  stubId: assignment.stubId,
                  merchant: group.stub.merchant,
                  reason: 'Merchant pattern is too short or generic for a safe automatic rule.',
                });
              } else {
                const conflict = detectRuleConflict(
                  existingRules,
                  'imported_payee',
                  matchValue,
                  targetCat.id,
                  ctx,
                );
                if (conflict) {
                  ruleStatus = 'skipped_existing_rule_conflict';
                  skippedRules.push({
                    stubId: assignment.stubId,
                    merchant: group.stub.merchant,
                    reason: conflict.reason,
                  });
                } else {
                  ruleStatus = `will_create (imported_payee contains "${matchValue}")`;
                  rulesToCreate.push({
                    matchField: 'imported_payee',
                    matchOp: 'contains',
                    matchValue,
                    categoryId: targetCat.id,
                    categoryName: targetCat.name,
                    cleanPayeeName: assignment.cleanPayeeName?.trim() || undefined,
                    stage: assignment.cleanPayeeName ? 'pre' : 'default',
                    supportingTransactionCount: group.transactions.length,
                  });
                }
              }
            }
          }

          stubPreview.push({
            stubId: assignment.stubId,
            merchant: group.stub.merchant,
            targetCategory: targetCat.name,
            ...(assignment.cleanPayeeName ? { cleanPayeeName: assignment.cleanPayeeName } : {}),
            affectedTransactionCount: affected,
            ruleStatus,
          });
        }

        if (updates.length === 0 && rulesToCreate.length === 0) {
          return jsonToolResult({
            status: 'noop',
            message: 'No transaction updates or rules were planned.',
          });
        }

        const payload: CategorizeApplyPayload = {
          sessionId,
          updates,
          rulesToCreate,
        };
        const issued = deps.confirmStore.create('categorize_apply', payload);

        const localCount = updates.filter((u) => u.source !== 'llm_stub').length;
        const aiCount = updates.filter((u) => u.source === 'llm_stub').length;

        return jsonToolResult({
          status: 'preview',
          readOnlyWarning: deps.config.readOnly
            ? 'Server is in read-only mode (ACTUAL_READ_ONLY=true); categorize_apply will be blocked until write mode is enabled.'
            : undefined,
          summary: {
            totalTransactionsToUpdate: updates.length,
            fromLocalMatches: localCount,
            fromAIStubs: aiCount,
            newNativeRulesToCreate: rulesToCreate.length,
            skippedRulesCount: skippedRules.length,
          },
          stubAssignments: stubPreview,
          proposedRules: rulesToCreate.map((r) => ({
            stage: r.stage,
            condition: `${r.matchField} ${r.matchOp} "${r.matchValue}"`,
            setCategory: r.categoryName,
            ...(r.cleanPayeeName ? { setPayee: r.cleanPayeeName } : {}),
          })),
          skippedRules,
          confirmToken: issued.token,
          expiresAt: issued.expiresAt,
          nextStep:
            'Present this preview to the user for explicit approval, then call categorize_apply with confirmToken.',
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'categorize_apply',
    {
      title: 'Apply Approved Categorizations & Rules',
      description:
        'Step 3 of privacy-first categorization (also applies proposals from rules_propose_from_history). Executes the exact batch previewed under confirmToken and syncs changes to Actual Budget.',
      inputSchema: {
        confirmToken: z
          .string()
          .min(1)
          .describe('One-time confirmation token returned by categorize_preview or rules_propose_from_history.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ confirmToken }) => {
      try {
        assertWriteAllowed(deps.config, 'categorize_apply');
        const plan = deps.confirmStore.consume<CategorizeApplyPayload>(
          confirmToken,
          'categorize_apply',
        );

        // Resolve or create clean payees lazily as needed
        const payees = await deps.client.getPayees();
        const payeeByLowerName = new Map(
          payees.map((p) => [p.name.trim().toLowerCase(), p.id]),
        );

        const ensurePayeeId = async (name: string): Promise<string> => {
          const key = name.trim().toLowerCase();
          const existing = payeeByLowerName.get(key);
          if (existing) return existing;
          const createdId = await deps.client.createPayee(name.trim());
          payeeByLowerName.set(key, createdId);
          return createdId;
        };

        let updatedCount = 0;
        const errors: string[] = [];

        for (const update of plan.updates) {
          try {
            const fields: { category: string; payee?: string } = {
              category: update.categoryId,
            };
            if (update.cleanPayeeName) {
              fields.payee = await ensurePayeeId(update.cleanPayeeName);
            }
            await deps.client.updateTransaction(update.transactionId, fields);
            updatedCount += 1;
          } catch (err) {
            errors.push(
              `Transaction update failed for merchant "${update.scrubbedMerchant}": ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }

        const createdRules: Array<{
          id: string;
          condition: string;
          category: string;
          payee?: string;
        }> = [];

        for (const proposal of plan.rulesToCreate) {
          try {
            const payeeId = proposal.cleanPayeeName
              ? await ensurePayeeId(proposal.cleanPayeeName)
              : undefined;
            const rulePayload = buildActualRulePayload(proposal, payeeId);
            const created = await deps.client.createRule(rulePayload);
            createdRules.push({
              id: created.id,
              condition: `${proposal.matchField} ${proposal.matchOp} "${proposal.matchValue}"`,
              category: proposal.categoryName,
              ...(proposal.cleanPayeeName ? { payee: proposal.cleanPayeeName } : {}),
            });
          } catch (err) {
            errors.push(
              `Rule creation failed for "${proposal.matchValue}": ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }

        await deps.client.sync();
        if (plan.sessionId) {
          deps.sessionStore.delete(plan.sessionId);
        }

        return jsonToolResult({
          status: errors.length === 0 ? 'applied' : 'applied_with_errors',
          transactionsUpdated: updatedCount,
          rulesCreated: createdRules.length,
          createdRules,
          ...(errors.length > 0 ? { errors } : {}),
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );

  server.registerTool(
    'rules_propose_from_history',
    {
      title: 'Propose Native Rules From Local History',
      description:
        'Locally analyzes already-categorized transactions to find consistent recurring merchants that lack an Actual Budget rule. Returns safe proposed rules plus a confirmToken that can be applied via categorize_apply.',
      inputSchema: {
        lookbackDays: z
          .number()
          .int()
          .min(30)
          .max(730)
          .optional()
          .describe('Days of transaction history to scan (default 365).'),
        minOccurrences: z
          .number()
          .int()
          .min(2)
          .max(20)
          .optional()
          .describe('Minimum historical transactions per merchant (default 3).'),
        minAgreement: z
          .number()
          .min(0.7)
          .max(1)
          .optional()
          .describe('Minimum category unanimity ratio 0.7-1.0 (default 0.9).'),
        maxProposals: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Maximum rules to propose (default 20).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({
      lookbackDays = 365,
      minOccurrences = 3,
      minAgreement = 0.9,
      maxProposals = 20,
    }) => {
      try {
        const range = defaultDateRangeDays(lookbackDays);
        const [{ ctx }, rules, txns] = await Promise.all([
          loadMetadata(deps.client),
          deps.client.getRules(),
          deps.client.getAllTransactions(range.startDate, range.endDate, false),
        ]);

        const proposals = proposeRulesFromHistory(txns, rules, ctx, deps.shield, {
          minOccurrences,
          minAgreement,
          maxProposals,
        });

        if (proposals.length === 0) {
          return jsonToolResult({
            status: 'none_found',
            message: 'All consistent recurring merchants in the lookback window already have matching rules.',
            lookbackDays,
          });
        }

        const payload: CategorizeApplyPayload = {
          updates: [],
          rulesToCreate: proposals,
        };
        const issued = deps.confirmStore.create('categorize_apply', payload);

        return jsonToolResult({
          status: 'preview',
          lookbackDays,
          proposedRuleCount: proposals.length,
          proposedRules: proposals.map((p) => ({
            stage: p.stage,
            condition: `${p.matchField} ${p.matchOp} "${p.matchValue}"`,
            setCategory: p.categoryName,
            supportingTransactions: p.supportingTransactionCount,
          })),
          confirmToken: issued.token,
          expiresAt: issued.expiresAt,
          nextStep:
            'Present proposed rules to the user. To create all of them, call categorize_apply with confirmToken, or use rule_create for individual rules.',
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  );
}
