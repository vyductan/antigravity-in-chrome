import {
  normalizeBlocklist,
  type ActivityLogEntry,
  type BridgeStateSnapshot,
  type ControlledTabInfo,
  type ExtensionSettings,
  type TabGroupColor
} from '../shared/index.js';

interface PanelStateResponse {
  ok: boolean;
  connected: boolean;
  lastError?: string | null;
  settings: ExtensionSettings;
  controlledTabs: ControlledTabInfo[];
  bridgeState: BridgeStateSnapshot | null;
  localLogs: ActivityLogEntry[];
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const connDot = el<HTMLSpanElement>('connDot');
const connText = el<HTMLSpanElement>('connText');
const pinDefaultBtn = el<HTMLButtonElement>('pinDefaultBtn');
const profileIdValue = el<HTMLElement>('profileIdValue');
const copyProfileBtn = el<HTMLButtonElement>('copyProfileBtn');
const profileNameInput = el<HTMLInputElement>('profileNameInput');
const saveProfileNameBtn = el<HTMLButtonElement>('saveProfileNameBtn');
const shareActiveTabBtn = el<HTMLButtonElement>('shareActiveTabBtn');
const tabCountBadge = el<HTMLSpanElement>('tabCountBadge');
const bulkTabActions = el<HTMLDivElement>('bulkTabActions');
const detachAllBtn = el<HTMLButtonElement>('detachAllBtn');
const closeAllBtn = el<HTMLButtonElement>('closeAllBtn');
const controlledTabsList = el<HTMLDivElement>('controlledTabsList');
const groupColorSelect = el<HTMLSelectElement>('groupColorSelect');
const idleDetachInput = el<HTMLInputElement>('idleDetachInput');
const allowEvaluateToggle = el<HTMLInputElement>('allowEvaluateToggle');
const blocklistTextarea = el<HTMLTextAreaElement>('blocklistTextarea');
const bridgePortInput = el<HTMLInputElement>('bridgePortInput');
const secretOverrideInput = el<HTMLInputElement>('secretOverrideInput');
const saveSettingsBtn = el<HTMLButtonElement>('saveSettingsBtn');
const reconnectBtn = el<HTMLButtonElement>('reconnectBtn');
const settingsStatus = el<HTMLDivElement>('settingsStatus');
const logCountBadge = el<HTMLSpanElement>('logCountBadge');
const logsList = el<HTMLDivElement>('logsList');

let latestState: PanelStateResponse | null = null;
let settingsDirty = false;

async function sendPanelMessage<T = unknown>(msg: Record<string, unknown>): Promise<T> {
  return (await chrome.runtime.sendMessage(msg)) as T;
}

function renderControlledTabs(tabs: ControlledTabInfo[]): void {
  tabCountBadge.textContent = String(tabs.length);
  bulkTabActions.hidden = tabs.length === 0;
  controlledTabsList.replaceChildren();

  if (tabs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No tabs currently controlled by Antigravity.';
    controlledTabsList.appendChild(empty);
    return;
  }

  for (const tab of tabs) {
    const item = document.createElement('div');
    item.className = 'tab-item';

    const top = document.createElement('div');
    top.className = 'tab-top';

    const title = document.createElement('div');
    title.className = 'tab-title';
    title.textContent = tab.title || `Tab ${tab.tabId}`;

    const pill = document.createElement('span');
    const pillClass =
      tab.mode === 'working'
        ? 'pill-working'
        : tab.mode === 'waiting_human'
          ? 'pill-waiting'
          : tab.mode === 'finished'
            ? 'pill-finished'
            : 'pill-idle';
    const pillLabel =
      tab.mode === 'working'
        ? 'working'
        : tab.mode === 'waiting_human'
          ? 'your turn'
          : tab.mode === 'finished'
            ? 'finished'
            : 'active';
    pill.className = `tab-pill ${pillClass}`;
    pill.textContent = pillLabel;

    if (tab.groupTitle && tab.groupTitle !== 'Antigravity') {
      const groupTag = document.createElement('span');
      groupTag.className = 'tab-group-tag';
      groupTag.textContent = tab.groupTitle;
      groupTag.title = tab.groupTitle;
      top.append(title, groupTag, pill);
    } else {
      top.append(title, pill);
    }

    const url = document.createElement('div');
    url.className = 'tab-url';
    url.textContent = tab.url;

    const controls = document.createElement('div');
    controls.className = 'tab-controls';

    const focusBtn = document.createElement('button');
    focusBtn.type = 'button';
    focusBtn.className = 'btn btn-secondary btn-xs';
    focusBtn.textContent = 'Focus';
    focusBtn.addEventListener('click', async () => {
      await chrome.tabs.update(tab.tabId, { active: true }).catch(() => {});
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    });

    const detachBtn = document.createElement('button');
    detachBtn.type = 'button';
    detachBtn.className = 'btn btn-danger btn-xs';
    detachBtn.textContent = 'Detach';
    detachBtn.addEventListener('click', async () => {
      await sendPanelMessage({ type: 'panel.detachTab', tabId: tab.tabId });
      await refreshState();
    });

    if (tab.mode === 'working') {
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'btn btn-danger btn-xs';
      stopBtn.textContent = 'Stop';
      stopBtn.addEventListener('click', async () => {
        await sendPanelMessage({ type: 'panel.stopTab', tabId: tab.tabId });
        await refreshState();
      });
      controls.append(focusBtn, stopBtn, detachBtn);
    } else if (tab.mode === 'waiting_human') {
      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'btn btn-primary btn-xs';
      doneBtn.textContent = 'Done';
      doneBtn.addEventListener('click', async () => {
        await sendPanelMessage({ type: 'panel.resumeTakeover', tabId: tab.tabId });
        await refreshState();
      });
      controls.append(focusBtn, doneBtn, detachBtn);
    } else {
      controls.append(focusBtn, detachBtn);
    }
    item.append(top, url, controls);
    controlledTabsList.appendChild(item);
  }
}

function renderLogs(logs: ActivityLogEntry[]): void {
  const recent = logs.slice(-30).reverse();
  logCountBadge.textContent = String(recent.length);
  logsList.replaceChildren();

  if (recent.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Waiting for activity…';
    logsList.appendChild(empty);
    return;
  }

  for (const entry of recent) {
    const row = document.createElement('div');
    row.className = 'log-item';

    const msg = document.createElement('span');
    msg.className = 'log-msg';
    msg.textContent = entry.message;

    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = new Date(entry.timestamp).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });

    row.append(msg, time);
    logsList.appendChild(row);
  }
}

function renderState(res: PanelStateResponse): void {
  latestState = res;
  connDot.className = `dot ${res.connected ? 'dot-online' : 'dot-offline'}`;
  connText.textContent = res.connected
    ? `Bridge connected (:${res.settings.bridgePort})`
    : res.lastError || `Bridge offline (:${res.settings.bridgePort})`;

  profileIdValue.textContent = res.settings.profileId;

  const isPinned = res.bridgeState?.defaultProfileId === res.settings.profileId;
  pinDefaultBtn.textContent = isPinned ? 'Pinned Default ✓' : 'Pin Default';

  if (!settingsDirty) {
    profileNameInput.value = res.settings.profileName;
    groupColorSelect.value = res.settings.groupColor;
    idleDetachInput.value = String(res.settings.idleDetachSec);
    allowEvaluateToggle.checked = res.settings.allowEvaluate;
    blocklistTextarea.value = res.settings.blocklist.join('\n');
    bridgePortInput.value = String(res.settings.bridgePort);
  }

  renderControlledTabs(res.controlledTabs);
  const logs = res.bridgeState?.recentLogs?.length ? res.bridgeState.recentLogs : res.localLogs;
  renderLogs(logs);
}

async function refreshState(): Promise<void> {
  try {
    const res = await sendPanelMessage<PanelStateResponse>({ type: 'panel.getState' });
    if (res?.ok) {
      renderState(res);
    }
  } catch {
    // ignore if SW restarting
  }
}

