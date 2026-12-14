import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildAuthCanonical,
  buildCompactAxSnapshot,
  canStartAudioKeepAlive,
  computeCursorTrajectory,
  formatGroupTitleWithStatus,
  hmacSha256Hex,
  isExtensionDiagnosticSource,
  isSameNavigationUrl,
  matchesRequestPrefix,
  pickSessionGroupColor,
  prescreenUrl,
  resolveSnapshotBoundsScale,
  resolveWindowSize,
  sanitizeGroupTitle,
  scrubSensitiveUrl,
  sha256Hex,
  signRequestHeaders,
  timingSafeEqualHex,
  verifyTimestampWindow
} from '../dist/shared/index.js';
import { loadOrCreateBridgeConfig, validateUploadFiles } from '../dist/bridge/config.js';
import {
  formatListTabsResult,
  formatSnapshotResult,
  formatStatusResult
} from '../dist/bridge/mcp.js';

test('HMAC signing, verification, tamper rejection, and timestamp expiry', async () => {
  const secret = 'test-secret-key-0123456789abcdef';
  const headers = await signRequestHeaders(secret, 'GET', '/health', '');

  assert.ok(verifyTimestampWindow(headers['x-agy-ts']));
  const bodyHash = await sha256Hex('');
  const canonical = buildAuthCanonical({
    method: 'GET',
    path: '/health',
    ts: headers['x-agy-ts'],
    nonce: headers['x-agy-nonce'],
    bodyHash
  });
  const expected = await hmacSha256Hex(secret, canonical);
  assert.equal(timingSafeEqualHex(headers['x-agy-sig'], expected), true);

  // Tampered path fails
  const tamperedCanonical = buildAuthCanonical({
    method: 'GET',
    path: '/state',
    ts: headers['x-agy-ts'],
    nonce: headers['x-agy-nonce'],
    bodyHash
  });
  const tamperedExpected = await hmacSha256Hex(secret, tamperedCanonical);
  assert.equal(timingSafeEqualHex(headers['x-agy-sig'], tamperedExpected), false);

  // Expired timestamp (>30s) fails
  const expiredTs = String(Date.now() - 35_000);
  assert.equal(verifyTimestampWindow(expiredTs, 30_000), false);
});

test('prescreenUrl blocks dangerous schemes, metadata IPs, blocklist, and allows localhost/web', () => {
  const blockedUrls = [
    'chrome://settings',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'http://169.254.169.254/latest/meta-data/',
    'http://2852039166/latest/meta-data/',
    'http://0xa9fea9fe/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'https://checkout.stripe.com/c/pay/cs_test',
    'http://127.0.0.1:41925/health'
  ];

  for (const url of blockedUrls) {
    const res = prescreenUrl(url);
    assert.equal(res.allowed, false, `Expected blocked URL: ${url}`);
  }

  const allowedUrls = [
    'http://localhost:3000/todo',
    'http://127.0.0.1:3000/dashboard',
    'https://github.com/example'
  ];

  for (const url of allowedUrls) {
    const res = prescreenUrl(url);
    assert.equal(res.allowed, true, `Expected allowed URL: ${url} (${res.reason || ''})`);
  }
});

test('scrubSensitiveUrl redacts secrets and preserves benign query params', () => {
  const raw = 'https://example.com/callback?tab=tasks&token=secret123&access_token=abc&api_key=xyz';
  const scrubbed = scrubSensitiveUrl(raw);
  const parsed = new URL(scrubbed);
  assert.equal(parsed.searchParams.get('tab'), 'tasks');
  assert.equal(parsed.searchParams.get('token'), '[REDACTED]');
  assert.equal(parsed.searchParams.get('access_token'), '[REDACTED]');
  assert.equal(parsed.searchParams.get('api_key'), '[REDACTED]');
});

