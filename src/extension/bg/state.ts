import {
  DEFAULT_BLOCKLIST_PATTERNS,
  createWaiterRegistry,
  normalizeBlocklist,
  randomNonceHex,
  sanitizeGroupTitle,
  scrubSensitiveUrl,
  type ActivityLogEntry,
  type BridgeStateSnapshot,
  type ControlledTabInfo,
  type ExtensionSettings,
  type ExtensionStatus,
  type TabGroupColor,
  type TakeoverMode
} from '../../shared/index.js';

export const KEEPALIVE_ALARM = 'agy-chrome-keepalive';
export const MENU_SHARE_ID = 'agy-chrome-share-tab';
export const OVERLAY_IDLE_LINGER_MS = 2200;
export const FINISHED_LINGER_MS = 3500;
export const IDLE_SESSION_DETACH_MS = 30 * 60 * 1000;

export const DEFAULT_SETTINGS: ExtensionSettings = {
  bridgePort: 41925,
  profileId: '',
  profileName: 'Chrome Profile',
  groupColor: 'blue',
  indicatorPosition: 'top',
  allowEvaluate: false,
  idleDetachSec: 30,
  blocklist: [...DEFAULT_BLOCKLIST_PATTERNS]
};

export interface ControlledSession {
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
  restoreAutoDiscardable?: boolean;
}

export interface PersistedSessionRecord {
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
  restoreAutoDiscardable?: boolean;
}

export class CodedError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export const bgState: {
  cachedSettings: ExtensionSettings;
  cachedSecretOverride: string | null;
  initializedPromise: Promise<void> | null;
  ws: WebSocket | null;
  connectInFlight: Promise<void> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
  nextRetryAllowedAt: number;
  lastConnectError: string | null;
  latestBridgeState: BridgeStateSnapshot | null;
  nextGrantEpoch: number;
  offscreenState: 'idle' | 'creating' | 'open' | 'closing';
} = {
  cachedSettings: { ...DEFAULT_SETTINGS },
  cachedSecretOverride: null,
  initializedPromise: null,
  ws: null,
  connectInFlight: null,
  reconnectTimer: null,
  reconnectAttempt: 0,
  nextRetryAllowedAt: 0,
  lastConnectError: null,
  latestBridgeState: null,
  nextGrantEpoch: 1,
  offscreenState: 'idle'
};

export const sessions = new Map<number, ControlledSession>();
export const groupingInFlight = new Set<number>();
export const idleHideTimers = new Map<number, ReturnType<typeof setTimeout>>();
export const takeoverWaiters = createWaiterRegistry<{ resumed: boolean }>();
export const localLogs: ActivityLogEntry[] = [];

export function addLocalLog(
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
    profileId: bgState.cachedSettings.profileId || undefined,
    command
  });
  if (localLogs.length > 100) {
    localLogs.splice(0, localLogs.length - 100);
  }
}

export async function persistSessionState(): Promise<void> {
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
    lastActivityAt: s.lastActivityAt,
    restoreAutoDiscardable: s.restoreAutoDiscardable
  }));
  await chrome.storage.session
    .set({
      controlledSessions: list,
      nextGrantEpoch: bgState.nextGrantEpoch
    })
    .catch(() => {});
}

export async function loadStateFromStorage(): Promise<void> {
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

  bgState.cachedSettings = {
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

  bgState.cachedSecretOverride =
    typeof stored.bridgeSecret === 'string' && stored.bridgeSecret.trim()
      ? stored.bridgeSecret.trim()
      : null;

  const sessData = await chrome.storage.session
    .get(['controlledSessions', 'nextGrantEpoch'])
    .catch(() => ({}) as Record<string, unknown>);

  if (
    typeof sessData.nextGrantEpoch === 'number' &&
    sessData.nextGrantEpoch > bgState.nextGrantEpoch
  ) {
    bgState.nextGrantEpoch = sessData.nextGrantEpoch;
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
          sessionKey:
            typeof rec.sessionKey === 'string' && rec.sessionKey ? rec.sessionKey : 'default',
          groupTitle: sanitizeGroupTitle(rec.groupTitle),
          groupColor: (rec.groupColor || bgState.cachedSettings.groupColor) as TabGroupColor,
          grantEpoch: rec.grantEpoch,
          mode: restoredMode,
          activeOps: 0,
          overlayHidden: true,
          activity: restoredMode === 'finished' ? rec.activity : '',
          note: null,
          lastDebuggerActivityAt: rec.lastDebuggerActivityAt || now,
          lastActivityAt: rec.lastActivityAt || rec.lastDebuggerActivityAt || now,
          restoreAutoDiscardable: rec.restoreAutoDiscardable
        });
      }
    }
  }
}

export async function ensureInitialized(): Promise<void> {
  if (!bgState.initializedPromise) {
    bgState.initializedPromise = loadStateFromStorage();
  }
  await bgState.initializedPromise;
}

export async function loadPairingConfig(): Promise<{ port: number; secret: string } | null> {
  if (bgState.cachedSecretOverride) {
    return { port: bgState.cachedSettings.bridgePort, secret: bgState.cachedSecretOverride };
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
            : bgState.cachedSettings.bridgePort,
        secret: data.secret.trim()
      };
    }
  } catch {
    // local-secret.json not generated yet
  }
  return null;
}

export async function ensureOffscreenDocument(): Promise<void> {
  if (bgState.offscreenState === 'creating' || bgState.offscreenState === 'open') return;
  bgState.offscreenState = 'creating';
  try {
    const exists = await chrome.offscreen.hasDocument();
    if (!exists) {
      await chrome.offscreen.createDocument({
        url: 'offscreen/index.html',
        reasons: [chrome.offscreen.Reason.BLOBS],
        justification: 'Maintain active loopback connection during Antigravity browser control.'
      });
    }
    bgState.offscreenState = 'open';
  } catch {
    bgState.offscreenState = 'idle';
  }
}

export async function closeOffscreenIfUnused(): Promise<void> {
  if (sessions.size > 0) return;
  if (bgState.offscreenState === 'closing' || bgState.offscreenState === 'idle') return;
  bgState.offscreenState = 'closing';
  try {
    const exists = await chrome.offscreen.hasDocument();
    if (exists) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // ignore
  } finally {
    bgState.offscreenState = 'idle';
  }
}

export async function buildControlledTabInfos(): Promise<ControlledTabInfo[]> {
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
      profileId: bgState.cachedSettings.profileId,
      profileName: bgState.cachedSettings.profileName
    });
  }
  return list;
}

export async function buildExtensionStatus(): Promise<ExtensionStatus> {
  const controlledTabs = await buildControlledTabInfos();
  const groupId = controlledTabs.find((t) => t.groupId >= 0)?.groupId ?? null;
  return {
    extensionId: chrome.runtime.id,
    profileId: bgState.cachedSettings.profileId,
    profileName: bgState.cachedSettings.profileName,
    version: chrome.runtime.getManifest().version,
    groupId,
    groupColor: bgState.cachedSettings.groupColor,
    allowEvaluate: bgState.cachedSettings.allowEvaluate,
    controlledTabs,
    blocklist: bgState.cachedSettings.blocklist,
    updatedAt: Date.now()
  };
}
