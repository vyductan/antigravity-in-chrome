import {
  buildCompactAxSnapshot,
  isExtensionDiagnosticSource,
  matchesRequestPrefix,
  resolveSnapshotBoundsScale,
  scrubSensitiveUrl,
  type CompactAxSnapshot,
  type DomRectBox,
  type RawAxNode
} from '../shared/index.js';

export interface ConsoleDiagnosticEntry {
  timestamp: number;
  level: string;
  text: string;
  sourceUrl?: string;
}

export interface NetworkDiagnosticEntry {
  timestamp: number;
  url: string;
  method?: string;
  status?: number;
  errorText?: string;
}

interface TabDiagnostics {
  console: ConsoleDiagnosticEntry[];
  network: NetworkDiagnosticEntry[];
  recentRequests: NetworkDiagnosticEntry[];
  pendingRequests: Map<string, { url: string; method?: string }>;
}

const MAX_DIAG_ENTRIES = 100;
const MAX_RECENT_REQUESTS = 150;

const attachedTabs = new Set<number>();
const tabRefMaps = new Map<number, Map<string, number>>();
const tabDiagnostics = new Map<number, TabDiagnostics>();

function ensureDiag(tabId: number): TabDiagnostics {
  let diag = tabDiagnostics.get(tabId);
  if (!diag) {
    diag = {
      console: [],
      network: [],
      recentRequests: [],
      pendingRequests: new Map()
    };
    tabDiagnostics.set(tabId, diag);
  }
  return diag;
}

function pushLimited<T>(arr: T[], item: T, limit = MAX_DIAG_ENTRIES): void {
  arr.push(item);
  if (arr.length > limit) {
    arr.splice(0, arr.length - limit);
  }
}

export function isDebuggerAttached(tabId: number): boolean {
  return attachedTabs.has(tabId);
}

export function handleDebuggerDetached(tabId: number): void {
  attachedTabs.delete(tabId);
}

export function clearTabCdpState(tabId: number): void {
  attachedTabs.delete(tabId);
  tabRefMaps.delete(tabId);
  tabDiagnostics.delete(tabId);
}

export function handleDebuggerEvent(
  tabId: number,
  method: string,
  params?: Record<string, unknown>
): void {
  if (!params) return;
  const diag = ensureDiag(tabId);

  if (method === 'Runtime.consoleAPICalled') {
    const level = String(params.type || 'log');
    if (level !== 'error' && level !== 'warning' && level !== 'assert') return;
    const args = Array.isArray(params.args) ? params.args : [];
    const stackTrace = params.stackTrace as { callFrames?: Array<{ url?: string }> } | undefined;
    const rawSourceUrl = stackTrace?.callFrames?.[0]?.url;
    const sourceUrl =
      typeof rawSourceUrl === 'string' && rawSourceUrl
        ? scrubSensitiveUrl(rawSourceUrl)
        : undefined;
    const text = args
      .map((a: unknown) => {
        if (!a || typeof a !== 'object') return '';
        const argObj = a as { value?: unknown; description?: string };
        if (argObj.value !== undefined) return String(argObj.value);
        return argObj.description || '';
      })
      .filter(Boolean)
      .join(' ')
      .slice(0, 500);
    pushLimited(diag.console, {
      timestamp: Date.now(),
      level,
      text,
      ...(sourceUrl ? { sourceUrl } : {})
    });
    return;
  }

  if (method === 'Runtime.exceptionThrown') {
    const details = params.exceptionDetails as
      | {
          text?: string;
          url?: string;
          exception?: { description?: string };
          stackTrace?: { callFrames?: Array<{ url?: string }> };
        }
      | undefined;
    const rawSourceUrl = details?.url || details?.stackTrace?.callFrames?.[0]?.url;
    const sourceUrl =
      typeof rawSourceUrl === 'string' && rawSourceUrl
        ? scrubSensitiveUrl(rawSourceUrl)
        : undefined;
    const text = (details?.exception?.description || details?.text || 'Uncaught exception').slice(
      0,
      500
    );
    pushLimited(diag.console, {
      timestamp: Date.now(),
      level: 'exception',
      text,
      ...(sourceUrl ? { sourceUrl } : {})
    });
    return;
  }

  if (method === 'Network.requestWillBeSent') {
    const reqId = String(params.requestId || '');
    const req = params.request as { url?: string; method?: string } | undefined;
    if (reqId && req?.url) {
      diag.pendingRequests.set(reqId, {
        url: scrubSensitiveUrl(req.url),
        method: req.method
      });
      if (diag.pendingRequests.size > 400) {
        const firstKey = diag.pendingRequests.keys().next().value;
        if (firstKey !== undefined) diag.pendingRequests.delete(firstKey);
      }
    }
    return;
  }

  if (method === 'Network.responseReceived') {
    const reqId = String(params.requestId || '');
    const resp = params.response as { url?: string; status?: number } | undefined;
    const meta = diag.pendingRequests.get(reqId);
    diag.pendingRequests.delete(reqId);
    if (resp && typeof resp.status === 'number') {
      const entry: NetworkDiagnosticEntry = {
        timestamp: Date.now(),
        url: scrubSensitiveUrl(resp.url || meta?.url || ''),
        method: meta?.method,
        status: resp.status
      };
      pushLimited(diag.recentRequests, entry, MAX_RECENT_REQUESTS);
      if (resp.status >= 400) {
        pushLimited(diag.network, entry);
      }
    }
    return;
  }

  if (method === 'Network.loadingFailed') {
    const reqId = String(params.requestId || '');
    const meta = diag.pendingRequests.get(reqId);
    diag.pendingRequests.delete(reqId);
    if (meta && !params.canceled) {
      const entry: NetworkDiagnosticEntry = {
        timestamp: Date.now(),
        url: meta.url,
        method: meta.method,
        errorText: String(params.errorText || 'Failed')
      };
      pushLimited(diag.network, entry);
      pushLimited(diag.recentRequests, entry, MAX_RECENT_REQUESTS);
    }
  }
}

