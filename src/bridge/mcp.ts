import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { validateUploadFiles, type BridgeConfig } from './config.js';
import type { BridgeTransport } from './hub.js';

function jsonText(value: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  };
}

function errorText(err: unknown): {
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
} {
  return {
    isError: true,
    content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }]
  };
}

const profileIdSchema = z
  .string()
  .optional()
  .describe('Optional Chrome profileId (e.g. "agp_1a2b3c4d") or profile label');

const batchStepSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('navigate'),
    url: z.string().url()
  }),
  z.object({
    action: z.literal('wait'),
    ms: z.number().int().min(0).max(30000).optional(),
    text: z.string().optional(),
    selector: z.string().optional(),
    timeoutMs: z.number().int().min(100).max(30000).optional()
  }),
  z.object({
    action: z.literal('click'),
    ref: z.string().optional(),
    selector: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    clickCount: z.number().int().min(1).max(3).optional(),
    focus: z.boolean().optional()
  }),
  z.object({
    action: z.literal('hover'),
    ref: z.string().optional(),
    selector: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional()
  }),
  z.object({
    action: z.literal('drag'),
    fromRef: z.string().optional(),
    fromSelector: z.string().optional(),
    fromX: z.number().optional(),
    fromY: z.number().optional(),
    toRef: z.string().optional(),
    toSelector: z.string().optional(),
    toX: z.number().optional(),
    toY: z.number().optional(),
    steps: z.number().int().min(2).max(40).optional()
  }),
  z.object({
    action: z.literal('type'),
    text: z.string(),
    ref: z.string().optional(),
    selector: z.string().optional(),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
    mode: z.enum(['auto', 'cdp', 'react']).optional()
  }),
  z.object({
    action: z.literal('press_key'),
    key: z.string(),
    modifiers: z.array(z.string()).optional()
  }),
  z.object({
    action: z.literal('scroll'),
    direction: z.enum(['down', 'up', 'left', 'right']).optional(),
    amount: z.number().int().optional(),
    ref: z.string().optional(),
    selector: z.string().optional()
  }),
  z.object({
    action: z.literal('select_option'),
    ref: z.string().optional(),
    selector: z.string().optional(),
    value: z.string().optional(),
    label: z.string().optional()
  }),
  z.object({
    action: z.literal('snapshot'),
    interactiveOnly: z.boolean().optional(),
    selector: z.string().optional(),
    inViewportOnly: z.boolean().optional(),
    textFilter: z.string().optional(),
    maxNodes: z.number().int().min(10).max(400).optional(),
    includeElements: z.boolean().optional()
  })
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strip the bulky raw `elements[]` array from AXTree snapshots unless the caller
 * explicitly requests coordinates/DOM rects, keeping only `textTree` + summary fields.
 */
export function formatSnapshotResult(raw: unknown, includeElements = false): unknown {
  if (
    includeElements ||
    !isRecord(raw) ||
    !Array.isArray(raw.elements) ||
    typeof raw.textTree !== 'string'
  ) {
    return raw;
  }
  const { elements, ...rest } = raw;
  return {
    ...rest,
    elementCount: elements.length
  };
}

/** Filter `browser_list_tabs` results by URL/title substring or controlled state while keeping totalTabs. */
export function formatListTabsResult(
  raw: unknown,
  filters: { urlFilter?: string; controlledOnly?: boolean } = {}
): unknown {
  if (!isRecord(raw) || !Array.isArray(raw.tabs)) return raw;
  const totalTabs = raw.tabs.length;
  const needle = filters.urlFilter?.trim().toLowerCase() || '';
  const controlledOnly = Boolean(filters.controlledOnly);
  const tabs = raw.tabs.filter((tab) => {
    if (!isRecord(tab)) return false;
    if (controlledOnly && !tab.controlled) return false;
    if (needle) {
      const url = String(tab.url || '').toLowerCase();
      const title = String(tab.title || '').toLowerCase();
      if (!url.includes(needle) && !title.includes(needle)) return false;
    }
    return true;
  });
  const profiles = Array.isArray(raw.profiles)
    ? raw.profiles.map((p) =>
        isRecord(p)
          ? {
              profileId: p.profileId,
              profileName: p.profileName,
              connected: p.connected,
              ...(typeof p.isDefault === 'boolean' ? { isDefault: p.isDefault } : {})
            }
          : p
      )
    : raw.profiles;
  return {
    ...raw,
    tabs,
    ...(profiles !== undefined ? { profiles } : {}),
    totalTabs
  };
}

