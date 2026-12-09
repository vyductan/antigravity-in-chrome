import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const rootDir = path.resolve(import.meta.dirname, '..');
const srcExtDir = path.join(rootDir, 'src', 'extension');
const publicDir = path.join(rootDir, 'public');
const outDir = path.join(rootDir, 'dist', 'extension');
const secretFile = path.join(outDir, 'local-secret.json');

// Preserve local-secret.json across rebuilds if it already exists
let preservedSecret = null;
if (fs.existsSync(secretFile)) {
  preservedSecret = fs.readFileSync(secretFile);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
fs.cpSync(publicDir, outDir, { recursive: true });

if (preservedSecret !== null) {
  fs.writeFileSync(secretFile, preservedSecret, { mode: 0o600 });
}

await Promise.all([
  build({
    entryPoints: [path.join(srcExtDir, 'background.ts')],
    outfile: path.join(outDir, 'background.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome120',
    sourcemap: false,
    logLevel: 'info'
  }),
  build({
    entryPoints: [path.join(srcExtDir, 'overlay.ts')],
    outfile: path.join(outDir, 'overlay.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    sourcemap: false,
    logLevel: 'info'
  }),
  build({
    entryPoints: [path.join(srcExtDir, 'sidepanel.ts')],
    outfile: path.join(outDir, 'sidepanel', 'sidepanel.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    sourcemap: false,
    logLevel: 'info'
  }),
  build({
    entryPoints: [path.join(srcExtDir, 'offscreen.ts')],
    outfile: path.join(outDir, 'offscreen', 'offscreen.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    sourcemap: false,
    logLevel: 'info'
  })
]);

console.log(`Built extension into ${outDir}`);