export function getDiagnostics(
  tabId: number,
  opts:
    | boolean
    | { clear?: boolean; includeSuccessPrefix?: string; includeExtensionErrors?: boolean } = false
): {
  console: ConsoleDiagnosticEntry[];
  network: NetworkDiagnosticEntry[];
  requests?: NetworkDiagnosticEntry[];
  filteredExtensionErrors?: number;
} {
  const clear = typeof opts === 'boolean' ? opts : Boolean(opts.clear);
  const prefix = typeof opts === 'object' ? opts.includeSuccessPrefix?.trim() || '' : '';
  const includeExtensionErrors =
    typeof opts === 'object' ? Boolean(opts.includeExtensionErrors) : false;
  const diag = tabDiagnostics.get(tabId);
  if (!diag) {
    return prefix ? { console: [], network: [], requests: [] } : { console: [], network: [] };
  }
  const filteredExtensionErrors = includeExtensionErrors
    ? 0
    : diag.console.filter((entry) => isExtensionDiagnosticSource(entry)).length;
  const visibleConsole = includeExtensionErrors
    ? [...diag.console]
    : diag.console.filter((entry) => !isExtensionDiagnosticSource(entry));
  const result: {
    console: ConsoleDiagnosticEntry[];
    network: NetworkDiagnosticEntry[];
    requests?: NetworkDiagnosticEntry[];
    filteredExtensionErrors?: number;
  } = {
    console: visibleConsole,
    network: [...diag.network],
    ...(filteredExtensionErrors > 0 ? { filteredExtensionErrors } : {})
  };
  if (prefix) {
    result.requests = diag.recentRequests.filter((r) => matchesRequestPrefix(r.url, prefix));
  }
  if (clear) {
    diag.console = [];
    diag.network = [];
    diag.recentRequests = [];
  }
  return result;
}

async function cdp<T = unknown>(
  tabId: number,
  method: string,
  params?: Record<string, unknown>
): Promise<T> {
  return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
}

export async function attachDebugger(tabId: number): Promise<void> {
  if (attachedTabs.has(tabId)) return;

  const targets = await chrome.debugger.getTargets();
  const target = targets.find((t) => t.tabId === tabId);
  if (target?.attached) {
    // Already attached in this session? Try sending lightweight command to confirm ownership
    try {
      await cdp(tabId, 'DOM.enable');
      attachedTabs.add(tabId);
      return;
    } catch {
      throw new Error(
        `Tab ${tabId} already has Chrome DevTools or another debugger attached. Close DevTools on this tab and retry.`
      );
    }
  }

  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.toLowerCase().includes('already attached')) {
      throw new Error(
        `Tab ${tabId} already has another debugger (such as DevTools) attached. Close DevTools on this tab and retry.`
      );
    }
    throw err;
  }

  attachedTabs.add(tabId);
  await Promise.all([
    cdp(tabId, 'DOM.enable').catch(() => {}),
    cdp(tabId, 'Accessibility.enable').catch(() => {}),
    cdp(tabId, 'Page.enable').catch(() => {}),
    cdp(tabId, 'Runtime.enable').catch(() => {}),
    cdp(tabId, 'Network.enable').catch(() => {})
  ]);
}

export async function detachDebugger(tabId: number): Promise<void> {
  if (!attachedTabs.has(tabId)) return;
  attachedTabs.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // ignore if tab already closed/detached
  }
}

interface CdpDomNode {
  backendNodeId?: number;
  children?: CdpDomNode[];
  shadowRoots?: CdpDomNode[];
  contentDocument?: CdpDomNode;
}

function collectDescendantBackendIds(node: CdpDomNode | undefined, out: Set<number>): void {
  if (!node) return;
  if (typeof node.backendNodeId === 'number' && node.backendNodeId > 0) {
    out.add(node.backendNodeId);
  }
  for (const child of node.children ?? []) {
    collectDescendantBackendIds(child, out);
  }
  for (const shadow of node.shadowRoots ?? []) {
    collectDescendantBackendIds(shadow, out);
  }
  if (node.contentDocument) {
    collectDescendantBackendIds(node.contentDocument, out);
  }
}

