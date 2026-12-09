import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildAuthCanonical,
  buildCompactAxSnapshot,
  hmacSha256Hex,
  prescreenUrl,
  scrubSensitiveUrl,
  sha256Hex,
  signRequestHeaders,
  timingSafeEqualHex,
  verifyTimestampWindow
} from '../dist/shared/index.js';
import { loadOrCreateBridgeConfig, validateUploadFiles } from '../dist/bridge/config.js';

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
    assert.throws(() => validateUploadFiles([path.join(os.homedir(), '.ssh', 'id_rsa')], config), /sensitive/);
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
