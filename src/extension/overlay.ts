import {
  canStartAudioKeepAlive,
  computeCursorTrajectory,
  type IndicatorPosition,
  type OverlayOutboundMessage,
  type TakeoverMode
} from '../shared/index.js';

export interface OverlayStatePayload {
  mode: TakeoverMode;
  activity: string;
  note?: string | null;
  position?: IndicatorPosition;
}

export interface PointerEventPayload {
  kind: 'move' | 'down' | 'up';
  x: number;
  y: number;
  tag?: string;
}

const OVERLAY_KEY = '__agyChromeOverlayController';
const HOST_ATTR = 'data-antigravity-in-chrome-overlay';

const OVERLAY_CSS = `
:host {
  all: initial;
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --accent: #3b82f6;
  --accent-2: #6366f1;
  --accent-glow: rgba(59, 130, 246, 0.45);
  --border-size: 4px;
}

.root {
  position: fixed;
  inset: 0;
  pointer-events: none;
  font: 400 13px/1.4 var(--font);
  color: #f8fafc;
  user-select: none;
  opacity: 1;
  transition: opacity 180ms ease;
}

.root[data-mode="hidden"],
.root[data-mode="idle"] {
  opacity: 0;
  visibility: hidden;
}

.root[data-captured="true"] {
  opacity: 0 !important;
  transition: none !important;
}

.root[data-mode="waiting_human"] {
  --accent: #f59e0b;
  --accent-2: #f97316;
  --accent-glow: rgba(245, 158, 11, 0.4);
}

.root[data-mode="finished"] {
  --border-size: 2px;
  --accent: #10b981;
  --accent-2: #06b6d4;
  --accent-glow: rgba(16, 185, 129, 0.36);
}

/* Glowing viewport frame */
.frame {
  position: fixed;
  inset: 0;
  pointer-events: none;
  box-shadow: inset 0 0 24px var(--accent-glow);
  transition: box-shadow 260ms ease, opacity 220ms ease;
}

.root[data-mode="finished"] .frame {
  opacity: 0.65;
}

.bar {
  position: fixed;
  background: linear-gradient(90deg, var(--accent), var(--accent-2), #06b6d4);
  pointer-events: none;
  transition: opacity 220ms ease;
}

.bar.top {
  inset: 0 0 auto 0;
  height: var(--border-size);
}
.bar.bottom {
  inset: auto 0 0 0;
  height: var(--border-size);
}
.bar.left {
  inset: 0 auto 0 0;
  width: var(--border-size);
  background: linear-gradient(180deg, var(--accent), var(--accent-2), #06b6d4);
}
.bar.right {
  inset: 0 0 0 auto;
  width: var(--border-size);
  background: linear-gradient(180deg, var(--accent), var(--accent-2), #06b6d4);
}

@keyframes pulseDot {
  0%, 100% { transform: scale(1); opacity: 1; }
  50% { transform: scale(1.35); opacity: 0.65; }
}

/* Top/bottom-center indicator bar */
.indicator-bar {
  position: fixed;
  top: 10px;
  left: 50%;
  transform: translateX(-50%);
  min-width: auto;
  max-width: calc(100vw - 32px);
  height: 40px;
  padding: 0 8px 0 8px;
  border-radius: 999px;
  background: rgba(11, 15, 25, 0.9);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border: 1px solid color-mix(in srgb, var(--accent) 65%, rgba(255, 255, 255, 0.16));
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.42), 0 0 16px var(--accent-glow);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  pointer-events: auto;
  transition: border-color 220ms ease, box-shadow 220ms ease;
}

.root[data-position="bottom"] .indicator-bar {
  top: auto;
  bottom: 12px;
}

.avatar-btn {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: 0;
  padding: 0;
  flex: none;
  cursor: pointer;
  background: linear-gradient(135deg, #2563eb, #6366f1 60%, #06b6d4);
  color: #fff;
  font-weight: 700;
  font-size: 12px;
  display: grid;
  place-items: center;
  position: relative;
}

.avatar-btn:hover {
  box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.35);
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  flex: none;
}

.root[data-mode="working"] .status-dot {
  animation: pulseDot 1.5s ease-in-out infinite;
}

.text-group {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
}

.title {
  font-weight: 600;
  font-size: 12.5px;
  white-space: nowrap;
  color: #ffffff;
}

.sep {
  color: rgba(248, 250, 252, 0.35);
  flex: none;
}

.activity {
  font-size: 12px;
  color: rgba(248, 250, 252, 0.78);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 300px;
}

.root[data-mode="waiting_human"] .activity {
  color: #fcd34d;
  font-weight: 500;
}

.actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
}

.btn {
  border: 0;
  border-radius: 999px;
  height: 26px;
  padding: 0 11px;
  font: 500 12px/1 var(--font);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  transition: filter 140ms ease, background-color 140ms ease;
}

.btn:hover {
  filter: brightness(1.1);
}

.btn-stop {
  background: rgba(239, 68, 68, 0.22);
  color: #fecaca;
}

.btn-done {
  background: #2563eb;
  color: #ffffff;
}

.btn-dock {
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: 50%;
  background: transparent;
  color: rgba(248, 250, 252, 0.72);
}

.btn-dock:hover {
  background: rgba(255, 255, 255, 0.12);
  color: #ffffff;
}

.btn-dock svg {
  width: 14px;
  height: 14px;
  display: block;
  transition: transform 180ms ease;
}

.root[data-position="bottom"] .btn-dock svg {
  transform: rotate(180deg);
}

.btn-close {
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: 50%;
  background: transparent;
  color: rgba(248, 250, 252, 0.65);
  font-size: 16px;
}

.btn-close:hover {
  background: rgba(239, 68, 68, 0.25);
  color: #fecaca;
}

/* Smooth animated virtual cursor */
.cursor {
  position: fixed;
  top: 0;
  left: 0;
  pointer-events: none;
  opacity: 0;
  transform: translate3d(-100px, -100px, 0);
  transition: opacity 160ms ease;
  will-change: transform, opacity;
  z-index: 10;
}

.cursor[data-shown="true"] {
  opacity: 1;
}

.cursor-inner {
  display: inline-flex;
  align-items: flex-start;
  gap: 3px;
  transform-origin: 3px 2px;
  transition: transform 110ms ease;
  filter: drop-shadow(0 3px 8px rgba(0, 0, 0, 0.45));
}

.cursor[data-pressed="true"] .cursor-inner {
  transform: scale(0.86);
}

.cursor svg {
  width: 24px;
  height: 24px;
  display: block;
  transform-origin: 4px 3px;
}

.cursor-tag {
  margin-top: 15px;
  margin-left: -4px;
  padding: 2px 7px;
  border-radius: 999px;
  background: #2563eb;
  color: #ffffff;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  border: 1px solid rgba(255, 255, 255, 0.65);
  white-space: nowrap;
  box-shadow: 0 3px 10px rgba(37, 99, 235, 0.45);
}

@keyframes rippleExpand {
  0% {
    transform: translate(-50%, -50%) scale(0.25);
    opacity: 0.85;
  }
  100% {
    transform: translate(-50%, -50%) scale(2.4);
    opacity: 0;
  }
}

.ripple {
  position: fixed;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 2px solid #38bdf8;
  background: rgba(59, 130, 246, 0.22);
  pointer-events: none;
  animation: rippleExpand 420ms var(--ease) forwards;
}
`;

