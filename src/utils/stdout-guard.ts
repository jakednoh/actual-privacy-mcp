import { format } from 'node:util';

type ConsoleMethods = Pick<Console, 'log' | 'info' | 'debug' | 'warn'>;

let installed = false;
let originals: ConsoleMethods | null = null;

function writeStderr(level: string, args: unknown[]): void {
  const rendered = format(...args);
  process.stderr.write(`[actual-privacy-mcp:${level}] ${rendered}\n`);
}

/**
 * Redirects non-error console output to stderr so third-party libraries
 * (notably @actual-app/api) cannot corrupt the MCP JSON-RPC stdout stream.
 */
export function installStdoutGuard(): void {
  if (installed) {
    return;
  }
  originals = {
    log: console.log,
    info: console.info,
    debug: console.debug,
    warn: console.warn,
  };

  console.log = (...args: unknown[]) => writeStderr('info', args);
  console.info = (...args: unknown[]) => writeStderr('info', args);
  console.debug = (...args: unknown[]) => writeStderr('debug', args);
  console.warn = (...args: unknown[]) => writeStderr('warn', args);
  installed = true;
}

/** Restores original console methods (primarily for unit tests). */
export function restoreStdoutGuard(): void {
  if (!installed || !originals) {
    return;
  }
  console.log = originals.log;
  console.info = originals.info;
  console.debug = originals.debug;
  console.warn = originals.warn;
  originals = null;
  installed = false;
}

export function isStdoutGuardInstalled(): boolean {
  return installed;
}

export function logStderr(level: 'info' | 'warn' | 'error' | 'debug', message: string, ...args: unknown[]): void {
  writeStderr(level, [message, ...args]);
}
