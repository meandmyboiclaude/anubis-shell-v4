import { BrowserWindow, ipcMain } from "electron";
import crypto from "crypto";
import { log } from "../lib/logger";
import { safeSend } from "../lib/safe-send";
import { reportError } from "../lib/error-utils";
import {
  appendTerminalHistory,
  EMPTY_TERMINAL_HISTORY,
  readTerminalHistory,
} from "../lib/terminal-history";
import type { TerminalHistoryState } from "../lib/terminal-history";
import { AnubisRemotePty } from "../pty/anubis-remote-pty";
import { sessionRegistry } from "../pty/session-registry";

interface TerminalEntry {
  pty: {
    write: (data: string) => void;
    resize: (cols: number, rows: number) => void;
    kill: () => void;
    onData: (cb: (data: string) => void) => void;
    onExit: (cb: (e: { exitCode: number }) => void) => void;
  };
  cols: number;
  rows: number;
  spaceId: string;
  createdAt: number;
  history: TerminalHistoryState;
  seq: number;
  exited: boolean;
  exitCode: number | null;
  destroyed: boolean;
}

export const terminals = new Map<string, TerminalEntry>();

export function register(getMainWindow: () => BrowserWindow | null): void {
  // NOTE: the `cwd` parameter from the renderer is intentionally ignored.
  // In v4 the Linux PTY bridge decides the working directory for CC
  // (`--cc-cwd` override or `/home/user` default). On Windows the
  // renderer's cwd would be a `C:\Users\...` path the bridge cannot
  // honor. The field stays in the IPC signature for backward-compat
  // with older renderer builds; it is destructured but discarded.
  ipcMain.handle("terminal:create", (_event, { cwd: _ignoredCwd, cols, rows, spaceId }: { cwd?: string; cols?: number; rows?: number; spaceId?: string } = {}) => {
    try {
      const terminalId = crypto.randomUUID();

      const ptyProcess = new AnubisRemotePty({
        host: process.env.ANUBIS_BRIDGE_HOST ?? "172.30.0.20",
        port: Number(process.env.ANUBIS_BRIDGE_PORT ?? "9876"),
        spaceId: spaceId ?? "default",
        cols: cols || 80,
        rows: rows || 24,
      });

      const entry: TerminalEntry = {
        pty: ptyProcess,
        cols: cols || 80,
        rows: rows || 24,
        spaceId: spaceId || "default",
        createdAt: Date.now(),
        history: EMPTY_TERMINAL_HISTORY,
        seq: 0,
        exited: false,
        exitCode: null,
        destroyed: false,
      };
      terminals.set(terminalId, entry);
      // Expose this pty to the sdk-bridge-shim so it can forward user
      // prompts, Ctrl-C, and slash-command control bytes through the
      // same bridge connection. Keyed by terminal ID (the only stable
      // harnss-side identifier we have at spawn time). Phase 4.2 will
      // reconcile this with `claude-sessions.ts`'s separate session ID
      // so chat and terminal panes can share one CC process.
      sessionRegistry.register(terminalId, ptyProcess);

      ptyProcess.onData((data: string) => {
        if (entry.destroyed) return;
        entry.history = appendTerminalHistory(entry.history, data);
        entry.seq += 1;
        safeSend(getMainWindow, "terminal:data", { terminalId, data, seq: entry.seq });
      });

      ptyProcess.onExit(({ exitCode }: { exitCode: number }) => {
        if (entry.destroyed) return;
        log("TERMINAL", `Terminal ${terminalId.slice(0, 8)} exited with code ${exitCode}`);
        entry.exited = true;
        entry.exitCode = exitCode;
        // Pty is gone — drop the shim's write-routing entry so further
        // `interrupt()`/`streamInput()` calls become no-ops instead of
        // firing bytes at a closed socket.
        sessionRegistry.unregister(terminalId);
        const exitNotice = "\r\n\x1b[2m[process exited]\x1b[0m\r\n";
        entry.history = appendTerminalHistory(entry.history, exitNotice);
        entry.seq += 1;
        safeSend(getMainWindow, "terminal:data", {
          terminalId,
          data: exitNotice,
          seq: entry.seq,
        });
        safeSend(getMainWindow, "terminal:exit", { terminalId, exitCode });
      });

      // cwd is deliberately not logged — the Linux PTY bridge chooses the
      // working directory for CC; any cwd arriving from the renderer is
      // discarded (see `_ignoredCwd` above).
      log("TERMINAL", `Created terminal ${terminalId.slice(0, 8)} spaceId=${spaceId ?? "default"}`);
      return { terminalId };
    } catch (err) {
      const errMsg = reportError("TERMINAL_CREATE_ERR", err);
      return { error: errMsg };
    }
  });

  ipcMain.handle("terminal:write", (_event, { terminalId, data }: { terminalId: string; data: string }) => {
    const term = terminals.get(terminalId);
    if (!term) return { error: "Terminal not found" };
    if (term.exited) return { error: "Terminal has exited" };
    term.pty.write(data);
    return { ok: true };
  });

  ipcMain.handle("terminal:resize", (_event, { terminalId, cols, rows }: { terminalId: string; cols: number; rows: number }) => {
    const term = terminals.get(terminalId);
    if (!term) return { error: "Terminal not found" };
    if (term.cols === cols && term.rows === rows) {
      return { ok: true };
    }
    if (term.exited) {
      term.cols = cols;
      term.rows = rows;
      return { ok: true };
    }
    try {
      term.pty.resize(cols, rows);
      term.cols = cols;
      term.rows = rows;
    } catch (err) {
      log("TERMINAL_ERR", `Resize failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ok: true };
  });

  ipcMain.handle("terminal:snapshot", (_event, terminalId: string) => {
    const term = terminals.get(terminalId);
    if (!term) return { error: "Terminal not found" };
    return {
      output: readTerminalHistory(term.history),
      seq: term.seq,
      cols: term.cols,
      rows: term.rows,
      exited: term.exited,
      exitCode: term.exitCode,
    };
  });

  ipcMain.handle("terminal:list", () => {
    return {
      terminals: Array.from(terminals.entries())
        .map(([terminalId, term]) => ({
          terminalId,
          spaceId: term.spaceId,
          createdAt: term.createdAt,
          exited: term.exited,
          exitCode: term.exitCode,
        }))
        .sort((a, b) => a.createdAt - b.createdAt),
    };
  });

  ipcMain.handle("terminal:destroy", (_event, terminalId: string) => {
    const term = terminals.get(terminalId);
    if (term) {
      term.destroyed = true;
      if (!term.exited) term.pty.kill();
      terminals.delete(terminalId);
      sessionRegistry.unregister(terminalId);
      log("TERMINAL", `Destroyed terminal ${terminalId.slice(0, 8)}`);
    }
    return { ok: true };
  });

  ipcMain.handle("terminal:destroy-space", (_event, spaceId: string) => {
    for (const [terminalId, term] of terminals.entries()) {
      if (term.spaceId !== spaceId) continue;
      term.destroyed = true;
      if (!term.exited) term.pty.kill();
      terminals.delete(terminalId);
      sessionRegistry.unregister(terminalId);
      log("TERMINAL", `Destroyed terminal ${terminalId.slice(0, 8)} for space ${spaceId}`);
    }
    return { ok: true };
  });
}
