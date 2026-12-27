import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

export type PrivacyMode = 'strict' | 'balanced' | 'full';

export interface AppConfig {
  serverUrl: string;
  password: string;
  syncId: string;
  encryptionPassword?: string;
  dataDir: string;
  privacyMode: PrivacyMode;
  readOnly: boolean;
  redactNotes: boolean;
  currencySymbol: string;
  sensitiveCategories: string[];
  sensitiveAccounts: string[];
  sensitivePatterns: RegExp[];
  redactedLocations: string[];
  incomePatterns: RegExp[];
  confirmTokenTtlMs: number;
  categorizeSessionTtlMs: number;
}

const PrivacyModeSchema = z.enum(['strict', 'balanced', 'full']);

function parseBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === '') {
    return defaultValue;
  }
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['false', '0', 'no', 'off'].includes(normalized)) {
    return false;
  }
  throw new Error(`Invalid boolean value: "${value}"`);
}

function parseCsv(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function compilePatterns(rawPatterns: string[], envVarName = 'ACTUAL_SENSITIVE_PATTERNS'): RegExp[] {
  return rawPatterns.map((pattern) => {
    try {
      return new RegExp(pattern, 'i');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid regex in ${envVarName} ("${pattern}"): ${message}`);
    }
  });
}

function parseCliFlags(argv: string[]): {
  privacyMode?: PrivacyMode;
  readOnly?: boolean;
} {
  const overrides: { privacyMode?: PrivacyMode; readOnly?: boolean } = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;

    if (arg === '--enable-write') {
      overrides.readOnly = false;
    } else if (arg === '--read-only') {
      overrides.readOnly = true;
    } else if (arg.startsWith('--privacy=')) {
      const value = arg.slice('--privacy='.length);
      overrides.privacyMode = PrivacyModeSchema.parse(value);
    } else if (arg === '--privacy' && argv[i + 1]) {
      overrides.privacyMode = PrivacyModeSchema.parse(argv[i + 1]);
      i += 1;
    }
  }

  return overrides;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): AppConfig {
  const cli = parseCliFlags(argv);

  const serverUrl = (env.ACTUAL_SERVER_URL ?? '').trim();
  const password = (env.ACTUAL_PASSWORD ?? '').trim();
  const syncId = (env.ACTUAL_SYNC_ID ?? '').trim();

  const missing: string[] = [];
  if (!serverUrl) missing.push('ACTUAL_SERVER_URL');
  if (!password) missing.push('ACTUAL_PASSWORD');
  if (!syncId) missing.push('ACTUAL_SYNC_ID');

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. See .env.example for setup details.`,
    );
  }

  try {
    new URL(serverUrl);
  } catch {
    throw new Error(`Invalid ACTUAL_SERVER_URL: "${serverUrl}"`);
  }

  const rawPrivacy = env.ACTUAL_PRIVACY_MODE?.trim().toLowerCase() || 'strict';
  const privacyMode = cli.privacyMode ?? PrivacyModeSchema.parse(rawPrivacy);
  const readOnly = cli.readOnly ?? parseBoolean(env.ACTUAL_READ_ONLY, true);
  const redactNotes =
    privacyMode === 'strict'
      ? true
      : privacyMode === 'full'
        ? false
        : parseBoolean(env.ACTUAL_REDACT_NOTES, true);

  const dataDir = env.ACTUAL_DATA_DIR?.trim() || join(homedir(), '.cache', 'actual-privacy-mcp');
  const encryptionPassword = env.ACTUAL_ENCRYPTION_PASSWORD?.trim() || undefined;
  const currencySymbol = env.ACTUAL_CURRENCY_SYMBOL?.trim() || '$';

  return {
    serverUrl,
    password,
    syncId,
    encryptionPassword,
    dataDir,
    privacyMode,
    readOnly,
    redactNotes,
    currencySymbol,
    sensitiveCategories: parseCsv(env.ACTUAL_SENSITIVE_CATEGORIES),
    sensitiveAccounts: parseCsv(env.ACTUAL_SENSITIVE_ACCOUNTS),
    sensitivePatterns: compilePatterns(
      parseCsv(env.ACTUAL_SENSITIVE_PATTERNS),
      'ACTUAL_SENSITIVE_PATTERNS',
    ),
    redactedLocations: parseCsv(env.ACTUAL_REDACTED_LOCATIONS),
    incomePatterns: compilePatterns(
      parseCsv(env.ACTUAL_INCOME_PATTERNS),
      'ACTUAL_INCOME_PATTERNS',
    ),
    confirmTokenTtlMs: 10 * 60 * 1000,
    categorizeSessionTtlMs: 15 * 60 * 1000,
  };
}
