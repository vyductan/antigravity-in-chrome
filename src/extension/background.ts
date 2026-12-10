import {
  DEFAULT_BLOCKLIST_PATTERNS,
  DEFAULT_TAB_GROUP_TITLE,
  formatGroupTitleWithStatus,
  normalizeBlocklist,
  pickSessionGroupColor,
  prescreenUrl,
  randomNonceHex,
  resolveWindowSize,
  sanitizeGroupTitle,
  scrubSensitiveUrl,
  signRequestHeaders,
  signWsConnectQuery,
  type ActivityLogEntry,
  type BatchStep,
  type BridgeStateSnapshot,
  type BrowserCommandRequest,
  type BrowserSummaryTab,
  type ControlledTabInfo,
  type ExtensionSettings,
  type ExtensionStatus,
  type IndicatorPosition,
  type TabGroupColor,
  type TakeoverMode,
  type WindowSizePreset,
  type WireMessage
} from '../shared/index.js';
import {
  attachDebugger,
  captureScreenshot,
  captureSnapshot,
  clearTabCdpState,
  detachDebugger,
  dispatchClick,
  dispatchDrag,
  dispatchHover,
  dispatchKey,
  dispatchScroll,
  dispatchType,
  evaluateExpression,
  extractPageText,
  getDiagnostics,
  isDebuggerAttached,
  handleDebuggerDetached,
  handleDebuggerEvent,
  resolveTarget,
  selectOption,
  setFileInputFiles,
  waitForCondition
} from './cdp.js';

const KEEPALIVE_ALARM = 'agy-chrome-keepalive';
const MENU_SHARE_ID = 'agy-chrome-share-tab';
const OVERLAY_IDLE_LINGER_MS = 2200;
const FINISHED_LINGER_MS = 3500;
const IDLE_SESSION_DETACH_MS = 30 * 60 * 1000;

const DEFAULT_SETTINGS: ExtensionSettings = {
  bridgePort: 41925,
  profileId: '',
  profileName: 'Chrome Profile',
  groupColor: 'blue',
  indicatorPosition: 'top',
  allowEvaluate: false,
  idleDetachSec: 30,
  blocklist: [...DEFAULT_BLOCKLIST_PATTERNS]
};

interface ControlledSession {
  tabId: number;
  windowId: number;
  groupId: number;
  sessionKey: string;
  groupTitle: string;
  groupColor: TabGroupColor;
  grantEpoch: number;
  mode: TakeoverMode;
  activeOps: number;
  overlayHidden: boolean;
  activity: string;
  note?: string | null;
  lastDebuggerActivityAt: number;
  lastActivityAt: number;
}

interface PersistedSessionRecord {
  tabId: number;
  windowId: number;
  groupId: number;
  sessionKey?: string;
  groupTitle?: string;
  groupColor?: TabGroupColor;
  grantEpoch: number;
  mode: TakeoverMode;
  activity: string;
  note?: string | null;
  lastDebuggerActivityAt: number;
  lastActivityAt?: number;
}

class CodedError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

let cachedSettings: ExtensionSettings = { ...DEFAULT_SETTINGS };
let cachedSecretOverride: string | null = null;
let initializedPromise: Promise<void> | null = null;
let ws: WebSocket | null = null;
let connectInFlight: Promise<void> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let nextRetryAllowedAt = 0;
let lastConnectError: string | null = null;
let latestBridgeState: BridgeStateSnapshot | null = null;
let nextGrantEpoch = 1;
let offscreenState: 'idle' | 'creating' | 'open' | 'closing' = 'idle';

const sessions = new Map<number, ControlledSession>();
const groupingInFlight = new Set<number>();
const idleHideTimers = new Map<number, ReturnType<typeof setTimeout>>();
const takeoverWaiters = new Map<
  number,
  { resolve: (result: { resumed: boolean }) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
>();
const localLogs: ActivityLogEntry[] = [];

function addLocalLog(
  level: ActivityLogEntry['level'],
  message: string,
  tabId?: number,
  command?: string
): void {
  localLogs.push({
    id: crypto.randomUUID(),
    timestamp: Date.now(),
    level,
    message,
    tabId,
    profileId: cachedSettings.profileId || undefined,
    command
  });
  if (localLogs.length > 100) {
    localLogs.splice(0, localLogs.length - 100);
  }
}

async function persistSessionState(): Promise<void> {
  const list: PersistedSessionRecord[] = Array.from(sessions.values()).map((s) => ({
    tabId: s.tabId,
    windowId: s.windowId,
    groupId: s.groupId,
    sessionKey: s.sessionKey,
    groupTitle: s.groupTitle,
    groupColor: s.groupColor,
    grantEpoch: s.grantEpoch,
    mode: s.mode,
    activity: s.activity,
    note: s.note ?? null,
    lastDebuggerActivityAt: s.lastDebuggerActivityAt,
    lastActivityAt: s.lastActivityAt
  }));
  await chrome.storage.session
    .set({
      controlledSessions: list,
      nextGrantEpoch
    })
    .catch(() => {});
}

async function loadStateFromStorage(): Promise<void> {
  const stored = await chrome.storage.local.get([
    'bridgePort',
    'profileId',
    'profileName',
    'groupColor',
    'indicatorPosition',
    'allowEvaluate',
    'idleDetachSec',
    'blocklist',
    'bridgeSecret'
  ]);

  let profileId = typeof stored.profileId === 'string' ? stored.profileId.trim() : '';
  if (!profileId) {
    profileId = `agp_${randomNonceHex(4)}`;
    await chrome.storage.local.set({ profileId });
  }

  cachedSettings = {
    bridgePort:
      typeof stored.bridgePort === 'number' && stored.bridgePort > 0
        ? stored.bridgePort
        : DEFAULT_SETTINGS.bridgePort,
    profileId,
    profileName:
      typeof stored.profileName === 'string' && stored.profileName.trim()
        ? stored.profileName.trim()
        : DEFAULT_SETTINGS.profileName,
    groupColor:
      typeof stored.groupColor === 'string' && stored.groupColor
        ? (stored.groupColor as ExtensionSettings['groupColor'])
        : DEFAULT_SETTINGS.groupColor,
    indicatorPosition: stored.indicatorPosition === 'bottom' ? 'bottom' : 'top',
    allowEvaluate: Boolean(stored.allowEvaluate),
    idleDetachSec:
      typeof stored.idleDetachSec === 'number' && stored.idleDetachSec >= 5
        ? stored.idleDetachSec
        : DEFAULT_SETTINGS.idleDetachSec,
    blocklist: Array.isArray(stored.blocklist)
      ? normalizeBlocklist(stored.blocklist.map(String))
      : [...DEFAULT_SETTINGS.blocklist]
  };

  cachedSecretOverride =
    typeof stored.bridgeSecret === 'string' && stored.bridgeSecret.trim()
      ? stored.bridgeSecret.trim()
      : null;

  const sessData = await chrome.storage.session
    .get(['controlledSessions', 'nextGrantEpoch'])
    .catch(() => ({} as Record<string, unknown>));

  if (typeof sessData.nextGrantEpoch === 'number' && sessData.nextGrantEpoch > nextGrantEpoch) {
    nextGrantEpoch = sessData.nextGrantEpoch;
  }

  if (Array.isArray(sessData.controlledSessions) && sessions.size === 0) {
    for (const rec of sessData.controlledSessions as PersistedSessionRecord[]) {
      const tab = await chrome.tabs.get(rec.tabId).catch(() => null);
      if (tab && tab.id !== undefined) {
        const restoredMode: TakeoverMode = rec.mode === 'finished' ? 'finished' : 'idle';
        const now = Date.now();
        sessions.set(tab.id, {
          tabId: tab.id,
          windowId: tab.windowId,
          groupId: tab.groupId ?? rec.groupId,
          sessionKey: typeof rec.sessionKey === 'string' && rec.sessionKey ? rec.sessionKey : 'default',
          groupTitle: sanitizeGroupTitle(rec.groupTitle),
          groupColor: (rec.groupColor || cachedSettings.groupColor) as TabGroupColor,
          grantEpoch: rec.grantEpoch,
          mode: restoredMode,
          activeOps: 0,
          overlayHidden: true,
          activity: restoredMode === 'finished' ? rec.activity : '',
          note: null,
          lastDebuggerActivityAt: rec.lastDebuggerActivityAt || now,
          lastActivityAt: rec.lastActivityAt || rec.lastDebuggerActivityAt || now
        });
      }
    }
  }
}

async function ensureInitialized(): Promise<void> {
  if (!initializedPromise) {
    initializedPromise = loadStateFromStorage();
  }
  await initializedPromise;
}

async function loadPairingConfig(): Promise<{ port: number; secret: string } | null> {
  if (cachedSecretOverride) {
    return { port: cachedSettings.bridgePort, secret: cachedSecretOverride };
  }
  try {
    const res = await fetch(chrome.runtime.getURL('local-secret.json'));
    if (!res.ok) return null;
    const data = (await res.json()) as { port?: number; secret?: string };
    if (typeof data.secret === 'string' && data.secret.trim()) {
      return {
        port:
          typeof data.port === 'number' && data.port > 0
            ? data.port
            : cachedSettings.bridgePort,
        secret: data.secret.trim()
      };
    }
  } catch {
    // local-secret.json not generated yet
  }
  return null;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (offscreenState === 'creating' || offscreenState === 'open') return;
  offscreenState = 'creating';
  try {
    const exists = await chrome.offscreen.hasDocument();
    if (!exists) {
      await chrome.offscreen.createDocument({
        url: 'offscreen/index.html',
        reasons: [chrome.offscreen.Reason.BLOBS],
        justification: 'Maintain active loopback connection during Antigravity browser control.'
      });
    }
    offscreenState = 'open';
  } catch {
    offscreenState = 'idle';
  }
}

async function closeOffscreenIfUnused(): Promise<void> {
  if (sessions.size > 0) return;
  if (offscreenState === 'closing' || offscreenState === 'idle') return;
  offscreenState = 'closing';
  try {
    const exists = await chrome.offscreen.hasDocument();
    if (exists) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // ignore
  } finally {
    offscreenState = 'idle';
  }
}

async function buildControlledTabInfos(): Promise<ControlledTabInfo[]> {
  const list: ControlledTabInfo[] = [];
  for (const session of sessions.values()) {
    const tab = await chrome.tabs.get(session.tabId).catch(() => null);
    if (!tab || tab.id === undefined) continue;
    session.windowId = tab.windowId;
    list.push({
      tabId: tab.id,
      windowId: tab.windowId,
      title: tab.title || '',
      url: scrubSensitiveUrl(tab.url || ''),
      active: Boolean(tab.active),
      groupId: tab.groupId ?? session.groupId,
      groupTitle: session.groupTitle,
      groupColor: session.groupColor,
      grantEpoch: session.grantEpoch,
      mode: session.mode,
      activity: session.activity,
      note: session.note ?? null,
      profileId: cachedSettings.profileId,
      profileName: cachedSettings.profileName
    });
  }
  return list;
}

async function buildExtensionStatus(): Promise<ExtensionStatus> {
  const controlledTabs = await buildControlledTabInfos();
  const groupId = controlledTabs.find((t) => t.groupId >= 0)?.groupId ?? null;
  return {
    extensionId: chrome.runtime.id,
    profileId: cachedSettings.profileId,
    profileName: cachedSettings.profileName,
    version: chrome.runtime.getManifest().version,
    groupId,
    groupColor: cachedSettings.groupColor,
    allowEvaluate: cachedSettings.allowEvaluate,
    controlledTabs,
    blocklist: cachedSettings.blocklist,
    updatedAt: Date.now()
  };
}

async function broadcastStatus(): Promise<void> {
  const status = await buildExtensionStatus();
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'extension.status', status } satisfies WireMessage));
  }
  void chrome.runtime.sendMessage({ type: 'panel.refresh' }).catch(() => {});
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return;
  const delays = [2000, 5000, 10000, 15000, 30000];
  const delay = delays[Math.min(reconnectAttempt, delays.length - 1)];
  reconnectAttempt += 1;
  nextRetryAllowedAt = Date.now() + delay;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectBridge(false);
  }, delay);
}

