import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const rootDir = path.resolve(import.meta.dirname, '..');

function installFakeChrome() {
  let nextTabId = 100;
  let nextGroupId = 10;
  let offscreenOpen = false;

  const tabs = new Map();
  const groups = new Map();
  const localStore = { profileId: 'agp_test1234' };
  const sessionStore = {};
  const attachedDebuggers = new Set();

  const tabCreates = [];
  const tabUpdates = [];
  const tabRemoves = [];

  const chromeStub = {
    runtime: {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      getURL: (p) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p}`,
      getManifest: () => ({ version: '1.0.0' }),
      sendMessage: async () => ({ ok: true })
    },
    storage: {
      local: {
        get: async (keys) => {
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) {
              if (k in localStore) out[k] = localStore[k];
            }
            return out;
          }
          return { ...localStore };
        },
        set: async (patch) => {
          Object.assign(localStore, patch);
        }
      },
      session: {
        get: async (keys) => {
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) {
              if (k in sessionStore) out[k] = sessionStore[k];
            }
            return out;
          }
          return { ...sessionStore };
        },
        set: async (patch) => {
          Object.assign(sessionStore, patch);
        }
      }
    },
    tabs: {
      get: async (tabId) => {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return { ...tab };
      },
      query: async (filter = {}) => {
        return Array.from(tabs.values())
          .filter((t) => {
            if (filter.active !== undefined && Boolean(t.active) !== Boolean(filter.active)) {
              return false;
            }
            return true;
          })
          .map((t) => ({ ...t }));
      },
      create: async (props = {}) => {
        const id = nextTabId++;
        const tab = {
          id,
          windowId: 1,
          groupId: -1,
          status: 'complete',
          autoDiscardable: true,
          title: 'Test Page',
          url: props.url || 'about:blank',
          active: props.active !== undefined ? Boolean(props.active) : true
        };
        tabs.set(id, tab);
        tabCreates.push({ ...props });
        return { ...tab };
      },
      update: async (tabId, props = {}) => {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        Object.assign(tab, props);
        tabUpdates.push({ tabId, props: { ...props } });
        return { ...tab };
      },
      remove: async (tabId) => {
        tabRemoves.push(tabId);
        tabs.delete(tabId);
      },
      group: async ({ groupId, tabIds }) => {
        let gid = groupId;
        if (gid === undefined) {
          gid = nextGroupId++;
          groups.set(gid, { id: gid, windowId: 1, title: '', color: 'blue', collapsed: false });
        }
        for (const tid of tabIds) {
          const tab = tabs.get(tid);
          if (tab) tab.groupId = gid;
        }
        return gid;
      },
      ungroup: async (tabIds) => {
        for (const tid of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          const tab = tabs.get(tid);
          if (tab) tab.groupId = -1;
        }
      },
      sendMessage: async () => ({ ok: true })
    },
    tabGroups: {
      get: async (groupId) => {
        const g = groups.get(groupId);
        if (!g) throw new Error(`No group with id: ${groupId}`);
        return { ...g };
      },
      query: async (filter = {}) => {
        return Array.from(groups.values())
          .filter((g) => (filter.windowId !== undefined ? g.windowId === filter.windowId : true))
          .map((g) => ({ ...g }));
      },
      update: async (groupId, props = {}) => {
        const g = groups.get(groupId);
        if (!g) throw new Error(`No group with id: ${groupId}`);
        Object.assign(g, props);
        return { ...g };
      }
    },
    debugger: {
      getTargets: async () =>
        Array.from(tabs.keys()).map((tabId) => ({
          tabId,
          attached: attachedDebuggers.has(tabId)
        })),
      attach: async ({ tabId }) => {
        attachedDebuggers.add(tabId);
      },
      detach: async ({ tabId }) => {
        attachedDebuggers.delete(tabId);
      },
      sendCommand: async () => ({})
    },
    scripting: {
      executeScript: async () => []
    },
    offscreen: {
      Reason: { BLOBS: 'BLOBS' },
      hasDocument: async () => offscreenOpen,
      createDocument: async () => {
        offscreenOpen = true;
      },
      closeDocument: async () => {
        offscreenOpen = false;
      }
    }
  };

  const prevChrome = globalThis.chrome;
  globalThis.chrome = chromeStub;

  return {
    tabCreates,
    tabUpdates,
    tabRemoves,
    restore() {
      if (prevChrome === undefined) {
        delete globalThis.chrome;
      } else {
        globalThis.chrome = prevChrome;
      }
    }
  };
}

test('extension bg open_tab defaults active=false, preserves reuse focus, and manages autoDiscardable lifecycle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ext-bg-test-'));
  const bundlePath = path.join(tmpDir, 'bg-test-bundle.mjs');
  const fakeChrome = installFakeChrome();
  const createdTabIds = new Set();

  let bg = null;
  try {
    await build({
      stdin: {
        contents: [
          "export * from './src/extension/bg/actions.ts';",
          "export * from './src/extension/bg/sessions.ts';",
          "export * from './src/extension/bg/state.ts';"
        ].join('\n'),
        resolveDir: rootDir,
        loader: 'ts'
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'node22',
      outfile: bundlePath,
      logLevel: 'silent'
    });

    bg = await import(pathToFileURL(bundlePath).href);

    // 1. open_tab with omitted active creates background tab and disables autoDiscardable
    const open1 = await bg.executeBridgeCommand({
      id: 'open-1',
      command: 'open_tab',
      args: { url: 'https://example.com', sessionId: 'mcp_bg' }
    });
    createdTabIds.add(open1.tabId);
    assert.equal(open1.reused, false);
    assert.equal(fakeChrome.tabCreates.length, 1);
    assert.deepEqual(fakeChrome.tabCreates[0], {
      url: 'https://example.com',
      active: false
    });
    assert.ok(
      fakeChrome.tabUpdates.some(
        (u) => u.tabId === open1.tabId && u.props.autoDiscardable === false
      ),
      'expected open_tab to set autoDiscardable: false on controlled tab'
    );

    // 2. Reusing same-origin tab without active keeps focus untouched ('active' omitted)
    const updatesBeforeReuse = fakeChrome.tabUpdates.length;
    const open2 = await bg.executeBridgeCommand({
      id: 'open-2',
      command: 'open_tab',
      args: { url: 'https://example.com/page2', sessionId: 'mcp_bg' }
    });
    assert.equal(open2.reused, true);
    assert.equal(open2.tabId, open1.tabId);
    const reuseNavUpdate = fakeChrome.tabUpdates
      .slice(updatesBeforeReuse)
      .find((u) => u.tabId === open1.tabId && 'url' in u.props);
    assert.ok(reuseNavUpdate, 'expected tabs.update navigation call on tab reuse');
    assert.deepEqual(reuseNavUpdate.props, { url: 'https://example.com/page2' });
    assert.equal('active' in reuseNavUpdate.props, false);

    // 3. Reusing with explicit active: true passes active: true
    const updatesBeforeFocus = fakeChrome.tabUpdates.length;
    const open3 = await bg.executeBridgeCommand({
      id: 'open-3',
      command: 'open_tab',
      args: { url: 'https://example.com/page3', sessionId: 'mcp_bg', active: true }
    });
    assert.equal(open3.reused, true);
    assert.equal(open3.tabId, open1.tabId);
    const focusNavUpdate = fakeChrome.tabUpdates
      .slice(updatesBeforeFocus)
      .find((u) => u.tabId === open1.tabId && 'url' in u.props);
    assert.deepEqual(focusNavUpdate?.props, {
      url: 'https://example.com/page3',
      active: true
    });

    // 4. Detaching a controlled tab restores autoDiscardable: true
    const updatesBeforeDetach = fakeChrome.tabUpdates.length;
    await bg.detachControlledTab(open1.tabId, { ungroup: true, disposeOverlay: true });
    assert.ok(
      fakeChrome.tabUpdates
        .slice(updatesBeforeDetach)
        .some((u) => u.tabId === open1.tabId && u.props.autoDiscardable === true),
      'expected detachControlledTab to restore autoDiscardable: true'
    );

    // 5. Closing a controlled tab removes the tab without redundant autoDiscardable update
    const open4 = await bg.executeBridgeCommand({
      id: 'open-4',
      command: 'open_tab',
      args: { url: 'https://example.com/second', sessionId: 'mcp_bg', newTab: true }
    });
    createdTabIds.add(open4.tabId);
    const updatesBeforeClose = fakeChrome.tabUpdates.length;
    await bg.closeControlledTab(open4.tabId);
    assert.ok(fakeChrome.tabRemoves.includes(open4.tabId));
    assert.equal(
      fakeChrome.tabUpdates
        .slice(updatesBeforeClose)
        .some((u) => u.tabId === open4.tabId && u.props.autoDiscardable === true),
      false
    );
  } finally {
    if (bg) {
      for (const tid of createdTabIds) {
        bg.clearIdleHideTimer(tid);
      }
      for (const tid of Array.from(bg.sessions.keys())) {
        await bg.detachControlledTab(tid, { ungroup: true, disposeOverlay: false }).catch(() => {});
      }
    }
    fakeChrome.restore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
