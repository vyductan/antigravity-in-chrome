import {
  normalizeBlocklist,
  prescreenUrl,
  type ExtensionSettings,
  type IndicatorPosition,
  type WireMessage
} from '../shared/index.js';
import {
  detachDebugger,
  handleDebuggerDetached,
  handleDebuggerEvent,
  isDebuggerAttached
} from './cdp.js';
import { handleBridgeCommand } from './bg/actions.js';
import {
  broadcastStatus,
  connectBridge,
  reportRuntimeError,
  sendTakeoverEvent,
  setBridgeCommandHandler
} from './bg/bridge.js';
import {
  clearIdleHideTimer,
  closeControlledTab,
  detachControlledTab,
  resumeHumanTakeover,
  stopTabExecution,
  syncOverlayToTab,
  syncTabGroupPrefix,
  toggleShareActiveTab
} from './bg/sessions.js';
import {
  IDLE_SESSION_DETACH_MS,
  KEEPALIVE_ALARM,
  MENU_SHARE_ID,
  addLocalLog,
  bgState,
  buildControlledTabInfos,
  ensureInitialized,
  groupingInFlight,
  localLogs,
  persistSessionState,
  sessions
} from './bg/state.js';

setBridgeCommandHandler(handleBridgeCommand);

self.addEventListener('error', (event) => {
  const msg =
    event.message || (event.error instanceof Error ? event.error.message : 'Service worker error');
  reportRuntimeError(msg, undefined, 'service_worker');
});

self.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  const msg = reason instanceof Error ? reason.message : String(reason || 'Unhandled rejection');
  reportRuntimeError(msg, undefined, 'service_worker');
});

// --- Top-level synchronous MV3 event registrations ---

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: MENU_SHARE_ID,
        title: 'Share tab with Antigravity in Chrome',
        contexts: ['page']
      });
    });
    await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
    await connectBridge();
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
    await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
    await connectBridge();
  })();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  void (async () => {
    await ensureInitialized();
    await connectBridge();
    if (bgState.ws && bgState.ws.readyState === WebSocket.OPEN) {
      bgState.ws.send(JSON.stringify({ type: 'ping', ts: Date.now() } satisfies WireMessage));
    }

    const idleLimitMs = bgState.cachedSettings.idleDetachSec * 1000;
    const now = Date.now();
    for (const session of Array.from(sessions.values())) {
      if (isDebuggerAttached(session.tabId) && now - session.lastDebuggerActivityAt > idleLimitMs) {
        await detachDebugger(session.tabId);
      }
      if (
        session.activeOps === 0 &&
        session.mode !== 'waiting_human' &&
        now - session.lastActivityAt > IDLE_SESSION_DETACH_MS
      ) {
        addLocalLog('info', `Tab ${session.tabId} idle for 30m; auto-detached`, session.tabId);
        await detachControlledTab(session.tabId, { ungroup: true, disposeOverlay: true });
      }
    }
  })();
});

