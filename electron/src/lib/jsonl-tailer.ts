/**
 * jsonl-tailer — live watcher for CC session JSONL files.
 *
 * PURPOSE
 *   When Claude Code runs inside the Anubis PTY bridge it writes a
 *   newline-delimited JSON transcript to
 *     ~/.claude-account${N}/projects/${hashedCwd}/${sessionId}.jsonl
 *   Each line is one ClaudeEvent-compatible record (see
 *   src/types/protocol.ts). Phase 4.1 tails that file live and emits the
 *   parsed lines through an EventEmitter. The sdk-bridge-shim (Task 3)
 *   will own an instance of this class per active query() and feed its
 *   events into the existing harnss `claude:event` IPC pipe.
 *
 * DESIGN NOTES
 *   - chokidar is used with usePolling=true so the tailer survives the
 *     usual fs.watch() flakiness on Windows/network/bind-mount
 *     filesystems. Poll interval defaults to 100 ms.
 *   - The file may not exist when `start()` is called (CC hasn't yet
 *     opened the session, or the bridge is still cold-booting). chokidar
 *     handles that natively: an `add` event fires when the file first
 *     appears, and a `change` event fires on each append.
 *   - Reads are incremental: we track a byte offset and stream from
 *     `offset..fileSize` after each change. Incomplete trailing data
 *     (no `\n`) is buffered until the next read.
 *   - Malformed JSON lines emit an `"error"` event of shape
 *     `{ type: "parse", raw, error }` but do NOT stop processing. Fs
 *     errors emit `{ type: "fs", error }`. This is on purpose — CC can
 *     and will write partially-written lines mid-flush, and we must keep
 *     going rather than crash the electron main process.
 *   - The class deliberately never throws out of an event handler; an
 *     uncaught exception inside an EventEmitter listener would crash the
 *     main process.
 *
 * WHY THIS IS A SEPARATE MODULE
 *   The shim (Task 3) will import this class and drive it from
 *   `query()`. Keeping the tailer pure (no electron imports, no logger
 *   dep) makes it trivially unit-testable with vitest + a tmpdir.
 */

import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import chokidar, { type FSWatcher } from "chokidar";

export interface JsonlTailerOptions {
  /**
   * When true, any content already in the file at `start()` time is
   * emitted as if it had just been appended. Default false (we only want
   * new lines for a freshly-opened CC session).
   */
  includeExisting?: boolean;
  /**
   * chokidar poll interval in ms. Default 100.
   */
  pollInterval?: number;
}

export type JsonlParseError = {
  type: "parse";
  raw: string;
  error: Error;
};

export type JsonlFsError = {
  type: "fs";
  error: Error;
};

export type JsonlTailerError = JsonlParseError | JsonlFsError;

/**
 * Event map (for reference — EventEmitter in node:events is untyped at
 * runtime, but the shim in Task 3 may want to wrap this with typed
 * accessors).
 *
 *   "line"  (obj: unknown)            — one parsed JSONL record
 *   "error" (err: JsonlTailerError)   — parse or fs failure (non-fatal)
 *   "open"  ()                        — file first became readable
 *   "close" ()                        — stop() has finished
 */
export class JsonlTailer extends EventEmitter {
  private readonly filePath: string;
  private readonly includeExisting: boolean;
  private readonly pollInterval: number;

  private watcher: FSWatcher | null = null;
  private offset = 0;
  private buffer = "";
  /**
   * True once we've "opened" the file for the purposes of the `open`
   * event — either because it existed at `start()` time, or because
   * chokidar fired `add` after we started watching. Governs the
   * branch taken inside the `add` handler: a first-time `add` (file
   * appeared later) resets offset to 0 so all new content is drained;
   * a subsequent `add` (pre-existing file's ignoreInitial=false replay
   * after we already stat'd it) leaves the offset alone.
   */
  private opened = false;
  private reading = false;
  /** re-run read when a change lands mid-read (coalesced) */
  private pendingRead = false;
  private stopped = false;

  constructor(filePath: string, options: JsonlTailerOptions = {}) {
    super();
    this.filePath = filePath;
    this.includeExisting = options.includeExisting ?? false;
    this.pollInterval = options.pollInterval ?? 100;
  }

  /**
   * Begin watching. Does not throw — fs errors are surfaced through
   * the `error` event.
   */
  start(): void {
    if (this.watcher) return;
    if (this.stopped) {
      // A stopped tailer is dead — caller must construct a new one.
      this.emitFsError(new Error("JsonlTailer.start() called after stop()"));
      return;
    }

    // If the file already exists AND includeExisting is true, start at
    // offset 0 so we replay all of it. If it exists but includeExisting
    // is false, start at end-of-file — the caller wants new lines only,
    // and everything currently in the file is "old".
    //
    // If the file does NOT exist yet, chokidar will fire `add` when it
    // appears; that branch starts at offset 0 regardless of
    // includeExisting because any content in a file that appeared AFTER
    // we started watching is, by definition, new.
    try {
      const stat = fs.statSync(this.filePath);
      this.existedAtStart = true;
      if (this.includeExisting) {
        this.offset = 0;
      } else {
        this.offset = stat.size;
      }
      this.opened = true;
      // Don't emit "open" synchronously from start() — defer to next
      // tick so subscribers registered after start() still see it.
      setImmediate(() => {
        if (!this.stopped) this.emit("open");
      });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT") {
        this.emitFsError(e);
      }
      // ENOENT is expected; chokidar will fire `add` once the file
      // shows up.
      this.existedAtStart = false;
      this.offset = 0;
    }

