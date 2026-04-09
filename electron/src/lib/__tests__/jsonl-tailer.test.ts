/**
 * jsonl-tailer — live-watch contract tests.
 *
 * These are timing-sensitive because chokidar uses polling (interval
 * 100ms in our config). Every "wait for chokidar" window is 300ms —
 * enough that the polling loop is guaranteed to have fired at least
 * twice, short enough that the full suite still runs in well under a
 * second.
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { JsonlTailer, type JsonlTailerError } from "../jsonl-tailer";

let tmpDir: string;
let tailer: JsonlTailer | null = null;

// chokidar poll interval is 100ms; we wait 3x that by default.
const SETTLE_MS = 300;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "jsonl-tailer-test-"));
  tailer = null;
});

afterEach(async () => {
  if (tailer) {
    try {
      await tailer.stop();
    } catch {
      // ignore
    }
    tailer = null;
  }
  try {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

/**
 * Collector: subscribes to line + error events and pushes them into
 * arrays the test can assert against. Returns the arrays and an
 * `opened` promise that resolves when the tailer's `open` event fires
 * (or never, if it doesn't).
 */
function collect(t: JsonlTailer) {
  const lines: unknown[] = [];
  const errors: JsonlTailerError[] = [];
  let openedResolve: (() => void) | null = null;
  const opened = new Promise<void>((resolve) => {
    openedResolve = resolve;
  });
  t.on("line", (obj: unknown) => lines.push(obj));
  t.on("error", (err: JsonlTailerError) => errors.push(err));
  t.on("open", () => {
    if (openedResolve) openedResolve();
  });
  return { lines, errors, opened };
}

describe("JsonlTailer", () => {
  it("tails an existing file: replays initial content (includeExisting) and then emits appended lines", async () => {
    const file = path.join(tmpDir, "session.jsonl");
    await fsp.writeFile(
      file,
      JSON.stringify({ n: 1 }) + "\n" + JSON.stringify({ n: 2 }) + "\n",
      "utf-8",
    );

    tailer = new JsonlTailer(file, { includeExisting: true });
    const { lines, errors } = collect(tailer);
    tailer.start();

    await sleep(SETTLE_MS);

    // Two initial lines should have been emitted.
    expect(errors).toEqual([]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({ n: 1 });
    expect(lines[1]).toEqual({ n: 2 });

    // Append a third line.
    await fsp.appendFile(file, JSON.stringify({ n: 3 }) + "\n", "utf-8");
    await sleep(SETTLE_MS);

    expect(errors).toEqual([]);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toEqual({ n: 3 });
  });

  it("handles files that don't exist at start: fires 'open' and emits lines once the file is created", async () => {
    const file = path.join(tmpDir, "later.jsonl");
    expect(fs.existsSync(file)).toBe(false);

    tailer = new JsonlTailer(file);
    const { lines, errors, opened } = collect(tailer);
    tailer.start();

    // Give the watcher a moment to start polling before we create the
    // file, so we're genuinely testing the "not yet exists" path.
    await sleep(150);
    await fsp.writeFile(file, JSON.stringify({ late: true }) + "\n", "utf-8");

    // Wait for the open event (with a timeout).
    await Promise.race([
      opened,
      sleep(SETTLE_MS * 3).then(() => {
        throw new Error("open event never fired");
      }),
    ]);

    await sleep(SETTLE_MS);

    expect(errors).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({ late: true });
  });

  it("buffers partial lines until a newline arrives", async () => {
    const file = path.join(tmpDir, "partial.jsonl");
    await fsp.writeFile(file, "", "utf-8");

    tailer = new JsonlTailer(file, { includeExisting: true });
    const { lines, errors } = collect(tailer);
    tailer.start();
    await sleep(SETTLE_MS);

    // Write a partial JSON line with no trailing newline yet.
    await fsp.appendFile(file, '{"partial":true', "utf-8");
    await sleep(SETTLE_MS);

    // Nothing should have been emitted — the tailer should still be
    // buffering.
    expect(lines).toHaveLength(0);
    expect(errors).toEqual([]);

    // Finish the first line and append a complete second line.
    await fsp.appendFile(file, '}\n{"valid":"line"}\n', "utf-8");
    await sleep(SETTLE_MS);

    expect(errors).toEqual([]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({ partial: true });
    expect(lines[1]).toEqual({ valid: "line" });
  });

  it("emits a parse error for malformed JSON but keeps processing subsequent lines", async () => {
    const file = path.join(tmpDir, "malformed.jsonl");
    await fsp.writeFile(file, "", "utf-8");

    tailer = new JsonlTailer(file, { includeExisting: true });
    const { lines, errors } = collect(tailer);
    tailer.start();
    await sleep(SETTLE_MS);

    await fsp.appendFile(
      file,
      'not-json\n{"valid":"json"}\n',
      "utf-8",
    );
    await sleep(SETTLE_MS);

    expect(errors).toHaveLength(1);
    expect(errors[0]!.type).toBe("parse");
    if (errors[0]!.type === "parse") {
      expect(errors[0]!.raw).toBe("not-json");
      expect(errors[0]!.error).toBeInstanceOf(Error);
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({ valid: "json" });
  });
});