export async function captureSnapshot(
  tabId: number,
  options: {
    interactiveOnly?: boolean;
    selector?: string;
    maxNodes?: number;
    inViewportOnly?: boolean;
    textFilter?: string;
  } = {}
): Promise<CompactAxSnapshot> {
  await attachDebugger(tabId);

  const tab = await chrome.tabs.get(tabId);
  const [metricsRes, dprRes, domSnapRes, axRes] = await Promise.all([
    cdp<{
      cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
      cssVisualViewport?: {
        pageX?: number;
        pageY?: number;
        clientWidth?: number;
        clientHeight?: number;
      };
      cssContentSize?: { width?: number; height?: number };
    }>(tabId, 'Page.getLayoutMetrics'),
    cdp<{ result?: { value?: number } }>(tabId, 'Runtime.evaluate', {
      expression: 'window.devicePixelRatio || 1',
      returnByValue: true
    }).catch(() => ({ result: { value: 1 } })),
    cdp<{
      documents?: Array<{
        nodes?: {
          nodeName?: number[];
          backendNodeId?: number[];
          attributes?: number[][];
        };
        layout?: {
          nodeIndex?: number[];
          bounds?: number[][];
        };
      }>;
      strings?: string[];
    }>(tabId, 'DOMSnapshot.captureSnapshot', { computedStyles: [] }).catch(() => null),
    cdp<{ nodes?: RawAxNode[] }>(tabId, 'Accessibility.getFullAXTree', {})
  ]);

  const viewport = {
    width: Math.round(
      metricsRes.cssVisualViewport?.clientWidth || metricsRes.cssLayoutViewport?.clientWidth || 1280
    ),
    height: Math.round(
      metricsRes.cssVisualViewport?.clientHeight ||
        metricsRes.cssLayoutViewport?.clientHeight ||
        800
    ),
    scrollX: Math.round(metricsRes.cssVisualViewport?.pageX || 0),
    scrollY: Math.round(metricsRes.cssVisualViewport?.pageY || 0)
  };

  const rectsByBackendId = new Map<number, DomRectBox>();
  const passwordBackendIds = new Set<number>();

  if (domSnapRes?.documents?.length) {
    const doc = domSnapRes.documents[0];
    const strings = domSnapRes.strings ?? [];
    const backendIds = doc.nodes?.backendNodeId ?? [];
    const nodeNames = doc.nodes?.nodeName ?? [];
    const nodeAttrs = doc.nodes?.attributes ?? [];

    for (let i = 0; i < backendIds.length; i++) {
      const bId = backendIds[i];
      const tag = (strings[nodeNames[i] ?? -1] || '').toUpperCase();
      if (tag === 'INPUT' && Array.isArray(nodeAttrs[i])) {
        const attrs = nodeAttrs[i];
        for (let k = 0; k + 1 < attrs.length; k += 2) {
          const attrName = (strings[attrs[k]] || '').toLowerCase();
          const attrVal = (strings[attrs[k + 1]] || '').toLowerCase();
          if (attrName === 'type' && attrVal === 'password') {
            passwordBackendIds.add(bId);
          }
        }
      }
    }

    const layoutIdx = doc.layout?.nodeIndex ?? [];
    const bounds = doc.layout?.bounds ?? [];
    let rootBoundWidth: number | undefined;
    for (let i = 0; i < layoutIdx.length; i++) {
      const nodeIdx = layoutIdx[i];
      const tag = (strings[nodeNames[nodeIdx] ?? -1] || '').toUpperCase();
      const box = bounds[i];
      if (
        Array.isArray(box) &&
        box.length >= 4 &&
        box[2] > 0 &&
        (tag === '#DOCUMENT' || tag === 'HTML' || tag === 'BODY')
      ) {
        rootBoundWidth = box[2];
        break;
      }
    }
    if (rootBoundWidth === undefined && bounds[0] && bounds[0][2] > 0) {
      rootBoundWidth = bounds[0][2];
    }
    const boundsScale = resolveSnapshotBoundsScale({
      devicePixelRatio: Number(dprRes.result?.value) || 1,
      cssContentWidth: metricsRes.cssContentSize?.width || viewport.width,
      rootBoundWidth
    });

    for (let i = 0; i < layoutIdx.length; i++) {
      const nodeIdx = layoutIdx[i];
      const bId = backendIds[nodeIdx];
      const box = bounds[i];
      if (bId !== undefined && Array.isArray(box) && box.length >= 4 && box[2] > 0 && box[3] > 0) {
        rectsByBackendId.set(bId, {
          x: box[0] / boundsScale - viewport.scrollX,
          y: box[1] / boundsScale - viewport.scrollY,
          width: box[2] / boundsScale,
          height: box[3] / boundsScale
        });
      }
    }
  }

  let filterContainerRect: DomRectBox | undefined;
  let allowedBackendNodeIds: Set<number> | undefined;
  if (options.selector?.trim()) {
    const { root } = await cdp<{ root: { nodeId: number } }>(tabId, 'DOM.getDocument', {
      depth: 0
    });
    const { nodeId } = await cdp<{ nodeId: number }>(tabId, 'DOM.querySelector', {
      nodeId: root.nodeId,
      selector: options.selector.trim()
    });
    if (!nodeId) {
      throw new Error(`Selector "${options.selector}" did not match any element.`);
    }
    const described = await cdp<{ node?: CdpDomNode }>(tabId, 'DOM.describeNode', {
      nodeId,
      depth: -1,
      pierce: true
    }).catch(() => ({ node: undefined }));
    const collected = new Set<number>();
    collectDescendantBackendIds(described.node, collected);
    if (collected.size > 0) {
      allowedBackendNodeIds = collected;
    }

    const { model } = await cdp<{ model?: { content?: number[] } }>(tabId, 'DOM.getBoxModel', {
      nodeId
    }).catch(() => ({ model: undefined }));
    if (model?.content && model.content.length >= 8) {
      const xs = [model.content[0], model.content[2], model.content[4], model.content[6]];
      const ys = [model.content[1], model.content[3], model.content[5], model.content[7]];
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      filterContainerRect = {
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY
      };
    }
  }

  const snapshot = buildCompactAxSnapshot({
    url: tab.url || '',
    title: tab.title || '',
    viewport,
    nodes: axRes.nodes ?? [],
    rectsByBackendId,
    passwordBackendIds,
    filterContainerRect,
    allowedBackendNodeIds,
    interactiveOnly: options.interactiveOnly ?? false,
    inViewportOnly: options.inViewportOnly ?? false,
    textFilter: options.textFilter,
    maxNodes: options.maxNodes ?? 200
  });

  const refMap = new Map<string, number>();
  for (const el of snapshot.elements) {
    if (el.backendDOMNodeId !== undefined) {
      refMap.set(el.ref, el.backendDOMNodeId);
    }
  }
  const hasFilter = Boolean(
    options.selector?.trim() || options.textFilter?.trim() || options.inViewportOnly
  );
  if (refMap.size > 0 || !hasFilter) {
    tabRefMaps.set(tabId, refMap);
  }

  return snapshot;
}

