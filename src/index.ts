#!/usr/bin/env node
import './utils/install-stdout-guard.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ActualApiClient } from './actual/client.js';
import { loadConfig } from './config.js';
import { createMcpServer } from './server.js';
import { logStderr } from './utils/stdout-guard.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const client = new ActualApiClient(config);
  const { server } = createMcpServer({ client, config });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  logStderr(
    'info',
    `actual-privacy-mcp started over stdio (privacy=${config.privacyMode}, readOnly=${config.readOnly})`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logStderr('info', `Received ${signal}, shutting down...`);
    try {
      await server.close();
      await client.shutdown();
    } catch (error) {
      logStderr('error', 'Error during shutdown:', error);
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  logStderr('error', 'Fatal error:', error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
