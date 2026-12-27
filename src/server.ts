import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { IActualClient } from './actual/types.js';
import { CategorizationSessionStore } from './categorization/session-store.js';
import type { AppConfig } from './config.js';
import { DuplicateSessionStore } from './duplicates/detector.js';
import { PrivacyShield } from './privacy/shield.js';
import { registerPrompts } from './prompts/index.js';
import { ConfirmationStore } from './safety/confirm-store.js';
import { BankSyncLock } from './safety/sync-lock.js';
import { registerAnalyticsTools } from './tools/analytics.js';
import { registerBankSyncTools } from './tools/bank-sync.js';
import { registerBudgetTools } from './tools/budget.js';
import { registerCategorizeTools } from './tools/categorize.js';
import type { ServerDeps } from './tools/context.js';
import { registerDuplicateTools } from './tools/duplicates.js';
import { registerForecastTools } from './tools/forecast.js';
import { registerRuleTools } from './tools/rules.js';
import { registerTransactionTools } from './tools/transactions.js';
import { registerTransferTools } from './tools/transfers.js';
import { TransactionSessionStore } from './transactions/session-store.js';

export interface CreateServerOptions {
  client: IActualClient;
  config: AppConfig;
  confirmStore?: ConfirmationStore;
  sessionStore?: CategorizationSessionStore;
  duplicateStore?: DuplicateSessionStore;
  transactionStore?: TransactionSessionStore;
  bankSyncLock?: BankSyncLock;
}

/**
 * Creates a transport-agnostic Actual Budget MCP server instance.
 * Attach StdioServerTransport (or future Streamable HTTP transport) to `server`.
 */
export function createMcpServer(options: CreateServerOptions): {
  server: McpServer;
  deps: ServerDeps;
} {
  const shield = new PrivacyShield(options.config);
  const confirmStore =
    options.confirmStore ?? new ConfirmationStore(options.config.confirmTokenTtlMs);
  const sessionStore =
    options.sessionStore ??
    new CategorizationSessionStore(options.config.categorizeSessionTtlMs);
  const duplicateStore =
    options.duplicateStore ??
    new DuplicateSessionStore(options.config.categorizeSessionTtlMs);
  const transactionStore =
    options.transactionStore ??
    new TransactionSessionStore(options.config.categorizeSessionTtlMs);
  const bankSyncLock =
    options.bankSyncLock ?? new BankSyncLock({ lockDir: options.config.dataDir });

  const deps: ServerDeps = {
    client: options.client,
    config: options.config,
    shield,
    confirmStore,
    sessionStore,
    duplicateStore,
    transactionStore,
    bankSyncLock,
  };

  const server = new McpServer({
    name: 'actual-privacy-mcp',
    version: '0.2.0',
  });

  registerBudgetTools(server, deps);
  registerTransactionTools(server, deps);
  registerCategorizeTools(server, deps);
  registerRuleTools(server, deps);
  registerAnalyticsTools(server, deps);
  registerDuplicateTools(server, deps);
  registerTransferTools(server, deps);
  registerForecastTools(server, deps);
  registerBankSyncTools(server, deps);
  registerPrompts(server);

  return { server, deps };
}