async function probeBridgeHealth(
  port: number,
  secret: string
): Promise<{ ok: boolean; status?: number }> {
  try {
    const headers = await signRequestHeaders(secret, 'GET', '/health', '');
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(1500)
    });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false };
  }
}

async function connectBridge(forceReconnect = false): Promise<void> {
  if (connectInFlight) {
    if (!forceReconnect) {
      return connectInFlight;
    }
    await connectInFlight.catch(() => {});
  }

  const run = (async () => {
    await ensureInitialized();

    if (forceReconnect) {
      reconnectAttempt = 0;
      nextRetryAllowedAt = 0;
    } else if (Date.now() < nextRetryAllowedAt) {
      return;
    }

    if (forceReconnect && ws) {
      try {
        ws.close(1000, 'Manual reconnect');
      } catch {
        // ignore
      }
      ws = null;
    }

    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    const pairing = await loadPairingConfig();
    if (!pairing) {
      return;
    }

    const probe = await probeBridgeHealth(pairing.port, pairing.secret);
    if (!probe.ok) {
      lastConnectError =
        probe.status === 401
          ? 'Bridge auth failed (401) — check secret or restart Antigravity MCP'
          : null;
      void chrome.runtime.sendMessage({ type: 'panel.refresh' }).catch(() => {});
      scheduleReconnect();
      return;
    }

    const ts = String(Date.now());
    const nonce = randomNonceHex(16);
    const sig = await signWsConnectQuery(pairing.secret, {
      role: 'extension',
      profileId: cachedSettings.profileId,
      ts,
      nonce
    });

    const wsUrl = `ws://127.0.0.1:${pairing.port}/ws?role=extension&profileId=${encodeURIComponent(
      cachedSettings.profileId
    )}&profileName=${encodeURIComponent(cachedSettings.profileName)}&ts=${encodeURIComponent(
      ts
    )}&nonce=${encodeURIComponent(nonce)}&sig=${encodeURIComponent(sig)}`;

    try {
      const socket = new WebSocket(wsUrl);
      ws = socket;

      socket.addEventListener('open', () => {
        if (ws !== socket) return;
        reconnectAttempt = 0;
        nextRetryAllowedAt = 0;
        lastConnectError = null;
        addLocalLog('info', `Connected to bridge (:${pairing.port})`);
        void broadcastStatus();
      });

      socket.addEventListener('message', (event) => {
        if (ws !== socket) return;
        let msg: WireMessage;
        try {
          msg = JSON.parse(String(event.data)) as WireMessage;
        } catch {
          return;
        }

        if (msg.type === 'pong') return;
        if (msg.type === 'bridge.state') {
          latestBridgeState = msg.state;
          void chrome.runtime.sendMessage({ type: 'panel.refresh' }).catch(() => {});
          return;
        }

        if (msg.type === 'command.request') {
          void handleBridgeCommand(socket, msg.request);
        }
      });

      socket.addEventListener('close', () => {
        if (ws === socket) {
          ws = null;
          void chrome.runtime.sendMessage({ type: 'panel.refresh' }).catch(() => {});
          scheduleReconnect();
        }
      });

      socket.addEventListener('error', () => {
        // close event handles cleanup and backoff
      });
    } catch {
      scheduleReconnect();
    }
  })();

  connectInFlight = run;
  try {
    await run;
  } finally {
    if (connectInFlight === run) {
      connectInFlight = null;
    }
  }
}

function clearIdleHideTimer(tabId: number): void {
  const timer = idleHideTimers.get(tabId);
  if (timer !== undefined) {
    clearTimeout(timer);
    idleHideTimers.delete(tabId);
  }
}

