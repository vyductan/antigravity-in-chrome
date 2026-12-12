import crypto from 'node:crypto';
import http from 'node:http';
import { URL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  buildAuthCanonical,
  hmacSha256Hex,
  sha256Hex,
  signRequestHeaders,
  signWsConnectQuery,
  timingSafeEqualHex,
  verifyTimestampWindow,
  type ActivityLogEntry,
  type BridgeStateSnapshot,
  type BrowserCommandName,
  type BrowserCommandRequest,
  type BrowserSummaryTab,
  type ConnectedProfileInfo,
  type ExtensionStatus,
  type WireMessage
} from '../shared/index.js';
import { persistAllowedExtensionId, type BridgeConfig } from './config.js';

export interface BridgeTransport {
  sendCommand(
    command: BrowserCommandName,
    args?: Record<string, unknown>,
    timeoutMs?: number,
    profileId?: string
  ): Promise<unknown>;
  getState(): Promise<BridgeStateSnapshot>;
  setDefaultProfile(profileId: string | null): Promise<BridgeStateSnapshot>;
  close(): Promise<void>;
}

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
  ownerSocket: WebSocket | 'local';
  profileId: string;
}

interface ExtensionConnection {
  profileId: string;
  profileName: string;
  extensionId: string;
  ws: WebSocket;
  status: ExtensionStatus | null;
  lastSeenAt: number;
}

const EXTENSION_ORIGIN_RX = /^chrome-extension:\/\/([a-p]{32})$/i;
const MAX_NONCES = 10_000;
const NONCE_TTL_MS = 60_000;
const MAX_LOGS = 200;

function extractChromeExtensionId(origin: string | undefined): string | null {
  if (!origin) return null;
  const match = origin.trim().match(EXTENSION_ORIGIN_RX);
  return match ? match[1].toLowerCase() : null;
}

function isDisallowedOriginOrFetchSite(req: http.IncomingMessage): {
  blocked: boolean;
  reason?: string;
  extensionId: string | null;
} {
  const origin = req.headers.origin;
  const secFetchSite = String(req.headers['sec-fetch-site'] || '')
    .trim()
    .toLowerCase();
  const extensionId = extractChromeExtensionId(origin);

  if (origin && !extensionId) {
    return { blocked: true, reason: 'Forbidden origin', extensionId: null };
  }

  if ((secFetchSite === 'cross-site' || secFetchSite === 'same-site') && !extensionId) {
    return { blocked: true, reason: 'Forbidden cross-site fetch', extensionId: null };
  }

  return { blocked: false, extensionId };
}

function readHeaderString(req: http.IncomingMessage, key: string): string {
  const val = req.headers[key.toLowerCase()];
  if (Array.isArray(val)) return val[0] ?? '';
  return typeof val === 'string' ? val : '';
}

