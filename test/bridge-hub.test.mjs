import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { signRequestHeaders, signWsConnectQuery } from '../dist/shared/index.js';
import { loadOrCreateBridgeConfig } from '../dist/bridge/config.js';
import {
  AntigravityHubClient,
  AntigravityHubServer,
  acquireBridgeTransport
} from '../dist/bridge/hub.js';
import { createTestMcpClient } from './helpers/mcp-test-client.mjs';

function createTempHubEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-chrome-hub-test-'));
  process.env.AGY_CHROME_CONFIG_DIR = tmpDir;
  process.env.AGY_CHROME_PORT = '0';
  const config = loadOrCreateBridgeConfig();
  return { tmpDir, config };
}

async function connectMockExtension(params) {
  const { port, secret, profileId, profileName, origin, onCommand } = params;
  const ts = String(Date.now());
  const nonce = crypto.randomBytes(16).toString('hex');
  const sig = await signWsConnectQuery(secret, {
    role: 'extension',
    profileId,
    ts,
    nonce
  });
  const url = `ws://127.0.0.1:${port}/ws?role=extension&profileId=${encodeURIComponent(
    profileId
  )}&profileName=${encodeURIComponent(profileName)}&ts=${ts}&nonce=${nonce}&sig=${sig}`;

  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: origin } });
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'extension.status',
          status: {
            extensionId: origin.replace('chrome-extension://', ''),
            profileId,
            profileName,
            version: '1.0.0',
            groupId: 1,
            groupColor: 'blue',
            allowEvaluate: false,
            controlledTabs: [],
            blocklist: [],
            updatedAt: Date.now()
          }
        })
      );
      resolve(ws);
    });
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`HTTP_${res.statusCode}`));
    });
    ws.once('error', (err) => {
      reject(err);
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'command.request' && onCommand) {
        onCommand(ws, msg.request);
      }
    });
  });
}

