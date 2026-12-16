import { createHash, randomBytes } from 'node:crypto';
import type { AppConfig } from '../config.js';

export interface ConfirmationEntry<TPayload = unknown> {
  token: string;
  action: string;
  payloadHash: string;
  payload: TPayload;
  createdAt: number;
  expiresAt: number;
  used: boolean;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export function hashPayload(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

export function assertWriteAllowed(config: AppConfig, actionDescription: string): void {
  if (config.readOnly) {
    throw new Error(
      `Blocked "${actionDescription}": server is running in read-only mode (ACTUAL_READ_ONLY=true). ` +
        `Restart with ACTUAL_READ_ONLY=false or pass --enable-write to allow mutations.`,
    );
  }
}

/**
 * In-memory store for two-step dry-run confirmation tokens.
 * Tokens are single-use, short-lived, action-scoped, and cryptographically bound
 * to the SHA-256 hash of the exact previewed mutation payload.
 */
export class ConfirmationStore {
  private readonly entries = new Map<string, ConfirmationEntry>();
  private readonly defaultTtlMs: number;
  private readonly nowFn: () => number;

  constructor(defaultTtlMs = 10 * 60 * 1000, nowFn: () => number = () => Date.now()) {
    this.defaultTtlMs = defaultTtlMs;
    this.nowFn = nowFn;
  }

  create<TPayload>(
    action: string,
    payload: TPayload,
    ttlMs: number = this.defaultTtlMs,
  ): { token: string; expiresAt: string; payloadHash: string } {
    this.pruneExpired();

    const token = `cfm_${randomBytes(18).toString('base64url')}`;
    const now = this.nowFn();
    const expiresAt = now + ttlMs;
    const payloadHash = hashPayload(payload);

    this.entries.set(token, {
      token,
      action,
      payloadHash,
      payload,
      createdAt: now,
      expiresAt,
      used: false,
    });

    return {
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      payloadHash,
    };
  }

  /**
   * Consumes a confirmation token. Optionally checks that the caller's provided
   * payload matches the exact payload previewed when the token was issued.
   */
  consume<TPayload>(
    token: string,
    expectedAction: string,
    verifyPayload?: TPayload,
  ): TPayload {
    this.pruneExpired();

    const entry = this.entries.get(token);
    if (!entry) {
      throw new Error(
        `Invalid or expired confirmation token "${token}". Run the preview step again to generate a fresh token.`,
      );
    }

    if (entry.used) {
      throw new Error(
        `Confirmation token "${token}" has already been used. Run the preview step again for new changes.`,
      );
    }

    if (this.nowFn() > entry.expiresAt) {
      this.entries.delete(token);
      throw new Error(
        `Confirmation token "${token}" has expired. Run the preview step again to generate a fresh token.`,
      );
    }

    if (entry.action !== expectedAction) {
      throw new Error(
        `Confirmation token "${token}" is scoped to action "${entry.action}", not "${expectedAction}".`,
      );
    }

    if (verifyPayload !== undefined) {
      const providedHash = hashPayload(verifyPayload);
      if (providedHash !== entry.payloadHash) {
        throw new Error(
          `Confirmation token "${token}" does not match the provided parameters. ` +
            `Re-run preview with the updated parameters to obtain a matching confirmation token.`,
        );
      }
    }

    entry.used = true;
    this.entries.delete(token);
    return entry.payload as TPayload;
  }

  private pruneExpired(): void {
    const now = this.nowFn();
    for (const [token, entry] of this.entries) {
      if (entry.used || now > entry.expiresAt) {
        this.entries.delete(token);
      }
    }
  }
}
