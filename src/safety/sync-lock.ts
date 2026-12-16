import { mkdir, open, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export class SyncLockBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncLockBusyError';
  }
}

export class SyncCooldownError extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super(
      `Bank sync ran recently; waiting ${retryAfterSeconds}s cooldown to prevent duplicate bank imports. Pass force=true to override.`,
    );
    this.name = 'SyncCooldownError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface BankSyncLockOptions {
  lockDir: string;
  staleLockMs?: number;
  nowFn?: () => number;
}

/**
 * In-process + cross-process atomic file lock for bank sync operations.
 * Prevents concurrent Akahu / SimpleFIN / GoCardless bank sync calls from inserting
 * duplicate transactions before CRDT state has synchronized.
 */
export class BankSyncLock {
  private readonly lockDir: string;
  private readonly lockFile: string;
  private readonly lastSyncFile: string;
  private readonly staleLockMs: number;
  private readonly nowFn: () => number;
  private inProcessActive = false;

  constructor(options: BankSyncLockOptions) {
    this.lockDir = options.lockDir;
    this.lockFile = join(options.lockDir, '.bank-sync.lock');
    this.lastSyncFile = join(options.lockDir, '.bank-sync.last');
    this.staleLockMs = options.staleLockMs ?? 5 * 60 * 1000;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  async runExclusive<T>(
    fn: () => Promise<T>,
    options: { minIntervalSeconds?: number; force?: boolean } = {},
  ): Promise<T> {
    const minIntervalSeconds = options.minIntervalSeconds ?? 30;
    const force = options.force ?? false;

    if (this.inProcessActive) {
      throw new SyncLockBusyError(
        'Another bank sync is already in progress in this server process. Wait for it to finish.',
      );
    }

    await mkdir(this.lockDir, { recursive: true });

    // Cooldown check against last completed sync timestamp
    if (!force && minIntervalSeconds > 0) {
      const lastCompletedAt = await this.readLastSyncTimestamp();
      if (lastCompletedAt !== null) {
        const elapsedMs = this.nowFn() - lastCompletedAt;
        const requiredMs = minIntervalSeconds * 1000;
        if (elapsedMs >= 0 && elapsedMs < requiredMs) {
          const retryAfterSeconds = Math.ceil((requiredMs - elapsedMs) / 1000);
          throw new SyncCooldownError(retryAfterSeconds);
        }
      }
    }

    // Acquire atomic cross-process lockfile ('wx' fails with EEXIST if locked)
    this.inProcessActive = true;
    await this.acquireFileLock();

    try {
      const result = await fn();
      await this.writeLastSyncTimestamp(this.nowFn());
      return result;
    } finally {
      await this.releaseFileLock();
      this.inProcessActive = false;
    }
  }

  private async acquireFileLock(): Promise<void> {
    const payload = JSON.stringify({
      pid: process.pid,
      acquiredAt: new Date(this.nowFn()).toISOString(),
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(this.lockFile, 'wx');
        try {
          await handle.writeFile(payload, 'utf8');
        } finally {
          await handle.close();
        }
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          throw error;
        }

        // Check if existing lockfile is stale
        const isStale = await this.isLockFileStale();
        if (isStale && attempt === 0) {
          await unlink(this.lockFile).catch(() => undefined);
          continue;
        }

        throw new SyncLockBusyError(
          `Another bank sync process holds "${this.lockFile}". Wait for it to finish to prevent duplicate bank imports.`,
        );
      }
    }
  }

  private async isLockFileStale(): Promise<boolean> {
    try {
      const info = await stat(this.lockFile);
      return this.nowFn() - info.mtimeMs > this.staleLockMs;
    } catch {
      return false;
    }
  }

  private async releaseFileLock(): Promise<void> {
    await unlink(this.lockFile).catch(() => undefined);
  }

  private async readLastSyncTimestamp(): Promise<number | null> {
    try {
      const raw = (await readFile(this.lastSyncFile, 'utf8')).trim();
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async writeLastSyncTimestamp(ts: number): Promise<void> {
    await writeFile(this.lastSyncFile, String(ts), 'utf8').catch(() => undefined);
  }
}