function scheduleIdleHide(tabId: number, delayMs: number): void {
  clearIdleHideTimer(tabId);
  const timer = setTimeout(() => {
    idleHideTimers.delete(tabId);
    void (async () => {
      const live = sessions.get(tabId);
      if (!live || live.activeOps > 0) return;

      if (live.mode === 'working') {
        live.mode = 'idle';
        live.activity = '';
        live.overlayHidden = true;
        await persistSessionState();
        await syncOverlayToTab(live);
        await syncTabGroupPrefix(live.groupId);
        await broadcastStatus();
      } else if (live.mode === 'finished') {
        live.overlayHidden = true;
        await syncOverlayToTab(live);
        await broadcastStatus();
      }
    })();
  }, delayMs);
  idleHideTimers.set(tabId, timer);
}

async function syncTabGroupPrefix(groupId: number): Promise<void> {
  if (groupId < 0) return;
  const members = Array.from(sessions.values()).filter((s) => s.groupId === groupId);
  if (members.length === 0) return;

  let status: 'idle' | 'working' | 'waiting_human' | 'finished' = 'idle';
  if (members.some((m) => m.mode === 'waiting_human')) {
    status = 'waiting_human';
  } else if (members.some((m) => m.mode === 'working')) {
    status = 'working';
  } else if (members.some((m) => m.mode === 'finished')) {
    status = 'finished';
  }

  const baseTitle = members[0].groupTitle || DEFAULT_TAB_GROUP_TITLE;
  const nextTitle = formatGroupTitleWithStatus(baseTitle, status);

  const current = await chrome.tabGroups.get(groupId).catch(() => null);
  if (!current) return;
  if (current.title !== nextTitle) {
    await chrome.tabGroups.update(groupId, { title: nextTitle }).catch(() => {});
  }
}

async function ensureTabInSessionGroup(
  tabId: number,
  windowId: number,
  sessionKey: string,
  requestedTitle?: string
): Promise<{ groupId: number; groupTitle: string; groupColor: TabGroupColor }> {
  groupingInFlight.add(tabId);
  try {
    const hasExplicitTitle = typeof requestedTitle === 'string' && requestedTitle.trim().length > 0;
    const windowSessions = Array.from(sessions.values()).filter((s) => s.windowId === windowId);
    const sameSessionMatch = windowSessions.find((s) => s.sessionKey === sessionKey && s.groupId >= 0);

    let targetGroupId: number | null = null;
    let baseTitle = hasExplicitTitle ? sanitizeGroupTitle(requestedTitle) : DEFAULT_TAB_GROUP_TITLE;
    let color: TabGroupColor = cachedSettings.groupColor;

    if (sameSessionMatch) {
      const liveGroup = await chrome.tabGroups.get(sameSessionMatch.groupId).catch(() => null);
      if (liveGroup) {
        targetGroupId = liveGroup.id;
        baseTitle = hasExplicitTitle
          ? sanitizeGroupTitle(requestedTitle)
          : sameSessionMatch.groupTitle || DEFAULT_TAB_GROUP_TITLE;
        color = sameSessionMatch.groupColor || (liveGroup.color as TabGroupColor) || cachedSettings.groupColor;
      }
    }

    if (targetGroupId === null) {
      const existingWindowGroups = await chrome.tabGroups.query({ windowId }).catch(() => []);
      const groupOwners = new Map<number, string>();
      const usedColors = new Set<TabGroupColor>();

      for (const s of windowSessions) {
        if (s.groupId >= 0) {
          groupOwners.set(s.groupId, s.sessionKey);
          if (s.sessionKey !== sessionKey) {
            usedColors.add(s.groupColor);
          }
        }
      }

      const matchingUnowned = existingWindowGroups.find((g) => {
        const owner = groupOwners.get(g.id);
        return sanitizeGroupTitle(g.title) === baseTitle && (!owner || owner === sessionKey);
      });

      if (matchingUnowned) {
        targetGroupId = matchingUnowned.id;
        color =
          sessionKey === 'default'
            ? cachedSettings.groupColor
            : pickSessionGroupColor(cachedSettings.groupColor, usedColors);
      } else {
        color =
          sessionKey === 'default'
            ? cachedSettings.groupColor
            : pickSessionGroupColor(cachedSettings.groupColor, usedColors);
      }
    }

    let groupId: number;
    if (targetGroupId !== null) {
      groupId = targetGroupId;
      const tab = await chrome.tabs.get(tabId);
      if (tab.groupId !== groupId) {
        await chrome.tabs.group({ groupId, tabIds: [tabId] });
      }
      await chrome.tabGroups.update(groupId, { color, collapsed: false }).catch(() => {});
    } else {
      groupId = await chrome.tabs.group({ tabIds: [tabId] });
      await chrome.tabGroups
        .update(groupId, {
          title: baseTitle,
          color,
          collapsed: false
        })
        .catch(() => {});
    }

    const currentSession = sessions.get(tabId);
    if (currentSession) {
      currentSession.groupId = groupId;
      currentSession.groupTitle = baseTitle;
      currentSession.groupColor = color;
    }

    if (hasExplicitTitle) {
      for (const s of sessions.values()) {
        if (s.groupId === groupId) {
          s.groupTitle = baseTitle;
        }
      }
    }

    const groupMembers = Array.from(sessions.values()).filter((s) => s.groupId === groupId);
    if (groupMembers.length > 0) {
      await syncTabGroupPrefix(groupId);
    } else {
      await chrome.tabGroups.update(groupId, { title: baseTitle }).catch(() => {});
    }

    return { groupId, groupTitle: baseTitle, groupColor: color };
  } finally {
    groupingInFlight.delete(tabId);
  }
}

async function syncOverlayToTab(session: ControlledSession): Promise<void> {
  if (session.mode === 'idle' || session.mode === 'hidden' || session.overlayHidden) {
    await chrome.tabs
      .sendMessage(session.tabId, {
        type: 'overlay.apply',
        state: { mode: 'hidden', activity: '' }
      })
      .catch(() => {});
    return;
  }

  const payload = {
    type: 'overlay.apply',
    state: {
      mode: session.mode,
      activity: session.activity,
      note: session.note ?? null,
      position: cachedSettings.indicatorPosition ?? 'top'
    }
  };

  try {
    await chrome.tabs.sendMessage(session.tabId, payload);
  } catch {
    await chrome.scripting
      .executeScript({
        target: { tabId: session.tabId },
        files: ['overlay.js']
      })
      .catch(() => {});
    await chrome.tabs.sendMessage(session.tabId, payload).catch(() => {});
  }
}

async function setOverlayCaptureHidden(tabId: number, hidden: boolean): Promise<void> {
  await Promise.race([
    chrome.tabs.sendMessage(tabId, { type: 'overlay.captureHidden', hidden }).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 250))
  ]);
}

async function sendPointerToTab(
  tabId: number,
  pointer: { kind: 'move' | 'down' | 'up'; x: number; y: number; tag?: string }
): Promise<number> {
  try {
    const res = (await chrome.tabs.sendMessage(tabId, { type: 'overlay.pointer', pointer })) as
      | { durationMs?: number }
      | undefined;
    return typeof res?.durationMs === 'number' ? res.durationMs : 0;
  } catch {
    return 0;
  }
}

async function withWorkingState<T>(
  session: ControlledSession,
  fn: () => Promise<T>
): Promise<T> {
  clearIdleHideTimer(session.tabId);
  session.activeOps += 1;
  session.mode = 'working';
  session.overlayHidden = false;
  session.note = null;
  session.lastActivityAt = Date.now();
  void syncTabGroupPrefix(session.groupId);
  try {
    return await fn();
  } finally {
    session.activeOps = Math.max(0, session.activeOps - 1);
    const live = sessions.get(session.tabId);
    if (live && live.activeOps === 0 && live.mode === 'working') {
      scheduleIdleHide(live.tabId, OVERLAY_IDLE_LINGER_MS);
    }
  }
}

