/**
 * SessionRegistry — main-process singleton that maps a harnss session ID
 * to the `AnubisRemotePty` instance that represents its bridge connection.
 *
 * PURPOSE
 *   Phase 4.1's sdk-bridge-shim needs to send bytes (user prompts, control
 *   sequences like Ctrl-C, slash commands like `/model`) to the CC process
 *   running behind the PTY bridge at 172.30.0.20:9876. The Terminal tool
 *   island (`electron/src/ipc/terminal.ts`) already spawns one
 *   `AnubisRemotePty` per terminal pane — we don't want to open a second
 *   TCP connection from the shim. Instead, the terminal handler registers
 *   its pty here under a stable key, and the shim looks it up.
 *
 *   For Phase 4.1 the key is the harnss-side ID that creates the pty —
 *   today that's the terminal ID generated in `terminal.ts`'s
 *   `terminal:create` handler. Coordinating this ID with the shim's
 *   `query()` call (which is driven by `claude-sessions.ts` with a
 *   separate claude session id) is a Phase 4.2 concern. For now, the
 *   shim's write methods no-op gracefully when no matching pty is
 *   registered — input forwarding wakes up as soon as both sides agree
 *   on a shared key.
 *
 * DESIGN
 *   Module-level singleton, not a class instance. We use a module-scoped
 *   `Map` and export free functions + a convenience `sessionRegistry`
 *   object so callers can pick whichever style reads cleaner. Both point
 *   at the same underlying state.
 *
 * THREADING
 *   Main process only. Electron IPC hops cross the main/renderer
 *   boundary, but the registry itself is never touched from the
 *   renderer — a renderer-side caller goes via the
 *   `anubis:bridge:sendKeys` IPC handler, which runs in main and then
 *   looks up the pty here.
 */

import type { AnubisRemotePty } from "./anubis-remote-pty";

const registry = new Map<string, AnubisRemotePty>();

/**
 * Register `pty` under `sessionId`. If a pty is already registered for
 * that ID it is OVERWRITTEN — the caller is expected to unregister the
 * previous entry first if it wanted to keep it. Overwrite is the
 * deliberate behavior because the most common reason to re-register is
 * a crashed pty being replaced by a fresh one with the same ID.
 */
export function register(sessionId: string, pty: AnubisRemotePty): void {
  registry.set(sessionId, pty);
}

/**
 * Look up a pty by session ID. Returns `null` (not `undefined`) when no
 * pty is registered so callers can use a simple `if (pty)` gate without
 * juggling the two empty values.
 */
export function get(sessionId: string): AnubisRemotePty | null {
  return registry.get(sessionId) ?? null;
}

/**
 * Remove `sessionId` from the registry.
 *
 * Lifecycle note: unregister DOES NOT kill the pty. The registry tracks
 * write-routing entries only — the actual pty lifecycle is owned by
 * whoever constructed it (today that's `terminal.ts`, which calls
 * `pty.kill()` itself on terminal destroy). Decoupling kill from
 * unregister lets the sdk-bridge-shim call `unregister` when it just
 * wants to stop routing writes without tearing down a pty the terminal
 * island still holds open.
 *
 * Safe to call with an unknown sessionId (no-op).
 */
export function unregister(sessionId: string): void {
  registry.delete(sessionId);
}

/**
 * Enumerate currently-registered session IDs. Used by debug/status IPC
 * and by unit tests; no semantic guarantees about order.
 */
export function list(): string[] {
  return Array.from(registry.keys());
}

/**
 * Test-only: clear every entry. Never called by production code. Kept
 * separate from `unregister` so it can be excluded from the main API
 * surface by convention (no underscore prefix because our tsconfig
 * rewrites `_`-prefixed names into unused-var exemptions).
 */
export function resetForTests(): void {
  for (const key of registry.keys()) {
    registry.delete(key);
  }
}

/**
 * Convenience object for call sites that prefer method-style access.
 * Equivalent to the free-function exports above.
 */
export const sessionRegistry = {
  register,
  get,
  unregister,
  list,
  resetForTests,
};