async function getBoxCenterByBackendNodeId(
  tabId: number,
  backendNodeId: number
): Promise<{ x: number; y: number }> {
  await cdp(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {});
  const { model } = await cdp<{ model?: { content?: number[]; border?: number[] } }>(
    tabId,
    'DOM.getBoxModel',
    { backendNodeId }
  );
  const quad = model?.border?.length === 8 ? model.border : model?.content;
  if (!quad || quad.length < 8) {
    throw new Error(`Element (backendNodeId=${backendNodeId}) is not visible or has zero size.`);
  }
  const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
  const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
  return { x, y };
}

export async function resolveTarget(
  tabId: number,
  target: { ref?: string; selector?: string; x?: number; y?: number }
): Promise<{ x: number; y: number; backendNodeId?: number }> {
  await attachDebugger(tabId);

  if (target.ref?.trim()) {
    const cleanRef = target.ref.trim().replace(/^\[|\]$/g, '');
    const backendNodeId = tabRefMaps.get(tabId)?.get(cleanRef);
    if (backendNodeId === undefined) {
      throw new Error(
        `Unknown element ref "${target.ref}". Call browser_snapshot first to index elements.`
      );
    }
    const pt = await getBoxCenterByBackendNodeId(tabId, backendNodeId);
    return { ...pt, backendNodeId };
  }

  if (target.selector?.trim()) {
    const { root } = await cdp<{ root: { nodeId: number } }>(tabId, 'DOM.getDocument', {
      depth: 0
    });
    const { nodeId } = await cdp<{ nodeId: number }>(tabId, 'DOM.querySelector', {
      nodeId: root.nodeId,
      selector: target.selector.trim()
    });
    if (!nodeId) {
      throw new Error(`Selector "${target.selector}" not found on page.`);
    }
    const { node } = await cdp<{ node: { backendNodeId: number } }>(tabId, 'DOM.describeNode', {
      nodeId
    });
    const pt = await getBoxCenterByBackendNodeId(tabId, node.backendNodeId);
    return { ...pt, backendNodeId: node.backendNodeId };
  }

  if (typeof target.x === 'number' && typeof target.y === 'number') {
    return { x: target.x, y: target.y };
  }

  throw new Error('Specify a target via ref, selector, or (x, y) coordinates.');
}

export async function dispatchHover(tabId: number, x: number, y: number): Promise<void> {
  await attachDebugger(tabId);
  await cdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y
  });
}

export async function dispatchClick(
  tabId: number,
  x: number,
  y: number,
  button: 'left' | 'right' | 'middle' = 'left',
  clickCount = 1
): Promise<void> {
  await attachDebugger(tabId);
  await cdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y
  });
  for (let i = 1; i <= clickCount; i++) {
    await cdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button,
      clickCount: i
    });
    await cdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button,
      clickCount: i
    });
  }
}