chrome.commands.onCommand.addListener((command) => {
  if (command === 'toggle-share-tab') {
    void toggleShareActiveTab().catch(() => {});
    return;
  }
  if (command === 'stop-automation') {
    void (async () => {
      await ensureInitialized();
      const workingTabs = Array.from(sessions.values()).filter(
        (s) => s.mode === 'working' || s.activeOps > 0
      );
      if (workingTabs.length > 0) {
        for (const s of workingTabs) {
          await stopTabExecution(s.tabId);
        }
        addLocalLog('info', 'Stopped active automation via shortcut');
        return;
      }
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (active?.id && sessions.has(active.id)) {
        await stopTabExecution(active.id);
        addLocalLog('info', 'Stopped active automation via shortcut', active.id);
      }
    })();
  }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_SHARE_ID || !tab?.id) return;
  void (async () => {
    await toggleShareActiveTab(tab.id);
    if (tab.windowId !== undefined) {
      await chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    }
  })();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  void (async () => {
    await ensureInitialized();
    const session = sessions.get(tabId);
    if (!session) return;

    if (
      changeInfo.groupId !== undefined &&
      !groupingInFlight.has(tabId) &&
      changeInfo.groupId !== session.groupId
    ) {
      // Tab was dragged out of Antigravity tab group -> immediately revoke control
      addLocalLog('warn', `Tab ${tabId} dragged out of Antigravity group; detached`, tabId);
      sendTakeoverEvent(tabId, session.grantEpoch, 'detached');
      await detachControlledTab(tabId, { ungroup: false, disposeOverlay: true });
      return;
    }

    if (changeInfo.status === 'complete' || changeInfo.status === 'loading') {
      if (tab.url) {
        const check = prescreenUrl(tab.url, bgState.cachedSettings.blocklist);
        if (!check.allowed) {
          clearIdleHideTimer(tabId);
          session.grantEpoch = ++bgState.nextGrantEpoch;
          session.activeOps = 0;
          session.mode = 'idle';
          session.overlayHidden = true;
          session.activity = 'Protected page';
          session.note = check.reason || 'Blocked URL';
          await detachDebugger(tabId);
          await persistSessionState();
          await syncOverlayToTab(session);
          await syncTabGroupPrefix(session.groupId);
        } else if (session.mode === 'idle' && session.note) {
          session.note = null;
          session.activity = '';
          await persistSessionState();
        }
      }
      if (
        !session.overlayHidden &&
        (session.mode === 'working' ||
          session.mode === 'waiting_human' ||
          session.mode === 'finished')
      ) {
        await syncOverlayToTab(session);
      }
      await broadcastStatus();
    }
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (!sessions.has(tabId)) return;
  void detachControlledTab(tabId, { ungroup: false, disposeOverlay: false });
});

chrome.tabGroups.onRemoved.addListener((group) => {
  for (const session of Array.from(sessions.values())) {
    if (session.groupId === group.id) {
      void detachControlledTab(session.tabId, { ungroup: false, disposeOverlay: true });
    }
  }
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId !== undefined) {
    handleDebuggerEvent(source.tabId, method, params as Record<string, unknown> | undefined);
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  const tabId = source.tabId;
  handleDebuggerDetached(tabId);

  if (reason === 'canceled_by_user' && sessions.has(tabId)) {
    void stopTabExecution(tabId);
  }
});

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  const msg = message as Record<string, unknown>;

  if (msg.type === 'offscreen.heartbeat') {
    void (async () => {
      await ensureInitialized();
      await connectBridge();
    })();
    return false;
  }

  if (msg.type === 'overlay.openSidePanel') {
    if (sender.tab?.windowId !== undefined) {
      void chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
    }
    return false;
  }

  if (msg.type === 'overlay.error') {
    reportRuntimeError(
      String(msg.message || 'Overlay error'),
      sender.tab?.id,
      typeof msg.source === 'string' ? msg.source : 'overlay'
    );
    return false;
  }

  if (msg.type === 'overlay.setPosition') {
    const pos: IndicatorPosition | null =
      msg.position === 'bottom' ? 'bottom' : msg.position === 'top' ? 'top' : null;
    if (!pos) return false;
    void (async () => {
      await ensureInitialized();
      bgState.cachedSettings = { ...bgState.cachedSettings, indicatorPosition: pos };
      await chrome.storage.local.set({ indicatorPosition: pos });
      for (const s of sessions.values()) {
        if (!s.overlayHidden && s.mode !== 'idle' && s.mode !== 'hidden') {
          await syncOverlayToTab(s);
        }
      }
      await broadcastStatus();
    })();
    return false;
  }

  if (msg.type === 'overlay.event') {
    const tabId = sender.tab?.id;
    const event = msg.event;
    if (tabId === undefined) return false;

    void (async () => {
      await ensureInitialized();
      const session = sessions.get(tabId);
      if (!session) return;

      if (event === 'stopped') {
        await stopTabExecution(tabId);
      } else if (event === 'resumed') {
        await resumeHumanTakeover(tabId);
      } else if (event === 'detached') {
        sendTakeoverEvent(tabId, session.grantEpoch, 'detached');
        await detachControlledTab(tabId, { ungroup: true, disposeOverlay: true });
      }
    })();
    return false;
  }

  if (msg.type === 'panel.getState') {
    void (async () => {
      await ensureInitialized();
      await connectBridge();
      const controlledTabs = await buildControlledTabInfos();
      sendResponse({
        ok: true,
        connected: bgState.ws !== null && bgState.ws.readyState === WebSocket.OPEN,
        lastError: bgState.lastConnectError,
        settings: bgState.cachedSettings,
        controlledTabs,
        bridgeState: bgState.latestBridgeState,
        localLogs
      });
    })();
    return true;
  }

  if (msg.type === 'panel.shareTab') {
    const tabId = typeof msg.tabId === 'number' ? msg.tabId : undefined;
    void (async () => {
      try {
        const res = await toggleShareActiveTab(tabId);
        sendResponse({ ok: true, ...res });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    })();
    return true;
  }

  if (msg.type === 'panel.detachTab') {
    const tabId = Number(msg.tabId);
    void (async () => {
      await ensureInitialized();
      await detachControlledTab(tabId, { ungroup: true, disposeOverlay: true });
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'panel.stopTab') {
    const tabId = Number(msg.tabId);
    void (async () => {
      await ensureInitialized();
      await stopTabExecution(tabId);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'panel.detachAllTabs') {
    void (async () => {
      await ensureInitialized();
      for (const tid of Array.from(sessions.keys())) {
        await detachControlledTab(tid, { ungroup: true, disposeOverlay: true });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'panel.closeAllTabs') {
    void (async () => {
      await ensureInitialized();
      for (const tid of Array.from(sessions.keys())) {
        await closeControlledTab(tid);
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'panel.resumeTakeover') {
    const tabId = Number(msg.tabId);
    void (async () => {
      await ensureInitialized();
      await resumeHumanTakeover(tabId);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'panel.setDefaultProfile') {
    void (async () => {
      await ensureInitialized();
      if (bgState.ws && bgState.ws.readyState === WebSocket.OPEN) {
        bgState.ws.send(
          JSON.stringify({
            type: 'profile.setDefault',
            profileId: typeof msg.profileId === 'string' ? msg.profileId : null
          } satisfies WireMessage)
        );
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'panel.updateSettings') {
    const patch = (msg.patch || {}) as Partial<ExtensionSettings>;
    const secretOverride = typeof msg.secretOverride === 'string' ? msg.secretOverride.trim() : '';
    void (async () => {
      await ensureInitialized();
      const prevColor = bgState.cachedSettings.groupColor;
      const prevPort = bgState.cachedSettings.bridgePort;
      bgState.cachedSettings = {
        ...bgState.cachedSettings,
        ...patch,
        blocklist: Array.isArray(patch.blocklist)
          ? normalizeBlocklist(patch.blocklist)
          : bgState.cachedSettings.blocklist
      };

      const toStore: Record<string, unknown> = {
        bridgePort: bgState.cachedSettings.bridgePort,
        profileName: bgState.cachedSettings.profileName,
        groupColor: bgState.cachedSettings.groupColor,
        indicatorPosition: bgState.cachedSettings.indicatorPosition ?? 'top',
        allowEvaluate: bgState.cachedSettings.allowEvaluate,
        idleDetachSec: bgState.cachedSettings.idleDetachSec,
        blocklist: bgState.cachedSettings.blocklist
      };
      if (secretOverride) {
        bgState.cachedSecretOverride = secretOverride;
        toStore.bridgeSecret = secretOverride;
      }
      await chrome.storage.local.set(toStore);

      if (prevColor !== bgState.cachedSettings.groupColor) {
        const seenGroups = new Set<number>();
        for (const s of sessions.values()) {
          if (s.sessionKey === 'default') {
            s.groupColor = bgState.cachedSettings.groupColor;
          }
          if (s.groupId >= 0 && s.sessionKey === 'default' && !seenGroups.has(s.groupId)) {
            seenGroups.add(s.groupId);
            await chrome.tabGroups
              .update(s.groupId, { color: bgState.cachedSettings.groupColor })
              .catch(() => {});
          }
        }
        await persistSessionState();
      }

      if (prevPort !== bgState.cachedSettings.bridgePort || secretOverride) {
        await connectBridge(true);
      } else {
        await broadcastStatus();
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'panel.reconnect') {
    void (async () => {
      await connectBridge(true);
      sendResponse({ ok: true });
    })();
    return true;
  }

  return false;
});

void connectBridge();