function buildBadgeFaviconUrl(color: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="16" fill="${color}"/><path d="M16 6.5L8.2 24.5h3.5l1.6-4h5.4l1.6 4h3.5L16 6.5zm-1.5 11.2L16 13.7l1.5 4h-3z" fill="#ffffff"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function reparentToTopLayer(host: HTMLElement): void {
  const targetParent = document.documentElement || document.body;
  if (!targetParent) return;
  if (!host.isConnected) {
    targetParent.appendChild(host);
  }
  const hasPopover =
    typeof (host as HTMLElement & { showPopover?: () => void }).showPopover === 'function';
  if (hasPopover) {
    try {
      if (!host.matches(':popover-open')) {
        (host as HTMLElement & { showPopover: () => void }).showPopover();
      }
    } catch {
      // fallback to fixed z-index
    }
  }
}

class AntigravityOverlayController {
  private readonly host: HTMLDivElement;
  private readonly root: HTMLDivElement;
  private readonly titleEl: HTMLSpanElement;
  private readonly sepEl: HTMLSpanElement;
  private readonly activityEl: HTMLSpanElement;
  private readonly dockBtn: HTMLButtonElement;
  private readonly primaryBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly cursor: HTMLDivElement;
  private readonly cursorSvg: SVGSVGElement;
  private readonly cursorTag: HTMLSpanElement;

  private state: OverlayStatePayload = {
    mode: 'hidden',
    activity: ''
  };
  private position: IndicatorPosition = 'top';
  private cursorPos: { x: number; y: number } | null = null;
  private moveAnim: Animation | null = null;
  private leanAnim: Animation | null = null;
  private cursorIdleTimer: number | null = null;
  private keepAliveCtx: AudioContext | null = null;
  private keepAliveSrc: ConstantSourceNode | null = null;
  private savedFavicons: Array<{ el: HTMLLinkElement; href: string }> | null = null;
  private injectedFavicon: HTMLLinkElement | null = null;
  private currentFaviconMode: 'working' | 'waiting_human' | null = null;
  private cleanupListeners: (() => void) | null = null;
  private disposed = false;

  constructor() {
    this.host = document.createElement('div');
    this.host.setAttribute(HOST_ATTR, '1');
    this.host.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;pointer-events:none;background:transparent;border:0;margin:0;padding:0;width:100vw;height:100vh;max-width:none;max-height:none;overflow:visible;';

    if ('popover' in HTMLElement.prototype) {
      try {
        this.host.setAttribute('popover', 'manual');
      } catch {
        // ignore
      }
    }

    const shadow = this.host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = OVERLAY_CSS;
    shadow.appendChild(style);

    this.root = document.createElement('div');
    this.root.className = 'root';
    this.root.dataset.mode = 'hidden';
    this.root.dataset.captured = 'false';
    this.root.dataset.position = this.position;

    const frame = document.createElement('div');
    frame.className = 'frame';
    for (const side of ['top', 'bottom', 'left', 'right']) {
      const bar = document.createElement('div');
      bar.className = `bar ${side}`;
      frame.appendChild(bar);
    }

    const indicatorBar = document.createElement('div');
    indicatorBar.className = 'indicator-bar';

    const avatarBtn = document.createElement('button');
    avatarBtn.type = 'button';
    avatarBtn.className = 'avatar-btn';
    avatarBtn.textContent = 'A';
    avatarBtn.title = 'Open Antigravity Side Panel';
    avatarBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.notifyRuntime({ type: 'overlay.openSidePanel' });
    });

    const statusDot = document.createElement('span');
    statusDot.className = 'status-dot';

    const textGroup = document.createElement('div');
    textGroup.className = 'text-group';

    this.titleEl = document.createElement('span');
    this.titleEl.className = 'title';
    this.titleEl.textContent = 'Antigravity is active';

    this.sepEl = document.createElement('span');
    this.sepEl.className = 'sep';
    this.sepEl.textContent = '•';

    this.activityEl = document.createElement('span');
    this.activityEl.className = 'activity';
    this.activityEl.textContent = '';

    textGroup.append(this.titleEl, this.sepEl, this.activityEl);

    const actions = document.createElement('div');
    actions.className = 'actions';

    const svgNS = 'http://www.w3.org/2000/svg';

    this.dockBtn = document.createElement('button');
    this.dockBtn.type = 'button';
    this.dockBtn.className = 'btn btn-dock';
    this.dockBtn.title = 'Move indicator to bottom';
    const dockSvg = document.createElementNS(svgNS, 'svg');
    dockSvg.setAttribute('viewBox', '0 0 14 14');
    const dockPath = document.createElementNS(svgNS, 'path');
    dockPath.setAttribute('d', 'M3 5.5L7 9.5L11 5.5');
    dockPath.setAttribute('stroke', 'currentColor');
    dockPath.setAttribute('stroke-width', '1.6');
    dockPath.setAttribute('stroke-linecap', 'round');
    dockPath.setAttribute('stroke-linejoin', 'round');
    dockPath.setAttribute('fill', 'none');
    dockSvg.appendChild(dockPath);
    this.dockBtn.appendChild(dockSvg);
    this.dockBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.togglePosition();
    });

    this.primaryBtn = document.createElement('button');
    this.primaryBtn.type = 'button';
    this.primaryBtn.className = 'btn btn-stop';
    this.primaryBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.state.mode === 'working') {
        this.stopByUser();
      } else if (this.state.mode === 'waiting_human') {
        this.doneByUser();
      }
    });

    this.closeBtn = document.createElement('button');
    this.closeBtn.type = 'button';
    this.closeBtn.className = 'btn btn-close';
    this.closeBtn.textContent = '×';
    this.closeBtn.title = 'Disconnect Antigravity from this tab';
    this.closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.notifyRuntime({ type: 'overlay.event', event: 'detached' });
      this.apply({ mode: 'hidden', activity: '' });
    });

    actions.append(this.dockBtn, this.primaryBtn, this.closeBtn);
    indicatorBar.append(avatarBtn, statusDot, textGroup, actions);

    this.cursor = document.createElement('div');
    this.cursor.className = 'cursor';
    this.cursor.dataset.shown = 'false';
    this.cursor.dataset.pressed = 'false';

    const cursorInner = document.createElement('div');
    cursorInner.className = 'cursor-inner';

    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS(svgNS, 'path');
    path.setAttribute('d', 'M4 2.5L4 19L8.6 14.6L11.8 21.3L14.5 19.9L11.3 13.3L17.6 13.3Z');
    path.setAttribute('fill', '#2563eb');
    path.setAttribute('stroke', '#ffffff');
    path.setAttribute('stroke-width', '1.8');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);

    this.cursorTag = document.createElement('span');
    this.cursorTag.className = 'cursor-tag';
    this.cursorTag.textContent = 'Antigravity';

    this.cursorSvg = svg;
    cursorInner.append(svg, this.cursorTag);
    this.cursor.appendChild(cursorInner);

    this.root.append(frame, indicatorBar, this.cursor);
    shadow.appendChild(this.root);

    this.bindEvents();
  }

  private notifyRuntime(payload: OverlayOutboundMessage): void {
    try {
      void chrome.runtime.sendMessage(payload).catch(() => {});
    } catch {
      // ignore if extension context invalidated
    }
  }

  reportError(err: unknown, source: string): void {
    const message = err instanceof Error ? err.message : String(err || 'Overlay error');
    this.notifyRuntime({ type: 'overlay.error', message, source });
  }

  private cancelCursorAnimations(): void {
    try {
      this.moveAnim?.cancel();
    } catch {
      // ignore
    }
    try {
      this.leanAnim?.cancel();
    } catch {
      // ignore
    }
    this.moveAnim = null;
    this.leanAnim = null;
  }

  private bindEvents(): void {
    const ensureTopLayer = (e: Event) => {
      if (e.target === this.host) return;
      if (!this.disposed && this.state.mode !== 'hidden' && this.state.mode !== 'idle') {
        reparentToTopLayer(this.host);
      }
    };
    const onBeforeUnload = () => {
      this.stopKeepAlive();
      this.restoreFavicon();
    };
    document.addEventListener('fullscreenchange', ensureTopLayer, true);
    document.addEventListener('toggle', ensureTopLayer, true);
    window.addEventListener('beforeunload', onBeforeUnload);
    this.cleanupListeners = () => {
      document.removeEventListener('fullscreenchange', ensureTopLayer, true);
      document.removeEventListener('toggle', ensureTopLayer, true);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }

  private setPosition(pos: IndicatorPosition): void {
    this.position = pos;
    this.root.dataset.position = pos;
    this.dockBtn.title = pos === 'bottom' ? 'Move indicator to top' : 'Move indicator to bottom';
  }

  private togglePosition(): void {
    const nextPos: IndicatorPosition = this.position === 'top' ? 'bottom' : 'top';
    this.setPosition(nextPos);
    this.notifyRuntime({ type: 'overlay.setPosition', position: nextPos });
  }

  private startKeepAlive(): void {
    try {
      const activation = navigator.userActivation;
      if (!canStartAudioKeepAlive(activation)) {
        return;
      }
      if (this.keepAliveCtx) {
        if (this.keepAliveCtx.state === 'suspended' && activation?.isActive) {
          void this.keepAliveCtx.resume().catch(() => {});
        }
        return;
      }
      const Ctx = window.AudioContext;
      if (typeof Ctx !== 'function') return;
      const ctx = new Ctx();
      const gain = ctx.createGain();
      gain.gain.value = 0;
      const src = ctx.createConstantSource();
      src.connect(gain);
      gain.connect(ctx.destination);
      src.start();
      this.keepAliveCtx = ctx;
      this.keepAliveSrc = src;
    } catch (err) {
      this.reportError(err, 'overlay.keepAlive');
      this.stopKeepAlive();
    }
  }

  private stopKeepAlive(): void {
    try {
      this.keepAliveSrc?.stop();
    } catch {
      // ignore
    }
    try {
      this.keepAliveSrc?.disconnect();
    } catch {
      // ignore
    }
    try {
      void this.keepAliveCtx?.close().catch(() => {});
    } catch {
      // ignore
    }
    this.keepAliveSrc = null;
    this.keepAliveCtx = null;
  }

  private applyFavicon(mode: 'working' | 'waiting_human'): void {
    if (this.currentFaviconMode === mode) return;
    const color = mode === 'waiting_human' ? '#f59e0b' : '#2563eb';
    const badgeUrl = buildBadgeFaviconUrl(color);

    if (this.savedFavicons === null) {
      const existing = Array.from(
        document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')
      ).filter((el) => !el.hasAttribute('data-agy-favicon'));
      this.savedFavicons = existing.map((el) => ({ el, href: el.href }));
    }

    if (this.savedFavicons.length > 0) {
      for (const entry of this.savedFavicons) {
        if (entry.el.isConnected) {
          entry.el.href = badgeUrl;
        }
      }
    } else if (document.head) {
      if (!this.injectedFavicon || !this.injectedFavicon.isConnected) {
        const link = document.createElement('link');
        link.rel = 'icon';
        link.setAttribute('data-agy-favicon', '1');
        document.head.appendChild(link);
        this.injectedFavicon = link;
      }
      this.injectedFavicon.href = badgeUrl;
    }

    this.currentFaviconMode = mode;
  }

  private restoreFavicon(): void {
    if (this.savedFavicons) {
      for (const entry of this.savedFavicons) {
        if (entry.el.isConnected) {
          entry.el.href = entry.href;
        }
      }
      this.savedFavicons = null;
    }
    if (this.injectedFavicon) {
      this.injectedFavicon.remove();
      this.injectedFavicon = null;
    }
    this.currentFaviconMode = null;
  }

  private stopByUser(): void {
    this.apply({
      mode: 'idle',
      activity: ''
    });
    this.notifyRuntime({ type: 'overlay.event', event: 'stopped' });
  }

  private doneByUser(): void {
    this.apply({
      mode: 'idle',
      activity: ''
    });
    this.notifyRuntime({ type: 'overlay.event', event: 'resumed' });
  }

  private render(): void {
    const mode = this.state.mode;
    this.root.dataset.mode = mode;

    let activityText = '';
    if (mode === 'working') {
      this.titleEl.textContent = 'Antigravity is working';
      activityText = this.state.activity || 'Working…';
      this.primaryBtn.style.display = 'inline-flex';
      this.primaryBtn.className = 'btn btn-stop';
      this.primaryBtn.textContent = 'Stop';
    } else if (mode === 'waiting_human') {
      this.titleEl.textContent = 'Your turn';
      activityText =
        this.state.note || this.state.activity || 'Complete this step, then click Done';
      this.primaryBtn.style.display = 'inline-flex';
      this.primaryBtn.className = 'btn btn-done';
      this.primaryBtn.textContent = 'Done';
    } else if (mode === 'finished') {
      this.titleEl.textContent = 'Antigravity finished';
      activityText = this.state.activity || 'Task complete';
      this.primaryBtn.style.display = 'none';
    }

    this.activityEl.textContent = activityText;
    const hasActivity = activityText.length > 0;
    this.sepEl.style.display = hasActivity ? 'inline' : 'none';
    this.activityEl.style.display = hasActivity ? 'inline' : 'none';
  }

  apply(next: OverlayStatePayload): void {
    if (this.disposed) return;
    this.state = next;

    if (next.position === 'top' || next.position === 'bottom') {
      this.setPosition(next.position);
    }

    if (next.mode === 'working') {
      this.startKeepAlive();
      this.applyFavicon('working');
    } else if (next.mode === 'waiting_human') {
      this.stopKeepAlive();
      this.applyFavicon('waiting_human');
    } else {
      this.stopKeepAlive();
      this.restoreFavicon();
    }

    if (next.mode === 'hidden' || next.mode === 'idle') {
      this.root.dataset.mode = next.mode;
      this.cursor.dataset.shown = 'false';
      this.cancelCursorAnimations();
      if (this.cursorIdleTimer !== null) {
        clearTimeout(this.cursorIdleTimer);
        this.cursorIdleTimer = null;
      }
      try {
        if (this.host.matches(':popover-open')) {
          (this.host as HTMLElement & { hidePopover?: () => void }).hidePopover?.();
        }
      } catch {
        // ignore
      }
      this.host.remove();
      return;
    }

    this.render();
    reparentToTopLayer(this.host);
  }

  setCaptureHidden(hidden: boolean): void {
    if (this.disposed) return;
    this.root.dataset.captured = hidden ? 'true' : 'false';
  }

  pointer(ev: PointerEventPayload): number {
    if (this.disposed || this.state.mode === 'hidden' || this.state.mode === 'idle') return 0;
    const target = {
      x: Math.round(ev.x),
      y: Math.round(ev.y)
    };
    const from = this.cursorPos ?? {
      x: Math.min(Math.max(12, target.x - 56), Math.max(12, window.innerWidth - 12)),
      y: Math.min(Math.max(12, target.y - 36), Math.max(12, window.innerHeight - 12))
    };

    this.cursor.dataset.shown = 'true';
    if (ev.tag) {
      this.cursorTag.textContent = ev.tag;
    }

    let durationMs = 0;
    if (ev.kind === 'move') {
      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const trajectory = computeCursorTrajectory(from, target, { reducedMotion });
      durationMs = trajectory.durationMs;
      this.cancelCursorAnimations();
      this.cursor.style.transform = `translate3d(${target.x}px, ${target.y}px, 0)`;
      this.cursorSvg.style.transform = 'rotate(0deg)';

      if (durationMs > 0 && typeof this.cursor.animate === 'function') {
        const moveAnim = this.cursor.animate(
          trajectory.points.map((pt) => ({ transform: `translate3d(${pt.x}px, ${pt.y}px, 0)` })),
          { duration: durationMs, fill: 'none' }
        );
        moveAnim.onfinish = () => {
          if (this.moveAnim === moveAnim) this.moveAnim = null;
        };
        this.moveAnim = moveAnim;

        const leanAnim = this.cursorSvg.animate(
          trajectory.anglesDeg.map((deg) => ({ transform: `rotate(${deg}deg)` })),
          { duration: durationMs, fill: 'none' }
        );
        leanAnim.onfinish = () => {
          if (this.leanAnim === leanAnim) this.leanAnim = null;
        };
        this.leanAnim = leanAnim;
      }
      this.cursorPos = target;
    } else {
      this.cancelCursorAnimations();
      this.cursor.style.transform = `translate3d(${target.x}px, ${target.y}px, 0)`;
      this.cursorSvg.style.transform = 'rotate(0deg)';
      this.cursorPos = target;

      if (ev.kind === 'down') {
        this.cursor.dataset.pressed = 'true';
        const ripple = document.createElement('div');
        ripple.className = 'ripple';
        ripple.style.left = `${target.x}px`;
        ripple.style.top = `${target.y}px`;
        this.root.appendChild(ripple);
        window.setTimeout(() => ripple.remove(), 460);
      } else if (ev.kind === 'up') {
        this.cursor.dataset.pressed = 'false';
      }
    }

    if (this.cursorIdleTimer !== null) clearTimeout(this.cursorIdleTimer);
    this.cursorIdleTimer = window.setTimeout(() => {
      this.cursor.dataset.shown = 'false';
    }, 1400);

    return durationMs;
  }

  dispose(): void {
    this.disposed = true;
    this.cleanupListeners?.();
    this.cleanupListeners = null;
    this.stopKeepAlive();
    this.restoreFavicon();
    this.cancelCursorAnimations();
    if (this.cursorIdleTimer !== null) clearTimeout(this.cursorIdleTimer);
    this.host.remove();
  }
}

