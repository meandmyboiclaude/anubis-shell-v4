/**
 * Introspection tests for sdk-bridge-shim.
 *
 * Task 1 only verifies the surface: the shim exports a `query` function,
 * the returned handle has every method on `QUERY_HANDLE_METHOD_NAMES`,
 * implements the async-iterator protocol, and each stub throws a stable
 * `not_implemented` error. Task 3 adds behavioral tests.
 */

import { describe, it, expect } from "vitest";

import {
  query,
  QUERY_HANDLE_METHOD_NAMES,
  type QueryHandle,
} from "../sdk-bridge-shim";

function makeHandle(): QueryHandle {
  return query({ prompt: "hello from Task 1" });
}

describe("sdk-bridge-shim — surface", () => {
  it("exports a callable `query` function", () => {
    expect(typeof query).toBe("function");
  });

  it("returns an object that carries every QueryHandle method", () => {
    const handle = makeHandle();
    for (const name of QUERY_HANDLE_METHOD_NAMES) {
      expect(
        typeof (handle as unknown as Record<string, unknown>)[name],
      ).toBe("function");
    }
  });

  it("returns an async-iterable handle (Symbol.asyncIterator)", () => {
    const handle = makeHandle();
    expect(typeof handle[Symbol.asyncIterator]).toBe("function");
    const iter = handle[Symbol.asyncIterator]();
    expect(typeof iter.next).toBe("function");
  });

  it("empty async iteration yields nothing and completes cleanly", async () => {
    const handle = makeHandle();
    const received: unknown[] = [];
    for await (const msg of handle) {
      received.push(msg);
    }
    expect(received).toEqual([]);
  });

  it("carries AsyncGenerator control methods (next/return/throw)", () => {
    const handle = makeHandle();
    expect(typeof handle.next).toBe("function");
    expect(typeof handle.return).toBe("function");
    expect(typeof handle.throw).toBe("function");
  });
});

describe("sdk-bridge-shim — stubs throw not_implemented", () => {
  // Methods that take no required arguments and can be invoked directly.
  const zeroArgMethods: ReadonlyArray<keyof QueryHandle> = [
    "interrupt",
    "initializationResult",
    "supportedCommands",
    "supportedModels",
    "supportedAgents",
    "mcpServerStatus",
    "accountInfo",
    "close",
  ];

  for (const method of zeroArgMethods) {
    it(`${String(method)}() throws not_implemented`, () => {
      const handle = makeHandle();
      expect(() =>
        (handle[method] as () => unknown)(),
      ).toThrowError(new RegExp(`sdk-bridge-shim: ${String(method)} not_implemented`));
    });
  }

  it("setPermissionMode(mode) throws not_implemented", () => {
    const handle = makeHandle();
    expect(() =>
      (handle.setPermissionMode as (m: unknown) => unknown)("default"),
    ).toThrowError(/sdk-bridge-shim: setPermissionMode not_implemented/);
  });

  it("setModel(model) throws not_implemented", () => {
    const handle = makeHandle();
    expect(() =>
      (handle.setModel as (m: unknown) => unknown)("claude-opus-4-6"),
    ).toThrowError(/sdk-bridge-shim: setModel not_implemented/);
  });

  it("setMaxThinkingTokens(n) throws not_implemented", () => {
    const handle = makeHandle();
    expect(() =>
      (handle.setMaxThinkingTokens as (n: unknown) => unknown)(1024),
    ).toThrowError(/sdk-bridge-shim: setMaxThinkingTokens not_implemented/);
  });

  it("applyFlagSettings(settings) throws not_implemented", () => {
    const handle = makeHandle();
    expect(() =>
      (handle.applyFlagSettings as (s: unknown) => unknown)({}),
    ).toThrowError(/sdk-bridge-shim: applyFlagSettings not_implemented/);
  });

  it("rewindFiles(id, options) throws not_implemented", () => {
    const handle = makeHandle();
    expect(() =>
      (handle.rewindFiles as (id: unknown, o: unknown) => unknown)("uuid", { dryRun: true }),
    ).toThrowError(/sdk-bridge-shim: rewindFiles not_implemented/);
  });

  it("reconnectMcpServer(name) throws not_implemented", () => {
    const handle = makeHandle();
    expect(() =>
      (handle.reconnectMcpServer as (n: unknown) => unknown)("memory"),
    ).toThrowError(/sdk-bridge-shim: reconnectMcpServer not_implemented/);
  });

  it("toggleMcpServer(name, enabled) throws not_implemented", () => {
    const handle = makeHandle();
    expect(() =>
      (handle.toggleMcpServer as (n: unknown, e: unknown) => unknown)("memory", true),
    ).toThrowError(/sdk-bridge-shim: toggleMcpServer not_implemented/);
  });

  it("setMcpServers(servers) throws not_implemented", () => {
    const handle = makeHandle();
    expect(() =>
      (handle.setMcpServers as (s: unknown) => unknown)({}),
    ).toThrowError(/sdk-bridge-shim: setMcpServers not_implemented/);
  });

  it("streamInput(stream) throws not_implemented", () => {
    const handle = makeHandle();
    async function* stream() {
      // empty
    }
    expect(() =>
      (handle.streamInput as (s: unknown) => unknown)(stream()),
    ).toThrowError(/sdk-bridge-shim: streamInput not_implemented/);
  });

  it("stopTask(taskId) throws not_implemented", () => {
    const handle = makeHandle();
    expect(() =>
      (handle.stopTask as (t: unknown) => unknown)("task-1"),
    ).toThrowError(/sdk-bridge-shim: stopTask not_implemented/);
  });
});
