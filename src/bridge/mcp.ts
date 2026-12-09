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
    clickCount: z.number().int().min(1).max(3).optional()
  }),
  z.object({
    action: z.literal('hover'),
    ref: z.string().optional(),
    selector: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional()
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
    maxNodes: z.number().int().min(10).max(400).optional()
  })
]);

export function createAntigravityChromeMcpServer(
  transport: BridgeTransport,
  config: BridgeConfig
): McpServer {
  const server = new McpServer({
    name: 'antigravity-in-chrome',
    version: '1.0.0'
  });

  server.tool(
    'browser_status',
    'Get connection status of all connected Chrome extension profiles, controlled tabs, and recent activity logs.',
    {},
    async () => {
      try {
        const state = await transport.getState();
        return jsonText({
          ...state,
          uploadsDir: config.uploadsDir
        });
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_list_tabs',
    'List open Chrome tabs across connected profiles (or a specific profileId). Includes controlled state and groupId.',
    {
      profileId: profileIdSchema
    },
    async ({ profileId }) => {
      try {
        const result = await transport.sendCommand('list_tabs', {}, 30000, profileId);
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_open_tab',
    'Open a new Chrome tab inside the Antigravity Tab Group with the glowing indicator bar and navigate to the URL.',
    {
      url: z.string().url().describe('HTTP/HTTPS URL to open'),
      active: z.boolean().optional().describe('Focus the new tab (default true)'),
      label: z.string().optional().describe('Short task status shown in the indicator bar'),
      profileId: profileIdSchema
    },
    async ({ url, active, label, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'open_tab',
          { url, active: active ?? true, label },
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
    'Attach Antigravity control to an existing Chrome tab (adds it to the Antigravity Tab Group and mounts the indicator bar).',
    {
      tabId: z.number().int().describe('Existing Chrome tabId'),
      label: z.string().optional().describe('Optional initial activity label'),
      profileId: profileIdSchema
    },
    async ({ tabId, label, profileId }) => {
      try {
        const result = await transport.sendCommand('attach_tab', { tabId, label }, 30000, profileId);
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
    'Navigate an existing Chrome tab to an HTTP/HTTPS URL (places tab in Antigravity Tab Group and shows indicator).',
    {
      tabId: z.number().int(),
      url: z.string().url(),
      profileId: profileIdSchema
    },
    async ({ tabId, url, profileId }) => {
      try {
        const result = await transport.sendCommand('navigate', { tabId, url }, 30000, profileId);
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
      selector: z.string().optional().describe('Optional CSS selector to scope snapshot bounds'),
      maxNodes: z.number().int().min(10).max(400).optional(),
      profileId: profileIdSchema
    },
    async ({ tabId, interactiveOnly, selector, maxNodes, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'snapshot',
          { tabId, interactiveOnly, selector, maxNodes },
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
      profileId: profileIdSchema
    },
    async ({ tabId, ref, selector, x, y, button, clickCount, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'click',
          { tabId, ref, selector, x, y, button, clickCount },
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
      files: z.array(z.string()).min(1).describe('Local file paths inside the uploads staging directory'),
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
    'Execute a multi-step browser pipeline (navigate, wait, click, hover, type, press_key, scroll, select_option, snapshot) in a single turn. Aborts immediately if the user pauses or detaches the tab.',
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
        return jsonText(result);
      } catch (err) {
        return errorText(err);
      }
    }
  );

  server.tool(
    'browser_request_human_takeover',
    'Pause automation on a tab and ask the human user to complete login, 2FA, CAPTCHA, or payment. Blocks until the user clicks Done on the indicator bar.',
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
          { tabId, reason, timeoutMs: waitSec * 1000 },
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
    'Read recent console errors/logs and failed network requests (>=400 or network failures) captured on a controlled tab.',
    {
      tabId: z.number().int(),
      clear: z.boolean().optional().describe('Clear buffers after reading'),
      profileId: profileIdSchema
    },
    async ({ tabId, clear, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'diagnostics',
          { tabId, clear: clear ?? false },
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
    'Show a completion summary on the top indicator bar and optionally detach debugger/overlay from the controlled tab(s).',
    {
      tabId: z.number().int().optional(),
      summary: z.string(),
      detach: z.boolean().optional(),
      profileId: profileIdSchema
    },
    async ({ tabId, summary, detach, profileId }) => {
      try {
        const result = await transport.sendCommand(
          'finish_task',
          { tabId, summary, detach: detach ?? false },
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
