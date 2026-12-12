import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const rootDir = path.resolve(import.meta.dirname, '..');

const VIETNAMESE_RX =
  /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđÀÁẢÃẠĂẮẰẲẴẶÂẤẦẨẪẬÈÉẺẼẸÊẾỀỂỄỆÌÍỈĨỊÒÓỎÕỌÔỐỒỔỖỘƠỚỜỞỠỢÙÚỦŨỤƯỨỪỬỮỰỲÝỶỸỴĐ]/u;

function walkFiles(targetPath) {
  const full = path.join(rootDir, targetPath);
  if (!fs.existsSync(full)) return [];
  const stat = fs.statSync(full);
  if (stat.isFile()) return [full];
  const results = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (entry.name.startsWith('.DS_Store')) continue;
    const childRel = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(childRel));
    } else if (entry.isFile()) {
      results.push(path.join(rootDir, childRel));
    }
  }
  return results;
}

function checkEnglishOnly() {
  const textExt = new Set(['.ts', '.mjs', '.js', '.json', '.md', '.html', '.css', '.yml', '.yaml']);
  const targets = [
    'README.md',
    'AGENTS.md',
    'CODING_STANDARDS.md',
    'plugin',
    'public',
    'src',
    'test'
  ];

  for (const target of targets) {
    for (const filePath of walkFiles(target)) {
      if (!textExt.has(path.extname(filePath).toLowerCase())) continue;
      const content = fs.readFileSync(filePath, 'utf8');
      const match = content.match(VIETNAMESE_RX);
      assert.equal(
        match,
        null,
        `Non-English Vietnamese character "${match?.[0]}" found in ${path.relative(rootDir, filePath)}`
      );
    }
  }
}

