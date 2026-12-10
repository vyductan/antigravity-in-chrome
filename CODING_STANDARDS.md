# Coding Standards (Judgement Calls)

Apply these architectural standards during `/code-review`. Mechanical invariants (English-only, MV3 CSP, MCP server key sync, 64-char tool names) live in `scripts/check-invariants.mjs` and are skipped here.

1. **Strict session isolation**: Commands with optional `tabId` (such as `finish_task` and tab reuse in `open_tab`) must scope to the active `sessionKey` when `sessionKey !== 'default'`. Never silently fall back to closing or modifying tabs owned by other concurrent sessions.
2. **Complete waiter and timer cleanup**: Every cancellation, stop, timeout, or detach path (`stopTabExecution`, `detachControlledTab`, `resumeHumanTakeover`) must clear associated `setTimeout` handles and settle (`resolve` or `reject`) pending `takeoverWaiters` so MCP calls never hang.
3. **Typed extension messaging contracts**: Define runtime messages between `background`, `overlay`, and `sidepanel` as discriminated union types in `src/shared/protocol.ts` rather than passing untyped `Record<string, unknown>` objects.
4. **Module boundaries inside `src/extension/`**: Keep `src/extension/background.ts` limited to top-level Chrome MV3 event listener registrations (`state.ts` -> `bridge.ts` -> `sessions.ts` -> `actions.ts` -> `background.ts`, acyclic imports) and keep pure testable policy rules inside `src/shared/`.
