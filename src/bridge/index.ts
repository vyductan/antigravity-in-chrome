#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { signRequestHeaders } from '../shared/index.js';
import {
  loadOrCreateBridgeConfig,
  resetPinnedExtensionIds,
  rotateBridgeSecret
} from './config.js';
import { acquireBridgeTransport } from './hub.js';
import { createAntigravityChromeMcpServer } from './mcp.js';

async function checkHealth(): Promise<void> {
  const config = loadOrCreateBridgeConfig();
  const headers = await signRequestHeaders(config.secret, 'GET', '/health', '');
  const res = await fetch(`http://${config.host}:${config.port}/health`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(5000)
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`Health check failed (HTTP ${res.status}): ${text}`);
    process.exit(1);
  }
  process.stdout.write(`${text}\n`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.includes('--health')) {
    await checkHealth();
    return;
  }

  if (argv.includes('--rotate-token')) {
    const { config, syncedSecretPath } = rotateBridgeSecret();
    process.stdout.write(
      `${JSON.stringify(
        {
          rotated: true,
          configPath: config.configPath,
          syncedSecretPath
        },
        null,
        2
      )}\n`
    );
    return;
  }

  if (argv.includes('--reset-pin')) {
    const config = loadOrCreateBridgeConfig();
    resetPinnedExtensionIds(config);
    process.stdout.write(
      `${JSON.stringify({ resetPin: true, configPath: config.configPath }, null, 2)}\n`
    );
    return;
  }

  const config = loadOrCreateBridgeConfig();
  const transport = await acquireBridgeTransport(config);

  if (argv.includes('--daemon')) {
    console.error(
      `[antigravity-in-chrome] Hub daemon listening on ${config.host}:${config.port}`
    );
    const shutdown = async () => {
      await transport.close().catch(() => {});
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  const mcpServer = createAntigravityChromeMcpServer(transport, config);
  const stdio = new StdioServerTransport();
  await mcpServer.connect(stdio);
  console.error('[antigravity-in-chrome] MCP stdio server ready.');

  const shutdown = async () => {
    await mcpServer.close().catch(() => {});
    await transport.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[antigravity-in-chrome] Fatal error:', err);
  process.exit(1);
});