(() => {
  if (window.top !== window) return;
  const g = globalThis as Record<string, unknown>;
  if (g[OVERLAY_KEY]) return;

  for (const stale of document.querySelectorAll(`[${HOST_ATTR}]`)) {
    stale.remove();
  }

  const controller = new AntigravityOverlayController();
  g[OVERLAY_KEY] = controller;

  chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;
    const msg = message as {
      type?: string;
      state?: OverlayStatePayload;
      pointer?: PointerEventPayload;
      hidden?: boolean;
    };

    try {
      if (msg.type === 'overlay.apply' && msg.state) {
        controller.apply(msg.state);
        return false;
      }
      if (msg.type === 'overlay.captureHidden') {
        controller.setCaptureHidden(Boolean(msg.hidden));
        requestAnimationFrame(() => {
          requestAnimationFrame(() => sendResponse({ ok: true }));
        });
        return true;
      }
      if (msg.type === 'overlay.pointer' && msg.pointer) {
        const durationMs = controller.pointer(msg.pointer);
        sendResponse({ ok: true, durationMs });
        return false;
      }
      if (msg.type === 'overlay.dispose') {
        controller.dispose();
        delete g[OVERLAY_KEY];
        return false;
      }
      return false;
    } catch (err) {
      controller.reportError(err, 'overlay.message');
      return false;
    }
  });
})();