test('AntigravityHubServer security: origin check, HMAC auth, replay protection, and extension ID pinning', async () => {
  const { tmpDir, config } = createTempHubEnv();
  const hub = new AntigravityHubServer(config);
  await hub.start();
  const port = hub.getPort();

  try {
    // 1. Origin: https://evil.com -> 403
    const evilRes = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Origin: 'https://evil.com' }
    });
    assert.equal(evilRes.status, 403);

    // 2. No HMAC -> 401
    const unauthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(unauthRes.status, 401);

    // 3. Valid HMAC -> 200 (with diagnostics), and replay with same headers -> 401
    const signedHeaders = await signRequestHeaders(config.secret, 'GET', '/health', '');
    const okRes = await fetch(`http://127.0.0.1:${port}/health`, { headers: signedHeaders });
    assert.equal(okRes.status, 200);
    const healthJson = await okRes.json();
    assert.equal(typeof healthJson.pid, 'number');
    assert.equal(typeof healthJson.startedAt, 'number');
    assert.ok(Array.isArray(healthJson.recentAuthFailures));
    assert.ok(healthJson.recentAuthFailures.length >= 2);
    const replayRes = await fetch(`http://127.0.0.1:${port}/health`, { headers: signedHeaders });
    assert.equal(replayRes.status, 401);

    // 4. Unauthenticated WS -> rejected (401)
    await assert.rejects(
      () =>
        new Promise((_res, rej) => {
          const badWs = new WebSocket(`ws://127.0.0.1:${port}/ws?role=extension&profileId=agp_1`);
          badWs.once('unexpected-response', (_req, res) =>
            rej(new Error(`HTTP_${res.statusCode}`))
          );
          badWs.once('error', rej);
        }),
      /HTTP_401/
    );

    // 5. Connect valid extension -> succeeds & pins extension ID
    const pinnedId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const ext1 = await connectMockExtension({
      port,
      secret: config.secret,
      profileId: 'agp_work',
      profileName: 'Work',
      origin: `chrome-extension://${pinnedId}`
    });
    assert.deepEqual(config.allowedExtensionIds, [pinnedId]);

    // 6. Rogue extension ID with same secret -> 403
    await assert.rejects(
      () =>
        connectMockExtension({
          port,
          secret: config.secret,
          profileId: 'agp_rogue',
          profileName: 'Rogue',
          origin: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
        }),
      /HTTP_403/
    );

    ext1.close();
  } finally {
    await hub.close();
    delete process.env.AGY_CHROME_CONFIG_DIR;
    delete process.env.AGY_CHROME_PORT;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Multi-profile routing, secondary HubClient multiplexing, and batch abort propagation', async () => {
  const { tmpDir, config } = createTempHubEnv();
  const hub = new AntigravityHubServer(config);
  await hub.start();
  const port = hub.getPort();
  const clientConfig = { ...config, port };

  const extId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const extWork = await connectMockExtension({
    port,
    secret: config.secret,
    profileId: 'agp_work',
    profileName: 'Work',
    origin: `chrome-extension://${extId}`,
    onCommand: (ws, req) => {
      if (req.command === 'list_tabs') {
        ws.send(
          JSON.stringify({
            type: 'command.response',
            response: {
              id: req.id,
              ok: true,
              result: {
                tabs: [
                  {
                    tabId: 101,
                    windowId: 1,
                    title: 'Work Tab',
                    url: 'https://work.local',
                    active: true,
                    groupId: 1,
                    controlled: true
                  }
                ]
              }
            }
          })
        );
        return;
      }
      if (req.command === 'batch') {
        ws.send(
          JSON.stringify({
            type: 'command.response',
            response: {
              id: req.id,
              ok: false,
              error: { code: 'ACTION_STOPPED', message: 'Tab 101 stopped by user' }
            }
          })
        );
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'command.response',
          response: {
            id: req.id,
            ok: true,
            result: { echoedBy: 'agp_work', command: req.command }
          }
        })
      );
    }
  });

  const extPersonal = await connectMockExtension({
    port,
    secret: config.secret,
    profileId: 'agp_personal',
    profileName: 'Personal',
    origin: `chrome-extension://${extId}`,
    onCommand: (ws, req) => {
      if (req.command === 'list_tabs') {
        ws.send(
          JSON.stringify({
            type: 'command.response',
            response: {
              id: req.id,
              ok: true,
              result: {
                tabs: [
                  {
                    tabId: 202,
                    windowId: 2,
                    title: 'Personal Tab',
                    url: 'https://personal.local',
                    active: true,
                    groupId: 2,
                    controlled: false
                  }
                ]
              }
            }
          })
        );
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'command.response',
          response: {
            id: req.id,
            ok: true,
            result: { echoedBy: 'agp_personal', command: req.command }
          }
        })
      );
    }
  });

  const client = new AntigravityHubClient(clientConfig);
  await client.connect();

  try {
    // Wait briefly for initial status frames to settle
    await new Promise((r) => setTimeout(r, 50));

    // list_tabs aggregates both profiles
    const allTabs = await client.sendCommand('list_tabs', {});
    assert.equal(allTabs.tabs.length, 2);

    // Ambiguous open_tab without profileId or defaultProfileId fails cleanly
    await assert.rejects(
      () => hub.sendCommand('open_tab', { url: 'https://example.com' }),
      /Multiple Chrome profiles are connected/
    );

    // Explicit profileId routes to Personal via secondary HubClient
    const personalRes = await client.sendCommand(
      'open_tab',
      { url: 'https://example.com' },
      10_000,
      'agp_personal'
    );
    assert.equal(personalRes.echoedBy, 'agp_personal');

    // Pin default profile to Work -> omitted profileId routes to Work
    await client.setDefaultProfile('agp_work');
    const workRes = await client.sendCommand('open_tab', { url: 'https://example.com' });
    assert.equal(workRes.echoedBy, 'agp_work');

    // Batch abort error propagates cleanly
    await assert.rejects(
      () => client.sendCommand('batch', { tabId: 101, steps: [{ action: 'click', x: 10, y: 10 }] }),
      /Tab 101 stopped by user/
    );

    // Extension log.append forwards runtime errors to state logs and GET /health recentErrors
    extWork.send(
      JSON.stringify({
        type: 'log.append',
        entry: {
          id: 'err-1',
          timestamp: Date.now(),
          level: 'error',
          message: 'overlay failure test',
          tabId: 101,
          command: 'overlay.keepAlive'
        }
      })
    );
    await new Promise((r) => setTimeout(r, 30));

    const hubState = await client.getState();
    assert.ok(
      hubState.recentLogs.some(
        (entry) => entry.level === 'error' && entry.message.includes('overlay failure test')
      )
    );

    const healthHeaders = await signRequestHeaders(config.secret, 'GET', '/health', '');
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`, { headers: healthHeaders });
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.ok(
      Array.isArray(healthJson.recentErrors) &&
        healthJson.recentErrors.some(
          (entry) => entry.level === 'error' && entry.message.includes('overlay failure test')
        )
    );
  } finally {
    await client.close();
    extWork.close();
    extPersonal.close();
    await hub.close();
    delete process.env.AGY_CHROME_CONFIG_DIR;
    delete process.env.AGY_CHROME_PORT;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('browser_open_tab defaults active to false and honors explicit active=true', async () => {
  const { client, calls, close } = await createTestMcpClient();

  try {
    await client.callTool({
      name: 'browser_open_tab',
      arguments: { url: 'https://example.com' }
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'open_tab');
    assert.equal(calls[0].args.active, false);

    await client.callTool({
      name: 'browser_open_tab',
      arguments: { url: 'https://example.com', active: true }
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].command, 'open_tab');
    assert.equal(calls[1].args.active, true);
  } finally {
    await close();
  }
});

test('AntigravityHubClient auto-reconnects after hub restart across concurrent commands', async () => {
  const { tmpDir, config } = createTempHubEnv();
  const hub1 = new AntigravityHubServer(config);
  await hub1.start();
  const port = hub1.getPort();
  const clientConfig = { ...config, port };
  const extId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  let ext1 = null;
  let ext2 = null;
  let hub2 = null;
  const client = new AntigravityHubClient(clientConfig, {
    reconnectBaseDelayMs: 50,
    reconnectMaxDelayMs: 200
  });

  try {
    ext1 = await connectMockExtension({
      port,
      secret: config.secret,
      profileId: 'agp_reconn',
      profileName: 'Reconnect',
      origin: `chrome-extension://${extId}`,
      onCommand: (ws, req) => {
        ws.send(
          JSON.stringify({
            type: 'command.response',
            response: {
              id: req.id,
              ok: true,
              result: { hub: 'hub1', tabs: [{ tabId: 101 }] }
            }
          })
        );
      }
    });
    await new Promise((r) => setTimeout(r, 40));

    await client.connect();
    const initial = await client.sendCommand('list_tabs', {});
    assert.equal(initial.tabs.length, 1);
    assert.equal(initial.tabs[0].tabId, 101);

    ext1.close();
    ext1 = null;
    await hub1.close();
    await new Promise((r) => setTimeout(r, 30));

    hub2 = new AntigravityHubServer(clientConfig);
    await hub2.start();
    ext2 = await connectMockExtension({
      port,
      secret: config.secret,
      profileId: 'agp_reconn',
      profileName: 'Reconnect',
      origin: `chrome-extension://${extId}`,
      onCommand: (ws, req) => {
        ws.send(
          JSON.stringify({
            type: 'command.response',
            response: {
              id: req.id,
              ok: true,
              result: { hub: 'hub2', command: req.command, tabs: [{ tabId: 202 }] }
            }
          })
        );
      }
    });
    await new Promise((r) => setTimeout(r, 40));

    const [openRes, tabsRes] = await Promise.all([
      client.sendCommand('open_tab', { url: 'https://example.com' }),
      client.sendCommand('list_tabs', {})
    ]);
    assert.equal(openRes.hub, 'hub2');
    assert.equal(openRes.command, 'open_tab');
    assert.equal(tabsRes.tabs.length, 1);
    assert.equal(tabsRes.tabs[0].tabId, 202);

    await client.close();
    await assert.rejects(() => client.sendCommand('list_tabs', {}), /closed/i);
  } finally {
    await client.close().catch(() => {});
    if (ext1) ext1.close();
    if (ext2) ext2.close();
    if (hub2) await hub2.close().catch(() => {});
    await hub1.close().catch(() => {});
    delete process.env.AGY_CHROME_CONFIG_DIR;
    delete process.env.AGY_CHROME_PORT;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('acquireBridgeTransport promotes secondary client to hub server when primary hub exits', async () => {
  const { tmpDir, config } = createTempHubEnv();
  const hub1 = new AntigravityHubServer(config);
  await hub1.start();
  const port = hub1.getPort();
  const pinnedConfig = { ...config, port };
  const extId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  let transport = null;
  let ext2 = null;

  try {
    transport = await acquireBridgeTransport(pinnedConfig);
    const initialState = await transport.getState();
    assert.equal(initialState.extensionConnected, false);

    await hub1.close();

    const promotedState = await transport.getState();
    assert.equal(promotedState.extensionConnected, false);

    ext2 = await connectMockExtension({
      port,
      secret: config.secret,
      profileId: 'agp_promoted',
      profileName: 'Promoted',
      origin: `chrome-extension://${extId}`,
      onCommand: (ws, req) => {
        ws.send(
          JSON.stringify({
            type: 'command.response',
            response: {
              id: req.id,
              ok: true,
              result: { echoedBy: 'agp_promoted', command: req.command }
            }
          })
        );
      }
    });
    await new Promise((r) => setTimeout(r, 40));

    const openRes = await transport.sendCommand('open_tab', { url: 'https://example.com' });
    assert.equal(openRes.echoedBy, 'agp_promoted');
    assert.equal(openRes.command, 'open_tab');
  } finally {
    if (ext2) ext2.close();
    if (transport) await transport.close().catch(() => {});
    await hub1.close().catch(() => {});
    delete process.env.AGY_CHROME_CONFIG_DIR;
    delete process.env.AGY_CHROME_PORT;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
