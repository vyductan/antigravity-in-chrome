import {
  isSameNavigationUrl,
  prescreenUrl,
  resolveFinishTaskTargets,
  resolveWindowSize,
  sanitizeGroupTitle,
  scrubSensitiveUrl,
  type BatchStep,
  type BrowserCommandRequest,
  type BrowserSummaryTab,
  type TabGroupColor,
  type WindowSizePreset,
  type WireMessage
} from '../../shared/index.js';
import {
  attachDebugger,
  captureScreenshot,
  captureSnapshot,
  detachDebugger,
  dispatchClick,
  dispatchDrag,
  dispatchHover,
  dispatchKey,
  dispatchScroll,
  dispatchType,
  evaluateExpression,
  extractPageText,
  getDiagnostics,
  resolveTarget,
  selectOption,
  setFileInputFiles,
  waitForCondition
} from '../cdp.js';
import { broadcastStatus } from './bridge.js';
import {
  assertTabReady,
  attachControlledTab,
  clearIdleHideTimer,
  closeControlledTab,
  detachControlledTab,
  findReusableTabForOpen,
  resetSessionToIdle,
  scheduleIdleHide,
  sendPointerToTab,
  setOverlayCaptureHidden,
  syncOverlayToTab,
  syncTabGroupPrefix,
  waitForTabLoadComplete,
  withWorkingState
} from './sessions.js';
import {
  CodedError,
  FINISHED_LINGER_MS,
  addLocalLog,
  bgState,
  ensureInitialized,
  persistSessionState,
  sessions,
  takeoverWaiters,
  type ControlledSession
} from './state.js';

export async function animatePointerAndRun<T>(
  session: ControlledSession,
  label: string,
  point: { x: number; y: number },
  tag: string,
  clickAnim: boolean,
  fn: () => Promise<T>
): Promise<T> {
  const epoch = session.grantEpoch;
  session.mode = 'working';
  session.overlayHidden = false;
  session.activity = label;
  await syncOverlayToTab(session);
  const moveMs = await sendPointerToTab(session.tabId, {
    kind: 'move',
    x: point.x,
    y: point.y,
    tag
  });

  if (moveMs > 0) {
    await new Promise((r) => setTimeout(r, Math.min(moveMs, 400)));
  }
  await assertTabReady(session.tabId, epoch);

  if (clickAnim) {
    await sendPointerToTab(session.tabId, { kind: 'down', x: point.x, y: point.y, tag });
  }
  const result = await fn();
  if (clickAnim) {
    await new Promise((r) => setTimeout(r, 70));
    await sendPointerToTab(session.tabId, { kind: 'up', x: point.x, y: point.y, tag });
  }
  const now = Date.now();
  session.lastDebuggerActivityAt = now;
  session.lastActivityAt = now;
  return result;
}

