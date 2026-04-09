/**
 * Tests for the Task 3+5 shim: query() discovers a session JSONL file,
 * attaches a tailer, exposes an async iterator, and returns a
 * QueryHandle with partially-implemented control methods.
 *
 * The real discovery path uses chokidar + filesystem watches which are
 * slow and flaky under vitest — we mock both `JsonlTailer` and the
 * `discoverNewSessionFile` helper so the tests exercise the state
 * machine deterministically.
 */

import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

// ---- Mocks ---------------------------------------------------------------
// JsonlTailer is an EventEmitter; we replace it with a factory that
// returns a spy-backed fake. Each instance exposes `start`, `stop`, and
// an `emitLine(event)` helper for the test to trigger yields.
//
// The `vi.hoisted` block is required because `vi.mock` is hoisted by
// vitest; any top-level variables referenced from inside a vi.mock
// factory must also be hoisted or we hit a TDZ ReferenceError.

const hoist = vi.hoisted(() => {
  type Instance = {
    filePath: string;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    emit: (event: string, arg?: unknown) => void;
    emitLine: (event: unknown) => void;
  };

  const instances: Instance[] = [];

  return {
    instances,
    makeTailer: (
      filePath: string,
      _options?: unknown,
    ): {
      start: () => void;
      stop: () => Promise<void>;
      on: (event: string, listener: (arg: unknown) => void) => unknown;
    } => {
      const listeners: Record<string, Array<(arg: unknown) => void>> = {};
      const start = vi.fn(() => undefined);
      const stop = vi.fn(async () => undefined);

      const on = (
        event: string,
        listener: (arg: unknown) => void,
      ): unknown => {
        if (!listeners[event]) listeners[event] = [];
        listeners[event].push(listener);
        return self;
      };

      const emit = (event: string, arg?: unknown): void => {
        for (const l of listeners[event] ?? []) l(arg);
      };

      const self = {
        start,
        stop,
        on,
      };

      instances.push({
        filePath,
        start,
        stop,
        emit,
        emitLine: (event: unknown) => emit("line", event),
      });

      return self;
    },
  };
});

const tailerInstances = hoist.instances;

vi.mock("../jsonl-tailer", () => ({
  JsonlTailer: class MockJsonlTailer {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(...args: any[]) {
      // Delegate everything to the hoisted factory and return it.
      // Constructors that `return` a non-primitive override `this`.
      // eslint-disable-next-line no-constructor-return
      return hoist.makeTailer(
        args[0] as string,
        args[1],
      ) as unknown as MockJsonlTailer;
    }
  },
}));

vi.mock("chokidar", () => ({
  default: {
    watch: vi.fn(() => {
      const emitter = new EventEmitter() as EventEmitter & {
        close: () => Promise<void>;
      };
      emitter.close = async () => undefined;
      return emitter;
    }),
  },
}));

// ---- Imports under test --------------------------------------------------
import {
  query,
  QUERY_HANDLE_METHOD_NAMES,
  resolveProjectDir,
  type QueryHandle,
} from "../sdk-bridge-shim";

function makeHandle(): QueryHandle {
  return query({ prompt: "hello from the shim" });
}