function readHttpBody(req: http.IncomingMessage, limitBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

export class AntigravityHubServer implements BridgeTransport {
  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly extensions = new Map<string, ExtensionConnection>();
  private readonly tabOwnerProfile = new Map<number, string>();
  private readonly mcpClients = new Set<WebSocket>();
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private readonly seenNonces = new Map<string, number>();
  private readonly recentLogs: ActivityLogEntry[] = [];
  private readonly startedAt = Date.now();
  private readonly recentAuthFailures: Array<{
    timestamp: number;
    status: number;
    path: string;
    reason: string;
  }> = [];
  private defaultProfileId: string | null = null;
  private actualPort: number;

  constructor(private readonly config: BridgeConfig) {
    this.actualPort = config.port;
    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 16 * 1024 * 1024
    });

    this.server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    });
  }

  getPort(): number {
    return this.actualPort;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off('error', onError);
        const addr = this.server.address();
        if (addr && typeof addr === 'object') {
          this.actualPort = addr.port;
        }
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.config.port, this.config.host);
    });
  }

  async close(): Promise<void> {
    for (const [id, pending] of this.pendingCommands.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Bridge hub shutting down'));
      this.pendingCommands.delete(id);
    }
    for (const conn of this.extensions.values()) {
      try {
        conn.ws.close(1001, 'Hub shutting down');
      } catch {
        // ignore
      }
    }
    for (const ws of this.mcpClients) {
      try {
        ws.close(1001, 'Hub shutting down');
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private consumeNonce(nonce: string): boolean {
    const clean = nonce.trim().toLowerCase();
    if (!/^[0-9a-f]{16,128}$/.test(clean)) {
      return false;
    }
    const now = Date.now();
    if (this.seenNonces.size >= 2000) {
      for (const [k, exp] of this.seenNonces.entries()) {
        if (exp <= now) {
          this.seenNonces.delete(k);
        }
      }
    }
    const existingExp = this.seenNonces.get(clean);
    if (existingExp !== undefined && existingExp > now) {
      return false;
    }
    if (this.seenNonces.size >= MAX_NONCES) {
      const oldestKey = this.seenNonces.keys().next().value;
      if (oldestKey !== undefined) {
        this.seenNonces.delete(oldestKey);
      }
    }
    this.seenNonces.set(clean, now + NONCE_TTL_MS);
    return true;
  }

  private async verifyHttpHmac(
    req: http.IncomingMessage,
    requestPath: string,
    body: string
  ): Promise<boolean> {
    const ts = readHeaderString(req, 'x-agy-ts');
    const nonce = readHeaderString(req, 'x-agy-nonce');
    const sig = readHeaderString(req, 'x-agy-sig');
    if (!ts || !nonce || !sig) return false;
    if (!verifyTimestampWindow(ts)) return false;

    const bodyHash = await sha256Hex(body);
    const canonical = buildAuthCanonical({
      method: req.method || 'GET',
      path: requestPath,
      ts,
      nonce,
      bodyHash
    });
    const expected = await hmacSha256Hex(this.config.secret, canonical);
    if (!timingSafeEqualHex(sig, expected)) {
      return false;
    }
    return this.consumeNonce(nonce);
  }

  private appendLog(entry: Omit<ActivityLogEntry, 'id' | 'timestamp'>): void {
    const full: ActivityLogEntry = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      ...entry
    };
    this.recentLogs.push(full);
    if (this.recentLogs.length > MAX_LOGS) {
      this.recentLogs.splice(0, this.recentLogs.length - MAX_LOGS);
    }
  }

  private recordAuthFailure(status: number, rawPath: string, reason: string): void {
    const cleanPath = rawPath.split('?')[0] || '/';
    this.recentAuthFailures.push({
      timestamp: Date.now(),
      status,
      path: cleanPath,
      reason
    });
    if (this.recentAuthFailures.length > 20) {
      this.recentAuthFailures.splice(0, this.recentAuthFailures.length - 20);
    }
  }

  private sendWs(ws: WebSocket, msg: WireMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private getConnectedProfiles(): ExtensionConnection[] {
    const list: ExtensionConnection[] = [];
    for (const conn of this.extensions.values()) {
      if (conn.ws.readyState === WebSocket.OPEN) {
        list.push(conn);
      }
    }
    return list;
  }

  private snapshot(): BridgeStateSnapshot {
    const profiles: ConnectedProfileInfo[] = [];
    for (const conn of this.getConnectedProfiles()) {
      profiles.push({
        profileId: conn.profileId,
        profileName: conn.profileName,
        extensionId: conn.extensionId,
        connected: true,
        isDefault: this.defaultProfileId === conn.profileId,
        allowEvaluate: conn.status?.allowEvaluate ?? false,
        controlledTabCount: conn.status?.controlledTabs.length ?? 0,
        lastSeenAt: conn.lastSeenAt,
        status: conn.status
      });
    }
    return {
      extensionConnected: profiles.length > 0,
      defaultProfileId: this.defaultProfileId,
      profiles,
      recentLogs: [...this.recentLogs]
    };
  }

  private broadcastState(): void {
    const state = this.snapshot();
    const msg: WireMessage = { type: 'bridge.state', state };
    for (const conn of this.getConnectedProfiles()) {
      this.sendWs(conn.ws, msg);
    }
    for (const mcpWs of this.mcpClients) {
      this.sendWs(mcpWs, msg);
    }
  }

  async getState(): Promise<BridgeStateSnapshot> {
    return this.snapshot();
  }

  async setDefaultProfile(profileId: string | null): Promise<BridgeStateSnapshot> {
    if (profileId === null || profileId.trim() === '') {
      this.defaultProfileId = null;
    } else {
      const target = this.resolveProfileByIdentifier(profileId);
      this.defaultProfileId = target.profileId;
    }
    this.broadcastState();
    return this.snapshot();
  }

  async sendCommand(
    command: BrowserCommandName,
    args: Record<string, unknown> = {},
    timeoutMs = 30_000,
    profileId?: string
  ): Promise<unknown> {
    const request: BrowserCommandRequest = {
      id: crypto.randomUUID(),
      command,
      args,
      ...(profileId ? { profileId } : {}),
      timeoutMs
    };
    return this.dispatchCommandToExtension(request, 'local');
  }

  private formatConnectedProfilesHint(): string {
    const connected = this.getConnectedProfiles();
    if (connected.length === 0) return 'none';
    return connected.map((c) => `${c.profileId} ("${c.profileName}")`).join(', ');
  }

  private resolveProfileByIdentifier(identifier: string): ExtensionConnection {
    const trimmed = identifier.trim();
    const connected = this.getConnectedProfiles();

    const exact = connected.find((c) => c.profileId === trimmed);
    if (exact) return exact;

    const lower = trimmed.toLowerCase();
    const byName = connected.filter((c) => c.profileName.toLowerCase() === lower);
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      throw new Error(
        `Multiple Chrome profiles share label "${trimmed}": ${byName
          .map((c) => c.profileId)
          .join(', ')}. Pass the exact profileId.`
      );
    }

    throw new Error(
      `Chrome profile "${trimmed}" is not connected. Connected profiles: ${this.formatConnectedProfilesHint()}.`
    );
  }

  private sendToSingleConnection(
    conn: ExtensionConnection,
    request: BrowserCommandRequest,
    ownerSocket: WebSocket | 'local'
  ): Promise<unknown> {
    if (conn.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new Error(`Chrome profile "${conn.profileId}" is no longer connected.`)
      );
    }

    const timeoutMs = request.timeoutMs ?? 30_000;
    const wireRequest: BrowserCommandRequest = {
      ...request,
      id: crypto.randomUUID()
    };

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(wireRequest.id);
        reject(
          new Error(
            `Browser command "${wireRequest.command}" on profile ${conn.profileId} timed out after ${timeoutMs}ms`
          )
        );
      }, timeoutMs);

      this.pendingCommands.set(wireRequest.id, {
        resolve,
        reject,
        timer,
        ownerSocket,
        profileId: conn.profileId
      });

      this.appendLog({
        level: 'action',
        command: wireRequest.command,
        profileId: conn.profileId,
        tabId: typeof wireRequest.args.tabId === 'number' ? wireRequest.args.tabId : undefined,
        message: `[${conn.profileName} · ${conn.profileId}] ${wireRequest.command}`
      });
      this.broadcastState();

      this.sendWs(conn.ws, { type: 'command.request', request: wireRequest });
    });
  }

  private async listTabsAcrossProfiles(
    targets: ExtensionConnection[],
    request: BrowserCommandRequest,
    ownerSocket: WebSocket | 'local'
  ): Promise<{ tabs: BrowserSummaryTab[]; profiles: ConnectedProfileInfo[] }> {
    const results = await Promise.all(
      targets.map(async (conn) => {
        const res = (await this.sendToSingleConnection(
          conn,
          { ...request, command: 'list_tabs', args: {} },
          ownerSocket
        )) as { tabs?: BrowserSummaryTab[] } | BrowserSummaryTab[];
        const rawTabs = Array.isArray(res) ? res : (res?.tabs ?? []);
        return rawTabs.map((t) => {
          this.tabOwnerProfile.set(t.tabId, conn.profileId);
          return {
            ...t,
            profileId: conn.profileId,
            profileName: conn.profileName
          };
        });
      })
    );
    return {
      tabs: results.flat(),
      profiles: this.snapshot().profiles
    };
  }

  private async dispatchCommandToExtension(
    request: BrowserCommandRequest,
    ownerSocket: WebSocket | 'local'
  ): Promise<unknown> {
    const connected = this.getConnectedProfiles();
    if (connected.length === 0) {
      throw new Error(
        'No Chrome extension profile is connected. Open Chrome with Antigravity in Chrome loaded.'
      );
    }

    const explicitProfileId =
      typeof request.profileId === 'string' && request.profileId.trim()
        ? request.profileId.trim()
        : typeof request.args.profileId === 'string' && request.args.profileId.trim()
          ? request.args.profileId.trim()
          : undefined;

    if (explicitProfileId) {
      const target = this.resolveProfileByIdentifier(explicitProfileId);
      if (request.command === 'list_tabs') {
        return this.listTabsAcrossProfiles([target], request, ownerSocket);
      }
      const res = await this.sendToSingleConnection(target, request, ownerSocket);
      if (res && typeof res === 'object' && 'tabId' in res && typeof res.tabId === 'number') {
        this.tabOwnerProfile.set(res.tabId, target.profileId);
      }
      return res;
    }

    if (request.command === 'list_tabs') {
      return this.listTabsAcrossProfiles(connected, request, ownerSocket);
    }

    const tabId = typeof request.args.tabId === 'number' ? request.args.tabId : undefined;
    if (tabId !== undefined) {
      const ownerId = this.tabOwnerProfile.get(tabId);
      if (ownerId) {
        const ownerConn = connected.find((c) => c.profileId === ownerId);
        if (ownerConn) {
          return this.sendToSingleConnection(ownerConn, request, ownerSocket);
        }
      }
    }

    if (this.defaultProfileId) {
      const defaultConn = connected.find((c) => c.profileId === this.defaultProfileId);
      if (defaultConn) {
        const res = await this.sendToSingleConnection(defaultConn, request, ownerSocket);
        if (res && typeof res === 'object' && 'tabId' in res && typeof res.tabId === 'number') {
          this.tabOwnerProfile.set(res.tabId, defaultConn.profileId);
        }
        return res;
      }
    }

    if (connected.length === 1) {
      const single = connected[0];
      const res = await this.sendToSingleConnection(single, request, ownerSocket);
      if (res && typeof res === 'object' && 'tabId' in res && typeof res.tabId === 'number') {
        this.tabOwnerProfile.set(res.tabId, single.profileId);
      }
      return res;
    }

    throw new Error(
      `Multiple Chrome profiles are connected (${this.formatConnectedProfilesHint()}). Pass profileId or call browser_list_tabs first.`
    );
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const check = isDisallowedOriginOrFetchSite(req);
    if (check.blocked) {
      this.recordAuthFailure(403, req.url || '/', check.reason || 'Forbidden');
      res.writeHead(403, {
        'Content-Type': 'application/json',
        'Cross-Origin-Resource-Policy': 'same-origin'
      });
      res.end(JSON.stringify({ error: check.reason || 'Forbidden' }));
      return;
    }

    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, x-agy-ts, x-agy-nonce, x-agy-sig'
      );
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const requestPath = req.url || '/';
    let body = '';
    try {
      body = await readHttpBody(req);
    } catch {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Payload too large' }));
      return;
    }

    const authed = await this.verifyHttpHmac(req, requestPath, body);
    if (!authed) {
      this.recordAuthFailure(401, requestPath, 'Invalid or missing HTTP HMAC');
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const url = new URL(requestPath, `http://${this.config.host}:${this.actualPort}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      const state = this.snapshot();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          entrypoint: process.argv[1] || '',
          startedAt: this.startedAt,
          port: this.actualPort,
          extensionConnected: state.extensionConnected,
          profiles: state.profiles.map((p) => ({
            profileId: p.profileId,
            profileName: p.profileName,
            extensionId: p.extensionId,
            controlledTabCount: p.controlledTabCount,
            isDefault: p.isDefault
          })),
          recentAuthFailures: [...this.recentAuthFailures],
          recentErrors: state.recentLogs
            .filter((l) => l.level === 'error' || l.level === 'warn')
            .slice(-10)
        })
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(this.snapshot()));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/profiles/default') {
      try {
        const parsed = body ? (JSON.parse(body) as { profileId?: string | null }) : {};
        const nextState = await this.setDefaultProfile(parsed.profileId ?? null);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(nextState));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ error: err instanceof Error ? err.message : 'Invalid profileId' })
        );
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  private async handleUpgrade(
    req: http.IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer
  ): Promise<void> {
    const rejectSocket = (status: number, text: string) => {
      if (status === 401 || status === 403) {
        this.recordAuthFailure(status, req.url || '/ws', text);
      }
      try {
        socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
      } catch {
        // ignore
      }
      socket.destroy();
    };

    const originCheck = isDisallowedOriginOrFetchSite(req);
    if (originCheck.blocked) {
      rejectSocket(403, 'Forbidden');
      return;
    }

    const url = new URL(req.url || '/', `http://${this.config.host}:${this.actualPort}`);
    if (url.pathname !== '/ws') {
      rejectSocket(404, 'Not Found');
      return;
    }

    const role = url.searchParams.get('role');
    const profileId = (url.searchParams.get('profileId') || '').trim();
    const profileName = (url.searchParams.get('profileName') || '').trim() || 'Chrome Profile';
    const ts = url.searchParams.get('ts') || '';
    const nonce = url.searchParams.get('nonce') || '';
    const sig = url.searchParams.get('sig') || '';

    if ((role !== 'extension' && role !== 'mcp') || !profileId || !ts || !nonce || !sig) {
      rejectSocket(401, 'Unauthorized');
      return;
    }

    if (!verifyTimestampWindow(ts)) {
      rejectSocket(401, 'Unauthorized');
      return;
    }

    const expectedSig = await signWsConnectQuery(this.config.secret, {
      role,
      profileId,
      ts,
      nonce
    });
    if (!timingSafeEqualHex(sig, expectedSig)) {
      rejectSocket(401, 'Unauthorized');
      return;
    }

    if (!this.consumeNonce(nonce)) {
      rejectSocket(401, 'Unauthorized');
      return;
    }

    if (role === 'extension') {
      if (!originCheck.extensionId) {
        rejectSocket(403, 'Extension Origin Required');
        return;
      }
      if (
        this.config.allowedExtensionIds.length > 0 &&
        !this.config.allowedExtensionIds.includes(originCheck.extensionId)
      ) {
        rejectSocket(403, 'Extension ID Not Pinned');
        return;
      }
      if (this.config.allowedExtensionIds.length === 0) {
        persistAllowedExtensionId(this.config, originCheck.extensionId);
      }
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.onWsConnected(ws, {
        role,
        profileId,
        profileName,
        extensionId: originCheck.extensionId || 'local-mcp'
      });
    });
  }

  private onWsConnected(
    ws: WebSocket,
    meta: { role: 'extension' | 'mcp'; profileId: string; profileName: string; extensionId: string }
  ): void {
    if (meta.role === 'extension') {
      const existing = this.extensions.get(meta.profileId);
      if (existing && existing.ws !== ws) {
        try {
          existing.ws.close(1000, 'Replaced by newer extension socket');
        } catch {
          // ignore
        }
      }

      const conn: ExtensionConnection = {
        profileId: meta.profileId,
        profileName: meta.profileName,
        extensionId: meta.extensionId,
        ws,
        status: null,
        lastSeenAt: Date.now()
      };
      this.extensions.set(meta.profileId, conn);
      this.appendLog({
        level: 'info',
        profileId: meta.profileId,
        message: `Connected ${meta.profileName} (${meta.profileId}, ext:${meta.extensionId.slice(0, 8)}…)`
      });
      this.broadcastState();
    } else {
      this.mcpClients.add(ws);
      this.sendWs(ws, { type: 'bridge.state', state: this.snapshot() });
    }

    ws.on('message', (raw) => {
      let msg: WireMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as WireMessage;
      } catch {
        return;
      }

      if (msg.type === 'ping') {
        this.sendWs(ws, { type: 'pong', ts: msg.ts });
        return;
      }

      if (msg.type === 'extension.status') {
        const conn = this.extensions.get(msg.status.profileId);
        if (conn && conn.ws === ws) {
          conn.status = msg.status;
          conn.profileName = msg.status.profileName || conn.profileName;
          conn.lastSeenAt = Date.now();
          for (const t of msg.status.controlledTabs) {
            this.tabOwnerProfile.set(t.tabId, conn.profileId);
          }
          this.broadcastState();
        }
        return;
      }

      if (msg.type === 'profile.setDefault') {
        void this.setDefaultProfile(msg.profileId).catch(() => {});
        return;
      }

      if (msg.type === 'takeover.event') {
        this.appendLog({
          level: msg.event === 'detached' ? 'warn' : 'info',
          tabId: msg.tabId,
          profileId: msg.profileId ?? meta.profileId,
          message: `Tab ${msg.tabId}: user ${msg.event}`
        });
        this.broadcastState();
        return;
      }

      if (msg.type === 'log.append' && meta.role === 'extension') {
        const entry = msg.entry;
        if (entry && typeof entry.message === 'string' && entry.message.trim()) {
          const allowedLevels = new Set(['info', 'action', 'warn', 'error']);
          const level =
            typeof entry.level === 'string' && allowedLevels.has(entry.level)
              ? (entry.level as ActivityLogEntry['level'])
              : 'error';
          this.appendLog({
            level,
            message: entry.message.trim().slice(0, 500),
            tabId: typeof entry.tabId === 'number' ? entry.tabId : undefined,
            profileId:
              typeof entry.profileId === 'string' && entry.profileId
                ? entry.profileId
                : meta.profileId,
            command: typeof entry.command === 'string' ? entry.command : undefined
          });
          this.broadcastState();
        }
        return;
      }

      if (msg.type === 'command.response') {
        const pending = this.pendingCommands.get(msg.response.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingCommands.delete(msg.response.id);

        if (msg.response.ok) {
          pending.resolve(msg.response.result);
        } else {
          const err = new Error(msg.response.error?.message || 'Browser command failed');
          (err as Error & { code?: string }).code = msg.response.error?.code;
          pending.reject(err);
        }
        return;
      }

      if (msg.type === 'command.request' && meta.role === 'mcp') {
        const reqMsg = msg.request;
        void this.dispatchCommandToExtension(reqMsg, ws)
          .then((result) => {
            this.sendWs(ws, {
              type: 'command.response',
              response: { id: reqMsg.id, ok: true, result }
            });
          })
          .catch((err) => {
            const errObj = err as Error & { code?: string };
            this.sendWs(ws, {
              type: 'command.response',
              response: {
                id: reqMsg.id,
                ok: false,
                error: {
                  code: errObj.code || 'BRIDGE_ERROR',
                  message: errObj.message || String(err)
                }
              }
            });
          });
      }
    });

    ws.on('close', () => {
      if (meta.role === 'extension') {
        const current = this.extensions.get(meta.profileId);
        if (current && current.ws === ws) {
          this.extensions.delete(meta.profileId);
          for (const [tabId, owner] of this.tabOwnerProfile.entries()) {
            if (owner === meta.profileId) {
              this.tabOwnerProfile.delete(tabId);
            }
          }
          for (const [id, pending] of this.pendingCommands.entries()) {
            if (pending.profileId === meta.profileId) {
              clearTimeout(pending.timer);
              this.pendingCommands.delete(id);
              const err = new Error(`Chrome profile "${meta.profileId}" disconnected mid-command`);
              (err as Error & { code?: string }).code = 'EXTENSION_DISCONNECTED';
              pending.reject(err);
            }
          }
          this.appendLog({
            level: 'warn',
            profileId: meta.profileId,
            message: `Disconnected ${meta.profileName} (${meta.profileId})`
          });
          this.broadcastState();
        }
      } else {
        this.mcpClients.delete(ws);
      }
    });
  }
}

