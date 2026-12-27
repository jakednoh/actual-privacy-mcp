import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  ActualAccount,
  ActualCategory,
  ActualCategoryGroup,
  ActualPayee,
  IActualClient,
} from '../actual/types.js';
import type { CategorizationSessionStore } from '../categorization/session-store.js';
import type { AppConfig } from '../config.js';
import type { DuplicateSessionStore } from '../duplicates/detector.js';
import { buildLookupContext, type LookupContext, type PrivacyShield } from '../privacy/shield.js';
import type { ConfirmationStore } from '../safety/confirm-store.js';
import type { BankSyncLock } from '../safety/sync-lock.js';
import type { TransactionSessionStore } from '../transactions/session-store.js';

export interface ServerDeps {
  client: IActualClient;
  config: AppConfig;
  shield: PrivacyShield;
  confirmStore: ConfirmationStore;
  sessionStore: CategorizationSessionStore;
  duplicateStore: DuplicateSessionStore;
  transactionStore: TransactionSessionStore;
  bankSyncLock: BankSyncLock;
}

export interface LoadedMetadata {
  accounts: ActualAccount[];
  categories: ActualCategory[];
  categoryGroups: ActualCategoryGroup[];
  payees: ActualPayee[];
  ctx: LookupContext;
}

export async function loadMetadata(client: IActualClient): Promise<LoadedMetadata> {
  const [accounts, categoryGroups, payees] = await Promise.all([
    client.getAccounts(),
    client.getCategoryGroups(),
    client.getPayees(),
  ]);

  const categories: ActualCategory[] = categoryGroups.flatMap((g) => g.categories);
  const ctx = buildLookupContext(accounts, categories, payees);

  return { accounts, categories, categoryGroups, payees, ctx };
}

export function jsonToolResult(data: unknown): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function errorToolResult(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  };
}