for (const input of [
  profileNameInput,
  groupColorSelect,
  idleDetachInput,
  allowEvaluateToggle,
  blocklistTextarea,
  bridgePortInput
]) {
  input.addEventListener('input', () => {
    settingsDirty = true;
  });
  input.addEventListener('change', () => {
    settingsDirty = true;
  });
}

copyProfileBtn.addEventListener('click', async () => {
  if (!latestState) return;
  await navigator.clipboard.writeText(latestState.settings.profileId);
  copyProfileBtn.textContent = 'Copied!';
  window.setTimeout(() => {
    copyProfileBtn.textContent = 'Copy ID';
  }, 1200);
});

saveProfileNameBtn.addEventListener('click', async () => {
  const name = profileNameInput.value.trim() || 'Chrome Profile';
  await sendPanelMessage({
    type: 'panel.updateSettings',
    patch: { profileName: name }
  });
  settingsDirty = false;
  await refreshState();
});

pinDefaultBtn.addEventListener('click', async () => {
  if (!latestState) return;
  const isPinned = latestState.bridgeState?.defaultProfileId === latestState.settings.profileId;
  await sendPanelMessage({
    type: 'panel.setDefaultProfile',
    profileId: isPinned ? null : latestState.settings.profileId
  });
  await refreshState();
});

shareActiveTabBtn.addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  const res = await sendPanelMessage<{ ok: boolean; error?: string }>({
    type: 'panel.shareTab',
    tabId: tab.id
  });
  if (!res?.ok && res?.error) {
    settingsStatus.textContent = res.error;
  }
  await refreshState();
});

detachAllBtn.addEventListener('click', async () => {
  await sendPanelMessage({ type: 'panel.detachAllTabs' });
  await refreshState();
});

closeAllBtn.addEventListener('click', async () => {
  await sendPanelMessage({ type: 'panel.closeAllTabs' });
  await refreshState();
});

saveSettingsBtn.addEventListener('click', async () => {
  const portNum = Number(bridgePortInput.value);
  const idleNum = Number(idleDetachInput.value);
  const patch: Partial<ExtensionSettings> = {
    profileName: profileNameInput.value.trim() || 'Chrome Profile',
    groupColor: (groupColorSelect.value || 'blue') as TabGroupColor,
    idleDetachSec: Number.isFinite(idleNum) && idleNum >= 5 ? Math.round(idleNum) : 30,
    allowEvaluate: allowEvaluateToggle.checked,
    blocklist: normalizeBlocklist(blocklistTextarea.value.split('\n')),
    bridgePort: Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535 ? portNum : 41925
  };
  const secretOverride = secretOverrideInput.value.trim();

  await sendPanelMessage({
    type: 'panel.updateSettings',
    patch,
    ...(secretOverride ? { secretOverride } : {})
  });
  secretOverrideInput.value = '';
  settingsDirty = false;
  settingsStatus.textContent = 'Settings saved.';
  window.setTimeout(() => {
    settingsStatus.textContent = '';
  }, 2200);
  await refreshState();
});

reconnectBtn.addEventListener('click', async () => {
  await sendPanelMessage({ type: 'panel.reconnect' });
  settingsStatus.textContent = 'Reconnecting…';
  window.setTimeout(() => {
    settingsStatus.textContent = '';
    void refreshState();
  }, 900);
});

chrome.runtime.onMessage.addListener((message: unknown) => {
  if (
    message &&
    typeof message === 'object' &&
    (message as { type?: string }).type === 'panel.refresh'
  ) {
    void refreshState();
  }
  return false;
});

void refreshState();
window.setInterval(() => void refreshState(), 2500);