async function stopTabExecution(tabId: number): Promise<void> {
  clearIdleHideTimer(tabId);
  const session = sessions.get(tabId);
  if (!session) return;

  session.grantEpoch = ++nextGrantEpoch;
  session.activeOps = 0;
  session.mode = 'idle';
  session.overlayHidden = true;
  session.activity = '';
  session.note = null;
  session.lastActivityAt = Date.now();
  const waiter = takeoverWaiters.get(tabId);
  if (waiter) {
    clearTimeout(waiter.timer);
    takeoverWaiters.delete(tabId);
    waiter.reject(new CodedError('ACTION_STOPPED', `Action on tab ${tabId} was stopped by user.`));
  }
  await detachDebugger(tabId);
  await persistSessionState();
  await syncOverlayToTab(session);
  await syncTabGroupPrefix(session.groupId);
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(
      JSON.stringify({
        type: 'takeover.event',
        tabId,
        profileId: cachedSettings.profileId,
        grantEpoch: session.grantEpoch,
        event: 'stopped'
      } satisfies WireMessage)
    );
  }
  await broadcastStatus();
}

async function resumeHumanTakeover(tabId: number): Promise<void> {
  clearIdleHideTimer(tabId);
  const session = sessions.get(tabId);
  if (!session) return;

  session.mode = 'idle';
  session.overlayHidden = true;
  session.note = null;
  session.activity = '';
  session.lastActivityAt = Date.now();
  const waiter = takeoverWaiters.get(tabId);
  if (waiter) {
    clearTimeout(waiter.timer);
    takeoverWaiters.delete(tabId);
    waiter.resolve({ resumed: true });
  }
  await persistSessionState();
  await syncOverlayToTab(session);
  await syncTabGroupPrefix(session.groupId);
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(
      JSON.stringify({
        type: 'takeover.event',
        tabId,
        profileId: cachedSettings.profileId,
        grantEpoch: session.grantEpoch,
        event: 'resumed'
      } satisfies WireMessage)
    );
  }
  await broadcastStatus();
}

async function attachControlledTab(
  tabId: number,
  opts: {
    label?: string;
    initialMode?: TakeoverMode;
    sessionKey?: string;
    groupTitle?: string;
  } = {}
): Promise<ControlledSession> {
  const tab = await chrome.tabs.get(tabId);
  if (tab.url) {
    const check = prescreenUrl(tab.url, cachedSettings.blocklist);
    if (!check.allowed) {
      throw new CodedError('URL_BLOCKED', check.reason || 'URL blocked by safety policy.');
    }
  }

  const label = opts.label ?? '';
  const initialMode = opts.initialMode ?? 'idle';
  const sessionKey = opts.sessionKey?.trim() || 'default';
  const existing = sessions.get(tabId);
  const targetSessionKey =
    existing && sessionKey === 'default' ? existing.sessionKey : sessionKey;

  const groupInfo = await ensureTabInSessionGroup(
    tabId,
    tab.windowId,
    targetSessionKey,
    opts.groupTitle
  );
  const now = Date.now();

  if (existing) {
    existing.windowId = tab.windowId;
    existing.groupId = groupInfo.groupId;
    existing.sessionKey = targetSessionKey;
    existing.groupTitle = groupInfo.groupTitle;
    existing.groupColor = groupInfo.groupColor;
    existing.lastDebuggerActivityAt = now;
    existing.lastActivityAt = now;
    await persistSessionState();
    await syncOverlayToTab(existing);
    await syncTabGroupPrefix(existing.groupId);
    return existing;
  }

  const session: ControlledSession = {
    tabId,
    windowId: tab.windowId,
    groupId: groupInfo.groupId,
    sessionKey: targetSessionKey,
    groupTitle: groupInfo.groupTitle,
    groupColor: groupInfo.groupColor,
    grantEpoch: ++nextGrantEpoch,
    mode: initialMode,
    activeOps: 0,
    overlayHidden: initialMode === 'idle' || initialMode === 'hidden',
    activity: label,
    note: null,
    lastDebuggerActivityAt: now,
    lastActivityAt: now
  };

  sessions.set(tabId, session);
  await ensureOffscreenDocument();
  await persistSessionState();
  await syncOverlayToTab(session);
  await syncTabGroupPrefix(session.groupId);
  await broadcastStatus();
  return session;
}

async function detachControlledTab(
  tabId: number,
  opts: { ungroup?: boolean; disposeOverlay?: boolean } = {}
): Promise<void> {
  clearIdleHideTimer(tabId);
  const session = sessions.get(tabId);
  const prevGroupId = session?.groupId;
  if (session) {
    session.grantEpoch = ++nextGrantEpoch; // monotonically invalidate in-flight batches
    sessions.delete(tabId);
  }

  const waiter = takeoverWaiters.get(tabId);
  if (waiter) {
    clearTimeout(waiter.timer);
    takeoverWaiters.delete(tabId);
    waiter.reject(new CodedError('TAB_DETACHED', `Tab ${tabId} was detached.`));
  }

  await detachDebugger(tabId);
  clearTabCdpState(tabId);

  if (opts.disposeOverlay !== false) {
    await chrome.tabs.sendMessage(tabId, { type: 'overlay.dispose' }).catch(() => {});
  }

  if (opts.ungroup !== false) {
    await chrome.tabs.ungroup([tabId]).catch(() => {});
  }

  if (prevGroupId !== undefined && prevGroupId >= 0) {
    await syncTabGroupPrefix(prevGroupId);
  }

  await persistSessionState();
  await closeOffscreenIfUnused();
  await broadcastStatus();
}

async function assertTabReady(
  tabId: number,
  expectedEpoch?: number
): Promise<ControlledSession> {
  const session = sessions.get(tabId);
  if (!session) {
    throw new CodedError('TAB_GRANT_REVOKED', `Tab ${tabId} is not attached to Antigravity.`);
  }
  if (expectedEpoch !== undefined && session.grantEpoch !== expectedEpoch) {
    throw new CodedError('ACTION_STOPPED', `Action on tab ${tabId} was stopped.`);
  }
  if (session.mode === 'waiting_human') {
    throw new CodedError(
      'WAITING_FOR_USER',
      `Tab ${tabId} is waiting for the user to finish a manual step and click Done.`
    );
  }

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) {
    sessions.delete(tabId);
    throw new CodedError('TAB_CLOSED', `Tab ${tabId} no longer exists.`);
  }
  if (tab.url) {
    const check = prescreenUrl(tab.url, cachedSettings.blocklist);
    if (!check.allowed) {
      throw new CodedError('URL_BLOCKED', check.reason || 'Current tab URL is blocked.');
    }
  }

  session.lastDebuggerActivityAt = Date.now();
  return session;
}

