import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const rootDir = path.resolve(import.meta.dirname, '..');
const srcPluginDir = path.join(rootDir, 'plugin');
const mcpEntry = path.join(rootDir, 'dist', 'bridge', 'index.js');
const dstPluginDir = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'antigravity-in-chrome'
);

if (!fs.existsSync(mcpEntry)) {
  console.error(`Missing built MCP bridge entrypoint at: ${mcpEntry}`);
  console.error('Run "pnpm run build" first.');
  process.exit(1);
}

fs.mkdirSync(dstPluginDir, { recursive: true });
fs.cpSync(srcPluginDir, dstPluginDir, { recursive: true });

const nodeCommand =
  ['/opt/homebrew/bin/node', '/usr/local/bin/node'].find((p) => fs.existsSync(p)) ||
  process.execPath;

const mcpConfig = {
  mcpServers: {
    chrome: {
      command: nodeCommand,
      args: [mcpEntry]
    }
  }
};

const mcpConfigPath = path.join(dstPluginDir, 'mcp_config.json');
fs.writeFileSync(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8');

console.log(`Installed Antigravity plugin to: ${dstPluginDir}`);
console.log(`Configured MCP server:`);
console.log(`  command: ${nodeCommand}`);
console.log(`  args:    [${mcpEntry}]`);