/** Cap `recentLogs` in `browser_status` responses so polling stays compact. */
export function formatStatusResult(state: unknown, uploadsDir: string, logLimit = 15): unknown {
  if (!isRecord(state) || !Array.isArray(state.recentLogs)) {
    return isRecord(state) ? { ...state, uploadsDir } : { state, uploadsDir };
  }
  const limit = Math.max(0, Math.min(200, Math.trunc(logLimit)));
  const totalRecentLogs = state.recentLogs.length;
  return {
    ...state,
    recentLogs: limit === 0 ? [] : state.recentLogs.slice(-limit),
    totalRecentLogs,
    uploadsDir
  };
}

function formatBatchResult(raw: unknown, steps: Array<z.infer<typeof batchStepSchema>>): unknown {
  if (!isRecord(raw) || !Array.isArray(raw.results)) return raw;
  return {
    ...raw,
    results: raw.results.map((entry) => {
      if (!isRecord(entry) || entry.action !== 'snapshot' || entry.ok !== true) return entry;
      const idx = typeof entry.stepIndex === 'number' ? entry.stepIndex : -1;
      const reqStep = idx >= 0 && idx < steps.length ? steps[idx] : undefined;
      const includeElements =
        reqStep?.action === 'snapshot' ? Boolean(reqStep.includeElements) : false;
      return {
        ...entry,
        result: formatSnapshotResult(entry.result, includeElements)
      };
    })
  };
}