export async function dispatchDrag(
  tabId: number,
  from: { x: number; y: number },
  to: { x: number; y: number },
  steps = 12
): Promise<void> {
  await attachDebugger(tabId);
  const totalSteps = Math.max(2, Math.min(40, Math.round(steps)));

  await cdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: from.x,
    y: from.y
  });
  await cdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: from.x,
    y: from.y,
    button: 'left',
    buttons: 1,
    clickCount: 1
  });

  for (let i = 1; i <= totalSteps; i++) {
    const t = i / totalSteps;
    const x = from.x + (to.x - from.x) * t;
    const y = from.y + (to.y - from.y) * t;
    await cdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'left',
      buttons: 1
    });
    await new Promise((r) => setTimeout(r, 16));
  }

  await cdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: to.x,
    y: to.y,
    button: 'left',
    buttons: 0,
    clickCount: 1
  });
}

const SPECIAL_KEY_MAP: Record<
  string,
  { key: string; code: string; keyCode: number; text?: string }
> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' }
};

function modifierMask(modifiers: string[] = []): number {
  let mask = 0;
  for (const m of modifiers) {
    const lower = m.toLowerCase();
    if (lower === 'alt' || lower === 'option') mask |= 1;
    else if (lower === 'control' || lower === 'ctrl') mask |= 2;
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command') mask |= 4;
    else if (lower === 'shift') mask |= 8;
  }
  return mask;
}

export async function dispatchKey(
  tabId: number,
  rawKey: string,
  modifiers: string[] = []
): Promise<void> {
  await attachDebugger(tabId);
  const mask = modifierMask(modifiers);
  const mapped = SPECIAL_KEY_MAP[rawKey];
  const key = mapped?.key ?? rawKey;
  const code = mapped?.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key);
  const keyCode = mapped?.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const text = mapped?.text ?? (mask === 0 && key.length === 1 ? key : undefined);

  await cdp(tabId, 'Input.dispatchKeyEvent', {
    type: text ? 'keyDown' : 'rawKeyDown',
    key,
    code,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
    modifiers: mask,
    ...(text ? { text, unmodifiedText: text } : {})
  });
  await cdp(tabId, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
    modifiers: mask
  });
}

async function applyNativeValueSetter(
  tabId: number,
  objectId: string,
  text: string,
  clear: boolean
): Promise<{ applied: boolean; isPassword: boolean }> {
  const res = await cdp<{
    result?: { value?: { applied?: boolean; isPassword?: boolean } };
  }>(tabId, 'Runtime.callFunctionOn', {
    objectId,
    arguments: [{ value: text }, { value: clear }],
    functionDeclaration: `function(nextVal, shouldClear) {
      const el = this;
      if (!el) return { applied: false, isPassword: false };
      const tag = (el.tagName || '').toUpperCase();
      const isPassword = tag === 'INPUT' && String(el.type || '').toLowerCase() === 'password';
      el.focus();
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        const valueToSet = shouldClear ? nextVal : (String(el.value || '') + nextVal);
        if (setter) {
          setter.call(el, valueToSet);
        } else {
          el.value = valueToSet;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { applied: true, isPassword };
      }
      if (el.isContentEditable) {
        if (shouldClear) {
          el.textContent = '';
        }
        document.execCommand('insertText', false, nextVal);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return { applied: true, isPassword: false };
      }
      return { applied: false, isPassword };
    }`,
    returnByValue: true
  });
  return {
    applied: Boolean(res.result?.value?.applied),
    isPassword: Boolean(res.result?.value?.isPassword)
  };
}

export async function dispatchType(
  tabId: number,
  opts: {
    text: string;
    backendNodeId?: number;
    clear?: boolean;
    submit?: boolean;
    mode?: 'auto' | 'cdp' | 'react';
  }
): Promise<{ typed: boolean; modeUsed: string; redacted: boolean }> {
  await attachDebugger(tabId);
  const mode = opts.mode ?? 'auto';
  const clear = opts.clear ?? false;
  let objectId: string | undefined;
  let isPassword = false;

  try {
    if (opts.backendNodeId !== undefined) {
      const resolved = await cdp<{ object?: { objectId?: string } }>(tabId, 'DOM.resolveNode', {
        backendNodeId: opts.backendNodeId
      });
      objectId = resolved.object?.objectId;
      await cdp(tabId, 'DOM.focus', { backendNodeId: opts.backendNodeId }).catch(() => {});
    }

    if (mode === 'react' && objectId) {
      const res = await applyNativeValueSetter(tabId, objectId, opts.text, clear);
      isPassword = res.isPassword;
      if (opts.submit) {
        await dispatchKey(tabId, 'Enter');
      }
      return { typed: res.applied, modeUsed: 'react', redacted: isPassword };
    }

    if (clear) {
      if (objectId) {
        await applyNativeValueSetter(tabId, objectId, '', true);
      } else {
        await dispatchKey(tabId, 'a', ['Meta']);
        await dispatchKey(tabId, 'a', ['Control']);
        await dispatchKey(tabId, 'Backspace');
      }
    }

    await cdp(tabId, 'Input.insertText', { text: opts.text });

    if (mode === 'auto' && objectId) {
      const checkRes = await cdp<{
        result?: { value?: { matched?: boolean; isPassword?: boolean } };
      }>(tabId, 'Runtime.callFunctionOn', {
        objectId,
        arguments: [{ value: opts.text }],
        functionDeclaration: `function(expected) {
          const el = this;
          const tag = (el.tagName || '').toUpperCase();
          const isPassword = tag === 'INPUT' && String(el.type || '').toLowerCase() === 'password';
          if (tag === 'INPUT' || tag === 'TEXTAREA') {
            return { matched: String(el.value || '').includes(expected), isPassword };
          }
          return { matched: true, isPassword: false };
        }`,
        returnByValue: true
      });
      isPassword = Boolean(checkRes.result?.value?.isPassword);
      if (!checkRes.result?.value?.matched) {
        await applyNativeValueSetter(tabId, objectId, opts.text, clear);
        if (opts.submit) {
          await dispatchKey(tabId, 'Enter');
        }
        return { typed: true, modeUsed: 'react-fallback', redacted: isPassword };
      }
    }

    if (opts.submit) {
      await dispatchKey(tabId, 'Enter');
    }
    return { typed: true, modeUsed: 'cdp', redacted: isPassword };
  } finally {
    if (objectId) {
      await cdp(tabId, 'Runtime.releaseObject', { objectId }).catch(() => {});
    }
  }
}