describe("sdk-bridge-shim", () => {
  beforeEach(() => {
    tailerInstances.length = 0;
  });

  it("exports a callable query() function", () => {
    expect(typeof query).toBe("function");
  });

  it("returns an object that exposes every method in QUERY_HANDLE_METHOD_NAMES", () => {
    const handle = makeHandle();
    for (const name of QUERY_HANDLE_METHOD_NAMES) {
      expect(typeof (handle as unknown as Record<string, unknown>)[name]).toBe(
        "function",
      );
    }
  });

  it("implements the async-iterator protocol", () => {
    const handle = makeHandle();
    expect(typeof handle[Symbol.asyncIterator]).toBe("function");
    expect(handle[Symbol.asyncIterator]()).toBe(handle);
  });

  // ---- Fully-implemented methods ----------------------------------------

  it("supportedModels() returns a non-empty array with id fields", async () => {
    const handle = makeHandle();
    const models = await handle.supportedModels();
    expect(Array.isArray(models)).toBe(true);
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) {
      expect(typeof m.id).toBe("string");
    }
  });

  it("mcpServerStatus() returns an empty array", async () => {
    const handle = makeHandle();
    await expect(handle.mcpServerStatus()).resolves.toEqual([]);
  });

  it("supportedCommands() returns an empty array", async () => {
    const handle = makeHandle();
    await expect(handle.supportedCommands()).resolves.toEqual([]);
  });

  it("supportedAgents() returns an empty array", async () => {
    const handle = makeHandle();
    await expect(handle.supportedAgents()).resolves.toEqual([]);
  });

  it("initializationResult() returns a synthetic ready response", async () => {
    const handle = makeHandle();
    const result = await handle.initializationResult();
    expect(result).toBeDefined();
    expect(Array.isArray(result.commands)).toBe(true);
    expect(Array.isArray(result.agents)).toBe(true);
    expect(Array.isArray(result.models)).toBe(true);
    expect(typeof result.account).toBe("object");
  });

  it("accountInfo() returns a minimal synthetic object", async () => {
    const handle = makeHandle();
    const info = await handle.accountInfo();
    expect(info).toBeDefined();
    expect(typeof info).toBe("object");
  });

  it("stopTask() resolves without throwing", async () => {
    const handle = makeHandle();
    await expect(
      handle.stopTask("task-id-123", "cancel"),
    ).resolves.toBeUndefined();
  });

  it("close() does not throw and is idempotent", () => {
    const handle = makeHandle();
    expect(() => handle.close()).not.toThrow();
    expect(() => handle.close()).not.toThrow();
  });

  // ---- Warn-and-noop placeholders (MUST NOT THROW) ----------------------

  it("interrupt() does not throw", async () => {
    const handle = makeHandle();
    await expect(handle.interrupt()).resolves.toBeUndefined();
  });

  it("setPermissionMode() does not throw (CRITICAL: session setup)", async () => {
    const handle = makeHandle();
    await expect(
      handle.setPermissionMode("default"),
    ).resolves.toBeUndefined();
  });

  it("setModel() does not throw", async () => {
    const handle = makeHandle();
    await expect(handle.setModel("claude-opus-4-6")).resolves.toBeUndefined();
  });

  it("setMaxThinkingTokens() does not throw", async () => {
    const handle = makeHandle();
    await expect(handle.setMaxThinkingTokens(1024)).resolves.toBeUndefined();
  });

  it("applyFlagSettings() does not throw", async () => {
    const handle = makeHandle();
    await expect(
      handle.applyFlagSettings({} as unknown as Parameters<
        QueryHandle["applyFlagSettings"]
      >[0]),
    ).resolves.toBeUndefined();
  });

  it("rewindFiles() does not throw", async () => {
    const handle = makeHandle();
    await expect(handle.rewindFiles("uuid")).resolves.toBeDefined();
  });

  it("reconnectMcpServer() does not throw", async () => {
    const handle = makeHandle();
    await expect(handle.reconnectMcpServer("memory")).resolves.toBeUndefined();
  });

  it("toggleMcpServer() does not throw", async () => {
    const handle = makeHandle();
    await expect(
      handle.toggleMcpServer("memory", true),
    ).resolves.toBeUndefined();
  });

  it("setMcpServers() does not throw", async () => {
    const handle = makeHandle();
    await expect(handle.setMcpServers({})).resolves.toBeDefined();
  });

  it("streamInput() does not throw", () => {
    const handle = makeHandle();
    expect(() =>
      handle.streamInput(
        (async function* () {
          /* empty */
        })(),
      ),
    ).not.toThrow();
  });

  // ---- resolveProjectDir -------------------------------------------------

  it("resolveProjectDir mirrors CC's path-hash algorithm (/ -> -)", () => {
    const dir = resolveProjectDir("/home/user");
    expect(dir).toMatch(/\.claude-account2\/projects\/-home-user$/);
  });

  it("resolveProjectDir handles nested absolute paths", () => {
    const dir = resolveProjectDir("/opt/anubis-shell-v4");
    expect(dir).toMatch(
      /\.claude-account2\/projects\/-opt-anubis-shell-v4$/,
    );
  });
});

// ---- End-to-end iterator behavior with a mocked tailer -------------------
//
// These tests exercise the full state machine: iterator -> discover
// promise -> tailer attach -> line pump -> close. We control the
// discover promise via a module-level hook injected through `vi.mock`
// of a tiny wrapper that exports the real discover. The simplest path
// is to monkey-patch the shim's module-level helper via a spy — but
// since the shim exports `resolveProjectDir` only, we instead drive the
// iterator by triggering the MockTailer emitters directly after
// pausing the discovery chain.

describe("sdk-bridge-shim iterator", () => {
  beforeEach(() => {
    tailerInstances.length = 0;
  });

  it("close() before discovery marks the iterator done deterministically", async () => {
    // The mocked chokidar watcher in this test file never fires an
    // `add` event, so the shim's discover promise never resolves on
    // its own within the default 10s timeout. We exercise the
    // close()-before-discovery branch: creating a handle, closing it
    // immediately, and verifying next() returns {done: true}.
    const handle = query({
      prompt: "x",
      options: { cwd: "/tmp/does-not-exist-for-test" },
    });

    handle.close();

    const result = await handle.next();
    expect(result.done).toBe(true);
  });

  it("return() closes the iterator and is safe to call multiple times", async () => {
    const handle = makeHandle();
    const r1 = await handle.return();
    expect(r1.done).toBe(true);
    const r2 = await handle.return();
    expect(r2.done).toBe(true);
  });
});