    this.watcher = chokidar.watch(this.filePath, {
      usePolling: true,
      interval: this.pollInterval,
      awaitWriteFinish: false,
      // We want to see the file's current contents if already present.
      // Whether to emit them through to the caller is governed by
      // `includeExisting`; chokidar's `ignoreInitial` is separate — we
      // leave it at default (false) so `add` fires if the file exists
      // when we begin watching.
      ignoreInitial: false,
      persistent: true,
    });

    this.watcher.on("add", () => {
      // File appeared. Two sub-cases:
      //
      //  (a) We already knew the file existed at start() time. This
      //      `add` is just chokidar's ignoreInitial=false replay of
      //      the initial scan — our offset is already set correctly
      //      (0 or EOF depending on includeExisting) and we must NOT
      //      touch it. Drain whatever we're supposed to drain.
      //
      //  (b) The file did not exist at start() time (or was unlinked
      //      and just reappeared). In that case its current content
      //      is all "new" — read from offset 0 regardless of
      //      includeExisting.
      if (!this.opened) {
        this.opened = true;
        // File appeared after we started watching → read from 0.
        this.offset = 0;
        if (!this.stopped) this.emit("open");
      }
      // After an `add` we always drain; for pre-existing files with
      // includeExisting=false this is a no-op (offset === size), for
      // pre-existing files with includeExisting=true this replays the
      // initial content, and for the "appeared later" case it reads
      // whatever content triggered the add.
      void this.scheduleRead();
    });

    this.watcher.on("change", () => {
      void this.scheduleRead();
    });

    this.watcher.on("unlink", () => {
      // File rotated or deleted. Reset offset + buffer so that when it
      // reappears (`add` event) we start cleanly from 0. Don't emit
      // "close" — the tailer is still live, just orphaned.
      this.buffer = "";
      this.offset = 0;
      this.opened = false;
    });

    this.watcher.on("error", (err) => {
      this.emitFsError(err instanceof Error ? err : new Error(String(err)));
    });
  }

  /**
   * Stop watching and release resources. Idempotent.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const w = this.watcher;
    this.watcher = null;
    if (w) {
      try {
        await w.close();
      } catch (err) {
        // Swallow — we're shutting down and the caller doesn't care.
        this.emitFsError(err instanceof Error ? err : new Error(String(err)));
      }
    }
    this.buffer = "";
    this.emit("close");
  }

  /**
   * Coalesce concurrent reads. chokidar may fire `change` multiple
   * times while an async read is still draining; we just flip a flag
   * and re-run once the current pass finishes.
   */
  private async scheduleRead(): Promise<void> {
    if (this.stopped) return;
    if (this.reading) {
      this.pendingRead = true;
      return;
    }
    this.reading = true;
    try {
      await this.readAppended();
      while (this.pendingRead && !this.stopped) {
        this.pendingRead = false;
        await this.readAppended();
      }
    } finally {
      this.reading = false;
    }
  }

  private async readAppended(): Promise<void> {
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(this.filePath);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT") {
        // File disappeared mid-read; will re-attach on next `add`.
        return;
      }
      this.emitFsError(e);
      return;
    }

    if (stat.size < this.offset) {
      // File was truncated or rotated. Reset and read from 0.
      this.offset = 0;
      this.buffer = "";
    }
    if (stat.size === this.offset) return;

    let fh: fsp.FileHandle | null = null;
    try {
      fh = await fsp.open(this.filePath, "r");
      const toRead = stat.size - this.offset;
      const chunk = Buffer.alloc(toRead);
      const { bytesRead } = await fh.read(chunk, 0, toRead, this.offset);
      this.offset += bytesRead;
      const text = chunk.subarray(0, bytesRead).toString("utf-8");
      this.buffer += text;
      this.drainBuffer();
    } catch (err) {
      this.emitFsError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (fh) {
        try {
          await fh.close();
        } catch {
          // ignore
        }
      }
    }
  }

  private drainBuffer(): void {
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) !== -1) {
      const raw = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      // Allow bare "\r\n" line endings just in case something in the
      // pipeline normalizes them.
      const trimmed = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (trimmed.length === 0) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (!this.stopped) this.emit("line", parsed);
      } catch (err) {
        const parseErr: JsonlParseError = {
          type: "parse",
          raw: trimmed,
          error: err instanceof Error ? err : new Error(String(err)),
        };
        if (!this.stopped) this.emit("error", parseErr);
      }
    }
  }

  private emitFsError(error: Error): void {
    const fsErr: JsonlFsError = { type: "fs", error };
    // Guard against crashing main if nobody's listening — EventEmitter
    // re-throws an `error` event when there are zero listeners.
    if (this.listenerCount("error") === 0) {
      console.warn("[jsonl-tailer] fs error (no listener):", error.message);
      return;
    }
    this.emit("error", fsErr);
  }
}