export async function dispatchScroll(
  tabId: number,
  direction: 'down' | 'up' | 'left' | 'right',
  amount: number,
  point?: { x: number; y: number }
): Promise<{ mode: 'window' | 'wheel'; scrollX?: number; scrollY?: number }> {
  await attachDebugger(tabId);
  let deltaX = 0;
  let deltaY = 0;
  if (direction === 'down') deltaY = amount;
  else if (direction === 'up') deltaY = -amount;
  else if (direction === 'right') deltaX = amount;
  else if (direction === 'left') deltaX = -amount;

  if (!point) {
    const winRes = await cdp<{
      result?: {
        value?: { moved?: boolean; docScrollable?: boolean; scrollX?: number; scrollY?: number };
      };
    }>(tabId, 'Runtime.evaluate', {
      expression: `(() => {
        const beforeX = window.scrollX;
        const beforeY = window.scrollY;
        const se = document.scrollingElement || document.documentElement;
        const docScrollable =
          (${deltaY} !== 0 && ((se?.scrollHeight || 0) > window.innerHeight + 2)) ||
          (${deltaX} !== 0 && ((se?.scrollWidth || 0) > window.innerWidth + 2));
        window.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: 'instant' });
        const afterX = window.scrollX;
        const afterY = window.scrollY;
        return {
          moved: afterX !== beforeX || afterY !== beforeY,
          docScrollable,
          scrollX: Math.round(afterX),
          scrollY: Math.round(afterY)
        };
      })()`,
      returnByValue: true
    }).catch(() => ({ result: { value: undefined } }));

    const val = winRes.result?.value;
    if (val?.moved || val?.docScrollable) {
      return { mode: 'window', scrollX: val.scrollX, scrollY: val.scrollY };
    }
  }

  let x = point?.x;
  let y = point?.y;
  if (x === undefined || y === undefined) {
    const metrics = await cdp<{
      cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
    }>(tabId, 'Page.getLayoutMetrics');
    x = Math.round((metrics.cssLayoutViewport?.clientWidth || 1280) / 2);
    y = Math.round((metrics.cssLayoutViewport?.clientHeight || 800) / 2);
  }

  await cdp(tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX,
    deltaY
  });
  return { mode: 'wheel' };
}

