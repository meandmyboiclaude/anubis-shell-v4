/**
 * NDJSON frame envelope for the Anubis Shell v4 transport.
 * Mirrors anubis/pty_bridge/frames.py on the Linux bridge side.
 * Wire format (one JSON object per line, \n terminated):
 *   {"v":1,"ts":"2026-04-08T19:45:00.123Z","ch":"pty.bytes","seq":1234,"payload":{...}}
 */

export const PROTOCOL_VERSION = 1;

export interface Frame<P = Record<string, unknown>> {
  v: number;
  ts: string;
  ch: string;
  seq: number;
  payload: P;
}

export function makeFrame<P extends Record<string, unknown>>(
  ch: string,
  seq: number,
  payload: P,
): Frame<P> {
  return {
    v: PROTOCOL_VERSION,
    ts: new Date().toISOString(),
    ch,
    seq,
    payload,
  };
}

export function encodeFrame(frame: Frame): string {
  return JSON.stringify(frame) + "\n";
}

export function decodeFrame(line: string): Frame {
  const obj = JSON.parse(line);
  if (obj.v !== PROTOCOL_VERSION) {
    throw new Error(
      `unsupported frame protocol version: ${obj.v} (expected ${PROTOCOL_VERSION})`,
    );
  }
  return obj as Frame;
}

/**
 * Stateful line splitter for NDJSON streams. Call .push(chunk) with raw
 * TCP data as it arrives; yields any complete frames it has parsed so far.
 */
export class NdjsonParser {
  private buffer = "";

  push(chunk: string | Buffer): Frame[] {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf-8");
    const frames: Frame[] = [];
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim().length === 0) continue;
      try {
        frames.push(decodeFrame(line));
      } catch (err) {
        // Protocol error — log and continue
        // eslint-disable-next-line no-console
        console.warn("[AnubisFrames] bad line:", line, err);
      }
    }
    return frames;
  }
}
