/**
 * sdk-bridge-shim — Phase 4.1 chokepoint module.
 *
 * PURPOSE
 *   Replace `@anthropic-ai/claude-agent-sdk`'s `query()` as the event
 *   source for the harnss renderer. Instead of the SDK async-iterating
 *   a CLI child process, Phase 4.1 tails the JSONL file that CC writes
 *   to disk when it runs inside the Anubis PTY bridge (172.30.0.20:9876).
 *   harnss's renderer is SDK-agnostic by construction — every consumer
 *   reads a `ClaudeEvent` envelope byte-identical to CC's JSONL line
 *   format, so swapping the event source is transparent.
 *
 *   Tasks 1 and 2 landed the scaffolding (method surface + JsonlTailer).
 *   This module (Task 3 + 5) now implements `query()` end-to-end:
 *
 *     1) resolveProjectDir(cwd)           — mirror CC's path hash
 *     2) discoverNewSessionFile(dir, t0)  — chokidar-watch for *.jsonl
 *     3) new JsonlTailer(file)            — stream line events
 *     4) async queue -> Symbol.asyncIterator — expose to renderer
 *     5) QueryHandle methods              — partial real + partial
 *                                           warn-and-noop placeholders
 *                                           (Task 6 will wire bridge IPC)
 *
 *   `electron/src/lib/sdk.ts:getSDK()` gates on `ANUBIS_USE_SHIM` env
 *   var (default ON, set to "0" to rollback) and returns this `query`
 *   instead of the real SDK's. The shim is intentionally type-compatible
 *   with the SDK's `Query` export, so no call sites change.
 *
 * CURRENT STATE (Task 3+5, merged)
 *   1) Async iterator now yields parsed line events from the JSONL file
 *      created for each `query()` call.
 *   2) QueryHandle methods implemented:
 *        close, supportedModels, mcpServerStatus, supportedCommands,
 *        supportedAgents, initializationResult, accountInfo, stopTask
 *   3) QueryHandle methods are warn-and-noop placeholders (Task 6 wires
 *      them to `bridge.sendKeys` and friends):
 *        interrupt, setModel, setPermissionMode, setMaxThinkingTokens,
 *        applyFlagSettings, rewindFiles, reconnectMcpServer,
 *        toggleMcpServer, setMcpServers, streamInput
 *      CRITICAL: these MUST NOT throw — `setPermissionMode` is called
 *      during session setup in `claude-sessions.ts` and would crash the
 *      whole session-opening flow if it threw.
 *
 * REFERENCES
 *   /tmp/phase-4-1-viability-memo.md — Sections 1 and 4
 *   /home/user/docs/superpowers/plans/2026-04-09-anubis-v4-phase-4-1-salvage.md
 *
 * NOTE
 *   If Anthropic adds new methods to `Query` in a future SDK version,
 *   the real `QueryHandle` type will expose them and `tsc` will flag
 *   our shim as incompatible — that's intentional.
 */

import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import chokidar from "chokidar";

import type {
  Query,
  SDKUserMessage,
  Options,
  SDKMessage,
  ModelInfo,
  SlashCommand,
  AgentInfo,
  McpServerStatus,
  AccountInfo,
  SDKControlInitializeResponse,
  RewindFilesResult,
  McpSetServersResult,
} from "@anthropic-ai/claude-agent-sdk";

import { JsonlTailer } from "./jsonl-tailer";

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
 * Log a warning to stderr. We intentionally use console.warn rather
 * than the electron logger to avoid a circular import with `sdk.ts`
 * and because the renderer's log viewer surfaces console.warn directly.
 */
function warn(method: string, detail?: string): void {
  const suffix = detail ? ` — ${detail}` : "";
  // eslint-disable-next-line no-console
  console.warn(
    `sdk-bridge-shim: ${method}() is a no-op until Task 6 wires bridge.sendKeys${suffix}`,
  );
}