async function waitForTabLoadComplete(tabId: number, timeoutMs = 20_000): Promise<void> {
  const current = await chrome.tabs.get(tabId).catch(() => null);
  if (!current || current.status === 'complete') return;

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }, timeoutMs);

    const onUpdated = (id: number, info: chrome.tabs.TabChangeInfo) => {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function animatePointerAndRun<T>(
  session: ControlledSession,
  label: string,
  point: { x: number; y: number },
  tag: string,
  clickAnim: boolean,
  fn: () => Promise<T>
): Promise<T> {
  const epoch = session.grantEpoch;
  session.mode = 'working';
  session.overlayHidden = false;
  session.activity = label;
  await syncOverlayToTab(session);
  const moveMs = await sendPointerToTab(session.tabId, {
    kind: 'move',
    x: point.x,
    y: point.y,
    tag
  });

  if (moveMs > 0) {
    await new Promise((r) => setTimeout(r, Math.min(moveMs, 400)));
  }
  await assertTabReady(session.tabId, epoch);

  if (clickAnim) {
    await sendPointerToTab(session.tabId, { kind: 'down', x: point.x, y: point.y, tag });
  }
  const result = await fn();
  if (clickAnim) {
    await new Promise((r) => setTimeout(r, 70));
    await sendPointerToTab(session.tabId, { kind: 'up', x: point.x, y: point.y, tag });
  }
  const now = Date.now();
  session.lastDebuggerActivityAt = now;
  session.lastActivityAt = now;
  return result;
}

async function executeTabAction(
  command: string,
  args: Record<string, unknown>,
  expectedEpoch?: number,
  sessionMeta?: { sessionKey?: string; groupTitle?: string }
): Promise<unknown> {
  const tabId = Number(args.tabId);
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new CodedError('INVALID_ARGS', 'Valid tabId is required.');
  }

  switch (command) {
    case 'attach_tab': {
      const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : '';
      const session = await attachControlledTab(tabId, {
        label,
        initialMode: 'idle',
        sessionKey: sessionMeta?.sessionKey,
        groupTitle: sessionMeta?.groupTitle
      });
      await attachDebugger(tabId);
      const tab = await chrome.tabs.get(tabId);
      return {
        attached: true,
        tabId,
        groupId: session.groupId,
        groupTitle: session.groupTitle,
        grantEpoch: session.grantEpoch,
        url: scrubSensitiveUrl(tab.url || ''),
        title: tab.title || ''
      };
    }

    case 'detach_tab': {
      await detachControlledTab(tabId, { ungroup: true, disposeOverlay: true });
      return { detached: true, tabId };
    }

    case 'close_tab': {
      await detachControlledTab(tabId, { ungroup: false, disposeOverlay: false });
      await chrome.tabs.remove(tabId).catch(() => {});
      return { closed: true, tabId };
    }

    case 'navigate': {
      const url = String(args.url || '');
      const check = prescreenUrl(url, cachedSettings.blocklist);
      if (!check.allowed) {
        throw new CodedError('URL_BLOCKED', check.reason || 'URL blocked.');
      }
      const host = new URL(url).hostname;
      const label = `Opening ${host}…`;
      const session = await attachControlledTab(tabId, {
        label,
        initialMode: 'working',
        sessionKey: sessionMeta?.sessionKey,
        groupTitle: sessionMeta?.groupTitle
      });
      const epoch = expectedEpoch ?? session.grantEpoch;
      await assertTabReady(tabId, epoch);
      return withWorkingState(session, async () => {
        session.activity = label;
        await syncOverlayToTab(session);
        await chrome.tabs.update(tabId, { url });
        await waitForTabLoadComplete(tabId);
        await assertTabReady(tabId, epoch);
        const tab = await chrome.tabs.get(tabId);
        return {
          tabId,
          url: scrubSensitiveUrl(tab.url || url),
          title: tab.title || ''
        };
      });
    }

    case 'history': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const action = String(args.action || 'reload');
      return withWorkingState(session, async () => {
        session.activity =
          action === 'back' ? 'Going back…' : action === 'forward' ? 'Going forward…' : 'Reloading page…';
        await syncOverlayToTab(session);
        if (action === 'back') await chrome.tabs.goBack(tabId);
        else if (action === 'forward') await chrome.tabs.goForward(tabId);
        else await chrome.tabs.reload(tabId);
        await waitForTabLoadComplete(tabId);
        await assertTabReady(tabId, expectedEpoch);
        const tab = await chrome.tabs.get(tabId);
        return { tabId, action, url: scrubSensitiveUrl(tab.url || ''), title: tab.title || '' };
      });
    }

    case 'snapshot': {
      const session = await assertTabReady(tabId, expectedEpoch);
      return withWorkingState(session, async () => {
        session.activity = 'Reading page structure…';
        await syncOverlayToTab(session);
        return captureSnapshot(tabId, {
          interactiveOnly: Boolean(args.interactiveOnly),
          selector: typeof args.selector === 'string' ? args.selector : undefined,
          maxNodes: typeof args.maxNodes === 'number' ? args.maxNodes : undefined
        });
      });
    }

    case 'screenshot': {
      const session = await assertTabReady(tabId, expectedEpoch);
      return withWorkingState(session, async () => {
        await setOverlayCaptureHidden(tabId, true);
        try {
          const shot = await captureScreenshot(
            tabId,
            args.format === 'jpeg' ? 'jpeg' : 'png',
            typeof args.quality === 'number' ? args.quality : undefined
          );
          const tab = await chrome.tabs.get(tabId);
          return {
            ...shot,
            tabId,
            url: scrubSensitiveUrl(tab.url || '')
          };
        } finally {
          await setOverlayCaptureHidden(tabId, false);
        }
      });
    }

    case 'click': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const point = await resolveTarget(tabId, {
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        selector: typeof args.selector === 'string' ? args.selector : undefined,
        x: typeof args.x === 'number' ? args.x : undefined,
        y: typeof args.y === 'number' ? args.y : undefined
      });
      const label = args.ref ? `Clicking [${args.ref}]…` : 'Clicking element…';
      const button =
        args.button === 'right' || args.button === 'middle' ? args.button : 'left';
      const clickCount = typeof args.clickCount === 'number' ? args.clickCount : 1;

      return withWorkingState(session, async () => {
        await animatePointerAndRun(session, label, point, 'Click', true, async () => {
          await dispatchClick(tabId, point.x, point.y, button, clickCount);
        });
        const tab = await chrome.tabs.get(tabId);
        const tabActive = Boolean(tab.active);
        return {
          clicked: true,
          tabId,
          tabActive,
          x: Math.round(point.x),
          y: Math.round(point.y),
          ...(tabActive
            ? {}
            : {
                warning:
                  'TAB_NOT_ACTIVE: Tab is in the background; mouse clicks may not trigger page handlers until focused.'
              })
        };
      });
    }

    case 'hover': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const point = await resolveTarget(tabId, {
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        selector: typeof args.selector === 'string' ? args.selector : undefined,
        x: typeof args.x === 'number' ? args.x : undefined,
        y: typeof args.y === 'number' ? args.y : undefined
      });
      return withWorkingState(session, async () => {
        await animatePointerAndRun(session, 'Hovering…', point, 'Hover', false, async () => {
          await dispatchHover(tabId, point.x, point.y);
        });
        return { hovered: true, tabId, x: Math.round(point.x), y: Math.round(point.y) };
      });
    }

    case 'drag': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const fromPt = await resolveTarget(tabId, {
        ref: typeof args.fromRef === 'string' ? args.fromRef : undefined,
        selector: typeof args.fromSelector === 'string' ? args.fromSelector : undefined,
        x: typeof args.fromX === 'number' ? args.fromX : undefined,
        y: typeof args.fromY === 'number' ? args.fromY : undefined
      });
      const toPt = await resolveTarget(tabId, {
        ref: typeof args.toRef === 'string' ? args.toRef : undefined,
        selector: typeof args.toSelector === 'string' ? args.toSelector : undefined,
        x: typeof args.toX === 'number' ? args.toX : undefined,
        y: typeof args.toY === 'number' ? args.toY : undefined
      });
      const steps = typeof args.steps === 'number' ? args.steps : 12;
      const epoch = expectedEpoch ?? session.grantEpoch;

      return withWorkingState(session, async () => {
        session.activity = 'Dragging element…';
        await syncOverlayToTab(session);
        const moveMs = await sendPointerToTab(tabId, {
          kind: 'move',
          x: fromPt.x,
          y: fromPt.y,
          tag: 'Drag'
        });
        if (moveMs > 0) {
          await new Promise((r) => setTimeout(r, Math.min(moveMs, 400)));
        }
        await assertTabReady(tabId, epoch);
        await sendPointerToTab(tabId, { kind: 'down', x: fromPt.x, y: fromPt.y, tag: 'Drag' });
        await Promise.all([
          dispatchDrag(tabId, fromPt, toPt, steps),
          (async () => {
            const dragMoveMs = await sendPointerToTab(tabId, {
              kind: 'move',
              x: toPt.x,
              y: toPt.y,
              tag: 'Drop'
            });
            if (dragMoveMs > 0) {
              await new Promise((r) => setTimeout(r, Math.min(dragMoveMs, 400)));
            }
          })()
        ]);
        await sendPointerToTab(tabId, { kind: 'up', x: toPt.x, y: toPt.y, tag: 'Drop' });
        const now = Date.now();
        session.lastDebuggerActivityAt = now;
        session.lastActivityAt = now;
        return {
          dragged: true,
          tabId,
          from: { x: Math.round(fromPt.x), y: Math.round(fromPt.y) },
          to: { x: Math.round(toPt.x), y: Math.round(toPt.y) }
        };
      });
    }

    case 'resize_window': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const preset =
        args.preset === 'mobile' || args.preset === 'tablet' || args.preset === 'desktop'
          ? (args.preset as WindowSizePreset)
          : undefined;
      let dims: { width: number; height: number };
      try {
        dims = resolveWindowSize({
          width: typeof args.width === 'number' ? args.width : undefined,
          height: typeof args.height === 'number' ? args.height : undefined,
          preset
        });
      } catch (err) {
        throw new CodedError(
          'INVALID_ARGS',
          err instanceof Error ? err.message : 'Invalid window dimensions.'
        );
      }
      return withWorkingState(session, async () => {
        session.activity = `Resizing window to ${dims.width}×${dims.height}…`;
        await syncOverlayToTab(session);
        const tab = await chrome.tabs.get(tabId);
        const updated = await chrome.windows.update(tab.windowId, {
          state: 'normal',
          width: dims.width,
          height: dims.height
        });
        return {
          resized: true,
          tabId,
          windowId: tab.windowId,
          width: updated.width ?? dims.width,
          height: updated.height ?? dims.height
        };
      });
    }

    case 'get_page_text': {
      const session = await assertTabReady(tabId, expectedEpoch);
      return withWorkingState(session, async () => {
        session.activity = 'Reading page text…';
        await syncOverlayToTab(session);
        const res = await extractPageText(tabId, {
          selector: typeof args.selector === 'string' ? args.selector : undefined,
          maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined
        });
        return { tabId, ...res };
      });
    }

    case 'type': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const text = String(args.text ?? '');
      const hasTarget = Boolean(args.ref || args.selector);
      let backendNodeId: number | undefined;
      let point: { x: number; y: number } | undefined;

      if (hasTarget) {
        const resolved = await resolveTarget(tabId, {
          ref: typeof args.ref === 'string' ? args.ref : undefined,
          selector: typeof args.selector === 'string' ? args.selector : undefined
        });
        backendNodeId = resolved.backendNodeId;
        point = { x: resolved.x, y: resolved.y };
      }

      const mode =
        args.mode === 'cdp' || args.mode === 'react' ? args.mode : 'auto';
      const runType = () =>
        dispatchType(tabId, {
          text,
          backendNodeId,
          clear: Boolean(args.clear),
          submit: Boolean(args.submit),
          mode
        });

      return withWorkingState(session, async () => {
        let res;
        if (point) {
          res = await animatePointerAndRun(session, 'Typing text…', point, 'Type', true, async () => {
            await dispatchClick(tabId, point!.x, point!.y, 'left', 1);
            return runType();
          });
        } else {
          session.activity = 'Typing text…';
          await syncOverlayToTab(session);
          res = await runType();
        }

        return {
          typed: res.typed,
          modeUsed: res.modeUsed,
          redacted: res.redacted,
          tabId
        };
      });
    }

    case 'press_key': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const key = String(args.key || '');
      const modifiers = Array.isArray(args.modifiers) ? args.modifiers.map(String) : [];
      return withWorkingState(session, async () => {
        session.activity = `Pressing ${key}`;
        await syncOverlayToTab(session);
        await dispatchKey(tabId, key, modifiers);
        return { pressed: true, tabId, key };
      });
    }

    case 'scroll': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const dir =
        args.direction === 'up' || args.direction === 'left' || args.direction === 'right'
          ? args.direction
          : 'down';
      const amount = typeof args.amount === 'number' ? args.amount : 500;
      let point: { x: number; y: number } | undefined;
      if (args.ref || args.selector) {
        const resolved = await resolveTarget(tabId, {
          ref: typeof args.ref === 'string' ? args.ref : undefined,
          selector: typeof args.selector === 'string' ? args.selector : undefined
        });
        point = { x: resolved.x, y: resolved.y };
      }
      return withWorkingState(session, async () => {
        session.activity = `Scrolling ${dir}…`;
        await syncOverlayToTab(session);
        if (point) {
          await sendPointerToTab(tabId, { kind: 'move', x: point.x, y: point.y, tag: 'Scroll' });
        }
        await dispatchScroll(tabId, dir, amount, point);
        return { scrolled: true, tabId, direction: dir, amount };
      });
    }

    case 'select_option': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const resolved = await resolveTarget(tabId, {
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        selector: typeof args.selector === 'string' ? args.selector : undefined
      });
      if (resolved.backendNodeId === undefined) {
        throw new CodedError('INVALID_TARGET', 'select_option requires ref or selector.');
      }
      return withWorkingState(session, async () => {
        const res = await animatePointerAndRun(
          session,
          'Selecting option…',
          resolved,
          'Select',
          false,
          () =>
            selectOption(tabId, {
              backendNodeId: resolved.backendNodeId!,
              value: typeof args.value === 'string' ? args.value : undefined,
              label: typeof args.label === 'string' ? args.label : undefined
            })
        );
        return { tabId, ...res };
      });
    }

    case 'upload_file': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const files = Array.isArray(args.files) ? args.files.map(String) : [];
      let backendNodeId: number | undefined;
      if (typeof args.ref === 'string' && args.ref.trim()) {
        const resolved = await resolveTarget(tabId, { ref: args.ref });
        backendNodeId = resolved.backendNodeId;
      }
      return withWorkingState(session, async () => {
        session.activity = `Uploading ${files.length} file(s)…`;
        await syncOverlayToTab(session);
        const res = await setFileInputFiles(tabId, files, {
          backendNodeId,
          selector: typeof args.selector === 'string' ? args.selector : undefined,
          index: typeof args.index === 'number' ? args.index : undefined
        });
        return { tabId, ...res };
      });
    }

    case 'diagnostics': {
      await assertTabReady(tabId, expectedEpoch);
      await attachDebugger(tabId);
      const clear = Boolean(args.clear);
      return { tabId, ...getDiagnostics(tabId, clear) };
    }

    case 'evaluate': {
      const session = await assertTabReady(tabId, expectedEpoch);
      if (!cachedSettings.allowEvaluate) {
        throw new CodedError(
          'EVALUATE_DISABLED',
          'JavaScript evaluation is disabled. Enable "Allow JS Evaluate" in the Antigravity in Chrome Side Panel first.'
        );
      }
      return withWorkingState(session, async () => {
        session.activity = 'Evaluating script…';
        await syncOverlayToTab(session);
        const value = await evaluateExpression(tabId, String(args.expression || 'null'));
        return { tabId, value };
      });
    }

    default:
      throw new CodedError('UNKNOWN_COMMAND', `Unsupported command: ${command}`);
  }
}

