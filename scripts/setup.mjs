import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve(import.meta.dirname, '..');
const bridgeConfigPath = path.join(rootDir, 'dist', 'bridge', 'config.js');
const extDistDir = path.join(rootDir, 'dist', 'extension');

if (!fs.existsSync(bridgeConfigPath)) {
  console.error(`Missing built bridge config module at ${bridgeConfigPath}`);
  console.error('Run "pnpm run build" first.');
  process.exit(1);
}

const { loadOrCreateBridgeConfig, syncExtensionSecretFile } = await import(bridgeConfigPath);
const config = loadOrCreateBridgeConfig();
const secretFilePath = syncExtensionSecretFile(config, path.join(extDistDir, 'local-secret.json'));

console.log('Antigravity in Chrome setup complete:');
console.log(`- Bridge config (0600): ${config.configPath}`);
console.log(`- Bridge endpoint:      http://${config.host}:${config.port}`);
console.log(`- Upload staging dir:   ${config.uploadsDir}`);
if (secretFilePath) {
  console.log(`- Extension secret:     ${secretFilePath}`);
} else {
  console.log(
    '- Note: dist/extension/ not found; run "pnpm run build" then "pnpm run setup" again.'
  );
}
console.log('');
console.log('Next step in Google Chrome:');
console.log('1. Open chrome://extensions and enable Developer mode');
console.log(`2. Click "Load unpacked" and select: ${extDistDir}`);