export async function executeTabAction(
  command: string,
  args: Record<string, unknown>,
  expectedEpoch?: number,
  sessionMeta?: { sessionKey?: string; groupTitle?: string }
): Promise<unknown> {
  const tabId = Number(args.tabId);
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new CodedError('INVALID_ARGS', 'Valid tabId is required.');
  }

  switch (command) {
    case 'attach_tab': {
      const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : '';
      const active = args.active === true;
      const session = await attachControlledTab(tabId, {
        label,
        initialMode: 'idle',
        sessionKey: sessionMeta?.sessionKey,
        groupTitle: sessionMeta?.groupTitle
      });
      if (active) {
        await chrome.tabs.update(tabId, { active: true });
      }
      await attachDebugger(tabId);
      const tab = await chrome.tabs.get(tabId);
      return {
        attached: true,
        tabId,
        active: Boolean(tab.active),
        groupId: session.groupId,
        groupTitle: session.groupTitle,
        grantEpoch: session.grantEpoch,
        url: scrubSensitiveUrl(tab.url || ''),
        title: tab.title || ''
      };
    }

    case 'detach_tab': {
      await detachControlledTab(tabId, { ungroup: true, disposeOverlay: true });
      return { detached: true, tabId };
    }

    case 'close_tab': {
      await closeControlledTab(tabId);
      return { closed: true, tabId };
    }

    case 'navigate': {
      const url = String(args.url || '');
      const check = prescreenUrl(url, bgState.cachedSettings.blocklist);
      if (!check.allowed) {
        throw new CodedError('URL_BLOCKED', check.reason || 'URL blocked.');
      }
      const host = new URL(url).hostname;
      const label = `Opening ${host}…`;
      const session = await attachControlledTab(tabId, {
        label,
        initialMode: 'working',
        sessionKey: sessionMeta?.sessionKey,
        groupTitle: sessionMeta?.groupTitle
      });
      const epoch = expectedEpoch ?? session.grantEpoch;
      await assertTabReady(tabId, epoch);
      return withWorkingState(session, async () => {
        session.activity = label;
        await syncOverlayToTab(session);
        await chrome.tabs.update(tabId, { url });
        await waitForTabLoadComplete(tabId);
        await assertTabReady(tabId, epoch);
        const tab = await chrome.tabs.get(tabId);
        return {
          tabId,
          url: scrubSensitiveUrl(tab.url || url),
          title: tab.title || ''
        };
      });
    }

    case 'history': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const action = String(args.action || 'reload');
      return withWorkingState(session, async () => {
        session.activity =
          action === 'back'
            ? 'Going back…'
            : action === 'forward'
              ? 'Going forward…'
              : 'Reloading page…';
        await syncOverlayToTab(session);
        if (action === 'back') await chrome.tabs.goBack(tabId);
        else if (action === 'forward') await chrome.tabs.goForward(tabId);
        else await chrome.tabs.reload(tabId);
        await waitForTabLoadComplete(tabId);
        await assertTabReady(tabId, expectedEpoch);
        const tab = await chrome.tabs.get(tabId);
        return { tabId, action, url: scrubSensitiveUrl(tab.url || ''), title: tab.title || '' };
      });
    }

    case 'snapshot': {
      const session = await assertTabReady(tabId, expectedEpoch);
      return withWorkingState(session, async () => {
        session.activity = 'Reading page structure…';
        await syncOverlayToTab(session);
        return captureSnapshot(tabId, {
          interactiveOnly: Boolean(args.interactiveOnly),
          selector: typeof args.selector === 'string' ? args.selector : undefined,
          inViewportOnly: Boolean(args.inViewportOnly),
          textFilter: typeof args.textFilter === 'string' ? args.textFilter : undefined,
          maxNodes: typeof args.maxNodes === 'number' ? args.maxNodes : undefined
        });
      });
    }

    case 'screenshot': {
      const session = await assertTabReady(tabId, expectedEpoch);
      return withWorkingState(session, async () => {
        await setOverlayCaptureHidden(tabId, true);
        try {
          const shot = await captureScreenshot(
            tabId,
            args.format === 'jpeg' ? 'jpeg' : 'png',
            typeof args.quality === 'number' ? args.quality : undefined
          );
          const tab = await chrome.tabs.get(tabId);
          return {
            ...shot,
            tabId,
            url: scrubSensitiveUrl(tab.url || '')
          };
        } finally {
          await setOverlayCaptureHidden(tabId, false);
        }
      });
    }

    case 'click': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const point = await resolveTarget(tabId, {
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        selector: typeof args.selector === 'string' ? args.selector : undefined,
        x: typeof args.x === 'number' ? args.x : undefined,
        y: typeof args.y === 'number' ? args.y : undefined
      });
      const focus = args.focus === true;
      const label = args.ref ? `Clicking [${args.ref}]…` : 'Clicking element…';
      const button = args.button === 'right' || args.button === 'middle' ? args.button : 'left';
      const clickCount = typeof args.clickCount === 'number' ? args.clickCount : 1;

      return withWorkingState(session, async () => {
        if (focus) {
          const preTab = await chrome.tabs.get(tabId);
          if (!preTab.active) {
            await chrome.tabs.update(tabId, { active: true });
          }
        }
        await animatePointerAndRun(session, label, point, 'Click', true, async () => {
          await dispatchClick(tabId, point.x, point.y, button, clickCount);
        });
        const tab = await chrome.tabs.get(tabId);
        const tabActive = Boolean(tab.active);
        return {
          clicked: true,
          tabId,
          tabActive,
          x: Math.round(point.x),
          y: Math.round(point.y),
          ...(tabActive
            ? {}
            : {
                warning:
                  'TAB_NOT_ACTIVE: Tab is in the background; mouse clicks may not trigger page handlers until focused. Retry browser_click with focus: true.'
              })
        };
      });
    }

    case 'hover': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const point = await resolveTarget(tabId, {
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        selector: typeof args.selector === 'string' ? args.selector : undefined,
        x: typeof args.x === 'number' ? args.x : undefined,
        y: typeof args.y === 'number' ? args.y : undefined
      });
      return withWorkingState(session, async () => {
        await animatePointerAndRun(session, 'Hovering…', point, 'Hover', false, async () => {
          await dispatchHover(tabId, point.x, point.y);
        });
        return { hovered: true, tabId, x: Math.round(point.x), y: Math.round(point.y) };
      });
    }

    case 'drag': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const fromPt = await resolveTarget(tabId, {
        ref: typeof args.fromRef === 'string' ? args.fromRef : undefined,
        selector: typeof args.fromSelector === 'string' ? args.fromSelector : undefined,
        x: typeof args.fromX === 'number' ? args.fromX : undefined,
        y: typeof args.fromY === 'number' ? args.fromY : undefined
      });
      const toPt = await resolveTarget(tabId, {
        ref: typeof args.toRef === 'string' ? args.toRef : undefined,
        selector: typeof args.toSelector === 'string' ? args.toSelector : undefined,
        x: typeof args.toX === 'number' ? args.toX : undefined,
        y: typeof args.toY === 'number' ? args.toY : undefined
      });
      const steps = typeof args.steps === 'number' ? args.steps : 12;
      const epoch = expectedEpoch ?? session.grantEpoch;

      return withWorkingState(session, async () => {
        session.activity = 'Dragging element…';
        await syncOverlayToTab(session);
        const moveMs = await sendPointerToTab(tabId, {
          kind: 'move',
          x: fromPt.x,
          y: fromPt.y,
          tag: 'Drag'
        });
        if (moveMs > 0) {
          await new Promise((r) => setTimeout(r, Math.min(moveMs, 400)));
        }
        await assertTabReady(tabId, epoch);
        await sendPointerToTab(tabId, { kind: 'down', x: fromPt.x, y: fromPt.y, tag: 'Drag' });
        await Promise.all([
          dispatchDrag(tabId, fromPt, toPt, steps),
          (async () => {
            const dragMoveMs = await sendPointerToTab(tabId, {
              kind: 'move',
              x: toPt.x,
              y: toPt.y,
              tag: 'Drop'
            });
            if (dragMoveMs > 0) {
              await new Promise((r) => setTimeout(r, Math.min(dragMoveMs, 400)));
            }
          })()
        ]);
        await sendPointerToTab(tabId, { kind: 'up', x: toPt.x, y: toPt.y, tag: 'Drop' });
        const now = Date.now();
        session.lastDebuggerActivityAt = now;
        session.lastActivityAt = now;
        return {
          dragged: true,
          tabId,
          from: { x: Math.round(fromPt.x), y: Math.round(fromPt.y) },
          to: { x: Math.round(toPt.x), y: Math.round(toPt.y) }
        };
      });
    }

    case 'resize_window': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const preset =
        args.preset === 'mobile' || args.preset === 'tablet' || args.preset === 'desktop'
          ? (args.preset as WindowSizePreset)
          : undefined;
      let dims: { width: number; height: number };
      try {
        dims = resolveWindowSize({
          width: typeof args.width === 'number' ? args.width : undefined,
          height: typeof args.height === 'number' ? args.height : undefined,
          preset
        });
      } catch (err) {
        throw new CodedError(
          'INVALID_ARGS',
          err instanceof Error ? err.message : 'Invalid window dimensions.'
        );
      }
      return withWorkingState(session, async () => {
        session.activity = `Resizing window to ${dims.width}×${dims.height}…`;
        await syncOverlayToTab(session);
        const tab = await chrome.tabs.get(tabId);
        const updated = await chrome.windows.update(tab.windowId, {
          state: 'normal',
          width: dims.width,
          height: dims.height
        });
        return {
          resized: true,
          tabId,
          windowId: tab.windowId,
          width: updated.width ?? dims.width,
          height: updated.height ?? dims.height
        };
      });
    }

    case 'get_page_text': {
      const session = await assertTabReady(tabId, expectedEpoch);
      return withWorkingState(session, async () => {
        session.activity = 'Reading page text…';
        await syncOverlayToTab(session);
        const res = await extractPageText(tabId, {
          selector: typeof args.selector === 'string' ? args.selector : undefined,
          maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined
        });
        return { tabId, ...res };
      });
    }

    case 'type': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const text = String(args.text ?? '');
      const hasTarget = Boolean(args.ref || args.selector);
      let backendNodeId: number | undefined;
      let point: { x: number; y: number } | undefined;

      if (hasTarget) {
        const resolved = await resolveTarget(tabId, {
          ref: typeof args.ref === 'string' ? args.ref : undefined,
          selector: typeof args.selector === 'string' ? args.selector : undefined
        });
        backendNodeId = resolved.backendNodeId;
        point = { x: resolved.x, y: resolved.y };
      }

      const mode = args.mode === 'cdp' || args.mode === 'react' ? args.mode : 'auto';
      const runType = () =>
        dispatchType(tabId, {
          text,
          backendNodeId,
          clear: Boolean(args.clear),
          submit: Boolean(args.submit),
          mode
        });

      return withWorkingState(session, async () => {
        let res;
        if (point) {
          res = await animatePointerAndRun(
            session,
            'Typing text…',
            point,
            'Type',
            true,
            async () => {
              await dispatchClick(tabId, point!.x, point!.y, 'left', 1);
              return runType();
            }
          );
        } else {
          session.activity = 'Typing text…';
          await syncOverlayToTab(session);
          res = await runType();
        }

        return {
          typed: res.typed,
          modeUsed: res.modeUsed,
          redacted: res.redacted,
          tabId
        };
      });
    }

    case 'press_key': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const key = String(args.key || '');
      const modifiers = Array.isArray(args.modifiers) ? args.modifiers.map(String) : [];
      return withWorkingState(session, async () => {
        session.activity = `Pressing ${key}`;
        await syncOverlayToTab(session);
        await dispatchKey(tabId, key, modifiers);
        return { pressed: true, tabId, key };
      });
    }

    case 'scroll': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const dir =
        args.direction === 'up' || args.direction === 'left' || args.direction === 'right'
          ? args.direction
          : 'down';
      const amount = typeof args.amount === 'number' ? args.amount : 500;
      let point: { x: number; y: number } | undefined;
      if (args.ref || args.selector) {
        const resolved = await resolveTarget(tabId, {
          ref: typeof args.ref === 'string' ? args.ref : undefined,
          selector: typeof args.selector === 'string' ? args.selector : undefined
        });
        point = { x: resolved.x, y: resolved.y };
      }
      return withWorkingState(session, async () => {
        session.activity = `Scrolling ${dir}…`;
        await syncOverlayToTab(session);
        if (point) {
          await sendPointerToTab(tabId, { kind: 'move', x: point.x, y: point.y, tag: 'Scroll' });
        }
        const scrollRes = await dispatchScroll(tabId, dir, amount, point);
        return { scrolled: true, tabId, direction: dir, amount, ...scrollRes };
      });
    }

    case 'select_option': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const resolved = await resolveTarget(tabId, {
        ref: typeof args.ref === 'string' ? args.ref : undefined,
        selector: typeof args.selector === 'string' ? args.selector : undefined
      });
      if (resolved.backendNodeId === undefined) {
        throw new CodedError('INVALID_TARGET', 'select_option requires ref or selector.');
      }
      return withWorkingState(session, async () => {
        const res = await animatePointerAndRun(
          session,
          'Selecting option…',
          resolved,
          'Select',
          false,
          () =>
            selectOption(tabId, {
              backendNodeId: resolved.backendNodeId!,
              value: typeof args.value === 'string' ? args.value : undefined,
              label: typeof args.label === 'string' ? args.label : undefined
            })
        );
        return { tabId, ...res };
      });
    }

    case 'upload_file': {
      const session = await assertTabReady(tabId, expectedEpoch);
      const files = Array.isArray(args.files) ? args.files.map(String) : [];
      let backendNodeId: number | undefined;
      if (typeof args.ref === 'string' && args.ref.trim()) {
        const resolved = await resolveTarget(tabId, { ref: args.ref });
        backendNodeId = resolved.backendNodeId;
      }
      return withWorkingState(session, async () => {
        session.activity = `Uploading ${files.length} file(s)…`;
        await syncOverlayToTab(session);
        const res = await setFileInputFiles(tabId, files, {
          backendNodeId,
          selector: typeof args.selector === 'string' ? args.selector : undefined,
          index: typeof args.index === 'number' ? args.index : undefined
        });
        return { tabId, ...res };
      });
    }

    case 'diagnostics': {
      await assertTabReady(tabId, expectedEpoch);
      await attachDebugger(tabId);
      const clear = Boolean(args.clear);
      const includeSuccessPrefix =
        typeof args.includeSuccessPrefix === 'string' ? args.includeSuccessPrefix : undefined;
      const includeExtensionErrors = Boolean(args.includeExtensionErrors);
      return {
        tabId,
        ...getDiagnostics(tabId, { clear, includeSuccessPrefix, includeExtensionErrors })
      };
    }

    case 'evaluate': {
      const session = await assertTabReady(tabId, expectedEpoch);
      if (!bgState.cachedSettings.allowEvaluate) {
        throw new CodedError(
          'EVALUATE_DISABLED',
          'JavaScript evaluation is disabled. Enable "Allow JS Evaluate" in the Antigravity in Chrome Side Panel first.'
        );
      }
      return withWorkingState(session, async () => {
        session.activity = 'Evaluating script…';
        await syncOverlayToTab(session);
        const value = await evaluateExpression(tabId, String(args.expression || 'null'));
        return { tabId, value };
      });
    }

    default:
      throw new CodedError('UNKNOWN_COMMAND', `Unsupported command: ${command}`);
  }
}

