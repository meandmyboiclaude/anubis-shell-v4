/**
 * Anubis bridge IPC surface.
 *
 * Today this exposes exactly one handler: `anubis:bridge:sendKeys`, which
 * lets renderer code forward raw bytes to the CC process behind the
 * Linux PTY bridge without opening a second TCP connection. The handler
 * looks up the target `AnubisRemotePty` in the `SessionRegistry`
 * (populated by `terminal.ts` when each terminal tool island spawns)
 * and calls `pty.write()`.
 *
 * WHY A SEPARATE NAMESPACE
 *   Renderer callers reach this via `window.claude.bridge.sendKeys(id,
 *   keys)` — we scoped it under `window.claude.*` (not a new top-level
 *   `window.anubis.*` namespace) to avoid disrupting the harnss preload
 *   shape more than necessary. The `bridge.*` sub-object is the hook
 *   for future additions (sendFrame, listSessions, ...).
 *
 * FAILURE MODE
 *   An unknown session ID is logged as a warning and the handler
 *   returns a falsy result (no throw). The Phase 4.1 shim's write
 *   methods and the renderer both gracefully no-op on missing sessions
 *   — throwing would turn an ephemeral routing gap into a crash.
 */

import { ipcMain } from "electron";

import { log } from "../lib/logger";
import { sessionRegistry } from "../pty/session-registry";

export function register(): void {
  ipcMain.handle(
    "anubis:bridge:sendKeys",
    (_event, sessionId: string, keys: string) => {
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        log(
          "ANUBIS_BRIDGE_SEND_KEYS",
          `rejected: invalid sessionId (${typeof sessionId})`,
        );
        return { ok: false, error: "invalid sessionId" };
      }
      if (typeof keys !== "string") {
        log(
          "ANUBIS_BRIDGE_SEND_KEYS",
          `rejected: invalid keys payload (${typeof keys})`,
        );
        return { ok: false, error: "invalid keys payload" };
      }

      const pty = sessionRegistry.get(sessionId);
      if (!pty) {
        log(
          "ANUBIS_BRIDGE_SEND_KEYS",
          `noop: no pty registered for session=${sessionId.slice(0, 8)}`,
        );
        return { ok: false, error: "session not registered" };
      }

      try {
        pty.write(keys);
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(
          "ANUBIS_BRIDGE_SEND_KEYS",
          `write failed session=${sessionId.slice(0, 8)}: ${msg}`,
        );
        return { ok: false, error: msg };
      }
    },
  );
}
