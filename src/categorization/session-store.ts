import { randomBytes } from 'node:crypto';
import type { MerchantStubGroup } from '../privacy/shield.js';
import type { LocalCategoryMatch } from './local-matcher.js';

export interface CategorizationSession {
  sessionId: string;
  createdAt: number;
  expiresAt: number;
  localMatches: LocalCategoryMatch[];
  stubGroupsById: Map<string, MerchantStubGroup>;
  excludedCounts: Record<string, number>;
}

/**
 * Ephemeral in-memory session store linking opaque merchant stub IDs (M-001...)
 * back to real Actual Budget transactions without ever sending raw IDs or PII to the LLM.
 */
export class CategorizationSessionStore {
  private readonly sessions = new Map<string, CategorizationSession>();
  private readonly defaultTtlMs: number;
  private readonly nowFn: () => number;

  constructor(defaultTtlMs = 15 * 60 * 1000, nowFn: () => number = () => Date.now()) {
    this.defaultTtlMs = defaultTtlMs;
    this.nowFn = nowFn;
  }

  create(params: {
    localMatches: LocalCategoryMatch[];
    stubGroups: MerchantStubGroup[];
    excludedCounts: Record<string, number>;
  }): CategorizationSession {
    this.pruneExpired();

    const sessionId = `cat_${randomBytes(12).toString('base64url')}`;
    const now = this.nowFn();
    const session: CategorizationSession = {
      sessionId,
      createdAt: now,
      expiresAt: now + this.defaultTtlMs,
      localMatches: params.localMatches,
      stubGroupsById: new Map(params.stubGroups.map((g) => [g.stub.stubId, g])),
      excludedCounts: params.excludedCounts,
    };

    this.sessions.set(sessionId, session);
    return session;
  }

  get(sessionId: string): CategorizationSession {
    this.pruneExpired();

    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(
        `Categorization session "${sessionId}" not found or expired. Run categorize_prepare again.`,
      );
    }
    if (this.nowFn() > session.expiresAt) {
      this.sessions.delete(sessionId);
      throw new Error(
        `Categorization session "${sessionId}" has expired. Run categorize_prepare again.`,
      );
    }
    return session;
  }

  delete(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private pruneExpired(): void {
    const now = this.nowFn();
    for (const [id, session] of this.sessions) {
      if (now > session.expiresAt) {
        this.sessions.delete(id);
      }
    }
  }
}
