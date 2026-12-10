import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeTabGroupStatus,
  createWaiterRegistry,
  resolveFinishTaskTargets,
  selectReusableTabCandidate
} from '../dist/shared/index.js';

test('resolveFinishTaskTargets isolates explicit tabId and sessionKey without cross-session clobbering', () => {
  const activeSessions = [
    { tabId: 10, sessionKey: 'mcp_alpha' },
    { tabId: 20, sessionKey: 'mcp_beta' },
    { tabId: 30, sessionKey: 'mcp_beta' }
  ];

  assert.deepEqual(
    resolveFinishTaskTargets(activeSessions, { tabId: 10, sessionKey: 'mcp_beta' }),
    [10]
  );
  assert.deepEqual(resolveFinishTaskTargets(activeSessions, { sessionKey: 'mcp_beta' }), [20, 30]);
  assert.deepEqual(resolveFinishTaskTargets(activeSessions, { sessionKey: 'mcp_gamma' }), []);
  assert.deepEqual(
    resolveFinishTaskTargets(activeSessions, { sessionKey: 'default' }),
    [10, 20, 30]
  );
});

test('selectReusableTabCandidate ranks blank > exact path > same origin and skips busy or other sessions', () => {
  const candidates = [
    {
      tabId: 1,
      sessionKey: 'mcp_other',
      activeOps: 0,
      mode: 'idle',
      url: 'about:blank',
      lastActivityAt: 900
    },
    {
      tabId: 2,
      sessionKey: 'mcp_s1',
      activeOps: 1,
      mode: 'working',
      url: 'about:blank',
      lastActivityAt: 950
    },
    {
      tabId: 3,
      sessionKey: 'mcp_s1',
      activeOps: 0,
      mode: 'waiting_human',
      url: 'https://example.com/docs',
      lastActivityAt: 990
    },
    {
      tabId: 4,
      sessionKey: 'mcp_s1',
      activeOps: 0,
      mode: 'idle',
      url: 'https://example.com/other',
      lastActivityAt: 500
    },
    {
      tabId: 5,
      sessionKey: 'mcp_s1',
      activeOps: 0,
      mode: 'idle',
      url: 'https://example.com/docs',
      lastActivityAt: 400
    }
  ];

  assert.equal(selectReusableTabCandidate(candidates, 'https://example.com/docs', 'mcp_s1'), 5);
  assert.equal(selectReusableTabCandidate(candidates, 'https://example.com/new', 'mcp_s1'), 4);
  assert.equal(selectReusableTabCandidate(candidates, 'https://another.org/', 'mcp_s1'), null);

  const withBlank = [
    ...candidates,
    {
      tabId: 6,
      sessionKey: 'mcp_s1',
      activeOps: 0,
      mode: 'idle',
      url: 'chrome://newtab/',
      lastActivityAt: 100
    }
  ];
  assert.equal(selectReusableTabCandidate(withBlank, 'https://example.com/docs', 'mcp_s1'), 6);
});

test('computeTabGroupStatus respects priority waiting_human > working > finished > idle', () => {
  assert.equal(computeTabGroupStatus(['idle']), 'idle');
  assert.equal(computeTabGroupStatus(['idle', 'finished']), 'finished');
  assert.equal(computeTabGroupStatus(['finished', 'working']), 'working');
  assert.equal(computeTabGroupStatus(['working', 'waiting_human']), 'waiting_human');
});

test('createWaiterRegistry settles waiters once and clears timers', async () => {
  const registry = createWaiterRegistry();

  const resolvedPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), 10_000);
    registry.set(101, resolve, reject, timer);
  });
  assert.equal(registry.has(101), true);
  assert.equal(registry.resolve(101, { resumed: true }), true);
  assert.equal(registry.has(101), false);
  assert.equal(registry.resolve(101, { resumed: false }), false);
  assert.deepEqual(await resolvedPromise, { resumed: true });

  const rejectedPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ resumed: true }), 10_000);
    registry.set(202, resolve, reject, timer);
  });
  assert.equal(registry.reject(202, new Error('stopped')), true);
  assert.equal(registry.has(202), false);
  await assert.rejects(() => rejectedPromise, /stopped/);
});
