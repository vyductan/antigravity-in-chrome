import {
  randomNonceHex,
  signRequestHeaders,
  signWsConnectQuery,
  type BrowserCommandRequest,
  type WireMessage
} from '../../shared/index.js';
import {
  addLocalLog,
  bgState,
  buildExtensionStatus,
  ensureInitialized,
  loadPairingConfig
} from './state.js';

export type BridgeCommandHandler = (socket: WebSocket, req: BrowserCommandRequest) => Promise<void>;

let commandHandler: BridgeCommandHandler | null = null;

export function setBridgeCommandHandler(handler: BridgeCommandHandler): void {
  commandHandler = handler;
}

export function reportRuntimeError(message: string, tabId?: number, command?: string): void {
  const trimmed = (message || 'Unknown error').trim().slice(0, 500);
  addLocalLog('error', trimmed, tabId, command);
  if (bgState.ws && bgState.ws.readyState === WebSocket.OPEN) {
    bgState.ws.send(
      JSON.stringify({
        type: 'log.append',
        entry: {
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          level: 'error',
          message: trimmed,
          tabId,
          profileId: bgState.cachedSettings.profileId || undefined,
          command
        }
      } satisfies WireMessage)
    );
  }
}

export function sendTakeoverEvent(
  tabId: number,
  grantEpoch: number,
  event: 'stopped' | 'resumed' | 'detached'
): void {
  if (bgState.ws && bgState.ws.readyState === WebSocket.OPEN) {
    bgState.ws.send(
      JSON.stringify({
        type: 'takeover.event',
        tabId,
        profileId: bgState.cachedSettings.profileId,
        grantEpoch,
        event
      } satisfies WireMessage)
    );
  }
}

export async function broadcastStatus(): Promise<void> {
  const status = await buildExtensionStatus();
  if (bgState.ws && bgState.ws.readyState === WebSocket.OPEN) {
    bgState.ws.send(JSON.stringify({ type: 'extension.status', status } satisfies WireMessage));
  }
  void chrome.runtime.sendMessage({ type: 'panel.refresh' }).catch(() => {});
}

export function scheduleReconnect(): void {
  if (bgState.reconnectTimer !== null) return;
  const delays = [2000, 5000, 10000, 15000, 30000];
  const delay = delays[Math.min(bgState.reconnectAttempt, delays.length - 1)];
  bgState.reconnectAttempt += 1;
  bgState.nextRetryAllowedAt = Date.now() + delay;
  bgState.reconnectTimer = setTimeout(() => {
    bgState.reconnectTimer = null;
    void connectBridge(false);
  }, delay);
}

export async function probeBridgeHealth(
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

export async function connectBridge(forceReconnect = false): Promise<void> {
  if (bgState.connectInFlight) {
    if (!forceReconnect) {
      return bgState.connectInFlight;
    }
    await bgState.connectInFlight.catch(() => {});
  }

  const run = (async () => {
    await ensureInitialized();

    if (forceReconnect) {
      bgState.reconnectAttempt = 0;
      bgState.nextRetryAllowedAt = 0;
    } else if (Date.now() < bgState.nextRetryAllowedAt) {
      return;
    }

    if (forceReconnect && bgState.ws) {
      try {
        bgState.ws.close(1000, 'Manual reconnect');
      } catch {
        // ignore
      }
      bgState.ws = null;
    }

    if (
      bgState.ws &&
      (bgState.ws.readyState === WebSocket.OPEN || bgState.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    if (bgState.reconnectTimer !== null) {
      clearTimeout(bgState.reconnectTimer);
      bgState.reconnectTimer = null;
    }

    const pairing = await loadPairingConfig();
    if (!pairing) {
      return;
    }

    const probe = await probeBridgeHealth(pairing.port, pairing.secret);
    if (!probe.ok) {
      bgState.lastConnectError =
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
      profileId: bgState.cachedSettings.profileId,
      ts,
      nonce
    });

    const wsUrl = `ws://127.0.0.1:${pairing.port}/ws?role=extension&profileId=${encodeURIComponent(
      bgState.cachedSettings.profileId
    )}&profileName=${encodeURIComponent(bgState.cachedSettings.profileName)}&ts=${encodeURIComponent(
      ts
    )}&nonce=${encodeURIComponent(nonce)}&sig=${encodeURIComponent(sig)}`;

    try {
      const socket = new WebSocket(wsUrl);
      bgState.ws = socket;

      socket.addEventListener('open', () => {
        if (bgState.ws !== socket) return;
        bgState.reconnectAttempt = 0;
        bgState.nextRetryAllowedAt = 0;
        bgState.lastConnectError = null;
        addLocalLog('info', `Connected to bridge (:${pairing.port})`);
        void broadcastStatus();
      });

      socket.addEventListener('message', (event) => {
        if (bgState.ws !== socket) return;
        let msg: WireMessage;
        try {
          msg = JSON.parse(String(event.data)) as WireMessage;
        } catch {
          return;
        }

        if (msg.type === 'pong') return;
        if (msg.type === 'bridge.state') {
          bgState.latestBridgeState = msg.state;
          void chrome.runtime.sendMessage({ type: 'panel.refresh' }).catch(() => {});
          return;
        }

        if (msg.type === 'command.request' && commandHandler) {
          void commandHandler(socket, msg.request);
        }
      });

      socket.addEventListener('close', () => {
        if (bgState.ws === socket) {
          bgState.ws = null;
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

  bgState.connectInFlight = run;
  try {
    await run;
  } finally {
    if (bgState.connectInFlight === run) {
      bgState.connectInFlight = null;
    }
  }
}