/**
 * Mirror CC's JSONL-directory hashing: an absolute cwd is serialized
 * by replacing every "/" with "-". CC uses `~/.claude/projects/<hash>/`
 * upstream; we use `~/.claude-account2/projects/<hash>/` because Anubis
 * uses the account2 sub-directory for its primary profile.
 *
 * TODO (multi-account): wire account N off an app setting or env var.
 *   For Phase 4.1 we hardcode "account2" to match the running user
 *   profile Noedel's primary Anubis session runs under.
 *
 * Verified against `~/.claude-account2/projects/` on disk — entries
 * are `-home-user`, `-opt-anubis`, etc. — one-to-one with the
 * `/`-to-`-` replacement.
 */
export function resolveProjectDir(cwd: string): string {
  const hashed = cwd.replace(/\//g, "-");
  // TODO(Task 6+): read account index from app setting instead of
  // hardcoding "account2".
  return path.join(os.homedir(), ".claude-account2", "projects", hashed);
}

/**
 * Default watch timeout in milliseconds. If CC doesn't create a new
 * `*.jsonl` file inside `projectDir` within this window, the caller
 * will see `discoverNewSessionFile` reject; the async iterator then
 * stays empty and the QueryHandle is still usable (control methods
 * still work).
 */
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * Watch `projectDir` via chokidar for a newly-created `*.jsonl` file
 * whose `mtime` is >= `startTime`. Resolves with the full file path on
 * the first match; rejects on timeout. Idempotent — closes the watcher
 * in both resolution and rejection paths.
 *
 * `startTime` filters out stale files: if two `query()` calls fire in
 * quick succession and chokidar replays an old `add` event, we ignore
 * any file whose mtime is older than when we started watching. This is
 * a paranoid defense — `ignoreInitial: true` should cover most cases.
 */
export async function discoverNewSessionFile(
  projectDir: string,
  startTime: number,
  timeoutMs: number = DEFAULT_DISCOVERY_TIMEOUT_MS,
): Promise<string> {
  // Best-effort mkdir — the project dir may not yet exist if this is
  // the very first session for this cwd. chokidar handles the race
  // either way because usePolling walks the parent.
  try {
    fs.mkdirSync(projectDir, { recursive: true });
  } catch {
    // ignore — chokidar will surface real errors via its `error` event
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const watcher = chokidar.watch(projectDir, {
      ignoreInitial: true,
      depth: 0,
      usePolling: true,
      interval: 100,
      persistent: true,
    });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      watcher.close().catch(() => {
        /* ignore close errors — we're done with this watcher */
      });
      fn();
    };

    const timeoutHandle = setTimeout(() => {
      finish(() =>
        reject(
          new Error(
            `sdk-bridge-shim: timed out after ${timeoutMs}ms waiting for new *.jsonl in ${projectDir}`,
          ),
        ),
      );
    }, timeoutMs);

    watcher.on("add", (filePath: string) => {
      if (!filePath.endsWith(".jsonl")) return;
      // Filter by mtime to avoid racing an old file. stat() may fail if
      // the file vanished between `add` and `stat` — tolerate that.
      try {
        const stats = fs.statSync(filePath);
        if (stats.mtimeMs + 50 < startTime) return;
      } catch {
        // treat unreadable file as a miss, keep waiting
        return;
      }
      finish(() => resolve(filePath));
    });

    watcher.on("error", (err: unknown) => {
      finish(() =>
        reject(err instanceof Error ? err : new Error(String(err))),
      );
    });
  });
}

/**
 * Build the async-iterator + JsonlTailer wiring. Returned object is an
 * `AsyncIterator<SDKMessage>` whose `next()` calls block on the tailer's
 * next line event (or the discover promise, on first call). `close()`
 * resolves any pending waiter with `{ done: true }` and stops the
 * tailer and the discover watcher.
 */
interface ShimIteratorState {
  next(): Promise<IteratorResult<SDKMessage, void>>;
  close(): Promise<void>;
}

