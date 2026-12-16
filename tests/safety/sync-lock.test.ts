import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BankSyncLock,
  SyncCooldownError,
  SyncLockBusyError,
} from '../../src/safety/sync-lock.js';

describe('BankSyncLock', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'actual-privacy-mcp-lock-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('prevents concurrent bank syncs in-process and across lock instances', async () => {
    const lockA = new BankSyncLock({ lockDir: tempDir });
    const lockB = new BankSyncLock({ lockDir: tempDir });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstRun = lockA.runExclusive(
      async () => {
        await firstGate;
        return 'ok';
      },
      { minIntervalSeconds: 0 },
    );

    // Wait briefly so lockA creates the lockfile
    await new Promise((r) => setTimeout(r, 25));

    // Same-process call rejected
    await expect(
      lockA.runExclusive(async () => 'dup', { minIntervalSeconds: 0 }),
    ).rejects.toBeInstanceOf(SyncLockBusyError);

    // Cross-process / separate instance call rejected by atomic lockfile
    await expect(
      lockB.runExclusive(async () => 'dup', { minIntervalSeconds: 0 }),
    ).rejects.toBeInstanceOf(SyncLockBusyError);

    releaseFirst();
    await expect(firstRun).resolves.toBe('ok');
  });

  it('enforces cooldown between syncs and allows force override', async () => {
    let now = 1_700_000_000_000;
    const lock = new BankSyncLock({ lockDir: tempDir, nowFn: () => now });

    await lock.runExclusive(async () => 'first', { minIntervalSeconds: 60 });

    now += 10_000; // only 10s later
    await expect(
      lock.runExclusive(async () => 'second', { minIntervalSeconds: 60 }),
    ).rejects.toBeInstanceOf(SyncCooldownError);

    // force=true bypasses cooldown
    await expect(
      lock.runExclusive(async () => 'forced', { minIntervalSeconds: 60, force: true }),
    ).resolves.toBe('forced');
  });

  it('recovers automatically from a stale lockfile', async () => {
    const lockPath = join(tempDir, '.bank-sync.lock');
    await writeFile(lockPath, JSON.stringify({ pid: 999999 }), 'utf8');
    const staleDate = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(lockPath, staleDate, staleDate);

    const lock = new BankSyncLock({ lockDir: tempDir, staleLockMs: 60_000 });
    await expect(
      lock.runExclusive(async () => 'recovered', { minIntervalSeconds: 0 }),
    ).resolves.toBe('recovered');
  });
});