async function runBatchPipeline(
  tabId: number,
  steps: BatchStep[],
  stopOnError: boolean
): Promise<{
  tabId: number;
  completedSteps: number;
  totalSteps: number;
  results: Array<{ stepIndex: number; action: string; ok: boolean; result?: unknown; error?: string }>;
}> {
  const initialSession = await assertTabReady(tabId);
  const pinnedEpoch = initialSession.grantEpoch;
  const results: Array<{
    stepIndex: number;
    action: string;
    ok: boolean;
    result?: unknown;
    error?: string;
  }> = [];

  return withWorkingState(initialSession, async () => {
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const current = await assertTabReady(tabId, pinnedEpoch);

      try {
        let stepResult: unknown;
        if (step.action === 'wait') {
          current.activity = step.text
            ? `Waiting for "${step.text}"…`
            : step.selector
              ? `Waiting for ${step.selector}…`
              : 'Waiting…';
          await syncOverlayToTab(current);
          stepResult = await waitForCondition(
            tabId,
            {
              ms: step.ms,
              text: step.text,
              selector: step.selector,
              timeoutMs: step.timeoutMs
            },
            () => {
              const live = sessions.get(tabId);
              return !live || live.grantEpoch !== pinnedEpoch;
            }
          );
        } else {
          const { action, ...rest } = step;
          stepResult = await executeTabAction(action, { tabId, ...rest }, pinnedEpoch);
        }

        results.push({ stepIndex: i, action: step.action, ok: true, result: stepResult });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = err instanceof CodedError ? err.code : 'STEP_ERROR';
        if (
          code === 'ACTION_STOPPED' ||
          code === 'WAITING_FOR_USER' ||
          code === 'TAB_GRANT_REVOKED' ||
          code === 'URL_BLOCKED'
        ) {
          throw err;
        }
        results.push({ stepIndex: i, action: step.action, ok: false, error: msg });
        if (stopOnError) {
          return {
            tabId,
            completedSteps: i,
            totalSteps: steps.length,
            results
          };
        }
      }
    }

    return {
      tabId,
      completedSteps: steps.length,
      totalSteps: steps.length,
      results
    };
  });
}

