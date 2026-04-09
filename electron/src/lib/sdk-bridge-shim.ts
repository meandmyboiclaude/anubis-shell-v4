/**
 * sdk-bridge-shim — Phase 4.1 chokepoint module.
 *
 * PURPOSE
 *   Replace `@anthropic-ai/claude-agent-sdk`'s `query()` as the event
 *   source for the harnss renderer. Instead of the SDK async-iterating
 *   over a spawned-by-SDK Claude CLI, Phase 4.1 tails the JSONL file
 *   CC writes to disk when it runs inside the Anubis PTY bridge
 *   (172.30.0.20:9876). Because harnss's renderer is SDK-agnostic by
 *   construction — every consumer reads from a JSON `ClaudeEvent`
 *   envelope that is byte-identical to CC's own JSONL line format —
 *   swapping the event producer at this single seam lights up every
 *   gated panel (ChatView, BottomComposer, Chat History, Todo, MCP,
 *   BackgroundAgents) without touching a single renderer component.
 *
 * WHAT IT REPLACES
 *   `electron/src/lib/sdk.ts:getSDK()` returns the real SDK `query`
 *   function today. In Task 3, `getSDK()` will route here via the
 *   `ANUBIS_USE_SHIM` env var (default ON) and return this module's
 *   `query` instead. The signature is identical, so no call sites
 *   in `claude-sessions.ts` or `title-gen.ts` need to change.
 *
 * CURRENT STATE (Task 1)
 *   Every method throws `not_implemented`. The async iterable returns
 *   an empty generator. This is a scaffold — just enough for TypeScript
 *   to type-check the seam and for the introspection test to confirm
 *   the full QueryHandle surface is present. Tasks 2 and 3 wire the
 *   methods to a `JsonlTailer` and bridge byte injection.
 *
 * DESIGN REFERENCE
 *   /tmp/phase-4-1-viability-memo.md — Sections 1 and 4 explain why
 *   this seam is the right one and what the renderer actually consumes.
 *   /home/user/docs/superpowers/plans/2026-04-09-anubis-v4-phase-4-1-salvage.md
 *   — Phase 4.1 execution plan; this file is Task 1.
 *
 * SURFACE ENUMERATION
 *   The method list below is the union of (a) every method reachable
 *   from the exported `Query` type in @anthropic-ai/claude-agent-sdk's
 *   `sdk.d.ts` (~lines 1430-1591) and (b) every `queryHandle.X()` call
 *   site in `electron/src/ipc/claude-sessions.ts`. If the SDK adds new
 *   methods in a future version, the real `QueryHandle` type will
 *   expose them and `tsc` will flag our shim as incompatible — which
 *   is the signal to add them here.
 */

import type { Query, SDKUserMessage, Options } from "@anthropic-ai/claude-agent-sdk";

/**
 * Re-exports so downstream callers can write
 *   `import type { QueryHandle } from "../lib/sdk-bridge-shim";`
 * without depending on the SDK package directly. Matches the re-export
 * pattern in `electron/src/lib/sdk.ts` (`export { Query as QueryHandle }`).
 */
export type QueryHandle = Query;
export type { Query, SDKUserMessage, Options };

/** Signature of the SDK's `query` function, minus the Claude runtime. */
export type SDKQueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}) => Query;

/**
 * Throws a stable `not_implemented` error. Centralized so tests can
 * assert on the exact message and so Task 3 can replace individual
 * call sites one at a time.
 */
function notImplemented(methodName: string): never {
  throw new Error(`sdk-bridge-shim: ${methodName} not_implemented`);
}

/**
 * Empty async generator used as the default async-iterable body. Yields
 * nothing and immediately returns. Task 2 will replace this with an
 * iterator fed by `JsonlTailer` line events.
 */
// eslint-disable-next-line @typescript-eslint/require-await
async function* emptyAsyncIterator(): AsyncGenerator<never, void, unknown> {
  // intentionally yields nothing in Task 1
}

/**
 * Replacement for `@anthropic-ai/claude-agent-sdk`'s `query()`. Returns
 * a `Query`-shaped object whose async iteration yields nothing and whose
 * control methods throw `not_implemented`. Safe to import; throwing only
 * occurs if a caller actually invokes a stub method.
 */
export const query: SDKQueryFn = (_params) => {
  const iterator = emptyAsyncIterator();

  const handle: Query = {
    // ----- AsyncGenerator protocol -------------------------------------
    next: (...args: [] | [unknown]) => iterator.next(...args),
    return: (value?: void | PromiseLike<void>) => iterator.return(value),
    throw: (err?: unknown) => iterator.throw(err),
    [Symbol.asyncIterator]() {
      return this;
    },

    // ----- Query control surface (SDK sdk.d.ts:1430-1591) --------------
    interrupt: () => notImplemented("interrupt"),
    setPermissionMode: (_mode) => notImplemented("setPermissionMode"),
    setModel: (_model) => notImplemented("setModel"),
    setMaxThinkingTokens: (_maxThinkingTokens) => notImplemented("setMaxThinkingTokens"),
    applyFlagSettings: (_settings) => notImplemented("applyFlagSettings"),
    initializationResult: () => notImplemented("initializationResult"),
    supportedCommands: () => notImplemented("supportedCommands"),
    supportedModels: () => notImplemented("supportedModels"),
    supportedAgents: () => notImplemented("supportedAgents"),
    mcpServerStatus: () => notImplemented("mcpServerStatus"),
    accountInfo: () => notImplemented("accountInfo"),
    rewindFiles: (_userMessageId, _options) => notImplemented("rewindFiles"),
    reconnectMcpServer: (_serverName) => notImplemented("reconnectMcpServer"),
    toggleMcpServer: (_serverName, _enabled) => notImplemented("toggleMcpServer"),
    setMcpServers: (_servers) => notImplemented("setMcpServers"),
    streamInput: (_stream) => notImplemented("streamInput"),
    stopTask: (_taskId) => notImplemented("stopTask"),
    close: () => notImplemented("close"),
  } as Query;

  return handle;
};

/**
 * Stable method-name list used by the introspection test to confirm
 * the full surface is present. Keep in sync with the method list in
 * the `query` body above. Iteration order is not semantically meaningful.
 */
export const QUERY_HANDLE_METHOD_NAMES = [
  "interrupt",
  "setPermissionMode",
  "setModel",
  "setMaxThinkingTokens",
  "applyFlagSettings",
  "initializationResult",
  "supportedCommands",
  "supportedModels",
  "supportedAgents",
  "mcpServerStatus",
  "accountInfo",
  "rewindFiles",
  "reconnectMcpServer",
  "toggleMcpServer",
  "setMcpServers",
  "streamInput",
  "stopTask",
  "close",
] as const;