test('validateUploadFiles enforces staging dir confinement and blocks symlinks & sensitive paths', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-chrome-upload-test-'));
  const prevEnv = process.env.AGY_CHROME_CONFIG_DIR;
  process.env.AGY_CHROME_CONFIG_DIR = path.join(tmpRoot, 'cfg');

  try {
    const config = loadOrCreateBridgeConfig();
    const safeFile = path.join(config.uploadsDir, 'demo.txt');
    fs.writeFileSync(safeFile, 'hello', 'utf8');

    const outsideFile = path.join(tmpRoot, 'outside.txt');
    fs.writeFileSync(outsideFile, 'secret', 'utf8');

    const escapingSymlink = path.join(config.uploadsDir, 'escape.txt');
    fs.symlinkSync(outsideFile, escapingSymlink);

    const dotenvFile = path.join(config.uploadsDir, '.env');
    fs.writeFileSync(dotenvFile, 'KEY=1', 'utf8');

    const okResult = validateUploadFiles([safeFile], config);
    assert.equal(okResult.length, 1);
    assert.equal(okResult[0], fs.realpathSync(safeFile));

    assert.throws(() => validateUploadFiles([outsideFile], config), /staging directory/);
    assert.throws(() => validateUploadFiles([escapingSymlink], config), /staging directory/);
    assert.throws(() => validateUploadFiles([dotenvFile], config), /sensitive/);
    assert.throws(
      () => validateUploadFiles([path.join(os.homedir(), '.ssh', 'id_rsa')], config),
      /sensitive/
    );
  } finally {
    if (prevEnv === undefined) delete process.env.AGY_CHROME_CONFIG_DIR;
    else process.env.AGY_CHROME_CONFIG_DIR = prevEnv;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('buildCompactAxSnapshot generates refs, redacts passwords, and honors interactiveOnly & maxNodes', () => {
  const nodes = [
    {
      nodeId: '1',
      role: { value: 'RootWebArea' },
      childIds: ['2', '3', '4', '5']
    },
    {
      nodeId: '2',
      role: { value: 'heading' },
      name: { value: 'Sign In' },
      backendDOMNodeId: 10
    },
    {
      nodeId: '3',
      role: { value: 'textbox' },
      name: { value: 'Email' },
      value: { value: 'user@example.com' },
      backendDOMNodeId: 11
    },
    {
      nodeId: '4',
      role: { value: 'textbox' },
      name: { value: 'Password' },
      value: { value: 'super-secret-pw' },
      backendDOMNodeId: 12
    },
    {
      nodeId: '5',
      role: { value: 'button' },
      name: { value: 'Submit' },
      childIds: ['6'],
      backendDOMNodeId: 13
    },
    {
      nodeId: '6',
      role: { value: 'StaticText' },
      name: { value: 'Submit' }
    }
  ];

  const rects = new Map([
    [10, { x: 20, y: 20, width: 200, height: 30 }],
    [11, { x: 20, y: 70, width: 200, height: 32 }],
    [12, { x: 20, y: 120, width: 200, height: 32 }],
    [13, { x: 20, y: 170, width: 100, height: 36 }]
  ]);

  const snap = buildCompactAxSnapshot({
    url: 'https://app.example.com/login?token=abc',
    title: 'Login',
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    nodes,
    rectsByBackendId: rects,
    passwordBackendIds: new Set([12])
  });

  assert.equal(snap.url, 'https://app.example.com/login?token=%5BREDACTED%5D');
  assert.equal(snap.elements.length, 4); // StaticText duplicate skipped
  assert.equal(snap.elements[0].ref, 'e1');
  assert.equal(snap.elements[2].value, '[REDACTED]');
  assert.ok(snap.elements[2].states.includes('protected'));

  const interactiveSnap = buildCompactAxSnapshot({
    url: 'https://app.example.com/login',
    title: 'Login',
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    nodes,
    interactiveOnly: true,
    maxNodes: 2
  });

  assert.equal(interactiveSnap.elements.length, 2);
  assert.equal(interactiveSnap.truncated, true);
  assert.equal(interactiveSnap.elements[0].role, 'textbox');
});

test('group title sanitization, status prefixes, color cycling, and curved cursor trajectory', () => {
  assert.equal(sanitizeGroupTitle(undefined), 'Antigravity');
  assert.equal(sanitizeGroupTitle('   ⌛   🔔  ✅   '), 'Antigravity');
  assert.equal(sanitizeGroupTitle('⌛  Checkout   Fix '), 'Checkout Fix');
  const clamped = sanitizeGroupTitle('Very Long Session Group Title Exceeding Limit');
  assert.ok(clamped.length <= 28 && clamped.endsWith('…'));

  assert.equal(formatGroupTitleWithStatus('Checkout', 'idle'), 'Checkout');
  assert.equal(formatGroupTitleWithStatus('Checkout', 'working'), '⌛ Checkout');
  assert.equal(formatGroupTitleWithStatus('⌛ Checkout', 'waiting_human'), '🔔 Checkout');
  assert.equal(formatGroupTitleWithStatus('Checkout', 'finished'), '✅ Checkout');

  assert.equal(pickSessionGroupColor('blue', []), 'blue');
  assert.equal(pickSessionGroupColor('blue', ['blue']), 'cyan');
  assert.equal(
    pickSessionGroupColor('blue', [
      'blue',
      'cyan',
      'purple',
      'green',
      'orange',
      'pink',
      'yellow',
      'red',
      'grey'
    ]),
    'blue'
  );

  const reduced = computeCursorTrajectory(
    { x: 10, y: 10 },
    { x: 400, y: 300 },
    { reducedMotion: true }
  );
  assert.equal(reduced.durationMs, 0);
  assert.deepEqual(reduced.points, [{ x: 400, y: 300 }]);

  const tiny = computeCursorTrajectory({ x: 50, y: 50 }, { x: 50.2, y: 50.1 });
  assert.equal(tiny.durationMs, 0);

  const shortMove = computeCursorTrajectory({ x: 100, y: 100 }, { x: 130, y: 120 });
  assert.ok(shortMove.durationMs >= 140 && shortMove.durationMs <= 380);
  assert.deepEqual(shortMove.points[0], { x: 100, y: 100 });
  assert.deepEqual(shortMove.points[shortMove.points.length - 1], { x: 130, y: 120 });
  assert.equal(shortMove.anglesDeg[0], 0);
  assert.equal(shortMove.anglesDeg[shortMove.anglesDeg.length - 1], 0);

  const longMove = computeCursorTrajectory({ x: 20, y: 40 }, { x: 920, y: 640 });
  assert.ok(longMove.durationMs >= 140 && longMove.durationMs <= 380);
  assert.ok(longMove.durationMs > shortMove.durationMs);
  assert.deepEqual(longMove.points[0], { x: 20, y: 40 });
  assert.deepEqual(longMove.points[longMove.points.length - 1], { x: 920, y: 640 });
  assert.ok(longMove.anglesDeg.every((deg) => Math.abs(deg) <= 9));

  assert.deepEqual(resolveWindowSize({ preset: 'mobile' }), { width: 390, height: 844 });
  assert.deepEqual(resolveWindowSize({ preset: 'tablet' }), { width: 820, height: 1180 });
  assert.deepEqual(resolveWindowSize({ preset: 'desktop', width: 1600 }), {
    width: 1600,
    height: 900
  });
  assert.deepEqual(resolveWindowSize({ width: 100, height: 9999 }), { width: 320, height: 2400 });
  assert.throws(() => resolveWindowSize({}), /Provide a preset/);

  assert.equal(canStartAudioKeepAlive(undefined), false);
  assert.equal(canStartAudioKeepAlive(null), false);
  assert.equal(canStartAudioKeepAlive({ hasBeenActive: false }), false);
  assert.equal(canStartAudioKeepAlive({ hasBeenActive: true }), true);
});

test('formatSnapshotResult and formatStatusResult trim MCP payloads and tool names stay within 64 chars', () => {
  const rawSnap = {
    url: 'http://localhost:8888/tools/deals',
    title: 'AI Deals',
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    elements: [{ ref: 'e1' }, { ref: 'e2' }],
    textTree: '[e1] button "Scan"',
    truncated: false
  };

  const compact = formatSnapshotResult(rawSnap);
  assert.equal('elements' in compact, false);
  assert.equal(compact.elementCount, 2);
  assert.equal(compact.textTree, '[e1] button "Scan"');

  const full = formatSnapshotResult(rawSnap, true);
  assert.equal(full.elements.length, 2);

  const logs = Array.from({ length: 30 }, (_, idx) => ({ id: String(idx), message: `log-${idx}` }));
  const status = formatStatusResult({ extensionConnected: true, recentLogs: logs }, '/tmp/uploads');
  assert.equal(status.totalRecentLogs, 30);
  assert.equal(status.recentLogs.length, 15);
  assert.equal(status.recentLogs[0].id, '15');

  const mcpSource = fs.readFileSync(
    path.join(import.meta.dirname, '..', 'src', 'bridge', 'mcp.ts'),
    'utf8'
  );
  const toolNames = [...mcpSource.matchAll(/server\.tool\(\s*'([^']+)'/g)].map((m) => m[1]);
  assert.ok(toolNames.length >= 20);
  for (const name of toolNames) {
    const fullToolName = `mcp_antigravity-in-chrome_chrome_${name}`;
    assert.match(
      fullToolName,
      /^[a-zA-Z0-9_-]{1,64}$/,
      `Tool name exceeds 64 chars: ${fullToolName}`
    );
  }
});

test('resolveSnapshotBoundsScale, snapshot scoping/filtering, matchesRequestPrefix, and formatListTabsResult', () => {
  // DPR normalization
  assert.equal(
    resolveSnapshotBoundsScale({
      devicePixelRatio: 2,
      cssContentWidth: 1280,
      rootBoundWidth: 2560
    }),
    2
  );
  assert.equal(
    resolveSnapshotBoundsScale({
      devicePixelRatio: 2,
      cssContentWidth: 1280,
      rootBoundWidth: 1280
    }),
    1
  );
  assert.equal(
    resolveSnapshotBoundsScale({
      devicePixelRatio: 1,
      cssContentWidth: 1280,
      rootBoundWidth: 1280
    }),
    1
  );
  assert.equal(resolveSnapshotBoundsScale({ devicePixelRatio: 2 }), 2);

  // Scoped snapshot via allowedBackendNodeIds, inViewportOnly, and textFilter
  const nodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '5'] },
    {
      nodeId: '2',
      role: { value: 'dialog' },
      name: { value: 'Advisor Modal' },
      childIds: ['3', '4'],
      backendDOMNodeId: 20
    },
    {
      nodeId: '3',
      role: { value: 'button' },
      name: { value: 'Save Settings' },
      backendDOMNodeId: 21
    },
    { nodeId: '4', role: { value: 'StaticText' }, name: { value: 'Model Config' } },
    {
      nodeId: '5',
      role: { value: 'button' },
      name: { value: 'Outside Action' },
      backendDOMNodeId: 30
    }
  ];
  const rects = new Map([
    [20, { x: 100, y: 50, width: 600, height: 400 }],
    [21, { x: 150, y: 120, width: 120, height: 32 }],
    [30, { x: 20, y: 1400, width: 120, height: 32 }]
  ]);

  const scoped = buildCompactAxSnapshot({
    url: 'http://127.0.0.1:5185/',
    title: 'Test',
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    nodes,
    rectsByBackendId: rects,
    allowedBackendNodeIds: new Set([20, 21])
  });
  assert.deepEqual(
    scoped.elements.map((e) => e.name),
    ['Advisor Modal', 'Save Settings', 'Model Config']
  );

  const inViewport = buildCompactAxSnapshot({
    url: 'http://127.0.0.1:5185/',
    title: 'Test',
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    nodes,
    rectsByBackendId: rects,
    inViewportOnly: true
  });
  assert.deepEqual(
    inViewport.elements.map((e) => e.name),
    ['Advisor Modal', 'Save Settings']
  );

  const byText = buildCompactAxSnapshot({
    url: 'http://127.0.0.1:5185/',
    title: 'Test',
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    nodes,
    rectsByBackendId: rects,
    textFilter: 'save'
  });
  assert.deepEqual(
    byText.elements.map((e) => e.name),
    ['Save Settings']
  );

  // Prefix matching for diagnostics
  assert.equal(matchesRequestPrefix('http://127.0.0.1:5185/api/advisor/config?x=1', '/api/'), true);
  assert.equal(matchesRequestPrefix('http://127.0.0.1:5185/assets/app.js', '/api/'), false);
  assert.equal(
    matchesRequestPrefix('http://127.0.0.1:5185/api/health', 'http://127.0.0.1:5185/api/'),
    true
  );
  assert.equal(matchesRequestPrefix('not-a-valid-url/api/health', '/api/'), true);

  // List tabs filtering preserves totalTabs
  const filteredTabs = formatListTabsResult(
    {
      tabs: [
        { tabId: 1, url: 'http://127.0.0.1:5185/', title: 'VN Portfolio', controlled: true },
        { tabId: 2, url: 'https://google.com', title: 'Google', controlled: false },
        { tabId: 3, url: 'http://localhost:5185/help', title: 'Help', controlled: false }
      ]
    },
    { urlFilter: '5185', controlledOnly: true }
  );
  assert.equal(filteredTabs.totalTabs, 3);
  assert.deepEqual(
    filteredTabs.tabs.map((t) => t.tabId),
    [1]
  );

  const byTitleOnly = formatListTabsResult(
    {
      tabs: [
        { tabId: 1, url: 'http://127.0.0.1:5185/', title: 'VN Portfolio', controlled: true },
        { tabId: 2, url: 'https://google.com', title: 'Google', controlled: false }
      ],
      profiles: [
        {
          profileId: 'agp_1',
          profileName: 'Default',
          connected: true,
          isDefault: true,
          status: { blocklist: ['checkout.stripe.com'] }
        }
      ]
    },
    { urlFilter: 'portfolio' }
  );
  assert.equal(byTitleOnly.tabs.length, 1);
  assert.equal(byTitleOnly.tabs[0].tabId, 1);
  assert.deepEqual(byTitleOnly.profiles, [
    { profileId: 'agp_1', profileName: 'Default', connected: true, isDefault: true }
  ]);
});