export class AntigravityHubClient implements BridgeTransport {
  private ws: WebSocket | null = null;
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly clientProfileId = `mcp_${crypto.randomBytes(6).toString('hex')}`;

  constructor(private readonly config: BridgeConfig) {}

  async connect(): Promise<void> {
    const ts = String(Date.now());
    const nonce = crypto.randomBytes(16).toString('hex');
    const sig = await signWsConnectQuery(this.config.secret, {
      role: 'mcp',
      profileId: this.clientProfileId,
      ts,
      nonce
    });
    const url = `ws://${this.config.host}:${this.config.port}/ws?role=mcp&profileId=${encodeURIComponent(
      this.clientProfileId
    )}&ts=${encodeURIComponent(ts)}&nonce=${encodeURIComponent(nonce)}&sig=${encodeURIComponent(sig)}`;

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url);
      this.ws = socket;

      const onOpen = () => {
        socket.off('error', onError);
        resolve();
      };
      const onError = (err: Error) => {
        socket.off('open', onOpen);
        reject(err);
      };
      socket.once('open', onOpen);
      socket.once('error', onError);

      socket.on('message', (raw) => {
        let msg: WireMessage;
        try {
          msg = JSON.parse(raw.toString('utf8')) as WireMessage;
        } catch {
          return;
        }
        if (msg.type === 'command.response') {
          const entry = this.pending.get(msg.response.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.pending.delete(msg.response.id);
          if (msg.response.ok) {
            entry.resolve(msg.response.result);
          } else {
            const e = new Error(msg.response.error?.message || 'Command failed');
            (e as Error & { code?: string }).code = msg.response.error?.code;
            entry.reject(e);
          }
        }
      });

      socket.on('close', () => {
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error('Bridge hub connection closed'));
          this.pending.delete(id);
        }
      });
    });
  }

  async sendCommand(
    command: BrowserCommandName,
    args: Record<string, unknown> = {},
    timeoutMs = 30_000,
    profileId?: string
  ): Promise<unknown> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Not connected to Antigravity in Chrome hub');
    }
    const id = crypto.randomUUID();
    const request: BrowserCommandRequest = {
      id,
      command,
      args,
      ...(profileId ? { profileId } : {}),
      timeoutMs
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Command "${command}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify({ type: 'command.request', request } satisfies WireMessage));
    });
  }

  private async signedHttpJson<T>(
    method: 'GET' | 'POST',
    requestPath: string,
    body = ''
  ): Promise<T> {
    const headers = await signRequestHeaders(this.config.secret, method, requestPath, body);
    const res = await fetch(`http://${this.config.host}:${this.config.port}${requestPath}`, {
      method,
      headers: {
        ...headers,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body } : {})
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Hub HTTP ${res.status}: ${text}`);
    }
    return (await res.json()) as T;
  }

  async getState(): Promise<BridgeStateSnapshot> {
    return this.signedHttpJson<BridgeStateSnapshot>('GET', '/state');
  }

  async setDefaultProfile(profileId: string | null): Promise<BridgeStateSnapshot> {
    return this.signedHttpJson<BridgeStateSnapshot>(
      'POST',
      '/profiles/default',
      JSON.stringify({ profileId })
    );
  }

  async close(): Promise<void> {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}

export async function acquireBridgeTransport(config: BridgeConfig): Promise<BridgeTransport> {
  const hub = new AntigravityHubServer(config);
  try {
    await hub.start();
    return hub;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EADDRINUSE' && config.port > 0) {
      const client = new AntigravityHubClient(config);
      await client.connect();
      return client;
    }
    throw err;
  }
}
