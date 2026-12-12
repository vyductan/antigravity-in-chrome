import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAntigravityChromeMcpServer } from '../../dist/bridge/mcp.js';

export async function createTestMcpClient(opts = {}) {
  const calls = [];
  const mockTransport = {
    async sendCommand(command, args = {}, timeoutMs, profileId) {
      calls.push({ command, args, timeoutMs, profileId });
      if (typeof opts.onCommand === 'function') {
        return opts.onCommand(command, args, timeoutMs, profileId);
      }
      return { tabId: 101, url: args.url, active: args.active };
    },
    async getState() {
      return { profiles: [], recentLogs: [] };
    },
    async setDefaultProfile() {
      return { profiles: [], recentLogs: [] };
    },
    async close() {}
  };

  const mockConfig = {
    host: '127.0.0.1',
    port: 41925,
    secret: 'test-secret',
    configDir: os.tmpdir(),
    configPath: path.join(os.tmpdir(), 'config.json'),
    uploadsDir: os.tmpdir(),
    allowedExtensionIds: [],
    extraUploadDirs: [],
    ...opts.config
  };

  const server = createAntigravityChromeMcpServer(mockTransport, mockConfig);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    server,
    calls,
    async close() {
      await client.close();
      await server.close();
    }
  };
}
