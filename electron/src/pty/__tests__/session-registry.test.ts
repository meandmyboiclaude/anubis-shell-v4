/**
 * Tests for the SessionRegistry singleton.
 *
 * The registry is a thin Map wrapper so the tests just verify the
 * contract: register / get / unregister / list, plus the double-register
 * overwrite behavior and the kill-on-unregister side-effect.
 *
 * We use a minimal fake AnubisRemotePty here — the registry never
 * imports the real one at runtime (the import is `type`-only), so the
 * fake only needs to provide the methods the registry actually calls.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  get,
  list,
  register,
  resetForTests,
  unregister,
  sessionRegistry,
} from "../session-registry";
import type { AnubisRemotePty } from "../anubis-remote-pty";

function makeFakePty(): AnubisRemotePty {
  const kill = vi.fn<[string?], void>();
  const write = vi.fn<[string], void>();
  const resize = vi.fn<[number, number], void>();
  // The registry calls `pty.kill()`, so we only need that method on the
  // fake. We cast to the full type because the registry's public API
  // takes AnubisRemotePty — the test exercises behavior, not typing.
  return {
    kill,
    write,
    resize,
  } as unknown as AnubisRemotePty;
}

describe("SessionRegistry", () => {
  beforeEach(() => {
    resetForTests();
  });

  it("register + get round-trips", () => {
    const pty = makeFakePty();
    register("sess-1", pty);
    expect(get("sess-1")).toBe(pty);
  });

  it("get() returns null (not undefined) for unknown sessions", () => {
    expect(get("nope")).toBeNull();
  });

  it("unregister removes the entry", () => {
    const pty = makeFakePty();
    register("sess-2", pty);
    unregister("sess-2");
    expect(get("sess-2")).toBeNull();
  });

  it("unregister does NOT kill the pty (caller owns lifecycle)", () => {
    const pty = makeFakePty();
    register("sess-3", pty);
    unregister("sess-3");
    // Lifecycle is decoupled — the registry only drops the routing
    // entry. terminal.ts calls pty.kill() itself on destroy.
    expect(pty.kill).not.toHaveBeenCalled();
  });

  it("unregister on a live entry never throws", () => {
    const pty = makeFakePty();
    register("sess-4", pty);
    expect(() => unregister("sess-4")).not.toThrow();
    expect(get("sess-4")).toBeNull();
  });

  it("unregister on an unknown sessionId is a no-op", () => {
    expect(() => unregister("ghost")).not.toThrow();
  });

  it("list() enumerates every registered sessionId", () => {
    const a = makeFakePty();
    const b = makeFakePty();
    register("alpha", a);
    register("beta", b);
    const ids = list().sort();
    expect(ids).toEqual(["alpha", "beta"]);
  });

  it("double-register overwrites the previous pty", () => {
    const first = makeFakePty();
    const second = makeFakePty();
    register("dup", first);
    register("dup", second);
    expect(get("dup")).toBe(second);
    // The first pty is NOT killed on overwrite — that's the caller's
    // responsibility. Overwrite is deliberately a pure swap so the
    // caller can arrange its own teardown order.
    expect(first.kill).not.toHaveBeenCalled();
  });

  it("sessionRegistry convenience object shares state with free functions", () => {
    const pty = makeFakePty();
    sessionRegistry.register("shared", pty);
    expect(get("shared")).toBe(pty);
    unregister("shared");
    expect(sessionRegistry.get("shared")).toBeNull();
  });
});
