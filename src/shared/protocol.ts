export type TakeoverMode = 'hidden' | 'idle' | 'working' | 'waiting_human' | 'finished';

export type TabGroupColor =
  'blue' | 'orange' | 'purple' | 'cyan' | 'green' | 'pink' | 'red' | 'yellow' | 'grey';

export interface ControlledTabInfo {
  tabId: number;
  windowId: number;
  title: string;
  url: string;
  active: boolean;
  groupId: number;
  groupTitle?: string;
  groupColor?: TabGroupColor;
  grantEpoch: number;
  mode: TakeoverMode;
  activity: string;
  note?: string | null;
  profileId?: string;
  profileName?: string;
}

export interface BrowserSummaryTab {
  tabId: number;
  windowId: number;
  title: string;
  url: string;
  active: boolean;
  groupId: number;
  groupTitle?: string;
  groupColor?: TabGroupColor;
  controlled: boolean;
  profileId?: string;
  profileName?: string;
}

export type IndicatorPosition = 'top' | 'bottom';

export interface ExtensionSettings {
  bridgePort: number;
  profileId: string;
  profileName: string;
  groupColor: TabGroupColor;
  indicatorPosition?: IndicatorPosition;
  allowEvaluate: boolean;
  idleDetachSec: number;
  blocklist: string[];
}

export interface ExtensionStatus {
  extensionId: string;
  profileId: string;
  profileName: string;
  version: string;
  groupId: number | null;
  groupColor: TabGroupColor;
  allowEvaluate: boolean;
  controlledTabs: ControlledTabInfo[];
  blocklist: string[];
  updatedAt: number;
}

export interface ConnectedProfileInfo {
  profileId: string;
  profileName: string;
  extensionId: string;
  connected: boolean;
  isDefault: boolean;
  allowEvaluate: boolean;
  controlledTabCount: number;
  lastSeenAt: number;
  status: ExtensionStatus | null;
}

export interface ActivityLogEntry {
  id: string;
  timestamp: number;
  level: 'info' | 'action' | 'warn' | 'error';
  message: string;
  tabId?: number;
  profileId?: string;
  command?: string;
}

export interface BridgeStateSnapshot {
  extensionConnected: boolean;
  defaultProfileId: string | null;
  profiles: ConnectedProfileInfo[];
  recentLogs: ActivityLogEntry[];
}

export type BrowserCommandName =
  | 'list_tabs'
  | 'open_tab'
  | 'attach_tab'
  | 'detach_tab'
  | 'close_tab'
  | 'navigate'
  | 'history'
  | 'snapshot'
  | 'screenshot'
  | 'click'
  | 'hover'
  | 'drag'
  | 'type'
  | 'press_key'
  | 'scroll'
  | 'select_option'
  | 'upload_file'
  | 'batch'
  | 'resize_window'
  | 'get_page_text'
  | 'request_human_takeover'
  | 'diagnostics'
  | 'evaluate'
  | 'finish_task';

export type BatchStep =
  | { action: 'navigate'; url: string }
  | { action: 'wait'; ms?: number; text?: string; selector?: string; timeoutMs?: number }
  | {
      action: 'click';
      ref?: string;
      selector?: string;
      x?: number;
      y?: number;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
      focus?: boolean;
    }
  | { action: 'hover'; ref?: string; selector?: string; x?: number; y?: number }
  | {
      action: 'drag';
      fromRef?: string;
      fromSelector?: string;
      fromX?: number;
      fromY?: number;
      toRef?: string;
      toSelector?: string;
      toX?: number;
      toY?: number;
      steps?: number;
    }
  | {
      action: 'type';
      text: string;
      ref?: string;
      selector?: string;
      clear?: boolean;
      submit?: boolean;
      mode?: 'auto' | 'cdp' | 'react';
    }
  | { action: 'press_key'; key: string; modifiers?: string[] }
  | {
      action: 'scroll';
      direction?: 'down' | 'up' | 'left' | 'right';
      amount?: number;
      ref?: string;
      selector?: string;
    }
  | { action: 'select_option'; ref?: string; selector?: string; value?: string; label?: string }
  | {
      action: 'snapshot';
      interactiveOnly?: boolean;
      selector?: string;
      inViewportOnly?: boolean;
      textFilter?: string;
      maxNodes?: number;
      includeElements?: boolean;
    };

export interface BrowserCommandRequest {
  id: string;
  command: BrowserCommandName;
  args: Record<string, unknown>;
  profileId?: string;
  sessionId?: string;
  groupTitle?: string;
  grantEpoch?: number;
  timeoutMs?: number;
}

export interface BrowserCommandResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code: string;
    message: string;
  };
}

export type WireMessage =
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number }
  | { type: 'extension.status'; status: ExtensionStatus }
  | { type: 'profile.setDefault'; profileId: string | null }
  | { type: 'command.request'; request: BrowserCommandRequest }
  | { type: 'command.response'; response: BrowserCommandResponse }
  | {
      type: 'takeover.event';
      tabId: number;
      profileId?: string;
      grantEpoch?: number;
      event: 'stopped' | 'resumed' | 'detached';
    }
  | { type: 'log.append'; entry: ActivityLogEntry }
  | { type: 'bridge.state'; state: BridgeStateSnapshot };

export type OverlayOutboundMessage =
  | { type: 'overlay.openSidePanel' }
  | { type: 'overlay.setPosition'; position: IndicatorPosition }
  | { type: 'overlay.event'; event: 'stopped' | 'resumed' | 'detached' }
  | { type: 'overlay.error'; message: string; source?: string };