function createShimIterator(
  discoverPromise: Promise<string>,
): ShimIteratorState {
  const queue: SDKMessage[] = [];
  let pendingResolver:
    | ((v: IteratorResult<SDKMessage, void>) => void)
    | null = null;
  let done = false;
  let tailer: JsonlTailer | null = null;
  let tailerStarted = false;
  let attachPromise: Promise<void> | null = null;

  const pushEvent = (event: unknown): void => {
    if (done) return;
    const msg = event as SDKMessage;
    if (pendingResolver) {
      const resolver = pendingResolver;
      pendingResolver = null;
      resolver({ value: msg, done: false });
    } else {
      queue.push(msg);
    }
  };

  const markDone = (): void => {
    if (done) return;
    done = true;
    if (pendingResolver) {
      const resolver = pendingResolver;
      pendingResolver = null;
      resolver({ value: undefined, done: true });
    }
  };

  const attachTailer = async (): Promise<void> => {
    if (attachPromise) return attachPromise;
    attachPromise = (async () => {
      try {
        const filePath = await discoverPromise;
        if (done) return;
        const t = new JsonlTailer(filePath, { includeExisting: false });
        t.on("line", pushEvent);
        t.on("error", (_err: unknown) => {
          // parse/fs errors are non-fatal — swallow so we don't terminate
          // the iterator on a malformed single line
        });
        tailer = t;
        tailer.start();
        tailerStarted = true;
      } catch (_err) {
        // Discovery failed (timeout, fs error). Mark iterator as done so
        // `for await` exits cleanly; control-surface methods still work.
        markDone();
      }
    })();
    return attachPromise;
  };

  return {
    async next(): Promise<IteratorResult<SDKMessage, void>> {
      if (queue.length > 0) {
        return { value: queue.shift() as SDKMessage, done: false };
      }
      if (done) {
        return { value: undefined, done: true };
      }
      // Lazily kick off discovery on the first next() call.
      if (!attachPromise) {
        void attachTailer();
      }
      return new Promise<IteratorResult<SDKMessage, void>>((resolve) => {
        pendingResolver = resolve;
      });
    },

    async close(): Promise<void> {
      if (done && !tailer) {
        markDone();
        return;
      }
      markDone();
      if (tailer && tailerStarted) {
        try {
          await tailer.stop();
        } catch {
          // ignore — tailer.stop() is idempotent but may race on fs
        }
      }
      tailer = null;
    },
  };
}

/**
 * Replacement for `@anthropic-ai/claude-agent-sdk`'s `query()`. Returns
 * a `Query`-shaped object whose async iteration yields events from a
 * `JsonlTailer` attached to the session JSONL file CC is writing under
 * `~/.claude-account2/projects/<hashedCwd>/<sessionUuid>.jsonl`.
 */