export async function runBatchPipeline(
  tabId: number,
  steps: BatchStep[],
  stopOnError: boolean
): Promise<{
  tabId: number;
  completedSteps: number;
  totalSteps: number;
  results: Array<{
    stepIndex: number;
    action: string;
    ok: boolean;
    result?: unknown;
    error?: string;
  }>;
}> {
  const initialSession = await assertTabReady(tabId);
  const pinnedEpoch = initialSession.grantEpoch;
  const results: Array<{
    stepIndex: number;
    action: string;
    ok: boolean;
    result?: unknown;
    error?: string;
  }> = [];

  return withWorkingState(initialSession, async () => {
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const current = await assertTabReady(tabId, pinnedEpoch);

      try {
        let stepResult: unknown;
        if (step.action === 'wait') {
          current.activity = step.text
            ? `Waiting for "${step.text}"…`
            : step.selector
              ? `Waiting for ${step.selector}…`
              : 'Waiting…';
          await syncOverlayToTab(current);
          stepResult = await waitForCondition(
            tabId,
            {
              ms: step.ms,
              text: step.text,
              selector: step.selector,
              timeoutMs: step.timeoutMs
            },
            () => {
              const live = sessions.get(tabId);
              return !live || live.grantEpoch !== pinnedEpoch;
            }
          );
        } else {
          const { action, ...rest } = step;
          stepResult = await executeTabAction(action, { tabId, ...rest }, pinnedEpoch);
        }

        results.push({ stepIndex: i, action: step.action, ok: true, result: stepResult });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = err instanceof CodedError ? err.code : 'STEP_ERROR';
        if (
          code === 'ACTION_STOPPED' ||
          code === 'WAITING_FOR_USER' ||
          code === 'TAB_GRANT_REVOKED' ||
          code === 'URL_BLOCKED'
        ) {
          throw err;
        }
        results.push({ stepIndex: i, action: step.action, ok: false, error: msg });
        if (stopOnError) {
          return {
            tabId,
            completedSteps: i,
            totalSteps: steps.length,
            results
          };
        }
      }
    }

    return {
      tabId,
      completedSteps: steps.length,
      totalSteps: steps.length,
      results
    };
  });
}