async function findReusableTabForOpen(
  targetUrl: string,
  sessionKey: string
): Promise<ControlledSession | null> {
  let targetOrigin = '';
  let targetPath = '';
  try {
    const parsed = new URL(targetUrl);
    targetOrigin = parsed.origin;
    targetPath = `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }

  const candidates: Array<{ score: number; session: ControlledSession }> = [];
  for (const s of sessions.values()) {
    if (s.activeOps > 0 || s.mode === 'waiting_human') continue;
    if (s.sessionKey !== sessionKey && !(sessionKey === 'default' && !s.sessionKey)) continue;

    const tab = await chrome.tabs.get(s.tabId).catch(() => null);
    if (!tab || tab.id === undefined) continue;
    const rawUrl = tab.url || '';

    if (!rawUrl || rawUrl === 'about:blank' || rawUrl.startsWith('chrome://newtab')) {
      candidates.push({ score: 3, session: s });
      continue;
    }

    try {
      const current = new URL(rawUrl);
      if (`${current.origin}${current.pathname}` === targetPath) {
        candidates.push({ score: 2, session: s });
      } else if (current.origin === targetOrigin) {
        candidates.push({ score: 1, session: s });
      }
    } catch {
      // ignore non-standard URLs
    }
  }

  candidates.sort((a, b) => b.score - a.score || b.session.lastActivityAt - a.session.lastActivityAt);
  return candidates[0]?.session ?? null;
}

async function executeBridgeCommand(req: BrowserCommandRequest): Promise<unknown> {
  await ensureInitialized();
  const { command, args } = req;
  const sessionKey =
    typeof args.sessionId === 'string' && args.sessionId.trim()
      ? args.sessionId.trim()
      : typeof req.sessionId === 'string' && req.sessionId.trim()
        ? req.sessionId.trim()
        : 'default';
  const requestedGroupTitle =
    typeof args.groupTitle === 'string' && args.groupTitle.trim()
      ? args.groupTitle.trim()
      : typeof req.groupTitle === 'string' && req.groupTitle.trim()
        ? req.groupTitle.trim()
        : undefined;

  if (command === 'list_tabs') {
    const [tabs, allGroups] = await Promise.all([
      chrome.tabs.query({}),
      chrome.tabGroups.query({}).catch(() => [] as chrome.tabGroups.TabGroup[])
    ]);
    const chromeGroupMap = new Map(allGroups.map((g) => [g.id, g]));
    const summary: BrowserSummaryTab[] = tabs
      .filter((t): t is chrome.tabs.Tab & { id: number; windowId: number } => t.id !== undefined)
      .map((t) => {
        const controlled = sessions.get(t.id);
        const cg = t.groupId !== undefined && t.groupId >= 0 ? chromeGroupMap.get(t.groupId) : undefined;
        return {
          tabId: t.id,
          windowId: t.windowId,
          title: t.title || '',
          url: scrubSensitiveUrl(t.url || ''),
          active: Boolean(t.active),
          groupId: t.groupId ?? -1,
          groupTitle: controlled?.groupTitle ?? (cg?.title ? sanitizeGroupTitle(cg.title) : undefined),
          groupColor: controlled?.groupColor ?? (cg?.color as TabGroupColor | undefined),
          controlled: Boolean(controlled),
          profileId: cachedSettings.profileId,
          profileName: cachedSettings.profileName
        };
      });
    return { tabs: summary };
  }

  if (command === 'open_tab') {
    const url = String(args.url || '');
    const check = prescreenUrl(url, cachedSettings.blocklist);
    if (!check.allowed) {
      throw new CodedError('URL_BLOCKED', check.reason || 'URL blocked.');
    }

    const active = args.active !== false;
    const forceNewTab = args.newTab === true;
    const label =
      typeof args.label === 'string' && args.label.trim()
        ? args.label.trim()
        : `Opening ${new URL(url).hostname}…`;

    const reusable = forceNewTab ? null : await findReusableTabForOpen(url, sessionKey);
    if (reusable) {
      const session = await attachControlledTab(reusable.tabId, {
        label,
        initialMode: 'working',
        sessionKey,
        groupTitle: requestedGroupTitle
      });
      await withWorkingState(session, async () => {
        session.activity = label;
        await syncOverlayToTab(session);
        await chrome.tabs.update(session.tabId, { url, active });
        await waitForTabLoadComplete(session.tabId);
        await attachDebugger(session.tabId);
      });
      const updated = await chrome.tabs.get(session.tabId);
      return {
        tabId: session.tabId,
        windowId: updated.windowId,
        groupId: session.groupId,
        groupTitle: session.groupTitle,
        grantEpoch: session.grantEpoch,
        url: scrubSensitiveUrl(updated.url || url),
        title: updated.title || '',
        reused: true
      };
    }

    const tab = await chrome.tabs.create({ url, active });
    if (tab.id === undefined) {
      throw new CodedError('TAB_CREATE_FAILED', 'Chrome failed to create tab.');
    }

    const session = await attachControlledTab(tab.id, {
      label,
      initialMode: 'working',
      sessionKey,
      groupTitle: requestedGroupTitle
    });
    await withWorkingState(session, async () => {
      await waitForTabLoadComplete(tab.id!);
      await attachDebugger(tab.id!);
    });

    const updated = await chrome.tabs.get(tab.id);
    return {
      tabId: tab.id,
      windowId: updated.windowId,
      groupId: session.groupId,
      groupTitle: session.groupTitle,
      grantEpoch: session.grantEpoch,
      url: scrubSensitiveUrl(updated.url || url),
      title: updated.title || '',
      reused: false
    };
  }

  if (command === 'batch') {
    const tabId = Number(args.tabId);
    const steps = Array.isArray(args.steps) ? (args.steps as BatchStep[]) : [];
    const stopOnError = args.stopOnError !== false;
    return runBatchPipeline(tabId, steps, stopOnError);
  }

  if (command === 'request_human_takeover') {
    const tabId = Number(args.tabId);
    const reason = String(args.reason || 'Human action required on this page');
    const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 300_000;

    clearIdleHideTimer(tabId);
    const session = await attachControlledTab(tabId, {
      label: reason,
      initialMode: 'waiting_human',
      sessionKey,
      groupTitle: requestedGroupTitle
    });
    session.mode = 'waiting_human';
    session.activeOps = 0;
    session.overlayHidden = false;
    session.note = reason;
    session.activity = reason;
    session.lastActivityAt = Date.now();
    await detachDebugger(tabId); // Remove debug bar while user handles login/2FA/CAPTCHA
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    await chrome.windows.update(session.windowId, { focused: true }).catch(() => {});
    await persistSessionState();
    await syncOverlayToTab(session);
    await syncTabGroupPrefix(session.groupId);
    await broadcastStatus();

    const existing = takeoverWaiters.get(tabId);
    if (existing) {
      clearTimeout(existing.timer);
      takeoverWaiters.delete(tabId);
      existing.reject(new CodedError('SUPERSEDED', 'Replaced by a newer takeover request.'));
    }

    const result = await new Promise<{ resumed: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => {
        takeoverWaiters.delete(tabId);
        const live = sessions.get(tabId);
        if (live && live.mode === 'waiting_human') {
          live.mode = 'idle';
          live.overlayHidden = true;
          live.note = null;
          live.activity = '';
          void persistSessionState();
          void syncOverlayToTab(live);
          void syncTabGroupPrefix(live.groupId);
          void broadcastStatus();
        }
        reject(new CodedError('TAKEOVER_TIMEOUT', `Timed out waiting for user (${timeoutMs}ms).`));
      }, timeoutMs);
      takeoverWaiters.set(tabId, { resolve, reject, timer });
    });

    const refreshed = sessions.get(tabId);
    if (refreshed) {
      refreshed.mode = 'idle';
      refreshed.overlayHidden = true;
      refreshed.note = null;
      refreshed.activity = '';
      await persistSessionState();
      await syncOverlayToTab(refreshed);
      await syncTabGroupPrefix(refreshed.groupId);
      await broadcastStatus();
    }

    return { tabId, ...result };
  }

  if (command === 'finish_task') {
    const summary = String(args.summary || 'Task complete');
    const detach = Boolean(args.detach);
    const closeTabs = Boolean(args.closeTabs);
    let targetIds: number[];
    if (typeof args.tabId === 'number') {
      targetIds = [args.tabId];
    } else if (sessionKey !== 'default') {
      targetIds = Array.from(sessions.values())
        .filter((s) => s.sessionKey === sessionKey)
        .map((s) => s.tabId);
    } else {
      targetIds = Array.from(sessions.keys());
    }

    for (const tid of targetIds) {
      clearIdleHideTimer(tid);
      if (closeTabs) {
        await detachControlledTab(tid, { ungroup: false, disposeOverlay: false });
        await chrome.tabs.remove(tid).catch(() => {});
      } else if (detach) {
        await detachControlledTab(tid, { ungroup: true, disposeOverlay: true });
      } else {
        const session = sessions.get(tid);
        if (!session) continue;
        session.mode = 'finished';
        session.activeOps = 0;
        session.overlayHidden = false;
        session.note = null;
        session.activity = summary;
        session.lastActivityAt = Date.now();
        await detachDebugger(tid);
        await persistSessionState();
        await syncOverlayToTab(session);
        await syncTabGroupPrefix(session.groupId);
        scheduleIdleHide(tid, FINISHED_LINGER_MS);
      }
    }
    await broadcastStatus();
    return { finished: true, tabIds: targetIds, summary, detached: detach, closed: closeTabs };
  }

  return executeTabAction(command, args, req.grantEpoch, {
    sessionKey,
    groupTitle: requestedGroupTitle
  });
}

async function handleBridgeCommand(socket: WebSocket, req: BrowserCommandRequest): Promise<void> {
  addLocalLog('action', `Running ${req.command}`, typeof req.args.tabId === 'number' ? req.args.tabId : undefined, req.command);
  try {
    const result = await executeBridgeCommand(req);
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: 'command.response',
          response: { id: req.id, ok: true, result }
        } satisfies WireMessage)
      );
    }
  } catch (err) {
    const code = err instanceof CodedError ? err.code : 'EXECUTION_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    addLocalLog('error', `${req.command}: ${message}`, typeof req.args.tabId === 'number' ? req.args.tabId : undefined, req.command);
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: 'command.response',
          response: {
            id: req.id,
            ok: false,
            error: { code, message }
          }
        } satisfies WireMessage)
      );
    }
  }
}

async function toggleShareActiveTab(tabId?: number): Promise<{ shared: boolean; tabId: number }> {
  await ensureInitialized();
  let targetTab: chrome.tabs.Tab | undefined;
  if (tabId !== undefined) {
    targetTab = await chrome.tabs.get(tabId).catch(() => undefined);
  } else {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    targetTab = active;
  }
  if (!targetTab?.id) {
    throw new Error('No active tab found.');
  }

  if (sessions.has(targetTab.id)) {
    await detachControlledTab(targetTab.id, { ungroup: true, disposeOverlay: true });
    return { shared: false, tabId: targetTab.id };
  }

  await attachControlledTab(targetTab.id, { label: '', initialMode: 'idle' });
  await connectBridge();
  return { shared: true, tabId: targetTab.id };
}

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
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'ping', ts: Date.now() } satisfies WireMessage));
    }

    const idleLimitMs = cachedSettings.idleDetachSec * 1000;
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
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'takeover.event',
            tabId,
            profileId: cachedSettings.profileId,
            grantEpoch: session.grantEpoch,
            event: 'detached'
          } satisfies WireMessage)
        );
      }
      await detachControlledTab(tabId, { ungroup: false, disposeOverlay: true });
      return;
    }

    if (changeInfo.status === 'complete' || changeInfo.status === 'loading') {
      if (tab.url) {
        const check = prescreenUrl(tab.url, cachedSettings.blocklist);
        if (!check.allowed) {
          clearIdleHideTimer(tabId);
          session.grantEpoch = ++nextGrantEpoch;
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
        (session.mode === 'working' || session.mode === 'waiting_human' || session.mode === 'finished')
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

  if (msg.type === 'overlay.setPosition') {
    const pos: IndicatorPosition | null =
      msg.position === 'bottom' ? 'bottom' : msg.position === 'top' ? 'top' : null;
    if (!pos) return false;
    void (async () => {
      await ensureInitialized();
      cachedSettings = { ...cachedSettings, indicatorPosition: pos };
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
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'takeover.event',
              tabId,
              profileId: cachedSettings.profileId,
              grantEpoch: session.grantEpoch,
              event: 'detached'
            } satisfies WireMessage)
          );
        }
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
        connected: ws !== null && ws.readyState === WebSocket.OPEN,
        lastError: lastConnectError,
        settings: cachedSettings,
        controlledTabs,
        bridgeState: latestBridgeState,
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
        await detachControlledTab(tid, { ungroup: false, disposeOverlay: false });
        await chrome.tabs.remove(tid).catch(() => {});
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
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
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
      const prevColor = cachedSettings.groupColor;
      const prevPort = cachedSettings.bridgePort;
      cachedSettings = {
        ...cachedSettings,
        ...patch,
        blocklist: Array.isArray(patch.blocklist)
          ? normalizeBlocklist(patch.blocklist)
          : cachedSettings.blocklist
      };

      const toStore: Record<string, unknown> = {
        bridgePort: cachedSettings.bridgePort,
        profileName: cachedSettings.profileName,
        groupColor: cachedSettings.groupColor,
        indicatorPosition: cachedSettings.indicatorPosition ?? 'top',
        allowEvaluate: cachedSettings.allowEvaluate,
        idleDetachSec: cachedSettings.idleDetachSec,
        blocklist: cachedSettings.blocklist
      };
      if (secretOverride) {
        cachedSecretOverride = secretOverride;
        toStore.bridgeSecret = secretOverride;
      }
      await chrome.storage.local.set(toStore);

      if (prevColor !== cachedSettings.groupColor) {
        const seenGroups = new Set<number>();
        for (const s of sessions.values()) {
          if (s.sessionKey === 'default') {
            s.groupColor = cachedSettings.groupColor;
          }
          if (s.groupId >= 0 && s.sessionKey === 'default' && !seenGroups.has(s.groupId)) {
            seenGroups.add(s.groupId);
            await chrome.tabGroups
              .update(s.groupId, { color: cachedSettings.groupColor })
              .catch(() => {});
          }
        }
        await persistSessionState();
      }

      if (prevPort !== cachedSettings.bridgePort || secretOverride) {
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
