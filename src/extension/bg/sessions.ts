import {
  DEFAULT_TAB_GROUP_TITLE,
  computeTabGroupStatus,
  formatGroupTitleWithStatus,
  pickSessionGroupColor,
  prescreenUrl,
  sanitizeGroupTitle,
  selectReusableTabCandidate,
  type TabGroupColor,
  type TakeoverMode
} from '../../shared/index.js';
import { clearTabCdpState, detachDebugger } from '../cdp.js';
import { broadcastStatus, connectBridge, sendTakeoverEvent } from './bridge.js';
import {
  CodedError,
  OVERLAY_IDLE_LINGER_MS,
  bgState,
  closeOffscreenIfUnused,
  ensureInitialized,
  ensureOffscreenDocument,
  groupingInFlight,
  idleHideTimers,
  persistSessionState,
  sessions,
  takeoverWaiters,
  type ControlledSession
} from './state.js';

export function clearIdleHideTimer(tabId: number): void {
  const timer = idleHideTimers.get(tabId);
  if (timer !== undefined) {
    clearTimeout(timer);
    idleHideTimers.delete(tabId);
  }
}

export function scheduleIdleHide(tabId: number, delayMs: number): void {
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

export async function syncTabGroupPrefix(groupId: number): Promise<void> {
  if (groupId < 0) return;
  const members = Array.from(sessions.values()).filter((s) => s.groupId === groupId);
  if (members.length === 0) return;

  const status = computeTabGroupStatus(members.map((m) => m.mode));
  const baseTitle = members[0].groupTitle || DEFAULT_TAB_GROUP_TITLE;
  const nextTitle = formatGroupTitleWithStatus(baseTitle, status);

  const current = await chrome.tabGroups.get(groupId).catch(() => null);
  if (!current) return;
  if (current.title !== nextTitle) {
    await chrome.tabGroups.update(groupId, { title: nextTitle }).catch(() => {});
  }
}

export async function ensureTabInSessionGroup(
  tabId: number,
  windowId: number,
  sessionKey: string,
  requestedTitle?: string
): Promise<{ groupId: number; groupTitle: string; groupColor: TabGroupColor }> {
  groupingInFlight.add(tabId);
  try {
    const hasExplicitTitle = typeof requestedTitle === 'string' && requestedTitle.trim().length > 0;
    const windowSessions = Array.from(sessions.values()).filter((s) => s.windowId === windowId);
    const sameSessionMatch = windowSessions.find(
      (s) => s.sessionKey === sessionKey && s.groupId >= 0
    );

    let targetGroupId: number | null = null;
    let baseTitle = hasExplicitTitle ? sanitizeGroupTitle(requestedTitle) : DEFAULT_TAB_GROUP_TITLE;
    let color: TabGroupColor = bgState.cachedSettings.groupColor;

    if (sameSessionMatch) {
      const liveGroup = await chrome.tabGroups.get(sameSessionMatch.groupId).catch(() => null);
      if (liveGroup) {
        targetGroupId = liveGroup.id;
        baseTitle = hasExplicitTitle
          ? sanitizeGroupTitle(requestedTitle)
          : sameSessionMatch.groupTitle || DEFAULT_TAB_GROUP_TITLE;
        color =
          sameSessionMatch.groupColor ||
          (liveGroup.color as TabGroupColor) ||
          bgState.cachedSettings.groupColor;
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
      }
      color =
        sessionKey === 'default'
          ? bgState.cachedSettings.groupColor
          : pickSessionGroupColor(bgState.cachedSettings.groupColor, usedColors);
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

export async function syncOverlayToTab(session: ControlledSession): Promise<void> {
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
      position: bgState.cachedSettings.indicatorPosition ?? 'top'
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

export async function setOverlayCaptureHidden(tabId: number, hidden: boolean): Promise<void> {
  await Promise.race([
    chrome.tabs.sendMessage(tabId, { type: 'overlay.captureHidden', hidden }).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 250))
  ]);
}

export async function sendPointerToTab(
  tabId: number,
  pointer: { kind: 'move' | 'down' | 'up'; x: number; y: number; tag?: string }
): Promise<number> {
  try {
    const res = (await chrome.tabs.sendMessage(tabId, { type: 'overlay.pointer', pointer })) as
      { durationMs?: number } | undefined;
    return typeof res?.durationMs === 'number' ? res.durationMs : 0;
  } catch {
    return 0;
  }
}

export async function withWorkingState<T>(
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

export async function resetSessionToIdle(session: ControlledSession): Promise<void> {
  session.mode = 'idle';
  session.overlayHidden = true;
  session.note = null;
  session.activity = '';
  session.lastActivityAt = Date.now();
  await persistSessionState();
  await syncOverlayToTab(session);
  await syncTabGroupPrefix(session.groupId);
  await broadcastStatus();
}

export async function stopTabExecution(tabId: number): Promise<void> {
  clearIdleHideTimer(tabId);
  const session = sessions.get(tabId);
  if (!session) return;

  session.grantEpoch = ++bgState.nextGrantEpoch;
  session.activeOps = 0;
  takeoverWaiters.reject(
    tabId,
    new CodedError('ACTION_STOPPED', `Action on tab ${tabId} was stopped by user.`)
  );
  await detachDebugger(tabId);
  sendTakeoverEvent(tabId, session.grantEpoch, 'stopped');
  await resetSessionToIdle(session);
}

export async function resumeHumanTakeover(tabId: number): Promise<void> {
  clearIdleHideTimer(tabId);
  const session = sessions.get(tabId);
  if (!session) return;

  takeoverWaiters.resolve(tabId, { resumed: true });
  sendTakeoverEvent(tabId, session.grantEpoch, 'resumed');
  await resetSessionToIdle(session);
}

export async function attachControlledTab(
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
    const check = prescreenUrl(tab.url, bgState.cachedSettings.blocklist);
    if (!check.allowed) {
      throw new CodedError('URL_BLOCKED', check.reason || 'URL blocked by safety policy.');
    }
  }

  const label = opts.label ?? '';
  const initialMode = opts.initialMode ?? 'idle';
  const sessionKey = opts.sessionKey?.trim() || 'default';
  const existing = sessions.get(tabId);
  const targetSessionKey = existing && sessionKey === 'default' ? existing.sessionKey : sessionKey;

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
    if (tab.autoDiscardable !== false) {
      await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
    }
    await persistSessionState();
    await syncOverlayToTab(existing);
    await syncTabGroupPrefix(existing.groupId);
    return existing;
  }

  const restoreAutoDiscardable = tab.autoDiscardable !== false;
  if (restoreAutoDiscardable) {
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
  }

  const session: ControlledSession = {
    tabId,
    windowId: tab.windowId,
    groupId: groupInfo.groupId,
    sessionKey: targetSessionKey,
    groupTitle: groupInfo.groupTitle,
    groupColor: groupInfo.groupColor,
    grantEpoch: ++bgState.nextGrantEpoch,
    mode: initialMode,
    activeOps: 0,
    overlayHidden: initialMode === 'idle' || initialMode === 'hidden',
    activity: label,
    note: null,
    lastDebuggerActivityAt: now,
    lastActivityAt: now,
    restoreAutoDiscardable
  };

  sessions.set(tabId, session);
  await ensureOffscreenDocument();
  await persistSessionState();
  await syncOverlayToTab(session);
  await syncTabGroupPrefix(session.groupId);
  await broadcastStatus();
  return session;
}

export async function detachControlledTab(
  tabId: number,
  opts: { ungroup?: boolean; disposeOverlay?: boolean } = {}
): Promise<void> {
  clearIdleHideTimer(tabId);
  const session = sessions.get(tabId);
  const prevGroupId = session?.groupId;
  if (session) {
    session.grantEpoch = ++bgState.nextGrantEpoch; // monotonically invalidate in-flight batches
    sessions.delete(tabId);
  }

  takeoverWaiters.reject(tabId, new CodedError('TAB_DETACHED', `Tab ${tabId} was detached.`));

  await detachDebugger(tabId);
  clearTabCdpState(tabId);

  if (opts.disposeOverlay !== false) {
    await chrome.tabs.sendMessage(tabId, { type: 'overlay.dispose' }).catch(() => {});
  }

  if (opts.ungroup !== false) {
    await chrome.tabs.ungroup([tabId]).catch(() => {});
  }

  if (opts.disposeOverlay !== false && session?.restoreAutoDiscardable !== false) {
    await chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
  }

  if (prevGroupId !== undefined && prevGroupId >= 0) {
    await syncTabGroupPrefix(prevGroupId);
  }

  await persistSessionState();
  await closeOffscreenIfUnused();
  await broadcastStatus();
}

export async function closeControlledTab(tabId: number): Promise<void> {
  await detachControlledTab(tabId, { ungroup: false, disposeOverlay: false });
  await chrome.tabs.remove(tabId).catch(() => {});
}

export async function assertTabReady(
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
    const check = prescreenUrl(tab.url, bgState.cachedSettings.blocklist);
    if (!check.allowed) {
      throw new CodedError('URL_BLOCKED', check.reason || 'Current tab URL is blocked.');
    }
  }

  session.lastDebuggerActivityAt = Date.now();
  return session;
}

export async function waitForTabLoadComplete(tabId: number, timeoutMs = 20_000): Promise<void> {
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

export async function toggleShareActiveTab(
  tabId?: number
): Promise<{ shared: boolean; tabId: number }> {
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

export async function findReusableTabForOpen(
  targetUrl: string,
  sessionKey: string
): Promise<ControlledSession | null> {
  const candidates: Array<{
    tabId: number;
    sessionKey: string;
    activeOps: number;
    mode: TakeoverMode;
    url: string;
    lastActivityAt: number;
  }> = [];

  for (const s of sessions.values()) {
    const tab = await chrome.tabs.get(s.tabId).catch(() => null);
    if (!tab || tab.id === undefined) continue;
    candidates.push({
      tabId: s.tabId,
      sessionKey: s.sessionKey,
      activeOps: s.activeOps,
      mode: s.mode,
      url: tab.url || '',
      lastActivityAt: s.lastActivityAt
    });
  }

  const pickedId = selectReusableTabCandidate(candidates, targetUrl, sessionKey);
  return pickedId !== null ? (sessions.get(pickedId) ?? null) : null;
}