export async function executeBridgeCommand(req: BrowserCommandRequest): Promise<unknown> {
  await ensureInitialized();
  const { command, args } = req;
  const sessionKey =
    typeof args.sessionId === 'string' && args.sessionId.trim()
      ? args.sessionId.trim()
      : typeof req.sessionId === 'string' && req.sessionId.trim()
        ? req.sessionId.trim()
        : 'default';
  const requestedGroupTitle =
    typeof args.groupTitle === 'string' && args.groupTitle.trim()
      ? args.groupTitle.trim()
      : typeof req.groupTitle === 'string' && req.groupTitle.trim()
        ? req.groupTitle.trim()
        : undefined;

  if (command === 'list_tabs') {
    const [tabs, allGroups] = await Promise.all([
      chrome.tabs.query({}),
      chrome.tabGroups.query({}).catch(() => [] as chrome.tabGroups.TabGroup[])
    ]);
    const chromeGroupMap = new Map(allGroups.map((g) => [g.id, g]));
    const summary: BrowserSummaryTab[] = tabs
      .filter((t): t is chrome.tabs.Tab & { id: number; windowId: number } => t.id !== undefined)
      .map((t) => {
        const controlled = sessions.get(t.id);
        const cg =
          t.groupId !== undefined && t.groupId >= 0 ? chromeGroupMap.get(t.groupId) : undefined;
        return {
          tabId: t.id,
          windowId: t.windowId,
          title: t.title || '',
          url: scrubSensitiveUrl(t.url || ''),
          active: Boolean(t.active),
          groupId: t.groupId ?? -1,
          groupTitle:
            controlled?.groupTitle ?? (cg?.title ? sanitizeGroupTitle(cg.title) : undefined),
          groupColor: controlled?.groupColor ?? (cg?.color as TabGroupColor | undefined),
          controlled: Boolean(controlled),
          profileId: bgState.cachedSettings.profileId,
          profileName: bgState.cachedSettings.profileName
        };
      });
    return { tabs: summary };
  }

  if (command === 'open_tab') {
    const url = String(args.url || '');
    const check = prescreenUrl(url, bgState.cachedSettings.blocklist);
    if (!check.allowed) {
      throw new CodedError('URL_BLOCKED', check.reason || 'URL blocked.');
    }

    const active = args.active === true;
    const reload = args.reload === true;
    const forceNewTab = args.newTab === true;
    const label =
      typeof args.label === 'string' && args.label.trim()
        ? args.label.trim()
        : `Opening ${new URL(url).hostname}…`;

    const reusable = forceNewTab ? null : await findReusableTabForOpen(url, sessionKey);
    if (reusable) {
      const currentTab = await chrome.tabs.get(reusable.tabId);
      const skipReload = !reload && isSameNavigationUrl(currentTab.url, url);
      const session = await attachControlledTab(reusable.tabId, {
        label,
        initialMode: 'working',
        sessionKey,
        groupTitle: requestedGroupTitle
      });
      await withWorkingState(session, async () => {
        session.activity = label;
        await syncOverlayToTab(session);
        if (skipReload) {
          if (active && !currentTab.active) {
            await chrome.tabs.update(session.tabId, { active: true });
          }
        } else {
          await chrome.tabs.update(session.tabId, active ? { url, active: true } : { url });
          await waitForTabLoadComplete(session.tabId);
        }
        await attachDebugger(session.tabId);
      });
      const updated = await chrome.tabs.get(session.tabId);
      return {
        tabId: session.tabId,
        windowId: updated.windowId,
        groupId: session.groupId,
        groupTitle: session.groupTitle,
        grantEpoch: session.grantEpoch,
        url: scrubSensitiveUrl(updated.url || url),
        title: updated.title || '',
        reused: true,
        reloaded: !skipReload
      };
    }

    const tab = await chrome.tabs.create({ url, active });
    if (tab.id === undefined) {
      throw new CodedError('TAB_CREATE_FAILED', 'Chrome failed to create tab.');
    }

    const session = await attachControlledTab(tab.id, {
      label,
      initialMode: 'working',
      sessionKey,
      groupTitle: requestedGroupTitle
    });
    await withWorkingState(session, async () => {
      await waitForTabLoadComplete(tab.id!);
      await attachDebugger(tab.id!);
    });

    const updated = await chrome.tabs.get(tab.id);
    return {
      tabId: tab.id,
      windowId: updated.windowId,
      groupId: session.groupId,
      groupTitle: session.groupTitle,
      grantEpoch: session.grantEpoch,
      url: scrubSensitiveUrl(updated.url || url),
      title: updated.title || '',
      reused: false
    };
  }

  if (command === 'batch') {
    const tabId = Number(args.tabId);
    const steps = Array.isArray(args.steps) ? (args.steps as BatchStep[]) : [];
    const stopOnError = args.stopOnError !== false;
    return runBatchPipeline(tabId, steps, stopOnError);
  }

  if (command === 'request_human_takeover') {
    const tabId = Number(args.tabId);
    const reason = String(args.reason || 'Human action required on this page');
    const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 300_000;

    clearIdleHideTimer(tabId);
    const session = await attachControlledTab(tabId, {
      label: reason,
      initialMode: 'waiting_human',
      sessionKey,
      groupTitle: requestedGroupTitle
    });
    session.mode = 'waiting_human';
    session.activeOps = 0;
    session.overlayHidden = false;
    session.note = reason;
    session.activity = reason;
    session.lastActivityAt = Date.now();
    await detachDebugger(tabId); // Remove debug bar while user handles login/2FA/CAPTCHA
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    await chrome.windows.update(session.windowId, { focused: true }).catch(() => {});
    await persistSessionState();
    await syncOverlayToTab(session);
    await syncTabGroupPrefix(session.groupId);
    await broadcastStatus();

    takeoverWaiters.reject(
      tabId,
      new CodedError('SUPERSEDED', 'Replaced by a newer takeover request.')
    );

    const result = await new Promise<{ resumed: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => {
        takeoverWaiters.delete(tabId);
        const live = sessions.get(tabId);
        if (live && live.mode === 'waiting_human') {
          void resetSessionToIdle(live);
        }
        reject(new CodedError('TAKEOVER_TIMEOUT', `Timed out waiting for user (${timeoutMs}ms).`));
      }, timeoutMs);
      takeoverWaiters.set(tabId, resolve, reject, timer);
    });

    const refreshed = sessions.get(tabId);
    if (refreshed) {
      await resetSessionToIdle(refreshed);
    }

    return { tabId, ...result };
  }

  if (command === 'finish_task') {
    const summary = String(args.summary || 'Task complete');
    const detach = Boolean(args.detach);
    const closeTabs = Boolean(args.closeTabs);
    const targetIds = resolveFinishTaskTargets(
      Array.from(sessions.values()).map((s) => ({ tabId: s.tabId, sessionKey: s.sessionKey })),
      {
        tabId: typeof args.tabId === 'number' ? args.tabId : undefined,
        sessionKey
      }
    );

    for (const tid of targetIds) {
      clearIdleHideTimer(tid);
      if (closeTabs) {
        await closeControlledTab(tid);
      } else if (detach) {
        await detachControlledTab(tid, { ungroup: true, disposeOverlay: true });
      } else {
        const session = sessions.get(tid);
        if (!session) continue;
        session.mode = 'finished';
        session.activeOps = 0;
        session.overlayHidden = false;
        session.note = null;
        session.activity = summary;
        session.lastActivityAt = Date.now();
        await detachDebugger(tid);
        await persistSessionState();
        await syncOverlayToTab(session);
        await syncTabGroupPrefix(session.groupId);
        scheduleIdleHide(tid, FINISHED_LINGER_MS);
      }
    }
    await broadcastStatus();
    return { finished: true, tabIds: targetIds, summary, detached: detach, closed: closeTabs };
  }

  return executeTabAction(command, args, req.grantEpoch, {
    sessionKey,
    groupTitle: requestedGroupTitle
  });
}

export async function handleBridgeCommand(
  socket: WebSocket,
  req: BrowserCommandRequest
): Promise<void> {
  addLocalLog(
    'action',
    `Running ${req.command}`,
    typeof req.args.tabId === 'number' ? req.args.tabId : undefined,
    req.command
  );
  try {
    const result = await executeBridgeCommand(req);
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: 'command.response',
          response: { id: req.id, ok: true, result }
        } satisfies WireMessage)
      );
    }
  } catch (err) {
    const code = err instanceof CodedError ? err.code : 'EXECUTION_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    addLocalLog(
      'error',
      `${req.command}: ${message}`,
      typeof req.args.tabId === 'number' ? req.args.tabId : undefined,
      req.command
    );
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: 'command.response',
          response: {
            id: req.id,
            ok: false,
            error: { code, message }
          }
        } satisfies WireMessage)
      );
    }
  }
}