test('isSameNavigationUrl and isExtensionDiagnosticSource handle reload avoidance and third-party noise', () => {
  assert.equal(
    isSameNavigationUrl('http://localhost:8888/tools/deals', 'http://localhost:8888/tools/deals'),
    true
  );
  assert.equal(isSameNavigationUrl('http://localhost:8888', 'http://localhost:8888/'), true);
  assert.equal(
    isSameNavigationUrl(
      'http://localhost:8888/tools/deals?q=1',
      'http://localhost:8888/tools/deals'
    ),
    false
  );
  assert.equal(
    isSameNavigationUrl(
      'http://localhost:8888/tools/deals#top',
      'http://localhost:8888/tools/deals'
    ),
    false
  );
  assert.equal(isSameNavigationUrl(undefined, 'http://localhost:8888/tools/deals'), false);
  assert.equal(isSameNavigationUrl('not-a-url', 'http://localhost:8888/tools/deals'), false);

  assert.equal(
    isExtensionDiagnosticSource({
      sourceUrl: 'chrome-extension://jlmpjdjjbgclbocgajdjefcidcncaied/js/companion.bundle.js',
      text: 'react-modal error'
    }),
    true
  );
  assert.equal(
    isExtensionDiagnosticSource({
      text: 'Error at moz-extension://abc/content.js:12:4'
    }),
    true
  );
  assert.equal(
    isExtensionDiagnosticSource({
      sourceUrl: 'http://localhost:8888/_next/static/chunks/app.js',
      text: 'TypeError: Cannot read properties'
    }),
    false
  );
});