export const query: SDKQueryFn = (params) => {
  const cwd = params.options?.cwd ?? process.cwd();
  const projectDir = resolveProjectDir(cwd);
  const startTime = Date.now();

  // Kick off discovery immediately so the JSONL file gets found as soon
  // as CC creates it. We don't await — the async iterator awaits on the
  // first next() call.
  const discoverPromise = discoverNewSessionFile(projectDir, startTime);
  // Prevent unhandled-rejection warnings if no one ever iterates.
  discoverPromise.catch(() => {
    /* swallow — createShimIterator handles rejection */
  });

  const iter = createShimIterator(discoverPromise);

  const handle: Query = {
    // ----- AsyncGenerator protocol -------------------------------------
    next: () => iter.next(),
    return: async (_value?: void | PromiseLike<void>) => {
      await iter.close();
      return { value: undefined, done: true };
    },
    throw: async (err?: unknown) => {
      await iter.close();
      throw err instanceof Error ? err : new Error(String(err));
    },
    [Symbol.asyncIterator]() {
      return this;
    },

    // ----- Fully implemented control surface ---------------------------
    /**
     * Stop the tailer, close the discover watcher, resolve any pending
     * iterator waiter with `{ done: true }`. Idempotent — safe to call
     * multiple times.
     */
    close: (): void => {
      void iter.close();
    },

    /**
     * Return a static snapshot of the models CC/Anubis supports. The
     * renderer only reads `id` and `displayName` for the model picker.
     */
    supportedModels: async (): Promise<ModelInfo[]> => {
      const models: ModelInfo[] = [
        {
          id: "claude-opus-4-6",
          displayName: "Claude Opus 4.6",
        } as ModelInfo,
        {
          id: "claude-sonnet-4-5",
          displayName: "Claude Sonnet 4.5",
        } as ModelInfo,
        {
          id: "claude-haiku-4-5",
          displayName: "Claude Haiku 4.5",
        } as ModelInfo,
      ];
      return models;
    },

    /**
     * MCP server status is sourced by the renderer from a separate IPC
     * that reads `~/.claude.json` directly, so returning an empty array
     * here is accurate (the shim has no direct view of MCP state).
     */
    mcpServerStatus: async (): Promise<McpServerStatus[]> => [],

    /**
     * Slash commands are handled by CC inside the terminal in Phase 4.1
     * — harnss's own slash-command picker is not wired.
     */
    supportedCommands: async (): Promise<SlashCommand[]> => [],

    /** Agents similarly unused in Phase 4.1. */
    supportedAgents: async (): Promise<AgentInfo[]> => [],

    /**
     * Synthetic "ready" response. Matches the shape of
     * `SDKControlInitializeResponse` (see sdk.d.ts:1800-1810): commands,
     * agents, output_style, available_output_styles, models, account,
     * fast_mode_state.
     */
    initializationResult: async (): Promise<SDKControlInitializeResponse> => {
      const result: SDKControlInitializeResponse = {
        commands: [],
        agents: [],
        output_style: "default",
        available_output_styles: ["default"],
        models: [],
        account: {
          email: undefined,
          organization: undefined,
          subscriptionType: undefined,
          tokenSource: undefined,
          apiKeySource: undefined,
          apiProvider: "firstParty",
        } as AccountInfo,
      } as SDKControlInitializeResponse;
      return result;
    },

    /**
     * Minimal synthetic account info. The renderer uses this to display
     * the "logged in as X" indicator — absent fields render as blanks,
     * which is the desired behavior for the local-only Anubis profile.
     */
    accountInfo: async (): Promise<AccountInfo> =>
      ({
        email: undefined,
        organization: undefined,
        subscriptionType: undefined,
        tokenSource: undefined,
        apiKeySource: undefined,
        apiProvider: "firstParty",
      }) as AccountInfo,

    /**
     * Task cancellation isn't wired in Phase 4.1 — CC handles its own
     * tool-call interrupts via the terminal. Log-and-return.
     */
    stopTask: (_taskId: string, _reason?: string): Promise<void> => {
      warn("stopTask", "task cancellation not wired in Phase 4.1");
      return Promise.resolve();
    },

    // ----- Warn-and-noop placeholders (Task 6 wires to bridge IPC) -----
    // CRITICAL: these must NOT throw. `setPermissionMode` in particular
    // is called during session setup in `claude-sessions.ts` and would
    // crash the whole session-opening flow if it threw.
    // TODO(Task 6): replace each with a call to `bridge.sendKeys` or
    // the corresponding control IPC.

    interrupt: (): Promise<void> => {
      warn("interrupt");
      return Promise.resolve();
    },

    setPermissionMode: (_mode): Promise<void> => {
      warn("setPermissionMode");
      return Promise.resolve();
    },

    setModel: (_model?: string): Promise<void> => {
      warn("setModel");
      return Promise.resolve();
    },

    setMaxThinkingTokens: (_maxThinkingTokens: number): Promise<void> => {
      warn("setMaxThinkingTokens");
      return Promise.resolve();
    },

    applyFlagSettings: (_settings): Promise<void> => {
      warn("applyFlagSettings");
      return Promise.resolve();
    },

    rewindFiles: (
      _userMessageId: string,
      _options?: unknown,
    ): Promise<RewindFilesResult> => {
      warn("rewindFiles");
      return Promise.resolve({} as RewindFilesResult);
    },

    reconnectMcpServer: (_serverName: string): Promise<void> => {
      warn("reconnectMcpServer");
      return Promise.resolve();
    },

    toggleMcpServer: (
      _serverName: string,
      _enabled: boolean,
    ): Promise<void> => {
      warn("toggleMcpServer");
      return Promise.resolve();
    },

    setMcpServers: (_servers): Promise<McpSetServersResult> => {
      warn("setMcpServers");
      return Promise.resolve({} as McpSetServersResult);
    },

    streamInput: (_stream: AsyncIterable<SDKUserMessage>): void => {
      warn("streamInput", "input forwarding lands in Task 6");
    },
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