function checkMv3Security() {
  const manifestPath = path.join(rootDir, 'public', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(
    'web_accessible_resources' in manifest,
    false,
    'public/manifest.json must not declare web_accessible_resources'
  );
  const csp = manifest.content_security_policy?.extension_pages || '';
  assert.ok(
    csp.includes("script-src 'self'") && csp.includes("object-src 'self'"),
    `public/manifest.json CSP must enforce script-src 'self' and object-src 'self' (got: "${csp}")`
  );

  for (const htmlFile of walkFiles('public').filter((p) => p.endsWith('.html'))) {
    const html = fs.readFileSync(htmlFile, 'utf8');
    const rel = path.relative(rootDir, htmlFile);
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, `Inline event handler found in ${rel}`);
    for (const scriptMatch of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = scriptMatch[1] || '';
      const body = (scriptMatch[2] || '').trim();
      assert.ok(
        /\bsrc\s*=/i.test(attrs) && body.length === 0,
        `Inline <script> body found in ${rel}`
      );
    }
  }

  for (const tsFile of walkFiles('src/extension').filter((p) => p.endsWith('.ts'))) {
    const code = fs.readFileSync(tsFile, 'utf8');
    const rel = path.relative(rootDir, tsFile);
    assert.equal(/\beval\s*\(/.test(code), false, `eval() call found in ${rel}`);
  }
}

function checkMcpKeySync() {
  const templatePath = path.join(rootDir, 'plugin', 'mcp_config.json');
  const installerPath = path.join(rootDir, 'scripts', 'install-plugin.mjs');

  const template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
  const templateKeys = Object.keys(template.mcpServers || {});
  assert.equal(
    templateKeys.length,
    1,
    'plugin/mcp_config.json must define exactly one mcpServers key'
  );

  const installerSrc = fs.readFileSync(installerPath, 'utf8');
  const installerMatch = installerSrc.match(/mcpServers:\s*\{\s*['"]?([a-zA-Z0-9_-]+)['"]?\s*:/);
  assert.ok(installerMatch, 'Could not locate mcpServers key in scripts/install-plugin.mjs');

  assert.equal(
    templateKeys[0],
    installerMatch[1],
    `MCP server key mismatch: plugin/mcp_config.json has "${templateKeys[0]}" while scripts/install-plugin.mjs writes "${installerMatch[1]}"`
  );
  return templateKeys[0];
}

function checkOverlayAutoplayGuard() {
  const overlayPath = path.join(rootDir, 'src', 'extension', 'overlay.ts');
  const overlaySrc = fs.readFileSync(overlayPath, 'utf8');
  if (!overlaySrc.includes('AudioContext')) return;

  assert.ok(
    overlaySrc.includes('canStartAudioKeepAlive'),
    'src/extension/overlay.ts must gate AudioContext with canStartAudioKeepAlive'
  );
  assert.ok(
    overlaySrc.includes('navigator.userActivation'),
    'src/extension/overlay.ts must check navigator.userActivation before AudioContext keep-alive'
  );

  const fnStart = overlaySrc.indexOf('startKeepAlive(');
  assert.ok(fnStart >= 0, 'Could not locate startKeepAlive() in src/extension/overlay.ts');
  const fnBody = overlaySrc.slice(fnStart);
  const gateIdx = fnBody.indexOf('canStartAudioKeepAlive');
  const newCtxMatch = fnBody.match(/\bnew\s+(?:Ctx|AudioContext)\b/);
  assert.ok(
    gateIdx >= 0 && newCtxMatch && newCtxMatch.index !== undefined && gateIdx < newCtxMatch.index,
    'startKeepAlive() must check canStartAudioKeepAlive before instantiating AudioContext'
  );
}

function checkGitignoreHygiene() {
  const gitignorePath = path.join(rootDir, '.gitignore');
  const lines = fs
    .readFileSync(gitignorePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim());
  assert.ok(lines.includes('dist/'), '.gitignore must ignore dist/');
  assert.ok(lines.includes('local-secret.json'), '.gitignore must ignore local-secret.json');
}

async function checkMcpToolsSmoke(serverKey) {
  const bridgeEntry = path.join(rootDir, 'dist', 'bridge', 'index.js');
  assert.ok(fs.existsSync(bridgeEntry), 'Missing dist/bridge/index.js; run pnpm run build first');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-invariants-mcp-'));
  const proc = spawn(process.execPath, [bridgeEntry], {
    env: { ...process.env, AGY_CHROME_CONFIG_DIR: tmpDir, AGY_CHROME_PORT: '0' },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  try {
    const toolsResult = await new Promise((resolve, reject) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      const timer = setTimeout(() => {
        reject(new Error(`MCP tools/list timed out. stderr=${stderrBuf}`));
      }, 6000);

      proc.stderr.on('data', (d) => {
        stderrBuf += d.toString('utf8');
      });

      proc.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        for (const line of stdoutBuf.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const msg = JSON.parse(trimmed);
            if (msg.id === 2) {
              clearTimeout(timer);
              resolve(msg.result);
              return;
            }
          } catch {
            // partial JSON line
          }
        }
      });

      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`MCP process exited early with code ${code}: ${stderrBuf}`));
      });

      proc.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'invariants-check', version: '1.0.0' }
          }
        })}\n`
      );
      proc.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
      );
      proc.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`
      );
    });

    const tools = Array.isArray(toolsResult?.tools) ? toolsResult.tools : [];
    assert.ok(tools.length >= 25, `Expected at least 25 browser_* tools, got ${tools.length}`);

    for (const tool of tools) {
      assert.ok(
        tool.name.startsWith('browser_'),
        `Unexpected MCP tool name "${tool.name}" (expected browser_* prefix)`
      );
      const qualified = `mcp_antigravity-in-chrome_${serverKey}_${tool.name}`;
      assert.ok(
        qualified.length <= 64,
        `Qualified MCP tool name exceeds 64 chars (${qualified.length}): ${qualified}`
      );
    }

    return tools.length;
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

checkEnglishOnly();
checkMv3Security();
checkOverlayAutoplayGuard();
checkGitignoreHygiene();
const serverKey = checkMcpKeySync();
const toolCount = await checkMcpToolsSmoke(serverKey);
console.log(
  `All invariants passed (English-only, MV3 CSP, autoplay-guard, gitignore, serverKey=${serverKey}, MCP tools=${toolCount}).`
);