export function createAntigravityChromeMcpServer(
  transport: BridgeTransport,
  config: BridgeConfig
): McpServer {
  const mcpSessionId = `mcp_${crypto.randomBytes(4).toString('hex')}`;
  let sessionGroupTitle: string | undefined;

  const resolveGroupTitle = (explicit?: string): string | undefined => {
    const trimmed = explicit?.trim();
    if (trimmed) {
      sessionGroupTitle = trimmed;
      return trimmed;
    }
    return sessionGroupTitle;
  };

  const server = new McpServer({
    name: 'antigravity-in-chrome',
    version: '1.0.0'
  });

  server.tool(
    'browser_status',
    'Get connection status of all connected Chrome extension profiles, controlled tabs, and recent activity logs.',
    {
      logLimit: z
        .number()
        .int()
        .min(0)
        .max(200)
        .optional()
        .describe('Max recent activity logs to return (default 15)')
    },
    async ({ logLimit }) => {
      try {
        const state = await transport.getState();
        return jsonText(formatStatusResult(state, config.uploadsDir, logLimit ?? 15));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_list_tabs',
    'List open Chrome tabs across connected profiles (or a specific profileId). Supports optional URL/title and controlledOnly filters.',
    {
      urlFilter: z
        .string()
        .optional()
        .describe('Case-insensitive substring filter matched against tab URL or title'),
      controlledOnly: z
        .boolean()
        .optional()
        .describe('Only return tabs currently controlled by Antigravity'),
      profileId: profileIdSchema
    },
    async ({ urlFilter, controlledOnly, profileId }) => {
      try {
        const result = await transport.sendCommand('list_tabs', {}, 30000, profileId);
        return jsonText(formatListTabsResult(result, { urlFilter, controlledOnly }));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_open_tab',
    'Open or reuse a controlled Chrome tab inside the session Tab Group and navigate to the URL. Opens in the background by default (active=false) so it does not steal focus from the user, and reuses an existing idle blank or same-origin tab in this session unless newTab=true.',
    {
      url: z.string().url().describe('HTTP/HTTPS URL to open'),
      active: z
        .boolean()
        .optional()
        .describe(
          'Focus the tab (default false; opens in background to avoid interrupting the user)'
        ),
      reload: z
        .boolean()
        .optional()
        .describe('Force reload even when reusing a tab already on the exact URL (default false)'),
      label: z.string().optional().describe('Short task status shown in the indicator bar'),
      newTab: z
        .boolean()
        .optional()
        .describe(
          'Force opening a brand-new tab instead of reusing an existing session tab (default false)'
        ),
      groupTitle: z
        .string()
        .optional()
        .describe('Short Tab Group label for this chat/task (e.g. "Docs Check", "Checkout Fix")'),
      profileId: profileIdSchema
    },
    async ({ url, active, reload, label, newTab, groupTitle, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'open_tab',
          {
            url,
            active: active ?? false,
            reload: reload ?? false,
            label,
            newTab: newTab ?? false,
            sessionId: mcpSessionId,
            groupTitle: resolveGroupTitle(groupTitle)
          },
          30000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_attach_tab',
    'Attach Antigravity control to an existing Chrome tab (adds it to the session Tab Group).',
    {
      tabId: z.number().int().describe('Existing Chrome tabId'),
      active: z.boolean().optional().describe('Focus the tab when attaching (default false)'),
      label: z.string().optional().describe('Optional initial activity label'),
      groupTitle: z
        .string()
        .optional()
        .describe('Short Tab Group label for this chat/task (e.g. "GitHub PR", "Billing QA")'),
      profileId: profileIdSchema
    },
    async ({ tabId, active, label, groupTitle, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'attach_tab',
          {
            tabId,
            active: active ?? false,
            label,
            sessionId: mcpSessionId,
            groupTitle: resolveGroupTitle(groupTitle)
          },
          30000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_detach_tab',
    'Detach Antigravity debugger, indicator overlay, and tab group membership from a tab while keeping the tab open.',
    {
      tabId: z.number().int().describe('Chrome tabId to detach'),
      profileId: profileIdSchema
    },
    async ({ tabId, profileId }) => {
      try {
        const result = await transport.sendCommand('detach_tab', { tabId }, 15000, profileId);
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_close_tab',
    'Close a controlled Chrome tab.',
    {
      tabId: z.number().int().describe('Chrome tabId to close'),
      profileId: profileIdSchema
    },
    async ({ tabId, profileId }) => {
      try {
        const result = await transport.sendCommand('close_tab', { tabId }, 15000, profileId);
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_navigate',
    'Navigate an existing Chrome tab to an HTTP/HTTPS URL (places tab in the session Tab Group).',
    {
      tabId: z.number().int(),
      url: z.string().url(),
      groupTitle: z
        .string()
        .optional()
        .describe('Optional short Tab Group label for this chat/task'),
      profileId: profileIdSchema
    },
    async ({ tabId, url, groupTitle, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'navigate',
          {
            tabId,
            url,
            sessionId: mcpSessionId,
            groupTitle: resolveGroupTitle(groupTitle)
          },
          30000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_history',
    'Go back, go forward, or reload a controlled Chrome tab.',
    {
      tabId: z.number().int(),
      action: z.enum(['back', 'forward', 'reload']),
      profileId: profileIdSchema
    },
    async ({ tabId, action, profileId }) => {
      try {
        const result = await transport.sendCommand('history', { tabId, action }, 30000, profileId);
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_snapshot',
    'Capture a compact Accessibility Tree snapshot with [e1]..[eN] refs, coordinates, and redacted password values.',
    {
      tabId: z.number().int(),
      interactiveOnly: z.boolean().optional().describe('Only include interactive controls'),
      selector: z.string().optional().describe('Optional CSS selector to scope snapshot subtree'),
      inViewportOnly: z
        .boolean()
        .optional()
        .describe('Only include elements currently intersecting the visible viewport'),
      textFilter: z
        .string()
        .optional()
        .describe('Case-insensitive substring filter matched against element name, value, or role'),
      maxNodes: z.number().int().min(10).max(400).optional(),
      includeElements: z
        .boolean()
        .optional()
        .describe(
          'Include raw elements[] array with rects (default false; textTree already includes refs & coords)'
        ),
      profileId: profileIdSchema
    },
    async ({
      tabId,
      interactiveOnly,
      selector,
      inViewportOnly,
      textFilter,
      maxNodes,
      includeElements,
      profileId
    }) => {
      try {
        const result = await transport.sendCommand(
          'snapshot',
          { tabId, interactiveOnly, selector, inViewportOnly, textFilter, maxNodes },
          30000,
          profileId
        );
        return jsonText(formatSnapshotResult(result, includeElements ?? false));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_screenshot',
    'Capture a visual screenshot of the controlled Chrome tab.',
    {
      tabId: z.number().int(),
      format: z.enum(['jpeg', 'png']).optional(),
      quality: z.number().int().min(10).max(100).optional(),
      profileId: profileIdSchema
    },
    async ({ tabId, format, quality, profileId }) => {
      try {
        const res = (await transport.sendCommand(
          'screenshot',
          { tabId, format: format ?? 'png', quality },
          30000,
          profileId
        )) as { data: string; mimeType: string; width?: number; height?: number; url?: string };
        return {
          content: [
            {
              type: 'image' as const,
              data: res.data,
              mimeType: res.mimeType || 'image/png'
            },
            {
              type: 'text' as const,
              text: JSON.stringify({
                tabId,
                width: res.width,
                height: res.height,
                url: res.url
              })
            }
          ]
        };
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_click',
    'Move the animated virtual cursor smoothly to an element (by ref, CSS selector, or x/y) and click with ripple feedback.',
    {
      tabId: z.number().int(),
      ref: z.string().optional().describe('Element ref from browser_snapshot, e.g. "e5"'),
      selector: z.string().optional().describe('CSS selector fallback'),
      x: z.number().optional(),
      y: z.number().optional(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      clickCount: z.number().int().min(1).max(3).optional(),
      focus: z
        .boolean()
        .optional()
        .describe('Focus the tab before clicking without reloading (useful after TAB_NOT_ACTIVE)'),
      profileId: profileIdSchema
    },
    async ({ tabId, ref, selector, x, y, button, clickCount, focus, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'click',
          { tabId, ref, selector, x, y, button, clickCount, focus: focus ?? false },
          30000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_hover',
    'Move the animated virtual cursor smoothly over an element or viewport coordinates.',
    {
      tabId: z.number().int(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      profileId: profileIdSchema
    },
    async ({ tabId, ref, selector, x, y, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'hover',
          { tabId, ref, selector, x, y },
          30000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_drag',
    'Press and drag smoothly from a source element/coordinates to a target element/coordinates.',
    {
      tabId: z.number().int(),
      fromRef: z.string().optional().describe('Source element ref from browser_snapshot'),
      fromSelector: z.string().optional().describe('Source CSS selector fallback'),
      fromX: z.number().optional(),
      fromY: z.number().optional(),
      toRef: z.string().optional().describe('Destination element ref from browser_snapshot'),
      toSelector: z.string().optional().describe('Destination CSS selector fallback'),
      toX: z.number().optional(),
      toY: z.number().optional(),
      steps: z
        .number()
        .int()
        .min(2)
        .max(40)
        .optional()
        .describe('Intermediate mouseMove steps (default 12)'),
      profileId: profileIdSchema
    },
    async ({
      tabId,
      fromRef,
      fromSelector,
      fromX,
      fromY,
      toRef,
      toSelector,
      toX,
      toY,
      steps,
      profileId
    }) => {
      try {
        const result = await transport.sendCommand(
          'drag',
          { tabId, fromRef, fromSelector, fromX, fromY, toRef, toSelector, toX, toY, steps },
          30000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_type',
    'Focus and type text into an input/textarea/contenteditable. Mode "auto" falls back to React native value setter if CDP typing does not stick.',
    {
      tabId: z.number().int(),
      text: z.string(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      clear: z.boolean().optional().describe('Select-all and replace existing text first'),
      submit: z.boolean().optional().describe('Press Enter after typing'),
      mode: z.enum(['auto', 'cdp', 'react']).optional(),
      profileId: profileIdSchema
    },
    async ({ tabId, text, ref, selector, clear, submit, mode, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'type',
          { tabId, text, ref, selector, clear, submit, mode: mode ?? 'auto' },
          30000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_press_key',
    'Dispatch a keyboard key press (e.g. Enter, Tab, Escape, Backspace, ArrowDown) with optional modifiers.',
    {
      tabId: z.number().int(),
      key: z.string(),
      modifiers: z.array(z.string()).optional(),
      profileId: profileIdSchema
    },
    async ({ tabId, key, modifiers, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'press_key',
          { tabId, key, modifiers },
          20000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_scroll',
    'Scroll the page or a target element in the specified direction.',
    {
      tabId: z.number().int(),
      direction: z.enum(['down', 'up', 'left', 'right']).optional(),
      amount: z.number().int().optional().describe('Scroll distance in pixels (default 500)'),
      ref: z.string().optional(),
      selector: z.string().optional(),
      profileId: profileIdSchema
    },
    async ({ tabId, direction, amount, ref, selector, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'scroll',
          { tabId, direction: direction ?? 'down', amount: amount ?? 500, ref, selector },
          20000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_select_option',
    'Select an option inside a native <select> element by value or visible label.',
    {
      tabId: z.number().int(),
      ref: z.string().optional(),
      selector: z.string().optional(),
      value: z.string().optional(),
      label: z.string().optional(),
      profileId: profileIdSchema
    },
    async ({ tabId, ref, selector, value, label, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'select_option',
          { tabId, ref, selector, value, label },
          20000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_upload_file',
    `Attach file(s) inside "${config.uploadsDir}" directly to an <input type="file"> via CDP DOM.setFileInputFiles (Light DOM, Shadow DOM, same-origin iframes).`,
    {
      tabId: z.number().int(),
      files: z
        .array(z.string())
        .min(1)
        .describe('Local file paths inside the uploads staging directory'),
      ref: z.string().optional(),
      selector: z.string().optional(),
      index: z.number().int().optional(),
      profileId: profileIdSchema
    },
    async ({ tabId, files, ref, selector, index, profileId }) => {
      try {
        const safeFiles = validateUploadFiles(files, config);
        const result = await transport.sendCommand(
          'upload_file',
          { tabId, files: safeFiles, ref, selector, index },
          30000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_batch',
    'Execute a multi-step browser pipeline (navigate, wait, click, hover, drag, type, press_key, scroll, select_option, snapshot) in a single turn. Aborts immediately if the user clicks Stop or detaches the tab.',
    {
      tabId: z.number().int(),
      steps: z.array(batchStepSchema).min(1).max(30),
      stopOnError: z.boolean().optional().describe('Default true'),
      profileId: profileIdSchema
    },
    async ({ tabId, steps, stopOnError, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'batch',
          { tabId, steps, stopOnError: stopOnError ?? true },
          90000,
          profileId
        );
        return jsonText(formatBatchResult(result, steps));
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_resize_window',
    'Resize the Chrome window hosting a controlled tab using a preset (mobile/tablet/desktop) or explicit width and height.',
    {
      tabId: z.number().int(),
      preset: z.enum(['mobile', 'tablet', 'desktop']).optional(),
      width: z.number().int().min(320).max(3840).optional(),
      height: z.number().int().min(320).max(2400).optional(),
      profileId: profileIdSchema
    },
    async ({ tabId, preset, width, height, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'resize_window',
          { tabId, preset, width, height },
          15000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_get_page_text',
    'Extract clean visible text from the page (prefers main/article landmarks when available; lighter on tokens than browser_snapshot for reading articles/docs).',
    {
      tabId: z.number().int(),
      selector: z.string().optional().describe('Optional CSS selector to scope extracted text'),
      maxChars: z.number().int().min(500).max(100000).optional().describe('Default 15000'),
      profileId: profileIdSchema
    },
    async ({ tabId, selector, maxChars, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'get_page_text',
          { tabId, selector, maxChars },
          20000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_request_human_takeover',
    'Ask the human user to complete login, 2FA, CAPTCHA, or payment on a tab (non-blocking — user can interact with the page normally). Waits until the user clicks Done on the indicator bar.',
    {
      tabId: z.number().int(),
      reason: z.string().describe('Clear instruction displayed to the user on the indicator bar'),
      timeoutSec: z.number().int().min(10).max(900).optional(),
      profileId: profileIdSchema
    },
    async ({ tabId, reason, timeoutSec, profileId }) => {
      try {
        const waitSec = timeoutSec ?? 300;
        const result = await transport.sendCommand(
          'request_human_takeover',
          {
            tabId,
            reason,
            timeoutMs: waitSec * 1000,
            sessionId: mcpSessionId,
            groupTitle: sessionGroupTitle
          },
          waitSec * 1000 + 15000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_diagnostics',
    'Read recent console errors/logs and failed network requests (>=400 or network failures) captured on a controlled tab, plus optional matching completed requests.',
    {
      tabId: z.number().int(),
      clear: z.boolean().optional().describe('Clear buffers after reading'),
      includeSuccessPrefix: z
        .string()
        .optional()
        .describe(
          'Optional URL or pathname prefix (e.g. "/api/") to also return recent 2xx/3xx requests under requests[]'
        ),
      includeExtensionErrors: z
        .boolean()
        .optional()
        .describe(
          'Include console/exception entries from chrome-extension:// scripts (default false)'
        ),
      profileId: profileIdSchema
    },
    async ({ tabId, clear, includeSuccessPrefix, includeExtensionErrors, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'diagnostics',
          {
            tabId,
            clear: clear ?? false,
            includeSuccessPrefix,
            includeExtensionErrors: includeExtensionErrors ?? false
          },
          15000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_evaluate',
    'Evaluate a JavaScript expression on the page (ONLY works when the user explicitly enabled "Allow JS Evaluate" in the Side Panel).',
    {
      tabId: z.number().int(),
      expression: z.string(),
      profileId: profileIdSchema
    },
    async ({ tabId, expression, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'evaluate',
          { tabId, expression },
          20000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_finish_task',
    'Mark controlled tab(s) finished (with brief confirmation banner & ✅ group prefix), detach, or close throwaway tabs.',
    {
      tabId: z.number().int().optional(),
      summary: z.string(),
      detach: z.boolean().optional(),
      closeTabs: z.boolean().optional().describe('Close the controlled tab(s) when finished'),
      profileId: profileIdSchema
    },
    async ({ tabId, summary, detach, closeTabs, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'finish_task',
          {
            tabId,
            summary,
            detach: detach ?? false,
            closeTabs: closeTabs ?? false,
            sessionId: mcpSessionId
          },
          20000,
          profileId
        );
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  return server;
}
