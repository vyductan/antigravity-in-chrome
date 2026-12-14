import type { TakeoverMode } from './protocol.js';

export interface SessionTabRef {
  tabId: number;
  sessionKey: string;
}

export interface ReusableTabCandidate {
  tabId: number;
  sessionKey: string;
  activeOps: number;
  mode: TakeoverMode;
  url: string;
  lastActivityAt: number;
}

export function resolveFinishTaskTargets(
  sessions: ReadonlyArray<SessionTabRef>,
  opts: { tabId?: number; sessionKey: string }
): number[] {
  if (typeof opts.tabId === 'number') {
    return [opts.tabId];
  }
  if (opts.sessionKey !== 'default') {
    return sessions.filter((s) => s.sessionKey === opts.sessionKey).map((s) => s.tabId);
  }
  return sessions.map((s) => s.tabId);
}

export function isSameNavigationUrl(currentUrl: string | undefined, targetUrl: string): boolean {
  if (!currentUrl) return false;
  try {
    return new URL(currentUrl).href === new URL(targetUrl).href;
  } catch {
    return false;
  }
}

export function selectReusableTabCandidate(
  candidates: ReadonlyArray<ReusableTabCandidate>,
  targetUrl: string,
  sessionKey: string
): number | null {
  let targetOrigin = '';
  let targetPath = '';
  try {
    const parsed = new URL(targetUrl);
    targetOrigin = parsed.origin;
    targetPath = `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }

  const scored: Array<{ score: number; tabId: number; lastActivityAt: number }> = [];
  for (const candidate of candidates) {
    if (candidate.activeOps > 0 || candidate.mode === 'waiting_human') continue;
    if (
      candidate.sessionKey !== sessionKey &&
      !(sessionKey === 'default' && !candidate.sessionKey)
    ) {
      continue;
    }

    const rawUrl = candidate.url || '';
    if (!rawUrl || rawUrl === 'about:blank' || rawUrl.startsWith('chrome://newtab')) {
      scored.push({ score: 3, tabId: candidate.tabId, lastActivityAt: candidate.lastActivityAt });
      continue;
    }

    try {
      const current = new URL(rawUrl);
      if (`${current.origin}${current.pathname}` === targetPath) {
        scored.push({ score: 2, tabId: candidate.tabId, lastActivityAt: candidate.lastActivityAt });
      } else if (current.origin === targetOrigin) {
        scored.push({ score: 1, tabId: candidate.tabId, lastActivityAt: candidate.lastActivityAt });
      }
    } catch {
      // ignore non-standard URLs
    }
  }

  scored.sort((a, b) => b.score - a.score || b.lastActivityAt - a.lastActivityAt);
  return scored[0]?.tabId ?? null;
}

export function computeTabGroupStatus(
  modes: ReadonlyArray<TakeoverMode>
): 'idle' | 'working' | 'waiting_human' | 'finished' {
  if (modes.some((m) => m === 'waiting_human')) return 'waiting_human';
  if (modes.some((m) => m === 'working')) return 'working';
  if (modes.some((m) => m === 'finished')) return 'finished';
  return 'idle';
}

export interface WaiterHandle<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function createWaiterRegistry<T>() {
  const waiters = new Map<number, WaiterHandle<T>>();

  return {
    set(
      tabId: number,
      resolve: (value: T) => void,
      reject: (err: Error) => void,
      timer: ReturnType<typeof setTimeout>
    ): void {
      waiters.set(tabId, { resolve, reject, timer });
    },
    has(tabId: number): boolean {
      return waiters.has(tabId);
    },
    delete(tabId: number): boolean {
      const existing = waiters.get(tabId);
      if (existing) clearTimeout(existing.timer);
      return waiters.delete(tabId);
    },
    resolve(tabId: number, value: T): boolean {
      const existing = waiters.get(tabId);
      if (!existing) return false;
      clearTimeout(existing.timer);
      waiters.delete(tabId);
      existing.resolve(value);
      return true;
    },
    reject(tabId: number, err: Error): boolean {
      const existing = waiters.get(tabId);
      if (!existing) return false;
      clearTimeout(existing.timer);
      waiters.delete(tabId);
      existing.reject(err);
      return true;
    }
  };
}
