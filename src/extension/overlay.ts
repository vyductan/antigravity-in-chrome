import type { TakeoverMode } from '../shared/index.js';

export interface OverlayStatePayload {
  mode: TakeoverMode;
  activity: string;
  note?: string | null;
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

.root[data-mode="hidden"] {
  opacity: 0;
  visibility: hidden;
}

.root[data-mode="paused"],
.root[data-mode="waiting_human"] {
  --accent: #f59e0b;
  --accent-2: #f97316;
  --accent-glow: rgba(245, 158, 11, 0.4);
}

.root[data-mode="finished"] {
  --accent: #10b981;
  --accent-2: #06b6d4;
  --accent-glow: rgba(16, 185, 129, 0.36);
}

/* Protective shield during agent control */
.shield {
  display: none;
  position: fixed;
  inset: 0;
  pointer-events: auto;
  cursor: pointer;
}

.root[data-mode="working"] .shield {
  display: block;
}

.root[data-agent-busy="true"] .shield {
  pointer-events: none;
}

/* Glowing viewport frame */
.frame {
  position: fixed;
  inset: 0;
  pointer-events: none;
  box-shadow: inset 0 0 24px var(--accent-glow);
  transition: box-shadow 260ms ease;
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

/* Top-center indicator bar */
.indicator-bar {
  position: fixed;
  top: 10px;
  left: 50%;
  transform: translateX(-50%);
  min-width: 280px;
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

.root[data-mode="paused"] .activity,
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

.btn-pause {
  background: rgba(255, 255, 255, 0.14);
  color: #f8fafc;
}

.btn-done {
  background: #2563eb;
  color: #ffffff;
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

/* Shield hover hint */
.hint {
  position: fixed;
  top: 0;
  left: 0;
  transform: translate(14px, 16px);
  padding: 5px 10px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.16);
  color: #f8fafc;
  font-size: 11.5px;
  white-space: nowrap;
  pointer-events: none;
  opacity: 0;
  transition: opacity 150ms ease;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
}

.root[data-hint="true"] .hint {
  opacity: 1;
}

/* Smooth animated virtual cursor */
.cursor {
  position: fixed;
  top: 0;
  left: 0;
  pointer-events: none;
  opacity: 0;
  transform: translate3d(-100px, -100px, 0);
  transition: transform 230ms var(--ease), opacity 180ms ease;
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

function reparentToTopLayer(host: HTMLElement): void {
  const targetParent = document.documentElement || document.body;
  if (!targetParent) return;
  if (!host.isConnected) {
    targetParent.appendChild(host);
  }
  const hasPopover = typeof (host as HTMLElement & { showPopover?: () => void }).showPopover === 'function';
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
  private readonly shield: HTMLDivElement;
  private readonly titleEl: HTMLSpanElement;
  private readonly activityEl: HTMLSpanElement;
  private readonly primaryBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly hint: HTMLDivElement;
  private readonly cursor: HTMLDivElement;
  private readonly cursorTag: HTMLSpanElement;

  private state: OverlayStatePayload = {
    mode: 'hidden',
    activity: ''
  };
  private hintTimer: number | null = null;
  private cursorIdleTimer: number | null = null;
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
    this.root.dataset.hint = 'false';
    this.root.dataset.agentBusy = 'false';

    this.shield = document.createElement('div');
    this.shield.className = 'shield';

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
    this.titleEl.textContent = 'Antigravity is controlling this tab';

    const sep = document.createElement('span');
    sep.className = 'sep';
    sep.textContent = '•';

    this.activityEl = document.createElement('span');
    this.activityEl.className = 'activity';
    this.activityEl.textContent = '';

    textGroup.append(this.titleEl, sep, this.activityEl);

    const actions = document.createElement('div');
    actions.className = 'actions';

    this.primaryBtn = document.createElement('button');
    this.primaryBtn.type = 'button';
    this.primaryBtn.className = 'btn btn-pause';
    this.primaryBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.state.mode === 'working') {
        this.pauseByUser();
      } else if (this.state.mode === 'paused' || this.state.mode === 'waiting_human') {
        this.resumeToAgent();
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

    actions.append(this.primaryBtn, this.closeBtn);
    indicatorBar.append(avatarBtn, statusDot, textGroup, actions);

    this.hint = document.createElement('div');
    this.hint.className = 'hint';
    this.hint.textContent = 'Click or press Esc to take control';

    this.cursor = document.createElement('div');
    this.cursor.className = 'cursor';
    this.cursor.dataset.shown = 'false';
    this.cursor.dataset.pressed = 'false';

    const cursorInner = document.createElement('div');
    cursorInner.className = 'cursor-inner';

    const svgNS = 'http://www.w3.org/2000/svg';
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

    cursorInner.append(svg, this.cursorTag);
    this.cursor.appendChild(cursorInner);

    this.root.append(this.shield, frame, indicatorBar, this.hint, this.cursor);
    shadow.appendChild(this.root);

    this.bindEvents();
  }

  private notifyRuntime(payload: Record<string, unknown>): void {
    try {
      void chrome.runtime.sendMessage(payload).catch(() => {});
    } catch {
      // ignore if extension context invalidated
    }
  }

  private bindEvents(): void {
    this.shield.addEventListener('pointermove', (e) => {
      if (this.state.mode !== 'working') return;
      this.hint.style.left = `${Math.min(window.innerWidth - 260, Math.max(8, Math.round(e.clientX)))}px`;
      this.hint.style.top = `${Math.min(window.innerHeight - 40, Math.max(8, Math.round(e.clientY)))}px`;
      this.root.dataset.hint = 'true';
      if (this.hintTimer !== null) clearTimeout(this.hintTimer);
      this.hintTimer = window.setTimeout(() => {
        this.root.dataset.hint = 'false';
      }, 1500);
    });

    this.shield.addEventListener('pointerleave', () => {
      this.root.dataset.hint = 'false';
    });

    this.shield.addEventListener('click', (e) => {
      if (!e.isTrusted || this.state.mode !== 'working') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.pauseByUser();
    });

    window.addEventListener(
      'keydown',
      (e) => {
        if (!e.isTrusted) return;
        if (this.state.mode === 'working' && e.key === 'Escape') {
          e.preventDefault();
          e.stopImmediatePropagation();
          this.pauseByUser();
        }
      },
      true
    );

    const ensureTopLayer = (e: Event) => {
      if (e.target === this.host) return;
      if (!this.disposed && this.state.mode !== 'hidden') {
        reparentToTopLayer(this.host);
      }
    };
    document.addEventListener('fullscreenchange', ensureTopLayer, true);
    document.addEventListener('toggle', ensureTopLayer, true);
  }

  private pauseByUser(): void {
    this.root.dataset.hint = 'false';
    this.apply({
      mode: 'paused',
      activity: 'Paused — click Done to hand control back'
    });
    this.notifyRuntime({ type: 'overlay.event', event: 'paused' });
  }

  private resumeToAgent(): void {
    this.apply({
      mode: 'working',
      activity: 'Resuming…'
    });
    this.notifyRuntime({ type: 'overlay.event', event: 'resumed' });
  }

  private render(): void {
    const mode = this.state.mode;
    this.root.dataset.mode = mode;

    if (mode === 'working') {
      this.titleEl.textContent = 'Antigravity is controlling this tab';
      this.activityEl.textContent = this.state.activity || 'Working…';
      this.primaryBtn.style.display = 'inline-flex';
      this.primaryBtn.className = 'btn btn-pause';
      this.primaryBtn.textContent = 'Pause';
    } else if (mode === 'paused' || mode === 'waiting_human') {
      this.titleEl.textContent = 'You are in control';
      this.activityEl.textContent =
        this.state.note || this.state.activity || 'Finish your step and click Done to resume';
      this.primaryBtn.style.display = 'inline-flex';
      this.primaryBtn.className = 'btn btn-done';
      this.primaryBtn.textContent = 'Done';
    } else if (mode === 'finished') {
      this.titleEl.textContent = 'Antigravity finished';
      this.activityEl.textContent = this.state.activity || 'Task complete';
      this.primaryBtn.style.display = 'none';
    }
  }

  apply(next: OverlayStatePayload): void {
    if (this.disposed) return;
    this.state = next;

    if (next.mode === 'hidden') {
      this.root.dataset.mode = 'hidden';
      this.root.dataset.hint = 'false';
      this.cursor.dataset.shown = 'false';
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

  setAgentBusy(active: boolean): void {
    if (this.disposed) return;
    this.root.dataset.agentBusy = String(active);
  }

  pointer(ev: PointerEventPayload): void {
    if (this.disposed || this.state.mode === 'hidden') return;
    const x = Math.round(ev.x);
    const y = Math.round(ev.y);
    this.cursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    this.cursor.dataset.shown = 'true';
    if (ev.tag) {
      this.cursorTag.textContent = ev.tag;
    }
    if (ev.kind === 'down') {
      this.cursor.dataset.pressed = 'true';
      const ripple = document.createElement('div');
      ripple.className = 'ripple';
      ripple.style.left = `${x}px`;
      ripple.style.top = `${y}px`;
      this.root.appendChild(ripple);
      window.setTimeout(() => ripple.remove(), 460);
    } else if (ev.kind === 'up') {
      this.cursor.dataset.pressed = 'false';
    }

    if (this.cursorIdleTimer !== null) clearTimeout(this.cursorIdleTimer);
    this.cursorIdleTimer = window.setTimeout(() => {
      this.cursor.dataset.shown = 'false';
    }, 2600);
  }

  dispose(): void {
    this.disposed = true;
    if (this.hintTimer !== null) clearTimeout(this.hintTimer);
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
      active?: boolean;
    };

    if (msg.type === 'overlay.apply' && msg.state) {
      controller.apply(msg.state);
      return false;
    }
    if (msg.type === 'overlay.agentBusy') {
      controller.setAgentBusy(Boolean(msg.active));
      requestAnimationFrame(() => {
        requestAnimationFrame(() => sendResponse({ ok: true }));
      });
      return true;
    }
    if (msg.type === 'overlay.pointer' && msg.pointer) {
      controller.pointer(msg.pointer);
      return false;
    }
    if (msg.type === 'overlay.dispose') {
      controller.dispose();
      delete g[OVERLAY_KEY];
      return false;
    }
    return false;
  });
})();