export async function selectOption(
  tabId: number,
  opts: { backendNodeId: number; value?: string; label?: string }
): Promise<{ selectedValue: string; selectedLabel: string }> {
  await attachDebugger(tabId);
  const resolved = await cdp<{ object?: { objectId?: string } }>(tabId, 'DOM.resolveNode', {
    backendNodeId: opts.backendNodeId
  });
  const objectId = resolved.object?.objectId;
  if (!objectId) {
    throw new Error('Failed to resolve <select> element.');
  }

  try {
    const res = await cdp<{
      result?: {
        value?: { ok: boolean; error?: string; selectedValue?: string; selectedLabel?: string };
      };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(tabId, 'Runtime.callFunctionOn', {
      objectId,
      arguments: [{ value: opts.value ?? null }, { value: opts.label ?? null }],
      functionDeclaration: `function(targetVal, targetLabel) {
        const el =
          this && String(this.tagName || '').toUpperCase() === 'SELECT'
            ? this
            : this && typeof this.closest === 'function'
              ? this.closest('select')
              : null;
        if (!el) {
          return { ok: false, error: 'Target element is not a <select>.' };
        }
        const hasVal = typeof targetVal === 'string';
        const hasLabel = typeof targetLabel === 'string';
        if (!hasVal && !hasLabel) {
          return { ok: false, error: 'Provide value or label to select.' };
        }
        const options = Array.from(el.options || []);
        const match = options.find((opt) => {
          if (hasVal && opt.value === targetVal) return true;
          if (hasLabel && (opt.textContent || '').trim() === targetLabel.trim()) return true;
          return false;
        });
        if (!match) {
          return { ok: false, error: 'Matching <option> not found in <select>.' };
        }
        const desc = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value');
        if (desc && typeof desc.set === 'function') {
          desc.set.call(el, match.value);
        } else {
          el.value = match.value;
        }
        match.selected = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return {
          ok: true,
          selectedValue: match.value,
          selectedLabel: (match.textContent || '').trim()
        };
      }`,
      returnByValue: true
    });

    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Failed to select option.'
      );
    }
    const out = res.result?.value;
    if (!out?.ok) {
      throw new Error(out?.error || 'Failed to select option.');
    }
    return {
      selectedValue: out.selectedValue || '',
      selectedLabel: out.selectedLabel || ''
    };
  } finally {
    await cdp(tabId, 'Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

export async function setFileInputFiles(
  tabId: number,
  files: string[],
  opts: { backendNodeId?: number; selector?: string; index?: number }
): Promise<{ uploaded: true; fileCount: number }> {
  await attachDebugger(tabId);
  let objectId: string | undefined;

  try {
    if (opts.backendNodeId !== undefined) {
      const described = await cdp<{ node?: { nodeName?: string; attributes?: string[] } }>(
        tabId,
        'DOM.describeNode',
        { backendNodeId: opts.backendNodeId }
      );
      const tag = (described.node?.nodeName || '').toUpperCase();
      const attrs = described.node?.attributes ?? [];
      let inputType = '';
      for (let i = 0; i + 1 < attrs.length; i += 2) {
        if (attrs[i].toLowerCase() === 'type') inputType = attrs[i + 1].toLowerCase();
      }
      if (tag !== 'INPUT' || inputType !== 'file') {
        throw new Error(
          `Target element is not <input type="file"> (got <${tag.toLowerCase()} type="${inputType}">).`
        );
      }
      await cdp(tabId, 'DOM.setFileInputFiles', {
        files,
        backendNodeId: opts.backendNodeId
      });
      return { uploaded: true, fileCount: files.length };
    }

    const selector = opts.selector?.trim() || 'input[type="file"]';
    const index = opts.index ?? 0;

    const evalRes = await cdp<{ result?: { objectId?: string; subtype?: string } }>(
      tabId,
      'Runtime.evaluate',
      {
        expression: `(() => {
          const sel = ${JSON.stringify(selector)};
          const reqIdx = ${JSON.stringify(index)};
          const matches = [];
          const seen = new Set();
          function walk(root, depth) {
            if (!root || depth > 20) return;
            if (root.querySelectorAll) {
              let found = [];
              try { found = root.querySelectorAll(sel); } catch { found = []; }
              for (const el of found) {
                if (!seen.has(el)) {
                  seen.add(el);
                  matches.push(el);
                }
              }
              for (const el of root.querySelectorAll('*')) {
                if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
                if (el.tagName === 'IFRAME') {
                  try {
                    if (el.contentDocument) walk(el.contentDocument, depth + 1);
                  } catch {}
                }
              }
            }
          }
          walk(document, 0);
          if (matches.length === 0) return null;
          const idx = reqIdx < 0 ? matches.length + reqIdx : reqIdx;
          if (idx < 0 || idx >= matches.length) return null;
          return matches[idx];
        })()`,
        returnByValue: false
      }
    );

    objectId = evalRes.result?.objectId;
    if (!objectId) {
      throw new Error(`No file input matched selector "${selector}" at index ${index}.`);
    }

    const reqNode = await cdp<{ nodeId: number }>(tabId, 'DOM.requestNode', { objectId });
    await cdp(tabId, 'DOM.setFileInputFiles', {
      files,
      nodeId: reqNode.nodeId
    });
    return { uploaded: true, fileCount: files.length };
  } finally {
    if (objectId) {
      await cdp(tabId, 'Runtime.releaseObject', { objectId }).catch(() => {});
    }
  }
}

export async function captureScreenshot(
  tabId: number,
  format: 'jpeg' | 'png' = 'png',
  quality?: number
): Promise<{ data: string; mimeType: string; width: number; height: number }> {
  await attachDebugger(tabId);
  const metrics = await cdp<{
    cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
  }>(tabId, 'Page.getLayoutMetrics');
  const shot = await cdp<{ data: string }>(tabId, 'Page.captureScreenshot', {
    format,
    ...(format === 'jpeg' ? { quality: quality ?? 85 } : {})
  });
  return {
    data: shot.data,
    mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
    width: Math.round(metrics.cssLayoutViewport?.clientWidth || 1280),
    height: Math.round(metrics.cssLayoutViewport?.clientHeight || 800)
  };
}

export async function waitForCondition(
  tabId: number,
  opts: { ms?: number; text?: string; selector?: string; timeoutMs?: number },
  shouldAbort?: () => boolean
): Promise<{ matched: boolean }> {
  if (typeof opts.ms === 'number' && opts.ms > 0) {
    const deadline = Date.now() + opts.ms;
    while (Date.now() < deadline) {
      if (shouldAbort?.()) {
        throw new Error('Aborted while waiting');
      }
      await new Promise((r) => setTimeout(r, Math.min(100, deadline - Date.now())));
    }
    if (!opts.text && !opts.selector) {
      return { matched: true };
    }
  }

  await attachDebugger(tabId);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    if (shouldAbort?.()) {
      throw new Error('Aborted while waiting');
    }
    const check = await cdp<{ result?: { value?: boolean } }>(tabId, 'Runtime.evaluate', {
      expression: `(() => {
        const wantSel = ${JSON.stringify(opts.selector ?? null)};
        const wantText = ${JSON.stringify(opts.text ?? null)};
        if (wantSel && !document.querySelector(wantSel)) return false;
        if (wantText) {
          const bodyText = (document.body?.innerText || '');
          if (!bodyText.includes(wantText)) return false;
        }
        return true;
      })()`,
      returnByValue: true
    });
    if (check.result?.value === true) {
      return { matched: true };
    }
    await new Promise((r) => setTimeout(r, 180));
  }

  throw new Error(
    `Timed out waiting for ${opts.selector ? `selector "${opts.selector}"` : `text "${opts.text}"`} (${timeoutMs}ms)`
  );
}

export async function evaluateExpression(tabId: number, expression: string): Promise<unknown> {
  await attachDebugger(tabId);
  const res = await cdp<{
    result?: { value?: unknown; description?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(tabId, 'Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  });
  if (res.exceptionDetails) {
    throw new Error(
      res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'JavaScript evaluation error'
    );
  }
  return res.result?.value ?? res.result?.description ?? null;
}

export async function extractPageText(
  tabId: number,
  opts: { selector?: string; maxChars?: number } = {}
): Promise<{
  url: string;
  title: string;
  text: string;
  totalChars: number;
  truncated: boolean;
}> {
  await attachDebugger(tabId);
  const maxChars = Math.max(500, Math.min(100_000, Math.round(opts.maxChars ?? 15_000)));
  const selector = opts.selector?.trim() || null;

  const [tab, evalRes] = await Promise.all([
    chrome.tabs.get(tabId),
    cdp<{
      result?: {
        value?: { error?: string; text?: string; totalChars?: number; truncated?: boolean };
      };
    }>(tabId, 'Runtime.evaluate', {
      expression: `(() => {
        const reqSel = ${JSON.stringify(selector)};
        const limit = ${JSON.stringify(maxChars)};
        let rootEl = null;
        if (reqSel) {
          rootEl = document.querySelector(reqSel);
          if (!rootEl) return { error: 'Selector "' + reqSel + '" not found on page.' };
        } else {
          const landmark = document.querySelector('main, article, [role="main"]');
          if (landmark && (landmark.innerText || '').trim().length >= 200) {
            rootEl = landmark;
          } else {
            rootEl = document.body || document.documentElement;
          }
        }
        if (!rootEl) return { text: '', totalChars: 0, truncated: false };

        const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME']);
        const blockTags = new Set([
          'P', 'DIV', 'SECTION', 'ARTICLE', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
          'TR', 'BR', 'BLOCKQUOTE', 'PRE', 'HEADER', 'FOOTER'
        ]);
        const parts = [];
        const isHidden = (el) => {
          if (el.hasAttribute('data-antigravity-in-chrome-overlay')) return true;
          if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return true;
          if (el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'password') return true;
          const style = window.getComputedStyle(el);
          return style.display === 'none' || style.visibility === 'hidden';
        };
        const walk = (node) => {
          if (!node) return;
          if (node.nodeType === Node.TEXT_NODE) {
            const val = node.nodeValue || '';
            if (val.trim()) parts.push(val);
            return;
          }
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          const el = node;
          if (skipTags.has(el.tagName) || isHidden(el)) return;
          const isBlock = blockTags.has(el.tagName);
          if (isBlock) parts.push('\\n');
          for (const child of el.childNodes) walk(child);
          if (isBlock) parts.push('\\n');
        };
        walk(rootEl);

        const cleaned = parts
          .join(' ')
          .replace(/[ \\t\\r\\f\\v]+/g, ' ')
          .replace(/ *\\n */g, '\\n')
          .replace(/\\n{3,}/g, '\\n\\n')
          .trim();

        return {
          text: cleaned.slice(0, limit),
          totalChars: cleaned.length,
          truncated: cleaned.length > limit
        };
      })()`,
      returnByValue: true
    })
  ]);

  const val = evalRes.result?.value;
  if (val?.error) {
    throw new Error(val.error);
  }

  return {
    url: scrubSensitiveUrl(tab.url || ''),
    title: tab.title || '',
    text: val?.text ?? '',
    totalChars: val?.totalChars ?? 0,
    truncated: Boolean(val?.truncated)
  };
}
